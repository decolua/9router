use super::{failure, response};
use crate::open_sse::lib::{NetworkPolicy, client, proxy_for, valid_label};
use crate::api::auto_options;
use axum::{
    Router,
    body::Bytes,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    response::Response,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use url::Url;
use uuid::Uuid;

const MASK: &str = "********";
const SELECT: &str = "SELECT id,isActive,testStatus,data,createdAt,updatedAt FROM proxyPools";
// Only the provider assignment counts for display; legacy references still block deletion.
const USAGE: &str = "SELECT json_extract(data,'$.providerSpecificData.proxyPoolId'),count(*)
    FROM providerConnections WHERE json_type(data,'$.providerSpecificData.proxyPoolId')='text'
    GROUP BY 1";
const LINKS: &str = "SELECT DISTINCT id, trim(value, char(9,10,11,12,13,32)) AS poolId FROM (
    SELECT c.id, j.value FROM providerConnections c, json_each(c.data,'$.providerSpecificData') j
    WHERE j.key IN ('proxyPoolId','connectionProxyPoolId') AND j.type='text'
    UNION ALL SELECT c.id, j.value FROM providerConnections c,
    json_each(c.data,'$.providerSpecificData.proxyPoolIds') j WHERE j.type='text')";
type Pool = (String, Option<i64>, Option<String>, String, String, String);
type Reply = Result<Response, Response>;

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/proxy-pools", auto_options!(get(list).post(create)))
        .route(
            "/api/proxy-pools/{id}",
            auto_options!(get(detail).put(update).delete(delete)),
        )
        .route("/api/proxy-pools/{id}/test", auto_options!(post(check_pool)))
        .route(
            "/api/proxy-pools/cloudflare-deploy",
            auto_options!(post(check_cloudflare)),
        )
        .route(
            "/api/proxy-pools/deno-deploy",
            auto_options!(post(check_deno)),
        )
        .route(
            "/api/proxy-pools/netlify-deploy",
            auto_options!(post(check_netlify)),
        )
        .route(
            "/api/proxy-pools/vercel-deploy",
            auto_options!(post(check_vercel)),
        )
}

fn failed(action: &str) -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        &format!("Failed to {action} proxy pool"),
    )
}

fn bad(message: &str) -> Response {
    failure(StatusCode::BAD_REQUEST, message)
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default().trim()
}

fn valid_url(raw: &str) -> bool {
    if raw.contains(['\\', '#'])
        || raw.contains(MASK)
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let Ok(target) = Url::parse(PROXY_TARGET) else {
        return false;
    };
    let policy = NetworkPolicy {
        proxy: Some(raw),
        ..Default::default()
    };
    (raw.starts_with("https://") || raw.starts_with("http://") || !raw.contains("://") && raw.rsplit_once(':').is_some_and(|(host, port)| !host.contains(['{', '}', '@']) && port.parse::<u16>().is_ok()))
        && matches!(proxy_for(&target, &policy), Ok(Some(_)))
}

fn visible_url(raw: &str) -> &str {
    if valid_url(raw)
        && !raw.contains(['@', '?'])
        && raw
            .split_once("://")
            .is_some_and(|(_, rest)| !rest.strip_suffix('/').unwrap_or(rest).contains('/'))
    {
        raw
    } else {
        MASK
    }
}

fn valid_bypass(value: &str) -> bool {
    !value.contains(['@', '\\', '?', '#', '/', '=']) && !value.contains(char::is_control)
}

fn pool_type(value: &Value) -> &'static str {
    match value.as_str() {
        Some("vercel") => "vercel",
        Some("cloudflare") => "cloudflare",
        Some("deno") => "deno",
        Some("netlify") => "netlify",
        _ => "http",
    }
}

fn validate_config(data: &Value) -> Result<Option<Url>, Response> {
    let raw = text(&data["proxyUrl"]);
    if !valid_bypass(text(&data["noProxy"])) {
        return Err(bad("Invalid noProxy"));
    }
    if ["strictProxy", "isActive"]
        .iter()
        .any(|key| !data[*key].is_null() && !data[*key].is_boolean())
        || !(data["noProxy"].is_null() || data["noProxy"].is_string())
        || !(data["type"].is_null() || data["type"] == pool_type(&data["type"]))
    {
        return Err(bad("Invalid proxy settings"));
    }
    let kind = pool_type(&data["type"]);
    if kind != "http" {
        return relay::endpoint_shape(kind, raw).map(Some);
    }
    if !valid_url(raw) {
        return Err(bad("Invalid proxy URL"));
    }
    Ok(None)
}

mod relay {
    use super::{bad, relay_blocked, Response, Url};
    use crate::open_sse::lib::public_proxy_host;

    const NETLIFY_PATH: &str = "/.netlify/functions/relay";

    fn setting_and_shape(kind: &str) -> Result<(&'static str, &'static str, &'static str), Response> {
        Ok(match kind {
            "vercel" => ("ROUTER_VERCEL_RELAY_PROBE_URL", ".vercel.app", "/"),
            "cloudflare" => ("ROUTER_CLOUDFLARE_RELAY_PROBE_URL", ".workers.dev", "/"),
            "deno" => ("ROUTER_DENO_RELAY_PROBE_URL", ".deno.net", "/"),
            "netlify" => ("ROUTER_NETLIFY_RELAY_PROBE_URL", ".netlify.app", NETLIFY_PATH),
            _ => return Err(relay_blocked()),
        })
    }

