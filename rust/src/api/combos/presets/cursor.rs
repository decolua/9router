use crate::{
    db,
    open_sse::{executors::cursor_catalog, lib::{NetworkPolicy, client}},
};
use reqwest::Url;
use serde_json::Value;
use sqlx::SqlitePool;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const ENDPOINT: &str = "https://agent.api5.cursor.sh/agent.v1.AgentService/GetUsableModels";
const CURSOR_TIMEOUT: Duration = Duration::from_secs(10);
const LIMIT: usize = 4 * 1024 * 1024;

static FETCH: Mutex<()> = Mutex::const_new(());

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}

pub(super) async fn live(pool: &SqlitePool) -> Option<Arc<[String]>> {
    if ["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"]
        .iter()
        .any(|k| {
            std::env::var(k).is_ok_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "on")
            })
        })
    {
        return None;
    }
    tokio::time::timeout(CURSOR_TIMEOUT, resolve(pool))
        .await
        .ok()?
}

async fn resolve(pool: &SqlitePool) -> Option<Arc<[String]>> {
    let _guard = FETCH.lock().await;
    let account = db::get_provider_connections(pool, Some("cursor"), Some(true))
        .await
        .ok()?
        .into_iter()
        .next()?;
    let id = text(&account["id"])?;
    let extra = &account["providerSpecificData"];
    let machine = text(&extra["machineId"])?;
    let raw = text(&account["accessToken"])?;
    let secret = raw.split("::").nth(1).unwrap_or(raw);
    if secret.trim().is_empty()
        || [raw, secret]
            .iter()
            .any(|t| t.starts_with("cursor-safe-storage:v1:"))
    {
        return None;
    }
    if let Some(ids) = cursor_catalog::cached_ids(machine, secret) {
        return Some(ids);
    }
    // Direct RPC only: never bypass a configured proxy or relay.
    if !matches!(extra["strictProxy"], Value::Null | Value::Bool(false))
        || !matches!(
            extra["connectionProxyEnabled"],
            Value::Null | Value::Bool(false)
        )
        || ["connectionProxyPoolId", "proxyPoolId"]
            .iter()
            .any(|&k| !extra[k].is_null() && !matches!(extra[k].as_str(), Some("" | "__none__")))
        || (!extra["proxyPoolIds"].is_null()
            && !extra["proxyPoolIds"].as_array().is_some_and(Vec::is_empty))
        || text(&extra["vercelRelayUrl"]).is_some()
        || !matches!(
            db::get_settings(pool).await.ok()?["outboundProxyEnabled"],
            Value::Null | Value::Bool(false)
        )
    {
        return None;
    }
    let fetched = Instant::now();
    let url = Url::parse(ENDPOINT).ok()?;
    let http = client(&url, &NetworkPolicy::default(), true).await.ok()?;
    if db::get_provider_connection_by_id(pool, id).await.ok()?? != account {
        return None;
    }
    use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY, SHA256, digest};
    use uuid::Uuid;
    let mut hash = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    hash.update(Uuid::NAMESPACE_DNS.as_bytes());
    hash.update(secret.as_bytes());
    let mut session = [0u8; 16];
    session.copy_from_slice(&hash.finish().as_ref()[..16]);
    session[6] = session[6] & 15 | 0x50;
    session[8] = session[8] & 63 | 0x80;
    let client_key: String = digest(&SHA256, secret.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let req = http
        .post(url)
        .timeout(CURSOR_TIMEOUT)
        .bearer_auth(secret)
        .header("accept", "application/proto")
        .header("content-type", "application/proto")
        .header("user-agent", "connect-es/1.6.1")
        .header("x-amzn-trace-id", format!("Root={}", Uuid::new_v4()))
        .header("x-client-key", client_key)
        .header("x-cursor-checksum", cursor_checksum(machine))
        .header("x-cursor-client-version", "3.12.17")
        .header(
            "x-cursor-client-commit",
            "0fb762053c34788bb7760d5673f8a6d4c8589d50",
        )
        .header("x-cursor-client-type", "ide")
        .header("x-cursor-client-os", std::env::consts::OS)
        .header(
            "x-cursor-client-arch",
            if cfg!(target_arch = "aarch64") {
                "aarch64"
            } else {
                "x64"
            },
        )
        .header("x-cursor-client-device-type", "desktop")
        .header("x-cursor-config-version", Uuid::new_v4().to_string())
        .header("x-cursor-timezone", "UTC")
        .header("x-ghost-mode", (extra["ghostMode"] != false).to_string())
        .header("x-request-id", Uuid::new_v4().to_string())
        .header("x-session-id", Uuid::from_bytes(session).to_string())
        .body(Vec::new());
    let mut res = req.send().await.ok()?;
    if res.status() != reqwest::StatusCode::OK
        || res.content_length().is_some_and(|n| n > LIMIT as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if chunk.len() > LIMIT - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    if db::get_provider_connection_by_id(pool, id).await.ok()?? != account {
        return None;
    }
    let models = cursor_catalog::parse(&bytes, machine, secret).ok()?;
    cursor_catalog::Catalog::new(machine, secret, fetched, &models).publish()
}

fn cursor_checksum(machine: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let timestamp = (chrono::Utc::now().timestamp_millis() / 1_000_000) as u32;
    // JavaScript masks shift counts to five bits, including the first two bytes.
    let mut previous = 165u8;
    let mut bits = 0u64;
    for (i, shift) in [8, 0, 24, 16, 8, 0].into_iter().enumerate() {
        previous = (previous ^ (timestamp >> shift) as u8).wrapping_add(i as u8);
        bits = (bits << 8) | u64::from(previous);
    }
    let mut value: String = (0..8)
        .rev()
        .map(|i| ALPHABET[((bits >> (6 * i)) & 63) as usize] as char)
        .collect();
    value.push_str(machine);
    value
}
