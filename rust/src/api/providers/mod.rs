use super::{failure, models::Refreshes, response};
use crate::api::auto_options;
use crate::db;
use axum::{
    Extension, Router,
    body::Bytes,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;
use std::collections::HashMap;

mod batch;
mod catalog;
mod client;
mod create;
mod overrides;
mod probes;
mod suggestions;
mod web_login;
use batch::batch_router;
pub(super) use create::create;

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .merge(batch_router(test_single_connection))
        .route(
            "/api/providers/{connectionId}/overrides",
            auto_options!(get(overrides::get).put(overrides::put)),
        )
        .route(
            "/api/providers/suggested-models",
            auto_options!(get(suggestions::suggested)),
        )
        .route("/api/providers/kilo/free-models", auto_options!(get(suggestions::kilo)))
        .route("/api/providers/validate", auto_options!(post(probes::validate)))
        .route(
            "/api/providers/{connectionId}/test-models",
            auto_options!(post(probes::test_models)),
        )
        .route("/api/providers/{connectionId}/test", auto_options!(post(test_connection)))
        .route("/api/providers/client", auto_options!(get(client::list)))
        .route(
            "/api/providers/web-login",
            auto_options!(get(web_login::status).post(web_login::start).delete(web_login::cancel)),
        )
        .route("/api/providers", auto_options!(get(list).post(create)))
        .route(
            "/api/providers/{connectionId}",
            auto_options!(get(detail).put(update).delete(delete))
                .route_layer(axum::middleware::from_fn(guard_connection_id)),
        )
}

async fn guard_connection_id(
    Path(id): Path<String>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    // Encoded paths may bypass the static route and decode to the reserved ID.
    if id == "web-login" {
        return failure(StatusCode::NOT_FOUND, NOT_FOUND);
    }
    next.run(request).await
}

const NOT_FOUND: &str = "Connection not found";
const TEST_FAILED: &str = "Test failed";
const INVALID_KEY: &str = "Invalid API key or base URL";
const TEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

async fn test_connection(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Response {
    match test_single_connection(pool, id).await {
        Ok(data) if data["error"] == NOT_FOUND => failure(StatusCode::NOT_FOUND, NOT_FOUND),
        Ok(data) => {
            let mut result = json!({
                "valid":data["valid"], "error":data["error"], "refreshed":data["refreshed"] == true
            });
            if data["unverified"] == true || unsupported_probe(data["error"].as_str()) { result["unverified"] = json!(true); }
            if let Some(diagnosis) = data.get("diagnosis") {
                result["diagnosis"] = diagnosis.clone();
            }
            response(StatusCode::OK, result)
        }
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, TEST_FAILED),
    }
}