    // Structural validation only — any already-saved relay pool (created by the operator-approved
    // deploy flow, or migrated from an older install) must stay testable without re-matching the
    // deploy-time approval env var on every health check.
    pub(super) fn endpoint_shape(kind: &str, raw: &str) -> Result<Url, Response> {
        let (_, suffix, path) = setting_and_shape(kind)?;
        let invalid = || bad("Invalid relay URL");
        let url = Url::parse(raw).map_err(|_| invalid())?;
        let host = url.domain().ok_or_else(invalid)?;
        if !public_proxy_host(&url) || !host.ends_with(suffix) || host.len() > 253
            || url.scheme() != "https" || url.path() != path
        {
            return Err(invalid());
        }
        // Reject credentials, ports, encoded paths, query strings and parser normalization.
        let canonical = format!("https://{host}{path}");
        if raw != canonical && !(path == "/" && canonical.strip_suffix('/') == Some(raw)) {
            return Err(invalid());
        }
        Ok(url)
    }

    // Only the operator can authorize an exact health-check URL for a brand-new deploy, never a
    // whole tenant domain — used solely by the deploy-relay flow (creating new infrastructure).
    pub(super) fn approved_endpoint(kind: &str, raw: &str) -> Result<Url, Response> {
        let (setting, ..) = setting_and_shape(kind)?;
        let url = endpoint_shape(kind, raw)?;
        if !std::env::var(setting).is_ok_and(|value| value == raw) {
            return Err(relay_blocked());
        }
        Ok(url)
    }
}

fn normalize(
    bytes: &[u8],
    data: &mut Value,
    active: &mut bool,
    create: bool,
) -> Result<(), Response> {
    let body: Value = serde_json::from_slice(bytes).map_err(|_| bad("Invalid request body"))?;
    if !body.is_object() {
        return Err(bad("Invalid request body"));
    }
    if body.get("strictProxy").is_some_and(|v| !v.is_boolean()) {
        return Err(bad("Invalid proxy settings"));
    }
    // Never reinterpret a stored relay endpoint as a CONNECT proxy.
    if !create && pool_type(&data["type"]) != "http"
        && body.get("type").is_some_and(|kind| pool_type(kind) == "http")
        && (body.get("proxyUrl").is_none() || text(&body["proxyUrl"]) == MASK
            || text(&body["proxyUrl"]) == text(&data["proxyUrl"]))
    {
        return Err(bad("A new HTTPS CONNECT proxy URL is required"));
    }
    if create || body.get("name").is_some() {
        let name = text(&body["name"]);
        if name.is_empty() {
            return Err(bad("Name is required"));
        }
        if name.contains('@') || name.contains("://") || name.contains(char::is_control) {
            return Err(bad("Invalid name"));
        }
        data["name"] = json!(name);
    }
    if create || body.get("proxyUrl").is_some() {
        let raw = text(&body["proxyUrl"]);
        if raw.is_empty() {
            return Err(bad("Proxy URL is required"));
        }
        if create || raw != MASK || visible_url(text(&data["proxyUrl"])) != MASK {
            data["proxyUrl"] = json!(raw);
        }
    }
    if create || body.get("noProxy").is_some() {
        data["noProxy"] = json!(text(&body["noProxy"]));
    }
    if body.get("isActive").is_some() {
        *active = body["isActive"] == true;
    }
    if create || body.get("strictProxy").is_some() {
        data["strictProxy"] = json!(body["strictProxy"] == true);
    }
    if create || body.get("type").is_some() {
        data["type"] = json!(pool_type(&body["type"]));
    }
    // A legacy destination must not prevent an administrator from switching it off.
    if !create && body["isActive"] == false
        && ["proxyUrl", "noProxy", "strictProxy", "type"]
            .iter()
            .all(|key| body.get(*key).is_none())
    {
        return Ok(());
    }
    validate_config(data).map(|_| ())
}

fn public((id, active, status, raw, created, updated): Pool) -> Result<Value, serde_json::Error> {
    let data: Value = serde_json::from_str(&raw)?;
    let name = text(&data["name"]);
    let bypass = text(&data["noProxy"]);
    let address = text(&data["proxyUrl"]);
    let visible = if pool_type(&data["type"]) == "netlify"
        && relay::approved_endpoint("netlify", address).is_ok() {
        address
    } else {
        visible_url(address)
    };
    let status = status.filter(|s| matches!(s.as_str(), "unknown" | "active" | "error"));
    let last_error = data["lastError"].as_str().filter(|message| {
        PUBLIC_PROBE_ERRORS.contains(message)
            || message.strip_prefix(PROBE_STATUS_PREFIX).is_some_and(|code| {
                StatusCode::from_bytes(code.as_bytes()).is_ok_and(|status| !status.is_success())
            })
    });
    let tested = data["lastTestedAt"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true));
    Ok(json!({
        "id":id,"isActive":active == Some(1),"createdAt":created,"updatedAt":updated,
        "name":if name.contains('@') || name.contains("://") { "Proxy" } else { name },
        "proxyUrl":visible,
        "noProxy":if valid_bypass(bypass) { bypass } else { "" },
        "strictProxy":data["strictProxy"] == true,"type":pool_type(&data["type"]),
        "testStatus":status,"lastTestedAt":tested,"lastError":last_error
    }))
}

