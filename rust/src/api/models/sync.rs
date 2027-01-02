use super::super::{failure, response};
use super::{Model, SqlitePool, State, StatusCode, Value, caps, json, providers, text};
use crate::open_sse::lib::{NetworkPolicy, client};
use axum::Extension;
use axum::response::Response;
use std::collections::{HashMap, HashSet};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, UNIX_EPOCH},
};
use tokio::sync::{Mutex, Semaphore};
use tokio_util::sync::CancellationToken;

const STARTUP_DELAY: Duration = Duration::from_secs(60);
const INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const RETRY_DELAY: Duration = Duration::from_secs(30 * 60);
const URL: &str = "https://models.dev/api.json";
const FILE: &str = "model-catalog.json";
const RAW: &str = "model-catalog-raw.json";
const VERSION: u64 = 3;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const STAT_TTL: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(60);
const FAILED: &str = "Catalog sync failed";
const BUSY: &str = "sync in progress";
const ALIASES: &[(&str, &str)] = &[
    ("github", "github-copilot"),
    ("glm", "zai"),
    ("glm-cn", "zhipuai"),
    ("claude", "anthropic"),
    ("gemini", "google"),
    ("kimi", "moonshotai"),
    ("kimi-cn", "moonshotai-cn"),
    ("qwen", "alibaba"),
    ("qwen-cn", "alibaba-cn"),
    ("zhipu", "zhipuai"),
    ("hunyuan", "tencent"),
    ("doubao", "volcengine"),
    ("cloudflare-ai", "cloudflare-workers-ai"),
];

#[derive(Clone)]
pub(in crate::api::dashboard) struct SyncState {
    slot: Arc<Semaphore>,
    last: Arc<Mutex<Value>>,
    stop: CancellationToken,
}

impl Default for SyncState {
    fn default() -> Self {
        Self {
            stop: CancellationToken::new(),
            slot: Arc::new(Semaphore::new(1)),
            last: Arc::new(Mutex::new(
                json!({"lastSync":null,"lastError":null,"lastResult":null}),
            )),
        }
    }
}

pub(super) fn offline() -> bool {
    ["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"]
        .iter()
        .any(|key| std::env::var(key).is_ok_and(|v| {
            matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "on")
        }))
}

fn scheduled(port: u16) -> bool {
    use std::env::{var, var_os};
    // The isolated startup contract clears the environment and binds port zero.
    !cfg!(test)
        && port != 0
        && !var("MODEL_CATALOG_SYNC").is_ok_and(|v| v.eq_ignore_ascii_case("off"))
        && !var("NODE_ENV").is_ok_and(|v| v.eq_ignore_ascii_case("test"))
        && var_os("RUST_TEST_THREADS").is_none()
        && !matches!(
            var("NEXT_PHASE").as_deref(),
            Ok("phase-production-build" | "phase-export" | "phase-static" | "phase-test")
        )
        && !offline()
}

impl SyncState {
    pub(in crate::api::dashboard) fn new(stop: CancellationToken) -> Self {
        Self {
            stop,
            ..Self::default()
        }
    }

    pub(in crate::api::dashboard) fn start(
        self,
        pool: SqlitePool,
        port: u16,
    ) -> Option<tokio::task::JoinHandle<()>> {
        if !scheduled(port) {
            return None;
        }
        Some(tokio::spawn(async move {
            let startup = tokio::time::sleep(STARTUP_DELAY);
            if let Ok((_, disk)) = read(&pool).await {
                let mut last = self.last.lock().await;
                if last["lastSync"].is_null() {
                    for field in ["lastSync", "etag", "fileVersion"] {
                        last[field] = disk[field].clone();
                    }
                }
            }
            let mut delay = startup.deadline().saturating_duration_since(tokio::time::Instant::now());
            loop {
                tokio::select! {
                    biased;
                    _ = self.stop.cancelled() => break,
                    _ = tokio::time::sleep(delay) => (),
                }
                delay = if self.attempt(&pool).await.is_ok() {
                    INTERVAL
                } else {
                    RETRY_DELAY
                };
            }
        }))
    }

