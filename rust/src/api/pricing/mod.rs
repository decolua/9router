use crate::api::auto_options;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{RawQuery, State},
    http::StatusCode,
};
use serde_json::{Map, Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

use crate::open_sse::config::default_pricing;

const CACHE_TTL: Duration = Duration::from_secs(5);
const FIELDS: &[&str] = &["input", "output", "cached", "reasoning", "cache_creation"];

type Object = Map<String, Value>;
type Cache = Arc<Mutex<Option<(Instant, Value)>>>;
type Failure = (StatusCode, Json<Value>);
type Reply = Result<Json<Value>, Failure>;

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/pricing", auto_options!(get(list).patch(update).delete(reset)))
        .layer(Extension(Cache::default()))
}

fn failed(message: &str) -> Failure {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"error":message})),
    )
}

// Object.entries also enumerates array indices.
fn entries(value: Value) -> Option<Object> {
    match value {
        Value::Object(map) => Some(map),
        Value::Array(items) => Some(
            items
                .into_iter()
                .enumerate()
                .map(|(i, item)| (i.to_string(), item))
                .collect(),
        ),
        _ => None,
    }
}

fn validate(body: Value) -> Result<Vec<(String, Object)>, String> {
    let mut changes = Vec::new();
    for (provider, models) in entries(body).ok_or("Invalid pricing data format")? {
        let models =
            entries(models).ok_or_else(|| format!("Invalid pricing for provider: {provider}"))?;
        for (model, rate) in &models {
            let fields = entries(rate.clone())
                .ok_or_else(|| format!("Invalid pricing for model: {provider}/{model}"))?;
            for (key, value) in fields {
                if !FIELDS.contains(&key.as_str()) {
                    return Err(format!(
                        "Invalid pricing field: {key} for {provider}/{model}"
                    ));
                }
                if !value.as_f64().is_some_and(|n| n >= 0.0) {
                    return Err(format!(
                        "Invalid pricing value for {key} in {provider}/{model}: must be non-negative number"
                    ));
                }
            }
        }
        changes.push((provider, models));
    }
    Ok(changes)
}

async fn overrides(conn: &mut SqliteConnection) -> sqlx::Result<Object> {
    let rows =
        sqlx::query_as::<_, (String, String)>("SELECT key,value FROM kv WHERE scope='pricing'")
            .fetch_all(conn)
            .await?;
    Ok(rows
        .into_iter()
        .map(|(key, raw)| (key, serde_json::from_str(&raw).unwrap_or(Value::Null)))
        .collect())
}

fn merged(user: Object) -> Value {
    let mut prices = default_pricing().clone();
    for (provider, models) in user {
        let target = &mut prices[&provider];
        if target.is_null() {
            *target = json!({});
        }
        for (model, rate) in entries(models).unwrap_or_default() {
            if let Some(fields) = target[&model].as_object_mut() {
                fields.extend(entries(rate).unwrap_or_default());
            } else {
                target[&model] = rate;
            }
        }
    }
    normalize_rates(&mut prices);
    prices
}

// JSON.stringify omits the decimal point for integral prices, including nested tiers.
fn normalize_rates(value: &mut Value) {
    const MAX_SAFE_INTEGER: f64 = ((1_u64 << 53) - 1) as f64;
    match value {
        Value::Object(fields) => fields.values_mut().for_each(normalize_rates),
        Value::Array(items) => items.iter_mut().for_each(normalize_rates),
        Value::Number(number) if number.is_f64() => {
            if let Some(n) = number.as_f64()
                && n.fract() == 0.0
                && (0.0..=MAX_SAFE_INTEGER).contains(&n)
            {
                *value = Value::from(n as u64);
            }
        }
        _ => {}
    }
}

async fn list(State(pool): State<SqlitePool>, Extension(cache): Extension<Cache>) -> Reply {
    let mut cached = cache.lock().await;
    if let Some((at, value)) = cached.as_ref() {
        if at.elapsed() < CACHE_TTL {
            return Ok(Json(value.clone()));
        }
    }
    let error = |_| failed("Failed to fetch pricing");
    let mut conn = pool.acquire().await.map_err(error)?;
    let prices = merged(overrides(&mut conn).await.map_err(error)?);
    *cached = Some((Instant::now(), prices.clone()));
    Ok(Json(prices))
}

enum Change {
    Patch(Vec<(String, Object)>),
    Reset(Option<String>, Option<String>),
}

async fn save(conn: &mut SqliteConnection, key: &str, models: &Value) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO kv(scope,key,value) VALUES('pricing',?,?) \
         ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    )
    .bind(key)
    .bind(models.to_string())
    .execute(conn)
    .await?;
    Ok(())
}

async fn apply(pool: &SqlitePool, change: Change) -> sqlx::Result<Object> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut user = overrides(&mut tx).await?;
    match change {
        Change::Patch(changes) => {
            for (provider, models) in changes {
                let current = user.entry(provider.clone()).or_insert(Value::Null);
                let mut next = entries(current.take()).unwrap_or_default();
                // Replace each supplied model, not individual fields of its old override.
                next.extend(models);
                *current = Value::Object(next);
                save(&mut tx, &provider, current).await?;
            }
        }
        Change::Reset(Some(provider), model) => {
            let mut models = user
                .shift_remove(&provider)
                .and_then(entries)
                .unwrap_or_default();
            if let Some(model) = model {
                models.shift_remove(&model);
            } else {
                models.clear();
            }
            if models.is_empty() {
                sqlx::query("DELETE FROM kv WHERE scope='pricing' AND key=?")
                    .bind(provider)
                    .execute(&mut *tx)
                    .await?;
            } else {
                let value = Value::Object(models);
                save(&mut tx, &provider, &value).await?;
                user.insert(provider, value);
            }
        }
        Change::Reset(None, _) => {
            sqlx::query("DELETE FROM kv WHERE scope='pricing'")
                .execute(&mut *tx)
                .await?;
            user.clear();
        }
    }
    tx.commit().await?;
    Ok(user)
}

async fn update(
    State(pool): State<SqlitePool>,
    Extension(cache): Extension<Cache>,
    bytes: Bytes,
) -> Reply {
    let message = "Failed to update pricing";
    let body = serde_json::from_slice(&bytes).map_err(|_| failed(message))?;
    let changes =
        validate(body).map_err(|error| (StatusCode::BAD_REQUEST, Json(json!({"error":error}))))?;
    let mut cached = cache.lock().await;
    *cached = None;
    let user = apply(&pool, Change::Patch(changes))
        .await
        .map_err(|_| failed(message))?;
    let mut prices = Value::Object(user);
    normalize_rates(&mut prices);
    Ok(Json(prices))
}

async fn reset(
    State(pool): State<SqlitePool>,
    Extension(cache): Extension<Cache>,
    RawQuery(query): RawQuery,
) -> Reply {
    let param = |key: &str| {
        url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
            .filter(|value| !value.is_empty())
    };
    let change = Change::Reset(param("provider"), param("model"));
    let mut cached = cache.lock().await;
    *cached = None;
    let user = apply(&pool, change)
        .await
        .map_err(|_| failed("Failed to reset pricing"))?;
    let prices = merged(user);
    *cached = Some((Instant::now(), prices.clone()));
    Ok(Json(prices))
}
