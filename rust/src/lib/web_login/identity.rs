// Identity + liveness probes for web-cookie providers (port of webIdentity.js).

use super::cookies::{
    cookie_jar, extract_cookie_value, normalize_cookie_header_input,
    normalize_gemini_validation_cookie, normalize_session_cookie_header,
};
use super::js;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const GROK_UA: &str = crate::open_sse::browser::tls::GROK_TLS_USER_AGENT;
const TIMEOUT_MS: u64 = 15_000;
const GEMINI_BODY_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IdentityStatus {
    Valid,
    Invalid,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
pub struct Identity {
    pub ok: bool,
    pub status: IdentityStatus,
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn ok(email: &str) -> Identity {
    Identity {
        ok: true,
        status: IdentityStatus::Valid,
        email: email.to_owned(),
        error: None,
    }
}

fn rejected(error: impl Into<String>) -> Identity {
    Identity {
        ok: false,
        status: IdentityStatus::Invalid,
        email: String::new(),
        error: Some(error.into()),
    }
}

fn unknown(error: impl Into<String>) -> Identity {
    Identity {
        ok: false,
        status: IdentityStatus::Unknown,
        email: String::new(),
        error: Some(error.into()),
    }
}

struct ResponseData {
    status: u16,
    ok: bool,
    text: String,
    error: Option<String>,
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::limited(20))
        .retry(reqwest::retry::never())
        .timeout(Duration::from_millis(TIMEOUT_MS))
        .build()
        .map_err(|error| error.to_string())
}

async fn execute(builder: reqwest::RequestBuilder) -> ResponseData {
    match builder.send().await {
        Err(error) => ResponseData {
            status: 0,
            ok: false,
            text: String::new(),
            error: Some(error.to_string()),
        },
        Ok(response) => {
            let status = response.status().as_u16();
            let ok = response.status().is_success();
            let text = response.text().await.unwrap_or_default();
            ResponseData {
                status,
                ok,
                text,
                error: None,
            }
        }
    }
}

async fn execute_limited(builder: reqwest::RequestBuilder, limit: usize) -> ResponseData {
    match builder.send().await {
        Err(error) => ResponseData {
            status: 0,
            ok: false,
            text: String::new(),
            error: Some(error.to_string()),
        },
        Ok(mut response) => {
            let status = response.status().as_u16();
            let ok = response.status().is_success();
            let mut body = Vec::new();
            while body.len() < limit {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        let remaining = limit - body.len();
                        if chunk.len() > remaining {
                            body.extend_from_slice(&chunk[..remaining]);
                            break;
                        }
                        body.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
            ResponseData {
                status,
                ok,
                text: String::from_utf8_lossy(&body).into_owned(),
                error: None,
            }
        }
    }
}

pub fn decode_jwt_payload(token: &str) -> Option<Value> {
    let cleaned = token.strip_prefix("base64-").unwrap_or(token);
    let payload = cleaned.split('.').nth(1)?;
    if payload.is_empty() {
        return None;
    }
    let compact: String = payload
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let compact = compact.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD
        .decode(compact)
        .or_else(|_| STANDARD_NO_PAD.decode(compact))
        .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

fn network_error(response: &ResponseData) -> String {
    response
        .error
        .clone()
        .unwrap_or_else(|| "Network request failed".to_owned())
}

async fn probe_deepseek(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let mut token = js::trim(credential).to_owned();
    if let Ok(parsed) = serde_json::from_str::<Value>(&token) {
        if let Some(value) = parsed.get("value").and_then(Value::as_str) {
            token = value.to_owned();
        }
    }
    if token.is_empty() {
        return Ok(rejected("Missing userToken"));
    }
    let response = execute(
        client
            .get("https://chat.deepseek.com/api/v0/users/current")
            .header(reqwest::header::USER_AGENT, UA)
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "*/*")
            .header("Origin", "https://chat.deepseek.com")
            .header("Referer", "https://chat.deepseek.com/")
            .header("X-Client-Bundle-Id", "com.deepseek.chat")
            .header("X-Client-Platform", "web")
            .header("X-Client-Version", "2.0.0"),
    )
    .await;
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("userToken is invalid or expired"));
    }
    if !response.ok {
        return Ok(unknown(format!(
            "DeepSeek returned HTTP {}",
            response.status
        )));
    }
    let Ok(json) = serde_json::from_str::<Value>(&response.text) else {
        return Ok(unknown("DeepSeek returned invalid JSON"));
    };
    let code = json.get("code").map(js::json_number).unwrap_or(f64::NAN);
    if code == 40003.0 {
        return Ok(rejected("userToken is invalid or expired"));
    }
    let biz = &json["data"]["biz_data"];
    if !biz.get("token").map(js::truthy).unwrap_or(false) {
        return Ok(rejected("DeepSeek rejected the userToken"));
    }
    let email = biz.get("email").and_then(Value::as_str).unwrap_or("");
    Ok(ok(email))
}