    async fn attempt(&self, pool: &SqlitePool) -> Result<Value, String> {
        let Ok(slot) = self.slot.clone().try_acquire_owned() else {
            let last = self.last.lock().await;
            return Err(text(&last["lastError"]).unwrap_or(BUSY).to_owned());
        };
        let slot = Arc::new(slot);
        let result = sync(pool, &self.stop, slot.clone()).await;
        let mut last = self.last.lock().await;
        match &result {
            Ok(value) => {
                last["lastSync"] = json!(chrono::Utc::now().timestamp_millis());
                last["lastError"] = Value::Null;
                last["lastResult"] = value.clone();
                if value["status"] == "updated" {
                    last["etag"] = value["etag"].clone();
                    last["fileVersion"] = json!(VERSION);
                }
            }
            Err(message) => last["lastError"] = json!(message),
        }
        result
    }
}

fn root(pool: &SqlitePool) -> Option<PathBuf> {
    let options = pool.connect_options();
    let db = options.get_filename().parent()?;
    let dir = db.parent()?;
    (db.ends_with("db") && !dir.as_os_str().is_empty()).then(|| dir.to_owned())
}

fn count(value: &Value) -> usize {
    value.as_object().map_or(0, |m| m.len())
}

fn load(file: &Path, meta: &fs::Metadata) -> Option<(Value, usize)> {
    if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
        return None;
    }
    let mut data = Vec::new();
    File::open(file)
        .ok()?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > MAX_BYTES {
        return None;
    }
    let v: Value = serde_json::from_slice(&data).ok()?;
    if !v["models"].is_object() || !v["providers"].is_object() {
        return None;
    }
    Some((v, data.len()))
}

#[derive(Clone, Default)]
pub(super) struct Catalog(Arc<Value>);

impl Catalog {
    pub(super) fn apply(&self, provider: &str, id: &str, caps: &mut Value) {
        if self.0.is_null() || provider.is_empty() || caps::pinned(provider, id) {
            return;
        }
        let normalized = base(id);
        let key = format!("{provider}:{normalized}");
        let modalities = &self.0["models"][key.as_str()];
        for field in ["vision", "pdf", "audioInput", "videoInput"] {
            if modalities[field] == true {
                caps[field] = true.into();
            }
        }
        let entries = &self.0["providers"][provider];
        let limits = entries
            .get(id)
            .filter(|v| v.is_object())
            .unwrap_or(&entries[normalized.as_str()]);
        for field in ["contextWindow", "maxOutput"] {
            if let Some(n) = limits[field].as_u64().filter(|n| *n > 0) {
                caps[field] = n.into();
            }
        }
    }
}

struct Cached {
    file: PathBuf,
    checked_at: Instant,
    modified: std::time::SystemTime,
    bytes: u64,
    catalog: Catalog,
}

static CACHE: std::sync::Mutex<Option<Cached>> = std::sync::Mutex::new(None);

fn local_catalog(dir: PathBuf) -> Option<Catalog> {
    let mut cache = CACHE.lock().ok()?;
    let file = dir.join(FILE);
    let now = Instant::now();
    if let Some(saved) = cache.as_ref()
        && saved.file == file
        && now.duration_since(saved.checked_at) < STAT_TTL
    {
        return Some(saved.catalog.clone());
    }
    let previous = cache.take().filter(|saved| saved.file == file);
    if !dir.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
        return None;
    }
    let modified = meta.modified().ok()?;
    if let Some(mut saved) = previous
        && saved.modified == modified && saved.bytes == meta.len()
    {
        saved.checked_at = now;
        let catalog = saved.catalog.clone();
        *cache = Some(saved);
        return Some(catalog);
    }
    let (mut value, _) = load(&file, &meta)?;
    value["prices"].take();
    let catalog = Catalog(Arc::new(value));
    *cache = Some(Cached {
        file,
        checked_at: now,
        modified,
        bytes: meta.len(),
        catalog: catalog.clone(),
    });
    Some(catalog)
}

