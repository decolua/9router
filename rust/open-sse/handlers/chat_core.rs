#[path = "../utils/bypass_handler.rs"]
mod bypass_handler;
#[path = "../services/session_manager.rs"]
mod session_manager;
mod tool_deduper {
    include!("../utils/tool_deduper.rs");

    pub(super) fn native_passthrough(headers: &HeaderMap, original: &Value, provider: &str) -> bool {
        native_client(headers, original, provider)
    }

    pub(super) fn claude_passthrough(headers: &HeaderMap, original: &Value, provider: &str) -> bool {
        (matches!(provider, "claude" | "anthropic") || provider.starts_with("anthropic-compatible"))
            && claude_client(headers, original)
    }
}
pub(super) use bypass_handler::naming;

use super::Failure;
use crate::api::usage::{PendingRequest, start_request};
use crate::open_sse::{
    executors::{self, NetworkPolicy, TransportError},
    providers,
    utils,
    transformer::{ChatCollector, ChatStream, STREAM_STALL_TIMEOUT, reasoning_tokens},
    translator::{
        self,
        RequestFormat::{self, Claude, Gemini, OpenAi, Responses},
        RequestOptions,
    },
};
use axum::{
    Json,
    body::Body,
    http::{HeaderMap, HeaderValue, header::RETRY_AFTER},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use std::{convert::Infallible, time::Duration};
use tokio::time::timeout;

const QODER_STALL_TIMEOUT: Duration = Duration::from_secs(120);
const FIRST_CHUNK: Duration = Duration::from_secs(200);
const MAX_BUFFER: usize = crate::open_sse::transformer::MAX_BUFFER;

pub(super) enum Error {
    Stop(Failure),
    PartialRateLimit,
    Empty(Failure),
    Request(Failure, Option<HeaderValue>),
    Retry(Failure, Cooldown, Option<HeaderValue>),
}
pub(super) struct Attempt<'a> {
    pub input_caps: Option<&'a providers::Caps>,
    pub reasoning: Option<bool>,
    pub gemini_continued: Option<&'a std::sync::Arc<std::sync::atomic::AtomicBool>>,
    pub gemini_thinking: Option<fn(&str, &str) -> Option<(Vec<&'static str>, Option<u64>)>>,
    pub provider: &'a str,
    pub model: &'a str,
    pub account: &'a Value,
    pub settings: &'a Value,
    pub body: &'a Value,
    pub source: RequestFormat,
    pub has_fallback: bool,
    pub headers: &'a HeaderMap,
}
pub(super) struct Usage {
    pub pool: sqlx::SqlitePool,
    pub provider: String,
    pub model: String,
    pub connection: String,
    pub endpoint: String,
    pub key: Option<String>,
}

struct Observed {
    usage: Usage,
    detail: Detail,
}

type PendingWrite = Option<tokio::task::JoinHandle<()>>;

#[derive(Clone)]
struct ChatLog {
    tag: &'static str,
    provider: &'static str,
    model: std::sync::Arc<str>,
    started: std::time::Instant,
}

impl ChatLog {
    fn new(usage: &Usage) -> Self {
        const TAGS: [&str; 8] = ["🟢", "🔵", "🟣", "🟡", "🟠", "🔴", "⚪", "🟤"];
        let hash = usage.connection.encode_utf16().fold(0i32, |h, c| {
            h.wrapping_mul(31).wrapping_add(i32::from(c))
        });
        let provider = providers::lookup(&usage.provider).map_or("custom", |p| p.id);
        let name = usage.model.split_once('/').filter(|(prefix, _)| {
            providers::model_provider_id(prefix) == Some(provider)
        }).map_or(usage.model.as_str(), |(_, name)| name);
        let catalog = providers::models(&usage.provider).unwrap_or_default();
        let model = if catalog.iter().any(|m| m.id == name || m.upstream == name && !name.is_empty())
            || (name.len() <= 128 && crate::api::usage::public_label(name, false)
                && name.split('/').all(|part| !part.is_empty() && part.len() <= 64
                    && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))))
        { name } else { "custom" };
        let model = std::sync::Arc::<str>::from(model);
        Self { tag: TAGS[hash.unsigned_abs() as usize % TAGS.len()], provider, model, started: std::time::Instant::now() }
    }

    fn start(&self, a: &Attempt<'_>, target: RequestFormat, body: &Value, stream: bool) {
        let format = |fmt| match fmt {
            OpenAi => "openai", Responses => "openai-responses", Claude => "claude", Gemini => "gemini",
        };
        let count = |fields: &[&str]| [body, a.body].into_iter().find_map(|v| {
            fields.iter().find_map(|&key| v[key].as_array().map(Vec::len).filter(|&n| n > 0))
        }).unwrap_or_default();
        let messages = count(&["messages", "input", "contents"]);
        let tools = count(&["tools"]);
        let suffix = if tools > 0 { format!(" · {tools} TOOL") } else { String::new() };
        tracing::info!(target: "CHAT", "{} ▶ POST {}/{} · FMT: {}→{} · {} · {messages} MSG{suffix}",
            self.tag, self.provider, self.model, format(a.source), format(target), if stream { "STREAM" } else { "JSON" });
    }

    fn failure(self, reason: &str) {
        tracing::error!(target: "CHAT", "{} ✗ {reason} · {}/{} · {}ms",
            self.tag, self.provider, self.model, self.started.elapsed().as_millis());
    }

    fn done(self, ttft: Option<u64>, tokens: Option<&Value>) {
        let tokens = tokens.unwrap_or(&Value::Null);
        let count = |key: &str| tokens[key].as_u64().unwrap_or_default();
        let mut cache = Vec::new();
        let read = count("cached_tokens");
        let created = count("cache_creation_input_tokens");
        if read > 0 { cache.push(format!("↻{read}")); }
        if created > 0 { cache.push(format!("+{created}")); }
        let cache = if cache.is_empty() { String::new() } else { format!(" (CACHE {})", cache.join(" ")) };
        let first = ttft.filter(|&n| n > 0).map(|ms| format!(" · TTFT {ms}ms")).unwrap_or_default();
        tracing::info!(target: "CHAT", "{} 📊 DONE {}ms{first} · IN {}{cache} · OUT {}",
            self.tag, self.started.elapsed().as_millis(), count("prompt_tokens"), count("completion_tokens"));
    }
}

struct Detail {
    console: Option<ChatLog>,
    pool: sqlx::SqlitePool,
    started: std::time::Instant,
    entry: Value,
    terminal_slot: Option<crate::db::spawn_usage_write::Terminal>,
    pending_open: Option<Value>,
    finished: bool,
}

impl From<Usage> for Observed {
    fn from(usage: Usage) -> Self {
        let detail = Detail {
            console: None,
            started: std::time::Instant::now(),
            pool: usage.pool.clone(),
            entry: serde_json::json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "provider": usage.provider, "model": usage.model, "connectionId": usage.connection,
            }),
            terminal_slot: None,
            pending_open: None,
            finished: false,
        };
        Self { usage, detail }
    }
}

impl Detail {
    fn elapsed(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn begin_stream(&mut self) {
        if self.finished {
            return;
        }
        let mut entry = self.entry.clone();
        entry["timestamp"] = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true).into();
        self.pending_open = Some(entry);
    }

    fn open(&mut self) {
        let Some(entry) = self.pending_open.take() else { return };
        self.terminal_slot = crate::db::spawn_usage_write::opening_detail(&self.pool, entry);
    }

    fn write(&mut self, success: bool, ttft: Option<u64>, tokens: Option<&Value>) {
        let total = self.elapsed();
        let tokens = tokens.unwrap_or(&Value::Null);
        let mut entry = self.entry.clone();
        entry["timestamp"] = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true).into();
        entry["status"] = if success { "success" } else { "error" }.into();
        entry["latency"] = serde_json::json!({"total":total, "ttft":ttft.unwrap_or(total)});
        for key in ["prompt_tokens", "completion_tokens", "cached_tokens", "cache_creation_input_tokens"] {
            entry["tokens"][key] = tokens[key].as_u64().unwrap_or_default().into();
        }
        if let Some(n) = tokens["reasoning_tokens"].as_u64() {
            entry["tokens"]["reasoning_tokens"] = n.into();
        }
        if let Some(estimated) = tokens["estimated"].as_bool() {
            entry["tokens"]["estimated"] = estimated.into();
        }
        if let Some(slot) = self.terminal_slot.take() {
            slot.send(entry);
            return;
        }
        if tokio::runtime::Handle::try_current().is_err() {
            tracing::warn!("Request detail write skipped without runtime");
            return;
        }
        let pool = self.pool.clone();
        let pending = self.pending_open.take();
        let _ = crate::db::spawn_usage_write(async move {
            let opened = match pending {
                Some(start) => crate::db::save_request_detail(&pool, &start).await.is_ok(),
                None => true,
            };
            crate::db::save_request_detail(&pool, &entry).await.is_ok() && opened
        });
    }

    fn finish(&mut self, success: bool, ttft: Option<u64>, tokens: Option<&Value>) {
        if let Some(log) = self.console.take() {
            if success { log.done(ttft, tokens); } else { log.failure("ERROR · Incomplete response"); }
        }
        if self.finished {
            return;
        }
        self.finished = true;
        if success {
            self.write(true, ttft, tokens);
        } else {
            self.write(false, Some(0), None);
        }
    }

    fn terminal(&mut self, decoder: &ChatStream, ttft: Option<u64>, failed: bool) {
        let success = !failed && decoder.clean_terminal();
        let tokens = decoder.billing_usage().filter(|_| decoder.can_record_usage()).and_then(canonical_usage);
        self.finish(success, ttft, tokens.as_ref());
    }
}

impl Drop for Detail {
    fn drop(&mut self) {
        self.console = None;
        // Covers early errors, cancelled futures and a disconnected stream reader.
        self.finish(false, None, None);
    }
}

fn canonical_usage(raw: &Value) -> Option<Value> {
    let count = |v: &Value| v.as_i64().unwrap_or_default().max(0);
    let field = |key: &str, fallback: &Value| {
        if raw[key].is_null() {
            count(fallback)
        } else {
            count(&raw[key])
        }
    };
    let mut prompt = field("prompt_tokens", &raw["input_tokens"]);
    let completion = field("completion_tokens", &raw["output_tokens"]);
    let details = &raw["prompt_tokens_details"];
    let created = field(
        "cache_creation_input_tokens",
        &details["cache_creation_tokens"],
    );
    let hour = created.min(field(
        "cache_creation_1h_input_tokens",
        &raw["cache_creation"]["ephemeral_1h_input_tokens"],
    ));
    let reasoning = reasoning_tokens(raw);
    let cached = if raw["cached_tokens"].is_null()
        && raw["input_tokens_details"]["cached_tokens"].is_null()
        && (raw.get("cache_read_input_tokens").is_some()
            || raw.get("cache_creation_input_tokens").is_some())
    {
        // Only cache-exclusive prompts need folding; canonical records always carry cached_tokens.
        let read = count(&raw["cache_read_input_tokens"]);
        // Ignore read-only cache counters before folding them into the stored prompt.
        if read > 0 && created == 0 && reasoning.unwrap_or_default() == 0 && prompt == 0 && completion == 0
            && count(&raw["input_tokens"]) == 0 && count(&raw["output_tokens"]) == 0
        {
            return None;
        }
        prompt = prompt.checked_add(read)?.checked_add(created)?;
        read
    } else if !raw["input_tokens_details"]["cached_tokens"].is_null() {
        field(
            "cached_tokens",
            &raw["input_tokens_details"]["cached_tokens"],
        )
    } else {
        field("cached_tokens", &details["cached_tokens"])
    };
    if prompt == 0 && completion == 0 {
        return None;
    }
    let mut tokens = serde_json::json!({"prompt_tokens":prompt,"completion_tokens":completion,
        "total_tokens":prompt.checked_add(completion)?,"cached_tokens":cached,"cache_creation_input_tokens":created});
    if hour > 0 {
        tokens["cache_creation_1h_input_tokens"] = hour.into();
    }
    if let Some(reasoning) = reasoning {
        tokens["reasoning_tokens"] = reasoning.into();
    }
    if let Some(estimated) = raw["estimated"].as_bool() {
        tokens["estimated"] = estimated.into();
    }
    Some(tokens)
}

async fn wait_for_write(write: PendingWrite) {
    if let Some(write) = write {
        let _ = write.await;
    }
}

impl Usage {
    fn wrapped_gemini(&self) -> bool {
        matches!(self.provider.as_str(), "gemini-cli" | "antigravity")
    }

    #[cfg(test)]
    async fn record_json(self, body: &Value, gemini: bool) {
        if gemini && self.wrapped_gemini() {
            // Wrapped JSON checks estimated on the same snapshot it bills.
            self.record_gemini(body).await;
            return;
        }
        if gemini && body["usage"]["estimated"] == true {
            return;
        }
        if !gemini {
            self.record(&body["usage"]).await;
        } else if translator::response::gemini::metadata(body)["estimated"] != true {
            self.record_gemini(body).await;
        }
    }

    fn gemini_tokens(&self, body: &Value) -> Value {
        if self.wrapped_gemini() {
            translator::response::gemini::wrapped_billing_usage(body)
        } else if self.provider == "gemini" {
            translator::response::gemini::billing_usage(body)
        } else {
            translator::gemini_usage(body)
        }
    }

    #[cfg(test)]
    async fn record_gemini(self, body: &Value) {
        let tokens = self.gemini_tokens(body);
        self.record(&tokens).await;
    }

    fn submit_stream(self, raw: &Value, translated_wrapper: bool) -> PendingWrite {
        if translated_wrapper && raw["estimated"] == true {
            let mut tokens = raw.clone();
            if let Some(fields) = tokens.as_object_mut() {
                fields.remove("reasoning_tokens");
                fields.remove("completion_tokens_details");
                fields.remove("output_tokens_details");
            }
            self.submit(&tokens)
        } else {
            self.submit(raw)
        }
    }

    async fn record(self, raw: &Value) {
        wait_for_write(self.submit(raw)).await;
    }

    fn submit(self, raw: &Value) -> PendingWrite {
        let tokens = canonical_usage(raw)?;
        let entry = serde_json::json!({"provider":self.provider,"model":self.model,"connectionId":self.connection,
            "endpoint":self.endpoint,"apiKey":self.key,"tokens":tokens});
        // Dropping the HTTP future detaches the handle without cancelling the write.
        crate::db::spawn_usage_write(async move {
            crate::db::save_request_usage(&self.pool, &entry).await.is_ok()
        })
    }
}

fn transport(err: TransportError) -> Error {
    match err {
        TransportError::Timeout => Error::Stop(Failure(504, "Gateway timeout".into())),
        TransportError::Connection => upstream_error(502),
        TransportError::DeliveryUnknown => {
            Error::Stop(Failure(502, "Upstream delivery unknown".into()))
        }
        TransportError::InvalidRequest => {
            Error::Request(Failure(400, "Invalid upstream request".into()), None)
        }
        TransportError::UnsupportedProvider => {
            Error::Request(Failure(503, "Unsupported provider".into()), None)
        }
        _ => Error::Stop(Failure(503, "Upstream unavailable".into())),
    }
}
#[derive(Debug, PartialEq)]
pub(super) enum Cooldown {
    Fixed(i64),
    Backoff,
    Reset(chrono::DateTime<chrono::Utc>, bool),
}

impl Cooldown {
    pub(super) const BASE_SECONDS: i64 = 2;

    pub(super) fn combo_wait(&self) -> Option<std::time::Duration> {
        const MAX_WAIT_SECONDS: i64 = 5;
        let seconds = match self {
            Self::Fixed(seconds) => *seconds,
            Self::Backoff => Self::BASE_SECONDS,
            Self::Reset(..) => return None,
        };
        (1..=MAX_WAIT_SECONDS).contains(&seconds).then(|| std::time::Duration::from_secs(seconds as u64))
    }
}

