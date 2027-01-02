// muse.ai session facts: cookie parsing and /api/session renewal (port of muse-web/session.js).
use super::super::{NetworkPolicy, TransportError};
use reqwest::{Method, Response, Url, header::{ACCEPT, CONTENT_TYPE, COOKIE, HeaderMap, HeaderValue}};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

pub(super) const SITE: &str = "https://muse.ai";
pub(super) const NEW_THREAD_URL: &str = "https://muse.ai/thread/new";
pub(super) const SESSION_API: &str = "https://muse.ai/api/session";
pub(super) const VM_WAKE_API: &str = "https://muse.ai/api/hatch/vm/wake";
pub(super) const SESSION_COOKIES: &[&str] = &["hatch_sess", "hatch_gw", "hatch_vml", "hatch_native_auth_device"];
pub(super) const MUSE_USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT: Duration = Duration::from_millis(15_000);

#[derive(Debug)]
#[allow(dead_code)]
pub(super) enum MuseWebError {
    Auth(String),
    Upstream(String),
    Quota(String),
    Timeout(String),
    Abort(String),
}

impl MuseWebError {
    pub(super) fn message(&self) -> &str {
        match self {
            Self::Auth(m) | Self::Upstream(m) | Self::Quota(m) | Self::Timeout(m) | Self::Abort(m) => m,
        }
    }
    pub(super) fn status(&self) -> u16 {
        match self {
            Self::Auth(_) => 401,
            Self::Quota(_) => 429,
            Self::Timeout(_) => 504,
            Self::Upstream(_) => 502,
            Self::Abort(_) => 499,
        }
    }
}

pub(super) enum RenewError {
    Muse(MuseWebError),
    Transport(TransportError),
}

const COOKIE_ATTR_NAMES: &[&str] = &["path", "domain", "expires", "max-age", "secure", "httponly", "samesite"];

pub(super) fn parse_cookie_pairs(raw: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() { continue; }
        let Some(eq) = trimmed.find('=') else { continue; };
        if eq == 0 { continue; }
        let name = trimmed[..eq].trim();
        let value = trimmed[eq + 1..].trim();
        if name.is_empty() || value.is_empty() { continue; }
        if COOKIE_ATTR_NAMES.iter().any(|attr| attr.eq_ignore_ascii_case(name)) { continue; }
        pairs.push((name.to_string(), value.to_string()));
    }
    pairs
}

pub(super) fn cookie_header_of(pairs: &[(String, String)]) -> String {
    pairs.iter().filter(|(_, value)| !value.is_empty())
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>().join("; ")
}

#[allow(dead_code)]
pub(super) fn missing_session_cookies(pairs: &[(String, String)]) -> Vec<&'static str> {
    SESSION_COOKIES.iter().copied().filter(|name| !pairs.iter().any(|(n, _)| n == name)).collect()
}

#[allow(dead_code)]
pub(super) struct MuseCookie {
    pub(super) name: String,
    pub(super) value: String,
    pub(super) domain: String,
    pub(super) path: String,
    pub(super) secure: bool,
    pub(super) http_only: bool,
    pub(super) same_site: String,
    pub(super) expires: i64,
}

#[allow(dead_code)]
pub(super) fn to_muse_cookies(header: &str) -> Vec<MuseCookie> {
    parse_cookie_pairs(header).into_iter().map(|(name, value)| MuseCookie {
        domain: if name.starts_with("__Host-") { "muse.ai".into() } else { ".muse.ai".into() },
        name,
        value,
        path: "/".into(),
        secure: true,
        http_only: false,
        same_site: "Lax".into(),
        expires: -1,
    }).collect()
}

fn update_jar(jar: &mut Vec<(String, String)>, name: String, value: String) {
    if let Some(existing) = jar.iter_mut().find(|(n, _)| *n == name) {
        existing.1 = value;
    } else {
        jar.push((name, value));
    }
}

fn parse_set_cookie_line(line: &str) -> Option<(String, String)> {
    let first = line.split(';').next()?.trim();
    let eq = first.find('=')?;
    if eq == 0 { return None; }
    Some((first[..eq].trim().to_string(), first[eq + 1..].trim().to_string()))
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64() != Some(0.0),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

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

fn cookie_header_value(value: String) -> Result<HeaderValue, RenewError> {
    let mut header = HeaderValue::from_str(&value)
        .map_err(|_| RenewError::Muse(MuseWebError::Upstream("muse.ai session endpoint unreachable: invalid cookie header".into())))?;
    header.set_sensitive(true);
    Ok(header)
}

async fn send(client: &reqwest::Client, url: &Url, method: Method, headers: HeaderMap, body: Option<Vec<u8>>)
    -> Result<Response, RenewError>
{
    let mut request = client.request(method, url.clone()).headers(headers);
    if let Some(body) = body { request = request.body(body); }
    match tokio::time::timeout(REQUEST_TIMEOUT, request.send()).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(err)) => Err(RenewError::Muse(MuseWebError::Upstream(format!("muse.ai session endpoint unreachable: {err}")))),
        Err(_) => Err(RenewError::Muse(MuseWebError::Timeout("muse.ai session endpoint timed out".into()))),
    }
}

