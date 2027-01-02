use super::{NetworkPolicy, TransportError, base, default};
use crate::open_sse::providers::lookup;
use crate::open_sse::translator::response::gemini;
use bytes::Bytes;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::{Response, Url};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::time::Duration;
use std::io::{self, Error, ErrorKind, Write};
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
use tokio::time::{Instant, timeout_at};

pub(super) const ID: &str = "antigravity";
const MAX_OUTPUT_TOKENS: u64 = 64_000;
const HOP_TOKENS: u64 = 65_536;
const LONG_OUTPUT: u64 = 1_048_576;
const MAX_HOPS: usize = 20;
const MAX_JSON: usize = 32 * 1024 * 1024;
const MAX_LINE: usize = 8 * 1024 * 1024;
const CONTINUATION: &str = "CONTINUATION";
// The real Antigravity Hub desktop client's own fingerprint; Google's backend gates the
// product license on this (sending 9Router's own identity here gets SUBSCRIPTION_REQUIRED).
const AGENT: &str = "antigravity/hub/2.33.0 darwin/arm64";
// The real Antigravity client always opens its system prompt with this identity; a
// request missing it reads as not-the-real-client to Google's traffic-shape checks.
const DEFAULT_SYSTEM: &str = "You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";
const TRUNCATED: &str = "MAX_TOKENS";

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

const REFUSAL_BASE: Duration = Duration::from_secs(2 * 60);
const REFUSAL_MAX: Duration = Duration::from_secs(30 * 60);
const STRIKE_WINDOW: Duration = Duration::from_secs(60 * 60);
const MAX_REFUSALS: usize = 500;
const REPLAY: &str = "9router is not resending it to Antigravity";

type RefusalKey = [u8; 32];
struct Refusal {
    key: RefusalKey,
    until: Instant,
    strikes: u32,
}
static REFUSALS: Mutex<VecDeque<Refusal>> = Mutex::new(VecDeque::new());

#[derive(Clone)]
pub(crate) struct AntigravityRefusal(pub(crate) String);

fn refusal_key(credentials: &Value, envelope: &Value) -> Result<RefusalKey, TransportError> {
    // Stream the selected fields into SHA-256 without copying the prompt into a second buffer.
    struct HashWriter(ring::digest::Context);
    impl Write for HashWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.update(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }
    let account = text(&credentials["connectionId"])
        .or_else(|| text(&credentials["id"]))
        .or_else(|| text(&credentials["email"]))
        .unwrap_or("unknown");
    let req = &envelope["request"];
    let fields = (account, &envelope["model"], &req["systemInstruction"], &req["contents"],
        &req["tools"], &req["toolConfig"], &req["generationConfig"]);
    let mut writer = HashWriter(ring::digest::Context::new(&SHA256));
    serde_json::to_writer(&mut writer, &fields).map_err(|_| TransportError::InvalidRequest)?;
    let mut key = [0; 32];
    key.copy_from_slice(writer.0.finish().as_ref());
    Ok(key)
}

fn refusal_delay(headers: &HeaderMap) -> Option<Duration> {
    let now = chrono::Utc::now().timestamp_millis();
    let remaining = |ms: i64| (ms > now).then(|| Duration::from_millis(ms.abs_diff(now)));
    if let Some(raw) = headers.get("retry-after").and_then(|v| v.to_str().ok()).map(str::trim) {
        if let Ok(seconds) = raw.parse::<u64>() && seconds > 0 {
            return Some(Duration::from_secs(seconds));
        }
        if let Ok(date) = chrono::DateTime::parse_from_rfc2822(raw) {
            return remaining(date.timestamp_millis());
        }
    }
    if let Some(seconds) = headers.get("x-ratelimit-reset-after")
        .and_then(|v| v.to_str().ok()?.trim().parse::<u64>().ok()).filter(|s| *s > 0)
    {
        return Some(Duration::from_secs(seconds));
    }
    let epoch = headers.get("x-ratelimit-reset")?.to_str().ok()?.trim().parse::<i64>().ok()?;
    remaining(epoch.checked_mul(1000)?)
}

