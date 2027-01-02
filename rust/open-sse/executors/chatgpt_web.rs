// ChatGPT Web executor (port of chatgpt-web.js and chatgpt-web/*).
// Plain-HTTP chat and deterministic adapters are ported; Playwright browser fallback is blocked.
mod attachments;
pub(crate) mod browser;
mod browser_session;
mod chat_http;
mod clean_room;
mod delta_v1;
mod first_party;
pub(crate) mod image_fallback;
mod request;
mod sentinel;
mod status;
pub(super) mod storage;
pub(crate) mod tools;

use super::{NetworkPolicy, TransportError, lookup};
use crate::open_sse::lib::client;
use reqwest::Response;
use reqwest::header::{ACCEPT, CONTENT_TYPE, COOKIE, HeaderValue, HeaderMap, USER_AGENT};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

pub(super) const ID: &str = "chatgpt-web";
pub(super) const CHATGPT_WEB_URL: &str = "https://chatgpt.com";
const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const TOKEN_TIMEOUT: Duration = Duration::from_secs(60);

pub(super) fn is_missing_browser_executable(message: &str) -> bool {
    browser::is_missing_browser_executable(message)
}

pub(super) enum Error {
    Transport(TransportError),
    Message(String),
    Turnstile(String),
}

fn classify_turnstile(error: Error) -> Error {
    match error {
        Error::Message(message) if message.to_lowercase().contains("turnstile") => {
            Error::Turnstile(message)
        }
        other => other,
    }
}

fn validate_clean_room_preflight(model: &str, body: &Value) -> Result<(), Error> {
    let prepared = request::prepare_browser_request(model, body).map_err(Error::Message)?;
    attachments::resolve_attachments(&prepared.attachments).map_err(Error::Message)?;
    Ok(())
}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self::Message(message.to_string())
    }
}

pub(super) fn secret_header(value: &str) -> Result<HeaderValue, Error> {
    let mut header = HeaderValue::from_str(value)
        .map_err(|_| Error::Message("Invalid ChatGPT header value".into()))?;
    header.set_sensitive(true);
    Ok(header)
}

pub(super) fn bearer_header(token: &str) -> Result<HeaderValue, Error> {
    let mut header = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| Error::Message("Invalid ChatGPT authorization".into()))?;
    header.set_sensitive(true);
    Ok(header)
}

pub(super) async fn send_with_cancel<F>(
    future: F,
    cancel: Option<&CancellationToken>,
) -> Result<Response, Error>
where
    F: std::future::Future<Output = Result<Response, reqwest::Error>>,
{
    let result = match cancel {
        Some(cancel) => tokio::select! {
            _ = cancel.cancelled() => return Err(Error::Message("The operation was aborted".into())),
            result = future => result,
        },
        None => future.await,
    };
    result.map_err(|error| {
        if error.is_timeout() {
            Error::Message("ChatGPT upstream timed out".into())
        } else if error.is_connect() {
            Error::Message("ChatGPT upstream connection failed".into())
        } else {
            Error::Message("ChatGPT upstream exchange failed".into())
        }
    })
}

pub(super) async fn http_client(
    url: &Url,
    policy: &NetworkPolicy<'_>,
) -> Result<reqwest::Client, Error> {
    match client(url, policy, true).await {
        Ok(http) => Ok(http),
        Err(error @ (TransportError::InvalidDestination | TransportError::ProxyUnavailable)) => {
            Err(Error::Transport(error))
        }
        Err(_) => Err(Error::Message("ChatGPT upstream connection failed".into())),
    }
}

pub(super) fn json_response(status: u16, body: Value) -> Response {
    let mut response = http::Response::new(reqwest::Body::from(body.to_string()));
    *response.status_mut() =
        http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    Response::from(response)
}

pub(super) fn error_response(status: u16, message: &str) -> Response {
    json_response(status, json!({"error": {"message": message}}))
}

fn completion_value(model: &str, text: &str) -> Value {
    json!({
        "id": format!("chatcmpl-{}", Uuid::new_v4()),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": text},
            "finish_reason": "stop",
        }],
    })
}