fn classify(provider: &str, status: u16, message: &str) -> Error {
    use Cooldown::*;
    let failure = Failure(status, if matches!(provider, "claude" | "antigravity") {
        super::auth::account_failure_message(provider, status)
    } else {
        format!("[{status}]: Upstream request failed")
    });
    let text = message.to_ascii_lowercase();
    let quota = [
        "rate limit",
        "too many requests",
        "rate_limit_exceeded",
        "tokens per minute",
        "requests per minute",
        "exceeded your current quota",
        "quota exceeded",
        "insufficient credit",
        "credit balance is too low",
        "capacity",
        "overloaded",
    ];
    let policy = match provider {
        "github"
            if status == 402
                && text.contains("you've reached your additional usage limit for your plan") =>
        {
            use chrono::Datelike;
            let next =
                chrono::Utc::now().date_naive().with_day(1).unwrap() + chrono::Months::new(1);
            Reset(next.and_time(chrono::NaiveTime::MIN).and_utc(), true)
        }
        "codex"
            if text.contains("model is not supported when using codex with a chatgpt account") =>
        {
            Fixed(1800)
        }
        "codebuddy-intl"
            if text.contains("request illegal") || text.contains("conversation id missing") =>
        {
            Backoff
        }
        "nvidia" if text.contains("degraded") => Fixed(900),
        _ if text.contains("no credentials") => Fixed(120),
        _ if text.contains("request not allowed") => Fixed(5),
        _ if text.contains("improperly formed request") => Fixed(120),
        _ if quota.iter().any(|&s| text.contains(s)) => Backoff,
        _ => match status {
            401..=404 => Fixed(120),
            429 => Backoff,
            400..=499 => return Error::Request(failure, None),
            _ => Fixed(30),
        },
    };
    Error::Retry(failure, policy, None)
}
fn upstream_error(status: u16) -> Error {
    classify("", status, "")
}

fn retry_after(headers: &HeaderMap) -> Option<HeaderValue> {
    const HTTP_DATE: &str = "%a, %d %b %Y %H:%M:%S GMT";
    let mut values = headers.get_all(RETRY_AFTER).iter();
    let value = values.next()?.to_str().ok()?.trim_matches([' ', '\t']);
    if values.next().is_some() {
        return None;
    }
    if value.bytes().all(|b| b.is_ascii_digit()) {
        return Some(value.parse::<u64>().ok()?.into());
    }
    let date = chrono::NaiveDateTime::parse_from_str(value, HTTP_DATE).ok()?;
    let canonical = date.format(HTTP_DATE).to_string();
    if canonical != value {
        return None;
    }
    canonical.parse().ok()
}

async fn read_rejection(response: &mut reqwest::Response) -> (Vec<u8>, bool) {
    const ERROR_LIMIT: usize = 64 * 1024;
    let mut raw = Vec::new();
    let complete = timeout(Duration::from_secs(5), async {
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    let remaining = ERROR_LIMIT - raw.len();
                    raw.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                    if chunk.len() > remaining { return false; }
                }
                Ok(None) => return true,
                Err(_) => return false,
            }
        }
    }).await.unwrap_or(false);
    (raw, complete)
}

// The free lane resolves its own session from the client's native header (see
// executors::default); hand it the connection identity plus the headers that carry
// a conversation hint. A digest is not a session: upstream decodes the timestamp.
fn free_session(a: &Attempt<'_>, connection: &str) -> Value {
    let mut headers = session_headers(a.headers, true);
    for key in ["x-opencode-session", "user-agent", "x-opencode-client", "x-opencode-project"] {
        if let Some(value) = a.headers.get(key).and_then(|h| h.to_str().ok()) {
            headers[key] = value.trim().into();
        }
    }
    serde_json::json!({"connectionId": connection, "rawHeaders": headers})
}

fn free_overload(raw: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(raw) else { return false };
    let text = text.to_ascii_lowercase();
    text.contains("overloaded") && !["quota", "usage_limit", "usage limit", "credit", "daily limit",
        "session limit", "rate_limit_exceeded", "rate limit exceeded", "resets_at"]
        .iter().any(|marker| text.contains(*marker))
}

// Retry-After as seconds or an HTTP date (the free lane sends both shapes).
fn free_retry_wait(header: Option<&HeaderValue>) -> Option<Duration> {
    const HTTP_DATE: &str = "%a, %d %b %Y %H:%M:%S GMT";
    let raw = header?.to_str().ok()?.trim();
    if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        return raw.parse::<u64>().ok().map(Duration::from_secs);
    }
    let date = chrono::NaiveDateTime::parse_from_str(raw, HTTP_DATE).ok()?;
    if date.format(HTTP_DATE).to_string() != raw {
        return None;
    }
    let millis = (date.and_utc() - chrono::Utc::now()).num_milliseconds().max(0);
    Some(Duration::from_millis(millis as u64))
}

// Only expose known Google error categories, never account-specific messages or URLs.
// Diagnostic only, never sent anywhere but this process's own console: Google's error
// taxonomy (status enum, reason enum, @type, domain) is a fixed public API vocabulary,
// not account-specific, so surfacing the unrecognized value (instead of hiding it behind
// an allowlist) is what lets a real rejection be diagnosed instead of guessed at.
fn google_denial(raw: &[u8]) -> String {
    let Ok(body) = serde_json::from_slice::<Value>(raw) else { return "non-JSON rejection".into() };
    let error = &body["error"];
    let status = error["status"].as_str().unwrap_or("<no status>");
    let message = error["message"].as_str().unwrap_or_default();
    let Some(details) = error["details"].as_array().filter(|d| !d.is_empty()) else {
        return format!("{status}: {message}");
    };
    let reasons: Vec<String> = details.iter().map(|detail| {
        let kind = detail["@type"].as_str().unwrap_or("<no @type>");
        match (detail["reason"].as_str(), detail["violationType"].as_str()) {
            (Some(reason), _) => format!("{kind}/{reason}"),
            (None, Some(violation)) => format!("{kind}/{violation}"),
            (None, None) => kind.to_owned(),
        }
    }).collect();
    format!("{status}: {message} [{}]", reasons.join(", "))
}

async fn rejection(provider: &str, mut response: reqwest::Response) -> Error {
    const MAX_RESET_SECONDS: i64 = 1800;
    let status = response.status().as_u16();
    if status == 400 && let Some(executors::AntigravityRefusal(message)) = response.extensions_mut().remove() {
        return Error::Request(Failure(status, message), None);
    }
    if provider == "antigravity" && matches!(status, 409 | 429)
        && let Some(&until) = response.extensions().get::<chrono::DateTime<chrono::Utc>>()
        && until > chrono::Utc::now()
    {
        return Error::Retry(
            Failure(status, format!("[{status}]: Upstream request failed")),
            Cooldown::Reset(until, false),
            None,
        );
    }
    if status == 429 && provider == "claude" {
        let failure = Failure(status, format!("[{status}]: Upstream request failed"));
        return match super::auth::claude_429(response.headers()) {
            Some(policy) => Error::Retry(failure, policy, None),
            None => Error::Request(failure, None),
        };
    }
    if status == 429 && provider == "google-ai-plan" {
        let now = chrono::Utc::now();
        let Some(reset) = response.extensions().get::<executors::GoogleAiPlanReset>()
            .filter(|reset| reset.resets_at_ms > now.timestamp_millis())
        else {
            return upstream_error(status);
        };
        let millis = (reset.resets_at_ms - now.timestamp_millis()).min(MAX_RESET_SECONDS * 1000);
        return Error::Retry(
            Failure(status, format!("[{status}]: Upstream request failed")),
            Cooldown::Reset(now + chrono::Duration::milliseconds(millis), false),
            None,
        );
    }
    let (raw, complete) = read_rejection(&mut response).await;
    if provider == "antigravity" && matches!(status, 401 | 403) {
        let cause = if complete { google_denial(&raw) } else { "incomplete error response".to_owned() };
        tracing::warn!(target: "CHAT", "antigravity original request HTTP {status}: {cause}");
    }
    // A free-lane session refused by upstream is spent or flagged; drop it so the
    // next request mints a fresh one instead of replaying it until its TTL.
    if provider == "opencode" && status == 403
        && let Some(executors::OpencodeSession(session)) = response.extensions_mut().remove()
    {
        executors::forget_opencode_session(&session);
    }
    if status == 400 && complete
        && let Some(executors::ClaudeRejection(history, sent)) = response.extensions_mut().remove()
        && let Ok(error) = std::str::from_utf8(&raw)
    {
        history.reject_claude(status, error, &sent).await;
    }
    if status == 429 && matches!(provider, "codex" | "gemini-cli") {
        let now = chrono::Utc::now();
        let body = serde_json::from_slice::<Value>(&raw).unwrap_or_default();
        let error = &body["error"];
        let delay = match provider {
            "gemini-cli" => executors::gemini_cli_retry_delay(status, &body)
                .and_then(|s| s.strip_suffix('s'))
                .filter(|s| {
                    s.split('.')
                        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                })
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|s| s.is_finite()),
            "codex" if error["type"] == "usage_limit_reached" => error["resets_at"]
                .as_f64()
                .map(|s| s - now.timestamp_millis() as f64 / 1000.0)
                .filter(|s| *s > 0.0)
                .or_else(|| error["resets_in_seconds"].as_f64()),
            _ => None,
        };
        if provider == "gemini-cli" && !delay.is_some_and(|s| s > 0.0) {
            return upstream_error(status);
        }
        if let Some(seconds) = delay.filter(|s| *s > 0.0) {
            let millis = (seconds.min(MAX_RESET_SECONDS as f64) * 1000.0).ceil() as i64;
            return Error::Retry(
                Failure(status, format!("[{status}]: Upstream request failed")),
                Cooldown::Reset(now + chrono::Duration::milliseconds(millis), false),
                None,
            );
        }
    }
    let mut result = classify(provider, status, &String::from_utf8_lossy(&raw));
    if provider == "opencode-go" && matches!(status, 400 | 429) && complete
        && let Ok(body) = serde_json::from_slice::<Value>(&raw)
        && let Some(detail) = (if status == 429 { executors::go_limit(&body) } else { executors::go_bad_request(&body) })
        && let Error::Request(failure, _) | Error::Retry(failure, _, _) = &mut result
    {
        failure.1 = detail;
    }
    result
}

fn gemini_error(value: &Value) -> Option<&Value> {
    value.pointer("/response/error").filter(|v| !v.is_null())
}

#[derive(serde::Deserialize)]
struct StreamEnvelope<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<&'a str>,
    error: Option<serde::de::IgnoredAny>,
    response: Option<StreamResponse>,
}

#[derive(serde::Deserialize)]
struct StreamResponse {
    error: Option<serde::de::IgnoredAny>,
}

fn upstream_limits(headers: &HeaderMap) -> HeaderMap {
    let mut limits = HeaderMap::new();
    for (name, value) in headers {
        if matches!(name.as_str(), "retry-after" | "x-should-retry") || name.as_str().starts_with("anthropic-ratelimit-") {
            limits.insert(name.clone(), value.clone());
        }
    }
    limits
}

fn stream_error(out: &str) -> Option<usize> {
    out.split_inclusive('\n')
        .scan(0usize, |pos, line| {
            let start = *pos;
            *pos += line.len();
            Some((start, line))
        })
        .find_map(|(pos, line)| {
            if matches!(line.trim_end(), "event: error" | "event: response.failed") {
                return Some(pos);
            }
            let payload = line.strip_prefix("data:")?;
            let chunk = serde_json::from_str::<StreamEnvelope>(payload).ok()?;
            (chunk.error.is_some()
                || chunk.response.is_some_and(|response| response.error.is_some())
                || matches!(chunk.kind, Some("error" | "response.failed")))
            .then_some(pos)
        })
}
async fn next_stream(
    response: &mut reqwest::Response,
    live: &Option<PendingRequest>,
    decoder: &mut ChatStream,
    stall: Duration,
    capture: &mut Option<thinking::Response>,
) -> Result<Option<bytes::Bytes>, Error> {
    let Some(deadline) = decoder.completion_deadline() else {
        return next(response, live, stall).await;
    };
    if tokio::time::Instant::now() < deadline
        && let Ok(result) = tokio::time::timeout_at(deadline, next(response, live, stall)).await
    {
        return result;
    }
    *capture = None;
    decoder.expire_completion();
    Ok(None)
}

async fn next(
    response: &mut reqwest::Response,
    live: &Option<PendingRequest>,
    stall: Duration,
) -> Result<Option<bytes::Bytes>, Error> {
    let chunk = timeout(stall, response.chunk())
        .await
        .map_err(|_| transport(TransportError::Timeout))?
        .map_err(|_| transport(TransportError::DeliveryUnknown))?;
    if let Some(request) = live {
        request.touch();
    }
    Ok(chunk)
}
fn usable(message: &Value, streaming: bool) -> bool {
    if let Some(blocks) = message["content"].as_array()
        && message["type"] == "message"
    {
        return blocks.iter().any(|block| usable(block, streaming));
    }
    matches!(
        message["type"].as_str(),
        Some("tool_use" | "server_tool_use" | "redacted_thinking")
    ) || [
        "content",
        "reasoning_content",
        "tool_calls",
        "text",
        "thinking",
        "partial_json",
    ]
    .iter()
    .any(|key| {
        let value = &message[*key];
        value.as_array().is_some_and(|a| !a.is_empty())
            || value.as_str().is_some_and(|s| {
                if streaming {
                    !s.is_empty()
                } else {
                    !s.trim().is_empty()
                }
            })
    }) || !message["function_call"].is_null()
}

fn usable_output(response: &Value, streaming: bool) -> bool {
    response["status"] == "incomplete"
        || response["output"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| usable_item(item, streaming)))
}

fn usable_item(item: &Value, streaming: bool) -> bool {
    match item["type"].as_str() {
        Some("message") => usable(item, streaming),
        Some("reasoning") => {
            item["summary"].as_array().is_some_and(|a| !a.is_empty())
                || item["encrypted_content"].is_string()
                || usable(item, streaming)
        }
        Some(kind) => !kind.is_empty(),
        None => false,
    }
}

fn usable_gemini(value: &Value) -> bool {
    let response = value.get("response").unwrap_or(value);
    response["promptFeedback"]["blockReason"].is_string()
        || response["candidates"].as_array().is_some_and(|items| {
            items.iter().any(|candidate| {
                matches!(
                    candidate["finishReason"].as_str(),
                    Some("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII")
                ) || candidate["content"]["parts"]
                    .as_array()
                    .is_some_and(|parts| {
                        parts.iter().any(|part| {
                            (part["thought"] != true
                                && part["text"].as_str().is_some_and(|text| !text.is_empty()))
                                || part["functionCall"].is_object()
                                || part["inlineData"].is_object()
                                || part["inline_data"].is_object()
                                || part["executableCode"].is_object()
                                || part["codeExecutionResult"].is_object()
                        })
                    })
            })
        })
}

fn commit_frame(out: &str, gemini: bool) -> bool {
    out.lines()
        .filter_map(|s| s.strip_prefix("data:"))
        .any(|s| {
            let Ok(frame) = serde_json::from_str::<Value>(s.trim()) else {
                return false;
            };
            !frame["error"].is_null()
                || gemini_error(&frame).is_some()
                || usable_gemini(&frame)
                || match frame["type"].as_str() {
                    Some("error" | "response.failed" | "response.incomplete") => true,
                    Some("response.output_item.added" | "response.output_item.done") => {
                        usable_item(&frame["item"], true)
                    }
                    Some("response.completed" | "response.done") => {
                        usable_output(&frame["response"], true)
                    }
                    Some(kind) if kind.starts_with("response.") && kind.ends_with(".delta") => {
                        frame["delta"].as_str().is_some_and(|s| !s.is_empty())
                    }
                    Some("content_block_start") => usable(&frame["content_block"], true),
                    Some("content_block_delta") => usable(&frame["delta"], true),
                    Some("message_delta") => frame["delta"]["stop_reason"] == "refusal",
                    _ => false,
                }
                || frame["choices"].as_array().is_some_and(|choices| {
                    choices.iter().any(|choice| {
                        choice["finish_reason"] == "content_filter"
                            || ["delta", "message"].iter().any(|key| {
                                let message = &choice[*key];
                                if !gemini {
                                    return usable(message, true);
                                }
                                message["content"].as_str().is_some_and(|s| !s.is_empty())
                                    || ["content", "tool_calls", "images"].iter().any(|field| {
                                        message[*field].as_array().is_some_and(|a| !a.is_empty())
                                    })
                            })
                    })
                })
        })
}