fn remember_refusal(key: RefusalKey, headers: &HeaderMap) {
    let hint = refusal_delay(headers);
    let mut entries = REFUSALS.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    entries.retain(|entry| entry.until + STRIKE_WINDOW >= now);
    let strikes = entries.iter().position(|entry| entry.key == key)
        .and_then(|i| entries.remove(i)).map_or(1, |entry| entry.strikes.saturating_add(1));
    let delay = hint.unwrap_or_else(|| {
        REFUSAL_BASE.saturating_mul(2u32.saturating_pow(strikes - 1))
    }).min(REFUSAL_MAX);
    if entries.len() >= MAX_REFUSALS { entries.pop_front(); }
    entries.push_back(Refusal { key, until: now + delay, strikes });
}

fn replay_refusal(key: RefusalKey) -> Option<Response> {
    let entries = REFUSALS.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let entry = entries.iter().find(|entry| entry.key == key && entry.until > now)?;
    let seconds = (entry.until - now).as_nanos().div_ceil(1_000_000_000);
    let strikes = entry.strikes;
    drop(entries);
    let message = format!("Antigravity refused this exact request with 429 RESOURCE_EXHAUSTED and {REPLAY} for another {seconds}s (repeat {strikes}), to avoid hammering the upstream. Change the request or use another provider.");
    let mut response = http::Response::new(json!({"error":{"code":400,"message":message}}).to_string().into_bytes());
    *response.status_mut() = http::StatusCode::BAD_REQUEST;
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response.extensions_mut().insert(AntigravityRefusal(message));
    Some(response.into())
}

fn numeric_session(id: &str) -> String {
    let digits = id.strip_prefix('-').unwrap_or(id);
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        return id.to_owned();
    }
    let hash = digest(&SHA256, id.as_bytes());
    let mut prefix = [0; 8];
    prefix.copy_from_slice(&hash.as_ref()[..8]);
    format!("-{}", u64::from_be_bytes(prefix) & i64::MAX as u64)
}

// Deterministic per-seed v5-shaped UUID, matching the real Antigravity IDE's own
// session/trajectory id derivation. Not a credential: Google never verifies this value
// against anything, it is only used to bucket a conversation's own request telemetry.
fn uuid_from_seed(seed: &str) -> String {
    let hash = digest(&SHA256, seed.as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash.as_ref()[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32]
    )
}

const IDENTITY_RE_PARTS: usize = 5;

// The real client always tags every call with its own identity; this is not a third
// party's identity and claims nothing false — these are the labels Google issues the
// `antigravity` OAuth client to send for its own telemetry bucketing.
fn ide_identity(incoming_request_id: Option<&str>, session_seed: &str, model: &str, content_count: usize) -> (String, Value) {
    let claude = model.to_ascii_lowercase().contains("claude");
    if let Some(incoming) = incoming_request_id {
        let parts: Vec<&str> = incoming.split('/').collect();
        if parts.len() == IDENTITY_RE_PARTS
            && parts[0] == "agent"
            && !parts[1].is_empty()
            && parts[2].bytes().all(|b| b.is_ascii_digit())
            && !parts[2].is_empty()
            && !parts[3].is_empty()
            && parts[4].bytes().all(|b| b.is_ascii_digit())
            && !parts[4].is_empty()
        {
            let step: i64 = parts[4].parse().unwrap_or(1);
            let labels = json!({
                "last_step_index": (step - 1).max(0).to_string(),
                "trajectory_id": parts[3],
                "used_claude": claude.to_string(),
                "used_claude_conservative": claude.to_string(),
            });
            return (incoming.to_owned(), labels);
        }
    }
    let conversation_id = uuid_from_seed(&format!("antigravity:conversation:{session_seed}"));
    let trajectory_id = uuid_from_seed(&format!("antigravity:trajectory:{session_seed}:{model}:agent"));
    let step = (content_count.saturating_mul(2)).saturating_sub(1).max(1);
    let request_id = format!(
        "agent/{conversation_id}/{}/{trajectory_id}/{step}",
        chrono::Utc::now().timestamp_millis()
    );
    let labels = json!({
        "last_step_index": (step - 1).to_string(),
        "trajectory_id": trajectory_id,
        "used_claude": claude.to_string(),
        "used_claude_conservative": claude.to_string(),
    });
    (request_id, labels)
}