async fn test_single_connection(pool: SqlitePool, id: String) -> Result<Value, String> {
    let Some(row) = db::get_provider_connection_by_id(&pool, &id)
        .await
        .map_err(|_| TEST_FAILED)?
    else {
        return Ok(json!({"valid":false,"error":NOT_FOUND,"latencyMs":0,"testedAt":batch::now()}));
    };
    let provider = row["provider"].as_str().unwrap_or_default();
    if crate::lib::web_login::has_web_identity_probe(provider) {
        use crate::lib::web_login::IdentityStatus;
        if row["isActive"] != true {
            return Ok(json!({"valid":false,"error":"Provider test not supported for this account",
                "latencyMs":0,"testedAt":batch::now()}));
        }
        let settings = db::get_settings(&pool).await.map_err(|_| TEST_FAILED)?;
        if !crate::lib::oauth::RefreshError::direct_probe(&settings, provider, &row) {
            return Ok(json!({"valid":false,"error":"Proxy unavailable for provider validation",
                "unverified":true,"latencyMs":0,"testedAt":batch::now()}));
        }
        let credential = row["apiKey"].as_str().unwrap_or_default().to_owned();
        let start = std::time::Instant::now();
        let identity = tokio::time::timeout(
            TEST_TIMEOUT,
            crate::lib::web_login::fetch_web_identity(provider, &credential),
        )
        .await
        .unwrap_or_else(|_| crate::lib::web_login::Identity {
            ok: false,
            status: IdentityStatus::Unknown,
            email: String::new(),
            error: Some("Provider request timed out".into()),
        });
        let latency = start.elapsed().as_millis();
        let (valid, error, unverified) = match identity.status {
            IdentityStatus::Valid => (true, None, false),
            IdentityStatus::Invalid => (
                false,
                identity.error.clone().or(Some("Invalid session".into())),
                false,
            ),
            IdentityStatus::Unknown => (
                false,
                Some(format!(
                    "Could not verify the session: {}",
                    identity.error.unwrap_or_default()
                )),
                true,
            ),
        };
        if !unverified {
            record_probe(&pool, &row, error.as_deref()).await?;
        }
        return Ok(json!({
            "valid": valid, "error": error, "unverified": unverified, "refreshed": false,
            "latencyMs": latency, "testedAt": batch::now()
        }));
    }
    if matches!(provider, "minimax-code" | "minimax-code-global") && row["authType"] == "mcode-lease" {
        use crate::lib::oauth::minimax;
        let start = std::time::Instant::now();
        let valid = if row["isActive"] == true && let Some(dir) = minimax::desktop_dir()
            && dir.to_str().is_some_and(|path| row["providerSpecificData"]["mcodeDataDir"] == path)
        { minimax::desktop(&dir,true).await.is_some() } else { false };
        let error = (!valid).then_some("MiniMax Desktop authorization unavailable");
        if row["isActive"] == true { record_probe(&pool,&row,error).await?; }
        return Ok(json!({"valid":valid,"error":error,"latencyMs":start.elapsed().as_millis(),"testedAt":batch::now()}));
    }
    if row["isActive"] != true && (probes::strict_key(provider) || provider == "muse") {
        return Ok(json!({"valid":false,"error":"Provider test not supported for this account",
            "latencyMs":0,"testedAt":batch::now()}));
    }
    if is_plan_oauth(&row)
        || provider == "antigravity" && row["authType"] == "oauth"
        || matches!(provider, "gemini-cli" | "kiro" | "xiaomi-mimo" | "kimchi")
        || (provider == "claude" && row["authType"] == "oauth")
        || (matches!(provider, "github" | "qoder" | "qoder-cn" | "opendesign-go" | "muse") && row["authType"] == "oauth")
        || (matches!(provider, "kimi" | "kimi-coding" | "cursor" | "kilocode" | "cline"
            | "codebuddy-cn" | "codebuddy-intl" | "grok-cli" | "nous"
            | "opencode-go" | "opencode-zen") && row["authType"] == "oauth")
        || (provider == "codex" && matches!(row["authType"].as_str(), Some("oauth" | "access_token")))
    {
        let start = std::time::Instant::now();
        let mut account = row;
        let mut refreshed = false;
        let mut pending = false;
        let error = tokio::time::timeout(
            TEST_TIMEOUT,
            probes::test_free_account(&pool, &mut account, &mut refreshed, &mut pending),
        )
        .await
        .unwrap_or(Err("Provider request timed out".into()))
        .err();
        let latency = start.elapsed().as_millis();
        // A timed-out rotation can still commit in the OAuth worker.
        if !pending {
            record_probe(&pool, &account, error.as_deref()).await?;
        }
        return Ok(json!({
            "valid":error.is_none(),"error":error,"refreshed":refreshed,
            "latencyMs":latency,"testedAt":batch::now()
        }));
    }
    if AWS_PROVIDERS.contains(&provider) {
        let mut result = if row["authType"] != "apikey" || row["isActive"] != true {
            json!({
                "valid":false,"error":"Provider test not supported for this account",
                "latencyMs":0,"diagnosis":{"type":"aws_identity_unverified","source":"local"}
            })
        } else {
            // Never merge request fields into the saved credentials or destination.
            let start = std::time::Instant::now();
            let mut result = probes::bedrock_identity(&pool, provider, &row).await;
            result["latencyMs"] = json!(start.elapsed().as_millis());
            result
        };
        result["testedAt"] = json!(batch::now());
        if result["valid"] == true
            && result["unverified"] != true
            && result["diagnosis"]["type"] == "aws_identity"
            && result["diagnosis"]["source"] == "provider"
        {
            if !db::record_aws_identity_if_current(&pool, &row).await.map_err(|_| TEST_FAILED)? {
                return Err("Connection changed".into());
            }
        } else if result["unverified"] == true || result["diagnosis"]["source"] != "provider" {
            result["unverified"] = json!(true);
        } else {
            record_probe(&pool, &row, Some("Provider request failed")).await?;
        }
        return Ok(result);
    }
    if provider == OLLAMA_LOCAL || (row["authType"] == "apikey" && (provider == "azure" || probes::saved_key_url(provider).is_some())) {
        let start = std::time::Instant::now();
        let error = tokio::time::timeout(TEST_TIMEOUT, probes::saved_key(&pool, &row, provider))
            .await.unwrap_or(Err("Provider request timed out".into())).err();
        let latency = start.elapsed().as_millis();
        record_probe(&pool, &row, error.as_ref().map(|e| e.internal.as_str())).await?;
        let unverified = unsupported_probe(error.as_ref().map(|e| e.internal.as_str()));
        let error = error.as_ref().map(probes::SavedKeyError::public_message);
        return Ok(json!({"valid":error.is_none(),"error":error,"refreshed":false,"unverified":unverified,
            "latencyMs":latency,"testedAt":batch::now()}));
    }
    if row["authType"] == "apikey" && !compatible(provider) && create::registered(provider).is_some() {
        let settings = db::get_settings(&pool).await.map_err(|_| TEST_FAILED)?;
        let proxy = !crate::lib::oauth::RefreshError::direct_probe(&settings, provider, &row);
        let start = std::time::Instant::now();
        let key = row["apiKey"].as_str().unwrap_or_default();
        let data = row["providerSpecificData"].clone();
        let error = if proxy {
            Some("Proxy unavailable for provider validation")
        } else {
            tokio::time::timeout(TEST_TIMEOUT, probes::probe(provider, key, &data, &Value::Null))
                .await
                .unwrap_or(Err("Provider request timed out"))
                .err()
        };
        // A provider probe() has no case for at all falls through to the generic
        // "Provider test not supported" message below instead of recording a result.
        if error != Some("Provider validation not supported") {
            let latency = start.elapsed().as_millis();
            record_probe(&pool, &row, error).await?;
            return Ok(json!({"valid":error.is_none(),"error":error,"refreshed":false,
                "latencyMs":latency,"testedAt":batch::now()}));
        }
    }
    if !compatible(provider) || !matches!(row["authType"].as_str(), Some("apikey" | "cookie")) {
        // An unsupported test says nothing about the saved connection.
        let error = "Provider test not supported";
        return Ok(json!({"valid":false,"error":error,"latencyMs":0,"testedAt":batch::now()}));
    }
    let settings = db::get_settings(&pool).await.map_err(|_| TEST_FAILED)?;
    // Custom destinations cannot delegate DNS to a proxy or silently bypass one.
    let proxy = !crate::lib::oauth::RefreshError::direct_probe(&settings, provider, &row);
    let start = std::time::Instant::now();
    let error = if proxy {
        Some("Proxy unavailable for custom provider")
    } else {
        tokio::time::timeout(TEST_TIMEOUT, probe_compatible(&row, provider))
            .await
            .unwrap_or(Err("Provider request timed out"))
            .err()
    };
    let latency = if proxy {
        0
    } else {
        start.elapsed().as_millis()
    };
    record_probe(&pool, &row, error).await?;
    Ok(json!({
        "valid":error.is_none(),"error":error,"refreshed":false,
        "latencyMs":latency,"testedAt":batch::now()
    }))
}

