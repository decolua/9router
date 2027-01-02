use super::{Failure, Result, auth, chat, chat_core::Cooldown, model};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

#[path = "../../../../open-sse/handlers/embeddings/mod.rs"]
mod core;
#[path = "../images/generations.rs"]
mod images;

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(options);
    Router::new()
        .route("/v1/embeddings", route.clone())
        .route("/api/v1/embeddings", route)
        .merge(images::router())
}
async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}

async fn refresh_github(pool: &SqlitePool, account: &Value) -> Result<Option<Value>> {
    // Only Copilot-only refreshes are safe to repeat without rotating a refresh token.
    let mut latest = chat::refresh_account(pool, account, true).await?;
    if !account["refreshToken"].is_null() {
        return Ok(latest);
    }
    for seconds in [1, 2] {
        if latest.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
        latest = chat::refresh_account(pool, account, true).await?;
    }
    Ok(latest)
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
    let settings = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &settings).await?;
    let name = body["model"].as_str().unwrap_or_default().trim();
    if name.is_empty() {
        return Err(Failure(400, "Missing model".into()));
    }
    let input = &body["input"];
    if input.is_null() || input == false || input.as_f64() == Some(0.0) || input == "" {
        return Err(Failure(400, "Missing required field: input".into()));
    }
    let catalog = model::Catalog::load(&pool).await?;
    if catalog.combos.contains_key(name) {
        return Err(Failure(400, "Invalid model format".into()));
    }
    let (provider, model) = catalog.resolve(name)?;
    let allow = match auth::key_access(&pool, key.as_deref()).await? {
        auth::KeyAccess::Allowed(list) => list,
        auth::KeyAccess::Expired(message) => {
            return Ok(super::key_limit_response(
                axum::http::StatusCode::UNAUTHORIZED,
                "authentication_error",
                "key_expired",
                message,
                None,
            ));
        }
        auth::KeyAccess::Quota { message, retry_after } => {
            return Ok(super::key_limit_response(
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "quota_exceeded",
                message,
                retry_after,
            ));
        }
    };
    if let Some(list) = allow {
        if !catalog.allowed(name, &list)? {
            return Err(Failure(403, "API key not allowed for this model".into()));
        }
    }
    let mut prepared = None;
    let mut skip = HashSet::new();
    let mut last = None;
    let mut require_proxy = false;
    loop {
        let mut retry = None;
        // Reuse the Codex enabledModels filter without pinning an account.
        let selected = auth::select_account(
            &pool,
            &provider,
            &model,
            &skip,
            &settings,
            &mut retry,
            auth::Selection::Image { preferred: None },
        )
        .await;
        let mut account = match selected {
            Ok(a) => a,
            Err(Failure(404 | 503, _)) => {
                if let Some(until) = retry {
                    return super::unavailable_response(
                        &pool, &provider, &model, &format!("{provider}/{model}"), last, until,
                    )
                    .await;
                }
                if skip.is_empty() {
                    return Err(Failure(400, format!("No credentials for provider: {provider}")));
                }
                return Err(last.unwrap_or_else(|| Failure(503, "All accounts unavailable".into())));
            }
            Err(e) => return Err(e),
        };
        let request = match &prepared {
            Some(request) => request,
            None => prepared.insert(core::prepare(&provider, &model, &body)?),
        };
        let current = |row: &Value| {
            row["provider"] == provider
                && row["isActive"] == true
                && auth::same_account(&account.data, row)
        };
        let Some(mut row) = crate::db::get_provider_connection_by_id(&pool, &account.id)
            .await?
            .filter(current)
        else {
            skip.insert(account.id);
            continue;
        };
        let extra = &row["providerSpecificData"];
        let unavailable = || Failure(503, "Upstream unavailable".into());
        if !extra.is_null() && !extra.is_object() {
            return Err(unavailable());
        }
        if extra.is_null() {
            row["providerSpecificData"] = json!({});
        }
        let proxy = crate::lib::oauth::RefreshError::saved_proxy(&pool, &row, &provider)
            .await
            .map_err(|_| unavailable())?;
        if settings["outboundProxyEnabled"] == true && proxy.is_none() {
            return Err(unavailable());
        }
        let endpoint = request.route(&row, proxy.as_deref())?;
        if endpoint.is_none() && row["providerSpecificData"]["strictProxy"] == true {
            return Err(unavailable());
        }
        // A proxied request must never fall back to a direct account.
        if require_proxy && endpoint.is_none() {
            skip.insert(account.id);
            continue;
        }
        require_proxy |= endpoint.is_some();
        // Preserve the route type; a relay URL alone would be mistaken for a CONNECT proxy.
        let proxy = proxy.as_deref();
        let oauth = provider == "github" && row["authType"] == "oauth";
        if oauth {
            let refresh = chat::refresh_account(&pool, &row, false).await;
            let Some(latest) = crate::db::get_provider_connection_by_id(&pool, &account.id)
                .await?
                .filter(|latest| current(latest) && auth::same_account(&row, latest))
            else {
                skip.insert(account.id);
                continue;
            };
            refresh?;
            row = latest;
        }
        account.data = row;
        let mut response = request.run(&account.data, proxy).await;
        if oauth
            && matches!(&response, Err(core::Error::Unauthorized(_)))
            && let Some(latest) = refresh_github(&pool, &account.data).await?
        {
            account.data = latest;
            response = request.run(&account.data, proxy).await;
        }
        let result = match response {
            Ok(value) => value,
            Err(core::Error::Stop(e)) => return Err(e),
            Err(core::Error::Unauthorized(e) | core::Error::Retry(e)) => {
                let policy = match e.0 {
                    401..=404 => Cooldown::Fixed(120),
                    429 => Cooldown::Backoff,
                    _ => Cooldown::Fixed(30),
                };
                auth::update_state(&pool, &account, &model, Some((policy, Some(e.0)))).await?;
                skip.insert(account.id);
                last = Some(e);
                continue;
            }
        };
        return Ok(finish(&pool, &account, &provider, &model, key.as_deref(), uri.path(), result).await);
    }
}