const GEMINI_STREAM_ERROR: &str = concat!(
    r#"data: {"error":{"message":"Upstream stream failed","code":502,"status":"UNAVAILABLE"}}"#,
    "\n\n"
);

// A translated completion may reach the client before the upstream sentinel.
struct StreamAccounting {
    usage: Option<Usage>,
    detail: Detail,
    completion: Option<Value>,
    ttft: Option<u64>,
    translated_wrapper: bool,
}

impl Drop for StreamAccounting {
    fn drop(&mut self) {
        if let (Some(usage), Some(tokens)) = (self.usage.take(), self.completion.take()) {
            let _ = usage.submit_stream(&tokens, self.translated_wrapper);
            self.detail.finish(true, self.ttft, Some(&tokens));
        } else if let Some(log) = self.detail.console.take() {
            log.failure("STREAM DISCONNECTED");
        }
    }
}

fn observer(response: &mut reqwest::Response, target: RequestFormat) -> Option<thinking::Response> {
    let prepared = response.extensions_mut().remove::<thinking::Prepared>()?;
    let headers = response.headers().get_all("content-type");
    if headers.iter().nth(1).is_some() { return None; }
    let mime = headers.iter().next()?.to_str().ok()?.split(';').next()?.trim().to_ascii_lowercase();
    if !matches!(mime.as_str(), "application/json" | "text/event-stream") { return None; }
    let format = match (target, prepared.binding()["format"].as_str()?) {
        (Gemini, name @ ("vertex" | "antigravity" | "gemini-cli")) => name.to_owned(),
        _ => reasoning_format(target).to_owned(),
    };
    prepared.response(response.status().as_u16(), &format, &mime)
}

// A protocol terminal may precede an error or a truncated HTTP body.
async fn finish_observer(response: &mut reqwest::Response, capture: Option<thinking::Response>, eof: bool) {
    let Some(mut capture) = capture else { return };
    if eof { capture.finish().await; return; }
    let drain = async {
        let mut remaining = MAX_BUFFER;
        while let Some(chunk) = response.chunk().await.ok()? {
            remaining = remaining.checked_sub(chunk.len())?;
            capture.push(&chunk);
        }
        Some(())
    };
    if let Ok(Some(())) = timeout(Duration::from_secs(1), drain).await {
        capture.finish().await;
    }
}

async fn stream(
    formats: Formats,
    has_fallback: bool,
    mut response: reqwest::Response,
    mut decoder: ChatStream,
    translated_wrapper: bool,
    observed: impl Into<Observed>,
    live: &mut Option<PendingRequest>,
) -> Result<Response, Error> {
    let Formats { source, target } = formats;
    let Observed { usage, mut detail } = observed.into();
    let provider = providers::lookup(&usage.provider).map_or(usage.provider.as_str(), |p| p.id);
    let stall = match provider {
        "qoder" | "qoder-cn" => QODER_STALL_TIMEOUT,
        _ => STREAM_STALL_TIMEOUT,
    };
    decoder.reasoning_alias_fields = source == OpenAi && target == OpenAi
        && matches!(provider, "opencode" | "opendesign-go" | "sensenova" | "sensenova-intl" | "vercel-ai-gateway");
    let mut capture = observer(&mut response, target);
    let mut eof = false;
    detail.begin_stream();
    let mut ttft = None;
    let first = timeout(FIRST_CHUNK, async {
        loop {
            let chunk = next_stream(&mut response, live, &mut decoder, stall, &mut capture).await?;
            let out = match &chunk {
                Some(bytes) => {
                    if let Some(c) = &mut capture { c.push(bytes); }
                    ttft.get_or_insert_with(|| detail.elapsed());
                    decoder.push(bytes)
                }
                None => { eof = true; decoder.finish() },
            };
            if decoder.malformed_chat() {
                return Err(upstream_error(502));
            }
            let done_only = out.trim() == "data: [DONE]";
            if done_only || (decoder.is_done() && out.is_empty()) {
                if !has_fallback {
                    // Preserve a real final sentinel, never one synthesized on EOF or failure.
                    if done_only && chunk.is_some() && decoder.clean_terminal() {
                        return Ok(out);
                    }
                    return Err(upstream_error(502));
                }
                // Only an upstream terminal, not a synthetic EOF, enters empty-stream accounting.
                if chunk.is_some() && decoder.is_done() {
                    return Ok(out);
                }
                return Err(Error::Empty(Failure(502, "Empty generation".into())));
            }
            if !out.is_empty() {
                return Ok(out);
            }
        }
    })
    .await
    .map_err(|_| transport(TransportError::Timeout))??;
    let mut first = first;
    if has_fallback {
        let deadline = std::env::var("EMPTY_PEEK_DEADLINE_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .map(Duration::from_millis)
            .unwrap_or(Duration::from_secs(45));
        let peek = async {
            let mut offset = 0;
            while !commit_frame(&first[offset..], target == Gemini) && first.len() < MAX_BUFFER {
                if decoder.is_done() {
                    return Ok::<_, Error>(true);
                }
                offset = first.len();
                let out = match next_stream(&mut response, live, &mut decoder, stall, &mut capture).await? {
                    Some(chunk) => {
                        if let Some(c) = &mut capture { c.push(&chunk); }
                        decoder.push(&chunk)
                    }
                    None => { eof = true; decoder.finish() },
                };
                if decoder.malformed_chat() {
                    return Err(upstream_error(502));
                }
                first.push_str(&out);
            }
            Ok(false)
        };
        if let Ok(result) = timeout(deadline, peek).await
            && result?
        {
            // Persist only reported counters, outside the peek timeout and before fallback.
            if decoder.clean_terminal() && decoder.can_record_usage()
                && let Some(tokens) = decoder.completion_usage()
                && stream_error(&first).is_none()
                && !first.lines().any(|line| {
                    let Some(data) = line.strip_prefix("data:") else {
                        return false;
                    };
                    serde_json::from_str::<Value>(data).is_ok_and(|frame| {
                        matches!(
                            frame["type"].as_str(),
                            Some("response.cancelled" | "response.canceled")
                        ) || [&frame["status"], &frame["response"]["status"]]
                            .into_iter()
                            .any(|status| {
                                matches!(status.as_str(), Some("failed" | "cancelled" | "canceled"))
                            })
                    })
                })
            {
                wait_for_write(usage.submit_stream(tokens, translated_wrapper)).await;
            }
            return Err(Error::Empty(Failure(502, "Empty generation".into())));
        }
    }
    // Admit usage before detail, without a cancellation point between submissions.
    let first_error = stream_error(&first).is_some();
    let (usage, write) = if decoder.is_done() || first_error {
        let write = if !first_error && decoder.can_record_usage()
            && let Some(tokens) = decoder.billing_usage()
            // A sentinel alone cannot justify estimated usage.
            && (first.trim() != "data: [DONE]" || (decoder.clean_terminal() && tokens["estimated"] != true))
        {
            usage.submit_stream(tokens, translated_wrapper)
        } else {
            None
        };
        detail.terminal(&decoder, ttft, first_error);
        if let Some(request) = live.take() {
            request.finish(first_error || !decoder.clean_terminal());
        }
        (None, write)
    } else {
        detail.open();
        (Some(usage), None)
    };
    wait_for_write(write).await;
    let live = live.take();
    let mut accounting = StreamAccounting { usage, detail, completion: None, ttft, translated_wrapper };
    let output = async_stream::stream! {
        let mut out=first;
        let mut live = live;
        loop {
            let error = stream_error(&out);
            if decoder.is_done() || error.is_some() {
                let usage = accounting.usage.take();
                let write = if error.is_none() && decoder.can_record_usage()
                    && let (Some(usage), Some(tokens)) = (usage, decoder.billing_usage())
                {
                    usage.submit_stream(tokens, translated_wrapper)
                } else {
                    None
                };
                if error.is_none() && decoder.clean_terminal() && !decoder.malformed_chat() {
                    finish_observer(&mut response, capture.take(), eof).await;
                }
                accounting.detail.terminal(&decoder, ttft, error.is_some());
                if let Some(request) = live.take() {
                    request.finish(error.is_some() || !decoder.clean_terminal());
                }
                wait_for_write(write).await;
                if let Some(pos) = error {
                    decoder.cancel();
                    out.truncate(pos);
                    if source == Responses && decoder.local_disconnect() {
                        decoder.emit_disconnect(&mut out);
                    } else if source == Responses {
                        out.push_str(concat!("event: error\n", r#"data: {"type":"error","code":"bad_gateway","message":"Upstream stream failed","param":null}"#, "\n\n"));
                    } else if source == Gemini {
                        out.push_str(GEMINI_STREAM_ERROR);
                    } else if source == Claude {
                        out.push_str(concat!("event: error\n", r#"data: {"type":"error","error":{"type":"api_error","message":"Upstream stream failed"}}"#, "\n\n"));
                    } else {
                        out.push_str(concat!(r#"data: {"error":{"message":"Upstream stream failed","type":"server_error","code":"bad_gateway"}}"#, "\n\ndata: [DONE]\n\n"));
                    }
                }
                if !out.is_empty() { yield Ok::<_,Infallible>(out); }
                break;
            }
            if accounting.completion.is_some() || decoder.emitted_completion(&out) {
                // Retain only reported counters; normal termination still owns late usage.
                accounting.completion = decoder.completion_usage().and_then(canonical_usage);
                if accounting.completion.is_some() && let Some(request) = live.take() {
                    request.finish(false);
                }
            }
            if !out.is_empty(){yield Ok(out);}
            out=match next_stream(&mut response, &live, &mut decoder, stall, &mut capture).await {
                Ok(Some(bytes))=> {
                    if let Some(c) = &mut capture { c.push(&bytes); }
                    decoder.push(&bytes)
                },
                Ok(None)=> { eof = true; decoder.finish() },
                Err(e) => {
                    accounting.completion = None;
                    accounting.detail.finish(false, None, None);
                    if let Some(request) = live.take() {
                        request.finish(true);
                    }
                    if source == Gemini {
                        decoder.cancel();
                        yield Ok(GEMINI_STREAM_ERROR.to_owned());
                    } else {
                        yield Ok(decoder.abort(matches!(e, Error::Stop(Failure(504, _)))));
                    }
                    break;
                },
            };
        }
    };
    Ok((
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
            ("access-control-allow-origin", "*"),
        ],
        Body::from_stream(output),
    )
        .into_response())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChatMode {
    Stream,
    ForcedCollection,
    Json,
}

fn chat_mode(requested: Option<bool>, headers: &HeaderMap, forced: bool) -> ChatMode {
    if requested == Some(true) {
        return ChatMode::Stream;
    }
    if headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ua| ua.to_ascii_lowercase().contains("deepseek-tui"))
    {
        return ChatMode::Json;
    }
    if forced {
        return ChatMode::ForcedCollection;
    }
    let accepts = |mime: &str| {
        headers
            .get_all("accept")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .any(|v| v.contains(mime))
    };
    if requested == Some(false) || (accepts("application/json") && !accepts("text/event-stream")) {
        ChatMode::Json
    } else {
        ChatMode::Stream
    }
}

fn error_status(error: &Value) -> u16 {
    let status = &error["status"];
    status
        .as_f64()
        .or_else(|| status.as_str()?.trim().parse::<f64>().ok())
        .filter(|n| n.fract() == 0.0 && (400.0..=599.0).contains(n))
        .map_or(502, |n| n as u16)
}

#[derive(Clone, Copy)]
struct Formats {
    source: RequestFormat,
    target: RequestFormat,
}

use crate::sse::thinking;

fn reasoning_format(format: RequestFormat) -> &'static str {
    match format {
        OpenAi => "openai",
        Responses => "openai-responses",
        Claude => "claude",
        Gemini => "gemini",
    }
}

async fn attempt_scope(
    request: &mut Value,
    a: &Attempt<'_>,
    usage: &Usage,
    source: RequestFormat,
    target: RequestFormat,
    account_changed: bool,
) -> Option<thinking::Request> {
    use thinking::{ScopeInput, TrustedClient, TrustedSessions};

    // A keyless request has no verified client boundary, even on a local listener.
    let key = usage.key.as_deref()?;
    let model = a.model.trim_end().strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
        .map_or(a.model, |(base, _)| base.trim());
    let (format, adapter) = match target {
        OpenAi => ("openai", "chat"),
        Responses => ("openai-responses", "responses"),
        Claude => ("claude", "claude"),
        Gemini => (match a.provider {
            "gemini-cli" | "vertex" | "antigravity" => a.provider,
            _ => "gemini",
        }, "gemini"),
    };
    let mut policy = serde_json::json!({
        "enabled": true, "adapter": adapter, "scope": "connection", "recovery": "none"
    });
    match a.provider {
        "codex" | "claude" => {
            policy["protocol"] = if a.provider == "codex" { "codex" } else { "anthropic" }.into();
            policy["captureInExecutor"] = true.into();
            policy["recovery"] = "retry".into();
            if a.provider == "codex" {
                policy["scope"] = "session".into();
            }
        }
        "deepseek" => {
            policy["scope"] = "session".into();
            policy["textOnly"] = true.into();
        }
        "anthropic" => policy["protocol"] = "anthropic".into(),
        "grok-cli" | "xai" => policy["protocol"] = "grok".into(),
        "openrouter" => policy["preserveDetails"] = true.into(),
        "opencode-go" if target == Claude => {
            policy["textOnly"] = model.rsplit('/').next().and_then(|s| s.get(.."deepseek-".len()))
                .is_some_and(|s| s.eq_ignore_ascii_case("deepseek-")).into();
        }
        _ => {}
    }
    thinking::begin(&usage.pool, ScopeInput {
        provider: a.provider,
        model,
        connection_id: Some(&usage.connection),
        credentials: a.account,
        client: TrustedClient::VerifiedKey(key),
        sessions: TrustedSessions::default(),
        source_format: reasoning_format(source),
        target_format: format,
        account_changed,
        policy: &policy,
    }, request).await
}

fn strip_continuity(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    for message in messages {
        let Some(fields) = message.as_object_mut() else {
            continue;
        };
        for key in [
            "reasoning_signature",
            "reasoning_opaque",
            "encrypted_content",
            "thoughtSignature",
            "thought_signature",
            "signature",
            "reasoning_encrypted_content",
            "redactedContent",
            "reasoningOpaque",
            "reasoningEncryptedContent",
            "redactedData",
        ] {
            fields.remove(key);
            if let Some(reasoning) = fields.get_mut("reasoning").and_then(Value::as_object_mut) {
                reasoning.remove(key);
            }
        }
        fields.remove("thinking_blocks");
        if fields
            .get("reasoning_details")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    item["type"] == "reasoning.encrypted" || !item["signature"].is_null()
                })
            })
        {
            fields.remove("reasoning_details");
        }
        let trim_id = |value: &mut Value| {
            if let Value::String(id) = value
                && let Some(pos) = id.find("__thought__")
            {
                id.truncate(pos);
            }
        };
        if let Some(id) = fields.get_mut("tool_call_id") {
            trim_id(id);
        }
        if let Some(calls) = fields.get_mut("tool_calls").and_then(Value::as_array_mut) {
            for call in calls {
                if let Some(id) = call.get_mut("id") {
                    trim_id(id);
                }
                for path in [
                    "/extra_content/google",
                    "/provider_specific_fields",
                    "/function",
                ] {
                    if let Some(meta) = call.pointer_mut(path).and_then(Value::as_object_mut) {
                        meta.remove("thought_signature");
                    }
                }
            }
        }
    }
}

fn session_headers(headers: &HeaderMap, include_request_id: bool) -> Value {
    let mut selected = serde_json::json!({});
    for key in [
        "x-claude-code-session-id",
        "x-session-id",
        "session-id",
        "session_id",
        "x-amp-thread-id",
    ]
    .into_iter()
    .chain(include_request_id.then_some("x-client-request-id"))
    {
        if let Some(value) = headers.get(key).and_then(|v| v.to_str().ok()) {
            selected[key] = value.into();
        }
    }
    selected
}

fn anchor_claude_cache(body: &mut Value, truthy: impl Fn(&Value) -> bool) {
    const LIMIT: usize = 4;
    let mut slots = LIMIT;
    for key in ["system", "tools"] {
        let Some(blocks) = body.get_mut(key).and_then(Value::as_array_mut) else { continue };
        let last = blocks.iter().rposition(|b| key == "system" || b["defer_loading"] != true);
        for (i, block) in blocks.iter_mut().enumerate() {
            let Some(fields) = block.as_object_mut() else { continue };
            if Some(i) == last {
                fields.insert("cache_control".into(), serde_json::json!({"type":"ephemeral","ttl":"1h"}));
                slots -= 1;
            } else {
                fields.remove("cache_control");
            }
        }
    }
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    // Preserve the newest client markers when the remaining budget is already full.
    for msg in messages.iter_mut().rev() {
        let Some(content) = msg.get_mut("content") else { continue };
        if let Some(fields) = content.as_object_mut() {
            fields.remove("cache_control");
            *content = Value::Array(vec![content.take()]);
        }
        for block in content.as_array_mut().into_iter().flatten().rev() {
            if truthy(&block["cache_control"]) {
                if slots > 0 {
                    slots -= 1;
                } else if let Some(fields) = block.as_object_mut() {
                    fields.remove("cache_control");
                }
            }
        }
    }
    if slots == 0 { return; }

    let mut assistant = None;
    let mut fallback = None;
    let mut results = None;
    let len = messages.len();
    for (i, msg) in messages.iter_mut().enumerate() {
        let is_assistant = msg["role"] == "assistant";
        let final_user = i + 1 == len && msg["role"] == "user";
        let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) else { continue };
        let mut last = None;
        let mut has_result = false;
        for (j, block) in blocks.iter_mut().enumerate() {
            let Some(fields) = block.as_object_mut() else { continue };
            fields.remove("cache_control");
            match fields.get("type").and_then(Value::as_str) {
                Some("thinking" | "redacted_thinking") => continue,
                Some("tool_result") => has_result = true,
                _ => {}
            }
            last = Some((i, j));
        }
        if last.is_some() {
            fallback = last;
            if is_assistant { assistant = last; }
            if final_user && has_result { results = last; }
        }
    }
    for (i, j) in [assistant.or(fallback), results.filter(|_| assistant.is_some())].into_iter().flatten() {
        messages[i]["content"][j]["cache_control"] = serde_json::json!({"type":"ephemeral"});
    }
}

