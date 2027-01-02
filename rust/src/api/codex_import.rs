use super::oauth::BoundSession;
use crate::api::auto_options;
use crate::lib::{auth::AuthState, oauth::Sessions};
use axum::{
    Extension, Json, Router,
    extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;

const MAX_TOKEN: usize = 8192;
const MAX_LABEL: usize = 512;
const DEFAULT_NAME: &str = "ChatGPT Access Token";

pub(super) fn router() -> Router<AuthState> {
    Router::new()
        .route("/api/oauth/codex/import-token", auto_options!(post(import_token)))
        .route("/api/oauth/codex/bulk-import", auto_options!(post(bulk_import)).layer(axum::extract::DefaultBodyLimit::max(super::oauth::BULK_IMPORT_BYTES)))
        .layer(Extension(Arc::new(Sessions::default())))
}

const MAX_RESULT_ROWS: usize = 100;

async fn bulk_import(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    request: axum::extract::Request,
) -> Result<Response, Response> {
    BoundSession::bind(&sessions, &auth, request.headers())?;
    let bad = |message| error(StatusCode::BAD_REQUEST, message);
    let body = super::oauth::bulk_payload(request).await?;
    let accounts: &[Value] = match &body {
        Value::Array(items) => items,
        Value::Object(map) => match map.get("accounts") {
            Some(Value::Array(items)) => items,
            _ => std::slice::from_ref(&body),
        },
        _ => return Err(bad("No accounts provided")),
    };
    if accounts.is_empty() {
        return Err(bad("No accounts provided"));
    }
    // Bound response amplification even for arrays of tiny invalid items.
    if accounts.len() > MAX_RESULT_ROWS { return Err(bad("Too many accounts")); }
    let mut results = Vec::with_capacity(accounts.len());
    let mut success = 0usize;
    for (index, item) in accounts.iter().enumerate() {
        match import_account(&auth, item).await {
            Ok(id) => {
                success += 1;
                results.push(json!({"index":index,"ok":true,"id":id}));
            }
            Err(message) => results.push(json!({"index":index,"ok":false,"error":message})),
        }
    }
    let result = json!({"success":success,"failed":accounts.len()-success,"results":results});
    Ok(([(CACHE_CONTROL, "no-store")], Json(result)).into_response())
}

async fn import_account(auth: &AuthState, item: &Value) -> Result<String, &'static str> {
    use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};

    if !item.is_object() {
        return Err("Item is not an object");
    }
    let now = Utc::now();
    // Only copy explicit fields; never derive identity or routing from token claims.
    let mut data = json!({
        "provider":"codex", "authType":"oauth", "allowOverwrite":false,
        "testStatus":"untested", "lastRefreshAt":now.to_rfc3339_opts(SecondsFormat::Millis, true)
    });
    for key in ["accessToken", "refreshToken", "idToken"] {
        if item[key].is_null() && key != "accessToken" {
            continue;
        }
        let token = item[key].as_str().map(str::trim).filter(|s| !s.is_empty())
            .ok_or(if key == "accessToken" { "Missing accessToken" } else { "Invalid credential" })?;
        if token.len() > MAX_TOKEN || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Invalid credential");
        }
        data[key] = json!(token);
    }
    for key in ["name", "email"] {
        if item[key].is_null() {
            continue;
        }
        let label = item[key].as_str().ok_or("Invalid account label")?.trim();
        if label.is_empty() {
            continue;
        }
        if label.len() > MAX_LABEL || label.chars().any(char::is_control)
            || ["accessToken", "refreshToken", "idToken"].iter()
                .any(|&field| data[field].as_str().is_some_and(|token| label.contains(token)))
        {
            return Err("Invalid account label");
        }
        data[key] = json!(label);
    }
    let extra = &item["providerSpecificData"];
    if !extra.is_null() && !extra.is_object() { return Err("Invalid provider metadata"); }
    for field in ["chatgptAccountId", "chatgptPlanType"] {
        if extra[field].is_null() { continue; }
        let label = extra[field].as_str().ok_or("Invalid account metadata")?.trim();
        if label.is_empty() { continue; }
        if label.len() > MAX_LABEL || !label.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || ["accessToken", "refreshToken", "idToken"].iter()
                .any(|&key| data[key].as_str().is_some_and(|token| label.contains(token)))
        { return Err("Invalid account metadata"); }
        data["providerSpecificData"][field] = json!(label);
    }
    if !item["isActive"].is_null() {
        data["isActive"] = json!(item["isActive"].as_bool().ok_or("Invalid isActive")?);
    }
    let expiry = if !item["expiresAt"].is_null() {
        let text = item["expiresAt"].as_str().ok_or("Invalid expiresAt")?;
        Some(DateTime::parse_from_rfc3339(text).map_err(|_| "Invalid expiresAt")?.with_timezone(&Utc))
    } else if !item["expiresIn"].is_null() {
        let seconds = item["expiresIn"].as_i64().filter(|&n| n > 0).ok_or("Invalid expiresIn")?;
        data["expiresIn"] = json!(seconds);
        Some(TimeDelta::try_seconds(seconds).and_then(|d| now.checked_add_signed(d))
            .ok_or("Invalid expiresIn")?)
    } else {
        None
    };
    if let Some(expiry) = expiry {
        data["expiresAt"] = json!(expiry.to_rfc3339_opts(SecondsFormat::Millis, true));
    }
    let saved = save_import(auth, &data).await?;
    saved["id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
        .ok_or("Codex account import failed")
}

