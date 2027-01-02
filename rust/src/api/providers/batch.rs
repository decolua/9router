use super::{bad, compatible, failure, response};
use crate::api::auto_options;
use crate::{db, open_sse::providers::ALL};
use axum::{
    Router, body::Bytes, extract::State, http::StatusCode, response::Response,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::SqlitePool;

// The single-connection checker must supply only dashboard-safe diagnostics.
pub(in crate::api::dashboard) fn batch_router<F, Fut>(check: F) -> Router<SqlitePool>
where
    F: Fn(SqlitePool, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, String>> + Send + 'static,
{
    Router::new().route(
        "/api/providers/test-batch",
        auto_options!(post(move |State(pool): State<SqlitePool>, bytes: Bytes| batch(pool, bytes, check))),
    )
}

fn group<'a>(row: &'a Value, provider: &str) -> &'a str {
    let auth = row["authType"].as_str().unwrap_or_default();
    if !auth.is_empty() && auth != "oauth" {
        return auth;
    }
    match ALL
        .iter()
        .rev()
        .find(|p| p.id == provider)
        .map(|p| p.category)
    {
        Some("free") => "free",
        _ if auth == "oauth" => "oauth",
        Some("oauth") => "oauth",
        Some("apikey") => "apikey",
        _ if compatible(provider) => "compatible",
        _ => "apikey",
    }
}

async fn check_device(pool: &SqlitePool, id: &str, provider: &str) -> Result<Value, String> {
    let account = db::get_provider_connection_by_id(pool, id)
        .await.map_err(|_| super::TEST_FAILED)?.ok_or(super::NOT_FOUND)?;
    if account["provider"] != provider || account["authType"] != "oauth" || account["isActive"] != true {
        return Err("Connection changed".into());
    }
    let start = std::time::Instant::now();
    let error = tokio::time::timeout(super::TEST_TIMEOUT, super::probes::free_connection(pool, &account))
        .await.unwrap_or(Err("Provider request timed out".into())).err();
    let latency = start.elapsed().as_millis();
    super::record_probe(pool, &account, error.as_deref()).await?;
    Ok(json!({"valid":error.is_none(),"error":error,"refreshed":false,
        "latencyMs":latency,"testedAt":now()}))
}

pub(super) fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn batch<F, Fut>(pool: SqlitePool, bytes: Bytes, check: F) -> Response
where
    F: Fn(SqlitePool, String) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let failed = || failure(StatusCode::INTERNAL_SERVER_ERROR, "Batch test failed");
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failed();
    };
    if body.is_null() {
        return failed();
    }
    let mode = body["mode"].as_str().unwrap_or_default();
    if matches!(body["mode"], Value::Null | Value::Bool(false))
        || body["mode"] == ""
        || body["mode"].as_f64() == Some(0.0)
    {
        return bad("mode is required");
    }
    let Ok(rows) = db::get_provider_connections(&pool, None, Some(true)).await else {
        return failed();
    };
    let provider_id = body["providerId"].as_str().filter(|s| !s.is_empty());
    if !matches!(mode, "oauth" | "free" | "apikey" | "compatible" | "all")
        && !(mode == "provider" && provider_id.is_some())
    {
        return bad("Invalid mode. Use: provider, oauth, free, apikey, compatible, all");
    }
    let mut results = Vec::new();
    let mut passed = 0usize;
    let mut unverified = 0usize;
    for mut row in rows {
        super::sanitize_connection(&mut row);
        let provider = row["provider"].as_str().unwrap_or_default();
        let auth_group = group(&row, provider);
        let selected = match mode {
            "provider" => Some(provider) == provider_id,
            "compatible" => compatible(provider),
            "all" => true,
            _ => auth_group == mode,
        };
        if !selected {
            continue;
        }
        let id = row["id"].as_str();
        let name = ["name", "email"]
            .into_iter()
            .find_map(|key| row[key].as_str().filter(|s| !s.is_empty()))
            .unwrap_or(provider);
        let auth = row["authType"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(auth_group);
        // Node awaits each account's probe and status write before starting the next.
        let data = match id.filter(|s| !s.is_empty()) {
            Some(id) => (if auth == "oauth" && matches!(provider, "qoder" | "qoder-cn" | "opendesign-go") {
                check_device(&pool, id, provider).await
            } else {
                check(pool.clone(), id.to_owned()).await
            }).unwrap_or_else(|error| {
                let message = match error.as_str() {
                    super::NOT_FOUND => super::NOT_FOUND,
                    "Connection changed" => "Connection changed",
                    _ => super::TEST_FAILED,
                };
                json!({
                    "valid":false,"error":message,
                    "diagnosis":{"type":"network_error","source":"local","code":null,"message":message}
                })
            }),
            None => json!({"valid":false,"error":super::NOT_FOUND}),
        };
        let unchecked = data["unverified"] == true
            || matches!(data["diagnosis"]["type"].as_str(), Some("aws_identity_unverified" | "unverified"))
            || super::unsupported_probe(data["error"].as_str());
        let valid = !unchecked && data["valid"] == true;
        passed += usize::from(valid);
        let mut result = json!({
            "provider":provider,"connectionId":id,"connectionName":name,"authType":auth,
            "valid":valid,"latencyMs":data["latencyMs"].as_u64().unwrap_or_default(),
            "error":data["error"].as_str().filter(|s| !s.is_empty()),"diagnosis":data["diagnosis"],
            "statusCode":data["statusCode"].as_u64().filter(|n| *n != 0),
            "testedAt":data["testedAt"].as_str().filter(|s| !s.is_empty()).map_or_else(now, str::to_owned)
        });
        if unchecked {
            unverified += 1;
            result["unverified"] = json!(true);
            if result["diagnosis"]["type"].is_null() {
                result["diagnosis"] = json!({"type":"unverified","source":"local"});
            }
        }
        results.push(result);
    }
    let total = results.len();
    response(
        StatusCode::OK,
        json!({
            "mode":mode,"providerId":provider_id,"results":results,"testedAt":now(),
            "summary":{
                "total":total,"passed":passed,"failed":total-passed-unverified,
                "unverified":unverified
            }
        }),
    )
}