pub(super) async fn run(
    a: Attempt<'_>,
    usage: Usage,
    live: &mut Option<PendingRequest>,
    kimchi_backed: bool,
    retried_account: &mut Option<Value>,
) -> Result<Response, Error> {
    let log = ChatLog::new(&usage);
    let result = run_attempt(a, usage, live, kimchi_backed, log.clone(), retried_account).await;
    if let Err(error) = &result {
        let status = match error {
            Error::Stop(e) | Error::Request(e, _) | Error::Empty(e) | Error::Retry(e, _, _) => e.0,
            Error::PartialRateLimit => 429,
        };
        log.failure(&format!("ERROR {status}"));
    }
    result
}

fn antigravity_model(model: &str, body: &Value, catalog: &[providers::Model]) -> String {
    let split = |s: &str| s.trim_end().strip_suffix(')').and_then(|v| v.rsplit_once('('))
        .filter(|(_, level)| !level.is_empty() && !level.contains(')'))
        .map(|(base, level)| (base.trim().to_owned(), level.to_owned()));
    let explicit = split(model);
    let base = explicit.as_ref().map_or(model, |(base, _)| base.as_str());
    let level = explicit.as_ref().map(|(_, level)| level.as_str())
        .or_else(|| [&body["reasoning_effort"], &body["output_config"]["effort"], &body["reasoning"]["effort"]]
            .into_iter().filter_map(Value::as_str).find(|s| !s.is_empty()))
        .or_else(|| body["thinking"]["budget_tokens"].as_u64().filter(|n| *n > 0)
            .map(|n| if n > 16384 { "high" } else if n <= 4096 { "low" } else { "medium" }))
        .unwrap_or_default().trim().to_ascii_lowercase();
    let tiers: &[&str] = match level.as_str() {
        "max" => &["max", "xhigh", "high"], "xhigh" => &["xhigh", "high"],
        "minimal" => &["low"], "" => &[], other => &[other],
    };
    let hit = tiers.iter().enumerate().find_map(|(i, tier)| {
        let id = format!("{base}-{tier}");
        catalog.iter().find(|m| m.id == id && (i + 1 == tiers.len() || m.upstream.ends_with(&format!("({tier})"))))
            .map(|m| (m, *tier))
    });
    let Some(entry) = hit.map(|(m, _)| m).or_else(|| catalog.iter().find(|m| m.id == base)) else { return model.to_owned() };
    let upstream = if entry.upstream.is_empty() { entry.id } else { entry.upstream };
    let preset = split(upstream);
    let wire = preset.as_ref().map_or(upstream, |(id, _)| id.as_str());
    if let Some((_, suffix)) = &explicit { return format!("{wire}({suffix})"); }
    if let Some((_, suffix)) = &preset {
        let tier = hit.map(|(_, t)| t).unwrap_or_else(|| {
            if tiers.contains(&suffix.as_str()) { suffix } else { tiers.last().copied().unwrap_or(suffix) }
        });
        return format!("{wire}({tier})");
    }
    wire.to_owned()
}