async fn save_import(auth: &AuthState, data: &Value) -> Result<Value, &'static str> {
    crate::db::import_codex_connection(&auth.pool, data)
        .await
        .map_err(|_| "Codex account import failed")
}

fn same_origin(headers: &HeaderMap) -> bool {
    let mut sites = headers.get_all("sec-fetch-site").iter();
    let site = sites.next();
    if sites.next().is_some() || site.is_some_and(|s| s != "same-origin") {
        return false;
    }
    let mut origins = headers.get_all("origin").iter();
    let Some(origin) = origins.next() else {
        return !headers.contains_key("referer") || site.is_some();
    };
    let mut hosts = headers.get_all("host").iter();
    let Some(host) = hosts.next().and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if hosts.next().is_some() || origins.next().is_some() || host.is_empty() {
        return false;
    }
    // Only browser fetch metadata can attest to the scheme behind a TLS proxy.
    let Ok(origin) = origin.to_str() else { return false };
    origin.strip_prefix("http://").is_some_and(|h| h.eq_ignore_ascii_case(host))
        || (site.is_some() && origin.strip_prefix("https://").is_some_and(|h| h.eq_ignore_ascii_case(host)))
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, [(CACHE_CONTROL, "no-store")], Json(json!({"error":message}))).into_response()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    access_token: Option<Value>,
    name: Option<String>,
}

// Display hints only: never use unsigned claims for routing, deduplication or authorization.
fn display_hints(token: &str) -> Option<Value> {
    use base64::{Engine, engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD}};
    let mut parts = token.split('.');
    parts.next().filter(|s| !s.is_empty())?;
    let raw = parts.next()?;
    parts.next().filter(|s| !s.is_empty())?;
    if parts.next().is_some() { return None; }
    let bytes = URL_SAFE_NO_PAD.decode(raw).or_else(|_| URL_SAFE.decode(raw)).ok()?;
    let payload: Value = serde_json::from_slice(&bytes).ok()?;
    let auth = &payload["https://api.openai.com/auth"];
    let label = |v: &Value| v.as_str().filter(|s| !s.is_empty() && s.len() <= MAX_LABEL
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))).map(str::to_owned);
    let email = [&payload["https://api.openai.com/profile"]["email"], &payload["email"], &payload["preferred_username"]]
        .into_iter().filter_map(Value::as_str).find(|s| s.len() <= MAX_LABEL && s.split_once('@').is_some_and(|(local, domain)|
            !local.is_empty() && !domain.is_empty() && !domain.contains('@') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+' | b'@'))));
    Some(json!({"email":email, "workspace":label(&auth["chatgpt_account_id"]), "plan":label(&auth["chatgpt_plan_type"])}))
}

async fn import_token(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
    body: Result<Json<Input>, JsonRejection>,
) -> Result<Response, Response> {
    BoundSession::bind(&sessions, &auth, &headers)?;
    if !same_origin(&headers) {
        return Err(error(StatusCode::FORBIDDEN, "Forbidden"));
    }
    let bad = |message| error(StatusCode::BAD_REQUEST, message);
    let Json(input) = body.map_err(|_| bad("Invalid request body"))?;
    let token = input.access_token.as_ref().and_then(Value::as_str).map(str::trim)
        .filter(|s| !s.is_empty()).ok_or_else(|| bad("Access token is required"))?;
    if token.len() > MAX_TOKEN || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(bad("Invalid credential"));
    }
    let name = input.name.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_NAME);
    if name.len() > MAX_LABEL || name.chars().any(char::is_control) || name.contains(token) {
        return Err(bad("Invalid name"));
    }
    // Unverified JWT claims must not select an upstream workspace or identify an account.
    let data = json!({
        "provider":"codex", "authType":"access_token", "accessToken":token,
        "name":name, "email":null, "providerSpecificData":{"authMethod":"access_token"},
        "testStatus":"untested", "allowOverwrite":false
    });
    let failed = || error(StatusCode::INTERNAL_SERVER_ERROR, "Codex access token import failed");
    let saved = save_import(&auth, &data).await.map_err(|_| failed())?;
    let id = saved["id"].as_str().filter(|s| !s.is_empty()).ok_or_else(failed)?;
    let name = saved["name"].as_str().filter(|label| {
        !["accessToken", "refreshToken", "idToken", "apiKey"].iter().any(|&key| {
            saved[key].as_str().is_some_and(|secret| !secret.is_empty() && label.contains(secret))
        })
    });
    let hints = display_hints(token).unwrap_or(Value::Null);
    let result = json!({"success":true, "connection":{
        "id":id, "provider":"codex", "email":hints["email"], "name":name,
        "workspace":hints["workspace"], "plan":hints["plan"]
    }});
    Ok(([(CACHE_CONTROL, "no-store")], Json(result)).into_response())
}