async fn finish(
    pool: &SqlitePool,
    account: &auth::Account,
    provider: &str,
    model: &str,
    key: Option<&str>,
    endpoint: &str,
    result: Value,
) -> Response {
    let entry = core::usage(&result["usage"]).map(|input| {
        json!({
            "provider": provider, "model": model, "connectionId": account.id,
            "apiKey": key, "endpoint": endpoint, "status": "success",
            "tokens": {"prompt_tokens": input, "completion_tokens": 0, "total_tokens": input}
        })
    });
    // A disconnect during account cleanup must not discard confirmed usage.
    let response = success(pool.clone(), result, entry).await;
    if auth::update_state(pool, account, model, None).await.is_err() {
        tracing::warn!("Embedding account cleanup failed");
    }
    response
}

async fn success(pool: SqlitePool, result: Value, entry: Option<Value>) -> Response {
    if let Some(entry) = entry {
        let write = crate::db::spawn_usage_write(async move {
            crate::db::save_request_usage(&pool, &entry).await.is_ok()
        });
        if let Some(write) = write && write.await.is_err() {
            tracing::error!("Embedding usage task failed");
        }
    }
    ([("access-control-allow-origin", "*")], Json(result)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_during_cleanup_charges_confirmed_usage_once() {
        let _session = crate::db::start_usage_writes().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        sqlx::query(
            "INSERT INTO apiKeys(id,key,createdAt,isActive,accessRestricted,accessAllow,limitType,limitValue,limitReset)
             VALUES ('demo','demo',CURRENT_TIMESTAMP,1,0,'[]','tokens',3,'never')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let account = auth::Account { id: "account".into(), data: json!({}) };
        let key = Some("demo");
        assert!(matches!(
            auth::key_access(&pool, key).await,
            Ok(auth::KeyAccess::Allowed(_))
        ));
        let lock = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        tokio::select! {
            biased;
            _ = finish(
                &pool, &account, "openai", "demo", key, "/v1/embeddings",
                json!({"data":[{"embedding":[0.25]}],"usage":{"prompt_tokens":3,"total_tokens":3}}),
            ) => panic!("cleanup completed while the writer lock was held"),
            // Cancel after the first poll, while cleanup is waiting for SQLite.
            _ = std::future::ready(()) => {}
        }
        lock.rollback().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                match auth::key_access(&pool, key).await {
                    Ok(auth::KeyAccess::Quota { .. }) => break,
                    Ok(auth::KeyAccess::Allowed(_)) => tokio::task::yield_now().await,
                    _ => panic!("unexpected key access failure"),
                }
            }
        })
        .await
        .expect("confirmed usage was lost on disconnect");
        let rows: Vec<(String, String, String, i64, i64)> = sqlx::query_as(
            "SELECT apiKey,connectionId,status,promptTokens,completionTokens FROM usageHistory",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows, vec![("demo".into(), "account".into(), "success".into(), 3, 0)]);
        let lifetime: i64 = sqlx::query_scalar(
            "SELECT CAST(value AS INTEGER) FROM _meta WHERE key='totalRequestsLifetime'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(lifetime, 1);
        assert!(crate::db::drain_usage_writes().await);
    }

    #[tokio::test]
    async fn failed_usage_write_preserves_embedding_response() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        pool.close().await;
        let usage = json!({"prompt_tokens":3,"completion_tokens":0,"total_tokens":3});
        let result = json!({"data":[{"embedding":[0.25]}],"usage":usage});
        let entry = json!({"provider":"example","model":"demo","tokens":usage});
        assert!(crate::db::save_request_usage(&pool, &entry).await.is_err());
        let response = success(pool, result.clone(), Some(entry)).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["access-control-allow-origin"], "*");
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), result);
    }

    #[tokio::test]
    async fn access_failures_stop_before_embedding_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        sqlx::query(
            "INSERT INTO apiKeys(id,key,createdAt,isActive,accessRestricted,accessAllow,limitType,limitValue,limitReset)
             VALUES ('zero','zero',CURRENT_TIMESTAMP,1,1,'[]','tokens',0,'never'),
                    ('full','full',CURRENT_TIMESTAMP,1,1,'[]','tokens',3,'never'),
                    ('restricted','restricted',CURRENT_TIMESTAMP,1,1,'[]',NULL,NULL,NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO usageHistory(timestamp,apiKey,promptTokens,completionTokens) VALUES(CURRENT_TIMESTAMP,'full',3,0)")
            .execute(&pool).await.unwrap();
        for (key, expected) in [
            ("unknown", 401),
            ("zero", 403),
            ("full", 429),
            ("restricted", 403),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
            let response = post(
                State(pool.clone()),
                "/v1/embeddings".parse().unwrap(),
                headers,
                Ok(Bytes::from_static(
                    br#"{"model":"openai/demo","input":"sample"}"#,
                )),
            )
            .await;
            let response = response.into_response();
            assert_eq!(response.status().as_u16(), expected, "{key}");
            if key == "full" {
                assert_eq!(response.headers()["x-should-retry"], "false");
                assert!(!response.headers().contains_key("retry-after"));
                let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(body["error"]["code"], "quota_exceeded");
                assert!(!body["error"]["message"].as_str().unwrap().contains(key));
            }
        }
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer restricted".parse().unwrap());
        for body in [
            json!({"model":"openai/demo"}),
            json!({"model":"openai/demo","input":null}),
            json!({"model":"openai/demo","input":""}),
            json!({"model":"openai/demo","input":false}),
            json!({"model":"openai/demo","input":0}),
        ] {
            let result = post(
                State(pool.clone()),
                "/v1/embeddings".parse().unwrap(),
                headers.clone(),
                Ok(Bytes::from(body.to_string())),
            )
            .await;
            assert!(matches!(result, Err(Failure(400, message)) if message == "Missing required field: input"));
        }
        let history: Vec<(String, i64)> = sqlx::query_as(
            "SELECT apiKey,promptTokens+completionTokens FROM usageHistory",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(history, vec![(String::from("full"), 3)]);
    }
}
