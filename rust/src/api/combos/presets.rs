mod cursor;

use super::{failure, insert, response, valid_name};
use crate::open_sse::providers;
use axum::{
    body::Bytes,
    extract::{RawQuery, State},
    http::StatusCode,
    response::Response,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

const CLAUDE_DEFAULTS: &[(&str, &str)] = &[
    ("fable", "claude-fable-5"),
    ("opus", "claude-opus-5"),
    ("sonnet", "claude-sonnet-5"),
    ("haiku", "claude-haiku-4-5-20251001"),
    ("default", "claude-sonnet-5"),
    ("opusplan", "claude-opus-5"),
];

pub(in crate::api::dashboard) async fn preview(
    State(pool): State<SqlitePool>,
    RawQuery(query): RawQuery,
) -> Response {
    let source = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "source")
        .map(|(_, value)| value);
    handle(&pool, source.as_deref(), false).await
}

pub(in crate::api::dashboard) async fn create(
    State(pool): State<SqlitePool>,
    bytes: Bytes,
) -> Response {
    let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
    handle(&pool, body["source"].as_str(), true).await
}

async fn handle(pool: &SqlitePool, source: Option<&str>, create: bool) -> Response {
    let (source, alias, extras) = match source {
        Some("cursor") => ("cursor", "cu", &[][..]),
        Some("claude") => ("claude", "cc", CLAUDE_DEFAULTS),
        _ => {
            return failure(
                StatusCode::BAD_REQUEST,
                "source must be 'cursor' or 'claude'",
            );
        }
    };
    let failed = || {
        let message = if create {
            "Failed to create combo presets"
        } else {
            "Failed to preview combo presets"
        };
        failure(StatusCode::INTERNAL_SERVER_ERROR, message)
    };
    let Ok(names) =
        sqlx::query_scalar::<_, String>("SELECT name FROM combos ORDER BY createdAt ASC")
            .fetch_all(pool)
            .await
    else {
        return failed();
    };
    let existing: HashSet<_> = names.into_iter().collect();
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut created = Vec::new();
    let mut skipped = Vec::new();
    let live = if source == "cursor" {
        cursor::live(pool).await
    } else {
        None
    };
    let registry = providers::models(alias).filter(|_| live.is_none());
    let models = live
        .iter()
        .flat_map(|ids| ids.iter().map(String::as_str))
        .chain(registry.into_iter().flatten().map(|model| model.id))
        .map(|id| (id, id));
    for (name, target) in models.chain(extras.iter().copied()) {
        if !valid_name(name) || !seen.insert(name) {
            continue;
        }
        let exists = existing.contains(name);
        let item = json!({"name":name,"models":[format!("{alias}/{target}")],"exists":exists});
        if exists {
            skipped.push(name);
        }
        if !create {
            items.push(item);
        } else if !exists {
            let Ok(mut conn) = pool.acquire().await else {
                return failed();
            };
            let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            match insert(&mut conn, &item, &now).await {
                Ok(combo) => created.push(combo),
                Err(_) => return failed(),
            }
        }
    }
    let body = if create {
        json!({"source":source,"created":created,"skipped":skipped,
            "createdCount":created.len(),"skippedCount":skipped.len()})
    } else {
        json!({"source":source,"items":items,
            "toCreate":items.len()-skipped.len(),"toSkip":skipped.len()})
    };
    response(StatusCode::OK, body)
}