async fn list(State(db): State<SqlitePool>, RawQuery(query): RawQuery) -> Reply {
    let params = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes());
    let flag = |key: &str| {
        params
            .clone()
            .find(|(name, _)| name == key)
            .and_then(|(_, value)| value.parse::<bool>().ok())
    };
    let fail = |_| {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch proxy pools",
        )
    };
    let mut tx = db.begin().await.map_err(fail)?;
    let sql = format!(
        "{SELECT} WHERE ?1 IS NULL OR isActive=?1 ORDER BY julianday(updatedAt) DESC,rowid"
    );
    let rows = sqlx::query_as::<_, Pool>(&sql)
        .bind(flag("isActive"))
        .fetch_all(&mut *tx)
        .await
        .map_err(fail)?;
    let usage = flag("includeUsage") == Some(true);
    let mut counts = std::collections::HashMap::<String, i64>::new();
    if usage {
        let links = sqlx::query_as::<_, (String, i64)>(USAGE)
            .fetch_all(&mut *tx)
            .await
            .map_err(fail)?;
        counts.extend(links);
    }
    tx.commit().await.map_err(fail)?;
    let mut pools = Vec::with_capacity(rows.len());
    for row in rows {
        let count = counts.get(&row.0).copied().unwrap_or_default();
        let mut pool = public(row).map_err(|_| failed("fetch"))?;
        if usage {
            pool["boundConnectionCount"] = json!(count);
        }
        pools.push(pool);
    }
    Ok(response(StatusCode::OK, json!({"proxyPools":pools})))
}

async fn load(db: &mut SqliteConnection, id: &str, action: &str) -> Result<Pool, Response> {
    sqlx::query_as(&format!("{SELECT} WHERE id=?"))
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|_| failed(action))?
        .ok_or_else(|| failure(StatusCode::NOT_FOUND, "Proxy pool not found"))
}

async fn detail(State(db): State<SqlitePool>, Path(id): Path<String>) -> Reply {
    let mut conn = db.acquire().await.map_err(|_| failed("fetch"))?;
    let pool = public(load(&mut conn, &id, "fetch").await?).map_err(|_| failed("fetch"))?;
    Ok(response(StatusCode::OK, json!({"proxyPool":pool})))
}

async fn create(State(db): State<SqlitePool>, bytes: Bytes) -> Reply {
    let mut data = json!({"lastTestedAt":null,"lastError":null});
    let mut active = true;
    normalize(&bytes, &mut data, &mut active, true)?;
    let id = Uuid::new_v4().to_string();
    let stamp = now();
    let row = sqlx::query_as(
        "INSERT INTO proxyPools(id,isActive,testStatus,data,createdAt,updatedAt)
         VALUES(?1,?2,'unknown',?3,?4,?4) RETURNING id,isActive,testStatus,data,createdAt,updatedAt",
    )
    .bind(id)
    .bind(active)
    .bind(data.to_string())
    .bind(stamp)
    .fetch_one(&db)
    .await
    .map_err(|_| failed("create"))?;
    let pool = public(row).map_err(|_| failed("create"))?;
    Ok(response(StatusCode::CREATED, json!({"proxyPool":pool})))
}

async fn update(State(db): State<SqlitePool>, Path(id): Path<String>, bytes: Bytes) -> Reply {
    let fail = |_| failed("update");
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.map_err(fail)?;
    let mut row = load(&mut tx, &id, "update").await?;
    let mut data: Value = serde_json::from_str(&row.3).map_err(|_| failed("update"))?;
    if !data.is_object() {
        return Err(failed("update"));
    }
    let mut active = row.1 == Some(1);
    let previous = (data["type"].clone(), data["proxyUrl"].clone());
    normalize(&bytes, &mut data, &mut active, false)?;
    if previous.0 != data["type"] || previous.1 != data["proxyUrl"] {
        row.2 = Some("unknown".into());
        data["lastTestedAt"] = Value::Null;
        data["lastError"] = Value::Null;
    }
    row.1 = Some(i64::from(active));
    row.3 = data.to_string();
    row.5 = now();
    sqlx::query("UPDATE proxyPools SET isActive=?,testStatus=?,data=?,updatedAt=? WHERE id=?")
        .bind(active)
        .bind(&row.2)
        .bind(&row.3)
        .bind(&row.5)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    let pool = public(row).map_err(|_| failed("update"))?;
    tx.commit().await.map_err(fail)?;
    Ok(response(StatusCode::OK, json!({"proxyPool":pool})))
}