#[allow(dead_code)]
pub(super) struct SessionMeta {
    pub(super) session_status: Option<Value>,
    pub(super) vm_id: Option<Value>,
    pub(super) vm_state: Option<Value>,
    pub(super) vm_wake_ok: Option<bool>,
    pub(super) warning: Option<String>,
}

pub(super) struct RenewedSession {
    #[allow(dead_code)]
    pub(super) cookie_header: String,
    #[allow(dead_code)]
    pub(super) jar: Vec<(String, String)>,
    #[allow(dead_code)]
    pub(super) meta: SessionMeta,
}

pub(super) async fn renew_session(
    raw_cookie_header: &str, wake_vm: bool, policy: &NetworkPolicy<'_>,
) -> Result<RenewedSession, RenewError> {
    let mut jar: Vec<(String, String)> = Vec::new();
    for (name, value) in parse_cookie_pairs(raw_cookie_header) {
        update_jar(&mut jar, name, value);
    }
    let site = Url::parse(SITE).map_err(|_| RenewError::Transport(TransportError::InvalidDestination))?;
    let client = crate::open_sse::lib::client(&site, policy, true).await.map_err(RenewError::Transport)?;
    let session_url = Url::parse(SESSION_API).map_err(|_| RenewError::Transport(TransportError::InvalidDestination))?;
    let mut headers = HeaderMap::new();
    headers.insert("User-Agent", HeaderValue::from_static(MUSE_USER_AGENT));
    headers.insert("Origin", HeaderValue::from_static(SITE));
    headers.insert("Referer", HeaderValue::from_static(NEW_THREAD_URL));
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(COOKIE, cookie_header_value(cookie_header_of(&jar))?);
    let response = send(&client, &session_url, Method::GET, headers, None).await?;
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return Err(RenewError::Muse(MuseWebError::Auth(format!("muse.ai session rejected (HTTP {status}); cookies are no longer valid"))));
    }
    if status >= 400 {
        return Err(RenewError::Muse(MuseWebError::Upstream(format!("muse.ai session endpoint returned HTTP {status}"))));
    }
    for line in response.headers().get_all("set-cookie").iter() {
        if let Ok(text) = line.to_str()
            && let Some((name, value)) = parse_set_cookie_line(text)
            && !value.is_empty()
        {
            update_jar(&mut jar, name, value);
        }
    }
    let mut body_json = Value::Object(serde_json::Map::new());
    let content_type = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if content_type.starts_with("application/json")
        && let Ok(Ok(bytes)) = tokio::time::timeout(REQUEST_TIMEOUT, response.bytes()).await
        && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
    {
        body_json = parsed;
    }
    let meta_status = body_json.get("status").cloned();
    let meta_vm_id = body_json.get("vm_id").cloned();
    let meta_vm_state = body_json.get("vm_state").cloned();
    let mut vm_wake_ok = None;
    if wake_vm
        && meta_vm_id.as_ref().is_some_and(js_truthy)
        && meta_vm_state.as_ref().and_then(Value::as_str) != Some("DISABLED")
    {
        let wake_result: Result<bool, ()> = async {
            let wake_url = Url::parse(VM_WAKE_API).map_err(|_| ())?;
            let mut headers = HeaderMap::new();
            headers.insert("User-Agent", HeaderValue::from_static(MUSE_USER_AGENT));
            headers.insert("Origin", HeaderValue::from_static(SITE));
            headers.insert("Referer", HeaderValue::from_static(NEW_THREAD_URL));
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(COOKIE, cookie_header_value(cookie_header_of(&jar)).map_err(|_| ())?);
            let payload = json!({
                "vm_id": meta_vm_id.as_ref().unwrap(),
                "retry_count": 0,
                "connect_attempt_id": Uuid::new_v4().to_string(),
            });
            let body = serde_json::to_vec(&payload).map_err(|_| ())?;
            let response = send(&client, &wake_url, Method::POST, headers, Some(body)).await.map_err(|_| ())?;
            Ok(response.status().as_u16() == 200)
        }.await;
        vm_wake_ok = Some(wake_result.unwrap_or(false));
    }
    let renewed_header = cookie_header_of(&jar);
    let warning = meta_status.as_ref().filter(|v| js_truthy(v) && v.as_str() != Some("assigned"))
        .map(|v| format!("session status \"{}\"", js_str(v)));
    Ok(RenewedSession {
        cookie_header: renewed_header,
        jar,
        meta: SessionMeta {
            session_status: meta_status,
            vm_id: meta_vm_id,
            vm_state: meta_vm_state,
            vm_wake_ok,
            warning,
        },
    })
}
