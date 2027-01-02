use super::super::chat::refresh_account;
use super::{Catalog, Cooldown, Failure, Result, auth, key_limit_response, stt};
use axum::{
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use serde_json::Value;
use sqlx::SqlitePool;
use std::{collections::HashSet, time::Duration};
use tokio::time::timeout;

const TRANSIENT_COOLDOWN: i64 = 30;

pub(super) async fn post(
    State(pool): State<SqlitePool>,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Result<Response> {
    timeout(Duration::from_secs(300), handle(pool, uri, headers, body))
        .await
        .map_err(|_| Failure(504, "Transcription timed out".into()))?
}

async fn handle(pool: SqlitePool, uri: Uri, headers: HeaderMap, body: Body) -> Result<Response> {
    let cfg = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &cfg).await?;
    let content = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let bytes = to_bytes(body, crate::api::media_upload_limit()).await.map_err(|e| {
        if std::error::Error::source(&e).is_some_and(|s| s.is::<http_body_util::LengthLimitError>())
        {
            Failure(413, "Audio upload too large".into())
        } else {
            Failure(400, "Invalid multipart form data".into())
        }
    })?;
    let form = stt::Upload::parse(content, bytes)?;
    let name = super::model::strip_marker(form.get("model").trim());
    if name.is_empty() {
        return Err(Failure(400, "Missing model".into()));
    }
    let catalog = Catalog::load(&pool).await?;
    if catalog.combos.contains_key(name) {
        return Err(Failure(400, "Invalid model format".into()));
    }
    let (provider, model) = catalog.resolve(name)?;
    if provider == "codex" && model != "transcribe" {
        return Err(Failure(400, "Use model cx/transcribe for Codex STT".into()));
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
    if let Some(list) = allow
        && !catalog.allowed(name, &list)?
    {
        return Err(Failure(
            403,
            format!(r#"This API key is not allowed to use model "{name}""#),
        ));
    }
    stt::endpoint(&provider)?;
    stt::validate(&provider, &form)?;
    let custom = sqlx::query_scalar::<_, String>("SELECT value FROM kv WHERE scope='customModels'")
        .fetch_all(&pool)
        .await?;
    let mut live = provider == "gemini"
        && matches!(
            model.as_str(),
            "gemini-2.5-flash-native-audio-preview-09-17" | "gemini-3.5-transcribe-live"
        );
    for value in custom {
        let item: Value = serde_json::from_str(&value)?;
        if provider == "gemini"
            && item["type"] == "stt"
            && item["id"] == model
            && item["providerAlias"] == provider
            && item["transport"]
                .as_str()
                .is_some_and(|s| s.trim() == "gemini-live")
        {
            live = true;
        }
    }
    let mut require_proxy = false;
    let mut skip = HashSet::new();
    let mut last = None;
    loop {
        let mut lock = None;
        let mut account = match auth::select_audio(
            &pool,
            &provider,
            &model,
            &skip,
            &cfg,
            &mut lock,
        )
        .await
        {
            Ok(a) => a,
            Err(e) if matches!(e.0, 404 | 429 | 503) => {
                let failure = last.unwrap_or_else(|| {
                    if let Some(lock) = &lock {
                        Failure(lock.status, e.1)
                    } else if e.0 == 404 || provider == "codex" || !skip.is_empty() {
                        Failure(400, format!("No credentials for provider: {provider}"))
                    } else {
                        e
                    }
                });
                if let Some(lock) = lock {
                    let (failure, seconds) = super::locked_failure(failure, lock.until);
                    return Ok(super::locked_response(failure, seconds));
                }
                return Err(failure);
            }
            Err(e) => return Err(e),
        };
        skip.insert(account.id.clone());
        let Some(mut row) = crate::db::get_provider_connection_by_id(&pool, &account.id)
            .await?
            .filter(|v| {
                v["provider"] == provider
                    && v["isActive"] == true
                    && auth::same_account(&account.data, v)
                    && super::audio_available(&provider, &model, v)
            })
        else {
            continue;
        };
        let codex = provider == "codex";
        if codex && row["authType"] != "oauth"
            || provider == "xai"
                && (row["authType"] != "apikey" || !auth::has_xai_audio_key(&row))
        {
            continue;
        }
        if codex {
            super::audio_proxy(&pool, &provider, &row).await?;
            let refreshed = refresh_account(&pool, &row, false).await?;
            // Refresh may wait on another request even when no token was issued.
            let Some(current) = crate::db::get_provider_connection_by_id(&pool, &account.id)
                .await?
                .filter(|v| {
                    v["provider"] == provider
                        && v["isActive"] == true
                        && v["authType"] == "oauth"
                        && auth::same_account(refreshed.as_ref().unwrap_or(&row), v)
                        && super::audio_available(&provider, &model, v)
                })
            else {
                continue;
            };
            row = current;
        }
        let mut upload_accepted = false;
        let mut rejected = false;
        let mut unsent = false;
        let mut attempt = async |data: &Value, accepted: &mut bool, rejected: &mut bool, unsent: &mut bool| {
            let proxy = super::audio_proxy(&pool, &provider, data).await?;
            let run = stt::run(&provider, &model, &form, data, &proxy, &mut require_proxy, live, accepted, rejected, unsent);
            if codex {
                timeout(Duration::from_secs(60), run)
                    .await
                    .map_err(|_| Failure(504, "Codex transcription failed".into()))?
            } else {
                run.await
            }
        };
        let mut result = attempt(&row, &mut upload_accepted, &mut rejected, &mut unsent).await;
        if codex
            && matches!(&result, Err(Failure(401, _)))
            && row["refreshToken"].as_str().is_some_and(|s| !s.is_empty())
            && let Some(updated) = refresh_account(&pool, &row, true).await?
        {
            if !super::audio_available(&provider, &model, &updated) {
                continue;
            }
            if updated["accessToken"] != row["accessToken"] {
                row = updated;
                result = attempt(&row, &mut upload_accepted, &mut rejected, &mut unsent).await;
            }
        }
        account.data = row;
        match result {
            Ok(mut response) => {
                if codex {
                    super::clear_audio_state(pool, Some(account), model).await;
                }
                response.headers_mut().insert(
                    "access-control-allow-origin",
                    axum::http::HeaderValue::from_static("*"),
                );
                response.headers_mut().insert(
                    "cache-control",
                    axum::http::HeaderValue::from_static("no-store"),
                );
                return Ok(response);
            }
            // A completed upload must never be submitted again on a second account.
            Err(e) if upload_accepted => return Err(e),
            Err(e) if matches!(e.0, 401 | 402 | 403 | 404 | 429) => {
                let policy = if e.0 == 429 {
                    Cooldown::Backoff
                } else {
                    Cooldown::Fixed(120)
                };
                auth::update_state(&pool, &account, &model, Some((policy, Some(e.0)))).await?;
                last = Some(e);
            }
            // Never resubmit an accepted upload or a request-scoped timeout.
            Err(e) if e.0 == 504 && matches!(provider.as_str(), "codex" | "xai") => {
                return Err(e);
            }
            // An explicit upstream rejection is distinct from a transport failure with unknown delivery.
            Err(e) if rejected && (500..=599).contains(&e.0) => {
                auth::update_state(&pool, &account, &model,
                    Some((Cooldown::Fixed(TRANSIENT_COOLDOWN), Some(e.0)))).await?;
                last = Some(e);
            }
            // Connection failed before the request was sent, so another account can handle it.
            Err(e) if unsent => {
                auth::update_state(
                    &pool,
                    &account,
                    &model,
                    Some((Cooldown::Fixed(TRANSIENT_COOLDOWN), Some(e.0))),
                )
                .await?;
                last = Some(e);
            }
            Err(e) => return Err(e),
        }
    }
}
