use super::super::{Failure, Result, auth, chat_core::Cooldown, combo, key_limit_response, model};
use axum::{
    Router,
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use model::Catalog;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

const TRANSIENT_COOLDOWN: i64 = 30;

#[path = "../../../../open-sse/handlers/images/mod.rs"]
mod core;
#[path = "../../../../open-sse/handlers/mod.rs"]
mod counts;
use counts::safe_count;

fn mark_image_result(response: &mut Response, has_image: bool) {
    response.extensions_mut().insert(("images.has_image", has_image));
}

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(super::options);
    Router::new()
        .route("/v1/images/generations", route.clone())
        .route("/api/v1/images/generations", route)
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
    let name = model::strip_marker(body["model"].as_str().unwrap_or_default().trim());
    if name.is_empty() {
        return Err(Failure(400, "Missing model".into()));
    }
    if body["prompt"].as_str().is_none_or(str::is_empty) {
        return Err(Failure(400, "Missing required field: prompt".into()));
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
    let mut hints = headers.get_all("x-connection-id").iter();
    let preferred = hints
        .next()
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|id| !id.is_empty() && !id.contains(',') && hints.next().is_none());
    let stream = headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"));
    let binary = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "response_format")
        .is_some_and(|(_, v)| v == "binary");
    let routes = combo::Routes::new(name, &catalog, &cfg, &body, allow.as_deref());
    let is_combo = routes.is_combo();
    let mut first_request_error = None;
    let mut last = None;
    let mut first_account_status = None;
    let mut record_failure = |mut error: Failure, missing_credentials: bool| {
        if is_combo {
            let first = *first_account_status.get_or_insert(error.0);
            error.0 = if missing_credentials { 503 } else { first };
        }
        last = Some(error);
    };
    for route in routes {
        let (seat, provider, model) = match route.and_then(|seat| {
            let (provider, model) = catalog.resolve(seat.name)?;
            Ok((seat, provider, model))
        }) {
            Ok(target) => target,
            Err(e) if e.0 == 400 => {
                first_request_error.get_or_insert(e);
                continue;
            }
            Err(e) => return Err(e),
        };
        let request = seat.request(&body);
        let adapter = match core::Adapter::new(&provider) {
            Ok(adapter) => adapter,
            Err(e) => {
                first_request_error.get_or_insert(e);
                continue;
            }
        };
        let mut skip = HashSet::new();
        let mut attempt = None;
        loop {
            let account = if adapter.local() {
                None
            } else {
                let mut retry = None;
                let selected = auth::select_account(
                    &pool,
                    &provider,
                    &model,
                    &skip,
                    &cfg,
                    &mut retry,
                    auth::Selection::Image { preferred },
                )
                .await;
                match (selected, retry) {
                    (Err(Failure(503, _)), Some(until)) => {
                        let (error, seconds) =
                            locked_error(&pool, &provider, &model, attempt, until).await?;
                        if is_combo {
                            record_failure(error, false);
                            break;
                        }
                        let status = StatusCode::from_u16(error.0)
                            .unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
                        let mut response =
                            (status, axum::Json(json!({"error":{"message":error.1}})))
                                .into_response();
                        response
                            .headers_mut()
                            .insert(axum::http::header::RETRY_AFTER, seconds.max(1).into());
                        return Ok(response);
                    }
                    (Ok(a), _) => Some(a),
                    (Err(Failure(404 | 503, _)), _) => {
                        let missing_credentials = skip.is_empty();
                        let error = if missing_credentials {
                            Failure(400, format!("No credentials for provider: {provider}"))
                        } else {
                            attempt
                                .unwrap_or_else(|| Failure(503, "All accounts unavailable".into()))
                        };
                        record_failure(error, missing_credentials);
                        break;
                    }
                    (Err(e), _) => return Err(e),
                }
            };
            let mut data = json!({});
            let mut rejected = None;
            let Some((result, mut completion)) = (loop {
                let mut oauth = false;
                if let Some(a) = &account {
                    let eligible = |row: &Value| {
                        row["provider"] == provider && row["isActive"] == true
                            && auth::same_account(&a.data, row)
                            && auth::image_model_enabled(&provider, &model, row)
                    };
                    let Some(row) = crate::db::get_provider_connection_by_id(&pool, &a.id)
                        .await?
                        .filter(eligible)
                    else {
                        break None;
                    };
                    data = row;
                    oauth = data["authType"] == "oauth";
                    if oauth {
                        let refreshed = super::super::chat::refresh_account(
                            &pool, &data, rejected.is_some(),
                        ).await;
                        // Refresh can race with an administrator disabling or deleting the account.
                        let Some(current) = crate::db::get_provider_connection_by_id(&pool, &a.id)
                            .await?
                            .filter(eligible)
                        else {
                            break None;
                        };
                        if refreshed?.is_none() && let Some(error) = rejected.take() {
                            break Some((Err(core::Error::Rejected(error)), None));
                        }
                        data = current;
                    }
                }
                if !adapter.entitled(&data) {
                    break Some((Err(core::Error::NotEntitled), None));
                }
                let proxy = crate::lib::oauth::RefreshError::saved_proxy(&pool, &data, &provider)
                    .await
                    .map_err(|_| Failure(503, "Image proxy unavailable".into()))?;
                let policy = crate::open_sse::lib::NetworkPolicy {
                    proxy: proxy.as_deref(),
                    ..Default::default()
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let result = adapter
                    .run(&model, &request, &data, &policy, binary, stream.then_some(tx))
                    .await;
                if oauth && rejected.is_none()
                    && let Err(core::Error::Rejected(error @ Failure(401 | 403, _))) = result
                {
                    rejected = Some(error);
                    continue;
                }
                break Some((result, Some(rx)));
            }) else {
                if let Some(a) = account {
                    skip.insert(a.id);
                }
                if rejected.is_some() {
                    attempt = rejected;
                }
                continue;
            };
            let mut account = account.map(|a| auth::Account { data, ..a });
            match result {
                Ok((mut response, tokens)) => {
                    if let Some(rotated) = response
                        .extensions_mut()
                        .remove::<core::web::RotatedApiKey>()
                        .map(|value| value.0)
                        && let Some(a) = account.as_mut()
                        && a.data["apiKey"].as_str() != Some(rotated.as_str())
                    {
                        let patch = json!({"apiKey": rotated});
                        if crate::db::update_provider_connection(&pool, &a.id, &patch).await.is_ok() {
                            a.data["apiKey"] = json!(rotated);
                        } else {
                            tracing::warn!("Image account key rotation persistence failed");
                        }
                    }
                    let mut entry = json!({"provider":provider,"model":model,"apiKey":key,"endpoint":uri.path(),"connectionId":account.as_ref().map(|a| &a.id),"status":"success"});
                    // Native SSE has already signalled; a live stream must stay lazy.
                    let completed = tokens.map(|v| (v, None)).or_else(|| {
                        completion.as_mut()?.try_recv().ok().map(|(v, ack)| (v, Some(ack)))
                    });
                    let ready = completed.is_some();
                    let write = crate::db::spawn_usage_write(async move {
                        let (tokens, ack) = match (completed, completion) {
                            (Some(result), _) => result,
                            (None, Some(rx)) => match rx.await {
                                Ok((v, ack)) => (v, Some(ack)),
                                Err(_) => return true,
                            },
                            _ => return true,
                        };
                        entry["tokens"] = tokens;
                        let saved = crate::db::save_request_usage(&pool, &entry).await.is_ok();
                        if let Some(a) = account
                            && auth::update_state(&pool, &a, &model, None).await.is_err()
                        {
                            tracing::warn!("Image account state cleanup failed");
                        }
                        if let Some(ack) = ack {
                            let _ = ack.send(());
                        }
                        saved
                    });
                    if ready && let Some(write) = write && write.await.is_err() {
                        tracing::error!("Image usage task failed");
                    }
                    return Ok(response);
                }
                Err(core::Error::NotEntitled) => {
                    if attempt.is_none() {
                        attempt=Some(Failure(403,"No account entitled to image generation (ChatGPT Free plans are not supported)".into()));
                    }
                    if let Some(a) = account {
                        skip.insert(a.id);
                    } else {
                        break;
                    }
                }
                Err(core::Error::Rejected(e)) => {
                    let Some(account) = account else {
                        return Err(e);
                    };
                    let policy = match e.0 {
                        429 => Cooldown::Backoff,
                        _ => Cooldown::Fixed(120),
                    };
                    auth::update_state(&pool, &account, &model, Some((policy, Some(e.0)))).await?;
                    skip.insert(account.id);
                    attempt = Some(e);
                }
                Err(core::Error::Stop(e)) if is_combo && matches!(e.0, 400 | 413 | 422) => {
                    // A request rejection advances the combo without rotating or cooling accounts.
                    first_request_error.get_or_insert(e);
                    break;
                }
                // A 5xx may have generated (and billed) the image: cool the account for later
                // requests, but never replay the POST on another account.
                Err(core::Error::Stop(e)) if (500..=599).contains(&e.0) => {
                    if let Some(account) = account {
                        auth::update_state(
                            &pool,
                            &account,
                            &model,
                            Some((Cooldown::Fixed(TRANSIENT_COOLDOWN), Some(e.0))),
                        )
                        .await?;
                    }
                    return Err(e);
                }
                Err(core::Error::Stop(e)) => return Err(e),
            }
        }
    }
    Err(first_request_error
        .or(last)
        .unwrap_or_else(|| Failure(503, "All accounts unavailable".into())))
}

