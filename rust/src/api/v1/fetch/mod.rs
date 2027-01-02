use super::{Failure, Result, auth, chat_core::Cooldown, key_limit_response, model::Catalog};
use crate::open_sse::providers;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::HashSet;

#[path = "../../../../open-sse/handlers/fetch/mod.rs"]
mod core;

const BODY_LIMIT: usize = 64 * 1024;

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(options);
    Router::new()
        .route("/v1/web/fetch", route.clone())
        .route("/api/v1/web/fetch", route)
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
}

async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}

fn canonical(name: &str) -> &str {
    providers::lookup(name).map_or(name, |p| p.id)
}

fn allowed(catalog: &Catalog, list: &[String], name: &str, combo: bool) -> bool {
    list.iter().any(|entry| {
        let entry = entry.trim();
        let is_combo = catalog.reserves_combo_entry(entry);
        if combo {
            is_combo && entry.eq_ignore_ascii_case(name)
        } else {
            !is_combo
                && !entry.contains('/')
                && canonical(entry).eq_ignore_ascii_case(canonical(name))
        }
    })
}

fn js_whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn js_number(raw: &str) -> f64 {
    let s = raw.trim_matches(js_whitespace);
    let radix = match s.as_bytes() {
        [b'0', b'x' | b'X', ..] => Some(16),
        [b'0', b'o' | b'O', ..] => Some(8),
        [b'0', b'b' | b'B', ..] => Some(2),
        _ => None,
    };
    match radix {
        Some(base) if s.as_bytes().get(2) != Some(&b'+') => {
            usize::from_str_radix(&s[2..], base).map_or(f64::NAN, |n| n as f64)
        }
        _ => s.parse::<f64>().unwrap_or(f64::NAN),
    }
}

// Array#join stringifies entries with commas, so booleans and objects become NaN and only one entry can be numeric.
fn coerced_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(_) => f64::NAN,
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s),
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [item] => coerced_number(item),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

fn character_limit(value: &Value) -> usize {
    let limit = match value {
        Value::Null | Value::Bool(false) => 0.0,
        Value::Bool(true) => 1.0,
        value => coerced_number(value),
    };
    // JS checks positivity before slicing; the upstream byte cap still applies.
    if limit > 0.0 { limit as usize } else { usize::MAX }
}

async fn post(
    State(pool): State<SqlitePool>,
    uri: Uri,
    headers: HeaderMap,
    raw: std::result::Result<Bytes, BytesRejection>,
) -> Result<Response> {
    let bytes = match raw {
        Ok(bytes) => bytes,
        Err(e) => return Err(Failure(e.status().as_u16(), "Invalid request body".into())),
    };
    let body: Value =
        serde_json::from_slice(&bytes).map_err(|_| Failure(400, "Invalid JSON body".into()))?;
    let settings = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &settings).await?;
    let name = match &body["provider"] {
        v if v.is_null() || v == "" || v == false || v == 0 => &body["model"],
        v => v,
    }
    .as_str()
    .filter(|s| !s.trim().is_empty() && !s.contains(char::is_control) && !s.contains("://"))
    .ok_or_else(|| Failure(400, "Missing required field: provider (or model)".into()))?;
    let raw = body["url"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Failure(400, "Missing required field: url".into()))?;
    let format = match &body["format"] {
        v if v.is_null() || v == "" => "markdown",
        v => v
            .as_str()
            .filter(|s| matches!(*s, "markdown" | "html" | "text"))
            .ok_or_else(|| Failure(400, "Unsupported fetch format".into()))?,
    };
    let max = character_limit(&body["max_characters"]);
    let input = core::Input {
        url: core::target(raw).await?,
        raw,
        format,
        max,
    };
    let list = match auth::key_access(&pool, key.as_deref()).await? {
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
    let combo = catalog
        .combos
        .get(name)
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty());
    if let Some(list) = list
        && !allowed(&catalog, &list, name, combo.is_some())
    {
        return Err(Failure(403, "API key not allowed for this model".into()));
    }
    let mut names = match combo {
        Some(members) => members.iter().filter_map(Value::as_str).collect::<Vec<_>>(),
        None => vec![name],
    };
    let strategy = settings["comboStrategies"][name]["fallbackStrategy"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or(settings["comboStrategy"].as_str());
    if names.len() > 1 && strategy == Some("round-robin") {
        crate::ModelOps::rotate_combo(name, &mut names, &settings["comboStickyRoundRobinLimit"]);
    }
    let mut first_status = None;
    let mut first_rejection = None;
    let mut last = None;
    for member in names {
        let (attempt, missing) = match core::service(member, format) {
            Ok(service) => fetch(&pool, &settings, &service, &input).await?,
            Err(e) => (Err(e), false),
        };
        if combo.is_none() || attempt.as_ref().is_ok_and(|r| r.status().is_success()) {
            return attempt;
        }
        let status = match &attempt {
            Ok(response) => response.status().as_u16(),
            Err(e) => e.0,
        };
        if !missing && (400..500).contains(&status) && !matches!(status, 401..=404 | 429) {
            first_rejection.get_or_insert(attempt);
            continue;
        }
        let first = *first_status.get_or_insert(status);
        let code = if missing { 503 } else { first };
        let status = StatusCode::from_u16(code).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
        last = Some(match attempt {
            Ok(mut response) => {
                // The member's Retry-After header is not a combo deadline.
                response.headers_mut().remove(axum::http::header::RETRY_AFTER);
                *response.status_mut() = status;
                response
            }
            Err(Failure(_, message)) => {
                (status, Json(serde_json::json!({"error":{"message":message}}))).into_response()
            }
        });
    }
    if let Some(rejection) = first_rejection {
        return rejection;
    }
    last.ok_or_else(|| Failure(400, "Invalid fetch combo".into()))
}

