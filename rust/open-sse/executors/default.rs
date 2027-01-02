use super::TransportError;
use reqwest::{Url, header::{HeaderMap,HeaderValue,ACCEPT,AUTHORIZATION,CONTENT_TYPE}};
use serde_json::{Value,json};

pub(super) fn sensitive(token: &str, bearer: bool) -> Result<HeaderValue, TransportError> {
    if token.trim()!=token || token.is_empty() { return Err(TransportError::InvalidRequest); }
    let mut value = if bearer { HeaderValue::from_str(&format!("Bearer {token}")) }
        else { HeaderValue::from_str(token) }.map_err(|_| TransportError::InvalidRequest)?;
    value.set_sensitive(true);
    Ok(value)
}

pub(super) fn gemini_url(url: &mut Url, model: &str, stream: bool) -> Result<(), TransportError> {
    if model.is_empty()
        || !model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        || matches!(model, "." | "..")
    {
        return Err(TransportError::InvalidRequest);
    }
    let action = if stream {
        "streamGenerateContent"
    } else {
        "generateContent"
    };
    url.path_segments_mut()
        .map_err(|_| TransportError::InvalidDestination)?
        .pop_if_empty()
        .push(&format!("{model}:{action}"));
    if stream {
        url.query_pairs_mut().append_pair("alt", "sse");
    }
    Ok(())
}

const IMPORTED_HISTORY: &str = "skip_thought_signature_validator";

fn prepare_gemini_payload(obj: &mut serde_json::Map<String, Value>, model: &str) {
    if let Some(turns) = obj.get_mut("contents").and_then(Value::as_array_mut) {
        prepare_gemini_history(turns, model);
    }
    // Gemini selects streaming via the RPC method, not OpenAI body fields.
    obj.remove("stream");
    obj.remove("stream_options");
    obj.insert("model".into(), model.into());
}

fn prepare_gemini_history(contents: &mut [Value], model: &str) {
    let signed_tools = model.to_ascii_lowercase().split('/').any(|part| {
        part.strip_prefix("gemini-").is_some_and(|suffix| {
            matches!(
                suffix.split(['.', '(', '-']).next(),
                Some("3" | "4" | "helium")
            )
        })
    });
    for i in 0..contents.len() {
        let (history, rest) = contents.split_at_mut(i + 1);
        let turn = &mut history[i];
        let assistant = turn["role"] == "model";
        let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
            continue;
        };
        if !assistant || !signed_tools {
            continue;
        }
        let Some(first) = parts.iter_mut().find(|p| p["functionCall"].is_object()) else {
            continue;
        };
        if first.get("thoughtSignature").is_some() || first.get("thought_signature").is_some() {
            continue;
        }
        let Some(reply) = rest
            .first()
            .filter(|t| t["role"] == "user")
            .and_then(|t| t["parts"].as_array())
            .and_then(|parts| parts.iter().find(|p| p["functionResponse"].is_object()))
            .map(|p| &p["functionResponse"])
        else {
            continue;
        };
        let call = &first["functionCall"];
        let mismatched = [&call["id"], &reply["id"]]
            .iter()
            .all(|id| !id.is_null() && **id != "")
            && call["id"] != reply["id"];
        if call["name"].as_str().is_some_and(|s| !s.trim().is_empty())
            && call["name"] == reply["name"]
            && !mismatched
        {
            first["thoughtSignature"] = IMPORTED_HISTORY.into();
        }
    }
}


impl crate::ModelOps {
    pub(crate) fn prepare_kimchi_body(
        obj: &mut serde_json::Map<String, Value>, model: &str, stream: bool, anthropic: bool,
    ) {
        if !stream && obj.get("stream").and_then(Value::as_bool) != Some(true) {
            obj.remove("stream_options");
        }
        prepare_kimchi(obj, model, anthropic);
    }
}