async fn delete(State(db): State<SqlitePool>, Path(id): Path<String>) -> Reply {
    let fail = |_| failed("delete");
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.map_err(fail)?;
    load(&mut tx, &id, "delete").await?;
    let count: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM ({LINKS}) WHERE poolId=?"))
        .bind(&id)
        .fetch_one(&mut *tx)
        .await
        .map_err(fail)?;
    if count > 0 {
        return Err(response(
            StatusCode::CONFLICT,
            json!({"error":"Proxy pool is currently in use","boundConnectionCount":count}),
        ));
    }
    sqlx::query("DELETE FROM proxyPools WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    tx.commit().await.map_err(fail)?;
    Ok(response(StatusCode::OK, json!({"success":true})))
}

const PROXY_TARGET: &str = "https://google.com/";
const RELAY_TARGET: &str = "https://httpbin.org/get";
const PROXY_TIMEOUT: u64 = 8;
const RELAY_TIMEOUT: u64 = 10;

const INVALID_PROXY_URL: &str = "Invalid proxy URL";
const PROXY_UNAVAILABLE: &str = "Proxy or destination unavailable";
const RELAY_FETCH_FAILED: &str = "fetch failed";
const PROXY_CONNECTION_FAILED: &str = "Proxy connection failed";
const RELAY_TIMED_OUT: &str = "Relay test timed out";
const PROXY_TIMED_OUT: &str = "Proxy test timed out";
const PROBE_STATUS_PREFIX: &str = "Proxy test failed with status ";
const PUBLIC_PROBE_ERRORS: &[&str] = &[
    INVALID_PROXY_URL,
    PROXY_UNAVAILABLE,
    RELAY_FETCH_FAILED,
    PROXY_CONNECTION_FAILED,
    RELAY_TIMED_OUT,
    PROXY_TIMED_OUT,
];

async fn probe(raw: &str, endpoint: Option<Url>) -> Result<StatusCode, &'static str> {
    use crate::open_sse::lib::relay_headers;
    use std::time::Duration;

    let (seconds, timeout_error, connection_error) = if endpoint.is_some() {
        (RELAY_TIMEOUT, RELAY_TIMED_OUT, RELAY_FETCH_FAILED)
    } else {
        (PROXY_TIMEOUT, PROXY_TIMED_OUT, PROXY_CONNECTION_FAILED)
    };
    tokio::time::timeout(Duration::from_secs(seconds), async {
        let request = if let Some(url) = endpoint {
            let target = Url::parse(RELAY_TARGET).map_err(|_| RELAY_FETCH_FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), false)
                .await.map_err(|_| RELAY_FETCH_FAILED)?;
            let key = crate::open_sse::lib::relay_auth(url.as_str()).map_err(|_| RELAY_FETCH_FAILED)?;
            let mut probe = http.get(url);
            if let Some(value) = key { probe = probe.header("x-9r-relay-key", value); }
            relay_headers(&target).into_iter().fold(probe, |req, (key, value)| {
                req.header(key, value)
            })
        } else {
            let target = Url::parse(PROXY_TARGET).map_err(|_| INVALID_PROXY_URL)?;
            let policy = NetworkPolicy { proxy: Some(raw), ..Default::default() };
            let http = client(&target, &policy, true).await.map_err(|_| PROXY_UNAVAILABLE)?;
            http.head(target).header("User-Agent", "9Router")
        };
        request.send().await.map(|reply| reply.status()).map_err(|err| {
            if err.is_timeout() { timeout_error } else { connection_error }
        })
    }).await.unwrap_or(Err(timeout_error))
}

async fn check_pool(State(db): State<SqlitePool>, Path(id): Path<String>) -> Reply {
    use std::time::Instant;

    let mut conn = db.acquire().await.map_err(|_| failed("test"))?;
    let row = load(&mut conn, &id, "test").await?;
    drop(conn);
    let mut data: Value = serde_json::from_str(&row.3).map_err(|_| failed("test"))?;
    let endpoint = validate_config(&data)?;
    let raw = text(&data["proxyUrl"]);
    let started = Instant::now();
    let result = probe(raw, endpoint).await;
    let tested = now();
    let (status, reason, error, elapsed) = match result {
        Ok(code) => (
            code,
            code.canonical_reason(),
            None,
            started.elapsed().as_millis(),
        ),
        Err(message) => (StatusCode::INTERNAL_SERVER_ERROR, None, Some(message), 0),
    };
    let ok = status.is_success();
    data["lastTestedAt"] = json!(tested);
    let last_error = match (ok, error) {
        (true, _) => Value::Null,
        (_, Some(message)) => json!(message),
        _ => json!(format!("{PROBE_STATUS_PREFIX}{}", status.as_u16())),
    };
    data["lastError"] = last_error;
    // Never apply a late result to an edited or replaced pool.
    let saved = sqlx::query(
        "UPDATE proxyPools SET isActive=?,testStatus=?,data=?,updatedAt=?
         WHERE id=? AND updatedAt=? AND data=? AND isActive IS ? AND createdAt=?",
    )
    .bind(ok)
    .bind(if ok { "active" } else { "error" })
    .bind(data.to_string())
    .bind(&tested)
    .bind(id)
    .bind(row.5)
    .bind(row.3)
    .bind(row.1)
    .bind(row.4)
    .execute(&db)
    .await
    .map_err(|_| failed("test"))?;
    if saved.rows_affected() != 1 {
        return Err(failure(
            StatusCode::CONFLICT,
            "Proxy pool changed during test",
        ));
    }
    Ok(response(
        StatusCode::OK,
        json!({
            "ok":ok,"status":status.as_u16(),"statusText":reason,
            "error":error,"elapsedMs":elapsed,"testedAt":tested
        }),
    ))
}

fn deploy_body(bytes: Bytes) -> Result<Value, Response> {
    use serde::de::{Error, MapAccess, Visitor};
    use serde::Deserializer;

    // Reject ambiguous confirmation or destination fields before JSON collapses duplicate keys.
    struct Deployment;
    impl<'de> Visitor<'de> for Deployment {
        type Value = Value;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a deployment object with unique fields")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Value, M::Error> {
            let mut fields = serde_json::Map::new();
            while let Some(key) = map.next_key::<String>()? {
                if fields.contains_key(&key) {
                    return Err(M::Error::custom("Duplicate deployment field"));
                }
                fields.insert(key, map.next_value()?);
            }
            Ok(Value::Object(fields))
        }
    }

    let mut decoder = serde_json::Deserializer::from_slice(&bytes);
    let invalid = |_| bad("Invalid request body");
    let body = decoder.deserialize_map(Deployment).map_err(invalid)?;
    decoder.end().map_err(invalid)?;
    Ok(body)
}

