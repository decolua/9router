use super::super::{Error, Failure};
use crate::open_sse::executors::NetworkPolicy;
use crate::open_sse::lib::{client_for, execute};
use base64::Engine as _;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value};
use std::time::{Duration, Instant};
use url::Url;

pub(super) struct WebErr {
    pub(super) status: u16,
    pub(super) message: String,
}

pub(super) type WebResult<T> = Result<T, WebErr>;

pub(super) fn err<T>(status: u16, message: impl Into<String>) -> WebResult<T> {
    Err(WebErr {
        status,
        message: message.into(),
    })
}

pub(super) fn fail<T>(message: impl Into<String>) -> WebResult<T> {
    err(502, message)
}

pub(super) fn problem(status: u16, message: impl Into<String>) -> WebErr {
    WebErr {
        status,
        message: message.into(),
    }
}

pub(super) fn failure(message: impl Into<String>) -> WebErr {
    problem(502, message)
}

// Mirrors imageGenerationCore.js:105-108 error formatting for executor adapters.
pub(super) fn into_core(error: WebErr) -> Error {
    let failure = Failure(error.status, format!("[{}]: {}", error.status, error.message));
    match error.status {
        401 | 403 | 429 => Error::Rejected(failure),
        _ => Error::Stop(failure),
    }
}

pub(super) struct Media {
    pub(super) b64: Option<String>,
    pub(super) url: Option<String>,
    pub(super) mime: Option<String>,
    /// Cookies rotated in place on use (UC `__client`); persisted by the caller.
    pub(super) rotated_api_key: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct RotatedApiKey(pub(crate) String);

impl Media {
    pub(super) fn b64(b64: String, mime: Option<String>) -> Self {
        Self {
            b64: Some(b64),
            url: None,
            mime,
            rotated_api_key: None,
        }
    }

    pub(super) fn url(url: String) -> Self {
        Self {
            b64: None,
            url: Some(url),
            mime: None,
            rotated_api_key: None,
        }
    }
}

pub(super) fn now_sec() -> i64 {
    chrono::Utc::now().timestamp()
}

pub(super) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(super) fn encode_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// Node's Buffer.from(text, "base64") is forgiving; keep the same shape for binary output.
pub(super) fn decode_base64_lenient(text: &str) -> Vec<u8> {
    let url_safe = text.contains('-') || text.contains('_');
    let cleaned: String = text
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(*c, '+' | '/' | '=' | '-' | '_'))
        .collect();
    let mut padded = cleaned.trim_end_matches('=').to_owned();
    while padded.len() % 4 != 0 {
        padded.push('=');
    }
    let decoded = if url_safe {
        base64::engine::general_purpose::URL_SAFE.decode(padded.as_bytes())
    } else {
        base64::engine::general_purpose::STANDARD.decode(padded.as_bytes())
    };
    decoded.unwrap_or_default()
}

pub(super) fn headers<K: AsRef<str>>(pairs: &[(K, String)]) -> WebResult<HeaderMap> {
    let mut out = HeaderMap::new();
    for (name, value) in pairs {
        let name: &str = name.as_ref();
        let key = HeaderName::from_bytes(name.as_bytes()).map_err(|_| failure("invalid request header"))?;
        let mut val = HeaderValue::from_str(value).map_err(|_| failure("invalid request header value"))?;
        let low = name.to_ascii_lowercase();
        if low.contains("authorization")
            || low.contains("cookie")
            || low.contains("token")
            || low.contains("secret")
            || low.contains("key")
        {
            val.set_sensitive(true);
        }
        out.insert(key, val);
    }
    Ok(out)
}

pub(super) fn add_header(map: &mut HeaderMap, name: &str, value: &str) -> WebResult<()> {
    let key = HeaderName::from_bytes(name.as_bytes()).map_err(|_| failure("invalid request header"))?;
    let mut val = HeaderValue::from_str(value).map_err(|_| failure("invalid request header value"))?;
    let low = name.to_ascii_lowercase();
    if low.contains("authorization")
        || low.contains("cookie")
        || low.contains("token")
        || low.contains("secret")
        || low.contains("key")
    {
        val.set_sensitive(true);
    }
    map.insert(key, val);
    Ok(())
}

