use super::super::{
    Failure, Result, auth, chat_core::Cooldown, key_limit_response, model::Catalog,
};
use super::{GEMINI, error};
use crate::{open_sse::providers, proxy};
use axum::{
    body::Body,
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sqlx::SqlitePool;
use std::{collections::HashSet, time::Duration};

const DEFAULT_TIMEOUT_MS: u64 = 45_000;
const ERROR_LIMIT: usize = 1024 * 1024;

pub(super) fn target<'a>(model: &'a str, body: &Value) -> Option<&'a str> {
    if model.contains('/') && !model.starts_with("gemini/") && !model.starts_with("models/") {
        return None;
    }
    let id = model.strip_prefix("models/").unwrap_or(model);
    let id = id.strip_prefix("gemini/").unwrap_or(id);
    let audio = body["generationConfig"]["responseModalities"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|v| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("AUDIO")));
    let tts = [GEMINI, "gemini-tts-models"].iter().any(|&key| {
        providers::models(key).is_some_and(|models| {
            models
                .iter()
                .any(|m| m.id == id && (key != GEMINI || m.kind == "tts"))
        })
    });
    (audio || tts).then_some(id)
}

fn policy(status: u16, text: &str) -> Option<Cooldown> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("no credentials") || lower.contains("improperly formed request") {
        return Some(Cooldown::Fixed(120));
    }
    if lower.contains("request not allowed") {
        return Some(Cooldown::Fixed(5));
    }
    if [
        "rate limit",
        "too many requests",
        "rate_limit_exceeded",
        "tokens per minute",
        "requests per minute",
        "exceeded your current quota",
        "quota exceeded",
        "insufficient credit",
        "credit balance is too low",
        "capacity",
        "overloaded",
    ]
    .iter()
    .any(|s| lower.contains(*s))
    {
        return Some(Cooldown::Backoff);
    }
    match status {
        401..=404 => Some(Cooldown::Fixed(120)),
        429 => Some(Cooldown::Backoff),
        400..=499 => None,
        _ => Some(Cooldown::Fixed(30)),
    }
}

fn passthrough(status: StatusCode, headers: &HeaderMap, body: Body) -> Response {
    let mut response = (status, body).into_response();
    for (name, value) in headers {
        if !matches!(
            name.as_str(),
            "content-length"
                | "content-encoding"
                | "transfer-encoding"
                | "connection"
                | "set-cookie"
                | "location"
                | "x-goog-api-key"
                | "authorization"
        ) {
            response.headers_mut().append(name, value.clone());
        }
    }
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        axum::http::HeaderValue::from_static("*"),
    );
    response
}

pub(super) async fn forward(
    pool: &SqlitePool,
    headers: &HeaderMap,
    uri: &Uri,
    model: &str,
    id: &str,
    action: &str,
    body: &Value,
) -> Result<Response> {
    let cfg = auth::settings(pool).await?;
    let key = proxy::extract_api_key(headers, uri);
    if cfg["requireApiKey"] != false {
        let mut native_headers = headers.clone();
        native_headers.remove("x-api-key");
        let Some(native_key) = proxy::extract_api_key(&native_headers, uri) else {
            return Ok(error(401, "Missing API key"));
        };
        if key.as_ref() != Some(&native_key) || !proxy::validate_api_key(pool, &native_key).await {
            return Ok(error(401, "Invalid API key"));
        }
    }
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
    {
        return Ok(error(400, "Invalid model"));
    }
    match auth::key_access(pool, key.as_deref()).await? {
        auth::KeyAccess::Expired(message) => {
            return Ok(key_limit_response(
                StatusCode::UNAUTHORIZED,
                "authentication_error",
                "key_expired",
                message,
                None,
            ));
        }
        auth::KeyAccess::Quota {
            message,
            retry_after,
        } => {
            return Ok(key_limit_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "quota_exceeded",
                message,
                retry_after,
            ));
        }
        auth::KeyAccess::Allowed(Some(list)) => {
            let catalog = Catalog::load(pool).await?;
            let target = format!("{GEMINI}/{id}");
            if catalog.combos.contains_key(&target) || !catalog.allowed(&target, &list)? {
                return Err(Failure(
                    403,
                    format!(r#"This API key is not allowed to use model "{model}""#),
                ));
            }
        }
        auth::KeyAccess::Allowed(None) => {}
    }
    let provider =
        providers::lookup(GEMINI).ok_or_else(|| Failure(503, "Gemini unavailable".into()))?;
    let mut url = url::Url::parse(&format!("{}/{id}{action}", provider.endpoint))
        .map_err(|_| Failure(503, "Invalid Gemini endpoint".into()))?;
    for (name, value) in url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()) {
        if name != "key" {
            url.query_pairs_mut().append_pair(&name, &value);
        }
    }
    let timeout = std::env::var("GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_TIMEOUT_MS);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Failure(502, "Gemini client unavailable".into()))?;
    let mut skip = HashSet::new();
    let mut last = None;
    loop {
        let account = match auth::select(pool, GEMINI, id, &skip, &cfg).await {
            Ok(account) => account,
            Err(Failure(404 | 503, message)) => {
                return Ok(last.unwrap_or_else(|| error(503, &message)));
            }
            Err(e) => return Err(e),
        };
        let mut request = client.post(url.clone());
        if let Some(content_type) = headers.get(header::CONTENT_TYPE) {
            request = request.header(header::CONTENT_TYPE, content_type);
        }
        request = request.json(body);
        if let Some(key) = account.data["apiKey"].as_str().filter(|s| !s.is_empty()) {
            request = request.header("x-goog-api-key", key);
        } else if let Some(token) = account.data["accessToken"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            request = request.bearer_auth(token);
        } else {
            return Ok(error(404, "No Gemini API key configured"));
        }
        let sent = tokio::time::timeout(Duration::from_millis(timeout), request.send()).await;
        let (status, message) = match sent {
            Ok(Ok(response)) => {
                let status = response.status();
                let headers = response.headers().clone();
                if status.is_success() {
                    auth::update_state(pool, &account, id, None).await?;
                    return Ok(passthrough(
                        status,
                        &headers,
                        Body::from_stream(response.bytes_stream()),
                    ));
                }
                let data =
                    axum::body::to_bytes(Body::from_stream(response.bytes_stream()), ERROR_LIMIT)
                        .await
                        .map_err(|_| Failure(502, "Cannot read Gemini error".into()))?;
                let message = String::from_utf8_lossy(&data).into_owned();
                if policy(status.as_u16(), &message).is_none() {
                    return Ok(passthrough(status, &headers, Body::from(data)));
                }
                (status.as_u16(), message)
            }
            Err(_) => (504, "Gemini request timed out".to_owned()),
            Ok(Err(e)) if e.is_timeout() => (504, "Gemini request timed out".to_owned()),
            Ok(Err(_)) => (502, "Gemini request failed".to_owned()),
        };
        let Some(cooldown) = policy(status, &message) else {
            return Ok(error(status, &message));
        };
        auth::update_state(pool, &account, id, Some((cooldown, Some(status)))).await?;
        skip.insert(account.id);
        last = Some(error(status, &message));
    }
}
