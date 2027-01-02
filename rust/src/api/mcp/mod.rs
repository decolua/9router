mod catalog;

use super::{failure, response};
use crate::api::auto_options;
use crate::{
    db,
    open_sse::lib::{NetworkPolicy, TransportError, client},
    proxy::Peer,
};
use axum::{
    Extension, Router,
    body::Bytes,
    extract::{RawQuery, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};
use url::Url;

const REGISTRY: &str = "https://api.anthropic.com/mcp-registry/v0/servers?limit=500&visibility=commercial,gsuite,gsuite-google";
const TTL: Duration = Duration::from_secs(3600);
const MAX_PAGES: usize = 20;
const MAX_PROBE_PAGES: u64 = 256;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const VERSION: &str = "2025-06-18";
const SESSION: &str = "mcp-session-id";
const FETCH_ERROR: &str = "fetch failed";
#[derive(Clone, Default)]
struct Cache {
    data: Arc<Mutex<Option<(Instant, Arc<Vec<Value>>)>>>,
    refresh: Arc<Mutex<()>>,
}

impl Cache {
    async fn fresh(&self) -> Option<Arc<Vec<Value>>> {
        self.data
            .lock()
            .await
            .as_ref()
            .filter(|(ts, _)| ts.elapsed() < TTL)
            .map(|(_, rows)| rows.clone())
    }
}

fn registry_response(rows: &[Value], cached: bool) -> Response {
    response(
        StatusCode::OK,
        json!({"cached":cached,"servers":rows,"total":rows.len()}),
    )
}

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .merge(catalog::router())
        .route(
            "/api/cli-tools/cowork-mcp-registry",
            auto_options!(get(registry)).layer(Extension(Cache::default())),
        )
        .route(
            "/api/cli-tools/cowork-mcp-tools",
            auto_options!(post(tools)),
        )
}

async fn direct(pool: &SqlitePool) -> bool {
    db::get_settings(pool)
        .await
        .is_ok_and(|s| matches!(s["outboundProxyEnabled"], Value::Null | Value::Bool(false)))
}

async fn read_body(mut res: reqwest::Response, budget: &mut usize) -> Result<Vec<u8>, ()> {
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| ())? {
        *budget = budget.checked_sub(chunk.len()).ok_or(())?;
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn entry(item: &Value, seen: &mut HashSet<String>) -> Option<Value> {
    let server = &item["server"];
    let meta = &item["_meta"]["com.anthropic.api/mcp-registry"];
    let remote = &server["remotes"][0];
    let raw = text(&remote["url"])?;
    let url = Url::parse(raw).ok()?;
    let host = url.host_str()?.trim_end_matches('.');
    let name = text(&server["name"])?;
    let slug = match &meta["slug"] {
        Value::Null => name,
        Value::String(s) if s.is_empty() => name,
        Value::String(s) => s.as_str(),
        _ => return None,
    };
    if !crate::api::cli_tools::valid_cowork_plugin_name(slug)
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.contains(['<', '{', '\\'])
        || host.contains("mcp.claude.com")
        || (host == "api.anthropic.com" && url.path().to_ascii_lowercase().starts_with("/mcp"))
        || !matches!(&meta["requiredFields"], Value::Null | Value::Array(_))
        || meta["requiredFields"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
        || !seen.insert(raw.to_owned())
    {
        return None;
    }
    let names = meta["toolNames"].as_array().map_or(&[][..], Vec::as_slice);
    Some(json!({
        "name": name, "slug": slug,
        "title": text(&server["title"]).or_else(|| text(&meta["displayName"])).unwrap_or(name),
        "description": text(&server["description"]).or_else(|| text(&meta["oneLiner"])).unwrap_or(""),
        "url": raw, "transport": if remote["type"] == "sse" { "sse" } else { "http" },
        "oauth": meta["isAuthless"] != true, "toolNames": names, "toolCount": names.len(),
        "iconUrl": text(&meta["iconUrl"])
    }))
}

// Upstream HTTP errors or the page budget return the pages already collected.
async fn fetch_all(pool: &SqlitePool) -> Result<Vec<Value>, ()> {
    if !direct(pool).await {
        return Err(());
    }
    let base = Url::parse(REGISTRY).map_err(|_| ())?;
    let http = client(&base, &NetworkPolicy::default(), true)
        .await
        .map_err(|_| ())?;
    let mut url = base.clone();
    let mut seen = HashSet::new();
    let mut servers = Vec::new();
    let mut cursors = HashSet::new();
    let mut budget = MAX_BYTES;
    for _ in 0..MAX_PAGES {
        let res = http
            .get(url.clone())
            .header(header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| ())?;
        if !res.status().is_success() {
            break;
        }
        let bytes = read_body(res, &mut budget).await?;
        let page = parse_json(&bytes).map_err(|_| ())?;
        if page.is_null() {
            return Err(());
        }
        let items = &page["servers"];
        let items = if truthy(items) {
            items.as_array().ok_or(())?.as_slice()
        } else {
            &[]
        };
        if items.iter().any(Value::is_null) {
            return Err(());
        }
        servers.extend(items.iter().filter_map(|item| entry(item, &mut seen)));
        let Some(cursor) = text(&page["metadata"]["nextCursor"]) else {
            return Ok(servers);
        };
        if !cursors.insert(cursor.to_owned()) {
            break;
        }
        url = base.clone();
        url.query_pairs_mut().append_pair("cursor", cursor);
    }
    Ok(servers)
}

async fn registry(
    State(pool): State<SqlitePool>,
    Extension(cache): Extension<Cache>,
    RawQuery(query): RawQuery,
) -> Response {
    let force = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "refresh")
        .is_some_and(|(_, v)| v == "1");
    if !force && let Some(rows) = cache.fresh().await {
        return registry_response(&rows, true);
    }
    // Keep fresh data readable while a forced refresh is in flight.
    let _refresh = cache.refresh.lock().await;
    if !force && let Some(rows) = cache.fresh().await {
        return registry_response(&rows, true);
    }
    // A failed or timed-out fetch is reported as an error and never cached.
    let Ok(Ok(rows)) = tokio::time::timeout(Duration::from_secs(30), fetch_all(&pool)).await else {
        return response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":FETCH_ERROR,"servers":[],"total":0}),
        );
    };
    let rows = Arc::new(rows);
    *cache.data.lock().await = Some((Instant::now(), rows.clone()));
    registry_response(&rows, false)
}