fn prepare_kimchi(obj: &mut serde_json::Map<String, Value>, model: &str, anthropic: bool) {
    const PLACEHOLDER_MAX_LEN: usize = 8;
    for field in ["anthropic_version", "anthropic_beta", "client_metadata", "mcp_servers",
                  "stop_sequences", "thinking", "top_k"] {
        obj.remove(field);
    }
    let model = model.to_ascii_lowercase();
    if anthropic || model.split(['-', '_', '/']).any(|part| matches!(part, "claude" | "anthropic")) {
        obj.remove("reasoning_effort");
        obj.remove("reasoning");
    }
    if let Some(tools) = obj.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools.iter_mut().filter_map(Value::as_object_mut) {
            tool.remove("cache_control");
        }
    }
    let system = obj.remove("system");
    let Some(messages) = obj.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let text = match system {
        Some(Value::String(text)) => text,
        Some(Value::Array(parts)) => parts.iter()
            .filter_map(|p| p.as_str().or_else(|| p["text"].as_str()))
            .filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    };
    let text = text.trim();
    if !text.is_empty() {
        if let Some(existing) = messages.iter_mut().find(|m| m["role"] == "system") {
            match existing.get_mut("content") {
                Some(Value::String(s)) => *s = format!("{text}\n\n{s}"),
                Some(Value::Array(parts)) => parts.insert(0, json!({"type":"text","text":text})),
                _ => {}
            }
        } else {
            messages.insert(0, json!({"role":"system","content":text}));
        }
    }
    let kimi = model.starts_with("kimi-");
    let deepseek = !kimi && model.contains("deepseek");
    for msg in messages.iter_mut().filter_map(Value::as_object_mut) {
        msg.remove("cache_control");
        if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
            for part in parts.iter_mut().filter_map(Value::as_object_mut) {
                part.remove("cache_control");
                part.remove("signature");
            }
        }
        if msg.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let reasoning = msg.get("reasoning_content").and_then(Value::as_str).unwrap_or_default();
        let calls = msg.get("tool_calls").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        if reasoning.is_empty() && (deepseek || (kimi && calls)) {
            msg.insert("reasoning_content".into(), " ".into());
        } else if reasoning.encode_utf16().nth(PLACEHOLDER_MAX_LEN).is_some() {
            msg.remove("reasoning_content");
        }
    }
}

#[path = "../services/session_manager.rs"]
mod session_manager;

pub(crate) const OPENCODE_UA: &str = "opencode/latest/2.7.0/cli";
const OPENCODE_ZEN_UA: &str = "opencode/1.18.31";
const OPENCODE_SESSION_TTL: std::time::Duration = std::time::Duration::from_secs(2 * 60 * 60);
const OPENCODE_SESSION_LIMIT: usize = 1000;
const MAX_SESSION_LENGTH: usize = 256;
type OpencodeSessions =
    std::sync::Mutex<std::collections::VecDeque<(String, String, std::time::Instant)>>;
static OPENCODE_SESSIONS: OpencodeSessions = OpencodeSessions::new(std::collections::VecDeque::new());

