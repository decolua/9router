use super::{failure, response};
use axum::{
    body::Bytes,
    extract::{RawQuery, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;

const SCOPE: &str = "modelAliases";

pub(super) async fn list(State(pool): State<SqlitePool>) -> Response {
    let rows = sqlx::query_as::<_, (String, String)>("SELECT key, value FROM kv WHERE scope = ?")
        .bind(SCOPE)
        .fetch_all(&pool)
        .await;
    let Ok(rows) = rows else {
        return failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to fetch aliases");
    };
    let mut aliases = Map::new();
    for (key, raw) in rows {
        // Node builds an ordinary object, where __proto__ is not an own property.
        if key != "__proto__" {
            aliases.insert(key, serde_json::from_str(&raw).unwrap_or(Value::Null));
        }
    }
    response(StatusCode::OK, json!({"aliases": aliases}))
}

fn missing(value: &Value) -> bool {
    value.is_null() || value == false || value.as_f64() == Some(0.0)
        || value.as_str().is_some_and(|s| s.trim().is_empty())
}

pub(super) async fn update(State(pool): State<SqlitePool>, bytes: Bytes) -> Response {
    let failed = || failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to update alias");
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failed();
    };
    if body.is_null() {
        return failed();
    }
    let (alias, model) = (&body["alias"], &body["model"]);
    if missing(alias) || missing(model) {
        return failure(StatusCode::BAD_REQUEST, "Model and alias required");
    }
    let query = sqlx::query(
        "INSERT INTO kv(scope,key,value) VALUES(?,?,?) \
         ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    )
    .bind(SCOPE);
    // Bind JS numbers as doubles so SQLite applies its own TEXT affinity.
    let query = match alias {
        Value::String(key) => query.bind(key.as_str()),
        Value::Number(number) => query.bind(number.as_f64()),
        _ => return failed(),
    };
    let result = query.bind(model.to_string()).execute(&pool).await;
    match result {
        Ok(_) => response(
            StatusCode::OK,
            json!({"success": true, "model": model, "alias": alias}),
        ),
        Err(_) => failed(),
    }
}

pub(super) async fn delete(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    let query = raw.as_deref().unwrap_or_default();
    let alias = url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == "alias")
        .map(|(_, value)| value.into_owned());
    let Some(alias) = alias.filter(|s| !s.is_empty()) else {
        return failure(StatusCode::BAD_REQUEST, "Alias required");
    };
    match sqlx::query("DELETE FROM kv WHERE scope = ? AND key = ?")
        .bind(SCOPE)
        .bind(alias)
        .execute(&pool)
        .await
    {
        Ok(_) => response(StatusCode::OK, json!({"success": true})),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to delete alias"),
    }
}