async fn probe_chatgpt(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let cookie = normalize_session_cookie_header(credential, "__Secure-next-auth.session-token")?;
    if cookie.is_empty() {
        return Ok(rejected("Missing session cookie"));
    }
    let response = execute(
        client
            .get("https://chatgpt.com/api/auth/session")
            .header(reqwest::header::USER_AGENT, UA)
            .header("Cookie", cookie)
            .header("Accept", "application/json"),
    )
    .await;
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("Session cookie is invalid or expired"));
    }
    if !response.ok {
        return Ok(unknown(format!(
            "ChatGPT returned HTTP {}",
            response.status
        )));
    }
    let Ok(json) = serde_json::from_str::<Value>(&response.text) else {
        return Ok(unknown("ChatGPT returned invalid JSON"));
    };
    match json.get("user").and_then(|user| user.get("email")) {
        Some(email) if js::truthy(email) => {
            let email = match email {
                Value::String(email) => email.clone(),
                other => js::string(other),
            };
            Ok(ok(&email))
        }
        _ => Ok(rejected("ChatGPT session is not signed in")),
    }
}

async fn grok_tls_session(credential: &str) -> Option<ResponseData> {
    let url = reqwest::Url::parse("https://grok.com/api/auth/session").ok()?;
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in [
        (reqwest::header::USER_AGENT, GROK_UA),
        (reqwest::header::ACCEPT, "application/json"),
    ] {
        headers.insert(name, reqwest::header::HeaderValue::from_static(value));
    }
    let mut cookie = reqwest::header::HeaderValue::from_str(credential).ok()?;
    cookie.set_sensitive(true);
    headers.insert(reqwest::header::COOKIE, cookie);
    headers.insert("origin", reqwest::header::HeaderValue::from_static("https://grok.com"));
    headers.insert("referer", reqwest::header::HeaderValue::from_static("https://grok.com/"));
    let response = crate::open_sse::browser::tls::request(
        reqwest::Method::GET,
        &url,
        &headers,
        None,
        &crate::open_sse::executors::NetworkPolicy::default(),
    )
    .await
    .ok()?;
    Some(ResponseData {
        status: response.status,
        ok: (200..300).contains(&response.status),
        text: String::from_utf8_lossy(&response.body).into_owned(),
        error: None,
    })
}

async fn probe_grok(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let sso = extract_cookie_value(credential, "sso");
    if sso.is_empty() {
        return Ok(rejected("Missing sso cookie"));
    }
    // Node prefers a Chrome-TLS wreq-js request and falls back to plain fetch.
    let response = match grok_tls_session(credential).await {
        Some(response) => response,
        None => {
            execute(
                client
                    .get("https://grok.com/api/auth/session")
                    .header(reqwest::header::USER_AGENT, GROK_UA)
                    .header("Cookie", credential)
                    .header("Accept", "application/json")
                    .header("Origin", "https://grok.com")
                    .header("Referer", "https://grok.com/"),
            )
            .await
        }
    };
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("sso cookie is invalid or expired"));
    }
    if !response.ok {
        return Ok(unknown(format!("Grok returned HTTP {}", response.status)));
    }
    let Ok(json) = serde_json::from_str::<Value>(&response.text) else {
        return Ok(unknown("Grok returned invalid JSON"));
    };
    if json.get("status").and_then(Value::as_str) != Some("authenticated") {
        return Ok(rejected("Grok session is not signed in"));
    }
    let email = json
        .get("session")
        .and_then(|session| session.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("");
    Ok(ok(email))
}

async fn probe_gemini(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let Some(cookie) = normalize_gemini_validation_cookie(credential) else {
        return Ok(rejected("Missing __Secure-1PSID cookie"));
    };
    let response = execute_limited(
        client
            .get("https://gemini.google.com/app")
            .header(reqwest::header::USER_AGENT, UA)
            .header("Cookie", cookie)
            .header("Accept", "text/html,application/xhtml+xml"),
        GEMINI_BODY_LIMIT,
    )
    .await;
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("__Secure-1PSID cookie is invalid or expired"));
    }
    if response.status != 200 {
        return Ok(unknown(format!("Gemini returned HTTP {}", response.status)));
    }
    if !has_snlm0e(&response.text) {
        return Ok(rejected("Gemini session is not signed in"));
    }
    Ok(ok(""))
}

fn has_snlm0e(text: &str) -> bool {
    const MARKER: &str = "\"SNlM0e\"";
    let mut rest = text;
    while let Some(index) = rest.find(MARKER) {
        let after = &rest[index + MARKER.len()..];
        let after = after.trim_start_matches(js::is_space);
        if let Some(after_colon) = after.strip_prefix(':') {
            let after_colon = after_colon.trim_start_matches(js::is_space);
            if let Some(after_quote) = after_colon.strip_prefix('"') {
                if after_quote.find('"').is_some_and(|close| close > 0) {
                    return true;
                }
            }
        }
        rest = &rest[index + 1..];
    }
    false
}