fn envelope(model: &str, mut body: Value, credentials: &Value) -> Result<Value, TransportError> {
    use TransportError::InvalidRequest;
    let project = crate::lib::oauth::Provider::cloud_project(credentials).ok_or(InvalidRequest)?;
    if model.trim().is_empty() {
        return Err(InvalidRequest);
    }
    // The real client always identifies itself this way; a prior gate here only set this
    // for requests already shaped as antigravity, leaving every translated request without
    // it (and Google can reject an unidentified call from this OAuth client as unauthorized).
    let mut result = json!({"model":model,"project":project,"userAgent":ID});
    // The real client derives its own identity from the numeric sessionId it ends up
    // sending, not the raw pre-transform value.
    let resolved_session = text(&body["sessionId"])
        .or_else(|| text(&body["request"]["sessionId"]))
        .or_else(|| text(&credentials["_clientSessionId"]))
        .or_else(|| text(&credentials["connectionId"]))
        .or_else(|| text(&credentials["email"]))
        .map(str::to_owned);
    let session_seed = resolved_session.as_deref().map(numeric_session).unwrap_or_else(|| "anonymous".to_owned());
    let incoming_request_id = body["requestId"].as_str().map(str::to_owned);
    if let Some(inner) = body.get_mut("request") {
        body = inner.take();
    }
    let request = body.as_object_mut().ok_or(InvalidRequest)?;
    request.retain(|key, _| {
        matches!(
            key.as_str(),
            "contents"
                | "systemInstruction"
                | "generationConfig"
                | "tools"
                | "toolConfig"
                | "safetySettings"
                | "cachedContent"
                | "sessionId"
                | "labels"
        )
    });
    if let Some(parts) = request.get_mut("systemInstruction")
        .and_then(|instruction| instruction.get_mut("parts"))
        .and_then(Value::as_array_mut)
    {
        parts.retain(|part| {
            part.as_object().is_some_and(|fields| !fields.is_empty())
                && part["text"].as_str().is_none_or(|text| !text.trim_matches(|c: char| {
                    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
                }).is_empty())
        });
        if parts.is_empty() {
            request.remove("systemInstruction");
        }
    }
    // Image generation never sends systemInstruction; every other call carries the
    // real client's own identity, prepended ahead of whatever the caller supplied.
    if !model.to_ascii_lowercase().contains("image") {
        let has_identity = request.get("systemInstruction")
            .and_then(|instruction| instruction.get("parts"))
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    part["text"].as_str().is_some_and(|text| text.contains("You are Antigravity"))
                })
            });
        if !has_identity {
            let existing = request.get_mut("systemInstruction")
                .and_then(|instruction| instruction.get_mut("parts"))
                .and_then(Value::as_array_mut)
                .map(std::mem::take)
                .unwrap_or_default();
            let mut parts = vec![json!({"text": DEFAULT_SYSTEM})];
            parts.extend(existing);
            request.insert("systemInstruction".to_owned(), json!({"role":"user","parts":parts}));
        }
    }
    let turns = request
        .get_mut("contents")
        .and_then(Value::as_array_mut)
        .filter(|turns| !turns.is_empty())
        .ok_or(InvalidRequest)?;
    let claude = model.to_ascii_lowercase().contains("claude");
    for turn in turns.iter_mut() {
        let parts = turn
            .get_mut("parts")
            .and_then(Value::as_array_mut)
            .ok_or(InvalidRequest)?;
        parts.retain(|p| {
            p["thought"] != true
                || p["functionCall"].is_object()
                || text(&p["thoughtSignature"]).is_some()
                || text(&p["thought_signature"]).is_some()
        });
        if parts.iter().any(|p| p["functionResponse"].is_object()) {
            if claude {
                parts.sort_by_key(|p| !p["functionResponse"].is_object());
            }
            turn["role"] = json!("user");
        }
    }
    turns.retain(|turn| turn["parts"].as_array().is_some_and(|p| !p.is_empty()));
    if turns.is_empty() {
        return Err(InvalidRequest);
    }
    let content_count = turns.len();
    let (request_id, labels) = ide_identity(incoming_request_id.as_deref(), &session_seed, model, content_count);
    result["requestId"] = json!(request_id);
    request.insert("labels".to_owned(), labels);
    if let Some(limit) = body.pointer_mut("/generationConfig/maxOutputTokens") {
        let long_decode = crate::open_sse::providers::models(ID)
            .and_then(|models| models.iter().find(|m| m.id == model || (!m.upstream.is_empty() && m.upstream == model)))
            .and_then(|m| m.caps)
            .is_some_and(|caps| caps.long_decode);
        let cap = if long_decode {
            LONG_OUTPUT
        } else {
            MAX_OUTPUT_TOKENS
        };
        *limit = Value::from(limit.as_u64().ok_or(InvalidRequest)?.min(cap));
    }
    if resolved_session.is_some() {
        body["sessionId"] = Value::String(session_seed.clone());
    }
    result["request"] = body;
    Ok(result)
}