fn unsupported_probe(error: Option<&str>) -> bool {
    matches!(error, Some("Provider validation not supported" | "Provider test not supported"
        | "Provider test not supported for this account" | "AWS profile/SSO not supported"
        | "Proxy unavailable for custom provider" | "Proxy unavailable for provider validation"))
}

async fn record_probe(
    pool: &SqlitePool,
    row: &Value,
    error: Option<&str>,
) -> Result<(), String> {
    let provider = row["provider"].as_str().and_then(crate::open_sse::providers::lookup).map_or("custom", |p| p.id);
    if error.is_some() { tracing::warn!(target: "CONNECT", "{provider} connection test failed"); }
    else { tracing::info!(target: "CONNECT", "{provider} connection test passed"); }
    if unsupported_probe(error) { return Ok(()); }
    let patch = json!({
        "testStatus":if error.is_none() {"active"} else {"error"},
        "lastError":error,"lastErrorAt":error.map(|_| batch::now())
    });
    db::record_compatible_probe_if_current(pool, row, &patch)
        .await
        .map_err(|_| TEST_FAILED)?
        .ok_or("Connection changed")?;
    Ok(())
}

async fn probe_compatible(row: &Value, provider: &str) -> Result<(), &'static str> {
    use crate::open_sse::lib::{NetworkPolicy, client};
    const FAILED: &str = "Provider request failed";
    let root = text(&row["providerSpecificData"]["baseUrl"]).ok_or("Missing base URL")?;
    if !root.starts_with("https://")
        || root.starts_with("https:///")
        || root.contains(['?', '#', '@', '\\'])
        || root.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(INVALID_KEY);
    }
    let key = text(&row["apiKey"]).ok_or(INVALID_KEY)?;
    if provider.starts_with("anthropic-compatible-") {
        return probes::check_messages(root, key, text(&row["defaultModel"])).await;
    }
    let target = format!("{}/models", root.trim_end_matches('/'));
    let url = reqwest::Url::parse(&target).map_err(|_| INVALID_KEY)?;
    let http = client(&url, &NetworkPolicy::default(), false)
        .await
        .map_err(|_| FAILED)?;
    let status = http.get(url)
        .bearer_auth(key)
        .send()
        .await
        .map_err(|_| FAILED)?
        .status();
    match status.as_u16() {
        200..=299 => Ok(()),
        401 => Err(INVALID_KEY),
        403 => Err("Access denied"),
        404 => Err("API returned 404: endpoint not found"),
        429 => Err("API rate limit exceeded"),
        500..=599 => Err("Provider service unavailable"),
        _ => Err(FAILED),
    }
}

