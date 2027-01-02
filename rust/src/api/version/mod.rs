use crate::{api::auto_options, cli::{CLI_VERSION, NPM_PACKAGE}, proxy::Peer};
use axum::{
    Extension, Json, Router,
    http::{HeaderMap, StatusCode, header::AUTHORIZATION},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

const NPM_REGISTRY: &str = "https://registry.npmjs.org";
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
const CACHE_TTL: Duration = Duration::from_secs(3600);
const MAX_METADATA_BYTES: usize = 256 * 1024;
const MAX_VERSION_BYTES: usize = 256;
const SHUTDOWN_DELAY: Duration = Duration::from_millis(500);
const DISTRIBUTION: Option<&str> = option_env!("ROUTER9_DISTRIBUTION");

struct Lookup {
    completed: Instant,
    version: Option<String>,
}

static CACHE: Mutex<Option<Lookup>> = Mutex::const_new(None);

pub fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/version", auto_options!(get(version)))
        .route("/api/shutdown", auto_options!(post(shutdown)))
        .route("/api/version/shutdown", auto_options!(post(version_shutdown)))
        .route("/api/version/update", auto_options!(post(update)))
}

#[derive(Deserialize)]
struct Metadata {
    name: String,
    version: String,
}

fn numeric(part: &str) -> Option<u64> {
    if (part.len() > 1 && part.starts_with('0')) || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

fn valid_ids(ids: &str, prerelease: bool) -> bool {
    ids.split('.').all(|id| {
        !id.is_empty()
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !(prerelease
                && id.len() > 1
                && id.starts_with('0')
                && id.bytes().all(|b| b.is_ascii_digit()))
    })
}

fn version_core(value: &str) -> Option<[u64; 3]> {
    if value.len() > MAX_VERSION_BYTES {
        return None;
    }
    let base = match value.split_once('+') {
        Some((base, build)) if valid_ids(build, false) => base,
        Some(_) => return None,
        None => value,
    };
    let core = match base.split_once('-') {
        Some((core, pre)) if valid_ids(pre, true) => core,
        Some(_) => return None,
        None => base,
    };
    let mut parts = core.split('.');
    let numbers = [
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
    ];
    parts.next().is_none().then_some(numbers)
}

async fn fetch_latest() -> Option<String> {
    let mut response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(LOOKUP_TIMEOUT)
        .build()
        .ok()?
        .get(format!("{NPM_REGISTRY}/{NPM_PACKAGE}/latest"))
        .send()
        .await
        .ok()?;
    if response.status() != StatusCode::OK {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_METADATA_BYTES - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let metadata: Metadata = serde_json::from_slice(&bytes).ok()?;
    if metadata.name != NPM_PACKAGE {
        return None;
    }
    version_core(&metadata.version)?;
    Some(metadata.version)
}

fn offline() -> bool {
    ["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"]
        .iter()
        .any(|key| {
            std::env::var(key).is_ok_and(|value| {
                matches!(value.trim().to_ascii_lowercase().as_str(), "true" | "1" | "on")
            })
        })
}

async fn latest() -> Option<String> {
    if DISTRIBUTION != Some("npm") || offline() {
        return None;
    }
    let requested = Instant::now();
    let mut cache = CACHE.lock().await;
    if let Some(last) = cache.as_ref() {
        // Share failures only with callers already waiting for this lookup.
        if last.completed >= requested || (last.version.is_some() && last.completed.elapsed() < CACHE_TTL) {
            return last.version.clone();
        }
    }
    let version = fetch_latest().await;
    *cache = Some(Lookup {
        completed: Instant::now(),
        version: version.clone(),
    });
    version
}

fn newer(candidate: &str) -> bool {
    let Some((next, current)) = version_core(candidate).zip(version_core(CLI_VERSION)) else {
        return false;
    };
    // JS compares only three dot-separated numbers; a suffix makes the patch NaN.
    next[..2] > current[..2]
        || (next[..2] == current[..2]
            && !candidate.contains(['-', '+'])
            && !CLI_VERSION.contains(['-', '+'])
            && next[2] > current[2])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VersionStatus {
    current_version: &'static str,
    latest_version: Option<String>,
    has_update: bool,
}

async fn version() -> Json<VersionStatus> {
    let latest = tokio::time::timeout(LOOKUP_TIMEOUT, latest())
        .await
        .ok()
        .flatten();
    Json(VersionStatus {
        current_version: CLI_VERSION,
        has_update: latest.as_deref().is_some_and(newer),
        latest_version: latest,
    })
}

type ActionResponse = (StatusCode, Json<Value>);

fn action(status: StatusCode, message: &str) -> ActionResponse {
    (status, Json(json!({ "success": status.is_success(), "message": message })))
}

fn require_local(peer: Option<Extension<Peer>>) -> Result<(), ActionResponse> {
    if peer.is_some_and(|Extension(peer)| peer.local) {
        return Ok(());
    }
    Err(action(StatusCode::FORBIDDEN, "Local access required"))
}

fn production() -> bool {
    std::env::var("NODE_ENV").as_deref() == Ok("production")
}

type ShutdownSlot = Arc<Mutex<Option<CancellationToken>>>;

async fn shutdown(
    peer: Option<Extension<Peer>>,
    slot: Option<Extension<ShutdownSlot>>,
    headers: HeaderMap,
) -> ActionResponse {
    if production() {
        return action(StatusCode::FORBIDDEN, "Not allowed in production");
    }
    schedule_shutdown(peer, slot, Some(headers)).await
}

async fn version_shutdown(
    peer: Option<Extension<Peer>>,
    slot: Option<Extension<ShutdownSlot>>,
) -> ActionResponse {
    schedule_shutdown(peer, slot, None).await
}

async fn schedule_shutdown(
    peer: Option<Extension<Peer>>,
    slot: Option<Extension<ShutdownSlot>>,
    headers: Option<HeaderMap>,
) -> ActionResponse {
    if let Err(error) = require_local(peer) {
        return error;
    }
    let message = if let Some(headers) = headers {
        let values = headers.get_all(AUTHORIZATION);
        let mut values = values.iter();
        let bearer = values
            .next()
            .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
        let authorized = std::env::var("SHUTDOWN_SECRET")
            .is_ok_and(|secret| !secret.is_empty() && bearer == Some(secret.as_bytes()));
        if !authorized || values.next().is_some() {
            return action(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        "Shutting down..."
    } else {
        "Shutting down for manual update..."
    };
    let Some(Extension(slot)) = slot else {
        return action(StatusCode::SERVICE_UNAVAILABLE, "Shutdown is unavailable");
    };
    let Some(stop) = slot.lock().await.take().filter(|stop| !stop.is_cancelled()) else {
        return action(StatusCode::SERVICE_UNAVAILABLE, "Shutdown already in progress");
    };
    tokio::spawn(async move {
        tokio::select! {
            _ = stop.cancelled() => (),
            _ = tokio::time::sleep(SHUTDOWN_DELAY) => {
                if !stop.is_cancelled() {
                    stop.cancel();
                    eprintln!("Shutdown API: {message}");
                }
            },
        }
    });
    action(StatusCode::OK, message)
}

static UPDATE_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn update_requested() -> bool {
    UPDATE_READY.load(std::sync::atomic::Ordering::Acquire)
}

async fn update(
    peer: Option<Extension<Peer>>,
    slot: Option<Extension<ShutdownSlot>>,
    auth: Option<Extension<crate::lib::auth::AuthState>>,
    headers: HeaderMap,
) -> ActionResponse {
    if !production() {
        return action(
            StatusCode::FORBIDDEN,
            "Update is only available in production build (9router CLI)",
        );
    }
    if !peer.as_ref().is_some_and(|Extension(p)| p.local && !p.via_proxy && p.socket.is_some_and(|ip| ip.is_loopback()))
        || !crate::api::keys::same_origin(&headers)
        || !auth.is_some_and(|Extension(state)| state.session(&headers).is_some())
    { return action(StatusCode::FORBIDDEN, "Direct admin session required"); }
    match DISTRIBUTION {
        Some("docker") => return action(StatusCode::FORBIDDEN, "Replace the Docker image to update"),
        Some("native") => {
            return action(
                StatusCode::FORBIDDEN,
                "Automatic updates are unavailable for native installations. Back up your data and install a verified release manually.",
            );
        }
        Some("npm") => (),
        _ => return action(StatusCode::FORBIDDEN, "No trusted native update source is configured"),
    }
    if offline() {
        return action(StatusCode::SERVICE_UNAVAILABLE, "Update checks are disabled offline");
    }
    if let Some(Extension(slot)) = &slot {
        if slot.lock().await.as_ref().is_none_or(|stop| stop.is_cancelled()) {
            return action(StatusCode::CONFLICT, "Shutdown already in progress");
        }
    }
    let Ok(cache) = CACHE.try_lock() else {
        return action(StatusCode::CONFLICT, "Version check in progress");
    };
    let Some(candidate) = cache.as_ref()
        .filter(|lookup| lookup.completed.elapsed() < CACHE_TTL)
        .and_then(|lookup| lookup.version.as_deref())
    else {
        return action(StatusCode::SERVICE_UNAVAILABLE, "No current package metadata available");
    };
    if version_core(CLI_VERSION).is_none() || CLI_VERSION.contains(['-', '+'])
        || candidate.contains(['-', '+'])
    {
        return action(StatusCode::SERVICE_UNAVAILABLE, "Cannot verify a stable package version");
    }
    if !newer(candidate) {
        return action(StatusCode::CONFLICT, "No newer package available");
    }
    // Registry metadata cannot authenticate a platform binary or its SHA-256 digest.
    if std::env::var("ROUTER9_PREPARED_VERSION").ok().as_deref() != Some(candidate)
        || std::env::var_os("ROUTER9_SERVER_CHILD").is_none()
    { return action(StatusCode::SERVICE_UNAVAILABLE, "Verified native update package unavailable"); }
    drop(cache);
    let Some(Extension(slot)) = slot else { return action(StatusCode::SERVICE_UNAVAILABLE, "Shutdown is unavailable"); };
    let Some(stop) = slot.lock().await.take().filter(|s| !s.is_cancelled()) else {
        return action(StatusCode::CONFLICT, "Shutdown already in progress");
    };
    UPDATE_READY.store(true, std::sync::atomic::Ordering::Release);
    tokio::spawn(async move { tokio::time::sleep(SHUTDOWN_DELAY).await; stop.cancel(); });
    action(StatusCode::OK, "Updater started. This app will exit shortly.")
}