fn deploy_text(value: &Value) -> &str {
    value.as_str().unwrap_or_default().trim_matches(|c: char| {
        c.is_whitespace() || c == '\u{feff}'
    })
}

fn required<'a>(value: &'a Value, message: &str) -> Result<&'a str, Response> {
    let field = deploy_text(value);
    if field.is_empty() || field.contains(MASK) || !field.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(bad(message));
    }
    Ok(field)
}

fn check_project(value: &Value) -> Result<(), Response> {
    let name = deploy_text(value);
    if value.is_null() || (value.is_string() && (name.is_empty() || valid_label(name))) {
        return Ok(());
    }
    Err(bad("Invalid project name"))
}

async fn check_cloudflare(State(db): State<SqlitePool>, request: axum::extract::Request) -> Reply {
    const REQUIRED: &str = "Cloudflare Account ID and API Token are required";
    let body = confirmed_deploy(request, &["accountId", "apiToken", "projectName"]).await?;
    let account = required(&body["accountId"], REQUIRED)?;
    required(&body["apiToken"], REQUIRED)?;
    if !account.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
        return Err(bad("Invalid Cloudflare account ID"));
    }
    check_project(&body["projectName"])?;
    deploy_relay(&db, "cloudflare", &body, deploy_text(&body["projectName"])).await
}

async fn confirmed_deploy(request: axum::extract::Request, fields: &[&str]) -> Result<Value, Response> {
    use crate::{api::BoundPort, lib::auth::AuthState, proxy::{Peer, header}};

    const MAX_DEPLOY_BYTES: usize = 16 * 1024;
    let denied = || failure(StatusCode::FORBIDDEN, "Direct admin session required");
    let extensions = request.extensions();
    let peer = extensions.get::<Peer>().ok_or_else(denied)?;
    let port = extensions.get::<BoundPort>().ok_or_else(denied)?.0;
    let auth = extensions.get::<AuthState>().ok_or_else(denied)?;
    let headers = request.headers();
    let host = header(headers, "host").ok_or_else(denied)?;
    if !peer.local || peer.via_proxy || !peer.socket.is_some_and(|ip| ip.is_loopback())
        || !["localhost", "127.0.0.1", "[::1]"].iter().any(|name| host == format!("{name}:{port}"))
        || ["host", "origin", "cookie"].iter().any(|key| headers.get_all(*key).iter().count() != 1)
        || header(headers, "origin") != Some(format!("http://{host}").as_str())
        || headers.keys().any(|h| h.as_str().starts_with("cf-"))
        || auth.session(headers).is_none()
    {
        return Err(denied());
    }
    // Legacy dashboard forms require separate operator approval for the exact relay.
    let dashboard_form = ["referer", "sec-fetch-site", "content-type"].iter()
        .all(|key| headers.get_all(*key).iter().count() == 1)
        && header(headers, "sec-fetch-site") == Some("same-origin")
        && header(headers, "content-type").is_some_and(|v| v.eq_ignore_ascii_case("application/json"))
        && header(headers, "referer").is_some_and(|v| {
            v.split(['?', '#']).next().is_some_and(|path| {
                path.trim_end_matches('/') == format!("http://{host}/dashboard/proxy-pools")
            })
        });
    let bytes = axum::body::to_bytes(request.into_body(), MAX_DEPLOY_BYTES)
        .await.map_err(|_| bad("Invalid request body"))?;
    let body = deploy_body(bytes)?;
    if body["confirm"] != true && (body.get("confirm").is_some() || !dashboard_form) {
        return Err(bad("Explicit confirmation required"));
    }
    for (key, value) in body.as_object().ok_or_else(|| bad("Invalid request body"))? {
        if key == "confirm" {
            continue;
        }
        if !fields.contains(&key.as_str()) || !value.as_str().is_some_and(|s| !s.contains(char::is_control)) {
            return Err(bad("Invalid deployment settings"));
        }
    }
    Ok(body)
}

// A dashboard session does not authorize relay clients or their destinations.
fn relay_blocked() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "Relay authorization and destination policy required")
}

async fn check_deno(State(db): State<SqlitePool>, request: axum::extract::Request) -> Reply {
    const MAX_DOMAIN_LEN: usize = 253;
    let body = confirmed_deploy(request, &["orgDomain", "denoToken", "projectName"]).await?;
    let domain = required(&body["orgDomain"], "Organization domain is required")?;
    required(&body["denoToken"], "Deno Deploy API token is required")?;
    if domain.len() > MAX_DOMAIN_LEN || !domain.split('.').all(valid_label) {
        return Err(bad("Invalid organization domain"));
    }
    check_project(&body["projectName"])?;
    deploy_relay(&db, "deno", &body, deploy_text(&body["projectName"])).await
}

async fn check_netlify(State(db): State<SqlitePool>, request: axum::extract::Request) -> Reply {
    let body = confirmed_deploy(request, &["netlifyToken", "projectName", "siteName"]).await?;
    required(&body["netlifyToken"], "Netlify API token is required")?;
    let raw = match &body["projectName"] {
        Value::Null => &body["siteName"],
        name => name,
    };
    // Collapse separator runs without allocating a list of all fragments.
    let mut site = String::new();
    let mut separator = false;
    for c in deploy_text(raw).chars().flat_map(char::to_lowercase) {
        if !c.is_ascii_alphanumeric() {
            separator = !site.is_empty();
            continue;
        }
        if separator {
            site.push('-');
            separator = false;
        }
        site.push(c);
        if !valid_label(&site) {
            return Err(bad("Invalid project name"));
        }
    }
    deploy_relay(&db, "netlify", &body, &site).await
}