async fn probe_muse(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let credential = match normalize_cookie_header_input(credential) {
        Ok(credential) => credential,
        Err(error) => return Ok(rejected(error)),
    };
    let jar = cookie_jar(&credential);
    if !jar.get("hatch_sess").is_some_and(|value| !value.is_empty()) {
        return Ok(rejected("Missing hatch_sess cookie"));
    }
    let response = execute(
        client
            .get("https://muse.ai/api/session")
            .header(reqwest::header::USER_AGENT, UA)
            .header("Cookie", credential)
            .header("Accept", "application/json")
            .header("Origin", "https://muse.ai")
            .header("Referer", "https://muse.ai/thread/new"),
    )
    .await;
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("muse.ai session cookie is invalid or expired"));
    }
    if !response.ok {
        return Ok(unknown(format!(
            "muse.ai returned HTTP {}",
            response.status
        )));
    }
    Ok(ok(""))
}

async fn probe_uc(client: &reqwest::Client, credential: &str) -> Result<Identity, String> {
    let jar = cookie_jar(credential);
    let client_token = match jar.get("__client") {
        Some(value) if !value.is_empty() => value.clone(),
        _ => return Ok(rejected("Missing __client cookie")),
    };
    let mut sid = decode_jwt_payload(&client_token)
        .and_then(|payload| {
            payload
                .get("sid")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .filter(|sid| !sid.is_empty());
    if sid.is_none() {
        let list = execute(
            client
                .get("https://clerk.uncensored.com/v1/client?_clerk_js_version=5.127.1")
                .header(reqwest::header::USER_AGENT, UA)
                .header("Cookie", format!("__client={client_token}"))
                .header("Accept", "application/json")
                .header("Origin", "https://uncensored.com")
                .header("Referer", "https://uncensored.com/"),
        )
        .await;
        if list.status == 0 {
            return Ok(unknown(network_error(&list)));
        }
        if list.status == 401 || list.status == 403 {
            return Ok(rejected("Clerk session is invalid or expired"));
        }
        if !list.ok {
            return Ok(unknown(format!("Clerk returned HTTP {}", list.status)));
        }
        let Ok(body) = serde_json::from_str::<Value>(&list.text) else {
            return Ok(unknown("Clerk returned invalid JSON"));
        };
        let payload = if body.get("response").is_some_and(|value| !value.is_null()) {
            &body["response"]
        } else if body.get("client").is_some_and(|value| !value.is_null()) {
            &body["client"]
        } else {
            &body
        };
        let sessions: Vec<&Value> = payload
            .get("sessions")
            .and_then(Value::as_array)
            .map(|sessions| sessions.iter().collect())
            .unwrap_or_default();
        let active = sessions
            .iter()
            .copied()
            .find(|session| session.get("status").and_then(Value::as_str) == Some("active"))
            .or_else(|| sessions.first().copied());
        let found = active
            .and_then(|session| session.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !found.is_empty() {
            sid = Some(found.to_owned());
        }
    }
    let Some(sid) = sid else {
        return Ok(rejected(
            "Not signed in to uncensored.com — use Login via Browser",
        ));
    };
    let url = format!(
        "https://clerk.uncensored.com/v1/client/sessions/{}/tokens?_clerk_js_version=5.127.1",
        js::encode_uri_component(&sid)
    );
    let response = execute(
        client
            .post(url)
            .header(reqwest::header::USER_AGENT, UA)
            .header("Cookie", format!("__client={client_token}"))
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Origin", "https://uncensored.com")
            .body(String::new()),
    )
    .await;
    if response.status == 0 {
        return Ok(unknown(network_error(&response)));
    }
    if response.status == 401 || response.status == 403 {
        return Ok(rejected("Clerk session is invalid or expired"));
    }
    if !response.ok {
        return Ok(unknown(format!("Clerk returned HTTP {}", response.status)));
    }
    let Ok(json) = serde_json::from_str::<Value>(&response.text) else {
        return Ok(unknown("Clerk returned invalid JSON"));
    };
    let Some(jwt) = json
        .get("jwt")
        .and_then(Value::as_str)
        .filter(|jwt| !jwt.is_empty())
    else {
        return Ok(rejected("Clerk did not mint a session token"));
    };
    let uid = decode_jwt_payload(jwt)
        .and_then(|payload| {
            payload
                .get("uid")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default();
    let email = if uid.contains('@') { uid.as_str() } else { "" };
    Ok(ok(email))
}

pub fn has_web_identity_probe(provider: &str) -> bool {
    matches!(
        provider,
        "grok-web" | "chatgpt-web" | "gemini-web" | "muse-web" | "deepseek-web" | "uc-web"
    )
}

pub async fn fetch_web_identity(provider: &str, credential: &str) -> Identity {
    let client = match http_client() {
        Ok(client) => client,
        Err(error) => return unknown(error),
    };
    let result = match provider {
        "deepseek-web" => probe_deepseek(&client, credential).await,
        "chatgpt-web" => probe_chatgpt(&client, credential).await,
        "grok-web" => probe_grok(&client, credential).await,
        "gemini-web" => probe_gemini(&client, credential).await,
        "muse-web" => probe_muse(&client, credential).await,
        "uc-web" => probe_uc(&client, credential).await,
        _ => return unknown("No identity probe for this provider"),
    };
    match result {
        Ok(identity) => identity,
        Err(error) => unknown(error),
    }
}