fn raw_header<'a>(c: &'a Value, name: &str) -> Option<&'a str> {
    c["rawHeaders"].as_object()?
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .and_then(|(_, v)| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

// ses_<12 hex of the descending ~(ms<<12|1) prefix><14 base62>; upstream decodes
// the prefix and refuses a session whose time is not current.
fn opencode_session_shape(value: &str) -> Option<&str> {
    let body = value.strip_prefix("ses_")?;
    (body.len() == 26
        && body.bytes().all(|b| b.is_ascii_alphanumeric())
        && body.bytes().take(12).all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(value)
}

// A v2 client UA is opencode/<channel>/<major>.<minor>.<patch>/<client>, major >= 2.
fn opencode_v2_user_agent(ua: &str) -> Option<&str> {
    let label = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mut parts = ua.split('/');
    if !parts.next()?.eq_ignore_ascii_case("opencode") {
        return None;
    }
    parts.next().filter(|s| label(s))?;
    let mut numbers = parts.next()?.split('.');
    if numbers.next()?.parse::<u32>().ok()? < 2
        || !digits(numbers.next()?)
        || !digits(numbers.next()?)
        || numbers.next().is_some()
    {
        return None;
    }
    let client = parts.next().filter(|s| label(s))?;
    (parts.next().is_none() && !client.is_empty()).then_some(ua)
}

// The zen lane accepts the legacy v1 UA: opencode/<major>.<minor> anywhere in the string.
fn opencode_zen_user_agent(ua: &str) -> Option<&str> {
    if !ua.bytes().all(|b| b.is_ascii_graphic() || b == b' ') {
        return None;
    }
    let at = ua.to_ascii_lowercase().find("opencode/")? + "opencode/".len();
    let (major, tail) = ua[at..].split_once('.')?;
    let minor: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    if major.is_empty() || !major.bytes().all(|b| b.is_ascii_digit()) || minor.is_empty() {
        return None;
    }
    let major = major.parse::<u32>().ok()?;
    let minor = minor.parse::<u32>().ok()?;
    (major > 1 || (major == 1 && minor >= 17)).then_some(ua)
}

fn mint_opencode_session() -> String {
    const CHARS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let time = chrono::Utc::now().timestamp_millis() as u64;
    let prefix = !((time << 12) | 1) & 0xffff_ffff_ffff;
    let uuid = uuid::Uuid::new_v4();
    let suffix: String = uuid.as_bytes()[..14]
        .iter()
        .map(|b| CHARS[usize::from(*b) % CHARS.len()] as char)
        .collect();
    format!("ses_{prefix:012x}{suffix}")
}

// Free-tier quota is accounted per session, so a conversation keeps one session
// instead of minting a fresh one per request.
fn stable_opencode_session(key: &str) -> String {
    let mut entries = OPENCODE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    entries.retain(|(_, _, used)| used.elapsed() <= OPENCODE_SESSION_TTL);
    if let Some((_, session, used)) = entries.iter_mut().find(|(k, _, _)| k.as_str() == key) {
        *used = std::time::Instant::now();
        return session.clone();
    }
    if entries.len() >= OPENCODE_SESSION_LIMIT {
        entries.pop_front();
    }
    let session = mint_opencode_session();
    entries.push_back((key.to_owned(), session.clone(), std::time::Instant::now()));
    session
}

// Drop a rejected session by value; a concurrent request may have replaced its key.
pub(crate) fn forget_opencode_session(session: &str) -> bool {
    let mut entries = OPENCODE_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let before = entries.len();
    entries.retain(|(_, cached, _)| cached != session);
    entries.len() != before
}

// Mint with the current time (counter 1) and memoize per source value: a
// digest-derived prefix decodes to a time upstream refuses, and minting per
// request burns the free-tier quota accounted per session.
fn minted_opencode_session(scope: &str, source: &str) -> String {
    use sha2::{Digest, Sha256};
    let key = format!("{scope}\0{:x}", Sha256::digest(source.as_bytes()));
    stable_opencode_session(&key)
}

// A client-supplied session keeps its value when it already has the upstream
// shape; any other non-empty value still names a conversation, so it is
// translated once and memoized instead of collapsing every conversation onto
// the connection-wide session.
fn opencode_free_session(c: &Value, body: &Value) -> String {
    if let Some(native) = raw_header(c, "x-opencode-session") {
        if let Some(session) = opencode_session_shape(native) {
            return session.to_owned();
        }
        if native.encode_utf16().count() <= MAX_SESSION_LENGTH {
            return minted_opencode_session("opencode", native);
        }
    }
    // One session per conversation, else per connection: session_manager already
    // falls back to the connection id when the client carries no session hint.
    let seed = session_manager::resolve(body, c);
    minted_opencode_session("opencode", &seed)
}

fn kimi_device_headers(h: &mut HeaderMap, c: &Value) -> Result<(), TransportError> {
    let device = c["providerSpecificData"]["deviceId"].as_str()
        .map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned)
        .unwrap_or_else(|| format!("kimi-{}", chrono::Utc::now().timestamp_millis()));
    let os = match std::env::consts::OS {
        "macos" => "macOS",
        "linux" => "Linux",
        "windows" => "Windows",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        arch => arch,
    };
    h.insert("x-msh-platform", HeaderValue::from_static("9router"));
    h.insert("x-msh-version", HeaderValue::from_static(env!("CARGO_PKG_VERSION")));
    h.insert("x-msh-device-name", HeaderValue::from_static("unknown"));
    h.insert("x-msh-device-model", HeaderValue::from_str(&format!("{os} {arch}"))
        .map_err(|_| TransportError::InvalidRequest)?);
    h.insert("x-msh-device-id", sensitive(&device, false)?);
    Ok(())
}

pub(super) fn request_headers(
    c: &Value, id: &str, format: &str, stream: bool, compatible: bool, host: Option<&str>,
    model: &str, body: &Value,
) -> Result<HeaderMap, TransportError> {
    if !matches!(id, "opencode" | "opencode-zen") {
        return headers(c, id, format, stream, compatible, host);
    }
    if host != Some("opencode.ai") {
        return Err(TransportError::InvalidDestination);
    }
    let public = id == "opencode" || super::opencode_base_id(model).to_ascii_lowercase().ends_with("-free");
    // Select public credentials before constructing any protocol-specific auth header.
    let mut h = if public {
        let mut h = headers(&json!({"accessToken":"public"}), id, "openai", stream, false, host)?;
        if format == "claude" {
            h.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        }
        h
    } else {
        headers(c, id, format, stream, compatible, host)?
    };
    // Free lane speaks the v2 CLI protocol; the keyed zen lane keeps its v1 shape.
    if id == "opencode" {
        let session = opencode_free_session(c, body);
        // The v2 CLI carries one session under four names; a v1-only x-opencode-request is refused.
        h.insert("x-opencode-session", sensitive(&session, false)?);
        h.insert("x-opencode-session-id", sensitive(&session, false)?);
        h.insert("x-session-affinity", sensitive(&session, false)?);
        h.insert("x-session-id", sensitive(&session, false)?);
        h.insert("x-opencode-client", opencode_header(c, "x-opencode-client", "cli"));
        h.insert("x-opencode-project", opencode_header(c, "x-opencode-project", "global"));
        let ua = raw_header(c, "user-agent").and_then(opencode_v2_user_agent).unwrap_or(OPENCODE_UA);
        h.insert(reqwest::header::USER_AGENT, HeaderValue::from_str(ua)
            .map_err(|_| TransportError::InvalidRequest)?);
        return Ok(h);
    }
    let session = c["rawHeaders"].as_object().and_then(|raw| raw.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("x-opencode-session"))
        .and_then(|(_, v)| v.as_str()))
        .map(str::trim)
        .and_then(opencode_session_shape)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let seed = session_manager::resolve(body, c);
            minted_opencode_session(id, &seed)
        });
    h.insert("x-opencode-session", sensitive(&session, false)?);
    // The zen lane gates every request on the official client identity, so send the
    // v1 client/project defaults and UA for paid and free models alike.
    h.insert("x-opencode-client", opencode_header(c, "x-opencode-client", "desktop"));
    h.insert("x-opencode-project", opencode_header(c, "x-opencode-project", "global"));
    let ua = raw_header(c, "user-agent").and_then(opencode_zen_user_agent).unwrap_or(OPENCODE_ZEN_UA);
    h.insert(reqwest::header::USER_AGENT, HeaderValue::from_str(ua)
        .map_err(|_| TransportError::InvalidRequest)?);
    if public {
        // Free-tier zen models are gated behind the attested identity even on the keyed lane.
        h.insert("x-opencode-request", sensitive(&opencode_request_id(), false)?);
    }
    Ok(h)
}