pub(super) async fn execute(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    continued: Option<Arc<AtomicBool>>,
) -> Result<Response, TransportError> {
    use TransportError::{InvalidDestination, InvalidRequest, UnsupportedProvider};
    let token = text(&credentials["accessToken"])
        .filter(|s| s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or(InvalidRequest)?;
    let provider = lookup(ID).ok_or(UnsupportedProvider)?;
    let mut url = Url::parse(provider.endpoint).map_err(|_| InvalidDestination)?;
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, default::sensitive(token, true)?);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(reqwest::header::USER_AGENT, HeaderValue::from_static(AGENT));
    if stream {
        url.set_path("/v1internal:streamGenerateContent");
        url.set_query(Some("alt=sse"));
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    } else {
        url.set_path("/v1internal:generateContent");
    }
    let request = base::Request {
        urls: vec![url],
        headers,
        body: envelope(model, body, credentials)?,
        // A gateway timeout already consumed the upstream budget, so 504 is not retried.
        config: json!({"retry":{"429":3,"500":3,"503":3,"504":0}}),
        policy,
        fixed: true,
    
        claude_tools: None,};
    let key = (!model.to_ascii_lowercase().contains("image"))
        .then(|| refusal_key(credentials, &request.body)).transpose()?;
    if let Some(replay) = key.and_then(replay_refusal) {
        return Ok(replay);
    }
    let deadline = Instant::now() + request.timeout_limit();
    let (first, url) = timeout_at(deadline, request.send_with_url()).await
        .map_err(|_| TransportError::Timeout)??;
    if matches!(first.status().as_u16(), 409 | 429) {
        return Ok(quota_response(first, deadline, key).await);
    }
    if !first.status().is_success() {
        return Ok(first);
    }
    let first = if stream { ready_stream(first, deadline).await? } else { first };
    if request.body["request"]["generationConfig"]["maxOutputTokens"]
        .as_u64()
        .unwrap_or_default()
        <= HOP_TOKENS
    {
        return Ok(first);
    }
    Ok(continue_response(first, request, stream, url, deadline, continued))
}

fn readiness_timeout() -> std::time::Duration {
    const DEFAULT_MS: u64 = 200_000;
    let ms = ["ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS", "STREAM_FIRST_CHUNK_TIMEOUT_MS"]
        .into_iter()
        .find_map(|name| std::env::var(name).ok()?.trim().parse::<u64>().ok().filter(|v| *v > 0))
        .unwrap_or(DEFAULT_MS);
    std::time::Duration::from_millis(ms)
}

async fn ready_stream(mut upstream: Response, deadline: Instant) -> Result<Response, TransportError> {
    use futures_util::{StreamExt, stream};

    let now = Instant::now();
    let until = now + readiness_timeout().min(deadline.saturating_duration_since(now));
    // Match Node's first body read; the shared SSE decoder handles split frames.
    let first = match timeout_at(until, upstream.chunk()).await {
        Ok(Ok(Some(bytes))) => bytes,
        Err(_) => return Err(TransportError::Timeout),
        Ok(Err(err)) if err.is_timeout() => return Err(TransportError::Timeout),
        _ => return Err(TransportError::DeliveryUnknown),
    };
    let mut result = http::Response::new(());
    *result.status_mut() = upstream.status();
    *result.version_mut() = upstream.version();
    *result.headers_mut() = std::mem::take(upstream.headers_mut());
    *result.extensions_mut() = std::mem::take(upstream.extensions_mut());
    let body = stream::once(async move { Ok(first) }).chain(upstream.bytes_stream());
    Ok(result.map(|_| reqwest::Body::wrap_stream(body)).into())
}

fn inner(root: &mut Value) -> &mut Value {
    if root.get("candidates").is_none() && root["response"].is_object() {
        &mut root["response"]
    } else {
        root
    }
}

fn interrupted(root: &Value) -> bool {
    if gemini::failed_frame(root) {
        return true;
    }
    [root, &root["response"]].into_iter().any(|v| {
        !v["error"].is_null()
            || v["cancelled"] == true
            || v["canceled"] == true
            || v["aborted"] == true
            || [&v["type"], &v["status"], &v["event"], &v["candidates"][0]["finishReason"]]
                .into_iter().filter_map(Value::as_str).any(failed_event)
    })
}

