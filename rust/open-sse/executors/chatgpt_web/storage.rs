// Browser storage-state validation and cookie-jar extraction for ChatGPT Web.
use serde_json::{Value, json};
use url::Url;

const FIRST_PARTY_COOKIE_HOSTS: [&str; 2] = ["chatgpt.com", "openai.com"];
const SESSION_COOKIE_PREFIX: &str = "__Secure-next-auth.session-token";

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn is_first_party_host(value: &str) -> bool {
    let host = value.to_lowercase();
    let host = host.strip_prefix('.').unwrap_or(&host);
    FIRST_PARTY_COOKIE_HOSTS.iter().any(|allowed| {
        let suffix = format!(".{allowed}");
        host == *allowed || host.ends_with(suffix.as_str())
    })
}

fn validate_cookie(value: &Value) -> Result<(), String> {
    let invalid = || "ChatGPT Web browser storage state contains an invalid cookie".to_string();
    if !is_record(value)
        || !value["name"].as_str().is_some_and(|s| !s.is_empty())
        || !value["value"].is_string()
        || !value["domain"].is_string()
    {
        return Err(invalid());
    }
    let path = value["path"].as_str().ok_or_else(invalid)?;
    if !path.starts_with('/') {
        return Err(invalid());
    }
    let expires = value["expires"].as_f64().filter(|n| n.is_finite());
    if expires.is_none()
        || !value["httpOnly"].is_boolean()
        || !value["secure"].is_boolean()
        || !value["sameSite"]
            .as_str()
            .is_some_and(|site| matches!(site, "Strict" | "Lax" | "None"))
    {
        return Err(invalid());
    }
    if !is_first_party_host(value["domain"].as_str().unwrap_or_default()) {
        return Err("ChatGPT Web browser storage state contains a foreign cookie domain".into());
    }
    Ok(())
}

fn validate_origin(value: &Value) -> Result<(), String> {
    let origin = value["origin"]
        .as_str()
        .ok_or_else(|| "ChatGPT Web browser storage state contains an invalid origin".to_string())?;
    if !is_record(value) || !value["localStorage"].is_array() {
        return Err("ChatGPT Web browser storage state contains an invalid origin".into());
    }
    let url = Url::parse(origin)
        .map_err(|_| "ChatGPT Web browser storage state contains an invalid origin".to_string())?;
    if url.scheme() != "https"
        || !url
            .host_str()
            .is_some_and(|host| is_first_party_host(host))
    {
        return Err("ChatGPT Web browser storage state contains a foreign origin".into());
    }
    for entry in value["localStorage"].as_array().into_iter().flatten() {
        if !is_record(entry)
            || !entry["name"].is_string()
            || !entry["value"].is_string()
        {
            return Err("ChatGPT Web browser storage state contains invalid local storage".into());
        }
    }
    Ok(())
}

pub(super) fn normalize_storage_state(value: &Value) -> Result<Value, String> {
    if !is_record(value)
        || !value["cookies"].is_array()
        || !value["origins"].is_array()
    {
        return Err("ChatGPT Web browser storage state is invalid".into());
    }
    for cookie in value["cookies"].as_array().into_iter().flatten() {
        validate_cookie(cookie)?;
    }
    for origin in value["origins"].as_array().into_iter().flatten() {
        validate_origin(origin)?;
    }
    let mut state = value.clone();
    if let Some(cookies) = state["cookies"].as_array_mut() {
        for cookie in cookies {
            let name = cookie["name"].as_str().unwrap_or_default().to_string();
            if !name.starts_with("__Host-") {
                continue;
            }
            if let Some(domain) = cookie["domain"].as_str() {
                let bare = domain.strip_prefix('.').unwrap_or(domain).to_string();
                cookie["domain"] = Value::String(bare);
            }
            cookie["path"] = Value::String("/".into());
            cookie["secure"] = Value::Bool(true);
        }
    }
    Ok(state)
}

fn session_cookie_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(SESSION_COOKIE_PREFIX) else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let Some(suffix) = rest.strip_prefix('.') else {
        return false;
    };
    !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
}