// msg_<12 hex of ~(timestamp<<12|1)><14 base62>, the id shape the v1 client sends.
fn opencode_request_id() -> String {
    const CHARS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let time = ((chrono::Utc::now().timestamp_millis() as u64) << 12 | 1) & 0xffff_ffff_ffff;
    let uuid = uuid::Uuid::new_v4();
    let suffix: String = uuid.as_bytes()[..14]
        .iter()
        .map(|b| CHARS[usize::from(*b) % CHARS.len()] as char)
        .collect();
    format!("msg_{time:012x}{suffix}")
}

// Echo a downstream client header, clamped to a header-safe value.
fn opencode_header(c: &Value, name: &str, default: &'static str) -> HeaderValue {
    raw_header(c, name)
        .filter(|v| v.len() <= 256 && v.bytes().all(|b| b.is_ascii_graphic() || b == b' '))
        .and_then(|v| HeaderValue::from_str(v).ok())
        .unwrap_or_else(|| HeaderValue::from_static(default))
}

pub(super) fn headers(c: &Value, id: &str, format: &str, stream: bool, compatible: bool, host: Option<&str>) -> Result<HeaderMap,TransportError> {
    let mut h = HeaderMap::new();
    h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if stream { h.insert(ACCEPT,HeaderValue::from_static("text/event-stream")); }
    let key = c["apiKey"].as_str().filter(|s| !s.is_empty());
    let access = c["accessToken"].as_str().filter(|s| !s.is_empty());
    let token = if id == "chatgpt" { access.or(key) } else { key.or(access) }
        .ok_or(TransportError::InvalidRequest)?;
    match id {
        "openrouter" | "api-airforce" => {
            h.insert("http-referer", HeaderValue::from_static("https://endpoint-proxy.local"));
            h.insert("x-title", HeaderValue::from_static("Endpoint Proxy"));
        }
        "claude" if format == "claude" => {
            h.insert("anthropic-beta", HeaderValue::from_static(super::provider_overrides::CLAUDE_BETA));
        }
        "anthropic" => {
            h.insert("anthropic-beta", HeaderValue::from_static("claude-code-20250219,interleaved-thinking-2025-05-14"));
        }
        "kimchi" => {
            h.insert(reqwest::header::USER_AGENT, HeaderValue::from_static("kimchi/0.1.50"));
        }
        "xiaomi-mimo" if !super::mimo_cloud_key(token) => return Err(TransportError::InvalidDestination),
        "kimi" if host == Some("api.kimi.com") => kimi_device_headers(&mut h, c)?,
        "kilocode" => {
            if let Some(org) = c["providerSpecificData"]["orgId"].as_str().filter(|s| !s.is_empty()) {
                h.insert("x-kilocode-organizationid", sensitive(org, false)?);
            }
        }
        "muse" if key.is_none() => {
            h.insert("x-api-version", HeaderValue::from_static("1.0.0"));
        }
        "chatgpt" => {
            h.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
            h.insert(reqwest::header::USER_AGENT, HeaderValue::from_static("9Router"));
        }
        "cline" | "clinepass" => {
            h.insert("http-referer", HeaderValue::from_static("https://cline.bot"));
            h.insert("x-title", HeaderValue::from_static("Cline"));
            h.insert("x-client-type", HeaderValue::from_static("9router"));
            h.insert("x-client-version", HeaderValue::from_static(env!("CARGO_PKG_VERSION")));
            h.insert("x-core-version", HeaderValue::from_static(env!("CARGO_PKG_VERSION")));
            h.insert("x-is-multiroot", HeaderValue::from_static("false"));
            h.insert(reqwest::header::USER_AGENT, HeaderValue::from_static(concat!("9Router/", env!("CARGO_PKG_VERSION"))));
            // Only unprefixed WorkOS OAuth JWTs need the namespace, never API keys.
            let base64url = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
            if key.is_none() && token.strip_prefix("eyJ").and_then(|s| s.split_once('.'))
                .is_some_and(|(head, body)| !head.is_empty() && head.bytes().all(base64url)
                    && body.bytes().next().is_some_and(base64url))
            {
                h.insert(AUTHORIZATION, sensitive(&format!("workos:{token}"), true)?);
                return Ok(h);
            }
        }
        super::minimax_code::CN | super::minimax_code::GLOBAL => {
            h.insert(reqwest::header::USER_AGENT, HeaderValue::from_static("MiniMaxAgent"));
            h.insert("x-mavis-agent-id", HeaderValue::from_static("main"));
            h.insert("x-mavis-session-id", sensitive(&uuid::Uuid::new_v4().to_string(), false)?);
            let offset = chrono::Local::now().offset().local_minus_utc();
            h.insert("x-mavis-timezone-offset", HeaderValue::from_str(&offset.to_string())
                .map_err(|_| TransportError::InvalidRequest)?);
            // The secondary field is a fixed placeholder, never the OAuth secret.
            h.insert("x-api-key", HeaderValue::from_static("sk-xxx"));
        }
        _ => (),
    }
    match format {
        "claude" => {
            h.insert("anthropic-version",HeaderValue::from_static("2023-06-01"));
            let split = compatible || id == "claude";
            let bearer_only = matches!(id, super::minimax_code::CN | super::minimax_code::GLOBAL
                | "alitp-intl" | "deeprelay" | "opendesign-go");
            if !bearer_only && (key.is_some() || !split) { h.insert("x-api-key",sensitive(token,false)?); }
            if bearer_only || (split && key.is_none()) || (compatible && host != Some("api.anthropic.com")) {
                h.insert(AUTHORIZATION,sensitive(token,true)?);
            }
        }
        "gemini" if key.is_some() => { h.insert("x-goog-api-key",sensitive(token,false)?); }
        _ => { h.insert(AUTHORIZATION,sensitive(token,true)?); }
    }
    Ok(h)
}