fn denied() -> Response {
    failure(StatusCode::BAD_REQUEST, "URL not allowed")
}

fn probe_error(message: &str) -> Response {
    response(StatusCode::OK, json!({"error":message,"tools":[]}))
}

fn loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name.trim_end_matches('.').eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

async fn probe(pool: &SqlitePool, raw: &str, local: bool) -> Result<Value, Response> {
    let url = Url::parse(raw).map_err(|_| denied())?;
    // A local dashboard keeps self-hosted loopback servers reachable; remote callers stay blocked.
    let origin = (local && loopback_host(&url)).then(|| url.origin().ascii_serialization());
    let policy = NetworkPolicy {
        local_origin: origin.as_deref(),
        unresolved_proxy: !direct(pool).await,
        ..Default::default()
    };
    let http = client(&url, &policy, false).await.map_err(|e| match e {
        TransportError::InvalidDestination => denied(),
        _ => probe_error(FETCH_ERROR),
    })?;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::ACCEPT,
        header::HeaderValue::from_static("application/json, text/event-stream"),
    );
    headers.insert(
        "mcp-protocol-version",
        header::HeaderValue::from_static(VERSION),
    );
    let init = http
        .post(url.clone())
        .headers(headers.clone())
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":VERSION,"capabilities":{},"clientInfo":{"name":"9router","version":"1"}
        }}))
        .send()
        .await
        .map_err(|_| probe_error(FETCH_ERROR))?;
    if matches!(init.status().as_u16(), 401 | 403) {
        return Ok(json!({"requiresAuth":true,"tools":[]}));
    }
    if !init.status().is_success() {
        return Err(probe_error(&format!("init {}", init.status().as_u16())));
    }
    if let Some(mut id) = init
        .headers()
        .get(SESSION)
        .filter(|v| !v.is_empty())
        .cloned()
    {
        id.set_sensitive(true);
        headers.insert(SESSION, id);
    }
    let mut budget = MAX_BYTES;
    let initialized = read_reply(init, &mut budget, 1)
        .await
        .map_err(probe_error)?;
    // An unknown server version keeps the header as sent; the dashboard client ignores it too.
    if let Some(version) = initialized["result"]["protocolVersion"].as_str() {
        let downgrade = match version {
            "2025-03-26" => Some("2025-03-26"),
            "2024-11-05" => Some("2024-11-05"),
            _ => None,
        };
        if let Some(version) = downgrade {
            headers.insert(
                "mcp-protocol-version",
                header::HeaderValue::from_static(version),
            );
        }
    }
    // The initialization notification is best-effort, as in the dashboard client.
    let _ = http
        .post(url.clone())
        .headers(headers.clone())
        .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}))
        .send()
        .await;
    let mut tools = Vec::new();
    let mut names = HashSet::new();
    let mut cursors = HashSet::new();
    let mut cursor: Option<String> = None;
    let mut complete = false;
    for page in 0..MAX_PROBE_PAGES {
        let id = 2 + page;
        let mut payload = json!({"jsonrpc":"2.0","id":id,"method":"tools/list"});
        if let Some(next) = cursor.take() {
            payload["params"] = json!({"cursor":next});
        }
        let list = http
            .post(url.clone())
            .headers(headers.clone())
            .json(&payload)
            .send()
            .await
            .map_err(|_| probe_error(FETCH_ERROR))?;
        if matches!(list.status().as_u16(), 401 | 403) {
            // Only the opening call proves the server needs auth; mid-page it is a failure.
            return match tools.is_empty() {
                true => Ok(json!({"requiresAuth":true,"tools":[]})),
                false => Err(probe_error("tools/list unauthorized")),
            };
        }
        if !list.status().is_success() {
            return Err(probe_error(&format!("tools/list {}", list.status().as_u16())));
        }
        let reply = read_reply(list, &mut budget, id).await.map_err(probe_error)?;
        parse_tools_page(&reply, &mut tools, &mut names).map_err(probe_error)?;
        let Some(next) = text(&reply["result"]["nextCursor"]) else {
            complete = true;
            break;
        };
        if !cursors.insert(next.to_owned()) {
            break;
        }
        cursor = Some(next.to_owned());
    }
    // A repeated cursor or an exhausted page budget leaves the list partial.
    if !complete {
        return Err(probe_error("tools/list incomplete"));
    }
    Ok(json!({"tools":tools}))
}