fn build_openai_response(model: &str, text: &str, stream: bool) -> Response {
    if !stream {
        return json_response(200, completion_value(model, text));
    }
    let id = format!("chatcmpl-{}", Uuid::new_v4());
    let created = chrono::Utc::now().timestamp();
    let chunks = [
        json!({
            "id": &id, "object": "chat.completion.chunk", "created": created, "model": model,
            "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": Value::Null}],
        }),
        json!({
            "id": &id, "object": "chat.completion.chunk", "created": created, "model": model,
            "choices": [{"index": 0, "delta": {"content": text}, "finish_reason": Value::Null}],
        }),
        json!({
            "id": &id, "object": "chat.completion.chunk", "created": created, "model": model,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }),
    ];
    let mut body = String::new();
    for chunk in chunks {
        body.push_str(&format!("data: {chunk}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    let mut response = http::Response::new(reqwest::Body::from(body));
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    Response::from(response)
}

async fn fetch_access_token(
    http: &reqwest::Client,
    cookie: &str,
    user_agent: &str,
    cancel: Option<&CancellationToken>,
) -> Result<String, Error> {
    let url = Url::parse(&format!("{CHATGPT_WEB_URL}/api/auth/session"))
        .map_err(|_| Error::Message("Invalid ChatGPT URL".into()))?;
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, secret_header(user_agent)?);
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    if !cookie.is_empty() {
        headers.insert(COOKIE, secret_header(cookie)?);
    }
    let request = http.get(url).headers(headers).timeout(TOKEN_TIMEOUT);
    let response = send_with_cancel(request.send(), cancel).await?;
    if !response.status().is_success() {
        return Err(Error::Message(format!(
            "ChatGPT session unavailable (HTTP {})",
            response.status().as_u16()
        )));
    }
    let body: Value = response.json().await.unwrap_or(Value::Null);
    body["accessToken"]
        .as_str()
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .ok_or_else(|| Error::Message("ChatGPT session is not signed in".into()))
}

pub(super) fn test_connection(credentials: &Value) -> bool {
    storage::test_connection(credentials)
}

async fn execute_inner(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    cancel: Option<&CancellationToken>,
) -> Result<Response, Error> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(Error::Message("Request aborted".into()));
    }
    // Node falls back to the clean-room adapter (which validates the request first) when storage
    // state is unreadable; keep that error precedence even though the browser path is absent.
    let storage = match storage::read_storage_state(credentials) {
        Ok(storage) => storage,
        Err(message) => {
            validate_clean_room_preflight(model, &body)?;
            return Err(Error::Message(message));
        }
    };
    let provider_data = &credentials["providerSpecificData"];
    let user_agent = provider_data["customUserAgent"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_USER_AGENT)
        .to_string();
    let cookie = storage::cookie_header(&storage);
    let base = Url::parse(CHATGPT_WEB_URL)
        .map_err(|_| Error::Transport(TransportError::InvalidDestination))?;
    let http = http_client(&base, policy).await?;
    let access_token = fetch_access_token(&http, &cookie, &user_agent, cancel)
        .await
        .map_err(classify_turnstile)?;
    let turn = match chat_http::run_turn(
        &http,
        &access_token,
        &cookie,
        &user_agent,
        &body,
        cancel,
    )
    .await
    {
        Ok(turn) => turn,
        Err(error) => {
            let error = classify_turnstile(error);
            if let Error::Turnstile(_) = &error {
                validate_clean_room_preflight(model, &body)?;
            }
            return Err(error);
        }
    };

    if !turn.has_tools {
        return Ok(build_openai_response(model, &turn.text, stream));
    }
    let buffered = completion_value(model, &turn.text);
    let meta = tools::ToolModeMeta {
        id_seed: "call",
        cid: format!("chatcmpl-{}", Uuid::new_v4()),
        created: chrono::Utc::now().timestamp(),
        model,
    };
    Ok(tools::build_tool_mode_response(
        buffered,
        &turn.requested_tools,
        turn.nonce.as_deref(),
        stream,
        &meta,
    ))
}

pub(super) async fn execute(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    execute_cancellable(model, body, stream, credentials, policy, None).await
}

pub(super) async fn execute_cancellable(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    cancel: Option<&CancellationToken>,
) -> Result<Response, TransportError> {
    let entry = lookup(ID).ok_or(TransportError::UnsupportedProvider)?;
    if entry.endpoint != CHATGPT_WEB_URL
        || entry.category != "webCookie"
        || entry.format != "openai"
        || credentials["provider"] != ID
        || credentials["authType"] != "cookie"
        || credentials["isActive"] == false
    {
        return Err(TransportError::InvalidDestination);
    }
    match execute_inner(model, body.clone(), stream, credentials, policy, cancel).await {
        Ok(response) => Ok(response),
        Err(Error::Transport(error)) => Err(error),
        Err(Error::Turnstile(_)) => {
            // The page's own module solves Sentinel/Turnstile, so fall back to the browser turn.
            match clean_room::run(model, &body, stream, credentials, policy, cancel).await {
                Ok(response) => Ok(response),
                Err(Error::Transport(error)) => Err(error),
                Err(Error::Message(message)) => Ok(error_response(
                    fallback_status(&message),
                    &fallback_message(&message),
                )),
                Err(Error::Turnstile(message)) => Ok(error_response(502, &message)),
            }
        }
        Err(Error::Message(message)) => {
            if is_missing_browser_executable(&message) {
                return Ok(error_response(503, browser::MISSING_BROWSER_MESSAGE));
            }
            let status = status::status_for_adapter_error(&message);
            Ok(error_response(status, &message))
        }
    }
}

fn fallback_message(message: &str) -> String {
    if is_missing_browser_executable(message) {
        browser::MISSING_BROWSER_MESSAGE.to_string()
    } else {
        message.to_string()
    }
}

fn fallback_status(message: &str) -> u16 {
    if is_missing_browser_executable(message) {
        503
    } else {
        status::status_for_adapter_error(message)
    }
}