// NIM answers tool schemas whose numeric constraints arrive as strings
// ("maxItems": "12") with HTTP 200 and an empty completion instead of a validation
// error. exclusiveMinimum/exclusiveMaximum stay untouched (booleans pre-draft-06).
fn coerce_schema_numbers(node: &mut Value) {
    match node {
        Value::Array(items) => items.iter_mut().for_each(coerce_schema_numbers),
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                if let Some(s) = map.get(&key).and_then(Value::as_str) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty()
                        && matches!(key.as_str(), "minimum" | "maximum" | "minLength" | "maxLength"
                            | "minItems" | "maxItems" | "minProperties" | "maxProperties" | "multipleOf")
                        && let Ok(n) = trimmed.parse::<f64>()
                        && n.is_finite()
                    {
                        map.insert(key.clone(), json!(n));
                    }
                }
                if let Some(v) = map.get_mut(&key) { coerce_schema_numbers(v); }
            }
        }
        _ => {}
    }
}

// Matches /^muse-ember-1\.1-free(?:\([^()]+\))?$/i.
fn is_muse_ember_free(lower_model: &str) -> bool {
    const BASE: &str = "muse-ember-1.1-free";
    match lower_model.strip_prefix(BASE) {
        Some("") => true,
        Some(rest) => rest.len() > 2 && rest.starts_with('(') && rest.ends_with(')')
            && !rest[1..rest.len() - 1].contains(['(', ')']),
        None => false,
    }
}