async fn run_attempt(
    a: Attempt<'_>,
    usage: Usage,
    live: &mut Option<PendingRequest>,
    kimchi_backed: bool,
    log: ChatLog,
    retried_account: &mut Option<Value>,
) -> Result<Response, Error> {
    let Observed { usage, mut detail } = usage.into();
    detail.console = Some(log.clone());
    // Gate admission with the attempt snapshot; the repository rechecks before enqueueing.
    detail.finished = !std::env::var_os("ENABLE_REQUEST_LOGS")
        .map(|s| s.to_str().is_some_and(|v| v.eq_ignore_ascii_case("true")))
        .or_else(|| a.settings["enableObservability"].as_bool())
        .unwrap_or_else(|| std::env::var("OBSERVABILITY_ENABLED").as_deref() != Ok("false"));
    let entry = providers::lookup(a.provider);
    let extra = &a.account["providerSpecificData"];
    let custom = executors::is_openai_compatible_chat(a.provider, extra);
    let source = a.source;
    let kiro = entry.is_some_and(|p| p.id == "kiro");
    let commandcode = entry.is_some_and(|p| p.id == "commandcode");
    let ollama = entry.is_some_and(|p| p.format == "ollama");
    let cursor = entry.is_some_and(|p| p.id == "cursor" && p.format == "cursor");
    let ag_model = entry.filter(|p| p.id == "antigravity")
        .map(|p| antigravity_model(a.model, a.body, p.models.unwrap_or_default()));
    let target = if let Some((_, format)) = entry.and_then(|p| executors::opencode_protocol(p.id, a.model, source)) {
        format
    } else if let Some((_, format)) = executors::account_protocol(a.provider, source, a.model) {
        format
    } else if cursor {
        // These executors own conversion in both directions.
        OpenAi
    } else if kiro {
        if executors::kiro_create_mode(extra) {
            Responses
        } else {
            OpenAi
        }
    } else if (a.provider.starts_with("openai-compatible-") && !custom)
        || entry.is_some_and(|p| p.format == "openai-responses")
    {
        Responses
    } else if commandcode || ollama || custom || entry.is_some_and(|p| p.format == "openai") {
        OpenAi
    } else if a.provider.starts_with("anthropic-compatible-")
        || entry.is_some_and(|p| p.format == "claude")
    {
        Claude
    } else if entry.is_some_and(|p| translator::response_format(p.format, OpenAi) == Gemini) {
        Gemini
    } else {
        return Err(Error::Request(
            Failure(503, "Unsupported chat format".into()),
            None,
        ));
    };
    let mut request = a.body.clone();
    let compact = source == Responses && entry.is_some_and(|p| p.id == "codex")
        && request["_compact"] == true;
    if let Some(fields) = request.as_object_mut() {
        fields.remove("_compact");
    }
    let thinking_mode = &a.settings["providerThinking"][a.provider]["mode"];
    let truthy = |value: &Value| match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    };
    if request.is_object() && thinking_mode != "auto" {
        match thinking_mode.as_str() {
            Some("on") if !truthy(&request["thinking"]) => {
                request["thinking"] = serde_json::json!({"type":"enabled", "budget_tokens":10000});
            }
            Some("off") if !truthy(&request["thinking"]) => {
                request["thinking"] = serde_json::json!({"type":"disabled"});
            }
            _ if truthy(thinking_mode) && !truthy(&request["reasoning_effort"]) => {
                request["reasoning_effort"] = thinking_mode.clone();
            }
            _ => {}
        }
    }
    let saver = !a.headers.get_all("x-9router-token-saver").iter().any(|v| {
        v.to_str().map_or(true, |s| s.trim().eq_ignore_ascii_case("off"))
    });
    let rtk_enabled = saver && a.settings["rtkEnabled"] == true;
    let session = entry
        .filter(|p| commandcode || matches!(p.id, "gemini-cli" | "antigravity"))
        .map(|_| {
            let mut context = serde_json::json!({
                "connectionId": usage.connection,
                "providerSpecificData": {"workspaceId": extra["workspaceId"]},
            });
            context["rawHeaders"] = session_headers(a.headers, true);
            session_manager::resolve(a.body, &context)
        });
    // Resolve the client envelope before translation can create or remove a wrapper.
    let mut request_source = source;
    if source == OpenAi && request["userAgent"] == "antigravity" && request.get("request").is_some() {
        let path = usage.endpoint.strip_prefix("/api").unwrap_or(&usage.endpoint);
        if path != "/v1/chat/completions" || !request["input"].is_array() {
            request_source = match RequestFormat::detect_source(&request) {
                Some(Responses) => Responses,
                Some(Gemini) if truthy(&request["request"]["contents"]) => Gemini,
                _ => OpenAi,
            };
        }
        if request_source == OpenAi && target == OpenAi && !kiro
            && let Some(fields) = request.as_object_mut()
        {
            // Do not let the translator re-detect an overridden envelope.
            fields.remove("userAgent");
        }
    }
    let account_changed = super::chat::ACCOUNT_CHANGED.try_with(|changed| *changed).ok();
    let reasoning = match account_changed {
        Some(changed) if !compact && !kiro && target != OpenAi => {
            attempt_scope(&mut request, &a, &usage, request_source, target, changed).await
        }
        _ => None,
    };
    if reasoning.is_none() && target != OpenAi && !kiro {
        thinking::without_history(&mut request);
    } else if account_changed == Some(true) && reasoning.is_none() {
        strip_continuity(&mut request);
    }
    if request_source == Gemini {
        for path in ["/contents", "/request/contents"] {
            if let Some(turns) = request.pointer_mut(path).and_then(Value::as_array_mut) {
                thinking::clean_parts(turns);
            }
        }
    }
    if request_source == Responses || request["input"].is_array() {
        thinking::clean_input(&mut request);
    }
    // Cursor flattens tool results into user text during translation.
    let pre_translate_rtk = cursor && translator::rtk::compress_messages(&mut request, rtk_enabled);
    // Filter only this attempt's copy; the next fallback may accept the original media.
    request_source.strip_unsupported_modalities(&mut request, a.input_caps);
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    if target == Gemini || kiro || commandcode || ollama {
        let prefetch_policy = NetworkPolicy {
            unresolved_proxy: a.settings["outboundProxyEnabled"] == true
                || extra["connectionProxyEnabled"] == true || extra["strictProxy"] == true
                || extra["proxyPoolId"].as_str().is_some_and(|s| !s.is_empty())
                || extra["connectionProxyPoolId"].as_str().is_some_and(|s| !s.is_empty()),
            ..Default::default()
        };
        translator::prefetch::remote_images(&mut request, request_source, true, &prefetch_policy).await;
    }
    let requested = a.body["stream"].as_bool();
    let antigravity_client = source == OpenAi && request_source == Gemini;
    let gemini_client = request_source == Gemini;
    let model_kind = || {
        let model = a.model.trim();
        let base = model.strip_suffix(')')
            .and_then(|s| s.rsplit_once('('))
            .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
            .map_or(model, |(id, _)| id.trim_end());
        providers::models(a.provider)?
            .iter().find(|m| m.id == a.model || m.id == base).map(|m| m.kind)
    };
    let image_generation = entry
        .filter(|p| matches!(p.id, "antigravity" | "gemini-cli"))
        .is_some_and(|_| a.model.to_ascii_lowercase().contains("image") || model_kind() == Some("imageGen"));
    let forced = commandcode || entry.is_some_and(|p| p.force_stream || matches!(p.id, "qoder" | "qoder-cn"));
    let mode = if compact {
        // Codex still takes a streaming request, but compaction returns a JSON envelope.
        ChatMode::ForcedCollection
    } else if image_generation {
        ChatMode::Json
    } else if entry.is_some_and(|p| p.id == "openai") && !gemini_client && requested != Some(true) {
        // Official OpenAI has native JSON and defaults an omitted stream to false.
        ChatMode::Json
    } else if !gemini_client && requested != Some(true) && (commandcode || target == Responses) {
        ChatMode::ForcedCollection
    } else {
        match chat_mode(requested, a.headers, forced) {
            // Gemini skips forced collection, but Responses still uses SSE on the wire.
            ChatMode::ForcedCollection if gemini_client => ChatMode::Stream,
            ChatMode::Json if target == Responses => ChatMode::ForcedCollection,
            mode => mode,
        }
    };
    let upstream = mode != ChatMode::Json;
    let inline_error = |message: &str| Error::Request(Failure(400, message.into()), None);
    let request_target = if kiro { OpenAi } else { target };
    let post_rtk = rtk_enabled && !pre_translate_rtk && !commandcode;
    let gemini_rtk = post_rtk && request_source == Gemini && request_target != Gemini;
    if gemini_rtk {
        request = RequestFormat::gemini_rtk_chat(&request, a.model, upstream).map_err(inline_error)?;
        if !request.is_object() {
            return Err(inline_error("Invalid chat request"));
        }
        if request_target == Claude {
            request_source = OpenAi;
        }
    }
    let mut body = if kiro && matches!(request_source, Claude | OpenAi) {
        request
    } else {
        // Apply the model suffix only on the final RTK shape, retaining tool errors.
        let translation_source = if gemini_rtk && request_target == Responses {
            request = RequestFormat::gemini_rtk_responses(request);
            Responses
        } else if gemini_rtk {
            OpenAi
        } else {
            request_source
        };
        translation_source.try_translate(
            request_target,
            request,
            ag_model.as_deref().unwrap_or(a.model),
            upstream,
            RequestOptions {
                reasoning: a.reasoning,
                gemini_thinking: a.gemini_thinking,
                provider: match entry {
                    Some(p) if target == Gemini => p.id,
                    _ => a.provider,
                },
                account: Some(a.account),
                client_session_id: session.as_deref(),
                ..Default::default()
            },
        ).map_err(inline_error)?
    };
    if !body.is_object() {
        return Err(Error::Request(Failure(400, "Invalid chat request".into()), None));
    }
    if request_source == Responses || a.body["input"].is_array() {
        strip_continuity(&mut body);
    }
    // Translation only rewrites thinking across formats; same-format requests need it here.
    // Kiro maps thinking itself and must still see the client fields.
    if !kiro
        && request_source == target
        && !body["model"].as_str().unwrap_or(a.model).trim_end().ends_with(')')
        && !a.model.trim_end().ends_with(')')
        && !tool_deduper::native_passthrough(a.headers, a.body, a.provider)
    {
        translator::apply_thinking(target, a.model, &mut body, a.provider, a.reasoning);
    }
    if target == Claude {
        if tool_deduper::claude_passthrough(a.headers, a.body, a.provider) {
            let model = body["model"].as_str().unwrap_or(a.model).to_owned();
            translator::normalize_claude_passthrough(&mut body, &model, a.provider);
        } else {
            let max_output = translator::max_output(a.provider, a.model);
            let prefill = ["messages", "input", "contents"].iter()
                .find_map(|key| a.body[*key].as_array())
                .and_then(|turns| turns.last())
                .is_some_and(|turn| matches!(turn["role"].as_str(), Some("assistant" | "model")));
            translator::prepare_claude_request(&mut body, a.provider, max_output, prefill);
        }
    }
    // Translate client turns once, before adding Cursor's supplemental system prompts.
    if cursor {
        executors::translate_cursor(&mut body).map_err(transport)?;
    }
    tool_deduper::dedupe(&mut body, a.headers, a.body, a.model);
    if body["messages"].is_array() && model_kind() == Some("tts")
        && let Some(fields) = body.as_object_mut()
        && let Some(messages) = fields.get_mut("messages").and_then(Value::as_array_mut)
    {
        messages.retain(|msg| msg["role"] != "tool");
        fields.remove("tools");
    }
    if target == Claude && entry.is_some_and(|p| matches!(p.id, "minimax" | "minimax-cn"))
        && let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut)
    {
        for tool in tools {
            if tool.is_object() && !truthy(&tool["type"]) {
                tool["type"] = "custom".into();
            }
        }
    }
    // The executor converts CommandCode NDJSON back to OpenAI SSE.
    if commandcode {
        body = translator::commandcode::translate(&body, a.model, upstream, session.as_deref());
    }
    // Kiro resolves its replay key after translation, which may drop the original envelope.
    if kiro && !matches!(request_source, Claude | OpenAi) {
        for key in [
            "requestId",
            "prompt_cache_key",
            "session_id",
            "conversation_id",
        ] {
            body[key] = a.body[key].clone();
        }
        body["metadata"] = serde_json::json!({"user_id": a.body["metadata"]["user_id"]});
        body["request"] = serde_json::json!({"sessionId": a.body["request"]["sessionId"]});
    }
    // Replay and reconcile once, before either saver sees the conversation.
    let mut kiro_tool_names = None;
    if kiro {
        if request_source == Claude {
            let policy = NetworkPolicy {
                unresolved_proxy: a.settings["outboundProxyEnabled"] == true
                    || extra["connectionProxyEnabled"] == true || extra["strictProxy"] == true
                    || extra["proxyPoolId"].as_str().is_some_and(|s| !s.is_empty())
                    || extra["connectionProxyPoolId"].as_str().is_some_and(|s| !s.is_empty()),
                ..Default::default()
            };
            const IMAGE_TIMEOUT: Duration = Duration::from_secs(15);
            timeout(IMAGE_TIMEOUT, translator::kiro::inline_images(&mut body, a.model, &policy))
                .await.ok().flatten().ok_or_else(|| Error::Request(Failure(400,
                    "Unable to load remote image; use inline base64".into()), None))?;
        }
        let session = serde_json::json!({
            "connectionId": usage.connection,
            "id": a.account["id"],
            "rawHeaders": session_headers(a.headers, false),
        });
        let (payload, names) = translator::kiro::translate_for_account(
            &body,
            a.model,
            &session,
            request_source == Claude,
        )
        .ok_or_else(|| Error::Request(Failure(400, "Invalid upstream request".into()), None))?;
        kiro_tool_names = Some(names);
        body = payload;
    }
    if post_rtk {
        translator::rtk::compress_messages(&mut body, true);
    }
    let prompt_format = if kiro { OpenAi } else { target };
    if saver && a.settings["headroomEnabled"] == true {
        let model = if commandcode { &body["params"]["model"] } else { &body["model"] };
        let headroom_model = model.as_str().filter(|id| !id.is_empty()).unwrap_or(a.model).to_owned();
        let before = if tracing::enabled!(target: "HEADROOM", tracing::Level::DEBUG) {
            translator::rtk::headroom_size(&body)
        } else {
            None
        };
        prompt_format.compress_headroom(
            &usage.pool, a.settings, &headroom_model, a.body, &mut body, commandcode,
        ).await;
        if let Some(before) = before && let Some(after) = translator::rtk::headroom_size(&body) {
            tracing::debug!(target: "HEADROOM",
                body_before = before.body_bytes, body_after = after.body_bytes,
                messages_before = before.message_bytes, messages_after = after.message_bytes,
                tools_before = before.tool_schema_bytes, tools_after = after.tool_schema_bytes,
                "Headroom payload sizes in bytes");
        }
    }
    // Claude accepts is_error natively; the other wire formats do not.
    if gemini_rtk && !kiro && request_target != Claude {
        let key = if request_target == Responses { "input" } else { "messages" };
        for item in body[key].as_array_mut().into_iter().flatten() {
            if let Some(fields) = item.as_object_mut() {
                fields.remove("is_error");
            }
        }
    }
    let inserted_pairs = translator::rtk::inject_prompts(
        &mut body, prompt_format, a.settings, a.body, saver, !kiro, commandcode,
    );
    if inserted_pairs && entry.is_some_and(|p| p.id == "codex")
        && body["prompt_cache_key"].as_str().is_none_or(str::is_empty)
    {
        let context = serde_json::json!({
            "connectionId": usage.connection,
            "rawHeaders": session_headers(a.headers, true),
        });
        let seed = session_manager::resolve(a.body, &context);
        if !seed.is_empty() && seed != usage.connection {
            body["prompt_cache_key"] = seed.into();
        }
    }
    if a.settings["pxpipeEnabled"] == true {
        let (compressed, summary) = target
            .compress_pxpipe(&usage.pool, a.settings, a.model, &body)
            .await;
        if let Some(summary) = summary
            && let Some(fields) = detail.entry.as_object_mut()
        {
            fields.insert("pxpipe".into(), summary);
        }
        if let Some(compressed) = compressed {
            body = compressed;
        }
    }
    if tool_deduper::claude_passthrough(a.headers, a.body, a.provider) {
        anchor_claude_cache(&mut body, truthy);
    }
    let context = if kiro {
        Some(serde_json::json!({
            "connectionId": usage.connection,
            "rawHeaders": session_headers(a.headers, false),
        }))
    } else if a.provider == "opencode" {
        Some(free_session(&a, &usage.connection))
    } else if a.provider == "opencode-go" {
        use sha2::{Digest, Sha256};
        let session = a.headers.get("x-opencode-session").and_then(|h| h.to_str().ok())
            .map(str::trim).filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned).unwrap_or_else(|| {
                let context = serde_json::json!({
                    "connectionId": usage.connection,
                    "rawHeaders": session_headers(a.headers, true),
                });
                let seed = session_manager::resolve(a.body, &context);
                let digest = Sha256::digest(format!("opencode-go\0generic\0{seed}"));
                format!("ses_{}", &format!("{digest:x}")[..32])
            });
        Some(serde_json::json!({"__opencodeGoSession": session}))
    } else if a.provider == "kimchi" {
        Some(serde_json::json!({"__kimchiAnthropic": kimchi_backed}))
    } else {
        None
    };
    // Keep only a thread digest and the assigned turn across credential refresh.
    let mut grok = if entry.is_some_and(|p| p.id == "grok-cli") {
        executors::GrokRequest::new(a.body, &session_headers(a.headers, true))
    } else {
        executors::GrokRequest::default()
    };
    let fixed_provider = matches!(a.provider,
        "kiro" | "openrouter" | "deepseek" | "xai" | "qwencloud" | "openai" | "claude" | "antigravity" | "codex" | "cline" | "clinepass"
        | "gemini-cli" | "cursor" | "qoder" | "qoder-cn" | "vertex-partner"
        | "opencode-zen" | "grok-cli" | "kimi" | "kimi-coding" | "muse" | "kilocode" | "glm");
    let resolve_proxy = async |account: &Value| -> Result<Option<String>, Error> {
        let unavailable = || transport(TransportError::ProxyUnavailable);
        if !fixed_provider {
            return Ok(None);
        }
        if account["provider"] != a.provider {
            return Err(unavailable());
        }
        let extra = &account["providerSpecificData"];
        let pool_set = |id: &Value| !id.is_null() && id != "" && id != "__none__";
        let required = a.settings["outboundProxyEnabled"] == true
            || extra["connectionProxyEnabled"] == true || extra["strictProxy"] == true
            || pool_set(&extra["proxyPoolId"]) || pool_set(&extra["connectionProxyPoolId"]);
        // Unconfigured routes still resolve environment proxies at the actual destination.
        if !required {
            return Ok(None);
        }
        let proxy = crate::lib::oauth::RefreshError::saved_proxy(&usage.pool, account, a.provider)
            .await.map_err(|_| unavailable())?.ok_or_else(unavailable)?;
        Ok(Some(proxy))
    };
    let saved_proxy = resolve_proxy(a.account).await?;
    let may_refresh = a.account["authType"] == "oauth"
        && (fixed_provider || a.settings["outboundProxyEnabled"] != true);
    let aliases = entry.filter(|p| p.id == "opencode")
        .map(|_| executors::opencode_free_aliases(&mut body));
    if compact {
        body["_compact"] = true.into();
    }
    if target == Responses { thinking::clean_input(&mut body); }
    let kiro_chat = kiro && target == Responses && mode == ChatMode::Stream && source != Responses;
    let target = if kiro_chat { OpenAi } else { target };
    let prepared = kiro_tool_names.map(|names| (names, kiro_chat));
    let reasoning = reasoning.filter(|_| !image_generation);
    // Bind both dispatches to the resolved route, never to a client-supplied body field.
    let wire_model = ag_model.as_deref().map(|model| {
        model.trim_end().strip_suffix(')').and_then(|v| v.rsplit_once('('))
            .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
            .map_or(model, |(base, _)| base.trim_end())
    }).unwrap_or(a.model);
    let upstream_name = providers::upstream_name(a.provider, wire_model);
    if upstream_name.as_ref() != wire_model {
        let bare = body["model"].as_str().unwrap_or(wire_model);
        body["model"] = Value::String(providers::upstream_name(a.provider, bare).into_owned());
    }
    let wire_model = upstream_name.as_ref();
    let retry_body = may_refresh.then(|| body.clone());
    log.start(&a, target, &body, upstream);
    *live = Some(start_request(a.model, a.provider, &usage.connection));
    let mut response = dispatch(&a, wire_model, reasoning.clone(), body, upstream, a.account, context.as_ref(), &mut grok, saved_proxy.as_deref(), prepared.as_ref()).await?;
    let status = response.status().as_u16();
    let replay_allowed = |response: &reqwest::Response| {
        if kiro && response.status().is_success() {
            return false;
        }
        if compact || saved_proxy.is_some() {
            return response.status().is_client_error() && response.status().as_u16() != 408;
        }
        !commandcode || translator::response::commandcode::rejected(response)
    };
    if matches!(response.status().as_u16(), 401 | 403)
        && replay_allowed(&response)
        && !a.gemini_continued.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed))
        && let Some(body) = retry_body
        && let Some(latest) = super::chat::refresh_chat(&usage.pool, a.account, true)
            .await
            .map_err(Error::Stop)?
    {
        if kiro && (latest["id"] != a.account["id"] || latest["provider"] != a.account["provider"]
            || latest["isActive"] != true || !super::auth::same_account(a.account, &latest))
        {
            return Err(transport(TransportError::InvalidDestination));
        }
        if entry.is_some_and(|p| matches!(p.id, "kimi" | "xiaomi-tokenplan" | "xiaomi-mimo"))
            && (latest["provider"] != a.account["provider"] || latest["authType"] != a.account["authType"]
                || latest["id"] != a.account["id"] || latest["apiKey"] != a.account["apiKey"])
        {
            return Err(transport(TransportError::InvalidDestination));
        }
        if a.gemini_continued.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed)) {
            return Err(Error::Stop(Failure(502, "Upstream continuation interrupted".into())));
        }
        // Never resend a rejected turn over a different route after token rotation.
        if resolve_proxy(&latest).await? != saved_proxy {
            return Err(transport(TransportError::ProxyUnavailable));
        }
        if reasoning.is_some() && (latest["id"] != a.account["id"] || latest["provider"] != a.account["provider"]
            || latest["projectId"] != a.account["projectId"] || ["workspaceId", "chatgptAccountId", "accountId", "projectId"]
                .iter().any(|&key| latest["providerSpecificData"][key] != a.account["providerSpecificData"][key]))
        {
            return Err(transport(TransportError::InvalidDestination));
        }
        tracing::info!(target: "CHAT", "{} TOKEN REFRESHED · {}/{}", log.tag, log.provider, log.model);
        // A failed retry keeps the original rejection so fallback uses the first error.
        match dispatch(&a, wire_model, reasoning, body, upstream, &latest, context.as_ref(), &mut grok, saved_proxy.as_deref(), prepared.as_ref()).await {
            Ok(retried) if retried.status().is_success() => response = retried,
            Ok(mut retried) => {
                let status = retried.status().as_u16();
                if log.provider == "antigravity" && matches!(status, 401 | 403) {
                    let (raw, complete) = read_rejection(&mut retried).await;
                    let cause = if complete { google_denial(&raw) } else { "incomplete error response".to_owned() };
                    tracing::warn!(target: "CHAT", "antigravity retry after refresh HTTP {status}: {cause}");
                } else {
                    tracing::warn!(target: "CHAT", "{} | retry after refresh HTTP {status}", log.provider);
                }
            }
            Err(Error::Retry(_, _, _) | Error::Request(_, _)) => {
                tracing::warn!(target: "CHAT", "{} | retry after refresh failed", log.provider);
            }
            Err(Error::Empty(e)) => return Err(Error::Stop(e)),
            Err(e) => return Err(e),
        }
        *retried_account = Some(latest);
    }
    let source = if antigravity_client && mode == ChatMode::Stream && matches!(target, OpenAi | Claude | Gemini) {
        Gemini
    } else {
        source
    };
    if let Some(aliases) = aliases {
        response.extensions_mut().insert(aliases);
    }
    let no_replay = !replay_allowed(&response);
    let result = handle_response(a, mode, Observed { usage, detail }, response, Formats { source, target }, live).await;
    match result {
        Err(Error::Retry(e, _, _) | Error::Request(e, _) | Error::Empty(e)) if no_replay => {
            Err(Error::Stop(e))
        }
        other => other,
    }
}