fn split_cookie_parts(header: &str) -> Vec<&str> {
    // JS header.split(/;\s*/) consumes whitespace that follows each semicolon.
    header
        .split(';')
        .enumerate()
        .map(|(index, part)| if index == 0 { part } else { part.trim_start() })
        .collect()
}

pub(super) fn storage_state_from_cookie_header(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    let header = match trimmed.get(..7) {
        Some(prefix) if prefix.eq_ignore_ascii_case("cookie:") => trimmed[7..].trim_start(),
        _ => trimmed,
    };
    if header.is_empty() {
        return Err("ChatGPT Web Cookie header is empty".into());
    }

    if !header.contains('=') {
        return normalize_storage_state(&json!({
            "cookies": [{
                "name": SESSION_COOKIE_PREFIX,
                "value": header,
                "domain": ".chatgpt.com",
                "path": "/",
                "expires": -1,
                "httpOnly": true,
                "secure": true,
                "sameSite": "Lax",
            }],
            "origins": [],
        }));
    }

    let mut cookies = Vec::new();
    for part in split_cookie_parts(header) {
        let Some(separator) = part.find('=') else {
            return Err("ChatGPT Web Cookie header contains an invalid cookie".into());
        };
        if separator == 0 {
            return Err("ChatGPT Web Cookie header contains an invalid cookie".into());
        }
        let name = part[..separator].trim().to_string();
        let value = part[separator + 1..].to_string();
        cookies.push((name, value));
    }

    if !cookies.iter().any(|(name, _)| session_cookie_name(name)) {
        if header.contains(';') || header.contains('=') {
            return Err(
                "ChatGPT Web Cookie header is missing __Secure-next-auth.session-token".into(),
            );
        }
        cookies = vec![(SESSION_COOKIE_PREFIX.into(), header.into())];
    }

    let entries: Vec<Value> = cookies
        .into_iter()
        .map(|(name, value)| {
            let http_only = name.starts_with("__Secure-") || name.starts_with("__Host-");
            json!({
                "name": name,
                "value": value,
                "domain": ".chatgpt.com",
                "path": "/",
                "expires": -1,
                "httpOnly": http_only,
                "secure": true,
                "sameSite": "Lax",
            })
        })
        .collect();
    normalize_storage_state(&json!({"cookies": entries, "origins": []}))
}

pub(super) fn read_storage_state(credentials: &Value) -> Result<Value, String> {
    let raw = match credentials
        .get("providerSpecificData")
        .and_then(|data| data.get("storageState"))
    {
        Some(value) if !value.is_null() => value.clone(),
        _ => credentials.get("apiKey").cloned().unwrap_or(Value::Null),
    };
    if let Some(text) = raw.as_str() {
        let trimmed = text.trim();
        if trimmed.starts_with('{') {
            let parsed: Value = serde_json::from_str(trimmed)
                .map_err(|_| "ChatGPT Web browser storage state JSON is invalid".to_string())?;
            return normalize_storage_state(&parsed)
                .map_err(|_| "ChatGPT Web browser storage state JSON is invalid".to_string());
        }
        return storage_state_from_cookie_header(trimmed);
    }
    normalize_storage_state(&raw)
}

pub(super) fn cookie_header(storage_state: &Value) -> String {
    storage_state["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|cookie| {
            let name = cookie["name"].as_str().filter(|s| !s.is_empty())?;
            let value = cookie["value"].as_str()?;
            Some(format!("{name}={value}"))
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn jwt_like(value: &str) -> bool {
    let mut parts = value.split('.');
    let (Some(first), Some(second), Some(third), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let segment = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };
    segment(first) && segment(second) && segment(third)
}

pub(super) fn test_connection(credentials: &Value) -> bool {
    let raw = match credentials
        .get("providerSpecificData")
        .and_then(|data| data.get("storageState"))
    {
        Some(value) if !value.is_null() => value.clone(),
        _ => credentials.get("apiKey").cloned().unwrap_or(Value::Null),
    };
    let Some(text) = raw.as_str() else {
        return false;
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('{') {
        return serde_json::from_str::<Value>(trimmed).is_ok();
    }
    trimmed.contains(SESSION_COOKIE_PREFIX) || jwt_like(trimmed)
}