pub(super) async fn detail(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Response {
    match crate::db::get_provider_connection_by_id(&pool, &id).await {
        Ok(Some(row)) => connection_response(StatusCode::OK, row),
        Ok(None) => failure(StatusCode::NOT_FOUND, "Connection not found"),
        Err(_) => failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch connection",
        ),
    }
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn bad(message: &str) -> Response {
    failure(StatusCode::BAD_REQUEST, message)
}
const PROXY_FIELDS: [&str; 3] = [
    "connectionProxyEnabled",
    "connectionProxyUrl",
    "connectionNoProxy",
];

const AWS_PROVIDERS: &[&str] = &["bedrock", "bedrock-xai"];
const PLAN_UNAVAILABLE: &str = "unavailable";
const OLLAMA_LOCAL: &str = "ollama-local";

fn verified_status(value: &Value) -> bool {
    text(value).is_some_and(|s| s.eq_ignore_ascii_case("active") || s.eq_ignore_ascii_case("success"))
}

fn valid_region(provider: &str, value: &Value) -> bool {
    let Some(region) = value.as_str() else { return false };
    match provider {
        "xiaomi-tokenplan" => matches!(region, "sgp" | "ams" | "cn"),
        "xiaomi-mimo" => matches!(region, "sgp" | "ams" | "cn" | "ru" | "in"),
        "bedrock" | "bedrock-xai" | "kiro" => {
            const MAX_BEDROCK_REGION_BYTES: usize = 31;
            (provider == "kiro" || region.len() <= MAX_BEDROCK_REGION_BYTES)
                && crate::open_sse::lib::valid_label(region)
                && !region.bytes().any(|b| b.is_ascii_uppercase())
        }
        _ => !region.trim().is_empty() && region.trim() == region && !region.contains(char::is_control),
    }
}

const VERTEX_PROVIDERS: &[&str] = &["vertex", "vertex-partner"];

fn valid_vertex_key(provider: &str, key: &str, project: &Value, location: &Value) -> bool {
    use crate::open_sse::lib::NetworkPolicy;
    const TOKEN_URI: &str = "https://oauth2.googleapis.com/token";
    if !key.trim_start().starts_with('{') {
        return !key.is_empty()
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && NetworkPolicy::vertex_project(provider, None, project, location, false).is_ok();
    }
    let Ok(account) = serde_json::from_str::<Value>(key) else {
        return false;
    };
    if account.get("token_uri").is_some_and(|uri| uri.as_str() != Some(TOKEN_URI))
        || NetworkPolicy::vertex_project(provider, Some(&account), project, location, true).is_err()
    {
        return false;
    }
    match account["type"].as_str() {
        Some("service_account") => ["client_email", "private_key"]
            .iter()
            .all(|field| text(&account[*field]).is_some()),
        Some("authorized_user") => ["client_id", "client_secret", "refresh_token"].iter().all(|field| {
            account[*field].as_str().is_some_and(|s| !s.trim().is_empty() && !s.contains(char::is_control))
        }),
        _ => false,
    }
}

fn valid_specific_data(provider: &str, data: &Value) -> bool {
    if data.is_null() {
        return true;
    }
    if ["webProfileRef","browserIdentity","browserProfile","museIdentity"].iter().any(|field|data.get(*field).is_some()){return false;}
    if !data.is_object() || data.get("region").is_some_and(|v| !valid_region(provider, v)) {
        return false;
    }
    let string_or_null = |key: &str| data[key].is_null() || data[key].is_string();
    if AWS_PROVIDERS.contains(&provider) {
        return string_or_null("profile")
            && string_or_null("sessionToken")
            && string_or_null("accessKeyId");
    }
    if provider == "opendesign-go" {
        let workspace = "opendesignWorkspaceId";
        let control = "opendesignControlKey";
        return string_or_null(workspace)
            && string_or_null(control)
            && text(&data[workspace]).is_none_or(|id| {
                id.len() <= 128
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
            && text(&data[control]).is_none_or(|key| {
                reqwest::header::HeaderValue::from_str(key).is_ok()
            });
    }
    provider != OLLAMA_LOCAL || string_or_null("baseUrl")
}

fn normalize_access_key_id(provider: &str, data: &mut Map<String, Value>) {
    if AWS_PROVIDERS.contains(&provider) && let Some(id) = data.get_mut("accessKeyId") {
        if let Some(trimmed) = text(id) {
            *id = json!(trimmed);
        } else {
            data.remove("accessKeyId");
        }
    }
}

fn apply_proxy_patch(data: &mut Map<String, Value>, body: &Value, mut proxy: Map<String, Value>) {
    // Only validated top-level proxy options may override the saved configuration.
    for key in PROXY_FIELDS {
        data.remove(key);
    }
    data.remove("proxyPoolId");
    if !PROXY_FIELDS.iter().any(|key| body.get(*key).is_some()) {
        for key in PROXY_FIELDS {
            proxy.remove(key);
        }
    }
    if body.get("proxyPoolId").is_some() && !proxy.contains_key("proxyPoolId") {
        proxy.insert("proxyPoolId".into(), Value::Null);
    }
    data.extend(proxy);
}

async fn proxy_fields(
    pool: &SqlitePool,
    body: &Value,
    failed: fn() -> Response,
) -> Result<Map<String, Value>, Response> {
    if body
        .get("connectionProxyEnabled")
        .is_some_and(|v| !v.is_boolean())
        || ["connectionProxyUrl", "connectionNoProxy", "proxyPoolId"]
            .iter()
            .any(|k| !body[*k].is_null() && !body[*k].is_string())
    {
        return Err(bad("Invalid request body"));
    }
    let enabled = body["connectionProxyEnabled"] == true;
    let url = text(&body["connectionProxyUrl"]).unwrap_or_default();
    if enabled && url.is_empty() {
        return Err(bad(
            "Connection proxy URL is required when connection proxy is enabled",
        ));
    }
    let proxy = text(&body["proxyPoolId"]).filter(|s| *s != "__none__");
    if let Some(id) = proxy {
        match sqlx::query_scalar::<_, i64>("SELECT 1 FROM proxyPools WHERE id=?")
            .bind(id)
            .fetch_optional(pool)
            .await
        {
            Ok(Some(_)) => (),
            Ok(None) => return Err(bad("Proxy pool not found")),
            Err(_) => return Err(failed()),
        }
    }
    let mut data = Map::new();
    data.insert("connectionProxyEnabled".into(), json!(enabled));
    data.insert("connectionProxyUrl".into(), json!(url));
    data.insert(
        "connectionNoProxy".into(),
        json!(text(&body["connectionNoProxy"]).unwrap_or_default()),
    );
    if let Some(id) = proxy {
        data.insert("proxyPoolId".into(), json!(id));
    }
    Ok(data)
}

fn update_failed() -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to update connection",
    )
}

fn changed() -> Response {
    failure(StatusCode::CONFLICT, "Connection changed")
}

fn catalog_source_changed(before: &Value, after: &Value) -> bool {
    ["provider", "apiKey", "email", "authType", "projectId"]
        .iter()
        .any(|&key| before[key] != after[key])
        || (before["authType"] == "access_token" && before["accessToken"] != after["accessToken"])
        || [
            "baseUrl",
            "region",
            "kimchiEndpoint",
            "chatgptAccountId",
            "projectId",
            "antigravityAccountBinding",
        ]
        .iter()
        .any(|&key| before["providerSpecificData"][key] != after["providerSpecificData"][key])
}

const EDITABLE_FIELDS: &[&str] = &[
    "name",
    "priority",
    "globalPriority",
    "defaultModel",
    "isActive",
    "testStatus",
    "lastError",
    "lastErrorAt",
    "apiKey",
];

fn node_provider(provider: &str) -> bool {
    create::NODE_TYPES.iter().any(|(prefix, _)| provider.starts_with(*prefix))
}

fn node_models(data: &Value) -> Result<Map<String, Value>, Response> {
    let mut models = Map::new();
    for key in ["enabledModels", "customModels"] {
        let Some(value) = data.get(key) else { continue };
        if !valid_metadata(key, value) {
            return Err(bad("Invalid provider data"));
        }
        models.insert(key.to_owned(), value.clone());
    }
    Ok(models)
}

fn valid_metadata(field: &str, value: &Value) -> bool {
    match field {
        "region" | "prefix" | "proxyPoolId" => scalar(value),
        field if PROXY_FIELDS.contains(&field) => scalar(value),
        "enabledModels" => value.is_null() || strings(value),
        "customModels" => {
            value.is_null() || value.as_array().is_some_and(|models| {
                models.iter().all(|model| {
                    if model.is_string() {
                        return true;
                    }
                    let mut clean = model.clone();
                    catalog::sanitize(&mut clean) && &clean == model
                })
            })
        }
        _ => false,
    }
}

pub(super) async fn update(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    refreshes: Option<Extension<Refreshes>>,
    bytes: Bytes,
) -> Response {
    let Ok(Value::Object(body)) = serde_json::from_slice(&bytes) else {
        return bad("Invalid request body");
    };
    let existing = match db::get_provider_connection_by_id(&pool, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => return failure(StatusCode::NOT_FOUND, "Connection not found"),
        Err(_) => return update_failed(),
    };
    let provider = existing["provider"].as_str().unwrap_or_default();
    // Only OAuth may write identity, token binding and granted scopes.
    if provider == "google-ai-plan" {
        for key in body.keys().map(String::as_str) {
            match key {
                "apiKey" => return bad("Invalid request body"),
                "providerSpecificData" | "proxyPoolId" | "region" => (),
                _ if EDITABLE_FIELDS.contains(&key) || PROXY_FIELDS.contains(&key) => (),
                _ => return bad("Invalid request body"),
            }
        }
        if let Some(data) = body.get("providerSpecificData").and_then(Value::as_object)
            && !data.iter().all(|(key, value)| valid_metadata(key, value))
        {
            return bad("Invalid provider data");
        }
    }
    let mut body = Value::Object(body);
    let node = node_provider(provider);
    if node && body.get("name").is_none() && let Some(display) = body.get("displayName").cloned() {
        body["name"] = display;
    }
    if AWS_PROVIDERS.contains(&provider) && probes::bedrock_profile_or_sso(&body) {
        return bad("Top-level AWS profile/SSO not supported");
    }
    let mut patch = json!({});
    for &key in EDITABLE_FIELDS {
        let Some(value) = body.get(key) else { continue };
        if key == "apiKey" && existing["authType"] != "apikey" {
            continue;
        }
        let valid = match key {
            "isActive" => value.is_boolean(),
            "priority" | "globalPriority" => value.is_number() || value.is_null(),
            _ => value.is_string() || value.is_null(),
        };
        if !valid {
            return bad("Invalid request body");
        }
        if (AWS_PROVIDERS.contains(&provider) && matches!(key, "testStatus" | "lastError" | "lastErrorAt"))
            // A client may echo a stale session projection even after OAuth recovers.
            || (key == "testStatus" && is_plan_oauth(&existing)
                && text(value).is_some_and(|s| s.eq_ignore_ascii_case(PLAN_UNAVAILABLE)))
        {
            continue;
        }
        if key == "apiKey" {
            let Some(raw) = value.as_str().filter(|s| !s.trim().is_empty()) else { continue };
            patch[key] = json!(raw);
        } else {
            patch[key] = value.clone();
        }
    }
    let specific = &body["providerSpecificData"];
    if body.get("region").is_some_and(|v| specific.get("region") != Some(v))
        || !valid_specific_data(provider, specific)
    {
        return bad("Invalid provider data");
    }
    if VERTEX_PROVIDERS.contains(&provider)
        && (patch.get("apiKey").is_some() || specific.get("projectId").is_some()
            || specific.get("location").is_some())
    {
        let stored = &existing["providerSpecificData"];
        let project = specific.get("projectId").or_else(|| stored.get("projectId"))
            .unwrap_or(&existing["projectId"]);
        let location = specific.get("location").unwrap_or(&stored["location"]);
        let key = patch.get("apiKey").unwrap_or(&existing["apiKey"]);
        let valid = if existing["authType"] == "apikey" {
            key.as_str().is_some_and(|raw| valid_vertex_key(provider, raw, project, location))
        } else {
            crate::open_sse::lib::NetworkPolicy::vertex_project(provider, None, project, location, true).is_ok()
        };
        if !valid {
            return bad("Invalid Vertex credentials");
        }
    }
    // The repository keeps blank AWS tokens and removes explicitly cleared ones.
    // Node routing and credentials cannot be overridden by a connection patch.
    let mut data = if node {
        match node_models(specific) {
            Ok(models) => models,
            Err(error) => return error,
        }
    } else {
        specific.as_object().cloned().unwrap_or_default()
    };
    normalize_access_key_id(provider, &mut data);
    if provider == "azure" && let Some(endpoint) = data.get("azureEndpoint") {
        // Older editors submit an empty field for an endpoint hidden from the response.
        if endpoint.is_null() || endpoint.as_str().is_some_and(|s| s.trim().is_empty()) {
            data.remove("azureEndpoint");
        } else if azure_origin(endpoint).is_none() {
            return bad("Invalid Azure endpoint");
        }
    }
    let proxy = match proxy_fields(&pool, &body, update_failed).await {
        Ok(fields) => fields,
        Err(error) => return error,
    };
    apply_proxy_patch(&mut data, &body, proxy);
    if !data.is_empty() {
        patch["providerSpecificData"] = Value::Object(data);
    }
    match db::edit_provider_connection(&pool, &id, &patch, &existing).await {
        Ok(Some(saved)) => {
            if let Some(Extension(refreshes)) = refreshes
                && (existing["isActive"] != saved["isActive"]
                    || catalog_source_changed(&existing, &saved))
            {
                refreshes.enqueue(&saved);
            }
            connection_response(StatusCode::OK, saved)
        }
        Ok(None) => changed(),
        Err(sqlx::Error::Protocol(code)) if code == db::PROVIDER_NAME_CONFLICT => {
            let Some(name) = patch["name"].as_str() else { return update_failed() };
            match create::name_conflict(&pool, provider, name, Some(&id)).await {
                Ok(Some(conflict)) => conflict,
                Ok(None) => changed(),
                Err(_) => update_failed(),
            }
        }
        Err(sqlx::Error::Protocol(code)) if db::AWS_INPUT_ERRORS.contains(&code.as_str()) => bad(&code),
        Err(_) => update_failed(),
    }
}

pub(super) async fn delete(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    refreshes: Option<Extension<Refreshes>>,
) -> Response {
    let failed = || {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to delete connection",
        )
    };
    match db::delete_provider_connection_returning_provider(&pool, &id, None).await {
        Ok(Some(provider)) => {
            if let Some(Extension(refreshes)) = refreshes {
                refreshes.forget_if_unused(&pool, &provider).await;
            }
            response(
                StatusCode::OK,
                json!({"message":"Connection deleted successfully"}),
            )
        }
        Ok(None) => failure(StatusCode::NOT_FOUND, "Connection not found"),
        Err(_) => failed(),
    }
}

