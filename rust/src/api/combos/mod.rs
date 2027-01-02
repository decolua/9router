pub(super) mod presets;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection, SqlitePool, sqlite::SqliteRow};
use uuid::Uuid;

const INVALID: &str = "Name can only contain letters, numbers, -, _ and .";
const DUPLICATE: &str = "Combo name already exists";
const MISSING: &str = "Combo not found";

fn response(status: StatusCode, data: Value) -> Response {
    (status, Json(data)).into_response()
}

fn failure(status: StatusCode, message: &str) -> Response {
    response(status, json!({"error":message}))
}

fn combo(row: SqliteRow) -> sqlx::Result<Value> {
    let raw: &str = row.try_get("models")?;
    let models = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!([]));
    let mut value = json!({
        "id": row.try_get::<&str, _>("id")?,
        "name": row.try_get::<&str, _>("name")?,
        "kind": row.try_get::<Option<&str>, _>("kind")?,
        "models": models,
        "createdAt": row.try_get::<&str, _>("createdAt")?,
        "updatedAt": row.try_get::<&str, _>("updatedAt")?,
    });
    // V2 tool metadata is read-only and does not control model routing.
    match row.try_get::<Option<&str>, _>("tools") {
        Err(sqlx::Error::ColumnNotFound(_)) => return Ok(value),
        tools => value["tools"] = match tools? {
            Some(raw) => serde_json::from_str(raw).unwrap_or_else(|_| Value::from(raw)),
            None => Value::Null,
        },
    }
    value["maxTools"] = json!(row.try_get::<Option<i64>, _>("maxTools")?);
    value["isActive"] = json!(row.try_get::<Option<bool>, _>("isActive")?);
    Ok(value)
}

async fn by_id(conn: &mut SqliteConnection, id: &str) -> sqlx::Result<Option<Value>> {
    sqlx::query("SELECT * FROM combos WHERE id=?")
        .bind(id)
        .try_map(combo)
        .fetch_optional(conn)
        .await
}

pub(super) async fn list(State(pool): State<SqlitePool>) -> Response {
    match sqlx::query("SELECT * FROM combos ORDER BY createdAt ASC,rowid ASC")
        .try_map(combo)
        .fetch_all(&pool)
        .await
    {
        Ok(combos) => response(StatusCode::OK, json!({"combos":combos})),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to fetch combos"),
    }
}

pub(super) async fn detail(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Response {
    let result = async {
        let mut conn = pool.acquire().await?;
        by_id(&mut conn, &id).await
    }
    .await;
    match result {
        Ok(Some(value)) => response(StatusCode::OK, value),
        Ok(None) => failure(StatusCode::NOT_FOUND, MISSING),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to fetch combo"),
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}

fn falsy(value: &Value) -> bool {
    value.is_null() || value == false || value == "" || value.as_f64() == Some(0.0)
}

pub(super) async fn create(State(pool): State<SqlitePool>, bytes: Bytes) -> Response {
    save(&pool, None, bytes).await
}

pub(super) async fn update(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    save(&pool, Some(&id), bytes).await
}

async fn save(pool: &SqlitePool, id: Option<&str>, bytes: Bytes) -> Response {
    let failed = || {
        let message = if id.is_some() {
            "Failed to update combo"
        } else {
            "Failed to create combo"
        };
        failure(StatusCode::INTERNAL_SERVER_ERROR, message)
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failed();
    };
    if body.is_null() {
        return failed();
    }
    if id.is_none() && falsy(&body["name"]) {
        return failure(StatusCode::BAD_REQUEST, "Name is required");
    }
    if !falsy(&body["name"]) && !body["name"].as_str().is_some_and(valid_name) {
        return failure(StatusCode::BAD_REQUEST, INVALID);
    }
    persist(pool, id, body).await.unwrap_or_else(|_| failed())
}

async fn persist(pool: &SqlitePool, id: Option<&str>, body: Value) -> sqlx::Result<Response> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if !falsy(&body["name"]) {
        let existing = sqlx::query_scalar::<_, String>("SELECT id FROM combos WHERE name=?")
            .bind(body["name"].as_str())
            .fetch_optional(&mut *tx)
            .await?;
        if existing.is_some() && existing.as_deref() != id {
            return Ok(failure(StatusCode::BAD_REQUEST, DUPLICATE));
        }
    }
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut previous = None;
    let (status, value) = if let Some(id) = id {
        let Some(mut merged) = by_id(&mut tx, id).await? else {
            return Ok(failure(StatusCode::NOT_FOUND, MISSING));
        };
        previous = merged["name"].as_str().map(str::to_owned);
        if let (Some(fields), Value::Object(mut patch)) = (merged.as_object_mut(), body) {
            if fields.contains_key("tools") {
                for key in ["tools", "maxTools", "isActive"] {
                    patch.remove(key);
                }
            }
            fields.extend(patch);
        }
        merged["updatedAt"] = json!(now);
        sqlx::query("UPDATE combos SET name=?,kind=?,models=?,updatedAt=? WHERE id=?")
            .bind(merged["name"].as_str())
            .bind(kind(&merged["kind"])?)
            .bind(stored_members(&merged).to_string())
            .bind(merged["updatedAt"].as_str())
            .bind(id)
            .execute(&mut *tx)
            .await?;
        (StatusCode::OK, merged)
    } else {
        let value = insert(&mut tx, &body, &now).await?;
        (StatusCode::CREATED, value)
    };
    tx.commit().await?;
    if let Some(old) = previous {
        crate::ModelOps::reset_combo_rotation(&old);
        if let Some(name) = value["name"].as_str().filter(|&name| name != old) {
            crate::ModelOps::reset_combo_rotation(name);
        }
    }
    Ok(response(status, value))
}

async fn insert(conn: &mut SqliteConnection, body: &Value, now: &str) -> sqlx::Result<Value> {
    let id = Uuid::new_v4().to_string();
    let kind = if falsy(&body["kind"]) {
        None
    } else {
        kind(&body["kind"])?
    };
    let models = stored_members(body);
    sqlx::query("INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) VALUES(?,?,?,?,?,?) RETURNING *")
        .bind(&id)
        .bind(body["name"].as_str())
        .bind(kind)
        .bind(models.to_string())
        .bind(now)
        .bind(now)
        .try_map(combo)
        .fetch_one(conn)
        .await
}

fn stored_members(body: &Value) -> std::borrow::Cow<'_, Value> {
    if falsy(&body["models"]) {
        std::borrow::Cow::Owned(json!([]))
    } else {
        std::borrow::Cow::Borrowed(&body["models"])
    }
}

fn kind(value: &Value) -> sqlx::Result<Option<&str>> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text)),
        _ => Err(sqlx::Error::InvalidArgument("Invalid combo kind".into())),
    }
}

pub(super) async fn delete(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Response {
    match sqlx::query_scalar::<_, String>("DELETE FROM combos WHERE id=? RETURNING name")
        .bind(id)
        .fetch_optional(&pool)
        .await
    {
        Ok(None) => failure(StatusCode::NOT_FOUND, MISSING),
        Ok(Some(name)) => {
            crate::ModelOps::reset_combo_rotation(&name);
            response(StatusCode::OK, json!({"success":true}))
        }
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to delete combo"),
    }
}
