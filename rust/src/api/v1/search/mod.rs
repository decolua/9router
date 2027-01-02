use super::{Failure, Result, auth, chat, chat_core::Cooldown, key_limit_response, model};
use crate::open_sse::providers;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

#[path = "../../../../open-sse/handlers/search/mod.rs"]
mod core;

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(options);
    Router::new()
        .route("/v1/search", route.clone())
        .route("/api/v1/search", route)
}
async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}
fn response(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        [("access-control-allow-origin", "*")],
        Json(value),
    )
        .into_response()
}
fn error(err: core::SearchError) -> Response {
    let status = err.status;
    let message = err.message.into_owned();
    let mut res = response(
        status,
        json!({"error":{"message":&message,"code":status}}),
    );
    res.extensions_mut().insert(SearchMessage(message));
    res
}

#[derive(Clone)]
struct SearchMessage(String);
#[derive(Clone)]
struct ResponseReceived;

fn received_error(err: core::SearchError) -> Response {
    let mut res = error(err);
    res.extensions_mut().insert(ResponseReceived);
    res
}

fn unavailable(
    id: &str,
    status: u16,
    message: &str,
    until: chrono::DateTime<chrono::Utc>,
) -> Response {
    let ms = (until - chrono::Utc::now()).num_milliseconds().max(0);
    let seconds = (ms + 999) / 1000;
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
    let message = format!("[{id}] {message} (reset after {})", parts.join(" "));
    let mut res = response(status, json!({"error":{"message":message}}));
    res.headers_mut()
        .insert(http::header::RETRY_AFTER, seconds.max(1).into());
    res.extensions_mut().insert(SearchMessage(message));
    res
}
fn canonical(name: &str) -> &str {
    providers::lookup(name).map_or(name, |p| p.id)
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
    let mut body: Value =
        serde_json::from_slice(&bytes).map_err(|_| Failure(400, "Invalid JSON body".into()))?;
    let settings = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &settings).await?;
    // Match JS trim before option decoding; keep interior control checks in core.
    if let Some(Value::String(query)) = body.get_mut("query") {
        let trimmed = query.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
        if trimmed.is_empty() {
            body["query"] = Value::Null;
        } else if trimmed.len() != query.len() {
            *query = trimmed.to_owned();
        }
    }
    // JS defaults or omits these optional parameters when falsy.
    for field in ["max_results", "search_type", "country", "language", "time_range"] {
        if let Some(value) = body.get_mut(field) {
            if *value == false || *value == "" || value.as_f64() == Some(0.0) {
                *value = Value::Null;
            }
        }
    }
    let provider = &body["provider"];
    let name = if provider.is_null() || provider == false || provider == "" || provider.as_f64() == Some(0.0) {
        &body["model"]
    } else {
        provider
    };
    let missing_provider = || Failure(400, "Missing required field: provider (or model)".into());
    let name = name.as_str().filter(|s| !s.is_empty()).ok_or_else(missing_provider)?;
    if !body["query"].is_string() {
        return Err(Failure(400, "Missing required field: query".into()));
    }
    if name.trim().is_empty() || name.contains("://") || name.chars().any(char::is_control) {
        return Err(missing_provider());
    }
    let catalog = model::Catalog::load(&pool).await?;
    let combo = catalog
        .combos
        .get(name)
        .and_then(Value::as_array)
        .filter(|list| !name.contains('/') && !list.is_empty());
    match auth::key_access(&pool, key.as_deref()).await? {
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
            if !list.iter().any(|entry| {
                if catalog.reserves_combo_entry(entry) {
                    return combo.is_some() && entry.eq_ignore_ascii_case(name);
                }
                combo.is_none()
                    && !entry.contains('/')
                    && canonical(entry).eq_ignore_ascii_case(canonical(name))
            }) {
                return Err(Failure(
                    403,
                    format!(r#"This API key is not allowed to use model "{name}""#),
                ));
            }
        }
        auth::KeyAccess::Allowed(None) => {}
    }
    let input = match core::Input::parse(body) {
        Ok(input) => input,
        Err(e) if e.message.starts_with("Missing required field") => {
            return Err(Failure(e.status, e.message.into_owned()));
        }
        Err(e) => return Ok(error(e)),
    };
    let name = input.requested();
    let mut members = if let Some(list) = combo {
        list.iter().filter_map(Value::as_str).collect::<Vec<_>>()
    } else {
        vec![name]
    };
    if combo.is_some()
        && settings["comboStrategies"][name]["fallbackStrategy"]
            .as_str()
            .or(settings["comboStrategy"].as_str())
            == Some("round-robin")
    {
        crate::ModelOps::rotate_combo(name, &mut members, &settings["comboStickyRoundRobinLimit"]);
    }
    let mut first_rejection = None;
    let mut first_status = None;
    let mut last_message = None;
    for member in members {
        let attempt = single(&pool, &settings, &input, member, key.as_deref(), uri.path()).await;
        let received = attempt
            .as_ref()
            .is_ok_and(|v| v.extensions().get::<ResponseReceived>().is_some());
        if combo.is_none()
            || received
            || attempt.as_ref().is_ok_and(|v| v.status().is_success())
        {
            return attempt;
        }
        let (status, message) = match &attempt {
            Ok(res) => (
                res.status().as_u16(),
                res.extensions().get::<SearchMessage>().map(|m| m.0.clone()),
            ),
            Err(Failure(code, message)) => (*code, Some(message.clone())),
        };
        first_status.get_or_insert(status);
        let missing = message
            .as_deref()
            .is_some_and(|m| m.starts_with("No credentials for provider:"));
        if !missing && (400..500).contains(&status) && cooldown(status).is_none() {
            first_rejection.get_or_insert(attempt);
        }
        last_message = message;
    }
    if let Some(rejection) = first_rejection {
        return rejection;
    }
    let Some(mut status) = first_status else {
        return Err(Failure(400, "Invalid combo".into()));
    };
    let message = last_message.unwrap_or_else(|| "All combo models unavailable".into());
    if message.starts_with("No credentials for provider:") {
        status = 503;
    }
    // Node reads retryAfter from JSON only, not the member's Retry-After header.
    Ok(response(status, json!({"error":{"message":message}})))
}
fn cooldown(status: u16) -> Option<Cooldown> {
    match status {
        401..=404 => Some(Cooldown::Fixed(120)),
        429 => Some(Cooldown::Backoff),
        500..=599 => Some(Cooldown::Fixed(30)),
        _ => None,
    }
}
async fn locked_status(pool: &SqlitePool, owner: &str, model: &str) -> Result<Option<u16>> {
    let rows = sqlx::query_as::<_, (Option<String>, Option<String>, Option<String>)>(
        "SELECT CAST(json_extract(data, ?) AS TEXT),
                CAST(json_extract(data, '$.modelLock___all') AS TEXT),
                CAST(json_extract(data, '$.errorCode') AS TEXT)
         FROM providerConnections WHERE provider=? AND isActive=1
         ORDER BY COALESCE(priority,999),rowid",
    )
    .bind(format!("$.modelLock_{model}"))
    .bind(owner)
    .fetch_all(pool)
    .await?;
    let now = chrono::Utc::now();
    // Node takes the code from the first locked account, not the earliest expiry.
    for (local, global, code) in rows {
        if [local, global]
            .into_iter()
            .flatten()
            .filter_map(|stamp| chrono::DateTime::parse_from_rfc3339(&stamp).ok())
            .any(|until| until > now)
        {
            return Ok(code
                .and_then(|value| value.trim().parse::<u16>().ok())
                .filter(|status| (400..=599).contains(status)));
        }
    }
    Ok(None)
}
async fn single(
    pool: &SqlitePool,
    settings: &Value,
    input: &core::Input,
    member: &str,
    key: Option<&str>,
    endpoint: &str,
) -> Result<Response> {
    let id = providers::lookup(member)
        .ok_or_else(|| Failure(400, format!("Unknown provider: {member}")))?
        .id;
    if !core::supports(id) {
        return Err(Failure(
            400,
            format!("Provider {id} does not support web search"),
        ));
    }
    let selection = if id == "kimi" {
        auth::Selection::Search {
            eligible: |row| core::moonshot_key(row).is_some(),
        }
    } else {
        auth::Selection::Default
    };
    let lock = format!("websearch:{id}");
    let mut skip = HashSet::new();
    let mut last: Option<Failure> = None;
    let mut owner = id;
    loop {
        let mut retry = None;
        let mut lock_status = None;
        let account = if id == "searxng" {
            auth::Account {
                id: "noauth".into(),
                data: json!({"providerSpecificData": {}}),
            }
        } else {
            match auth::select_with_status(
                pool, owner, &lock, &skip, settings, &mut retry, selection, &mut lock_status,
            ).await {
                Ok(a) => a,
                Err(Failure(404, _)) if owner == "ollama-search" => {
                    owner = "ollama";
                    continue;
                }
                Err(Failure(404, _)) => {
                    return Err(last.unwrap_or_else(|| {
                        Failure(400, format!("No credentials for provider: {id}"))
                    }));
                }
                Err(e @ Failure(503, _)) => {
                    if let Some(until) = retry {
                        let (status, message) = match &last {
                            Some(err) => (err.0, err.1.as_str()),
                            None if id == "kimi" => (lock_status.unwrap_or(e.0), "Unavailable"),
                            None => {
                                let status =
                                    locked_status(pool, owner, &lock).await?.unwrap_or(e.0);
                                (status, "Unavailable")
                            }
                        };
                        return Ok(unavailable(id, status, message, until));
                    }
                    return Err(last.unwrap_or(e));
                }
                Err(e) => return Err(e),
            }
        };
        let mut account = account;
        if id != "searxng" {
            let current = async |expected: &Value| -> Result<Value> {
                let now = chrono::Utc::now();
                crate::db::get_provider_connection_by_id(pool, &account.id)
                    .await?
                    .filter(|v| {
                        v["provider"] == owner
                            && v["isActive"] == true
                            && auth::same_account(expected, v)
                            && (id != "kimi" || core::moonshot_key(v).is_some())
                            && [&v[&format!("modelLock_{lock}")], &v["modelLock___all"]]
                                .into_iter()
                                .filter_map(Value::as_str)
                                .filter_map(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                                .all(|until| until <= now)
                    })
                    .ok_or_else(|| Failure(503, "Provider connection unavailable".into()))
            };
            let ready = async {
                let row = current(&account.data).await?;
                if row["authType"] != "oauth" {
                    return Ok(row);
                }
                let updated = chat::refresh_account(pool, &row, false).await?;
                current(updated.as_ref().unwrap_or(&row)).await
            }
            .await;
            account.data = match ready {
                Ok(row) => row,
                // A changed connection is safe to skip only before dispatch.
                Err(e @ Failure(503, _)) => {
                    skip.insert(account.id);
                    last.get_or_insert(e);
                    continue;
                }
                Err(e) => return Err(e),
            };
        }
        if account.data["providerSpecificData"].is_null() {
            account.data["providerSpecificData"] = json!({});
        } else if !account.data["providerSpecificData"].is_object() {
            return Err(Failure(503, "Invalid provider configuration".into()));
        }
        let proxy = match crate::lib::oauth::RefreshError::saved_proxy(pool, &account.data, owner).await {
            Ok(proxy) => proxy,
            Err(_) => {
                let failure = Failure(503, "Search transport unavailable".into());
                if id == "searxng" {
                    return Err(failure);
                }
                skip.insert(account.id);
                last.get_or_insert(failure);
                continue;
            }
        };
        match core::run(input, id, &account.data, proxy.as_deref()).await {
            Ok((result, output)) => {
                if auth::update_state(pool, &account, &lock, None)
                    .await
                    .is_err()
                {
                    tracing::warn!("Search account state update failed");
                }
                // Preserve quota accounting for limited keys; ordinary search returns usage inline only.
                if let Some(api_key)=key {
                    let limited=sqlx::query("SELECT * FROM apiKeys WHERE key=? AND isActive=1").bind(api_key).fetch_optional(pool).await;
                    let metered=match limited {
                        Ok(Some(row))=>{
                            use sqlx::Row;
                            crate::db::key_text(&row,"limitType").map_or(true,|kind|kind.is_some_and(|s|!s.is_empty()))
                                || row.try_get::<i64,_>("tokenLimit").is_ok_and(|limit|limit>0)
                        }
                        _=>true,
                    };
                    if metered {
                        let total = result["usage"]["llm_tokens"].as_u64().unwrap_or_default();
                        let model = result["answer"]["model"].as_str().unwrap_or(id);
                        let entry = json!({"provider":id,"model":model,"connectionId":account.id,"apiKey":key,"endpoint":endpoint,"status":"success","tokens":{"prompt_tokens":total.saturating_sub(output),"completion_tokens":output,"total_tokens":total}});
                        if crate::db::save_request_usage(pool, &entry).await.is_err() {
                            tracing::error!("Search usage write failed");
                        }
                    }
                }
                return Ok(response(200, result));
            }
            Err(e) => {
                let received = e.received;
                let status = e.status;
                if id == "searxng" {
                    return Ok(if received { received_error(e) } else { error(e) });
                }
                if received {
                    if let Some(policy) = cooldown(status)
                        && auth::update_state(pool, &account, &lock, Some((policy, Some(status))))
                            .await
                            .is_err()
                    {
                        tracing::warn!("Search account state update failed");
                    }
                    return Ok(received_error(e));
                }
                let Some(policy) = cooldown(status) else {
                    return Ok(error(e));
                };
                auth::update_state(pool, &account, &lock, Some((policy, Some(status)))).await?;
                skip.insert(account.id);
                last = Some(Failure(status, e.message.into_owned()));
            }
        }
    }
}
