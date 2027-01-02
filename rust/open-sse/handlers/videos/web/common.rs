use super::{ErrorKind, WebError};
use crate::open_sse::lib::{NetworkPolicy, TransportError, client_for, execute};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{
    Method, Response, Url,
    header::{HeaderMap, HeaderName, HeaderValue, LOCATION, SET_COOKIE},
};
use serde_json::Value;
use std::{
    future::Future,
    time::Duration,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub(super) const MAX_RESPONSE_BYTES: usize = 128 * 1024 * 1024;
pub(super) const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_ERROR_BYTES: usize = 1024 * 1024;

const COOKIE_ATTRIBUTE_NAMES: [&str; 7] = [
    "path", "domain", "expires", "max-age", "secure", "httponly", "samesite",
];

/// Same regex as Node's sanitizeSecrets: Bearer tokens and stored credentials.
pub(super) fn sanitize_secrets(text: &str, credentials: Option<&Value>) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = redact_bearer(text);
    if let Some(credentials) = credentials {
        for key in ["accessToken", "refreshToken", "apiKey"] {
            if let Some(secret) = credentials.get(key).and_then(Value::as_str) {
                if secret.encode_utf16().count() >= 8 {
                    out = out.replace(secret, "[redacted]");
                }
            }
        }
    }
    out
}