pub(super) async fn send(
    method: reqwest::Method,
    url: &str,
    headers: HeaderMap,
    body: Option<String>,
    policy: &NetworkPolicy<'_>,
    timeout: Duration,
) -> WebResult<reqwest::Response> {
    let parsed = Url::parse(url).map_err(|_| failure("fetch failed"))?;
    let http = client_for(&parsed, policy, true)
        .await
        .map_err(|_| failure("fetch failed"))?;
    let mut request = http.request(method, parsed.clone()).headers(headers);
    if let Some(body) = body {
        request = request.body(body);
    }
    match tokio::time::timeout(timeout, execute(http, policy, request, &parsed)).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(_)) => fail("fetch failed"),
        Err(_) => fail("request timed out"),
    }
}

pub(super) async fn follow(
    method: reqwest::Method,
    url: &str,
    headers: HeaderMap,
    policy: &NetworkPolicy<'_>,
    timeout: Duration,
) -> WebResult<reqwest::Response> {
    let deadline = Instant::now() + timeout;
    let mut current = Url::parse(url).map_err(|_| failure("fetch failed"))?;
    let mut headers = headers;
    for _ in 0..10 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return fail("request timed out");
        }
        let http = client_for(&current, policy, true)
            .await
            .map_err(|_| failure("fetch failed"))?;
        let request = http.request(method.clone(), current.clone()).headers(headers.clone());
        let response = match tokio::time::timeout(remaining, execute(http, policy, request, &current)).await {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => return fail("fetch failed"),
            Err(_) => return fail("request timed out"),
        };
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(location) = response.headers().get("location").and_then(|v| v.to_str().ok())
        {
            let next = current.join(location).map_err(|_| failure("invalid redirect"))?;
            if next.origin() != current.origin() {
                headers.remove("authorization");
                headers.remove("cookie");
            }
            current = next;
            continue;
        }
        return Ok(response);
    }
    fail("redirect limit exceeded")
}

pub(super) async fn read_limited(mut response: reqwest::Response, limit: usize) -> WebResult<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if out.len().saturating_add(chunk.len()) > limit {
                    return fail(format!("response exceeded {limit} bytes"));
                }
                out.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return fail("response read failed"),
        }
    }
    Ok(out)
}

pub(super) async fn read_text_limited(response: reqwest::Response, limit: usize) -> WebResult<String> {
    let bytes = read_limited(response, limit).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(super) fn set_cookies(response: &reqwest::Response) -> Vec<String> {
    response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(str::to_owned)
        .collect()
}

pub(super) fn set_cookie_value(lines: &[String], name: &str) -> String {
    for line in lines {
        let pair = line.split(';').next().unwrap_or("").trim();
        if let Some(eq) = pair.find('=')
            && eq > 0
            && pair[..eq].trim() == name
        {
            return pair[eq + 1..].trim().to_owned();
        }
    }
    String::new()
}

pub(super) fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

pub(super) fn clamped_n(value: &Value, max: f64) -> f64 {
    let n = js_number(value);
    let n = if n.is_nan() || n == 0.0 { 1.0 } else { n };
    n.min(max).max(1.0)
}

pub(super) fn iterations(n: f64) -> usize {
    n.max(1.0).ceil() as usize
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub(super) fn js_or_empty(value: &Value) -> String {
    if js_truthy(value) {
        js_string(value)
    } else {
        String::new()
    }
}

pub(super) fn js_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

pub(super) fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(super) fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

pub(super) fn form_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => out.push(*byte as char),
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub(super) fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\''
            | b'(' | b')' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub(super) async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

pub(super) fn object(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = Map::new();
    for (key, value) in pairs {
        map.insert(key.to_owned(), value);
    }
    Value::Object(map)
}