fn connection_response(status: StatusCode, mut row: Value) -> Response {
    project_plan_status(&mut row);
    sanitize_connection(&mut row);
    response(status, json!({"connection":row}))
}

pub(super) async fn list(State(pool): State<SqlitePool>, RawQuery(query): RawQuery) -> Response {
    let include = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "include")
        .is_some_and(|(_, value)| value == "models");
    match read(&pool, include).await {
        Ok(body) => response(StatusCode::OK, body),
        Err(_) => failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch providers",
        ),
    }
}

async fn read(pool: &SqlitePool, include: bool) -> Result<Value, sqlx::Error> {
    let mut rows = crate::db::get_provider_connections(pool, None, None).await?;
    let mut nodes = HashMap::new();
    if rows.iter().any(needs_name) {
        // Node names are optional; old databases may only have the embedded name.
        if let Ok(names) = sqlx::query_as::<_, (String, String)>(
            "SELECT id,name FROM providerNodes WHERE id<>'' AND name<>''",
        )
        .fetch_all(pool)
        .await
        {
            nodes.extend(names);
        }
    }
    for row in &mut rows {
        project_plan_status(row);
        public_connection(row, &nodes);
    }
    let mut body = json!({});
    if include {
        body["liveModels"] = catalog::read(pool, &rows).await?;
    }
    body["connections"] = Value::Array(rows);
    Ok(body)
}