async fn check_vercel(State(db): State<SqlitePool>, request: axum::extract::Request) -> Reply {
    let body = confirmed_deploy(request, &["vercelToken", "projectName"]).await?;
    required(&body["vercelToken"], "Vercel API token is required")?;
    check_project(&body["projectName"])?;
    deploy_relay(&db, "vercel", &body, deploy_text(&body["projectName"])).await
}


const DEPLOY_LIMIT: usize = 1024 * 1024;
const DEPLOY_WAIT: std::time::Duration = std::time::Duration::from_secs(120);
const DEPLOY_POLL: std::time::Duration = std::time::Duration::from_secs(3);

fn deploy_failed() -> Response {
    failure(StatusCode::BAD_GATEWAY, "Deployment not verified; inspect the provider before retrying")
}

async fn deploy_result(request: reqwest::RequestBuilder) -> Result<Value, Response> {
    let mut result = request.send().await.map_err(|_| deploy_failed())?;
    if result.status() == StatusCode::CONFLICT { return Err(failure(StatusCode::CONFLICT, "Project already exists")); }
    if !result.status().is_success() { return Err(deploy_failed()); }
    let mut bytes = Vec::new();
    while let Some(chunk) = result.chunk().await.map_err(|_| deploy_failed())? {
        if chunk.len() > DEPLOY_LIMIT - bytes.len() { return Err(deploy_failed()); }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() { return Ok(Value::Null); }
    serde_json::from_slice(&bytes).map_err(|_| deploy_failed())
}

fn deployment_id(value: &Value) -> Result<&str, Response> {
    value.as_str().filter(|id| (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'_'|b'-'))).ok_or_else(deploy_failed)
}

fn relay_source(kind: &str, url: &Url) -> Result<String, Response> {
    use crate::open_sse::lib::{relay_auth, relay_permits, public_proxy_host};
    use sha2::{Digest, Sha256};
    let auth = relay_auth(url.as_str()).map_err(|_| relay_blocked())?.ok_or_else(relay_blocked)?;
    let targets = relay_permits(url.as_str()).map_err(|_| relay_blocked())?;
    if targets.is_empty() || targets.len() > 128 { return Err(relay_blocked()); }
    for raw in &targets {
        let target = Url::parse(raw).map_err(|_| relay_blocked())?;
        if target.scheme() != "https" || target.origin().ascii_serialization() != *raw || target.port().is_some()
            || !public_proxy_host(&target) || target.origin() == url.origin() { return Err(relay_blocked()); }
    }
    let hash = format!("{:x}", Sha256::digest(auth.as_bytes()));
    let mut source = format!("const allowed={},digest='{}';\n",json!(targets),hash);
    source.push_str(r#"async function relay(req) {
  const deny = () => new Response(null,{status:403});
  const key = req.headers.get('x-9r-relay-key') || '';
  if (!/^[\w-]{43,128}$/.test(key)) return deny();
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  if (Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')!==digest) return deny();
  const origin=req.headers.get('x-relay-target'), path=req.headers.get('x-relay-path');
  if (origin==='https://httpbin.org' && path==='/get' && req.method==='GET') {
    const probe=await fetch('https://httpbin.org/get',{redirect:'manual',cache:'no-store'});
    await probe.body?.cancel();
    return new Response(null,{status:probe.ok?204:502,headers:{'cache-control':'no-store'}});
  }
  if (!allowed.includes(origin) || !['GET','POST','HEAD'].includes(req.method) || !path || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return deny();
  const url=new URL(path,origin);
  if (url.origin!==origin || url.hash || url.username || url.password || url.pathname+url.search!==path) return deny();
  const headers=new Headers();
  for (const [name,value] of req.headers) {
    if (/^(?:x-relay-|x-9r-|x-forwarded-|x-vercel-|x-nf-|cf-|proxy-|forwarded$|x-real-ip$|host$|connection$|te$|trailer$|transfer-encoding$|upgrade$|cookie$|content-length$|accept-encoding$|keep-alive$)/i.test(name)) continue;
    headers.set(name,value);
  }
  const response=await fetch(url,{method:req.method,headers,body:req.method==='POST'?req.body:undefined,redirect:'manual',duplex:'half'});
  const output=new Headers(response.headers);
  for (const name of ['set-cookie','connection','transfer-encoding','content-length','content-encoding']) output.delete(name);
  output.set('cache-control','no-store');
  return new Response(response.body,{status:response.status,headers:output});
}
"#);
    source.push_str(match kind {
        "cloudflare" => "export default {fetch:relay};",
        "deno" => "Deno.serve(relay);",
        "vercel" => "export const config={runtime:'edge'};export default relay;",
        "netlify" => r#"exports.handler=async e=>{
 const body=e.httpMethod==='POST'?Buffer.from(e.body||'',e.isBase64Encoded?'base64':'utf8'):undefined;
 const res=await relay(new Request('https://localhost/',{method:e.httpMethod,headers:e.headers,body}));
 return {statusCode:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer()).toString('base64'),isBase64Encoded:true};
};"#,
        _ => return Err(relay_blocked()),
    });
    Ok(source)
}

