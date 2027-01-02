// Muse Web chat executor (port of muse-web.js + muse-web/session.js + muse-web/prompt.js).
mod browser_flow;
mod dom;
mod prompt;
mod session;

use super::{NetworkPolicy, TransportError, lookup};
use reqwest::Response;
use serde_json::{Value, json};
use session::MuseWebError;

pub(super) const ID: &str = "muse-web";
pub(super) const SITE: &str = "https://muse.ai";
const DEFAULT_MODEL_ID: &str = "muse-chat";

fn js_str(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_str(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn known_non_llm(model: &str) -> bool {
    lookup(ID).and_then(|entry| entry.models).is_some_and(|models| {
        models.iter().any(|m| m.id == model && m.kind != "llm")
    })
}

fn ascii_prefix_eq(value: &str, prefix: &[u8]) -> bool {
    value.as_bytes().get(..prefix.len()).is_some_and(|b| b.eq_ignore_ascii_case(prefix))
}

fn strip_cookie_input_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() { return String::new(); }
    let without_bearer = if ascii_prefix_eq(trimmed, b"bearer")
        && trimmed.as_bytes().get(6).is_some_and(u8::is_ascii_whitespace)
    {
        trimmed[6..].trim_start()
    } else { trimmed };
    if ascii_prefix_eq(without_bearer, b"cookie:") {
        without_bearer[7..].trim().to_string()
    } else { without_bearer.to_string() }
}

fn parse_json_cookies_to_header(stripped: &str) -> Result<Option<String>, String> {
    if stripped.is_empty() || !(stripped.starts_with('[') || stripped.starts_with('{')) {
        return Ok(None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(stripped) else { return Ok(None); };
    let entries: Vec<Value> = match parsed {
        Value::Array(items) => items,
        Value::Object(map) => match map.get("cookies").and_then(Value::as_array) {
            Some(items) => items.clone(),
            None => return Ok(None),
        },
        _ => return Ok(None),
    };
    if entries.is_empty() { return Ok(Some(String::new())); }
    let mut parts = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let Some(map) = entry.as_object() else {
            return Err(format!("Invalid cookie JSON at index {index}: expected an object"));
        };
        let Some(name) = map.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return Err(format!("Invalid cookie JSON at index {index}: missing required field 'name'"));
        };
        let Some(value) = map.get("value").and_then(Value::as_str) else {
            return Err(format!("Invalid cookie JSON at index {index}: missing required field 'value'"));
        };
        parts.push(format!("{name}={value}"));
    }
    Ok(Some(parts.join("; ")))
}

fn normalize_cookie_header_input(raw: &str) -> Result<String, String> {
    let stripped = strip_cookie_input_prefix(raw);
    if let Some(json) = parse_json_cookies_to_header(&stripped)? {
        return Ok(json);
    }
    if stripped.starts_with('[') || stripped.starts_with('{') {
        return Err("Invalid cookie JSON: expected an array of cookie objects or an object with a cookies array".into());
    }
    Ok(stripped)
}

pub(super) fn resolve_cookie(credentials: &Value) -> Result<String, MuseWebError> {
    let stringify = |value: Option<&Value>| match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_str(value),
    };
    let direct = stringify(credentials.get("apiKey")).trim().to_string();
    let direct = if direct.is_empty() {
        stringify(credentials.get("cookie")).trim().to_string()
    } else { direct };
    let psd = credentials.get("providerSpecificData");
    let fallback = match psd {
        Some(value) if value.is_object() => stringify(value.get("cookie")).trim().to_string(),
        _ => String::new(),
    };
    let raw = if direct.is_empty() { fallback } else { direct };
    normalize_cookie_header_input(&raw).map_err(MuseWebError::Auth)
}

fn muse_error(status: u16, message: &str) -> Result<Response, TransportError> {
    http::Response::builder().status(status).header("Content-Type", "application/json")
        .body(json!({"error": message}).to_string())
        .map(Response::from).map_err(|_| TransportError::InvalidRequest)
}

pub(super) fn test_connection(credentials: &Value) -> bool {
    let Ok(raw) = resolve_cookie(credentials) else { return false; };
    if raw.is_empty() { return false; }
    let pairs = session::parse_cookie_pairs(&raw);
    pairs.iter().any(|(name, value)| name == "hatch_sess" && !value.is_empty())
}

// Dispatch: credentials.provider == ID, credentials.authType == "cookie", registry id/format/endpoint match, muse-chat.
pub(super) async fn execute(
    model: &str, body: Value, stream: bool, credentials: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let entry = lookup(ID).ok_or(TransportError::UnsupportedProvider)?;
    if entry.endpoint != SITE || entry.category != "webCookie" || entry.format != "openai"
        || credentials["provider"] != ID || credentials["authType"] != "cookie"
    {
        return Err(TransportError::InvalidDestination);
    }
    let model = if model.is_empty() { DEFAULT_MODEL_ID } else { model };
    if known_non_llm(model) { return Err(TransportError::InvalidRequest); }
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    if let Some(tools) = body.get("tools")
        && !tools.is_null()
        && (!tools.is_array() || tools.as_array().is_some_and(|items| !items.is_empty()))
    {
        return muse_error(400, "Muse Web does not support OpenAI function tools");
    }
    if let Some(functions) = body.get("functions")
        && !functions.is_null()
        && (!functions.is_array() || functions.as_array().is_some_and(|items| !items.is_empty()))
    {
        return muse_error(400, "Muse Web does not support legacy function tools");
    }
    let (flat_prompt, _images) = prompt::flatten_messages(&messages);
    if flat_prompt.is_empty() { return muse_error(400, "No user message found"); }
    let raw_cookie = match resolve_cookie(credentials) {
        Ok(raw) => raw,
        Err(err) => return muse_error(err.status(), err.message()),
    };
    if raw_cookie.is_empty() { return muse_error(401, "Missing muse.ai cookies"); }
    match browser_flow::run(model, &flat_prompt, &raw_cookie, stream, policy).await {
        Ok(response) => Ok(response),
        Err(error) => muse_error(error.status, &error.message),
    }
}

#[allow(dead_code)]
pub(super) fn is_missing_browser_executable(message: &str) -> bool {
    if message.is_empty() { return false; }
    let lower = message.to_lowercase();
    lower.contains("executable doesn't exist")
        || lower.contains("executablenotfound")
        || lower.contains("playwright install")
        || (lower.contains("chromium") && lower.contains("download"))
}

#[allow(dead_code)]
pub(super) fn resolve_system_chrome_executable() -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    for name in ["NINEROUTER_BROWSER_BIN", "CHROME_PATH"] {
        if let Ok(value) = std::env::var(name) { candidates.push(value); }
    }
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium", "/usr/bin/chromium-browser",
    ] {
        candidates.push(path.to_string());
    }
    for name in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(name) {
            candidates.push(std::path::Path::new(&base).join("Google").join("Chrome").join("Application").join("chrome.exe").to_string_lossy().into_owned());
        }
    }
    candidates.into_iter()
        .map(|candidate| candidate.trim().to_string())
        .find(|candidate| !candidate.is_empty() && std::path::Path::new(candidate).exists())
}
