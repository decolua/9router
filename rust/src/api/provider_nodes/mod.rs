mod validate;

use super::{failure, response};
use crate::api::auto_options;
use crate::proxy::Peer;
use axum::{
    Extension, Router,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{Map, Value, json};
use sqlx::{Row, SqlitePool, sqlite::SqliteRow};
use url::{Host, Url};
use uuid::Uuid;

const OPENAI: &str = "openai-compatible";
const ANTHROPIC: &str = "anthropic-compatible";
const EMBEDDING: &str = "custom-embedding";
const MISSING: &str = "Provider node not found";
const SELECT: &str = "SELECT id,type,name,data,createdAt,updatedAt FROM providerNodes";

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/provider-nodes", auto_options!(get(list).post(create)))
        .route("/api/provider-nodes/validate", auto_options!(post(validate::validate)))
        .route("/api/provider-nodes/{id}", auto_options!(put(update).delete(delete)))
}

fn bad(message: &str) -> Response {
    failure(StatusCode::BAD_REQUEST, message)
}

fn failed(operation: &str) -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        &format!("Failed to {operation}"),
    )
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn allowed_url(raw: &str, local: bool) -> bool {
    if raw.contains(['?', '#', '@', '\\'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || !raw
            .split_once("://")
            .is_some_and(|(_, rest)| !rest.starts_with('/'))
    {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.port() == Some(0) || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host() else {
        return false;
    };
    let loopback = match &host {
        Host::Domain(name) => name.trim_end_matches('.') == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    if loopback {
        return local && matches!(url.scheme(), "http" | "https");
    }
    if url.scheme() != "https" {
        return false;
    }
    match host {
        Host::Domain(name) => {
            let name = name.trim_end_matches('.');
            name.contains('.')
                && ![".internal", ".local", ".localhost"]
                    .iter()
                    .any(|s| name.ends_with(*s))
        }
        Host::Ipv4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !matches!(
                    (a, b, c),
                    (0 | 224..=255, _, _)
                        | (100, 64..=127, _)
                        | (192, 0, 0)
                        | (192, 88, 99)
                        | (198, 18 | 19, _)
                )
                && ip.octets() != [168, 63, 129, 16]
        }
        Host::Ipv6(ip) => {
            let [a, b, ..] = ip.segments();
            matches!(a, 0x2000..=0x3fff)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn fields<'a>(
    body: &'a Value,
    kind: &str,
    creating: bool,
    local: bool,
) -> Result<(&'a str, Value), Response> {
    let name = text(&body["name"]).ok_or_else(|| bad("Name is required"))?;
    let prefix = text(&body["prefix"]).ok_or_else(|| bad("Prefix is required"))?;
    let mut data = json!({"prefix":prefix});
    match kind {
        OPENAI => {
            if !matches!(body["apiType"].as_str(), Some("chat" | "responses")) {
                return Err(bad("Invalid OpenAI compatible API type"));
            }
            data["apiType"] = body["apiType"].clone();
        }
        ANTHROPIC | EMBEDDING => {}
        _ => return Err(bad("Invalid provider node type")),
    }
    let base = if creating && (body["baseUrl"].is_null() || body["baseUrl"] == "") {
        if kind == ANTHROPIC {
            "https://api.anthropic.com/v1"
        } else {
            "https://api.openai.com/v1"
        }
    } else {
        text(&body["baseUrl"]).ok_or_else(|| bad("Base URL is required"))?
    };
    if !allowed_url(base, local) {
        return Err(bad("URL not allowed"));
    }
    data["baseUrl"] = json!(normalize_base(base, kind));
    Ok((name, data))
}

fn normalize_base<'a>(base: &'a str, kind: &str) -> &'a str {
    let endpoint = match kind {
        ANTHROPIC => "/messages",
        EMBEDDING => "/embeddings",
        _ => return base,
    };
    let base = base.strip_suffix('/').unwrap_or(base);
    if base
        .split_once("://")
        .is_some_and(|(_, host_path)| host_path.contains('/'))
    {
        return base.strip_suffix(endpoint).unwrap_or(base);
    }
    base
}

fn public_node(row: SqliteRow) -> Result<Value, sqlx::Error> {
    let raw: &str = row.try_get("data")?;
    let data: Map<String, Value> =
        serde_json::from_str(raw).map_err(|e| sqlx::Error::Decode(Box::new(e)))?;
    let mut node = json!({});
    for key in ["id", "type", "name", "createdAt", "updatedAt"] {
        node[key] = json!(row.try_get::<Option<String>, _>(key)?);
    }
    for key in ["prefix", "apiType", "baseUrl"] {
        if let Some(value) = data.get(key).and_then(Value::as_str) {
            if key != "baseUrl" || allowed_url(value, true) {
                node[key] = json!(value);
            }
        }
    }
    Ok(node)
}

async fn list(State(pool): State<SqlitePool>) -> Response {
    let rows = sqlx::query(SELECT)
        .try_map(public_node)
        .fetch_all(&pool)
        .await;
    match rows {
        Ok(nodes) => response(StatusCode::OK, json!({"nodes":nodes})),
        Err(_) => failed("fetch provider nodes"),
    }
}

async fn create(
    State(pool): State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    bytes: Bytes,
) -> Result<Response, Response> {
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| bad("Invalid request body"))?;
    let kind = match &body["type"] {
        Value::Null => OPENAI,
        Value::String(s) if s.is_empty() => OPENAI,
        Value::String(s) => s.as_str(),
        _ => return Err(bad("Invalid provider node type")),
    };
    let (name, data) = fields(&body, kind, true, peer.local)?;
    let uuid = Uuid::new_v4();
    let id = match data["apiType"].as_str() {
        Some(api) => format!("{kind}-{api}-{uuid}"),
        None => format!("{kind}-{uuid}"),
    };
    let stamp = now();
    sqlx::query(
        "INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(kind)
    .bind(name)
    .bind(data.to_string())
    .bind(&stamp)
    .bind(&stamp)
    .execute(&pool)
    .await
    .map_err(|_| failed("create provider node"))?;
    let mut node = data;
    node["id"] = json!(id);
    node["type"] = json!(kind);
    node["name"] = json!(name);
    node["createdAt"] = json!(stamp);
    node["updatedAt"] = json!(stamp);
    Ok(response(StatusCode::CREATED, json!({"node":node})))
}

fn check_node_id(id: &str, kind: &str) -> Result<(), Response> {
    if !matches!(kind, OPENAI | ANTHROPIC | EMBEDDING)
        || !id.starts_with(&format!("{kind}-"))
    {
        return Err(bad("Invalid provider node type"));
    }
    Ok(())
}

async fn check_connections(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    mut expected: Vec<String>,
) -> Result<(), Response> {
    expected.sort_unstable();
    if expected.iter().any(|s| s.trim().is_empty())
        || expected.windows(2).any(|w| w[0] == w[1])
    {
        return Err(bad("Invalid connectionIds"));
    }
    let actual = sqlx::query_scalar::<_, Option<String>>(
        "SELECT id FROM providerConnections WHERE provider=? ORDER BY id COLLATE BINARY LIMIT ?",
    )
    .bind(id)
    .bind(expected.len() as i64 + 1)
    .fetch_all(conn)
    .await
    .map_err(|_| failed("check provider connections"))?;
    if !actual.iter().map(Option::as_ref).eq(expected.iter().map(Some)) {
        return Err(failure(StatusCode::CONFLICT, "Provider connections have changed"));
    }
    Ok(())
}

async fn update(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    Extension(peer): Extension<Peer>,
    bytes: Bytes,
) -> Result<Response, Response> {
    let mut body: Value = serde_json::from_slice(&bytes).map_err(|_| bad("Invalid request body"))?;
    let fail = |_| failed("update provider node");
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(fail)?;
    let (kind, raw, updated_at) = sqlx::query_as::<_, (String, String, Option<String>)>(
        "SELECT type,data,updatedAt FROM providerNodes WHERE id=?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(fail)?
    .ok_or_else(|| failure(StatusCode::NOT_FOUND, MISSING))?;
    check_node_id(&id, &kind)?;
    if let Some(expected) = body.get("updatedAt") {
        if !expected.is_string() && !expected.is_null() {
            return Err(bad("Invalid updatedAt"));
        }
        if expected.as_str() != updated_at.as_deref() {
            return Err(failure(StatusCode::CONFLICT, "Provider node has changed"));
        }
    }
    if let Some(ids) = body.get_mut("connectionIds") {
        let expected = serde_json::from_value(ids.take()).map_err(|_| bad("Invalid connectionIds"))?;
        check_connections(&mut tx, &id, expected).await?;
    }
    let previous: Value = serde_json::from_str(&raw).map_err(|_| failed("update provider node"))?;
    let (name, mut data) = fields(&body, &kind, false, peer.local)?;
    let destination = |value: &Value| Url::parse(text(value)?.trim_end_matches('/')).ok();
    let old = destination(&previous["baseUrl"]);
    let unchanged = old.is_some()
        && old == destination(&body["baseUrl"])
        && previous["baseUrl"].as_str().is_some_and(|url| allowed_url(url, peer.local));
    // Normalize legacy versioned Messages URLs without stripping arbitrary base paths on rename.
    let versioned_messages = kind == ANTHROPIC && old.as_ref().is_some_and(|url| {
        url.path().strip_suffix("/messages")
            .and_then(|path| path.rsplit('/').next())
            .and_then(|part| part.strip_prefix('v'))
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
    });
    if unchanged && versioned_messages {
        sqlx::query(
            "UPDATE providerConnections SET data=json_set(data,'$.providerSpecificData.baseUrl',?)
             WHERE provider=? AND json_extract(data,'$.providerSpecificData.baseUrl')=?",
        )
        .bind(data["baseUrl"].as_str())
        .bind(&id)
        .bind(previous["baseUrl"].as_str())
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    } else if unchanged {
        data["baseUrl"] = previous["baseUrl"].clone();
    }
    // Keep the version increasing across same-millisecond writes and clock rollback.
    let mut next = Utc::now();
    if let Some(last) = updated_at.as_deref().and_then(|s| DateTime::parse_from_rfc3339(s).ok()) {
        let minimum = last.with_timezone(&Utc)
            .checked_add_signed(Duration::milliseconds(1))
            .ok_or_else(|| failed("update provider node"))?;
        next = next.max(minimum);
    }
    let stamp = next.to_rfc3339_opts(SecondsFormat::Millis, true);
    sqlx::query("UPDATE providerNodes SET name=?,data=json_patch(data,?),updatedAt=? WHERE id=?")
        .bind(name)
        .bind(data.to_string())
        .bind(&stamp)
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    // A rename must not redirect credentials from a connection-specific destination.
    if unchanged || (old.is_some() && old == destination(&data["baseUrl"])) {
        if let Some(patch) = data.as_object_mut() {
            patch.remove("baseUrl");
        }
    }
    // JSON Merge Patch removes stale OpenAI metadata from other node types.
    if kind != OPENAI {
        data["apiType"] = Value::Null;
    }
    data["nodeName"] = json!(name);
    // Merge only node metadata; never rewrite credentials from a dashboard payload.
    sqlx::query(
        "UPDATE providerConnections SET data=json_patch(data,?),updatedAt=? WHERE provider=?",
    )
    .bind(json!({"providerSpecificData":data}).to_string())
    .bind(&stamp)
    .bind(&id)
    .execute(&mut *tx)
    .await
    .map_err(fail)?;
    let node = sqlx::query(&format!("{SELECT} WHERE id=?"))
        .bind(&id)
        .try_map(public_node)
        .fetch_one(&mut *tx)
        .await
        .map_err(fail)?;
    tx.commit().await.map_err(fail)?;
    Ok(response(StatusCode::OK, json!({"node":node})))
}

async fn delete(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    refreshes: Option<Extension<super::models::Refreshes>>,
    bytes: Bytes,
) -> Result<Response, Response> {
    // Only a bodyless request uses the legacy unconditional delete.
    let condition = if bytes.is_empty() {
        None
    } else {
        use serde::Deserialize;

        // An omitted list skips the check; explicit null must never do so.
        fn ids<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<String>>, D::Error> {
            Vec::<String>::deserialize(d).map(Some)
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Condition {
            updated_at: String,
            #[serde(default, deserialize_with = "ids")]
            connection_ids: Option<Vec<String>>,
        }
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return Err(bad("Invalid request body"));
        }
        let body: Condition =
            serde_json::from_slice(&bytes).map_err(|_| bad("Invalid request body"))?;
        if body.updated_at.trim().is_empty() {
            return Err(bad("Invalid updatedAt"));
        }
        Some(body)
    };
    let fail = |_| failed("delete provider node");
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(fail)?;
    let (kind, updated_at) = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT type,updatedAt FROM providerNodes WHERE id=?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(fail)?
    .ok_or_else(|| failure(StatusCode::NOT_FOUND, MISSING))?;
    check_node_id(&id, &kind)?;
    if let Some(body) = condition {
        if updated_at.as_ref() != Some(&body.updated_at) {
            return Err(failure(StatusCode::CONFLICT, "Provider node has changed"));
        }
        if let Some(expected) = body.connection_ids {
            check_connections(&mut tx, &id, expected).await?;
        }
    }
    for statement in [
        "DELETE FROM kv WHERE scope='providerModels' AND key=?",
        "DELETE FROM providerConnections WHERE provider=?",
    ] {
        sqlx::query(statement)
            .bind(&id)
            .execute(&mut *tx)
            .await
            .map_err(fail)?;
    }
    let deleted = sqlx::query(
        "DELETE FROM providerNodes WHERE id=?1 AND updatedAt IS ?2
         AND NOT EXISTS (SELECT 1 FROM providerConnections WHERE provider=?1)",
    )
    .bind(&id)
    .bind(updated_at.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(fail)?;
    if deleted.rows_affected() != 1 {
        return Err(failure(StatusCode::CONFLICT, "Provider node has changed"));
    }
    sqlx::query("DELETE FROM kv WHERE scope='customModels' AND instr(key, ? || '|')=1")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    tx.commit().await.map_err(fail)?;
    if let Some(Extension(refreshes)) = refreshes {
        refreshes.forget_if_unused(&pool, &id).await;
    }
    Ok(response(StatusCode::OK, json!({"success":true})))
}