// Outer errors stop the combo; the flag distinguishes missing credentials from a request 400.
async fn fetch(
    pool: &SqlitePool,
    settings: &Value,
    service: &core::Service,
    input: &core::Input<'_>,
) -> Result<(Result<Response>, bool)> {
    let id = service.id;
    let lock = format!("webfetch:{id}");
    let mut skip = HashSet::new();
    let mut last = None;
    loop {
        let mut retry = None;
        let account = match auth::select_chat(pool, id, &lock, &skip, settings, &mut retry).await {
            Ok(account) => account,
            Err(Failure(404 | 503, _)) if retry.is_none() && skip.is_empty() => {
                let error = Failure(400, format!("No credentials for provider: {id}"));
                return Ok((Err(error), true));
            }
            Err(e @ Failure(404 | 503, _)) => {
                if let Some(until) = retry {
                    let response = super::unavailable_response(pool, id, &lock, id, last, until).await?;
                    return Ok((Ok(response), false));
                }
                return Ok((Err(last.unwrap_or(e)), false));
            }
            Err(e) => return Err(e),
        };
        let current = |row: &Value| {
            row["id"] == account.id.as_str()
                && row["provider"] == id
                && row["isActive"] == true
                && auth::same_account(&account.data, row)
        };
        let Some(mut row) = crate::db::get_provider_connection_by_id(pool, &account.id)
            .await?
            .filter(current)
        else {
            skip.insert(account.id);
            continue;
        };
        if row["authType"] == "oauth" {
            let refreshed = super::chat::refresh_account(pool, &row, false).await?;
            let Some(latest) = crate::db::get_provider_connection_by_id(pool, &account.id)
                .await?
                .filter(|v| current(v) && auth::same_account(refreshed.as_ref().unwrap_or(&row), v))
            else {
                skip.insert(account.id);
                continue;
            };
            row = latest;
        }
        if row["providerSpecificData"].is_null() {
            row["providerSpecificData"] = serde_json::json!({});
        } else if !row["providerSpecificData"].is_object() {
            return Err(Failure(503, "Invalid provider configuration".into()));
        }
        let proxy = match crate::lib::oauth::RefreshError::saved_proxy(pool, &row, id).await {
            Ok(proxy) => proxy,
            Err(_) => return Ok((Err(Failure(503, "Fetch transport unavailable".into())), false)),
        };
        match service.run(input, &row, proxy.as_deref()).await {
            Ok(Ok(value)) => {
                auth::update_state(pool, &account, &lock, None).await?;
                let response = ([("access-control-allow-origin", "*")], Json(value)).into_response();
                return Ok((Ok(response), false));
            }
            // Client setup failed before dispatch; skip this provider without locking the account.
            Err(e @ Failure(503, _)) => return Ok((Err(e), false)),
            Err(e) => return Err(e),
            Ok(Err(e)) => {
                let policy = match e.0 {
                    401..=404 => Cooldown::Fixed(120),
                    429 => Cooldown::Backoff,
                    500..=599 => Cooldown::Fixed(30),
                    _ => return Ok((Err(e), false)),
                };
                auth::update_state(pool, &account, &lock, Some((policy, Some(e.0)))).await?;
                skip.insert(account.id);
                last = Some(e);
            }
        }
    }
}