async fn deploy_relay(db: &SqlitePool, kind: &str, body: &Value, project: &str) -> Reply {
    let (setting, field) = match kind {
        "cloudflare" => ("ROUTER_CLOUDFLARE_RELAY_PROBE_URL", "apiToken"),
        "deno" => ("ROUTER_DENO_RELAY_PROBE_URL", "denoToken"),
        "netlify" => ("ROUTER_NETLIFY_RELAY_PROBE_URL", "netlifyToken"),
        "vercel" => ("ROUTER_VERCEL_RELAY_PROBE_URL", "vercelToken"),
        _ => return Err(relay_blocked()),
    };
    let raw = std::env::var(setting).map_err(|_| relay_blocked())?;
    let url = relay::approved_endpoint(kind, &raw)?;
    let domain = url.domain().ok_or_else(relay_blocked)?;
    let name = domain.split('.').next().ok_or_else(relay_blocked)?;
    if !valid_label(name) || (!project.is_empty() && project != name) { return Err(bad("Project must match the approved relay")); }
    let approved = std::env::var("ROUTER9_RELAY_DEPLOYMENTS").ok()
        .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
        .is_some_and(|urls| urls.iter().any(|v| v == url.as_str()));
    if !approved { return Err(relay_blocked()); }
    if body.get("confirm").is_none() {
        let confirmed = std::env::var("ROUTER9_CONFIRMED_DASHBOARD_RELAYS").ok()
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .is_some_and(|urls| urls.iter().any(|entry| entry == url.as_str()));
        if !confirmed { return Err(bad("Explicit confirmation required")); }
    }
    let mut data = json!({"name":name,"proxyUrl":raw,"type":kind,"noProxy":"","strictProxy":true,"lastTestedAt":null,"lastError":null});
    validate_config(&data)?;
    let source = relay_source(kind, &url)?;
    let token = required(&body[field], "Invalid deployment token")?;
    let http = reqwest::Client::builder().https_only(true).no_proxy().redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never()).timeout(std::time::Duration::from_secs(25)).build().map_err(|_| deploy_failed())?;
    let action = async {
        match kind {
            "deno" => {
                let org = deploy_text(&body["orgDomain"]).split('.').next().ok_or_else(relay_blocked)?;
                if domain != format!("{name}.{org}.deno.net") { return Err(relay_blocked()); }
                let base = "https://api.deno.com/v2";
                let app = deploy_result(http.post(format!("{base}/apps")).bearer_auth(token).json(&json!({"slug":name,"labels":{"custom.kind":"9router-relay"},"config":{"runtime":{"type":"dynamic","entrypoint":"main.ts"}}}))).await?;
                let id = deployment_id(&app["id"])?;
                let revision = deploy_result(http.post(format!("{base}/apps/{id}/deploy")).bearer_auth(token).json(&json!({"assets":{"main.ts":{"kind":"file","content":source,"encoding":"utf-8"}}}))).await?;
                let id = deployment_id(&revision["id"])?;
                let mut state = revision.clone();
                while matches!(state["status"].as_str(), Some("queued" | "building")) {
                    tokio::time::sleep(DEPLOY_POLL).await;
                    state = deploy_result(http.get(format!("{base}/revisions/{id}")).bearer_auth(token)).await?;
                }
                if state["status"] != "succeeded" { return Err(deploy_failed()); }
            }
            "vercel" => {
                let base = "https://api.vercel.com";
                let project = deploy_result(http.post(format!("{base}/v10/projects")).bearer_auth(token).json(&json!({"name":name,"framework":null}))).await?;
                let project_id = deployment_id(&project["id"])?;
                let created = deploy_result(http.post(format!("{base}/v13/deployments")).bearer_auth(token).json(&json!({
                    "name":name,"project":project_id,"target":"production","files":[{"file":"api/relay.js","data":source},
                    {"file":"vercel.json","data":json!({"rewrites":[{"source":"/(.*)","destination":"/api/relay"}]}).to_string()}]}))).await?;
                let id = deployment_id(&created["id"])?;
                loop {
                    let state = deploy_result(http.get(format!("{base}/v13/deployments/{id}")).bearer_auth(token)).await?;
                    match state["readyState"].as_str() {
                        Some("READY") if state["projectId"] == project_id && (state["url"] == domain || state["alias"].as_array().is_some_and(|a| a.iter().any(|v| v == domain))) => break,
                        Some("BUILDING" | "QUEUED" | "INITIALIZING" | "PENDING") => tokio::time::sleep(DEPLOY_POLL).await,
                        _ => return Err(deploy_failed()),
                    }
                }
            }
            "cloudflare" => {
                let account = deploy_text(&body["accountId"]);
                let base = format!("https://api.cloudflare.com/client/v4/accounts/{account}/workers");
                let sub = deploy_result(http.get(format!("{base}/subdomain")).bearer_auth(token)).await?;
                let tenant = sub["result"]["subdomain"].as_str().ok_or_else(deploy_failed)?;
                if domain != format!("{name}.{tenant}.workers.dev") { return Err(relay_blocked()); }
                let script = format!("{base}/scripts/{name}");
                let existing = http.get(&script).bearer_auth(token).send().await.map_err(|_| deploy_failed())?;
                if existing.status() != StatusCode::NOT_FOUND { return Err(failure(StatusCode::CONFLICT,"Worker name unavailable")); }
                let boundary = Uuid::new_v4().simple().to_string();
                let metadata = json!({"main_module":"index.js","compatibility_date":"2024-03-20","bindings":[]});
                let data = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n{metadata}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"index.js\"; filename=\"index.js\"\r\nContent-Type: application/javascript+module\r\n\r\n{source}\r\n--{boundary}--\r\n");
                let uploaded = deploy_result(http.put(&script).bearer_auth(token).header("if-none-match","*").header("content-type",format!("multipart/form-data; boundary={boundary}")).body(data)).await?;
                if uploaded["success"] != true { return Err(deploy_failed()); }
                let enabled = deploy_result(http.post(format!("{script}/subdomain")).bearer_auth(token).json(&json!({"enabled":true}))).await?;
                if enabled["success"] != true { return Err(deploy_failed()); }
            }
            "netlify" => deploy_netlify(&http, name, domain, token, &source).await?,
            _ => return Err(relay_blocked()),
        }
        Ok::<(), Response>(())
    };
    tokio::time::timeout(DEPLOY_WAIT, action).await.map_err(|_| deploy_failed())??;
    // Check propagation without repeating the deployment or creating another pool.
    tokio::time::timeout(DEPLOY_WAIT, async {
        loop {
            match probe(&raw, Some(url.clone())).await {
                Ok(StatusCode::NO_CONTENT) => return Ok(()),
                Ok(status) if status == StatusCode::NOT_FOUND || status.is_server_error() => (),
                Err(_) => (),
                _ => return Err(deploy_failed()),
            }
            tokio::time::sleep(DEPLOY_POLL).await;
        }
    }).await.map_err(|_| deploy_failed())??;
    data["lastTestedAt"] = json!(now());
    let row = sqlx::query_as("INSERT INTO proxyPools(id,isActive,testStatus,data,createdAt,updatedAt) VALUES(?1,1,'active',?2,?3,?3) RETURNING id,isActive,testStatus,data,createdAt,updatedAt")
        .bind(Uuid::new_v4().to_string()).bind(data.to_string()).bind(now()).fetch_one(db).await.map_err(|_| failed("save deployed"))?;
    Ok(response(StatusCode::CREATED,json!({"proxyPool":public(row).map_err(|_| failed("read deployed"))?,"deployUrl":raw})))
}