fn chatgpt_tools(tools: &Value, depth: usize) -> Result<Value, TransportError> {
    if depth > 5 {
        return Err(TransportError::InvalidRequest);
    }
    let list = tools.as_array().ok_or(TransportError::InvalidRequest)?;
    let mut result = Vec::new();
    for item in list {
        let obj = item.as_object().ok_or(TransportError::InvalidRequest)?;
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or_default();
        if kind == "namespace" {
            let nested = obj.get("tools").cloned().unwrap_or(json!([]));
            if let Value::Array(mut values) = chatgpt_tools(&nested, depth + 1)? {
                result.append(&mut values);
            }
            continue;
        }
        if matches!(kind, "web_search" | "web_search_preview" | "function" | "custom") {
            result.push(item.clone());
        }
    }
    Ok(Value::Array(result))
}

fn prepare_chatgpt(body: &mut Value, model: &str) -> Result<(), TransportError> {
    let source = body.as_object().cloned().ok_or(TransportError::InvalidRequest)?;
    let mut out = serde_json::Map::new();
    for (key, value) in source {
        if key.starts_with('_') || matches!(key.as_str(),
            "background" | "conversation" | "max_output_tokens" | "max_tokens" | "max_completion_tokens"
            | "max_tool_calls" | "metadata" | "moderation" | "multi_agent" | "prompt"
            | "prompt_cache_retention" | "safety_identifier" | "temperature" | "top_logprobs"
            | "top_p" | "truncation" | "user" | "previous_response_id") {
            continue;
        }
        out.insert(key, value);
    }
    out.insert("model".into(), json!(model));
    out.insert("store".into(), json!(false));
    out.insert("stream".into(), json!(true));
    let input = match out.get("input") {
        Some(Value::String(text)) => vec![json!({"role": "user", "content": text})],
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let mut mapped = Vec::with_capacity(input.len());
    for item in input {
        let Some(obj) = item.as_object() else {
            mapped.push(item);
            continue;
        };
        let mut copy = obj.clone();
        if copy.get("type").and_then(Value::as_str) == Some("additional_tools")
            && let Some(tools) = copy.get("tools")
        {
            copy.insert("tools".into(), chatgpt_tools(tools, 0)?);
        }
        if copy.get("role").and_then(Value::as_str) == Some("system") {
            copy.insert("role".into(), json!("developer"));
        }
        mapped.push(Value::Object(copy));
    }
    if let Some(tools) = out.get("tools") {
        let supported = chatgpt_tools(tools, 0)?;
        let mut hosted = Vec::new();
        let mut client = Vec::new();
        for item in supported.as_array().cloned().unwrap_or_default() {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
            if matches!(kind, "function" | "custom") {
                client.push(item);
            } else {
                hosted.push(item);
            }
        }
        out.insert("tools".into(), Value::Array(hosted));
        if !client.is_empty() {
            mapped.insert(0, json!({"type":"additional_tools","role":"developer","tools":client}));
        }
    }
    out.insert("input".into(), Value::Array(mapped));
    *body = Value::Object(out);
    Ok(())
}

fn inject_reasoning_content(provider: &str, model: &str, body: &mut Value) {
    if provider == "deepseek" && matches!(model, "deepseek-v4-pro-max" | "deepseek-v4-pro-none") {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("model".into(), json!("deepseek-v4-pro"));
            let extra = obj.entry("extra_body").or_insert_with(|| json!({})).as_object_mut();
            if let Some(extra) = extra {
                let thinking = extra.entry("thinking").or_insert_with(|| json!({})).as_object_mut();
                if let Some(thinking) = thinking {
                    thinking.insert("type".into(), json!(if model.ends_with("-max") { "enabled" } else { "disabled" }));
                }
            }
            if model.ends_with("-max") {
                obj.insert("reasoning_effort".into(), json!("max"));
            } else {
                obj.remove("reasoning_effort");
            }
        }
    }
    let scope = match provider {
        "deepseek" | "minimax" | "minimax-cn" | "opencode" => Some("all"),
        _ if model.starts_with("kimi-") => Some("toolCalls"),
        _ if model.to_ascii_lowercase().contains("deepseek") => Some("all"),
        _ => None,
    };
    let Some(scope) = scope else { return };
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    for message in messages {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let existing = message.get("reasoning_content").and_then(Value::as_str).unwrap_or_default();
        if !existing.is_empty() {
            continue;
        }
        if scope == "toolCalls"
            && !message.get("tool_calls").and_then(Value::as_array).is_some_and(|calls| !calls.is_empty())
        {
            continue;
        }
        if let Some(obj) = message.as_object_mut() {
            obj.insert("reasoning_content".into(), json!(" "));
        }
    }
}