fn redact_bearer(text: &str) -> String {
    const TOKEN: &[u8] = b"bearer";
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + TOKEN.len() <= bytes.len()
            && bytes[i..i + TOKEN.len()].eq_ignore_ascii_case(TOKEN)
        {
            let mut j = i + TOKEN.len();
            let whitespace_start = j;
            while j < bytes.len() {
                let ch = text[j..].chars().next().unwrap_or('\0');
                if !ch.is_whitespace() {
                    break;
                }
                j += ch.len_utf8();
            }
            if j > whitespace_start {
                let token_start = j;
                let mut k = j;
                while k < bytes.len() {
                    let ch = text[k..].chars().next().unwrap_or('\0');
                    if ch.is_ascii_alphanumeric() || "._~+/=-".contains(ch) {
                        k += ch.len_utf8();
                    } else {
                        break;
                    }
                }
                if k - token_start >= 8 {
                    out.push_str("Bearer [redacted]");
                    i = k;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64().is_some_and(|n| n != 0.0),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Approximate JavaScript `String(value)` for JSON values.
pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => {
            if let Some(value) = v.as_i64() {
                value.to_string()
            } else if let Some(value) = v.as_u64() {
                value.to_string()
            } else if let Some(value) = v.as_f64() {
                if value.is_finite() && value.fract() == 0.0 && value.abs() < 1e21 {
                    format!("{}", value as i64)
                } else {
                    value.to_string()
                }
            } else {
                v.to_string()
            }
        }
        Value::String(v) => v.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

pub(super) fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(v) => f64::from(u8::from(*v)),
        Value::Number(v) => v.as_f64().unwrap_or(f64::NAN),
        Value::String(v) => js_parse_number(v),
        Value::Array(_) => js_parse_number(&js_string(value)),
        Value::Object(_) => f64::NAN,
    }
}

fn js_parse_number(raw: &str) -> f64 {
    let text = raw.trim();
    if text.is_empty() {
        return 0.0;
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).map_or(f64::NAN, |n| n as f64);
    }
    if let Some(oct) = text.strip_prefix("0o").or_else(|| text.strip_prefix("0O")) {
        return u64::from_str_radix(oct, 8).map_or(f64::NAN, |n| n as f64);
    }
    if let Some(bin) = text.strip_prefix("0b").or_else(|| text.strip_prefix("0B")) {
        return u64::from_str_radix(bin, 2).map_or(f64::NAN, |n| n as f64);
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("inf") || lower.contains("nan") || text.contains(['_', 'x']) {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

/// Emit integral numbers without a trailing `.0`, matching JavaScript JSON output.
pub(super) fn number_value(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0
        && value >= i64::MIN as f64 && value <= i64::MAX as f64
    {
        serde_json::json!(value as i64)
    } else if value.is_finite() {
        serde_json::json!(value)
    } else {
        Value::Null
    }
}

/// JavaScript `String.prototype.slice(0, max)` over UTF-16 code units (ASCII exact).
pub(super) fn js_slice(text: &str, max: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.len_utf16();
        if units + width > max {
            break;
        }
        units += width;
        out.push(ch);
    }
    out
}

#[derive(Clone, Default)]
pub(super) struct Cancel(Option<CancellationToken>);

impl Cancel {
    pub(super) fn from_option(token: Option<&CancellationToken>) -> Self {
        Self(token.cloned())
    }

    pub(super) fn is_cancelled(&self) -> bool {
        self.0.as_ref().is_some_and(CancellationToken::is_cancelled)
    }

    pub(super) async fn cancelled(&self) {
        match &self.0 {
            Some(token) => token.cancelled().await,
            None => std::future::pending::<()>().await,
        }
    }

    /// Returns `false` when cancelled before the delay elapsed.
    pub(super) async fn sleep(&self, millis: u64) -> bool {
        let delay = tokio::time::sleep(Duration::from_millis(millis));
        match &self.0 {
            Some(token) => tokio::select! {
                _ = delay => true,
                _ = token.cancelled() => false,
            },
            None => {
                delay.await;
                true
            }
        }
    }

    pub(super) fn check(&self, message: &'static str) -> Result<(), WebError> {
        if self.is_cancelled() {
            Err(WebError::new(ErrorKind::Aborted, message))
        } else {
            Ok(())
        }
    }

    pub(super) async fn timed<T>(
        &self,
        duration: Duration,
        message: &'static str,
        future: impl Future<Output = T>,
    ) -> Result<T, WebError> {
        let delay = tokio::time::sleep(duration);
        tokio::pin!(delay);
        tokio::pin!(future);
        match &self.0 {
            Some(token) => tokio::select! {
                value = &mut future => Ok(value),
                _ = &mut delay => Err(WebError::new(ErrorKind::Timeout, message)),
                _ = token.cancelled() => Err(WebError::new(ErrorKind::Aborted, "aborted")),
            },
            None => tokio::select! {
                value = &mut future => Ok(value),
                _ = &mut delay => Err(WebError::new(ErrorKind::Timeout, message)),
            },
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct TimeoutSpec {
    pub duration: Duration,
    pub message: &'static str,
}

pub(super) struct HttpRequest<'a> {
    pub method: Method,
    pub url: Url,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub policy: &'a NetworkPolicy<'a>,
    pub cancel: Option<&'a Cancel>,
    pub timeout: Option<TimeoutSpec>,
    /// `None` returns 3xx untouched; `Some(n)` follows at most n redirects.
    pub redirects: Option<usize>,
}

pub(super) async fn send(mut request: HttpRequest<'_>) -> Result<Response, WebError> {
    let deadline = request
        .timeout
        .map(|spec| tokio::time::Instant::now() + spec.duration);
    let redirects = request.redirects;
    let mut current = request.url.clone();
    let mut method = request.method.clone();
    let mut body = request.body.clone();
    let mut hop = 0usize;
    loop {
        let http = client_for(&current, request.policy, true).await.map_err(transport_error)?;
        let mut headers = HeaderMap::new();
        for (name, value) in &request.headers {
            let key = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| WebError::new(ErrorKind::InvalidRequest, "invalid request header"))?;
            let mut value = HeaderValue::from_str(value)
                .map_err(|_| WebError::new(ErrorKind::InvalidRequest, "invalid request header"))?;
            let low = name.to_ascii_lowercase();
            if low.contains("authorization")
                || low.contains("cookie")
                || low.contains("token")
                || low.contains("secret")
                || low.contains("key")
            {
                value.set_sensitive(true);
            }
            headers.insert(key, value);
        }
        let mut builder = http.request(method.clone(), current.clone()).headers(headers);
        if let Some(data) = &body {
            builder = builder.body(data.clone());
        }
        let send = execute(http, request.policy, builder, &current);
        let timeout_message = request.timeout.map_or("request timed out", |spec| spec.message);
        let response = match (deadline, request.cancel) {
            (Some(deadline), Some(cancel)) => {
                let outcome = tokio::select! {
                    result = tokio::time::timeout_at(deadline, send) => result,
                    _ = cancel.cancelled() => return Err(WebError::new(ErrorKind::Aborted, "aborted")),
                };
                outcome
                    .map_err(|_| WebError::new(ErrorKind::Timeout, timeout_message))?
            }
            (Some(deadline), None) => tokio::time::timeout_at(deadline, send)
                .await
                .map_err(|_| WebError::new(ErrorKind::Timeout, timeout_message))?,
            (None, Some(cancel)) => tokio::select! {
                result = send => result,
                _ = cancel.cancelled() => return Err(WebError::new(ErrorKind::Aborted, "aborted")),
            },
            (None, None) => send.await,
        }
        .map_err(transport_error)?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            if let (Some(limit), Some(location)) = (redirects, location) {
                if hop >= limit {
                    return Err(WebError::new(
                        ErrorKind::Upstream,
                        "upstream redirect limit exceeded",
                    ));
                }
                let next = current.join(&location).map_err(|_| {
                    WebError::new(ErrorKind::Upstream, "invalid upstream redirect")
                })?;
                let cross_origin = next.origin().ascii_serialization()
                    != current.origin().ascii_serialization();
                if (status == 303 && method != Method::GET && method != Method::HEAD)
                    || (matches!(status, 301 | 302) && method == Method::POST)
                {
                    method = Method::GET;
                    body = None;
                }
                if cross_origin {
                    request.headers.retain(|(name, _)| {
                        !name.eq_ignore_ascii_case("cookie")
                            && !name.eq_ignore_ascii_case("authorization")
                    });
                }
                current = next;
                hop += 1;
                continue;
            }
        }
        return Ok(response);
    }
}

fn transport_error(error: TransportError) -> WebError {
    let message = match error {
        TransportError::InvalidDestination => "request destination is not allowed",
        TransportError::ProxyUnavailable => "proxy unavailable",
        TransportError::Timeout => "request timed out",
        TransportError::Connection => "connection failed",
        TransportError::DeliveryUnknown => "delivery unknown",
        TransportError::Redirect => "redirect not allowed",
        TransportError::InvalidRequest => "invalid request",
        TransportError::UnsupportedProvider => "unsupported provider",
    };
    let kind = if error == TransportError::Timeout {
        ErrorKind::Timeout
    } else {
        ErrorKind::Upstream
    };
    WebError::new(kind, message)
}

pub(super) fn reqwest_error(error: reqwest::Error) -> WebError {
    if error.is_timeout() {
        return WebError::new(ErrorKind::Timeout, "request timed out");
    }
    if error.is_connect() {
        return WebError::new(ErrorKind::Upstream, "connection failed");
    }
    if error.is_redirect() {
        return WebError::new(ErrorKind::Upstream, "redirect not allowed");
    }
    WebError::new(ErrorKind::Upstream, "upstream request failed")
}

pub(super) async fn read_bytes(
    mut response: Response,
    limit: usize,
    too_large: &'static str,
    cancel: Option<&Cancel>,
) -> Result<Vec<u8>, WebError> {
    if response.content_length().is_some_and(|size| size > limit as u64) {
        return Err(WebError::new(ErrorKind::Upstream, too_large));
    }
    let mut bytes = Vec::new();
    loop {
        let chunk = match cancel {
            Some(cancel) => tokio::select! {
                result = response.chunk() => result,
                _ = cancel.cancelled() => return Err(WebError::new(ErrorKind::Aborted, "aborted")),
            },
            None => response.chunk().await,
        }
        .map_err(reqwest_error)?;
        let Some(chunk) = chunk else { break };
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(WebError::new(ErrorKind::Upstream, too_large));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(super) async fn read_text(
    response: Response,
    limit: usize,
    too_large: &'static str,
    cancel: Option<&Cancel>,
) -> Result<String, WebError> {
    let bytes = read_bytes(response, limit, too_large, cancel).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(super) fn set_cookies(response: &Response) -> Vec<String> {
    response
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(str::to_owned)
        .collect()
}

pub(super) fn read_set_cookie(response: &Response, name: &str) -> Option<String> {
    for line in set_cookies(response) {
        let pair = line.split(';').next().unwrap_or_default().trim();
        if let Some((key, value)) = pair.split_once('=') {
            if key.trim() == name {
                let value = value.trim();
                return (!value.is_empty()).then(|| value.to_owned());
            }
        }
    }
    None
}

/// Ordered cookie jar with JavaScript `Map` update semantics.
#[derive(Clone, Default)]
pub(super) struct CookieJar(Vec<(String, String)>);

impl CookieJar {
    pub(super) fn from_header(header: &str) -> Self {
        let mut jar = Self::default();
        for part in header.split(';') {
            let Some((name, value)) = part.split_once('=') else {
                continue;
            };
            let name = name.trim();
            if !name.is_empty() {
                jar.set(name.to_owned(), value.trim().to_owned());
            }
        }
        jar
    }

    pub(super) fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    pub(super) fn set(&mut self, name: String, value: String) {
        if let Some(slot) = self.0.iter_mut().find(|(key, _)| *key == name) {
            slot.1 = value;
        } else {
            self.0.push((name, value));
        }
    }

    pub(super) fn header(&self) -> String {
        self.0
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

pub(super) fn strip_cookie_input_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_bearer = if trimmed.len() >= 6
        && trimmed.is_char_boundary(6)
        && trimmed[..6].eq_ignore_ascii_case("bearer")
    {
        let rest = &trimmed[6..];
        let stripped = rest.trim_start_matches(char::is_whitespace);
        if stripped.len() != rest.len() {
            stripped
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    if without_bearer.len() >= 7
        && without_bearer.is_char_boundary(7)
        && without_bearer[..7].eq_ignore_ascii_case("cookie:")
    {
        without_bearer[7..].trim().to_owned()
    } else {
        without_bearer.trim().to_owned()
    }
}

pub(super) fn parse_json_cookies_to_header(trimmed: &str) -> Result<Option<String>, String> {
    if !trimmed.starts_with('[') && !trimmed.starts_with('{') {
        return Ok(None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return Ok(None);
    };
    let list = if let Some(items) = parsed.as_array() {
        items
    } else if let Some(items) = parsed.get("cookies").and_then(Value::as_array) {
        items
    } else {
        return Ok(None);
    };
    if list.is_empty() {
        return Ok(Some(String::new()));
    }
    let mut parts = Vec::with_capacity(list.len());
    for (index, entry) in list.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            return Err(format!(
                "Invalid cookie JSON at index {index}: expected an object"
            ));
        };
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| {
                format!("Invalid cookie JSON at index {index}: missing required field 'name'")
            })?;
        let value = object
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                format!("Invalid cookie JSON at index {index}: missing required field 'value'")
            })?;
        parts.push(format!("{name}={value}"));
    }
    Ok(Some(parts.join("; ")))
}

pub(super) fn normalize_cookie_header_input(raw: &str) -> Result<String, String> {
    let stripped = strip_cookie_input_prefix(raw);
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

/// Cookie pairs for muse (attributes and empty values skipped), preserving order.
pub(super) fn parse_cookie_pairs(raw: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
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
        if COOKIE_ATTRIBUTE_NAMES
            .iter()
            .any(|attr| name.eq_ignore_ascii_case(attr))
        {
            continue;
        }
        pairs.push((name.to_owned(), value.to_owned()));
    }
    pairs
}

pub(super) fn has_cookie_pair(raw: &str, name: &str) -> bool {
    let needle = format!("{name}=");
    let mut offset = 0;
    while let Some(index) = raw[offset..].find(needle.as_str()) {
        let at = offset + index;
        if at == 0 {
            return true;
        }
        let prefix = &raw[..at];
        if let Some(semicolon) = prefix.rfind(';') {
            if prefix[semicolon + 1..].chars().all(char::is_whitespace) {
                return true;
            }
        }
        offset = at + needle.len();
    }
    false
}

pub(super) fn extract_cookie_value(raw: &str, name: &str) -> String {
    let trimmed = strip_cookie_input_prefix(raw);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains(';') {
        let needle = format!("{name}=");
        let mut offset = 0;
        while let Some(index) = trimmed[offset..].find(needle.as_str()) {
            let at = offset + index;
            let valid_prefix = if at == 0 {
                true
            } else {
                let prefix = &trimmed[..at];
                prefix
                    .rfind(';')
                    .is_some_and(|semicolon| prefix[semicolon + 1..].chars().all(char::is_whitespace))
            };
            if valid_prefix {
                let rest = &trimmed[at + needle.len()..];
                let value: String = rest.chars().take_while(|ch| *ch != ';' && !ch.is_whitespace()).collect();
                if !value.is_empty() {
                    return value;
                }
            }
            offset = at + needle.len();
        }
        return String::new();
    }
    let prefix = format!("{name}=");
    if let Some(rest) = trimmed.strip_prefix(prefix.as_str()) {
        return rest.to_owned();
    }
    trimmed
}

pub(super) fn build_grok_cookie_header(raw: &str) -> String {
    let sso = extract_cookie_value(raw, "sso");
    if sso.is_empty() {
        return String::new();
    }
    let mut parts = vec![format!("sso={sso}")];
    for name in ["sso-rw", "cf_clearance", "__cf_bm"] {
        if has_cookie_pair(raw, name) {
            let value = extract_cookie_value(raw, name);
            if !value.is_empty() {
                parts.push(format!("{name}={value}"));
            }
        }
    }
    parts.join("; ")
}

pub(super) fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() || "-_.!~*'()".contains(ch) {
            out.push(ch);
        } else {
            let mut buffer = [0u8; 4];
            for byte in ch.encode_utf8(&mut buffer).as_bytes() {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

pub(super) fn decode_jwt(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let translated: String = payload
        .chars()
        .map(|ch| match ch {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    let mut text = translated;
    while text.len() % 4 != 0 {
        text.push('=');
    }
    let bytes = STANDARD.decode(text).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Node `Buffer.from(value, "base64")` is lenient; ignore invalid characters and padding.
pub(super) fn decode_base64_lenient(raw: &str) -> Vec<u8> {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch == '=' {
            break;
        }
        let mapped = match ch {
            '-' => '+',
            '_' => '/',
            other => other,
        };
        if mapped.is_ascii_alphanumeric() || mapped == '+' || mapped == '/' {
            cleaned.push(mapped);
        }
    }
    if cleaned.len() % 4 == 1 {
        cleaned.pop();
    }
    while cleaned.len() % 4 != 0 {
        cleaned.push('=');
    }
    STANDARD.decode(cleaned).unwrap_or_default()
}

pub(super) fn random_uuid() -> String {
    Uuid::new_v4().to_string()
}

pub(super) fn random_chars(len: usize, alphanumeric: bool) -> String {
    let alphabet: &[u8] = if alphanumeric {
        b"abcdefghijklmnopqrstuvwxyz0123456789"
    } else {
        b"abcdefghijklmnopqrstuvwxyz"
    };
    let mut out = String::with_capacity(len);
    while out.len() < len {
        let bytes = *Uuid::new_v4().as_bytes();
        for byte in bytes {
            if out.len() == len {
                break;
            }
            out.push(alphabet[usize::from(byte) % alphabet.len()] as char);
        }
    }
    out
}

pub(super) fn is_http_url(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"https://"))
        || bytes
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"http://"))
}