pub(super) async fn catalog(pool: &SqlitePool) -> Catalog {
    let Some(dir) = root(pool) else {
        return Catalog::default();
    };
    tokio::task::spawn_blocking(move || local_catalog(dir))
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn snapshot(file: &Path) -> Option<Value> {
    let meta = file.symlink_metadata().ok()?;
    let (v, bytes) = load(file, &meta)?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some(json!({
        "etag":text(&v["etag"]).filter(|s| s.len() <= 1024 && !s.chars().any(char::is_control)),
        "fileVersion":v["v"].as_u64().unwrap_or(1),"lastSync":modified,
        "catalog":{"syncedAt":v["syncedAt"].as_i64(),"models":count(&v["models"]),
            "providers":count(&v["providers"]),"bytes":bytes}
    }))
}

async fn read(pool: &SqlitePool) -> Result<(PathBuf, Value), String> {
    let dir = root(pool).ok_or(FAILED)?;
    tokio::task::spawn_blocking(move || {
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Err(FAILED.to_owned());
        }
        let state = snapshot(&dir.join(FILE)).unwrap_or_default();
        Ok((dir, state))
    })
    .await
    .map_err(|_| FAILED)?
}

pub(in crate::api::dashboard) async fn status(
    State(pool): State<SqlitePool>,
    Extension(state): Extension<SyncState>,
) -> Response {
    let Ok((dir, disk)) = read(&pool).await else {
        return failure(StatusCode::SERVICE_UNAVAILABLE, FAILED);
    };
    let mut out = state.last.lock().await.clone();
    if out["lastSync"].is_null() {
        out["lastSync"] = disk["lastSync"].clone();
    }
    out["catalog"] = disk["catalog"].clone();
    for key in ["etag", "fileVersion"] {
        if !disk.is_null() || out.get(key).is_none() {
            out[key] = disk[key].clone();
        }
    }
    out["file"] = json!(dir.join(FILE).to_string_lossy());
    out["url"] = json!(URL);
    out["intervalMs"] = json!(INTERVAL.as_millis());
    out["running"] = json!(state.slot.available_permits() == 0);
    response(StatusCode::OK, out)
}

pub(in crate::api::dashboard) async fn run(
    State(pool): State<SqlitePool>,
    Extension(state): Extension<SyncState>,
) -> Response {
    // Keep the single writer until atomic replacement finishes even on disconnect.
    match tokio::spawn(async move { state.attempt(&pool).await }).await {
        Ok(Ok(result)) => response(StatusCode::OK, json!({"success":true,"result":result})),
        Ok(Err(message)) => failure(StatusCode::SERVICE_UNAVAILABLE, &message),
        Err(_) => failure(StatusCode::SERVICE_UNAVAILABLE, FAILED),
    }
}

async fn sync(
    pool: &SqlitePool,
    stop: &CancellationToken,
    slot: Arc<tokio::sync::OwnedSemaphorePermit>,
) -> Result<Value, String> {
    if offline() || stop.is_cancelled() {
        return Err(FAILED.into());
    }
    let (dir, disk) = read(pool).await?;
    let etag = text(&disk["etag"]).filter(|_| disk["fileVersion"] == VERSION);
    let download = tokio::select! {
        biased;
        _ = stop.cancelled() => return Err(FAILED.into()),
        result = tokio::time::timeout(TIMEOUT, fetch(pool, etag)) => {
            result.map_err(|_| "Catalog request timed out")??
        }
    };
    let Some((bytes, tag)) = download else {
        // A conditional response is valid only while the original snapshot still exists.
        let (_, current) = read(pool).await?;
        if current != disk || stop.is_cancelled() {
            return Err(FAILED.into());
        }
        return Ok(json!({"status":"unchanged"}));
    };
    let stop = stop.child_token();
    let _cancel_on_drop = stop.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        // A blocking writer can outlive its awaiting task.
        let _slot = slot;
        let result = save(&dir, bytes, tag, &stop)?;
        crate::open_sse::config::invalidate_catalog_prices(&dir.join(FILE));
        Ok::<_, ()>(result)
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED.to_owned())
}