pub(super) fn transform(mut body: Value, id: &str, model: &str, stream: bool, compatible: bool, url: &Url, c: &Value) -> Result<Value,TransportError> {
    if id == "chatgpt" {
        prepare_chatgpt(&mut body, model)?;
        return Ok(body);
    }
    if id == "gemini" {
        let obj = body.as_object_mut().ok_or(TransportError::InvalidRequest)?;
        prepare_gemini_payload(obj, model);
        return Ok(body);
    }
    inject_reasoning_content(id, model, &mut body);
    let obj = body.as_object_mut().ok_or(TransportError::InvalidRequest)?;
    if id == "kimchi" {
        crate::ModelOps::prepare_kimchi_body(
            obj, model, stream, c["__kimchiAnthropic"] == true,
        );
    } else if !stream && obj.get("stream").and_then(Value::as_bool) != Some(true) {
        obj.remove("stream_options");
    }
    if matches!(id, "cerebras" | "mistral" | "nvidia" | "upstage") {
        obj.remove("client_metadata");
    }
    if id == "mistral" {
        let metadata = obj.entry("metadata").or_insert(Value::Null);
        if !metadata.is_object() { *metadata = json!({}); }
        if metadata["call_source"].is_null() || metadata["call_source"] == "" {
            metadata["call_source"] = "vibe_code".into();
        }
    }
    if id == "nvidia" && obj.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or(model)
        == "nvidia/nemotron-3.5-lightning-30b-a3b" {
        let kwargs = obj.entry("chat_template_kwargs").or_insert(Value::Null);
        if !kwargs.is_object() { *kwargs = json!({}); }
        kwargs["force_nonempty_content"] = Value::Bool(true);
    }
    if model.to_ascii_lowercase().contains("claude")
        || (id == "github" && model.to_ascii_lowercase().contains("gpt-5.4"))
    {
        obj.remove("temperature");
    }
    // Cloudflare Workers AI: oneOf root schema only accepts content as a plain string (#1926).
    if id == "cloudflare-ai" {
        if let Some(messages) = obj.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in messages {
                if let Some(parts) = msg.get("content").filter(|c| c.is_array()).cloned() {
                    let flattened = parts.as_array().unwrap().iter()
                        .map(|b| if b["type"] == "text" { b["text"].as_str().unwrap_or("") } else { "" })
                        .collect::<String>();
                    msg["content"] = flattened.into();
                }
            }
        }
    }
    if id == "volcengine-ark" {
        let lower = model.to_ascii_lowercase();
        let clamp_to_model = lower.contains("glm-5") || lower.contains("kimi");
        let cap = lower.contains("kimi").then_some(32768u64);
        let mut candidates = Vec::new();
        if clamp_to_model
            && let Some(ceiling) = crate::open_sse::translator::max_output(id, model).filter(|&n| n > 0)
        {
            candidates.push(ceiling);
        }
        if let Some(c) = cap.filter(|&n| n > 0) { candidates.push(c); }
        if let Some(&ceiling) = candidates.iter().min() {
            for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                if obj.get(key).and_then(Value::as_u64).is_some_and(|n| n > ceiling) {
                    obj.insert(key.into(), json!(ceiling));
                }
            }
        }
    }
    // Clients talking to reasoning models echo the prior turn's reasoning back on every
    // assistant message; these providers 400/422 on it. DeepSeek/Kimi need the field and are
    // handled elsewhere, so they are not listed here.
    if matches!(id, "groq" | "mistral" | "cerebras")
        && let Some(messages) = obj.get_mut("messages").and_then(Value::as_array_mut)
    {
        for msg in messages.iter_mut().filter(|m| m["role"] == "assistant") {
            if let Some(map) = msg.as_object_mut() {
                for key in ["reasoning_content", "reasoning", "reasoning_details"] {
                    map.remove(key);
                }
            }
        }
    }
    if id == "nvidia" {
        for key in [
            "client_metadata", "prompt_cache_key", "service_tier",
            "anthropic_beta", "thinking_budget", "user_id", "custom_field",
        ] {
            obj.remove(key);
        }
        if let Some(messages) = obj.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in messages.iter_mut().filter(|m| m["role"] == "assistant") {
                if let Some(map) = msg.as_object_mut()
                    && let Some(from) = map.remove("reasoning")
                {
                    let empty = map.get("reasoning_content")
                        .is_none_or(|v| v.is_null() || v.as_str() == Some(""));
                    if empty { map.insert("reasoning_content".into(), from); }
                }
            }
        }
        if model.to_ascii_lowercase().contains("minimax") {
            obj.remove("thinking");
        }
        if let Some(tools) = obj.get_mut("tools") {
            coerce_schema_numbers(tools);
        }
    }
    if id == "opencode-go" {
        let lower = model.to_ascii_lowercase();
        if lower.starts_with("deepseek") {
            obj.remove("response_format");
        }
        if is_muse_ember_free(&lower) {
            obj.remove("stop");
        }
    }
    // Current OpenAI models (gpt-5.x / gpt-6.x) reject `max_tokens` with HTTP 400.
    if id == "openai"
        && let Some(value) = obj.remove("max_tokens")
    {
        obj.entry("max_completion_tokens").or_insert(value);
    }
    if !compatible { return Ok(body); }
    if super::is_openai_compatible_chat(id, &c["providerSpecificData"]) {
        if let Some(limit) = obj.remove("max_output_tokens") {
            obj.entry("max_tokens").or_insert(limit);
        }
    } else {
        let completion = obj.remove("max_completion_tokens");
        let tokens = obj.remove("max_tokens");
        if let Some(limit) = completion.or(tokens) {
            obj.entry("max_output_tokens").or_insert(limit);
        }
    }
    if url.scheme()=="https" && url.host_str()==Some("inference-api.nousresearch.com") && url.path()=="/v1/chat/completions"
        && c["apiKey"].as_str().is_some_and(|s| !s.is_empty()) {
        if body["tags"].is_null() { body["tags"]=json!([]); }
        if let Some(tags)=body["tags"].as_array_mut() {
            for prefix in ["product=","client=","user="] {
                tags.retain(|v| !v.as_str().and_then(|s| s.strip_prefix(prefix)).is_some_and(|s| s.trim().is_empty()));
                if !tags.iter().any(|v| v.as_str().is_some_and(|s| s.starts_with(prefix))) {
                    tags.push(Value::String(format!("{prefix}9router")));
                }
            }
            let mut seen=std::collections::HashSet::new();
            tags.retain(|v| v.as_str().is_none_or(|s| seen.insert(s.to_owned())));
        }
    }
    let schema = &body["response_format"]["json_schema"]["schema"];
    if body["response_format"]["type"]=="json_schema" && !schema.is_null() && schema != &Value::Bool(false) {
        let schema=serde_json::to_string_pretty(schema).map_err(|_| TransportError::InvalidRequest)?;
        let prompt=format!("You must respond with valid JSON that strictly follows this JSON schema:\n```json\n{schema}\n```\nRespond ONLY with the JSON object, no other text.");
        if !body["messages"].is_array() { body["messages"]=json!([]); }
        let messages=body["messages"].as_array_mut().ok_or(TransportError::InvalidRequest)?;
        if let Some(system)=messages.iter_mut().find(|v| v["role"]=="system") {
            match &mut system["content"] {
                Value::String(s)=>s.push_str(&format!("\n\n{prompt}")),
                Value::Array(a)=>a.push(json!({"type":"text","text":format!("\n\n{prompt}")})),
                _=>return Err(TransportError::InvalidRequest),
            }
        } else { messages.insert(0,json!({"role":"system","content":prompt})); }
        body["response_format"]=json!({"type":"json_object"});
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn key_priority_and_sensitivity() {
        let h=headers(&json!({"apiKey":"dummy","accessToken":"other"}),"openai","openai",true,false,None).unwrap();
        assert_eq!(h[AUTHORIZATION],"Bearer dummy");
        assert!(h[AUTHORIZATION].is_sensitive());
        assert!(sensitive("a\r\nb",true).is_err());
    }

    #[test]
    fn split_auth_and_model_quirks() {
        let c = json!({"accessToken":"dummy"});
        let h = headers(&c,"claude","claude",false,false,None).unwrap();
        assert!(!h.contains_key("x-api-key"));
        assert_eq!(h[AUTHORIZATION],"Bearer dummy");
        let url = Url::parse("https://example.org/").unwrap();
        let body = transform(json!({"client_metadata":{},"stream_options":{},"chat_template_kwargs":{"keep":true}}),
            "nvidia","nvidia/nemotron-3.5-lightning-30b-a3b",false,false,&url,&c).unwrap();
        assert_eq!(body,json!({"chat_template_kwargs":{"keep":true,"force_nonempty_content":true}}));
    }
}