async fn locked_error(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    attempt: Option<Failure>,
    fallback: chrono::DateTime<chrono::Utc>,
) -> Result<(Failure, i64)> {
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT data FROM providerConnections WHERE provider=? AND isActive=1 ORDER BY COALESCE(NULLIF(priority,0),999),rowid",
    )
    .bind(provider)
    .fetch_all(pool)
    .await?;
    let now = chrono::Utc::now();
    let lock = format!("modelLock_{model}");
    let mut first_status = None;
    let mut until = fallback;
    let expiry = |v: &Value| {
        chrono::DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|t| t.to_utc())
            .filter(|t| *t > now)
    };
    for raw in rows {
        let data: Value = serde_json::from_str(&raw)?;
        if expiry(&data[&lock]).is_none() && expiry(&data["modelLock___all"]).is_none() {
            continue;
        }
        // Node uses the first locked account's status but the earliest active lock across models.
        first_status.get_or_insert_with(|| {
            let code = &data["errorCode"];
            code.as_str()
                .and_then(|s| s.trim().parse::<u16>().ok())
                .or_else(|| u16::try_from(code.as_u64()?).ok())
                .filter(|v| (400..=599).contains(v))
                .unwrap_or(503)
        });
        if let Some(fields) = data.as_object() {
            for (key, value) in fields {
                if key.starts_with("modelLock_")
                    && let Some(t) = expiry(value)
                {
                    until = until.min(t);
                }
            }
        }
    }
    let Failure(status, message) =
        attempt.unwrap_or_else(|| Failure(first_status.unwrap_or(503), "Unavailable".into()));
    let seconds = ((until - now).num_milliseconds().max(0) + 999) / 1000;
    let mut parts = Vec::new();
    for (n, unit) in [
        (seconds / 3600, "h"),
        (seconds / 60 % 60, "m"),
        (seconds % 60, "s"),
    ] {
        if n > 0 || (unit == "s" && parts.is_empty()) {
            parts.push(format!("{n}{unit}"));
        }
    }
    let message = format!(
        "[{provider}/{model}] {message} (reset after {})",
        parts.join(" ")
    );
    Ok((Failure(status, message), seconds))
}
