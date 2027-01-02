use super::{failure, response};
use axum::{
    body::Bytes,
    extract::{RawQuery, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

const DISABLED: &str = "disabledModels";
const CUSTOM: &str = "customModels";
const DEFAULT_TYPE: &str = "llm";
const CAPS: [&str; 2] = ["vision", "reasoning"];
const STT_TRANSPORT: &str = "gemini-live";
const UPSTREAM_LIMIT: usize = 256;
const REQUIRED: &str = "providerAlias and id required";

fn param(query: &RawQuery, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.0.as_deref().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
        .filter(|s| !s.is_empty())
}

fn field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body[key].as_str().filter(|s| !s.is_empty())
}

fn parse(bytes: Bytes) -> Option<Value> {
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(|v| !v.is_null())
}

fn failed(message: &str) -> Response {
    failure(StatusCode::INTERNAL_SERVER_ERROR, message)
}

async fn rows(pool: &SqlitePool, scope: &str) -> Result<Vec<(String, String)>, sqlx::Error> {
    sqlx::query_as("SELECT key,value FROM kv WHERE scope=? ORDER BY key")
        .bind(scope)
        .fetch_all(pool)
        .await
}

// Reserve the writer before reading so simultaneous edits cannot overwrite each other.
async fn edit(
    pool: &SqlitePool,
    scope: &str,
    key: &str,
    change: impl FnOnce(Option<Value>) -> Option<Value>,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE scope=? AND key=?")
        .bind(scope)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?;
    let added = raw.is_none();
    let current = raw.map(|s| serde_json::from_str(&s).unwrap_or(Value::Null));
    if let Some(next) = change(current) {
        sqlx::query(
            "INSERT INTO kv(scope,key,value) VALUES(?,?,?) \
             ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
        )
        .bind(scope)
        .bind(key)
        .bind(next.to_string())
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query("DELETE FROM kv WHERE scope=? AND key=?")
            .bind(scope)
            .bind(key)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(added)
}

pub(super) async fn disabled(State(pool): State<SqlitePool>, query: RawQuery) -> Response {
    let Ok(rows) = rows(&pool, DISABLED).await else {
        return failed("Failed to fetch disabled models");
    };
    let mut all = Map::new();
    for (key, raw) in rows {
        if key != "__proto__" {
            all.insert(
                key,
                serde_json::from_str(&raw).unwrap_or_else(|_| json!([])),
            );
        }
    }
    if let Some(provider) = param(&query, "providerAlias") {
        let ids = all.remove(&provider).filter(Value::is_array);
        return response(
            StatusCode::OK,
            json!({"ids":ids.unwrap_or_else(|| json!([]))}),
        );
    }
    response(StatusCode::OK, json!({"disabled":all}))
}

fn ids(current: Option<Value>) -> Vec<Value> {
    match current {
        Some(Value::Array(values)) => values,
        _ => Vec::new(),
    }
}

fn success(result: Result<bool, sqlx::Error>, message: &str) -> Response {
    match result {
        Ok(_) => response(StatusCode::OK, json!({"success":true})),
        Err(_) => failed(message),
    }
}

pub(super) async fn disable(State(pool): State<SqlitePool>, bytes: Bytes) -> Response {
    const ERROR: &str = "Failed to disable models";
    let Some(body) = parse(bytes) else {
        return failed(ERROR);
    };
    let (Some(provider), Some(add)) = (field(&body, "providerAlias"), body["ids"].as_array())
    else {
        return failure(StatusCode::BAD_REQUEST, "providerAlias and ids[] required");
    };
    let result = edit(&pool, DISABLED, provider, |current| {
        let mut values = ids(current);
        values.extend_from_slice(add);
        let mut seen = HashSet::new();
        values.retain(|v| v.is_object() || v.is_array() || seen.insert(v.clone()));
        Some(Value::Array(values))
    })
    .await;
    success(result, ERROR)
}

pub(super) async fn enable(State(pool): State<SqlitePool>, query: RawQuery) -> Response {
    let Some(provider) = param(&query, "providerAlias") else {
        return failure(StatusCode::BAD_REQUEST, "providerAlias required");
    };
    let id = param(&query, "id");
    let result = edit(&pool, DISABLED, &provider, |current| {
        let remove = id.as_deref()?;
        let mut values = ids(current);
        values.retain(|v| v.as_str() != Some(remove));
        (!values.is_empty()).then_some(Value::Array(values))
    })
    .await;
    success(result, "Failed to enable models")
}

pub(super) async fn custom(State(pool): State<SqlitePool>) -> Response {
    let Ok(rows) = rows(&pool, CUSTOM).await else {
        return failed("Failed to fetch custom models");
    };
    let models: Vec<Value> = rows
        .into_iter()
        .filter(|(key, _)| key != "__proto__")
        .map(|(_, raw)| serde_json::from_str(&raw).unwrap_or(Value::Null))
        .collect();
    response(StatusCode::OK, json!({"models":models}))
}

fn custom_key(provider: &str, id: &str, kind: &str) -> String {
    format!("{provider}|{id}|{kind}")
}

fn update_fields(model: &mut Value, body: &Value, kind: &str) {
    if let Some(name) = field(body, "name") {
        model["name"] = json!(name);
    }
    let mut caps = Map::new();
    for key in CAPS {
        if let Some(flag) = body["caps"][key].as_bool() {
            caps.insert(key.into(), Value::Bool(flag));
        }
    }
    if !caps.is_empty() {
        model["caps"] = Value::Object(caps);
    }
    if kind == "stt" && field(body, "transport").map(str::trim) == Some(STT_TRANSPORT) {
        model["transport"] = json!(STT_TRANSPORT);
    }
    if let Some(id) = field(body, "upstreamModelId").map(str::trim) {
        if !id.is_empty()
            && id.encode_utf16().count() <= UPSTREAM_LIMIT
            && !id.contains(['\r', '\n', '\0'])
        {
            model["upstreamModelId"] = json!(id);
        }
    }
}

pub(super) async fn save(State(pool): State<SqlitePool>, bytes: Bytes) -> Response {
    const ERROR: &str = "Failed to add custom model";
    let Some(body) = parse(bytes) else {
        return failed(ERROR);
    };
    let (Some(provider), Some(id)) = (field(&body, "providerAlias"), field(&body, "id")) else {
        return failure(StatusCode::BAD_REQUEST, REQUIRED);
    };
    let kind = field(&body, "type").unwrap_or(DEFAULT_TYPE);
    let key = custom_key(provider, id, kind);
    let result = edit(&pool, CUSTOM, &key, |current| {
        let mut model = current
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({"providerAlias":provider,"id":id,"type":kind,"name":id}));
        update_fields(&mut model, &body, kind);
        Some(model)
    })
    .await;
    match result {
        Ok(added) => response(StatusCode::OK, json!({"success":true,"added":added})),
        Err(_) => failed(ERROR),
    }
}

pub(super) async fn remove(State(pool): State<SqlitePool>, query: RawQuery) -> Response {
    let (Some(provider), Some(id)) = (param(&query, "providerAlias"), param(&query, "id")) else {
        return failure(StatusCode::BAD_REQUEST, REQUIRED);
    };
    let kind = param(&query, "type");
    let key = custom_key(&provider, &id, kind.as_deref().unwrap_or(DEFAULT_TYPE));
    success(
        edit(&pool, CUSTOM, &key, |_| None).await,
        "Failed to delete custom model",
    )
}
