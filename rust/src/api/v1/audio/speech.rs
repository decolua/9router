use super::{Failure, Result, auth, chat_core::Cooldown, combo, key_limit_response, model};
use axum::{
    Router,
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use model::Catalog;
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::HashSet;

#[path = "../../../../open-sse/handlers/audio/mod.rs"]
mod core;
#[path = "../../../../open-sse/handlers/audio/stt.rs"]
mod stt;
#[path = "transcriptions.rs"]
mod transcriptions;

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(options);
    let stt = axum::routing::post(transcriptions::post).options(options);
    Router::new()
        .route("/v1/audio/transcriptions", stt.clone())
        .route("/api/v1/audio/transcriptions", stt)
        .route("/v1/audio/speech", route.clone())
        .route("/api/v1/audio/speech", route)
}

fn audio_available(provider: &str, model: &str, row: &Value) -> bool {
    let now = chrono::Utc::now();
    let lock = format!("modelLock_{model}");
    auth::model_enabled(provider, model, row)
        && [&row[&lock], &row["modelLock___all"]]
            .into_iter()
            .filter_map(Value::as_str)
            .filter_map(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .all(|until| until.to_utc() <= now)
}

enum AudioRoute {
    Proxy(Option<String>),
    Relay(reqwest::Url),
}

impl AudioRoute {
    fn resolve(&self, target: &mut reqwest::Url, fixed: bool, required: &mut bool)
        -> Result<(Option<String>, reqwest::header::HeaderMap)>
    {
        use crate::open_sse::lib::{NetworkPolicy, proxy_for, relay_headers};
        let blocked = || Failure(503, "Audio proxy unavailable".into());
        let mut headers = reqwest::header::HeaderMap::new();
        match self {
            Self::Relay(url) => {
                if !fixed || target.scheme() != "https" || !target.username().is_empty()
                    || target.password().is_some() || target.fragment().is_some()
                    || !crate::open_sse::lib::public_proxy_host(target) || target.origin() == url.origin()
                { return Err(blocked()); }
                // Respect narrower destination grants when the shared relay policy is configured.
                if std::env::var_os("ROUTER9_RELAY_TARGETS").is_some() {
                    let allowed = crate::open_sse::lib::relay_permits(url.as_str()).map_err(|_| blocked())?;
                    if !allowed.contains(&target.origin().ascii_serialization()) { return Err(blocked()); }
                }
                for (key, value) in relay_headers(target) {
                    headers.insert(key, value.parse().map_err(|_| blocked())?);
                }
                if let Some(key) = crate::open_sse::lib::relay_auth(url.as_str()).map_err(|_| blocked())? {
                    headers.insert("x-9r-relay-key", key);
                }
                *target = url.clone();
                *required = true;
                Ok((None, headers))
            }
            Self::Proxy(proxy) => {
                let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
                let endpoint = proxy_for(target, &policy).map_err(|_| blocked())?;
                if *required && endpoint.is_none() { return Err(blocked()); }
                *required |= endpoint.is_some();
                Ok((proxy.clone(), headers))
            }
        }
    }
}

async fn audio_proxy(pool: &SqlitePool, provider: &str, row: &Value) -> Result<AudioRoute> {
    use crate::lib::oauth::RefreshError;
    let extra = &row["providerSpecificData"];
    let selected = |v: &Value| !v.is_null() && !matches!(v.as_str(), Some("" | "__none__"));
    let unavailable = || Failure(503, "Audio proxy unavailable".into());
    if selected(&extra["vercelRelayUrl"]) { return Err(unavailable()); }
    let anonymous = Value::Object(Default::default());
    let account = if row.is_null() { &anonymous } else { row };
    let ids = [&extra["proxyPoolId"], &extra["connectionProxyPoolId"]];
    if let Some(id) = ids.into_iter().find(|v| selected(v)) {
        let id = id.as_str().ok_or_else(unavailable)?;
        if ids.into_iter().any(|v| selected(v) && v.as_str() != Some(id)) { return Err(unavailable()); }
        let raw: String = sqlx::query_scalar("SELECT data FROM proxyPools WHERE id=? AND isActive=1")
            .bind(id).fetch_one(pool).await.map_err(|_| unavailable())?;
        let entry: Value = serde_json::from_str(&raw).map_err(|_| unavailable())?;
        let suffix = match entry["type"].as_str() {
            Some("vercel") => Some(".vercel.app"),
            Some("cloudflare") => Some(".workers.dev"),
            Some("deno") => Some(".deno.net"),
            Some("netlify") => Some(".netlify.app"),
            _ => None,
        };
        if let Some(suffix) = suffix {
            // Probe approval does not authorize forwarding credentials or audio.
            let raw = entry["proxyUrl"].as_str().ok_or_else(unavailable)?;
            let url = reqwest::Url::parse(raw).map_err(|_| unavailable())?;
            let host = url.domain().filter(|h| h.ends_with(suffix)).ok_or_else(unavailable)?;
            let path = if suffix == ".netlify.app" { "/.netlify/functions/relay" } else { "/" };
            let canonical = format!("https://{host}{path}");
            if !matches!(row["authType"].as_str(), Some("apikey" | "api_key"))
                || row["apiKey"].as_str().is_none_or(|key| key.trim().is_empty())
                || row["provider"] != provider || row["isActive"] != true
                || !crate::open_sse::lib::public_proxy_host(&url)
                || [&entry["strictProxy"], &extra["strictProxy"]].into_iter().any(|v| !v.is_null() && !v.is_boolean())
                || !(raw == canonical || path == "/" && canonical.strip_suffix('/') == Some(raw))
            { return Err(unavailable()); }
            let mut snapshot = row.clone();
            for key in ["proxyPoolId", "connectionProxyPoolId", "strictProxy"] {
                snapshot["providerSpecificData"].as_object_mut().ok_or_else(unavailable)?.remove(key);
            }
            let settings = auth::settings(pool).await?;
            if !RefreshError::direct_probe(&settings, provider, &snapshot) { return Err(unavailable()); }
            return Ok(AudioRoute::Relay(url));
        }
    }
    let route = RefreshError::saved_proxy(pool, account, provider).await.map_err(|_| unavailable())?;
    if route.is_none() && (ids.into_iter().any(selected) || extra["strictProxy"] == true
        || extra["connectionProxyEnabled"] == true) { return Err(unavailable()); }
    Ok(AudioRoute::Proxy(route))
}

async fn post(
    State(pool): State<SqlitePool>,
    uri: Uri,
    headers: HeaderMap,
    raw: std::result::Result<Bytes, BytesRejection>,
) -> Result<Response> {
    let bytes = match raw {
        Ok(v) => v,
        Err(e) => return Ok(e.into_response()),
    };
    let body: Value =
        serde_json::from_slice(&bytes).map_err(|_| Failure(400, "Invalid JSON body".into()))?;
    drop(bytes);
    let cfg = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &cfg).await?;
    let name = body["model"].as_str().unwrap_or_default();
    if name.trim().is_empty() {
        return Err(Failure(400, "Missing model".into()));
    }
    if body["input"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Err(Failure(400, "Missing required field: input".into()));
    }
    let allow = match auth::key_access(&pool, key.as_deref()).await? {
        auth::KeyAccess::Allowed(list) => list,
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
    };
    let catalog = Catalog::load(&pool).await?;
    if let Some(list) = &allow {
        if !catalog.allowed(name, list)? {
            return Err(Failure(
                403,
                format!(r#"This API key is not allowed to use model "{name}""#),
            ));
        }
    }
    let query = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "response_format");
    let format = query
        .as_ref()
        .map(|(_, v)| v.as_ref())
        .filter(|s| !s.is_empty())
        .or_else(|| body["response_format"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("mp3");
    let wav_mime = format == "audio/wav";
    let format = if wav_mime { "wav" } else { format };
    if format.len() > 32
        || !format
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_+".contains(&c))
    {
        return Err(Failure(400, "Invalid response_format".into()));
    }
    let routes = combo::Routes::new(name, &catalog, &cfg, &body, allow.as_deref());
    let is_combo = routes.is_combo();
    let mut first_request_error = None;
    let mut first_status = None;
    let mut last = None;
    let mut retry = None;
    let mut incompatible_wav = false;
    let mut require_proxy = false;
    for route in routes {
        let (provider, model) = match route.and_then(|seat| catalog.resolve(seat.name)) {
            Ok(v) => v,
            Err(e) if e.0 == 400 => {
                first_request_error.get_or_insert(e);
                continue;
            }
            Err(e) => return Err(e),
        };
        if wav_mime && provider != "nvidia" {
            incompatible_wav = true;
            continue;
        }
        let Some(adapter) = core::Adapter::new(&provider) else {
            first_request_error.get_or_insert(Failure(
                400,
                format!("Provider '{provider}' does not support TTS via this route."),
            ));
            continue;
        };
        let mut skip = HashSet::new();
        let mut rejected = None;
        let mut stop = false;
        let mut quota = false;
        let failure = loop {
            let mut lock = None;
            let mut account = if adapter.no_auth() {
                None
            } else {
                match auth::select_audio(
                    &pool,
                    &provider,
                    &model,
                    &skip,
                    &cfg,
                    &mut lock,
                )
                .await
                {
                    Ok(a) => Some(a),
                    Err(e) if e.0 == 404 && provider == "ollama-local" && skip.is_empty() => None,
                    Err(e) if matches!(e.0, 404 | 429 | 503) => {
                        // TTS supplies a header, not the JSON retryAfter consumed by combos.
                        if let Some(lock) = lock {
                            let failure = rejected.unwrap_or(Failure(lock.status, e.1));
                            let (failure, seconds) = locked_failure(failure, lock.until);
                            if !is_combo {
                                retry = Some(seconds);
                            }
                            break failure;
                        }
                        break rejected.unwrap_or_else(|| {
                            if e.0 == 404 {
                                Failure(400, format!("No credentials for provider: {provider}"))
                            } else {
                                e
                            }
                        });
                    }
                    Err(e) => return Err(e),
                }
            };
            let data = if let Some(a) = &mut account {
                let Some(row) = crate::db::get_provider_connection_by_id(&pool, &a.id)
                    .await?
                    .filter(|row| {
                        row["provider"] == provider
                            && row["isActive"] == true
                            && auth::same_account(&a.data, row)
                            && audio_available(&provider, &model, row)
                    })
                else {
                    skip.insert(a.id.clone());
                    continue;
                };
                if provider == "xai"
                        && (row["authType"] != "apikey" || !auth::has_xai_audio_key(&row))
                    || !adapter.optional_key() && row["apiKey"].as_str().is_none_or(str::is_empty)
                {
                    skip.insert(a.id.clone());
                    rejected.get_or_insert_with(|| Failure(
                        400,
                        format!("No credentials for provider: {provider}"),
                    ));
                    continue;
                }
                a.data = row;
                &a.data
            } else {
                &Value::Null
            };
            let proxy = audio_proxy(&pool, &provider, data).await?;
            match adapter.run(&model, &body, format, data, &proxy, &mut require_proxy).await {
                Ok((response, _)) => {
                    // Speech checks quota but does not add usage history.
                    return Ok(response.finish(clear_audio_state(pool, account, model)));
                }
                // No upstream request was sent by the local speech adapter.
                Err(core::SpeechError::DeviceUnavailable(e)) => break e,
                Err(core::SpeechError::Local(e)) => {
                    // A read failure or deadline may follow acceptance; stop combo retries too.
                    stop = matches!(e.0, 502..=504);
                    break e;
                }
                Err(core::SpeechError::ElevenBadRequest(e, response, deadline)) => {
                    // Only combo error priority depends on the diagnostic, never account rotation.
                    quota = is_combo && core::eleven_quota(response, deadline).await;
                    break e;
                }
                Err(core::SpeechError::Http(e)) => {
                    let policy = match e.0 {
                        429 => Cooldown::Backoff,
                        401..=404 => Cooldown::Fixed(120),
                        500..=599 => Cooldown::Fixed(30),
                        _ => break e,
                    };
                    let Some(a) = account else {
                        break e;
                    };
                    auth::update_state(&pool, &a, &model, Some((policy, Some(e.0)))).await?;
                    skip.insert(a.id);
                    rejected = Some(e);
                }
            }
        };
        if is_combo && !quota && matches!(failure.0, 400 | 405..=428 | 430..=499)
            && !failure.1.starts_with("No credentials for provider:")
        {
            first_request_error.get_or_insert(failure);
        } else {
            first_status.get_or_insert(failure.0);
            last = Some(failure);
            if stop {
                break;
            }
        }
    }
    if let Some(error) = first_request_error {
        return Err(error);
    }
    if incompatible_wav && last.is_none() {
        return Err(Failure(400, "Invalid response_format".into()));
    }
    if is_combo {
        let message = last.map_or_else(|| "All combo models unavailable".into(), |e| e.1);
        let status = if message.starts_with("No credentials for provider:") {
            503
        } else {
            first_status.unwrap_or(503)
        };
        return Ok((
            StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
            axum::Json(serde_json::json!({"error": {"message": message}})),
        )
            .into_response());
    }
    let failure = last.unwrap_or_else(|| Failure(503, "All accounts unavailable".into()));
    if let Some(seconds) = retry {
        return Ok(locked_response(failure, seconds));
    }
    Err(failure)
}

fn locked_failure(mut failure: Failure, until: chrono::DateTime<chrono::Utc>) -> (Failure, u64) {
    let millis = (until.timestamp_millis() - chrono::Utc::now().timestamp_millis()).max(0) as u64;
    let seconds = millis.div_ceil(1000);
    let mut parts = Vec::new();
    for (n, unit) in [
        (seconds / 3600, "h"),
        (seconds / 60 % 60, "m"),
        (seconds % 60, "s"),
    ] {
        if n > 0 || seconds == 0 && unit == "s" {
            parts.push(format!("{n}{unit}"));
        }
    }
    failure.1.push_str(&format!(" (reset after {})", parts.join(" ")));
    (failure, seconds.max(1))
}

fn locked_response(failure: Failure, seconds: u64) -> Response {
    let mut response = failure.into_response();
    response.headers_mut().insert(axum::http::header::RETRY_AFTER, seconds.into());
    response
}

async fn clear_audio_state(pool: SqlitePool, account: Option<auth::Account>, model: String) {
    if let Some(account) = account
        && auth::update_state(&pool, &account, &model, None)
            .await
            .is_err()
    {
        tracing::warn!("Audio account cleanup failed");
    }
}

#[cfg(test)]
mod tests {
    use super::{Bytes, Response, core::Output};
    use axum::body::Body;
    use futures_util::StreamExt;
    use tokio::sync::oneshot::{self, error::TryRecvError};

    #[tokio::test]
    async fn full_audio_commits_on_delivery_without_an_eof_poll() {
        let (tx, mut signal) = oneshot::channel();
        let response = Response::builder()
            .header("content-length", "1")
            .body(Body::from("a"))
            .unwrap();
        let response = Output::Ready(response).finish(async move { tx.send(()).unwrap() });
        assert_eq!(response.headers()["content-length"], "1");
        let mut body = response.into_body().into_data_stream();
        assert_eq!(signal.try_recv(), Err(TryRecvError::Empty));
        assert_eq!(body.next().await.unwrap().unwrap(), Bytes::from_static(b"a"));
        drop(body);
        signal.await.unwrap();
    }

    #[tokio::test]
    async fn dropping_unread_audio_does_not_commit() {
        let (tx, mut signal) = oneshot::channel();
        let output = Output::Ready(Response::new(Body::from("a")));
        drop(output.finish(async move { tx.send(()).unwrap() }));
        assert_eq!(signal.try_recv(), Err(TryRecvError::Closed));
    }
}

async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}