async fn dispatch(
    a: &Attempt<'_>,
    wire_model: &str,
    reasoning: Option<thinking::Request>,
    body: Value,
    upstream: bool,
    account: &Value,
    context: Option<&Value>,
    grok: &mut executors::GrokRequest,
    saved_proxy: Option<&str>,
    prepared: Option<&(translator::kiro::ToolNames, bool)>,
) -> Result<reqwest::Response, Error> {
    let extra = &account["providerSpecificData"];
    let free_pool = a.provider == "opencode" && (extra["connectionProxyEnabled"] == true
        || !extra["connectionProxyPoolId"].is_null() || !extra["connectionProxyUrl"].is_null()
        || extra["strictProxy"] == true);
    let relay;
    let proxy = if free_pool {
        let unavailable = || Error::Stop(Failure(503, "Public provider proxy unavailable".into()));
        let pool = extra["connectionProxyPoolId"].as_str().unwrap_or_default().trim();
        let bypass = extra["connectionNoProxy"].as_str().ok_or_else(unavailable)?;
        // A strict pool cannot honor a bypass by sending the request directly.
        if account["provider"] != "opencode" || account["isActive"] != true
            || extra["connectionProxyEnabled"] != true || extra["strictProxy"] != true
            || matches!(pool, "" | "__none__")
            || bypass.split(',').any(|pattern| {
                let pattern = pattern.trim();
                let suffix = pattern.strip_prefix('.').unwrap_or(pattern);
                pattern == "*" || suffix.eq_ignore_ascii_case("opencode.ai") || suffix.eq_ignore_ascii_case("ai")
            })
        {
            return Err(unavailable());
        }
        let url = extra["connectionProxyUrl"].as_str().ok_or_else(unavailable)?;
        if !url.starts_with("https://") || url.contains('@') {
            return Err(unavailable());
        }
        if let Some(kind) = extra["relayPoolType"].as_str() {
            relay = crate::open_sse::lib::relay_route(kind, url).map_err(|_| unavailable())?;
            Some(relay.as_str())
        } else { Some(url) }
    } else {
        saved_proxy
    };
    let policy = NetworkPolicy {
        proxy,
        unresolved_proxy: saved_proxy.is_none() && (a.settings["outboundProxyEnabled"] == true
            || (proxy.is_none() && (extra["connectionProxyEnabled"] == true || extra["strictProxy"] == true
                || extra["connectionProxyPoolId"].as_str().is_some_and(|s| !matches!(s, "" | "__none__"))))
            || extra["proxyPoolId"].as_str().is_some_and(|s| !matches!(s, "" | "__none__"))),
        ..Default::default()
    };
    let claude_client = a.provider == "claude" || a.provider.starts_with("anthropic-compatible-");
    let mut scoped;
    let account = if context.is_some() || claude_client {
        scoped = account.clone();
        if let Some(fields) = context.and_then(Value::as_object) {
            for (key, value) in fields {
                scoped[key.as_str()] = value.clone();
            }
        }
        if scoped["connectionId"].is_null()
            && let Some(id) = scoped["id"].as_str().filter(|id| !id.is_empty())
        {
            scoped["connectionId"] = Value::String(id.to_owned());
        }
        if claude_client {
            let mut raw = serde_json::Map::new();
            for name in [
                "user-agent", "x-app", "anthropic-beta", "x-client-request-id",
                "x-claude-code-agent-id", "x-claude-code-parent-agent-id",
                "x-claude-code-session-id", "x-session-id", "session-id",
                "session_id", "x-amp-thread-id",
            ] {
                if let Some(value) = a.headers.get(name).and_then(|v| v.to_str().ok())
                    .filter(|v| !v.is_empty())
                {
                    raw.insert(name.to_owned(), Value::String(value.to_owned()));
                }
            }
            scoped["rawHeaders"] = Value::Object(raw);
        }
        &scoped
    } else {
        account
    };
    if a.provider == "opencode" {
        use tokio::time::{Instant, sleep, timeout_at};
        const ATTEMPTS: u64 = 8;
        const BASE_MS: u64 = 800;
        const MAX_MS: u64 = 4000;
        const JITTER_MS: u64 = 250;
        const BUDGET: Duration = Duration::from_secs(60);
        let deadline = Instant::now() + BUDGET;
        let mut attempt = 1;
        loop {
            if Instant::now() >= deadline { return Err(transport(TransportError::Timeout)); }
            let mut response = timeout_at(deadline, executors::execute_with_settings(
                a.provider, a.source, a.model, body.clone(), upstream, account, &policy, a.settings,
                grok, a.gemini_continued, reasoning.clone(),
            )).await.map_err(|_| transport(TransportError::Timeout))?.map_err(transport)?;
            // Only an explicit HTTP rejection is replayable, never a successful stream.
            if response.status().as_u16() != 429 || attempt >= ATTEMPTS {
                return Ok(response);
            }
            let header = retry_after(response.headers());
            let (raw, complete) = timeout_at(deadline, read_rejection(&mut response)).await.unwrap_or_default();
            drop(response);
            let jitter = uuid::Uuid::new_v4().as_u128() as u64 % JITTER_MS;
            let delay = Duration::from_millis((BASE_MS * attempt).min(MAX_MS) + jitter);
            // A stated wait is honored only when it fits the budget; a longer or
            // unparseable one falls through to the caller instead of stalling here.
            let stated = free_retry_wait(header.as_ref());
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait = stated.map_or(delay, |stated| stated.max(delay));
            // Any 429 that is not transient load shedding can mean the session was spent.
            if !complete || !free_overload(&raw) || stated.is_some_and(|s| s > remaining) || wait >= remaining {
                let mut error = classify(a.provider, 429, &String::from_utf8_lossy(&raw));
                if let Error::Request(_, h) | Error::Retry(_, _, h) = &mut error { *h = header; }
                return Err(error);
            }
            sleep(wait).await;
            attempt += 1;
        }
    }
    let send = executors::execute_with_settings(
        a.provider, a.source, wire_model, body, upstream, account, &policy, a.settings, grok, a.gemini_continued, reasoning,
    );
    match prepared {
        Some(scope) => translator::kiro::PREPARED.scope(scope.clone(), send).await,
        None => send.await,
    }
    .map_err(|err| match err {
        TransportError::Connection if saved_proxy.is_some() => transport(TransportError::ProxyUnavailable),
        other => transport(other),
    })
}

fn zero_content_json(value: &Value) -> bool {
    let truthy = |v: &Value| match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    };
    let text = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let items = |v: &Value| v.as_array().is_some_and(|a| !a.is_empty());
    if let Some(choices) = value["choices"].as_array() {
        let Some(choice) = choices.first() else {
            return true;
        };
        let message = if truthy(&choice["message"]) {
            &choice["message"]
        } else {
            &choice["delta"]
        };
        if !matches!(
            choice["finish_reason"].as_str(),
            Some("stop" | "length" | "tool_calls" | "function_call")
        ) && !text(&message["content"])
            && !items(&message["content"])
            && !items(&message["tool_calls"])
            && !truthy(&message["function_call"])
            && !text(&message["reasoning_content"])
        {
            return true;
        }
    }
    value["content"].as_array().is_some_and(|blocks| {
        let stop = &value["stop_reason"];
        (!truthy(stop) || matches!(stop.as_str(), Some("in_progress" | "incomplete")))
            && !blocks.iter().any(|block| {
                block["type"] == "tool_use" || (block["type"] == "text" && text(&block["text"]))
            })
    })
}

async fn handle_response(
    a: Attempt<'_>,
    mode: ChatMode,
    observed: impl Into<Observed>,
    mut response: reqwest::Response,
    formats: Formats,
    live: &mut Option<PendingRequest>,
) -> Result<Response, Error> {
    let Observed { usage, mut detail } = observed.into();
    if let Some(request) = live.as_ref() {
        request.touch();
    }
    if !response.status().is_success() {
        let delay = retry_after(response.headers());
        let mut error = rejection(a.provider, response).await;
        if let Error::Request(_, header) | Error::Retry(_, _, header) = &mut error {
            *header = delay;
        }
        return Err(error);
    }
    let claude_tools = response.extensions_mut().remove::<executors::ClaudeToolMap>()
        .map(|tools| tools.0).unwrap_or_default();
    let provider = providers::lookup(a.provider);
    let target = provider.map_or(formats.target, |entry| {
        translator::response_format(entry.format, formats.target)
    });
    let source = formats.source;
    let formats = Formats { source, target };
    let aliases = response.extensions_mut().remove::<translator::response::ToolAliases>().unwrap_or_default();
    let limits = upstream_limits(response.headers());
    let content_type = response.headers().get("content-type");
    let sse = content_type
        .and_then(|s| s.to_str().ok())
        .is_some_and(|s| s.starts_with("text/event-stream"));
    let executor_chat = target == OpenAi && provider.is_some_and(|p| matches!(p.id, "cursor" | "kiro"));
    if mode == ChatMode::Stream {
        if let Some(header) = content_type {
            let invalid_mime = || Error::Stop(Failure(502, "Invalid upstream content type".into()));
            let value = header.to_str().map_err(|_| invalid_mime())?.trim();
            let mime = value.split(';').next().unwrap_or_default().trim();
            let ollama_ndjson = mime.eq_ignore_ascii_case("application/x-ndjson")
                && provider.is_some_and(|entry| entry.format == "ollama");
            if response.headers().get_all("content-type").iter().nth(1).is_some()
                || (!value.is_empty()
                    && !mime.eq_ignore_ascii_case("text/event-stream")
                    && !mime.eq_ignore_ascii_case("application/json")
                    && !ollama_ndjson)
            {
                return Err(invalid_mime());
            }
        }
        let native_antigravity = provider.is_some_and(|entry| entry.format == "antigravity");
        let wrapped = target == Gemini && matches!(a.provider, "gemini-cli" | "antigravity");
        let native_wrapper = wrapped && source == Gemini && (native_antigravity
            || a.body["userAgent"] != "antigravity" || !a.body["request"]["contents"].is_array());
        let mut decoder = ChatStream::between_provider(
            source, target, a.body, native_antigravity, a.provider == "gemini" || wrapped,
            provider.map(|entry| entry.id),
        );
        decoder.set_response_model(a.model);
        decoder.set_tool_aliases(aliases);
        decoder.set_claude_tools(claude_tools);
        if target == OpenAi {
            decoder.track_chat_estimates(executor_chat);
        }
        if source == Responses
            && provider.is_some_and(|entry| matches!(entry.id, "bedrock" | "bedrock-xai"))
        {
            // Bedrock releases message_stop or [DONE] only after validating the entire EventStream.
            decoder.require_response_terminal();
        }
        let mut output = stream(
            formats,
            a.has_fallback && !provider.is_some_and(|p| p.id == "kiro"),
            response,
            decoder,
            wrapped && !native_wrapper && source != Claude,
            Observed { usage, detail },
            live,
        )
        .await?;
        output.headers_mut().extend(limits);
        return Ok(output);
    }
    let mut collector = ChatCollector::for_target(target);
    if executor_chat {
        collector.require_executor_finish();
    }
    if sse {
        collector.track_output();
    }
    let mut raw = Vec::new();
    let mut total = 0usize;
    let mut eof = true;
    let mut capture = observer(&mut response, target);
    let idle = if sse && target == Responses {
        crate::open_sse::executors::responses_json_idle()
    } else { STREAM_STALL_TIMEOUT };
    while let Some(chunk) = next(&mut response, live, idle).await? {
        total = total.saturating_add(chunk.len());
        if total > MAX_BUFFER {
            return Err(Error::Stop(Failure(
                502,
                "Upstream response too large".into(),
            )));
        }
        if let Some(c) = &mut capture { c.push(&chunk); }
        if sse {
            collector.push(&chunk);
            if collector.is_done() {
                eof = false;
                break;
            }
        } else {
            raw.extend_from_slice(&chunk)
        }
    }
    let (mut value, error_after_output, accepted, reported): (Value, bool, bool, bool) = if sse {
        let (value, after_output, accepted, reported) = collector.finish_with_progress(a.model);
        (value.ok_or_else(|| upstream_error(502))?, after_output, accepted, reported)
    } else {
        (serde_json::from_slice(&raw).map_err(|_| upstream_error(502))?, false, true, true)
    };
    if matches!(a.provider, "cline" | "clinepass")
        && value.get("success").and_then(Value::as_bool) == Some(true)
        && let Some(data) = value.get("data").filter(|v| v.is_object())
    {
        value = data.clone();
    }
    utils::claude_cloaking::decloak_tool_names(&mut value, &claude_tools);
    aliases.restore(&mut value);
    let error = value.get("error").filter(|v| !v.is_null()).or_else(|| {
        if target == Gemini {
            gemini_error(&value)
        } else {
            None
        }
    });
    if let Some(error) = error {
        let status = error_status(error);
        // CodeBuddy normalizes SSE 6004 to rate_limited before collection.
        if error_after_output {
            if status == 429 && error["code"] == "rate_limited" {
                return Err(Error::PartialRateLimit);
            }
            return Err(Error::Stop(Failure(status, "Upstream stream failed".into())));
        }
        return Err(classify(a.provider, status, &error.to_string()));
    }
    let cancelled = matches!(value["status"].as_str(), Some("cancelled" | "canceled"));
    if target == Responses {
        if value["status"] == "failed" || !value["output"].is_array() {
            return Err(upstream_error(502));
        }
    } else if target == Claude {
        if !sse && matches!(source, OpenAi | Responses) {
            let failed = |v: &Value| matches!(v.as_str(), Some("error" | "failed" | "cancelled" | "canceled"));
            if value["type"] == "error" || failed(&value["status"]) || failed(&value["stop_reason"]) {
                return Err(upstream_error(502));
            }
            let valid = if let Some(choices) = value.get("choices") {
                choices.as_array().is_some_and(|items| !items.is_empty() && items.iter().all(|choice| {
                    choice["message"].is_object() && choice["error"].is_null()
                        && !failed(&choice["finish_reason"])
                }))
            } else {
                value["content"].is_array() || (value["content"].is_null()
                    && (value["type"] == "message" || value["role"] == "assistant"
                        || value["stop_reason"].as_str().is_some_and(|reason| !reason.is_empty())))
            };
            if !valid {
                return Err(upstream_error(502));
            }
        } else if !value["content"].is_array() {
            return Err(upstream_error(502));
        }
    } else if target == Gemini {
        let payload = value.get("response").unwrap_or(&value);
        if !payload["candidates"].is_array()
            && !payload["promptFeedback"]["blockReason"].is_string()
        {
            return Err(upstream_error(502));
        }
    } else if !sse
        && !value["choices"].is_array()
        && (value.get("choices").is_some() || !value["usage"].is_object())
    {
        return Err(upstream_error(502));
    }
    let billable = if target == OpenAi && value["usage"]["estimated"] == true {
        let choice = &value["choices"][0];
        (!executor_chat || (matches!(choice["finish_reason"].as_str(), Some("stop" | "length" | "tool_calls"))
            && value["usage"]["completion_tokens"].is_u64()))
            && choice["message"].is_object() && value["usage"]["prompt_tokens"].is_u64()
            && ["prompt_tokens", "completion_tokens"].into_iter()
                .any(|key| value["usage"][key].as_u64().is_some_and(|n| n > 0))
            && !matches!(choice["finish_reason"].as_str(), Some("error" | "failed" | "cancelled" | "canceled"))
            && !matches!(value["status"].as_str(), Some("error" | "in_progress" | "queued"))
    } else {
        reported && value["usage"]["estimated"] != true
            && (target != Gemini || translator::response::gemini::metadata(&value)["estimated"] != true)
    };
    let tokens = if !billable {
        None
    } else if target == Gemini {
        canonical_usage(&usage.gemini_tokens(&value))
    } else {
        canonical_usage(&value["usage"])
    };
    let success = accepted && !cancelled && value["status"] != "failed"
        && !(target == Responses && matches!(value["status"].as_str(), Some("in_progress" | "queued")));
    let record_usage = success && billable;
    let complete = success && !error_after_output && !matches!(value["status"].as_str(),
        Some("incomplete" | "error" | "queued" | "in_progress")) && value["incomplete_details"].is_null();
    let commit = async {
        if complete {
            finish_observer(&mut response, capture, eof).await;
        }
    };
    let mut respond = |result: Value| {
        detail.finish(success, None, tokens.as_ref());
        let mut output = ([("access-control-allow-origin", "*")], Json(result)).into_response();
        output.headers_mut().extend(limits.clone());
        Ok(output)
    };
    let preserve_reasoning = a.provider == "opencode" && target == OpenAi;
    let mut thoughts = Vec::new();
    if preserve_reasoning && let Some(choices) = value.get_mut("choices").and_then(Value::as_array_mut) {
        for choice in choices {
            let mut thought = String::new();
            if let Some(message) = choice.get_mut("message").filter(|v| v.is_object()) {
                thought = utils::reasoning_text(message);
                if !thought.is_empty() { message["reasoning_content"] = Value::String(thought.clone()); }
            }
            thoughts.push(thought);
        }
    }
    let (mut result, empty) = if !sse {
        if value["status"] == "failed" {
            return Err(upstream_error(502));
        }
        let cancelled_empty = cancelled && target == Responses && !usable_output(&value, false);
        if source == Responses && target == Responses && a.body["_compact"] == true
            && provider.is_some_and(|p| p.id == "codex")
        {
            (value, cancelled_empty)
        } else {
            let result = translator::response::translate_direct_json(
                source, target, value, a.body, provider.is_some_and(|entry| entry.format == "antigravity"),
            );
            let empty = a.has_fallback && (cancelled_empty || zero_content_json(&result));
            (result, empty)
        }
    } else if mode == ChatMode::ForcedCollection {
        if value["status"] == "failed" {
            return Err(upstream_error(502));
        }
        let result = translate_collected(value, formats, a.body, &usage.model);
        let empty = a.has_fallback && zero_content_json(&result);
        (result, empty)
    } else if target == Responses && !cancelled && source != Gemini {
        // Combo inspects the returned JSON, not the upstream Responses output array.
        let result = translator::translate_response_for_request(source, target, value, a.body);
        let empty = match source {
            OpenAi => result["choices"].as_array().is_some_and(|choices| {
                choices.first().is_none_or(|choice| {
                    !matches!(
                        choice["finish_reason"].as_str(),
                        Some("stop" | "length" | "tool_calls" | "function_call")
                    ) && !usable(&choice["message"], false)
                })
            }),
            Claude => result["content"].as_array().is_some_and(|blocks| {
                matches!(
                    result["stop_reason"].as_str(),
                    None | Some("" | "in_progress" | "incomplete")
                ) && !blocks.iter().any(|block| {
                    block["type"] == "tool_use"
                        || (block["type"] == "text"
                            && block["text"].as_str().is_some_and(|s| !s.trim().is_empty()))
                })
            }),
            _ => false,
        };
        (result, empty)
    } else {
        let empty = a.has_fallback && match target {
            Responses => !usable_output(&value, false),
            Claude => value["stop_reason"] != "refusal" && !usable(&value, false),
            Gemini => !usable_gemini(&value),
            _ => value["choices"].as_array().is_some_and(|choices| choices.first().is_none_or(|choice| {
                !matches!(choice["finish_reason"].as_str(),
                    Some("stop" | "length" | "tool_calls" | "function_call" | "content_filter"))
                    && !usable(choice.get("message").unwrap_or(&choice["delta"]), false)
            })),
        };
        if empty {
            (value, true)
        } else if target == OpenAi && !value["choices"].as_array().is_some_and(|v| !v.is_empty()) {
            return Err(upstream_error(502));
        } else if target == Gemini || source == Responses {
            (translator::translate_response_for_request(source, target, value, a.body), false)
        } else {
            (translator::translate_response_between(source, target, value), false)
        }
    };
    // Bill the upstream snapshot once, never a translated estimate on a discarded attempt.
    if source == OpenAi && preserve_reasoning && let Some(choices) = result.get_mut("choices").and_then(Value::as_array_mut) {
        for (choice, thought) in choices.iter_mut().zip(thoughts) {
            if !thought.is_empty() && choice["message"].is_object() { choice["message"]["reasoning_content"] = thought.into(); }
        }
    }
    let discarded = a.has_fallback && empty;
    if record_usage && let Some(raw) = tokens.as_ref()
        && (!discarded || (reported && raw["estimated"] != true && !error_after_output))
    {
        usage.record(raw).await;
    }
    if discarded {
        return Err(Error::Empty(Failure(502, "Zero usable content".into())));
    }
    commit.await;
    respond(result)
}