fn netlify_archive(source: &[u8]) -> Result<Vec<u8>, Response> {
    const NAME: &[u8] = b"relay.js";
    let size = u32::try_from(source.len()).map_err(|_| deploy_failed())?;
    let mut crc = u32::MAX;
    for byte in source {
        crc ^= u32::from(*byte);
        for _ in 0..8 { crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1)); }
    }
    let mut header = Vec::new();
    for word in [20u16, 0, 0, 0, 33] { header.extend(word.to_le_bytes()); }
    for word in [!crc, size, size] { header.extend(word.to_le_bytes()); }
    header.extend((NAME.len() as u16).to_le_bytes());
    header.extend(0u16.to_le_bytes());
    let mut zip = b"PK\x03\x04".to_vec();
    zip.extend_from_slice(&header);
    zip.extend_from_slice(NAME);
    zip.extend_from_slice(source);
    let offset = u32::try_from(zip.len()).map_err(|_| deploy_failed())?;
    zip.extend_from_slice(b"PK\x01\x02");
    zip.extend(20u16.to_le_bytes());
    zip.extend_from_slice(&header);
    zip.extend([0u8; 14]);
    zip.extend_from_slice(NAME);
    let length = zip.len() as u32 - offset;
    zip.extend_from_slice(b"PK\x05\x06");
    for word in [0u16,0,1,1] { zip.extend(word.to_le_bytes()); }
    zip.extend(length.to_le_bytes());
    zip.extend(offset.to_le_bytes());
    zip.extend(0u16.to_le_bytes());
    Ok(zip)
}

async fn deploy_netlify(http: &reqwest::Client, name: &str, domain: &str, token: &str, source: &str) -> Result<(), Response> {
    use sha2::{Digest, Sha256};
    const API: &str = "https://api.netlify.com/api/v1";
    const INDEX: &str = "<!doctype html><title>9Router relay</title>";
    if domain != format!("{name}.netlify.app") { return Err(relay_blocked()); }
    let zip = netlify_archive(source.as_bytes())?;
    let sha256 = format!("{:x}",Sha256::digest(&zip));
    let sha1 = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, INDEX.as_bytes())
        .as_ref().iter().map(|b|format!("{b:02x}")).collect::<String>();
    let site = deploy_result(http.post(format!("{API}/sites")).bearer_auth(token).json(&json!({"name":name}))).await?;
    if site["ssl_url"] != format!("https://{domain}") { return Err(deploy_failed()); }
    let site_id = deployment_id(&site["id"])?;
    let deploy = deploy_result(http.post(format!("{API}/sites/{site_id}/deploys")).bearer_auth(token)
        .json(&json!({"files":{"/index.html":sha1},"functions":{"relay":sha256}}))).await?;
    let id = deployment_id(&deploy["id"])?;
    let base = format!("{API}/deploys/{id}");
    for (field, hash, path, data) in [("required",sha1,"files/index.html",INDEX.as_bytes().to_vec()),
        ("required_functions",sha256,"functions/relay?runtime=js",zip)] {
        if deploy[field].as_array().is_some_and(|a| a.iter().any(|v| v == hash.as_str())) {
            let uploaded = http.put(format!("{base}/{path}")).bearer_auth(token).header("content-type","application/octet-stream")
                .body(data).send().await.map_err(|_| deploy_failed())?;
            if !uploaded.status().is_success() { return Err(deploy_failed()); }
        }
    }
    loop {
        let status = deploy_result(http.get(&base).bearer_auth(token)).await?;
        match status["state"].as_str() {
            Some("ready") if status["site_id"] == site_id => return Ok(()),
            Some("error" | "failed" | "ready") | None => return Err(deploy_failed()),
            _ => tokio::time::sleep(DEPLOY_POLL).await,
        }
    }
}