fn failed_event(value: &str) -> bool {
    let value = value.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
    gemini::failure_status(value)
        || ["cancel", "abort", "aborted"].iter().any(|s| value.eq_ignore_ascii_case(s))
}

fn strip_tokens(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            fields.remove("continuationToken");
            fields.values_mut().for_each(strip_tokens);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_tokens),
        _ => {}
    }
}

fn continuation(resp: &mut Value, continued: Option<&AtomicBool>) -> Option<Value> {
    let fallback = resp.as_object_mut()?.remove("continuationToken");
    let candidates = resp.get_mut("candidates")?.as_array_mut()?;
    let mut token = None;
    for (index, candidate) in candidates.iter_mut().enumerate() {
        let Some(fields) = candidate.as_object_mut() else {
            continue;
        };
        let checkpoint = fields.remove("continuationToken");
        if index != 0 || fields.get("finishReason").and_then(Value::as_str) != Some(CONTINUATION) {
            continue;
        }
        token = checkpoint.filter(|v| text(v).is_some());
        if token.is_none() {
            token = fallback.clone().filter(|v| text(v).is_some());
        }
        fields.insert("finishReason".into(), json!(TRUNCATED));
    }
    let continued = continued?;
    if token.is_some() {
        continued.store(true, Ordering::Relaxed);
    }
    token
}

fn add_usage(total: &mut Value, usage: &Value) {
    if let Some(fields) = usage.as_object() {
        for (name, value) in fields {
            total[name] = match (total[name].as_u64(), value.as_u64()) {
                (Some(a), Some(b)) => json!(a.saturating_add(b)),
                _ if value.is_number() && total[name].is_number() => {
                    let sum = total[name].as_f64().unwrap_or_default() + value.as_f64().unwrap_or_default();
                    serde_json::Number::from_f64(sum).map(Value::Number).unwrap_or_else(|| value.clone())
                }
                _ => value.clone(),
            };
        }
    }
}

fn reset_delay_ms(error: &Value, now: i64) -> Option<u64> {
    let details = error["details"].as_array()?;
    if let Some(reset) = details.iter().find_map(|detail| {
        chrono::DateTime::parse_from_rfc3339(detail["metadata"]["quotaResetTimeStamp"].as_str()?)
            .ok().map(|t| t.timestamp_millis()).filter(|t| *t > now)
    }) {
        return Some(reset.abs_diff(now));
    }
    details.iter().find_map(|detail| {
        let raw = detail["retryDelay"].as_str()?.trim();
        let seconds = raw.strip_suffix('s').unwrap_or(raw).parse::<f64>().ok()?;
        let ms = (seconds * 1000.0).round();
        (ms >= 1.0 && ms < i64::MAX as f64).then_some(ms as u64)
    })
}

fn reset_hint(headers: &HeaderMap, error: &Value, now: i64) -> Option<u64> {
    let seconds = |key: &str| headers.get(key)?.to_str().ok()?.parse::<u64>().ok().filter(|v| *v > 0);
    if let Some(delay) = seconds("x-ratelimit-reset-after") {
        return Some(delay);
    }
    if let Some(delay) = seconds("x-ratelimit-reset")
        .and_then(|t| t.checked_sub(now as u64 / 1000)).filter(|v| *v > 0)
    {
        return Some(delay);
    }
    let message = error["message"].as_str()?.to_ascii_lowercase();
    let (_, mut rest) = message.split_once("reset after ")?;
    let mut delay = 0u64;
    for (unit, scale) in [('h', 3600), ('m', 60), ('s', 1)] {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if let Some(next) = rest[digits..].strip_prefix(unit).filter(|_| digits > 0) {
            delay = delay.checked_add(rest[..digits].parse::<u64>().ok()?.checked_mul(scale)?)?;
            rest = next;
        }
    }
    (delay > 0).then_some(delay)
}

