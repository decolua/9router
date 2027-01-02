// Gemini cookie input normalization and Playwright cookie conversion
// (ports of gemini-web.js helpers, utils/geminiCookies.js and utils/webCookieAuth.js).
use serde_json::Value;

pub(super) const DEFAULT_COOKIE_NAME: &str = "__Secure-1PSID";
const PSIDTS_COOKIE_NAME: &str = "__Secure-1PSIDTS";
const COOKIE_ATTRIBUTE_NAMES: [&str; 7] = [
    "path", "domain", "expires", "max-age", "secure", "httponly", "samesite",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PlaywrightCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
}

fn read_credential_string(value: Option<&Value>) -> String {
    match value.and_then(Value::as_str) {
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() { String::new() } else { trimmed.to_string() }
        }
        None => String::new(),
    }
}

fn cookie_pairs_from_json(raw: &str) -> Vec<String> {
    if !raw.starts_with('{') {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let cookies = match parsed.get("cookies") {
        Some(Value::Object(map)) => map,
        _ => match parsed.as_object() {
            Some(map) => map,
            None => return Vec::new(),
        },
    };
    cookies
        .iter()
        .filter_map(|(name, value)| {
            let value = value.as_str()?.trim();
            if value.is_empty() {
                return None;
            }
            Some(format!("{name}={value}"))
        })
        .collect()
}

pub(super) fn normalize_cookie_input(raw: &str, cookie_name: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let json_pairs = cookie_pairs_from_json(trimmed);
    if !json_pairs.is_empty() {
        return json_pairs.join("; ");
    }
    if trimmed.contains('=') {
        return trimmed.to_string();
    }
    format!("{cookie_name}={trimmed}")
}

fn strip_cookie_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    match trimmed.get(..7) {
        Some(prefix) if prefix.eq_ignore_ascii_case("cookie:") => trimmed[7..].trim_start(),
        _ => trimmed,
    }
}

#[allow(dead_code)]
pub(super) fn normalize_validation_cookie(raw: &str) -> Option<String> {
    let cookie = normalize_cookie_input(strip_cookie_prefix(raw), DEFAULT_COOKIE_NAME);
    let psid = cookie
        .split(';')
        .map(str::trim)
        .find(|part| part.to_lowercase().starts_with("__secure-1psid="))?;
    let value = psid.split_once('=').map(|(_, value)| value.trim()).unwrap_or("");
    if value.is_empty() {
        return None;
    }
    Some(cookie)
}

#[allow(dead_code)]
pub(super) fn parse_cookies(raw: &str) -> Vec<(String, String)> {
    raw.split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .filter_map(|part| {
            let (name, value) = part.split_once('=')?;
            let name = name.trim();
            let value = value.trim();
            if name.is_empty() || value.is_empty() {
                return None;
            }
            if COOKIE_ATTRIBUTE_NAMES.contains(&name.to_lowercase().as_str()) {
                return None;
            }
            Some((name.to_string(), value.to_string()))
        })
        .collect()
}

#[allow(dead_code)]
pub(super) fn to_playwright_cookies(raw: &str, default_domain: &str) -> Vec<PlaywrightCookie> {
    let mut entries = Vec::new();
    let bare_domain = default_domain.strip_prefix('.').unwrap_or(default_domain);
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((name, value)) = trimmed.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if COOKIE_ATTRIBUTE_NAMES.contains(&name.to_lowercase().as_str()) {
            continue;
        }
        let domain = if name.starts_with("__Host-") {
            bare_domain.to_string()
        } else {
            default_domain.to_string()
        };
        entries.push(PlaywrightCookie {
            name: name.to_string(),
            value: value.to_string(),
            domain,
            path: "/".into(),
            secure: true,
        });
    }
    entries
}

fn read_provider_specific_string(provider_data: Option<&Value>, keys: &[&str]) -> String {
    let Some(data) = provider_data.filter(|value| value.is_object()) else {
        return String::new();
    };
    for key in keys {
        let value = read_credential_string(data.get(*key));
        if !value.is_empty() {
            return value;
        }
    }
    String::new()
}

pub(super) fn resolve_gemini_web_cookie(credentials: &Value) -> String {
    let direct = {
        let api_key = read_credential_string(credentials.get("apiKey"));
        if api_key.is_empty() {
            read_credential_string(credentials.get("cookie"))
        } else {
            api_key
        }
    };
    if !direct.is_empty() {
        return normalize_cookie_input(&direct, DEFAULT_COOKIE_NAME);
    }
    let provider_data = credentials.get("providerSpecificData");
    let cookie = read_provider_specific_string(provider_data, &["cookie"]);
    if !cookie.is_empty() {
        return normalize_cookie_input(&cookie, DEFAULT_COOKIE_NAME);
    }
    let psid = read_provider_specific_string(provider_data, &["__Secure-1PSID"]);
    let psidts = read_provider_specific_string(provider_data, &["__Secure-1PSIDTS"]);
    [
        if psid.is_empty() { String::new() } else { normalize_cookie_input(&psid, DEFAULT_COOKIE_NAME) },
        if psidts.is_empty() { String::new() } else { normalize_cookie_input(&psidts, PSIDTS_COOKIE_NAME) },
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("; ")
}

#[allow(dead_code)]
pub(super) fn test_connection(credentials: &Value) -> bool {
    let cookie = resolve_gemini_web_cookie(credentials);
    if cookie.is_empty() {
        return false;
    }
    parse_cookies(&cookie).iter().any(|(_, value)| !value.is_empty())
}