#[cfg(test)]
async fn complete_json(
    value: Value,
    forced_collection: bool,
    usage: Usage,
    formats: Formats,
) -> Value {
    let model = usage.model.clone();
    usage.record_json(&value, formats.target == Gemini).await;
    if forced_collection {
        return translate_collected(value, formats, &Value::Null, &model);
    }
    translator::translate_response_between(formats.source, formats.target, value)
}

fn translate_collected(mut value: Value, formats: Formats, request: &Value, model: &str) -> Value {
    if formats.source != OpenAi || formats.target != OpenAi {
        return translator::response::translate_collected(
            formats.source, formats.target, value, request, model,
        );
    }
    // Collected chunks keep their finish reason and raw counters, unlike ordinary JSON.
    if let Some(choices) = value.get_mut("choices").and_then(Value::as_array_mut) {
        for choice in choices {
            if let Some(message) = choice.get_mut("message").and_then(Value::as_object_mut) {
                if message
                    .get("content")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    message.remove("reasoning_content");
                }
            }
        }
    }
    value
}

#[cfg(test)]
mod tests {
    const OPENAI: Formats = Formats {
        source: OpenAi,
        target: OpenAi,
    };
    use super::*;
    #[test]
    fn stream_defaults_and_accept_precedence() {
        use ChatMode::*;
        let mut headers = HeaderMap::new();
        assert_eq!(chat_mode(None, &headers, false), Stream);
        assert_eq!(chat_mode(None, &headers, true), ForcedCollection);
        headers.append("accept", "application/json".parse().unwrap());
        assert_eq!(chat_mode(None, &headers, false), Json);
        assert_eq!(chat_mode(Some(true), &headers, false), Stream);
        assert_eq!(chat_mode(None, &headers, true), ForcedCollection);
        assert_eq!(chat_mode(Some(true), &headers, true), Stream);
        headers.append("accept", "text/event-stream".parse().unwrap());
        assert_eq!(chat_mode(None, &headers, false), Stream);
        assert_eq!(chat_mode(Some(false), &headers, false), Json);
        assert_eq!(chat_mode(Some(false), &headers, true), ForcedCollection);
        headers.insert("user-agent", "DeepSeek-TUI/1".parse().unwrap());
        assert_eq!(chat_mode(None, &headers, false), Json);
        assert_eq!(chat_mode(Some(false), &headers, true), Json);
        assert_eq!(chat_mode(Some(true), &headers, false), Stream);
    }