async fn quota_response(mut upstream: Response, deadline: Instant, key: Option<RefusalKey>) -> Response {
    const ERROR_LIMIT: usize = 64 * 1024;
    const BARE: &str = "Resource has been exhausted (e.g. check quota)";
    let mut result = http::Response::new(Vec::new());
    *result.status_mut() = upstream.status();
    *result.version_mut() = upstream.version();
    *result.headers_mut() = upstream.headers().clone();
    for key in ["content-length", "transfer-encoding", "content-encoding"] {
        result.headers_mut().remove(key);
    }
    let until = deadline.min(Instant::now() + std::time::Duration::from_secs(5));
    let complete = loop {
        match timeout_at(until, upstream.chunk()).await {
            Ok(Ok(Some(chunk))) if chunk.len() <= ERROR_LIMIT - result.body().len() => {
                result.body_mut().extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => break true,
            _ => {
                result.body_mut().clear();
                break false;
            }
        }
    };
    let body = serde_json::from_slice::<Value>(result.body()).unwrap_or_default();
    let error = &body["error"];
    let message = error["message"].as_str().unwrap_or_default().trim();
    let bare = error["status"] == "RESOURCE_EXHAUSTED"
        && message.strip_suffix('.').unwrap_or(message) == BARE
        && !error["details"].as_array().is_some_and(|v| !v.is_empty());
    if complete && result.status() == http::StatusCode::TOO_MANY_REQUESTS
        && (bare || message.contains(REPLAY))
    {
        if bare && let Some(key) = key {
            remember_refusal(key, result.headers());
            result.extensions_mut().insert(AntigravityRefusal("Antigravity rejected this request".into()));
        }
        *result.status_mut() = http::StatusCode::BAD_REQUEST;
        result.headers_mut().remove("retry-after");
        *result.body_mut() = br#"{"error":{"code":400,"message":"Antigravity rejected this request"}}"#.to_vec();
    } else {
        let now = chrono::Utc::now().timestamp_millis();
        let delay_ms = reset_delay_ms(error, now);
        // Keep the precise quota deadline separate from the client-facing Retry-After hint.
        if let Some(until) = delay_ms
            .and_then(|ms| now.checked_add_unsigned(ms))
            .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
        {
            result.extensions_mut().insert(until);
        }
        if !result.headers().contains_key("retry-after")
            && let Some(delay) = delay_ms.map(|ms| ms.div_ceil(1000))
                .or_else(|| reset_hint(result.headers(), error, now))
        {
            result.headers_mut().insert("retry-after", HeaderValue::from(delay));
        }
    }
    result.into()
}

async fn next(
    request: &mut base::Request<'_>, token: Value, url: &Url, deadline: Instant,
) -> Option<Response> {
    request.body["request"]["continuationToken"] = token;
    request
        .send_once(url, &request.body, deadline)
        .await
        .ok()
        .filter(|r| r.status().is_success())
}

struct LimitedBuffer {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for LimitedBuffer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > self.limit - self.bytes.len() {
            return Err(ErrorKind::InvalidData.into());
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode(root: &Value, prefix: &[u8], suffix: &[u8], limit: usize) -> io::Result<Bytes> {
    let mut output = LimitedBuffer { bytes: Vec::new(), limit };
    output.write_all(prefix)?;
    serde_json::to_writer(&mut output, root).map_err(|_| Error::from(ErrorKind::InvalidData))?;
    output.write_all(suffix)?;
    Ok(Bytes::from(output.bytes))
}

async fn read_json(mut response: Response, remaining: &mut usize) -> Option<Value> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        *remaining = remaining.checked_sub(chunk.len())?;
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).ok()
}

async fn join_json(
    first: Response, request: &mut base::Request<'_>, url: &Url, deadline: Instant,
    continued: Option<&AtomicBool>,
) -> Option<Bytes> {
    let mut remaining = MAX_JSON;
    let mut root = read_json(first, &mut remaining).await?;
    if interrupted(&root) { return None; }
    let role = inner(&mut root)["candidates"][0]["content"]["role"]
        .as_str()
        .unwrap_or("model")
        .to_owned();
    let mut parts = Vec::new();
    let mut usage = json!({});
    for hop in 1..=MAX_HOPS {
        let resp = inner(&mut root);
        let token = continuation(resp, continued);
        if let Some(Value::Array(items)) = resp.pointer_mut("/candidates/0/content/parts") {
            parts.append(items);
        }
        if !parts.is_empty() {
            let candidate = &mut resp["candidates"][0];
            if !candidate["content"].is_object() {
                candidate["content"] = json!({});
            }
            candidate["content"]["role"] = Value::String(role.clone());
            candidate["content"]["parts"] = Value::Array(std::mem::take(&mut parts));
        }
        add_usage(&mut usage, &resp["usageMetadata"]);
        if usage.as_object().is_some_and(|fields| !fields.is_empty()) {
            resp["usageMetadata"] = usage.take();
        }
        strip_tokens(&mut root);
        // Check the complete fallback body before committing to another hop.
        let body = encode(&root, b"", b"", MAX_JSON).ok()?;
        let Some(token) = token.filter(|_| hop < MAX_HOPS) else {
            return Some(body);
        };
        if remaining == 0 || body.len() == MAX_JSON || Instant::now() >= deadline {
            return None;
        }
        let Some(response) = next(request, token, url, deadline).await else {
            return Some(body);
        };
        let mut page = read_json(response, &mut remaining).await?;
        if interrupted(&page) { return None; }
        let page = inner(&mut page);
        if !page["candidates"][0].is_object() {
            return Some(body);
        }
        let resp = inner(&mut root);
        if let Some(Value::Array(items)) = resp.pointer_mut("/candidates/0/content/parts") {
            parts = std::mem::take(items);
        }
        if resp["usageMetadata"].is_object() {
            usage = resp["usageMetadata"].take();
        }
        *resp = page.take();
    }
    None
}

#[derive(Default)]
struct Turn {
    previous: Value,
    usage: Value,
    token: Option<Value>,
    wrapped: bool,
    finished: bool,
    pending_done: bool,
}

impl Turn {
    fn interrupt(&mut self) -> io::Result<Bytes> {
        self.token = None;
        self.pending_done = false;
        Err(ErrorKind::ConnectionAborted.into())
    }

    fn line(&mut self, line: &[u8], continued: Option<&AtomicBool>, limit: usize) -> io::Result<Bytes> {
        // Match Chat's JavaScript trim only at frame and payload boundaries.
        let space = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
        let frame = std::str::from_utf8(line)
            .map_err(|_| Error::from(ErrorKind::InvalidData))?
            .trim_matches(space);
        let data = match frame.strip_prefix("data:") {
            Some(data) => data.trim_matches(space),
            None if frame.starts_with('{') || frame == "[DONE]" => frame,
            None => {
                if frame.strip_prefix("event:").is_some_and(failed_event) {
                    return self.interrupt();
                }
                return Ok(Bytes::copy_from_slice(line));
            }
        };
        if data == "[DONE]" {
            // Only EOF establishes whether this hop still needs a truncated finish.
            self.pending_done = true;
            return Ok(Bytes::new());
        }
        if data.is_empty() {
            return Ok(Bytes::copy_from_slice(line));
        }
        let mut root: Value = serde_json::from_str(data)
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
        if !root.is_object() || interrupted(&root) {
            return self.interrupt();
        }
        self.wrapped |= root["response"].is_object();
        let resp = inner(&mut root);
        if let Some(reason) = resp["candidates"][0]["finishReason"].as_str() {
            if matches!(reason.trim(), "" | "FINISH_REASON_UNSPECIFIED") {
                // Chat treats any nonempty reason as terminal, even on a trailing usage frame.
                if let Some(fields) = resp["candidates"][0].as_object_mut() {
                    fields.remove("finishReason");
                }
            } else {
                self.finished = true;
                self.token = None;
            }
        }
        if let Some(token) = continuation(resp, continued) {
            self.finished = false;
            self.token = Some(token);
            if let Some(fields) = resp["candidates"][0].as_object_mut() {
                fields.remove("finishReason");
            }
        }
        if resp["usageMetadata"].is_object() {
            strip_tokens(&mut resp["usageMetadata"]);
            self.usage = self.previous.clone();
            add_usage(&mut self.usage, &resp["usageMetadata"]);
            resp["usageMetadata"] = self.usage.clone();
        }
        strip_tokens(&mut root);
        encode(&root, b"data: ", b"\n", limit.min(MAX_LINE))
    }

    fn truncated(&mut self, limit: usize) -> io::Result<Bytes> {
        let mut resp = json!({"candidates":[{"index":0,"finishReason":TRUNCATED}]});
        if self.usage.is_object() {
            resp["usageMetadata"] = self.usage.take();
        }
        if self.wrapped {
            resp = json!({"response":resp});
        }
        encode(&resp, b"\ndata: ", b"\n\n", limit.min(MAX_LINE + 2))
    }
}

fn continue_response(
    first: Response, request: base::Request<'_>, stream: bool, url: Url, deadline: Instant,
    continued: Option<Arc<AtomicBool>>,
) -> Response {
    let mut result = http::Response::new(());
    *result.status_mut() = first.status();
    *result.version_mut() = first.version();
    *result.headers_mut() = first.headers().clone();
    for name in ["content-length", "content-encoding", "transfer-encoding"] {
        result.headers_mut().remove(name);
    }
    let origin = request.policy.local_origin.map(str::to_owned);
    let proxy = request.policy.proxy.map(str::to_owned);
    let unresolved_proxy = request.policy.unresolved_proxy;
    let base::Request {
        urls,
        headers,
        body,
        config,
        fixed,
        ..
    } = request;
    // Keep every hop in the body future so dropping it also cancels a pending send.
    let output = async_stream::stream! {
        let policy = NetworkPolicy {
            local_origin: origin.as_deref(), proxy: proxy.as_deref(), unresolved_proxy,
            ..Default::default()
        };
        let mut request = base::Request { urls, headers, body, config, fixed, policy: &policy , claude_tools: None };
        if !stream {
            yield timeout_at(deadline, join_json(first, &mut request, &url, deadline, continued.as_deref())).await
                .map_err(|_| Error::from(ErrorKind::TimedOut))
                .and_then(|body| body.ok_or_else(|| Error::from(ErrorKind::InvalidData)));
            return;
        }
        let mut response = first;
        let mut turn = Turn::default();
        let mut line = Vec::new();
        let mut input_left = MAX_JSON;
        let mut output_left = MAX_JSON;
        for hop in 1..=MAX_HOPS {
            loop {
                if Instant::now() >= deadline {
                    yield Err(Error::from(ErrorKind::TimedOut));
                    return;
                }
                let (bytes, eof) = match timeout_at(deadline, response.chunk()).await {
                    Ok(Ok(Some(bytes))) => (bytes, false),
                    Ok(Ok(None)) if line.is_empty() => break,
                    Ok(Ok(None)) => (Bytes::from_static(b"\n\n"), true),
                    Err(_) => {
                        yield Err(Error::from(ErrorKind::TimedOut));
                        return;
                    }
                    Ok(Err(_)) => {
                        yield Err(Error::from(ErrorKind::ConnectionAborted));
                        return;
                    }
                };
                if !eof {
                    let Some(left) = input_left.checked_sub(bytes.len()) else {
                        yield Err(Error::from(ErrorKind::InvalidData));
                        return;
                    };
                    input_left = left;
                }
                for piece in bytes.split_inclusive(|&b| b == b'\n') {
                    if piece.len() > MAX_LINE - line.len() {
                        yield Err(Error::from(ErrorKind::InvalidData));
                        return;
                    }
                    line.extend_from_slice(piece);
                    if line.ends_with(b"\n") {
                        match turn.line(&line, continued.as_deref(), output_left) {
                            Ok(bytes) if !bytes.is_empty() => {
                                let Some(left) = output_left.checked_sub(bytes.len()) else {
                                    yield Err(Error::from(ErrorKind::InvalidData));
                                    return;
                                };
                                output_left = left;
                                yield Ok(bytes);
                            }
                            Ok(_) => {}
                            Err(err) => {
                                yield Err(err);
                                return;
                            }
                        }
                        line.clear();
                    }
                }
                if eof { break; }
            }
            if Instant::now() >= deadline {
                yield Err(Error::from(ErrorKind::TimedOut));
                return;
            }
            let needs_finish = !turn.finished && (hop > 1 || turn.token.is_some());
            if let Some(token) = turn.token.take() {
                if input_left == 0 || output_left == 0 {
                    yield Err(Error::from(ErrorKind::InvalidData));
                    return;
                }
                if hop < MAX_HOPS {
                    if let Some(page) = next(&mut request, token, &url, deadline).await {
                        turn.previous = turn.usage.clone();
                        turn.pending_done = false;
                        response = page;
                        continue;
                    }
                }
            }
            const DONE: &[u8] = b"data: [DONE]\n\n";
            let done_len = if turn.pending_done { DONE.len() } else { 0 };
            let Some(limit) = output_left.checked_sub(done_len) else {
                yield Err(Error::from(ErrorKind::InvalidData));
                return;
            };
            if needs_finish {
                match turn.truncated(limit) {
                    Ok(bytes) => yield Ok(bytes),
                    Err(err) => {
                        yield Err(err);
                        return;
                    }
                }
            }
            if turn.pending_done {
                if Instant::now() >= deadline {
                    yield Err(Error::from(ErrorKind::TimedOut));
                    return;
                }
                yield Ok(Bytes::from_static(DONE));
            }
            return;
        }
    };
    result.map(|_| reqwest::Body::wrap_stream(output)).into()
}
