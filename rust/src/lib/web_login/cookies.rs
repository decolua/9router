// Cookie header normalization (port of webCookieAuth.js and geminiCookies.js).

use super::js;
use serde_json::Value;
use std::collections::HashMap;

const BEARER_PREFIX: &str = "bearer";
const COOKIE_PREFIX: &str = "cookie:";

pub fn strip_cookie_input_prefix(raw_value: &str) -> String {
    let mut value = js::trim(raw_value);
    if value.len() >= BEARER_PREFIX.len()
        && value.as_bytes()[..BEARER_PREFIX.len()].eq_ignore_ascii_case(BEARER_PREFIX.as_bytes())
    {
        let rest = &value[BEARER_PREFIX.len()..];
        let after = rest.trim_start_matches(js::is_space);
        if after.len() < rest.len() {
            value = after;
        }
    }
    if value.len() >= COOKIE_PREFIX.len()
        && value.as_bytes()[..COOKIE_PREFIX.len()].eq_ignore_ascii_case(COOKIE_PREFIX.as_bytes())
    {
        value = &value[COOKIE_PREFIX.len()..];
    }
    js::trim(value).to_owned()
}

pub fn parse_json_cookies_to_header(raw_value: &str) -> Result<Option<String>, String> {
    let trimmed = js::trim(raw_value);
    if trimmed.is_empty() || !(trimmed.starts_with('[') || trimmed.starts_with('{')) {
        return Ok(None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return Ok(None);
    };
    let entries = match &parsed {
        Value::Array(entries) => entries,
        Value::Object(fields) => match fields.get("cookies") {
            Some(Value::Array(entries)) => entries,
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    if entries.is_empty() {
        return Ok(Some(String::new()));
    }
    let mut parts = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(fields) = entry.as_object() else {
            return Err(format!(
                "Invalid cookie JSON at index {index}: expected an object"
            ));
        };
        let name = match fields.get("name") {
            Some(Value::String(name)) if !name.is_empty() => name,
            _ => {
                return Err(format!(
                    "Invalid cookie JSON at index {index}: missing required field 'name'"
                ));
            }
        };
        let value = match fields.get("value") {
            Some(Value::String(value)) => value,
            _ => {
                return Err(format!(
                    "Invalid cookie JSON at index {index}: missing required field 'value'"
                ));
            }
        };
        parts.push(format!("{name}={value}"));
    }
    Ok(Some(parts.join("; ")))
}

pub fn normalize_cookie_header_input(raw_value: &str) -> Result<String, String> {
    let stripped = strip_cookie_input_prefix(raw_value);
    if let Some(header) = parse_json_cookies_to_header(&stripped)? {
        return Ok(header);
    }
    if stripped.starts_with('[') || stripped.starts_with('{') {
        return Err(
            "Invalid cookie JSON: expected an array of cookie objects or an object with a cookies array"
                .to_owned(),
        );
    }
    Ok(stripped)
}

pub fn normalize_session_cookie_header(
    raw_value: &str,
    default_cookie_name: &str,
) -> Result<String, String> {
    let stripped = strip_cookie_input_prefix(raw_value);
    if stripped.is_empty() {
        return Ok(String::new());
    }
    if let Some(header) = parse_json_cookies_to_header(&stripped)? {
        return Ok(header);
    }
    if stripped.contains('=') {
        return Ok(stripped);
    }
    Ok(format!("{default_cookie_name}={stripped}"))
}

pub fn cookie_jar(raw: &str) -> HashMap<String, String> {
    let mut jar = HashMap::new();
    for part in raw.split(';') {
        let Some(index) = part.find('=') else {
            continue;
        };
        if index == 0 {
            continue;
        }
        let name = js::trim(&part[..index]);
        let value = js::trim(&part[index + 1..]);
        jar.insert(name.to_owned(), value.to_owned());
    }
    jar
}

fn match_cookie_in_blob(blob: &str, name: &str) -> String {
    let bytes = blob.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let candidate = index == 0 || bytes[index - 1] == b';';
        if candidate {
            let mut start = index;
            if index > 0 {
                while start < bytes.len() {
                    let Some(character) = blob[start..].chars().next() else {
                        break;
                    };
                    if js::is_space(character) {
                        start += character.len_utf8();
                    } else {
                        break;
                    }
                }
            }
            if blob[start..].starts_with(name) {
                let after = start + name.len();
                if bytes.get(after) == Some(&b'=') {
                    let value_start = after + 1;
                    let mut value_end = value_start;
                    while value_end < bytes.len() {
                        let Some(character) = blob[value_end..].chars().next() else {
                            break;
                        };
                        if character == ';' || js::is_space(character) {
                            break;
                        }
                        value_end += character.len_utf8();
                    }
                    if value_end > value_start {
                        return blob[value_start..value_end].to_owned();
                    }
                }
            }
        }
        let Some(character) = blob[index..].chars().next() else {
            break;
        };
        index += character.len_utf8();
    }
    String::new()
}

pub fn extract_cookie_value(raw_value: &str, cookie_name: &str) -> String {
    let trimmed = strip_cookie_input_prefix(raw_value);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains(';') {
        return match_cookie_in_blob(&trimmed, cookie_name);
    }
    let prefix = format!("{cookie_name}=");
    if let Some(rest) = trimmed.strip_prefix(prefix.as_str()) {
        return rest.to_owned();
    }
    trimmed
}

fn cookie_pairs_from_json(raw: &str) -> Vec<String> {
    if !raw.starts_with('{') {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let cookies = match parsed.get("cookies") {
        Some(value) if value.is_object() => value,
        _ => &parsed,
    };
    let Some(fields) = cookies.as_object() else {
        return Vec::new();
    };
    let mut pairs = Vec::new();
    for (name, value) in fields {
        if let Value::String(text) = value {
            let trimmed = js::trim(text);
            if !trimmed.is_empty() {
                pairs.push(format!("{name}={trimmed}"));
            }
        }
    }
    pairs
}

pub fn normalize_gemini_cookie_input(raw: &str, cookie_name: &str) -> String {
    let trimmed = js::trim(raw);
    if trimmed.is_empty() {
        return String::new();
    }
    let pairs = cookie_pairs_from_json(trimmed);
    if !pairs.is_empty() {
        return pairs.join("; ");
    }
    if trimmed.contains('=') {
        trimmed.to_owned()
    } else {
        format!("{cookie_name}={trimmed}")
    }
}

pub fn normalize_gemini_validation_cookie(raw: &str) -> Option<String> {
    let mut value = js::trim(raw);
    if value.len() >= COOKIE_PREFIX.len()
        && value.as_bytes()[..COOKIE_PREFIX.len()].eq_ignore_ascii_case(COOKIE_PREFIX.as_bytes())
    {
        value = value[COOKIE_PREFIX.len()..].trim_start_matches(js::is_space);
    }
    let cookie = normalize_gemini_cookie_input(value, "__Secure-1PSID");
    let psid = cookie
        .split(';')
        .map(js::trim)
        .find(|part| part.to_lowercase().starts_with("__secure-1psid="))?;
    let index = psid.find('=')?;
    if js::trim(&psid[index + 1..]).is_empty() {
        return None;
    }
    Some(cookie)
}