    #[test]
    fn collected_error_uses_only_valid_status() {
        use serde_json::json;
        let mut collector = ChatCollector::default();
        collector.push(br#"data: {"error":{"status":"429","code":403}}"#);
        let value = collector.finish("demo").unwrap();
        let status = error_status(&value["error"]);
        assert!(matches!(
            classify("example", status, ""),
            Error::Retry(Failure(429, _), Cooldown::Backoff, _)
        ));
        assert_eq!(error_status(&json!({"code":429})), 502);
        for invalid in [json!(399), json!(600), json!(429.5), json!("bad")] {
            assert_eq!(error_status(&json!({"status":invalid,"code":429})), 502);
        }
        assert_eq!(error_status(&json!({"status":403})), 403);
    }

    #[test]
    fn distinguish_quota_and_request() {
        assert!(matches!(
            classify("groq", 413, "RATE_LIMIT_EXCEEDED"),
            Error::Retry(Failure(413, _), Cooldown::Backoff, _)
        ));
        assert!(matches!(
            classify("groq", 413, "payload too large"),
            Error::Request(_, _)
        ));
        assert!(matches!(
            classify("nvidia", 400, "degraded"),
            Error::Retry(_, Cooldown::Fixed(900), _)
        ));
        assert!(matches!(
            classify("other", 400, "degraded"),
            Error::Request(_, _)
        ));
    }
    #[test]
    fn preserve_content_before_terminal_error() {
        let content = "data: {\"choices\":[{\"delta\":{\"content\":\"mưa\"}}]}\n\n";
        let end = "data: {\"error\":{}}\n\ndata: [DONE]\n\n";
        assert_eq!(stream_error(content), None);
        assert_eq!(
            stream_error(&format!("{content}{end}")),
            Some(content.len())
        );
    }

    #[test]
    fn folds_cache_only_once() {
        let raw = serde_json::json!({"input_tokens":4,"output_tokens":1,"cache_read_input_tokens":2,
            "cache_creation_input_tokens":3,"cache_creation":{"ephemeral_1h_input_tokens":5}});
        let tokens = canonical_usage(&raw).unwrap();
        assert_eq!(tokens["prompt_tokens"], 9);
        assert_eq!(tokens["total_tokens"], 10);
        assert_eq!(tokens["cache_creation_1h_input_tokens"], 3);
        assert_eq!(canonical_usage(&tokens), Some(tokens));
        assert!(canonical_usage(&serde_json::json!({"total_tokens":42})).is_none());
    }

    fn example(pool: &sqlx::SqlitePool, model: &str) -> Usage {
        Usage {
            pool: pool.clone(),
            provider: "example".into(),
            model: model.into(),
            connection: "test".into(),
            endpoint: "/v1/chat/completions".into(),
            key: None,
        }
    }

    #[tokio::test]
    async fn json_and_collected_usage_use_repository_prices() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let usage_session = crate::db::start_usage_writes().unwrap();
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
            .bind(r#"{"demo":{"input":2,"output":3,"cached":1,"reasoning":4}}"#)
            .execute(&pool)
            .await
            .unwrap();
        let raw = serde_json::json!({"usage":{"prompt_tokens":10,"completion_tokens":2,
            "prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":1}}});
        sqlx::query("INSERT INTO apiKeys(id,key,createdAt,limitType,limitValue) VALUES('example','example',datetime('now'),'usd',0.000025)")
            .execute(&pool).await.unwrap();
        assert!(
            super::super::auth::access(&pool, Some("example"))
                .await
                .is_ok()
        );
        let mut usage = example(&pool, "demo");
        usage.key = Some("example".into());
        let mut collector = ChatCollector::default();
        collector.push(format!("data: {raw}\n\ndata: [DONE]\n\n").as_bytes());
        let snapshot = collector.finish("demo").unwrap();
        let regular = complete_json(snapshot.clone(), false, usage, OPENAI).await;
        assert!(matches!(
            super::super::auth::access(&pool, Some("example")).await,
            Err(Failure(429, _))
        ));
        assert_eq!(regular["usage"]["prompt_tokens"], 2010);
        let collected = complete_json(snapshot, true, example(&pool, "collected"), OPENAI).await;
        assert_eq!(collected["usage"], raw["usage"]);
        complete_json(
            serde_json::json!({}),
            false,
            example(&pool, "missing"),
            OPENAI,
        )
        .await;
        let rows: Vec<(String, i64, f64)> =
            sqlx::query_as("SELECT model,promptTokens,cost FROM usageHistory ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].1, 10);
        assert!((rows[0].2 - 0.000026).abs() < 1e-12);
        assert_eq!(rows[1].0, "collected");
        usage_session.flush_pending();
        crate::db::drain_usage_writes().await;
        drop(usage_session);
        pool.close().await;
    }

    #[tokio::test]
    async fn forced_tool_collection_preserves_provider_finish_reason() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let mut collector = ChatCollector::default();
        collector.push(br#"data: {"choices":[{"delta":{"tool_calls":[{"id":"c","function":{"name":"read"}}]},"finish_reason":"length"}]}

"#);
        let value = collector.finish("demo").unwrap();
        let regular = complete_json(value.clone(), false, example(&pool, "demo"), OPENAI).await;
        let forced = complete_json(value, true, example(&pool, "demo"), OPENAI).await;
        assert_eq!(regular["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(forced["choices"][0]["finish_reason"], "length");
        assert!(forced["choices"][0]["message"]["content"].is_null());
        pool.close().await;
    }

    async fn sample_response(
        pool: &sqlx::SqlitePool,
        model: &str,
        mode: ChatMode,
        mime: &str,
        data: reqwest::Body,
    ) -> Result<Response, Error> {
        sample_response_with_options(pool, model, mode, mime, data, OPENAI, false).await
    }

    async fn sample_response_with_options(
        pool: &sqlx::SqlitePool,
        model: &str,
        mode: ChatMode,
        mime: &str,
        data: reqwest::Body,
        formats: Formats,
        has_fallback: bool,
    ) -> Result<Response, Error> {
        let body = serde_json::json!({"model":model,"stream":mode == ChatMode::Stream});
        let attempt = Attempt {
            gemini_continued: None,
            input_caps: None,
            reasoning: None,
            gemini_thinking: None,
            source: formats.source,
            has_fallback,
            provider: "example",
            model,
            account: &Value::Null,
            settings: &Value::Null,
            body: &body,
            headers: &HeaderMap::new(),
        };
        let response = http::Response::builder()
            .header("content-type", mime)
            .body(data)
            .unwrap();
        handle_response(
            attempt,
            mode,
            example(pool, model),
            response.into(),
            formats,
            &mut None,
        )
        .await
    }

    #[tokio::test]
    async fn json_and_sse_responses_record_once_per_success() {
        use http_body_util::BodyExt;
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let usage_session = crate::db::start_usage_writes().unwrap();
        let responses = Formats {
            source: Responses,
            target: Responses,
        };
        let usage = json!({"prompt_tokens":3,"completion_tokens":0,"total_tokens":3});
        let blank = json!({"message":{"content":""},"finish_reason":"incomplete"});
        let tool = json!({"id":"call_a","type":"function","function":{"name":"weather","arguments":"{}"}});
        for (model, formats, input, zero) in [
            ("outputEmpty", responses, json!({"output":[]}), false),
            ("choicesEmpty", OPENAI, json!({"choices":[]}), true),
            ("text", OPENAI, json!({"choices":[{"message":{"content":"hello"},"finish_reason":"incomplete"}]}), false),
            ("tool", OPENAI, json!({"choices":[{"message":{"content":null,"tool_calls":[tool]},"finish_reason":"incomplete"}]}), false),
            ("usageOnly", OPENAI, json!({"usage":usage}), false),
            ("choicesUsage", OPENAI, json!({"choices":[],"usage":usage}), true),
            ("blank", OPENAI, json!({"choices":[blank]}), true),
            ("blankUsage", OPENAI, json!({"choices":[blank],"usage":usage}), true),
            ("blankStop", OPENAI, json!({"choices":[{"message":{"content":""},"finish_reason":"stop"}]}), false),
        ] {
            let result = sample_response_with_options(
                &pool,
                model,
                ChatMode::Json,
                "application/json",
                input.to_string().into(),
                formats,
                true,
            )
            .await;
            if zero {
                assert!(matches!(result, Err(Error::Empty(Failure(502, _)))), "{model}");
            } else {
                assert_eq!(result.ok().expect(model).status(), 200, "{model}");
            }
        }
        for reason in ["incomplete", "content_filter"] {
            let event = json!({"choices":[{"delta":{"content":" "},"finish_reason":reason}],"usage":usage});
            let result = sample_response_with_options(
                &pool,
                reason,
                ChatMode::ForcedCollection,
                "text/event-stream",
                format!("data: {event}\n\ndata: [DONE]\n\n").into(),
                OPENAI,
                true,
            )
            .await;
            assert!(matches!(result, Err(Error::Empty(Failure(502, _)))), "{reason}");
        }
        let claude = Formats {
            source: Claude,
            target: Claude,
        };
        let end_turn = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"role\":\"assistant\",\"content\":[]}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        );
        let response = sample_response_with_options(
            &pool,
            "endTurn",
            ChatMode::ForcedCollection,
            "text/event-stream",
            end_turn.into(),
            claude,
            true,
        )
        .await
        .ok()
        .unwrap();
        assert_eq!(response.status(), 200);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let message: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(message["stop_reason"], "end_turn");
        let cancelled = json!({"type":"response.cancelled","response":{
            "status":"cancelled","output":[],"usage":{"input_tokens":3,"output_tokens":0,"total_tokens":3}
        }});
        let response = sample_response_with_options(
            &pool,
            "cancelled",
            ChatMode::ForcedCollection,
            "text/event-stream",
            format!("data: {cancelled}\n\n").into(),
            responses,
            false,
        )
        .await
        .ok()
        .unwrap();
        assert_eq!(response.status(), 200);
        let json = r#"{"choices":[{"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":5}}"#;
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":5}}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":5}}\n\n",
            "data: [DONE]\n\ndata: [DONE]\n\n"
        );
        for (model, mode, mime, data) in [
            ("json", ChatMode::Json, "application/json", json),
            (
                "collected",
                ChatMode::ForcedCollection,
                "text/event-stream",
                sse,
            ),
            ("stream", ChatMode::Stream, "text/event-stream", sse),
        ] {
            let response = sample_response(&pool, model, mode, mime, data.into())
                .await
                .ok()
                .unwrap();
            assert_eq!(response.status(), 200);
            let streaming = mode == ChatMode::Stream;
            let expected = if streaming {
                "text/event-stream"
            } else {
                "application/json"
            };
            assert_eq!(response.headers()["content-type"], expected);
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            if streaming {
                let text = std::str::from_utf8(&bytes).unwrap();
                assert_eq!(text.matches("data: [DONE]").count(), 1);
                assert!(text.trim_end().ends_with("data: [DONE]"));
                assert!(!text.contains("\"error\""));
                let first = text.lines().next().unwrap().strip_prefix("data: ").unwrap();
                let event: Value = serde_json::from_str(first).unwrap();
                assert_eq!(event["choices"][0]["delta"]["content"], "hello");
            } else {
                let result: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(result["choices"][0]["message"]["content"], "hello");
                assert_eq!(result["usage"]["completion_tokens"], 5);
            }
        }
        let rejected =
            r#"{"error":{"status":429},"usage":{"prompt_tokens":11,"completion_tokens":5}}"#;
        let result = sample_response(
            &pool,
            "rejected",
            ChatMode::Json,
            "application/json",
            rejected.into(),
        )
        .await;
        assert!(matches!(result, Err(Error::Retry(Failure(429, _), _, _))));
        let rows: Vec<(String, i64, i64)> = sqlx::query_as(
            "SELECT model,promptTokens,completionTokens FROM usageHistory ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                ("usageOnly".to_owned(), 3, 0),
                ("choicesUsage".to_owned(), 3, 0),
                ("blankUsage".to_owned(), 3, 0),
                ("incomplete".to_owned(), 3, 0),
                ("content_filter".to_owned(), 3, 0),
                ("json".to_owned(), 11, 5),
                ("collected".to_owned(), 11, 5),
                ("stream".to_owned(), 11, 5),
            ]
        );
        example(&pool, "cacheReadOnly")
            .record(&json!({"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":25}))
            .await;
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, rows.len() as i64);
        usage_session.flush_pending();
        crate::db::drain_usage_writes().await;
        drop(usage_session);
        pool.close().await;

        let native_usage = json!({
            "input_tokens":100,"output_tokens":2,
            "input_tokens_details":{"cached_tokens":25},"cache_read_input_tokens":25
        });
        for (case, formats, input, expected_usage) in [
            (
                "usage-claude-json",
                claude,
                json!({
                    "id":"msg_demo","type":"message","role":"assistant","model":"demo",
                    "content":[{"type":"text","text":"a"}],"stop_reason":"end_turn",
                    "usage":native_usage
                }),
                json!({"input_tokens":2100,"output_tokens":2,"cache_read_input_tokens":25}),
            ),
            (
                "usage-responses-json",
                responses,
                json!({
                    "id":"resp_demo","object":"response","model":"demo",
                    "status":"completed","output":[],"usage":native_usage
                }),
                json!({"input_tokens":2100,"output_tokens":2,"input_tokens_details":{"cached_tokens":25}}),
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let pool = crate::db::open(dir.path()).await.unwrap();
            let usage_session = crate::db::start_usage_writes().unwrap();
            sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
                .bind(r#"{"demo":{"input":2,"output":3,"cached":1,"reasoning":4}}"#)
                .execute(&pool)
                .await
                .unwrap();
            let response = sample_response_with_options(
                &pool,
                "demo",
                ChatMode::Json,
                "application/json",
                input.to_string().into(),
                formats,
                false,
            )
            .await
            .ok()
            .expect(case);
            assert_eq!(response.status(), 200, "{case}");
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(result["usage"], expected_usage, "{case}");

            let rows: Vec<(i64, i64, String, f64)> = sqlx::query_as(
                "SELECT promptTokens,completionTokens,tokens,cost FROM usageHistory",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(rows.len(), 1, "{case}");
            let (prompt, completion, tokens, cost) = &rows[0];
            assert_eq!((*prompt, *completion), (100, 2), "{case}");
            assert_eq!(
                serde_json::from_str::<Value>(tokens).unwrap(),
                json!({
                    "prompt_tokens":100,"completion_tokens":2,"total_tokens":102,
                    "cached_tokens":25,"cache_creation_input_tokens":0
                }),
                "{case}"
            );
            assert!((cost - 0.000181).abs() < 1e-12, "{case}");
            usage_session.flush_pending();
            crate::db::drain_usage_writes().await;
            drop(usage_session);
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn stream_keeps_seven_token_input_estimate_after_late_usage() {
        use http_body_util::BodyExt;
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let usage_session = crate::db::start_usage_writes().unwrap();
        // The compact request with model "ok" and stream enabled is 28 UTF-16 units.
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":1}}\n\n",
            "data: [DONE]\n\n"
        );
        let response = sample_response(
            &pool,
            "ok",
            ChatMode::Stream,
            "text/event-stream",
            sse.into(),
        )
        .await
        .ok()
        .unwrap();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let mut events = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("data: "));
        let finish: Value = serde_json::from_str(events.next().unwrap()).unwrap();
        assert_eq!(
            finish["usage"],
            serde_json::json!({
                "prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"estimated":true
            })
        );
        let trailer: Value = serde_json::from_str(events.next().unwrap()).unwrap();
        assert_eq!(trailer["usage"]["prompt_tokens"], 8);
        assert_eq!(events.next(), Some("[DONE]"));
        let rows: Vec<i64> = sqlx::query_scalar("SELECT promptTokens FROM usageHistory")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(rows, [2007]);
        usage_session.flush_pending();
        crate::db::drain_usage_writes().await;
        drop(usage_session);
        pool.close().await;
    }

    #[tokio::test]
    async fn stream_only_records_clean_terminal_usage() {
        use http_body_util::BodyExt;
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let usage_session = crate::db::start_usage_writes().unwrap();
        let first =
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"finish_reason\":\"stop\"}]}\n\n";
        let trailer =
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":1}}\n\n";
        for (model, end) in [
            ("cancel", "data: [DONE]\n\n"),
            ("error", "data: {\"error\":{}}\n\n"),
            ("read_error", ""),
            ("ok", "data: [DONE]\n\ndata: [DONE]\n\n"),
        ] {
            let (released, mut upstream) = tokio::sync::oneshot::channel::<()>();
            let chunks = async_stream::stream! {
                let _guard = released;
                for chunk in [first, trailer] {
                    yield Ok::<_, std::io::Error>(chunk);
                }
                if model == "read_error" {
                    yield Err(std::io::Error::other("interrupted"));
                } else {
                    yield Ok(end);
                }
            };
            let response = http::Response::new(reqwest::Body::wrap_stream(chunks)).into();
            let mut body = stream(
                OPENAI,
                false,
                response,
                ChatStream::default(),
                false,
                example(&pool, model),
                &mut None,
            )
            .await
            .ok()
            .unwrap()
            .into_body();
            body.frame().await.unwrap().unwrap();
            if model == "cancel" {
                use tokio::sync::oneshot::error::TryRecvError;
                assert_eq!(upstream.try_recv(), Err(TryRecvError::Empty));
                drop(body);
                assert_eq!(upstream.try_recv(), Err(TryRecvError::Closed));
                continue;
            }
            let bytes = body.collect().await.unwrap().to_bytes();
            let output = std::str::from_utf8(&bytes).unwrap();
            assert_eq!(output.matches("data: [DONE]").count(), 1);
            assert_eq!(output.contains("\"error\""), model != "ok");
        }
        let content = "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n";
        for (model, end) in [
            ("unread", "data: [DONE]\n\n"),
            ("drained", "data: [DONE]\n\n"),
            ("unread_error", "data: {\"error\":{}}\n\ndata: [DONE]\n\n"),
            ("unread_cancel", ""),
        ] {
            let body = sample_response(
                &pool,
                model,
                ChatMode::Stream,
                "text/event-stream",
                format!("{content}{trailer}{end}").into(),
            )
            .await
            .ok()
            .unwrap()
            .into_body();
            if model == "drained" {
                body.collect().await.unwrap();
            } else {
                drop(body);
            }
        }
        let rows: Vec<(String, i64)> =
            sqlx::query_as("SELECT model,promptTokens FROM usageHistory ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            [
                ("ok".to_owned(), 2000),
                ("unread".to_owned(), 8),
                ("drained".to_owned(), 8),
            ]
        );

        let messages = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"role\":\"assistant\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"a\"}}\n\n"
        );
        let message_end = "data: {\"type\":\"message_stop\"}\n\n";
        let chat_end = "data: [DONE]\n\n";
        for (alias, target, prefix, stop, late, end) in [
            ("br", Claude, messages,
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":8,\"output_tokens\":1}}\n\n",
                "", message_end),
            ("br", Claude, messages,
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
                "data: {\"type\":\"message_delta\",\"delta\":{},\"usage\":{\"input_tokens\":8,\"output_tokens\":1}}\n\n", message_end),
            ("brx", OpenAi, content,
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":1}}\n\n",
                "", chat_end),
            ("brx", OpenAi, "", first, trailer, chat_end),
        ] {
            // Exercise the SSE boundary after AWS decoding, not a transport read failure.
            let error = if target == Claude {
                concat!(
                    "event: error\n",
                    r#"data: {"type":"error","error":{"type":"api_error","message":"Bedrock stream ended mid-frame"}}"#,
                    "\n\n"
                )
            } else {
                concat!(
                    r#"data: {"error":{"type":"api_error","message":"Bedrock stream ended mid-frame","code":"api_error"}}"#,
                    "\n\n"
                )
            };
            for (outcome, terminal) in [
                ("read_error", None),
                ("ok", Some(end)),
                ("sse_error", Some(error)),
            ] {
                let failed = outcome != "ok";
                let timing = if late.is_empty() { "same" } else { "late" };
                let model = format!("{alias}-{timing}-{outcome}");
                let body = serde_json::json!({"model":model,"stream":true,"input":"hi"});
                let attempt = Attempt {
                    gemini_continued: None,
                    input_caps: None,
                    reasoning: None,
                    gemini_thinking: None,
                    source: Responses,
                    has_fallback: false,
                    provider: alias,
                    model: &model,
                    account: &Value::Null,
                    settings: &Value::Null,
                    body: &body,
                    headers: &HeaderMap::new(),
                };
                let chunks = async_stream::stream! {
                    for chunk in [prefix, stop, late] {
                        if !chunk.is_empty() {
                            yield Ok::<_, std::io::Error>(chunk);
                        }
                    }
                    if let Some(chunk) = terminal {
                        yield Ok(chunk);
                    } else {
                        yield Err(std::io::Error::other("interrupted"));
                    }
                };
                let response = http::Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(reqwest::Body::wrap_stream(chunks))
                    .unwrap();
                let usage = Usage {
                    provider: providers::lookup(alias).unwrap().id.into(),
                    endpoint: "/v1/responses".into(),
                    ..example(&pool, &model)
                };
                let response = handle_response(
                    attempt,
                    ChatMode::Stream,
                    usage,
                    response.into(),
                    Formats { source: Responses, target },
                    &mut None,
                )
                .await
                .ok()
                .expect(&model);
                let bytes = response.into_body().collect().await.unwrap().to_bytes();
                let output = std::str::from_utf8(&bytes).unwrap();
                assert_eq!(output.matches("event: error\n").count(), usize::from(failed), "{model}");
                assert_eq!(output.matches("event: response.completed\n").count(), usize::from(!failed), "{model}");
                let mut completed = output
                    .lines()
                    .filter_map(|line| line.strip_prefix("data: "))
                    .map(|data| serde_json::from_str::<Value>(data).unwrap())
                    .filter(|event| event["type"] == "response.completed");
                if !failed {
                    let event = completed.next().expect(&model);
                    let usage = &event["response"]["usage"];
                    assert_eq!(usage["input_tokens"], 8, "{model}");
                    assert_eq!(usage["output_tokens"], 1, "{model}");
                    assert_eq!(usage["total_tokens"], 9, "{model}");
                }
                assert!(completed.next().is_none(), "{model}");
                let recorded: Vec<(i64, i64)> = sqlx::query_as(
                    "SELECT promptTokens,completionTokens FROM usageHistory WHERE model = ?",
                )
                .bind(&model)
                .fetch_all(&pool)
                .await
                .unwrap();
                if failed {
                    assert!(recorded.is_empty(), "{model}");
                } else {
                    assert_eq!(recorded, [(8, 1)], "{model}");
                }
            }
        }

        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
            .bind(r#"{"demo":{"input":2,"output":3,"cached":1,"reasoning":4}}"#)
            .execute(&pool)
            .await
            .unwrap();
        let input = r#"event: message_start
data: {"type":"message_start","message":{"id":"msg_demo","type":"message","role":"assistant","model":"demo","content":[],"stop_reason":null,"usage":{"input_tokens":100,"output_tokens":0,"input_tokens_details":{"cached_tokens":25},"cache_read_input_tokens":25}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}

"#;
        let body = serde_json::json!({"model":"demo","stream":true});
        let attempt = Attempt {
            gemini_continued: None,
            input_caps: None,
            reasoning: None,
            gemini_thinking: None,
            source: Claude,
            has_fallback: false,
            provider: "example",
            model: "demo",
            account: &Value::Null,
            settings: &Value::Null,
            body: &body,
            headers: &HeaderMap::new(),
        };
        let response = http::Response::builder()
            .header("content-type", "text/event-stream")
            .body(reqwest::Body::from(input))
            .unwrap();
        let response = handle_response(
            attempt,
            ChatMode::Stream,
            Usage {
                endpoint: "/v1/messages".into(),
                ..example(&pool, "demo")
            },
            response.into(),
            Formats { source: Claude, target: Claude },
            &mut None,
        )
        .await
        .ok()
        .expect("native Claude SSE");
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let events: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str(data).unwrap())
            .collect();
        let kinds: Vec<_> = events.iter().map(|event| event["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["message_start", "content_block_start", "content_block_delta",
            "content_block_stop", "message_delta", "message_stop"]);
        let start = &events[0]["message"]["usage"];
        assert_eq!(start["input_tokens"], 100);
        assert_eq!(start["cache_read_input_tokens"], 25);
        assert_eq!(start["input_tokens_details"]["cached_tokens"], 25);
        assert_eq!(start["output_tokens"], 0);
        assert_eq!(events[4]["usage"], serde_json::json!({"output_tokens":2}));

        let rows: Vec<(i64, i64, String, f64)> = sqlx::query_as(
            "SELECT promptTokens,completionTokens,tokens,cost FROM usageHistory WHERE provider='example' AND model='demo'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 1);
        let (prompt, completion, tokens, cost) = &rows[0];
        assert_eq!((*prompt, *completion), (125, 2));
        let stored: Value = serde_json::from_str(tokens).unwrap();
        assert_eq!(stored["prompt_tokens"], 125);
        assert_eq!(stored["cached_tokens"], 25);
        assert_eq!(stored["completion_tokens"], 2);
        assert_eq!(stored["total_tokens"], 127);
        assert_eq!(stored["cache_creation_input_tokens"], 0);
        assert!((*cost - 0.000231).abs() < 1e-12);

        let with_details = r#"event: response.completed
data: {"type":"response.completed","response":{"id":"resp_demo","object":"response","model":"demo","status":"completed","output":[],"usage":{"input_tokens":100,"output_tokens":2,"input_tokens_details":{"cached_tokens":25},"cache_read_input_tokens":25}}}

"#;
        let cache_read_only = r#"event: response.completed
data: {"type":"response.completed","response":{"id":"resp_demo","object":"response","model":"demo","status":"completed","output":[],"usage":{"input_tokens":100,"output_tokens":2,"cache_read_input_tokens":25}}}

"#;
        for (index, (input, cached, expected_cost)) in [
            (with_details, 25, 0.000181),
            (cache_read_only, 0, 0.000206),
        ]
        .into_iter()
        .enumerate()
        {
            let attempt = Attempt {
                gemini_continued: None,
                input_caps: None,
                reasoning: None,
                gemini_thinking: None,
                source: Responses,
                has_fallback: false,
                provider: "example",
                model: "demo",
                account: &Value::Null,
                settings: &Value::Null,
                body: &body,
                headers: &HeaderMap::new(),
            };
            let response = http::Response::builder()
                .header("content-type", "text/event-stream")
                .body(reqwest::Body::from(input))
                .unwrap();
            let response = handle_response(
                attempt,
                ChatMode::Stream,
                Usage {
                    // Separate equal token counts even when both writes land in the same millisecond.
                    connection: format!("responses-{index}"),
                    endpoint: "/v1/responses".into(),
                    ..example(&pool, "demo")
                },
                response.into(),
                Formats { source: Responses, target: Responses },
                &mut None,
            )
            .await
            .ok()
            .expect("native Responses SSE");
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let output = std::str::from_utf8(&bytes).unwrap();
            let events: Vec<_> = output.lines().filter(|line| line.starts_with("event:")).collect();
            assert_eq!(events, ["event: response.completed"]);
            let payload = |s: &str| {
                s.lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .map(|data| serde_json::from_str::<Value>(data).unwrap())
                    .collect::<Vec<_>>()
            };
            let output = output.trim_end().strip_suffix("data: [DONE]").expect("terminal SSE marker");
            assert_eq!(payload(output), payload(input));

            let rows: Vec<(i64, i64, String, f64)> = sqlx::query_as(
                "SELECT promptTokens,completionTokens,tokens,cost FROM usageHistory WHERE provider='example' AND model='demo' AND endpoint='/v1/responses' ORDER BY rowid",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(rows.len(), index + 1);
            let (prompt, completion, tokens, cost) = &rows[index];
            assert_eq!((*prompt, *completion), (100, 2));
            let stored: Value = serde_json::from_str(tokens).unwrap();
            assert_eq!(stored, serde_json::json!({
                "prompt_tokens":100,"completion_tokens":2,"total_tokens":102,
                "cached_tokens":cached,"cache_creation_input_tokens":0
            }));
            assert!((*cost - expected_cost).abs() < 1e-12);
        }
        usage_session.flush_pending();
        crate::db::drain_usage_writes().await;
        drop(usage_session);
        pool.close().await;
    }
}