fn matched_reply(value: &Value, id: u64) -> bool {
    value["id"].as_u64() == Some(id)
        && value.get("method").is_none()
        && value.get("jsonrpc").is_none_or(|v| v == "2.0")
}

// Read one correlated reply; an SSE server can keep the connection open indefinitely.
async fn read_reply(
    mut res: reqwest::Response,
    budget: &mut usize,
    id: u64,
) -> Result<Value, &'static str> {
    let sse = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("text/event-stream"));
    let reply = if sse {
        let mut line = Vec::new();
        let mut data = Vec::new();
        let mut after_cr = false;
        let mut first = true;
        'chunks: loop {
            let chunk = res.chunk().await.map_err(|_| FETCH_ERROR)?;
            let bytes = chunk.as_deref().unwrap_or(b"\n\n");
            if chunk.is_some() {
                *budget = budget.checked_sub(bytes.len()).ok_or(FETCH_ERROR)?;
            }
            for &byte in bytes {
                let skip = after_cr && byte == b'\n';
                after_cr = byte == b'\r';
                if skip {
                    continue;
                }
                if !matches!(byte, b'\r' | b'\n') {
                    line.push(byte);
                    continue;
                }
                let field = if first {
                    first = false;
                    line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&line)
                } else {
                    line.as_slice()
                };
                if field.is_empty() {
                    if !data.is_empty()
                        && let Ok(value) = serde_json::from_slice::<Value>(&data)
                        && matched_reply(&value, id)
                    {
                        break 'chunks value;
                    }
                    data.clear();
                } else if let Some(part) = field.strip_prefix(b"data:") {
                    data.extend_from_slice(part.strip_prefix(b" ").unwrap_or(part));
                    data.push(b'\n');
                }
                line.clear();
            }
            if chunk.is_none() {
                return Err("Missing MCP reply");
            }
        }
    } else {
        let bytes = read_body(res, budget).await.map_err(|_| FETCH_ERROR)?;
        let value = parse_json(&bytes).map_err(|_| "Invalid MCP reply")?;
        if !matched_reply(&value, id) {
            return Err("Unexpected MCP reply");
        }
        value
    };
    if reply.get("error").is_some() {
        return Err("MCP request failed");
    }
    if !reply["result"].is_object() {
        return Err("Invalid MCP result");
    }
    Ok(reply)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn parse_tools_page(
    parsed: &Value,
    tools: &mut Vec<Value>,
    names: &mut HashSet<String>,
) -> Result<(), &'static str> {
    let items = &parsed["result"]["tools"];
    if !truthy(items) {
        return Ok(());
    }
    for item in items.as_array().ok_or("tools.map is not a function")? {
        if item.is_null() {
            return Err("Cannot read properties of null (reading 'name')");
        }
        let mut tool = json!({"description":text(&item["description"]).unwrap_or("")});
        if let Some(name) = item.get("name").filter(|v| v.is_string() || v.is_null()) {
            if name.as_str().is_some_and(|s| !names.insert(s.to_owned())) {
                continue;
            }
            tool["name"] = name.clone();
        }
        tools.push(tool);
    }
    Ok(())
}

fn parse_json(bytes: &[u8]) -> serde_json::Result<Value> {
    let body = String::from_utf8_lossy(bytes);
    serde_json::from_str(body.strip_prefix('\u{feff}').unwrap_or(&body))
}

async fn tools(
    State(pool): State<SqlitePool>,
    peer: Option<Extension<Peer>>,
    body: Bytes,
) -> Response {
    let Ok(input) = parse_json(&body) else {
        return response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Invalid JSON","tools":[]}),
        );
    };
    if input.is_null() {
        return response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Cannot destructure property 'url' of '(intermediate value)' as it is null.","tools":[]}),
        );
    }
    let Some(raw) = text(&input["url"]) else {
        return failure(StatusCode::BAD_REQUEST, "url required");
    };
    // The guard has already authenticated this route; a local peer keeps self-hosted servers.
    let local = peer.is_some_and(|Extension(peer)| peer.local);
    match tokio::time::timeout(Duration::from_secs(8), probe(&pool, raw, local)).await {
        Ok(Ok(data)) => response(StatusCode::OK, data),
        Ok(Err(error)) => error,
        Err(_) => probe_error("timeout"),
    }
}
