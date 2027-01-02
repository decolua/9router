use crate::open_sse::providers;
use http::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value};

const MAX_HEADERS: usize = 20;
const MAX_VALUE: usize = 8192;

pub(crate) const CLAUDE_BETA: &str = "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24";

pub(crate) fn canonical(id: &str) -> Option<&str> {
    let id = id.trim();
    if id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        || matches!(id, "__proto__" | "prototype" | "constructor")
    {
        return None;
    }
    Some(match id {
        _ => providers::model_provider_id(id).unwrap_or(id),
    })
}

// Request-structure / auth headers a user override must never touch.
fn blocked(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host" | "content-length" | "content-type" | "connection" | "transfer-encoding" | "authorization" | "cookie"
    )
}

fn check(_id: &str, name: &str, value: &Value) -> Result<(), String> {
    if name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') {
        return Err(format!("Invalid header name: {name}"));
    }
    let Some(v) = value.as_str().filter(|v| !v.contains(['\r', '\n'])) else {
        return Err(format!("Invalid value for header {name}"));
    };
    if v.encode_utf16().count() > MAX_VALUE {
        return Err(format!("Header {name} value too long (max {MAX_VALUE})"));
    }
    if blocked(name) {
        return Err(format!("Header {name} cannot be overridden"));
    }
    Ok(())
}

pub(crate) fn validate(id: &str, headers: &Map<String, Value>) -> Result<(), String> {
    if headers.len() > MAX_HEADERS {
        return Err(format!("Too many headers (max {MAX_HEADERS})"));
    }
    let mut seen = std::collections::HashSet::new();
    for (name, value) in headers {
        check(id, name, value)?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(format!("Duplicate header: {name}"));
        }
    }
    Ok(())
}

// Resolve the selected provider only; never inherit a fallback's or connection's headers.
pub(crate) fn headers(settings: &Value, provider: &str) -> Map<String, Value> {
    let Some(id) = canonical(provider) else {
        return Map::new();
    };
    let Some(stored) = settings["providerOverrides"][id]["headers"].as_object() else {
        return Map::new();
    };
    if stored.len() > MAX_HEADERS {
        return Map::new();
    }
    let mut clean = Map::new();
    for (name, value) in stored {
        if value.as_str() == Some("") || check(id, name, value).is_err() {
            continue;
        }
        if clean.keys().any(|key| key.eq_ignore_ascii_case(name)) {
            return Map::new();
        }
        clean.insert(name.clone(), value.clone());
    }
    clean
}

// Apply after transport defaults, before dispatching the selected provider's request.
pub(crate) fn apply(settings: &Value, provider: &str, target: &mut HeaderMap) {
    for (name, value) in headers(settings, provider) {
        let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        let Some(value) = value
            .as_str()
            .and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok())
        else {
            continue;
        };
        target.insert(name, value);
    }
}