fn compatible(id: &str) -> bool {
    id.starts_with("openai-compatible-") || id.starts_with("anthropic-compatible-")
}

fn needs_name(row: &Value) -> bool {
    row["provider"].as_str().is_some_and(compatible)
        && !row["name"].as_str().is_some_and(|s| !s.is_empty())
}

fn scalar(v: &Value) -> bool {
    !v.is_object() && !v.is_array()
}
fn strings(v: &Value) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(Value::is_string))
}

fn is_plan_oauth(row: &Value) -> bool {
    row["provider"] == "google-ai-plan" && row["authType"] == "oauth"
}

fn project_plan_status(row: &mut Value) {
    if is_plan_oauth(row)
        && verified_status(&row["testStatus"])
        && crate::lib::oauth::Provider::plan_session_missing(row)
    {
        row["testStatus"] = json!(PLAN_UNAVAILABLE);
    }
}

fn public_connection(row: &mut Value, nodes: &HashMap<String, String>) {
    if needs_name(row) {
        let id = row["provider"].as_str().unwrap_or_default();
        let name = nodes
            .get(id)
            .map(String::as_str)
            .or_else(|| {
                row["providerSpecificData"]["nodeName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or(id)
            .to_owned();
        row["name"] = Value::String(name);
    }
    sanitize_connection(row);
}

fn azure_origin(value: &Value) -> Option<url::Url> {
    let raw = value.as_str()?;
    let url = url::Url::parse(raw).ok()?;
    // Match the Azure executor's canonical HTTPS origin contract.
    (url.scheme() == "https" && raw.strip_suffix('/').unwrap_or(raw) == url.origin().ascii_serialization())
        .then_some(url)
}

fn public_azure_endpoint(value: &Value) -> bool {
    let Some(url) = azure_origin(value) else {
        return false;
    };
    // Custom origins and private-link subdomains stay write-only.
    let Some((resource, suffix)) = url.domain().and_then(|host| host.split_once('.')) else {
        return false;
    };
    !resource.is_empty()
        && resource.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && matches!(suffix, "openai.azure.com" | "openai.azure.us" | "openai.azure.cn")
}

fn sanitize_connection(row: &mut Value) {
    let azure = row["provider"] == "azure";
    let Some(fields) = row.as_object_mut() else {
        return;
    };
    // Never forward raw provider errors, credentials, or arbitrary extension objects.
    fields.retain(|key, value| match key.as_str() {
        "id"
        | "provider"
        | "authType"
        | "name"
        | "email"
        | "priority"
        | "isActive"
        | "createdAt"
        | "updatedAt"
        | "displayName"
        | "globalPriority"
        | "defaultModel"
        | "expiresAt"
        | "tokenExpiresAt"
        | "tokenType"
        | "projectId"
        | "testStatus"
        | "lastTested"
        | "lastErrorType"
        | "lastErrorAt"
        | "rateLimitedUntil"
        | "expiresIn"
        | "errorCode"
        | "consecutiveUseCount"
        | "lastRefreshAt"
        | "lastUsedAt"
        | "backoffLevel" => scalar(value),
        "lastError" => {
            if value.as_str().is_some_and(|s| !s.is_empty()) {
                *value = json!("Provider request failed");
            }
            value.is_null() || value.is_string()
        }
        "scope" => scalar(value) || strings(value),
        "providerSpecificData" => {
            if let Some(data) = value.as_object_mut() {
                data.retain(|field, v| match field.as_str() {
                    "prefix"
                    | "nodeName"
                    | "apiType"
                    | "baseUrl"
                    | "region"
                    | "profile"
                    | "profileArn"
                    | "accountId"
                    | "authMethod"
                    | "chatgptPlanType"
                    | "uid"
                    | "mimoUserId"
                    | "connectionProxyEnabled"
                    | "apiVersion"
                    | "deployment"
                    | "deploymentMode"
                    | "organization"
                    | "plan"
                    | "planType" => scalar(v),
                    "azureEndpoint" => azure && public_azure_endpoint(v),
                    "proxyPoolId" => v.is_string(),
                    "enabledModels" | "deploymentNames" => strings(v),
                    "customModels" => {
                        if let Some(items) = v.as_array_mut() {
                            items.retain_mut(|item| item.is_string() || catalog::sanitize(item));
                            true
                        } else {
                            false
                        }
                    }
                    _ => false,
                });
                true
            } else {
                value.is_null()
            }
        }
        _ => key.starts_with("modelLock_") && scalar(value),
    });
}

#[cfg(test)]
#[tokio::test]
async fn concurrent_sibling_deletes_across_pools_keep_priorities_contiguous() {
    let dir = tempfile::tempdir().unwrap();
    let first = db::open(dir.path()).await.unwrap();
    let second = db::open(dir.path()).await.unwrap();
    let mut ids = Vec::new();
    for name in ["a", "b", "c", "d", "e"] {
        let row = db::create_provider_connection(
            &first,
            &json!({"provider":"qoder", "authType":"apikey", "name":name}),
        )
        .await
        .unwrap();
        ids.push(row["id"].as_str().unwrap().to_owned());
    }
    let catalog = json!({"provider":"qoder","models":[{"id":"one"}]}).to_string();
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('providerModels','qoder',?)")
        .bind(&catalog)
        .execute(&first)
        .await
        .unwrap();
    let cached = || {
        sqlx::query_scalar::<_, String>("SELECT value FROM kv WHERE scope='providerModels' AND key='qoder'")
            .fetch_optional(&second)
    };
    let refreshes = Some(Extension(Refreshes::default()));
    let pair = |a: usize, b: usize| {
        let left = delete(State(first.clone()), Path(ids[a].clone()), refreshes.clone());
        let right = delete(State(second.clone()), Path(ids[b].clone()), refreshes.clone());
        async move {
            let (left, right) = tokio::join!(left, right);
            [left.status(), right.status()]
        }
    };
    assert_eq!(pair(0, 1).await, [StatusCode::OK; 2]);
    let remaining: Vec<(String, i64)> = sqlx::query_as(
        "SELECT id, priority FROM providerConnections WHERE provider='qoder' ORDER BY priority",
    )
    .fetch_all(&second)
    .await
    .unwrap();
    assert_eq!(
        remaining,
        vec![(ids[2].clone(), 1), (ids[3].clone(), 2), (ids[4].clone(), 3)]
    );
    assert_eq!(cached().await.unwrap().as_ref(), Some(&catalog));
    let mut statuses = pair(2, 2).await;
    statuses.sort_unstable();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::NOT_FOUND]);
    assert_eq!(cached().await.unwrap(), Some(catalog));
    assert_eq!(pair(3, 4).await, [StatusCode::OK; 2]);
    assert_eq!(cached().await.unwrap(), None);
    first.close().await;
    second.close().await;
}

#[cfg(test)]
#[tokio::test]
async fn web_login_lists_public_providers_and_never_deletes_the_reserved_connection() {
    use axum::{body::{Body, to_bytes}, http::Request};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO providerConnections(id,provider,authType,isActive,priority,data,createdAt,updatedAt)
         VALUES ('web-login','grok-web','cookie',1,1,?,'2026-01-01','2026-01-01')",
    )
    .bind(json!({"apiKey":"private-marker"}).to_string())
    .execute(&pool)
    .await
    .unwrap();
    let state = crate::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("auth_token={}", state.issue());
    let app = crate::api::router(state).layer(axum::Extension(crate::api::BoundPort(20128)));
    let request = Request::get("/api/providers/web-login")
        .header("cookie", cookie.as_str())
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(request).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        body["providers"],
        json!(["grok-web", "chatgpt-web", "gemini-web", "muse-web", "deepseek-web", "uc-web"])
    );
    assert!(body.as_object().unwrap().keys().all(|key| matches!(key.as_str(), "providers" | "profiles")));
    if let Some(profiles) = body.get("profiles") {
        assert_eq!(profiles, &json!([]));
    }

    for (path, expected) in [
        ("web-login", StatusCode::OK),
        ("web%2Dlogin", StatusCode::NOT_FOUND),
    ] {
        let request = Request::delete(format!("/api/providers/{path}?provider=grok-web"))
            .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 43210))))
            .header("host", "localhost:20128")
            .header("origin", "http://localhost:20128")
            .header("sec-fetch-site", "same-origin")
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(request).await.unwrap();
        assert_eq!(res.status(), expected, "{path}");
        if expected == StatusCode::OK {
            let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!({"cancelled": false}));
        }
        assert!(db::get_provider_connection_by_id(&pool, "web-login")
            .await
            .unwrap()
            .is_some(), "{path}");
    }
    pool.close().await;
}

#[cfg(test)]
mod tests;