async fn fetch(
    pool: &SqlitePool,
    etag: Option<&str>,
) -> Result<Option<(Vec<u8>, Option<String>)>, String> {
    let cfg = crate::db::get_settings(pool).await.map_err(|_| FAILED)?;
    let proxy = match cfg["outboundProxyEnabled"] {
        Value::Null | Value::Bool(false) => None,
        Value::Bool(true) => Some(text(&cfg["outboundProxyUrl"]).ok_or(FAILED)?),
        _ => return Err(FAILED.into()),
    };
    let url = reqwest::Url::parse(URL).map_err(|_| FAILED)?;
    let policy = NetworkPolicy {
        proxy,
        ..Default::default()
    };
    let http = client(&url, &policy, true).await.map_err(|_| FAILED)?;
    let mut request = http.get(url).header("accept", "application/json");
    if let Some(tag) = etag {
        request = request.header("if-none-match", tag);
    }
    let mut res = request.send().await.map_err(|_| FAILED)?;
    if res.status() == StatusCode::NOT_MODIFIED && etag.is_some() {
        return Ok(None);
    }
    if res.status() != StatusCode::OK {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let tag = res
        .headers()
        .get("etag")
        .and_then(|h| h.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= 1024)
        .map(str::to_owned);
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
        if data.len() + chunk.len() > MAX_BYTES {
            return Err(FAILED.into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(Some((data, tag)))
}

fn stage(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut file = File::create_new(path)?;
    let result = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

fn replace_catalog(dir: &Path, bytes: &[u8], slim: &[u8]) -> std::io::Result<()> {
    let id = uuid::Uuid::new_v4();
    let main = dir.join(format!(".{FILE}.{id}.tmp"));
    let raw = dir.join(format!(".{RAW}.{id}.tmp"));
    let backup = dir.join(format!(".{RAW}.{id}.bak"));
    let target = dir.join(RAW);
    stage(&main, bytes)?;
    let result = (|| {
        stage(&raw, slim)?;
        // Publish the ETag last so a failed update remains retryable.
        let previous = match fs::hard_link(&target, &backup) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => {
                let _ = fs::remove_file(&raw);
                return Err(e);
            }
        };
        if let Err(e) = fs::rename(&raw, &target) {
            let _ = fs::remove_file(&raw);
            if previous {
                let _ = fs::remove_file(&backup);
            }
            return Err(e);
        }
        if let Err(e) = fs::rename(&main, dir.join(FILE)) {
            if previous {
                fs::rename(&backup, &target)?;
            } else {
                fs::remove_file(&target)?;
            }
            return Err(e);
        }
        if previous {
            let _ = fs::remove_file(backup);
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(main);
    }
    result
}

fn save(
    dir: &Path,
    data: Vec<u8>,
    tag: Option<String>,
    stop: &CancellationToken,
) -> Result<Value, ()> {
    let catalog: Value = serde_json::from_slice(&data).map_err(|_| ())?;
    drop(data);
    let (mut out, raw) = build(&catalog).ok_or(())?;
    out["v"] = json!(VERSION);
    out["etag"] = json!(tag);
    out["syncedAt"] = json!(chrono::Utc::now().timestamp_millis());
    let bytes = serde_json::to_vec(&out).map_err(|_| ())?;
    let slim = serde_json::to_vec(&raw).map_err(|_| ())?;
    // Once replacement starts, finish both files or roll back.
    if bytes.len() > MAX_BYTES || slim.len() > MAX_BYTES || stop.is_cancelled() {
        return Err(());
    }
    replace_catalog(dir, &bytes, &slim).map_err(|_| ())?;
    if let Ok(mut cache) = CACHE.lock() {
        *cache = None;
    }
    Ok(json!({"status":"updated","etag":tag,"bytes":bytes.len(),
        "models":count(&out["models"]),"providers":count(&out["providers"])}))
}

fn base(id: &str) -> String {
    id.rsplit('/')
        .next()
        .unwrap_or(id)
        .split(':')
        .next()
        .unwrap_or_default()
        .to_lowercase()
}

fn alias(provider: &str) -> &str {
    ALIASES
        .iter()
        .find(|pair| pair.0 == provider)
        .map_or(provider, |pair| pair.1)
}

fn rates(cost: &Value) -> Option<Value> {
    let mut out = json!({});
    for (key, field) in [
        ("input", "input"),
        ("output", "output"),
        ("cache_read", "cached"),
        ("cache_write", "cache_creation"),
    ] {
        if cost[key].is_number() {
            out[field] = cost[key].clone();
        }
    }
    if out["input"].is_null() || out["output"].is_null() {
        return None;
    }
    out["reasoning"] = if cost["reasoning"].is_number() {
        cost["reasoning"].clone()
    } else {
        cost["output"].clone()
    };
    Some(out)
}

fn pricing(cost: &Value) -> Option<Value> {
    let mut out = rates(cost)?;
    for tier in cost["tiers"].as_array().into_iter().flatten() {
        if tier["tier"]["type"] == "context"
            && tier["tier"]["size"].is_number()
            && let Some(mut long) = rates(tier)
        {
            long["threshold"] = tier["tier"]["size"].clone();
            out["long_context"] = long;
            break;
        }
    }
    Some(out)
}

fn limits(out: &mut Value, provider: &str, id: &str, entry: &Value, model: Option<&Model>) {
    let current = model.map(|_| caps::infer(provider, id));
    for (key, field) in [("context", "contextWindow"), ("output", "maxOutput")] {
        if key == "context" && model.is_some_and(|m| m.options.context_length.is_some()) {
            continue;
        }
        let Some(n) = entry["limit"][key].as_f64().filter(|v| *v > 0.0) else {
            continue;
        };
        if let Some(old) = current.as_ref().and_then(|v| v[field].as_f64())
            && (n - old).abs() / old <= 0.1
        {
            continue;
        }
        out["providers"][provider][id][field] = entry["limit"][key].clone();
    }
}

fn build(catalog: &Value) -> Option<(Value, Value)> {
    let mut out = json!({"models":{},"providers":{},"prices":{}});
    let mut raw = json!({});
    let mut index = HashMap::new();
    let mut registered = HashSet::new();
    let mut minimax = HashSet::new();
    for p in providers::ALL.iter() {
        if p.models.is_some_and(|models| !models.is_empty()) {
            registered.insert(p.id);
        }
    }
    let mut budget = MAX_BYTES;
    for (provider, details) in catalog.as_object()? {
        if provider.trim().is_empty() || provider.len() > 256 {
            return None;
        }
        let mut locals = vec![provider.as_str()];
        for &(local, upstream) in ALIASES {
            if upstream == provider.as_str() && registered.contains(local) {
                locals.push(local);
            }
        }
        if details.is_null() || details.as_object()?.get("models").is_none_or(Value::is_null) {
            continue;
        }
        let mut by_id = HashMap::new();
        raw[provider.as_str()] = json!({});
        for (id, entry) in details["models"].as_object()? {
            if entry.is_null() || entry.as_object()?.is_empty() || id.trim().is_empty() {
                continue;
            }
            budget = budget.checked_sub((provider.len() + id.len() + 128) * locals.len())?;
            let mut inputs = Vec::new();
            let mut declared = json!({});
            for input in entry["modalities"]["input"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let s = input.as_str()?;
                if s != "text" {
                    inputs.push(s);
                }
                let field = match s {
                    "image" => "vision",
                    "pdf" => "pdf",
                    "audio" => "audioInput",
                    "video" => "videoInput",
                    _ => continue,
                };
                declared[field] = json!(true);
            }
            let mut slim = json!({"i":inputs});
            for (key, field) in [("context", "c"), ("output", "o")] {
                if entry["limit"][key].is_number() {
                    slim[field] = entry["limit"][key].clone();
                }
            }
            if entry["reasoning"] == true {
                slim["r"] = json!(true);
            }
            raw[provider.as_str()][id.as_str()] = slim;
            if !registered.contains(provider.as_str()) {
                limits(&mut out, provider, id, entry, None);
            }
            // First declaration wins for modalities and price; last wins for limits.
            let normalized = base(id);
            if by_id.insert(normalized.clone(), entry).is_some() {
                continue;
            }
            let price = pricing(&entry["cost"]);
            for local in &locals {
                let key = format!("{local}:{normalized}");
                if let Some(rates) = &price {
                    out["prices"][key.as_str()] = rates.clone();
                }
                if count(&declared) > 0 {
                    out["models"][key.as_str()] = declared.clone();
                }
            }
        }
        index.insert(provider.as_str(), by_id);
    }
    if index.values().all(HashMap::is_empty) {
        return None;
    }
    for p in providers::ALL.iter() {
        let Some(by_id) = index.get(p.id).or_else(|| index.get(alias(p.id))) else {
            continue;
        };
        for model in p.models.unwrap_or_default() {
            let id = base(model.id);
            if let Some(entry) = by_id.get(&id) {
                limits(&mut out, p.id, model.id, entry, Some(model));
            }
            if p.id == "minimax" {
                minimax.insert(id);
            }
        }
    }
    if let Some(entries) = index.get("minimax") {
        for (id, entry) in entries {
            if !minimax.contains(id) {
                limits(&mut out, "minimax", id, entry, None);
            }
        }
    }
    // A nonempty feed can still contain no usable catalog data.
    if ["models", "providers", "prices"].iter().all(|key| count(&out[*key]) == 0) {
        return None;
    }
    Some((out, raw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    #[tokio::test]
    async fn cancelled_refresh_preserves_last_success_and_releases_slot() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let pool = SqlitePoolOptions::new().connect_lazy_with(
            SqliteConnectOptions::new().filename(dir.join("db/catalog.sqlite")),
        );
        let state = SyncState::default();
        let data = br#"{"example":{"models":{"one":{"limit":{"context":4096}}}}}"#;
        let result = save(dir, data.to_vec(), Some("old".into()), &state.stop).unwrap();
        let previous = json!({"lastSync":1,"lastResult":result,"lastError":null});
        *state.last.lock().await = previous.clone();
        let main = fs::read(dir.join(FILE)).unwrap();
        let raw = fs::read(dir.join(RAW)).unwrap();

        state.stop.cancel();
        assert_eq!(state.attempt(&pool).await, Err(FAILED.to_owned()));
        assert_eq!(state.slot.available_permits(), 1);
        let last = state.last.lock().await.clone();
        assert_eq!(last["lastError"], FAILED);
        assert_eq!(last["lastSync"], previous["lastSync"]);
        assert_eq!(last["lastResult"], previous["lastResult"]);

        let next = br#"{"example":{"models":{"two":{"limit":{"context":8192}}}}}"#;
        assert!(save(dir, next.to_vec(), Some("new".into()), &state.stop).is_err());
        assert_eq!(fs::read(dir.join(FILE)).unwrap(), main);
        assert_eq!(fs::read(dir.join(RAW)).unwrap(), raw);
    }
}
