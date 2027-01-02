use super::reply;
use crate::open_sse::translator::RequestFormat;
use axum::{http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as RegistryLock, Weak},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    sync::{Mutex, Semaphore},
    time::timeout,
};

const DEADLINE: Duration = Duration::from_secs(5);
const MANIFEST_LIMIT: u64 = 64 * 1024;
const ENTRY: &str = "dist/core/library.js";
const PACKAGE: &str = "node_modules/pxpipe-proxy";

pub(super) const MAX_FRAME: usize = 32 * 1024 * 1024;
const DEFAULT_MIN_CHARS: u64 = 25_000;
const DEFAULT_TIMEOUT_MS: u64 = 15_000;

// Parent-only IPC; no listener or installation command.
const WORKER: &str = r#"
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
const {transformAnthropicMessages: transform} = await import(pathToFileURL(process.argv[1]).href);
if (typeof transform !== 'function') process.exit(1);
const lines = createInterface({input: process.stdin});
lines.once('close', () => process.exit(0));
process.stdout.write('R');
for await (const line of lines) {
    if (line !== 'health') {
        const {body, model, minCompressChars} = JSON.parse(line);
        let output, info, cache;
        try {
            const result = await transform({body: new TextEncoder().encode(JSON.stringify(body)),
                model, options:{minCompressChars}});
            if (typeof result?.applied !== 'boolean') process.exit(1);
            if (result.applied) {
                if (!(result.body instanceof Uint8Array) || !result.body.byteLength) process.exit(1);
                ({body: output, info, cache} = result);
            }
        } catch { process.exit(1); }
        const fields = [output?.byteLength, info?.compressedChars, info?.imageCount,
            info?.imageBytes, info?.baselineTokens, info?.imageTokens, info?.imagePixels,
            Number(cache?.ownsCacheControl === true)];
        const header = Buffer.alloc(fields.length * 4);
        fields.forEach((n, i) => header.writeUInt32BE(Number.isSafeInteger(n) && n >= 0 ? n : 0, i * 4));
        process.stdout.write(header);
        if (output?.byteLength) process.stdout.write(output);
        continue;
    }
    const model = 'claude-fable-5';
    const body = new TextEncoder().encode(JSON.stringify({model, max_tokens:16,
        messages:[{role:'user',content:'ping'}]}));
    const result = await transform({body, model});
    process.stdout.write(typeof result?.applied === 'boolean' && result.body instanceof Uint8Array ? 'Y' : 'N');
}
"#;

#[derive(Clone, Default)]
pub(super) struct Runtime(Arc<Mutex<Option<Worker>>>, Arc<tokio::sync::RwLock<InstallState>>);

#[derive(Default)]
struct InstallState {
    recovery_required: bool,
}

#[derive(PartialEq)]
pub(super) enum Action {
    Start,
    Restart,
    Stop,
    Health,
}

struct Worker {
    child: Option<Child>,
    version: String,
    sessions: super::messages::Sessions,
    dir: PathBuf,
    loaded: i64,
    since: Instant,
}

struct Install {
    root: PathBuf,
    version: String,
}

fn inspect(root: &Path) -> Option<Install> {
    let root = root.canonicalize().ok()?;
    let dir = root.join("pxpipe");
    if dir.join("node_modules").symlink_metadata().is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
        return super::install::configured(&dir).ok()?.then(|| Install {
            root: dir,
            version: super::install::PROXY.to_owned(),
        });
    }
    let package = dir.join(PACKAGE);
    let manifest = package.join("package.json");
    let entry = package.join(ENTRY);
    for path in [&manifest, &entry] {
        if !path.is_file() || path.canonicalize().ok()? != *path {
            return None;
        }
    }
    let mut bytes = Vec::new();
    File::open(manifest)
        .ok()?
        .take(MANIFEST_LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MANIFEST_LIMIT {
        return None;
    }
    let data: Value = serde_json::from_slice(&bytes).ok()?;
    let version = data["version"].as_str()?;
    if data["name"] != "pxpipe-proxy"
        || version.is_empty()
        || version.len() > 64
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
    {
        return None;
    }
    Some(Install {
        root: dir,
        version: version.to_owned(),
    })
}

pub(super) fn supported_legacy(root: &Path) -> bool {
    inspect(root).is_some_and(|pkg| pkg.native())
}

fn node_name() -> &'static str {
    if cfg!(windows) { "node.exe" } else { "node" }
}

fn valid_node(path: &Path) -> Option<PathBuf> {
    let path = fs::canonicalize(path).ok()?;
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || path.file_name()?.to_str()? != node_name() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(path)
}

fn node_candidates() -> Vec<PathBuf> {
    let name = node_name();
    let mut candidates = Vec::new();
    if let Some(value) = std::env::var_os("PXPIPE_NODE").filter(|value| !value.is_empty()) {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            candidates.push(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&paths)
            .filter(|path| path.is_absolute())
            .map(|path| path.join(name)));
    }
    #[cfg(unix)]
    {
        for dir in ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"] {
            candidates.push(Path::new(dir).join(name));
        }
        if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
            let home = PathBuf::from(home);
            for dir in [".local/bin", ".volta/bin", ".asdf/shims", ".fnm/current/bin"] {
                candidates.push(home.join(dir).join(name));
            }
            if let Ok(entries) = fs::read_dir(home.join(".nvm/versions/node")) {
                let mut dirs: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
                let version = |path: &Path| -> (u64, u64, u64) {
                    let text = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
                    let mut parts = text.trim_start_matches('v').split('.');
                    let number = |part: Option<&str>| -> u64 {
                        let digits: String = part.unwrap_or_default().chars().take_while(char::is_ascii_digit).collect();
                        digits.parse().unwrap_or(0)
                    };
                    (number(parts.next()), number(parts.next()), number(parts.next()))
                };
                dirs.sort_by(|left, right| version(right).cmp(&version(left)).then_with(|| right.cmp(left)));
                for dir in dirs {
                    candidates.push(dir.join("bin").join(name));
                }
            }
        }
    }
    #[cfg(windows)]
    {
        for key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(key).filter(|value| !value.is_empty()) {
                candidates.push(PathBuf::from(base).join("nodejs").join(name));
            }
        }
        if let Some(base) = std::env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty()) {
            candidates.push(PathBuf::from(base).join("Programs/nodejs").join(name));
        }
    }
    candidates
}

fn node() -> Option<PathBuf> {
    node_candidates().into_iter().find_map(|path| valid_node(&path))
}

fn error(code: &str, message: &str) -> Response {
    reply(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({"code":code,"error":message}),
    )
}

impl Install {
    fn native(&self) -> bool {
        self.version == super::install::PROXY
    }
}

impl Worker {
    async fn launch(bin: Option<&Path>, install: &Install) -> Option<Self> {
        let child = if install.native() {
            if !tokio::task::spawn_blocking(super::font::font_available).await.ok()? {
                return None;
            }
            None
        } else {
            Some(Self::launch_legacy(bin?, install).await?)
        };
        Some(Self {
            child,
            version: install.version.clone(),
            sessions: Default::default(),
            dir: install.root.clone(),
            loaded: chrono::Utc::now().timestamp_millis(),
            since: Instant::now(),
        })
    }

    async fn launch_legacy(bin: &Path, install: &Install) -> Option<Child> {
        let modules = install.root.join("node_modules");
        let scope = modules.to_str()?;
        if scope.contains(['*', ',']) {
            return None;
        }
        let mut child = Command::new(bin)
            .env_clear()
            .current_dir(&install.root)
            .arg("--permission")
            .arg(format!("--allow-fs-read={scope}"))
            .args(["--input-type=module", "-e", WORKER, "--"])
            .arg(install.root.join(PACKAGE).join(ENTRY))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        if child.stdout.as_mut()?.read_u8().await.ok()? != b'R' || child.try_wait().ok()?.is_some()
        {
            return None;
        }
        Some(child)
    }

    fn native(frame: &[u8], sessions: &mut super::messages::Sessions) -> Option<Native> {
        use super::{messages, factsheet, pin, profile::Profile, slab};
        fn has_marker(value: &Value) -> bool {
            match value {
                Value::Object(fields) => !value["cache_control"].is_null() || fields.values().any(has_marker),
                Value::Array(items) => items.iter().any(has_marker),
                _ => false,
            }
        }
        if !live() { return None; }
        let mut request: Value = serde_json::from_slice(frame).ok()?;
        let Some(profile) = Profile::resolve(request["model"].as_str()?) else {
            return Some(Native::Skipped("unsupported_model"));
        };
        let threshold = request["minCompressChars"].as_u64()?;
        let body = &mut request["body"];
        if body["messages"].as_array()?.iter().any(|m| !m.is_object() || !matches!(m["role"].as_str(), Some("user" | "assistant"))
            || !(m["content"].is_string() || m["content"].is_array())) { return None; }
        let pins = if frame.windows(6).any(|part| part == b"pxpipe") { pin::take(body) } else { None };
        let key = messages::session_key(body["messages"].as_array()?);
        let mut reason = "passthrough";
        let (index, slab) = slab::apply(body, threshold, profile, &mut reason)?;
        let messages = body["messages"].as_array_mut()?;
        let stats = messages::transform(messages, index, key, profile, sessions, factsheet::sheet)?;
        if !live() { return None; }
        if reason == "image_budget" || slab.image_count + stats.image_count == 0 {
            return Some(Native::Skipped(reason));
        }
        if let Some(pin) = pins {
            let content = &mut messages.last_mut()?["content"];
            if let Some(s) = content.as_str() { *content = Value::Array(vec![messages::text(s)]); }
            content.as_array_mut()?.push(pin);
        }
        let (count, bytes) = messages::native(messages);
        if count > messages::MAX_IMAGES || bytes > messages::MAX_BYTES { return None; }
        let data = serde_json::to_vec(body).ok()?;
        if data.len() > MAX_FRAME { return None; }
        let metrics = Metrics {
            imaged: (slab.compressed_chars + stats.compressed_chars).try_into().ok()?,
            images: (slab.image_count + stats.image_count).try_into().ok()?,
            bytes: (slab.image_bytes + stats.image_bytes).try_into().ok()?,
            baseline: 0,
            tokens: 0,
            pixels: (slab.image_pixels + stats.image_pixels).try_into().ok()?,
            cache: has_marker(body),
            native: true,
            reason: "applied",
        };
        Some(Native::Applied(data, metrics))
    }

    async fn run_native(&mut self, frame: &[u8]) -> Option<Native> {
        static RENDER: Semaphore = Semaphore::const_new(1);
        let permit = RENDER.acquire().await.ok()?;
        let input = frame.to_vec();
        let mut sessions = self.sessions.clone();
        let cancel = tokio_util::sync::CancellationToken::new();
        let _guard = cancel.clone().drop_guard();
        let (result, sessions) = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            CANCEL.with(|slot| slot.replace(Some(cancel)));
            let result = Self::native(&input, &mut sessions);
            CANCEL.with(|slot| slot.take());
            Some((result?, sessions))
        }).await.ok()??;
        self.sessions = sessions;
        Some(result)
    }

    async fn transform(&mut self, frame: &[u8]) -> Option<(Vec<u8>, Metrics)> {
        let Some(child) = self.child.as_mut() else {
            let Some(result) = self.run_native(frame).await else {
                return Some((Vec::new(), Metrics { reason: "transform_error", ..Default::default() }));
            };
            match result {
                Native::Applied(data, metrics) => return Some((data, metrics)),
                Native::Skipped(reason) => return Some((Vec::new(), Metrics { reason, ..Default::default() })),
            }
        };
        if child.try_wait().ok()?.is_some() { return None; }
        child.stdin.as_mut()?.write_all(frame).await.ok()?;
        let stdout = child.stdout.as_mut()?;
        let size = stdout.read_u32().await.ok()? as usize;
        if size > MAX_FRAME {
            return None;
        }
        let metrics = Metrics {
            imaged: stdout.read_u32().await.ok()?,
            images: stdout.read_u32().await.ok()?,
            bytes: stdout.read_u32().await.ok()?,
            baseline: stdout.read_u32().await.ok()?,
            tokens: stdout.read_u32().await.ok()?,
            pixels: stdout.read_u32().await.ok()?,
            cache: stdout.read_u32().await.ok()? == 1,
            native: false,
            reason: "passthrough",
        };
        let mut data = vec![0; size];
        stdout.read_exact(&mut data).await.ok()?;
        Some((data, metrics))
    }

    async fn probe(&mut self) -> Option<bool> {
        let Some(child) = self.child.as_mut() else {
            let probe = serde_json::to_vec(&json!({
                "model":"claude-fable-5", "minCompressChars":DEFAULT_MIN_CHARS,
                "body":{"system":"abcdef0123456789".repeat((DEFAULT_MIN_CHARS as usize).div_ceil(16)),
                    "messages":[{"role":"user","content":"ping"}]}
            })).ok()?;
            let saved = self.sessions.clone();
            let result = self.run_native(&probe).await;
            self.sessions = saved;
            return Some(matches!(result, Some(Native::Applied(data, metrics))
                if !data.is_empty() && metrics.images > 0 && metrics.bytes > 0));
        };
        child.stdin.as_mut()?.write_all(b"health\n").await.ok()?;
        match child.stdout.as_mut()?.read_u8().await.ok()? {
            b'Y' => Some(true),
            b'N' => Some(false),
            _ => None,
        }
    }
}

fn npm_available() -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    let name = if cfg!(windows) { "npm.cmd" } else { "npm" };
    std::env::split_paths(&paths)
        .filter(|dir| dir.is_absolute())
        .any(|dir| {
            let Ok(meta) = fs::metadata(dir.join(name)) else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return false;
                }
            }
            meta.is_file()
        })
}

fn view(slot: &Option<Worker>, install: Option<&Install>, available: bool, npm: bool) -> Value {
    json!({
        "mode":"library", "runtimeAvailable":available, "installed":install.is_some(),
        "installing":false, "version":install.map(|i| &i.version), "path":null,
        "running":slot.is_some(), "loadedAt":slot.as_ref().map(|w| w.loaded),
        "uptimeMs":slot.as_ref().map_or(0, |w| w.since.elapsed().as_millis()),
        "npmAvailable":npm
    })
}

async fn health(slot: &mut Option<Worker>, install: Option<&Install>) -> Value {
    let version = install.map(|i| format!("v{}", i.version));
    let mut checks = vec![json!({
        "id":"installed","label":"PXPIPE installed","ok":install.is_some(),"detail":version
    })];
    let failure = if install.is_none() {
        Some("pxpipe not installed")
    } else {
        checks.push(json!({
            "id":"module","label":"Transform module loads","ok":slot.is_some(),
            "detail":if slot.is_some() {version} else {Some("Not started".into())}
        }));
        if slot.is_some() {
            let start = Instant::now();
            // Only an interrupted IPC exchange requires dropping the worker.
            let mut legacy = if slot.as_ref().is_some_and(|w| w.child.is_some()) {
                slot.take()
            } else {
                None
            };
            let result = match legacy.as_mut().or_else(|| slot.as_mut()) {
                Some(worker) => timeout(DEADLINE, worker.probe()).await.ok().flatten(),
                None => None,
            };
            if result.is_some() && legacy.is_some() {
                *slot = legacy;
            }
            let ok = result == Some(true);
            checks.push(json!({
                "id":"transform","label":"Test request transforms","ok":ok,
                "detail":format!("{}ms",start.elapsed().as_millis())
            }));
            (!ok).then_some("Self-test failed")
        } else {
            Some("PXPIPE is not started")
        }
    };
    json!({"healthy":failure.is_none(),"checks":checks,"error":failure})
}

impl Runtime {
    pub(super) async fn status(&self, pool: &SqlitePool) -> Result<Value, Response> {
        self.run(pool, None).await
    }

    pub(super) async fn handle(&self, pool: &SqlitePool, action: Action) -> Response {
        match self.run(pool, Some(action)).await {
            Ok(data) => reply(StatusCode::OK, data),
            Err(response) => response,
        }
    }

    async fn run(&self, pool: &SqlitePool, action: Option<Action>) -> Result<Value, Response> {
        let failure = |code: &str, message: &str| {
            let body = match &action {
                Some(Action::Health) => json!({"healthy":false,"checks":[],"error":message}),
                None | Some(Action::Stop) => json!({"error":message}),
                _ => return error(code, message),
            };
            reply(StatusCode::INTERNAL_SERVER_ERROR, body)
        };
        // Never inspect a candidate between activation and commit or rollback.
        let Ok(_operation) = self.1.try_read() else {
            if action.is_none() {
                let mut data = view(&None, None, true, npm_available());
                data["installing"] = json!(true);
                return Ok(data);
            }
            return Err(reply(
                StatusCode::CONFLICT,
                json!({"error":"PXPIPE installation in progress","code":"INSTALLING",
                    "healthy":false,"checks":[]}),
            ));
        };
        let mut slot = self.0.lock().await;
        let options = pool.connect_options();
        let blocked = _operation.recovery_required;
        let inspection = tokio::task::spawn_blocking(move || {
            let root = options
                .get_filename()
                .parent()
                .filter(|db| db.ends_with("db"))
                .and_then(Path::parent)
                .filter(|root| !root.as_os_str().is_empty());
            if blocked || root.is_some_and(|path| {
                path.canonicalize().map_or(true, |root| {
                    super::install::check_recovery(&root.join("pxpipe")).is_err()
                })
            }) {
                return None;
            }
            let package = root.and_then(inspect);
            let bin = package.as_ref().filter(|pkg| !pkg.native()).and_then(|_| node());
            Some((package, bin, npm_available()))
        })
        .await
        .map_err(|_| failure("STATUS_FAILED", "Cannot inspect PXPIPE"))?;
        let Some((install, bin, npm)) = inspection else {
            *slot = None;
            let (code, message) = super::install::RECOVERY_REQUIRED;
            let mut data = view(&None, None, true, npm_available());
            data["error"] = json!(message);
            data["code"] = json!(code);
            data["healthy"] = json!(false);
            data["checks"] = json!([]);
            return match action {
                None => Ok(data),
                Some(_) => Err(reply(StatusCode::SERVICE_UNAVAILABLE, data)),
            };
        };
        let mut stopped = false;
        if matches!(&action, Some(Action::Stop | Action::Restart)) {
            // Detach before awaiting so cancellation cannot return a dying child to IPC.
            if let Some(worker) = slot.take() {
                if let Some(mut child) = worker.child {
                    let exit = child
                        .try_wait()
                        .map_err(|_| failure("STOP_FAILED", "Cannot check PXPIPE"))?;
                    if exit.is_none() {
                        drop(child.stdin.take());
                        if !matches!(timeout(DEADLINE, child.wait()).await, Ok(Ok(_)))
                            && !matches!(timeout(DEADLINE, child.kill()).await, Ok(Ok(())))
                            && !matches!(child.try_wait(), Ok(Some(_)))
                        {
                            return Err(failure("STOP_FAILED", "Cannot stop PXPIPE"));
                        }
                        stopped = true;
                    }
                } else {
                    stopped = true;
                }
            }
        }
        let install = install.as_ref();
        if let Some(worker) = slot.as_mut() {
            let stale = install.is_none_or(|pkg| pkg.version != worker.version || pkg.root != worker.dir);
            let exited = worker.child.as_mut().map(Child::try_wait).transpose()
                .map_err(|_| failure("STATUS_FAILED", "Cannot check PXPIPE"))?.flatten().is_some();
            if stale || exited {
                *slot = None;
            }
        }
        let available = install.is_none_or(Install::native) || bin.is_some();
        let Some(action) = action else {
            return Ok(view(&slot, install, available, npm));
        };
        if action == Action::Health {
            // A probe may warm the built-in transformer, never start a legacy process.
            if slot.is_none() && let Some(package) = install.filter(|pkg| pkg.native()) {
                *slot = timeout(DEADLINE, Worker::launch(None, package))
                    .await
                    .ok()
                    .flatten();
            }
            let report = health(&mut slot, install).await;
            return Ok(report);
        }
        if action == Action::Stop {
            let mut data = view(&slot, install, available, npm);
            data["stopped"] = json!(stopped);
            return Ok(data);
        }
        let Some(package) = install else {
            let status = if action == Action::Start {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            return Err(reply(
                status,
                json!({"error":"PXPIPE is not installed","code":"NOT_INSTALLED"}),
            ));
        };
        if slot.is_none() {
            if !available {
                return Err(reply(
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({"error":"PXPIPE_NODE unavailable","code":"RUNTIME_UNAVAILABLE"}),
                ));
            };
            *slot = timeout(DEADLINE, Worker::launch(bin.as_deref(), package))
                .await
                .ok()
                .flatten();
            if slot.is_none() {
                return Err(error("LOAD_FAILED", "Cannot load PXPIPE module"));
            }
        }
        Ok(view(&slot, install, true, npm))
    }
}

// Before the first dashboard request only a native worker can exist.
// Once adopted, dashboard ownership ensures legacy children die with the router.
type Slot = Mutex<Option<Worker>>;
type Gate = tokio::sync::RwLock<InstallState>;
struct Registration {
    key: Weak<sqlx::sqlite::SqliteConnectOptions>,
    slot: Weak<Slot>,
    gate: Weak<Gate>,
    cold: Option<Runtime>,
}
static ACTIVE: RegistryLock<Vec<Registration>> = RegistryLock::new(Vec::new());

impl Runtime {
    pub(super) fn shared(pool: &SqlitePool, dashboard: bool) -> Self {
        let options = pool.connect_options();
        let mut entries = ACTIVE.lock().unwrap_or_else(|err| err.into_inner());
        entries.retain(|e| e.key.strong_count() > 0 && e.slot.strong_count() > 0);
        if let Some(entry) = entries.iter_mut().find(|e| e.key.as_ptr() == Arc::as_ptr(&options))
            && let (Some(slot), Some(gate)) = (entry.slot.upgrade(), entry.gate.upgrade())
        {
            if dashboard {
                entry.cold = None;
            }
            return Self(slot, gate);
        }
        let runtime = Self::default();
        entries.push(Registration {
            key: Arc::downgrade(&options),
            slot: Arc::downgrade(&runtime.0),
            gate: Arc::downgrade(&runtime.1),
            cold: (!dashboard).then(|| runtime.clone()),
        });
        runtime
    }

    async fn warm_native(pool: &SqlitePool) -> Option<Worker> {
        let options = pool.connect_options();
        let package = tokio::task::spawn_blocking(move || {
            let db = options.get_filename().parent()?;
            let root = db.parent()?;
            if !db.ends_with("db") || !root.is_absolute() {
                return None;
            }
            let root = root.canonicalize().ok()?;
            super::install::check_recovery(&root.join("pxpipe")).ok()?;
            inspect(&root).filter(Install::native)
        }).await.ok()??;
        Worker::launch(None, &package).await
    }
}

// Never fold an ambiguous tool round into a history image.
fn duplicate_tool_ids(messages: &[Value]) -> bool {
    let mut calls = std::collections::HashSet::new();
    let mut results = std::collections::HashSet::new();
    for block in messages.iter().flat_map(|m| m["content"].as_array()).flatten() {
        let (ids, id) = match block["type"].as_str() {
            Some("tool_use") => (&mut calls, &block["id"]),
            Some("tool_result") => (&mut results, &block["tool_use_id"]),
            _ => continue,
        };
        if id.as_str().is_none_or(|id| id.trim().is_empty() || !ids.insert(id)) {
            return true;
        }
    }
    false
}

// PXPIPE transforms the whole request, so it cannot skip individual RTK error blocks.
fn contains_failure(item: &Value) -> bool {
    crate::open_sse::translator::rtk::failed(item)
        || item["type"] == "error-text"
        || item["content"]
            .as_array()
            .is_some_and(|blocks| blocks.iter().any(contains_failure))
}

impl RequestFormat {
    // Returns the compressed body when applied and the summary recorded for chat details.
    pub(crate) async fn compress_pxpipe(
        &self,
        pool: &SqlitePool,
        settings: &Value,
        model: &str,
        body: &Value,
    ) -> (Option<Value>, Option<Value>) {
        if settings["pxpipeEnabled"] != true {
            return (None, None);
        }
        let result = self.try_compress_pxpipe(pool, settings, model, body).await;
        if let Some(summary) = &result.1 {
            record(pool, summary.clone());
        }
        result
    }

    async fn try_compress_pxpipe(
        &self,
        pool: &SqlitePool,
        settings: &Value,
        model: &str,
        body: &Value,
    ) -> (Option<Value>, Option<Value>) {
        let started = Instant::now();
        let threshold = settings["pxpipeMinChars"]
            .as_u64()
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_MIN_CHARS);
        let bypass_event = |reason: &str, chars: u64| bypass(reason, chars, threshold, started);
        let unavailable = || -> (Option<Value>, Option<Value>) {
            (None, Some(bypass_event("not_installed", 0)))
        };
        let runtime = Runtime::shared(pool, false);
        let Ok(operation) = runtime.1.try_read() else {
            return unavailable();
        };
        if operation.recovery_required {
            return unavailable();
        }
        let budget = super::timeout_ms(&settings["pxpipeTimeoutMs"]).unwrap_or(DEFAULT_TIMEOUT_MS);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(budget);
        let messages = body["messages"].as_array().map(Vec::as_slice);
        // Decide every gate that needs no worker before contending for the compress
        // slot, so a request that cannot be compressed never waits behind one that can.
        let (reject, chars, raw) = if body.is_null() {
            (Some("missing_body"), 0, String::new())
        } else if *self != Self::Claude {
            (Some("unsupported_format"), 0, String::new())
        } else {
            let Ok(raw) = serde_json::to_string(body) else {
                return (None, Some(bypass_event("transform_error", 0)));
            };
            let chars = raw.encode_utf16().count() as u64;
            let reject = if chars < threshold {
                Some("below_threshold")
            } else if raw.len() > MAX_FRAME
                || messages.is_none_or(|m| m.is_empty())
                || contains_failure(body)
                || messages.is_some_and(|m| m.iter().any(contains_failure))
                || messages.is_some_and(duplicate_tool_ids)
            {
                Some("passthrough")
            } else {
                None
            };
            (reject, chars, raw)
        };
        if let Some(reason) = reject {
            return (None, Some(bypass_event(reason, chars)));
        }
        let Ok(mut slot) = tokio::time::timeout_at(deadline, runtime.0.lock()).await else {
            return (None, Some(bypass_event("timeout", chars)));
        };
        // Load and filesystem work must not consume the transform budget.
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return (None, Some(bypass_event("timeout", chars)));
        }
        if slot.is_none() {
            *slot = timeout(DEADLINE, Runtime::warm_native(pool))
                .await.ok().flatten();
        }
        let Some(worker_dir) = slot.as_ref().map(|worker| worker.dir.clone()) else {
            return (None, Some(bypass_event("not_installed", chars)));
        };
        let skip = |reason: &str| {
            let event = json!({"applied":false,"reason":reason,"originalChars":chars,
                "durationMs":started.elapsed().as_millis()});
            (None, Some(event))
        };
        let Some(messages) = messages else {
            return skip("passthrough");
        };
        let Ok(model) = serde_json::to_string(model) else {
            return skip("transform_error");
        };
        let frame =
            format!("{{\"model\":{model},\"minCompressChars\":{threshold},\"body\":{raw}}}\n");
        if frame.len() > MAX_FRAME {
            return skip("passthrough");
        }
        let check = tokio::task::spawn_blocking(move || {
            worker_dir.symlink_metadata().is_ok_and(|m| m.is_dir())
                && super::install::check_recovery(&worker_dir).is_ok()
        });
        let native = slot.as_ref().is_some_and(|worker| worker.child.is_none());
        let check_deadline = if native { tokio::time::Instant::now() + DEADLINE } else { deadline };
        match tokio::time::timeout_at(check_deadline, check).await {
            Err(_) => return skip("timeout"),
            Ok(Ok(true)) => {}
            Ok(_) => return (None, Some(bypass_event("not_installed", chars))),
        }
        // Only legacy IPC must be discarded on cancellation or a partial frame.
        let mut legacy = if slot.as_ref().is_some_and(|worker| worker.child.is_some()) { slot.take() } else { None };
        let Some(worker) = legacy.as_mut().or_else(|| slot.as_mut()) else {
            return (None, Some(bypass_event("not_installed", chars)));
        };
        // Native transform time excludes loading, encoding and filesystem checks.
        let deadline = if native { tokio::time::Instant::now() + remaining } else { deadline };
        let (data, metrics) = match tokio::time::timeout_at(deadline, worker.transform(frame.as_bytes())).await {
            Err(_) => return skip("timeout"),
            Ok(None) => return skip("transform_error"),
            Ok(Some(result)) => result,
        };
        if data.is_empty() {
            if legacy.is_some() { *slot = legacy; }
            return skip(metrics.reason);
        }
        let Ok(output) = serde_json::from_slice::<Value>(&data) else {
            return skip("transform_error");
        };
        let Some(updated) = output["messages"].as_array() else {
            return skip("transform_error");
        };
        // Only the in-process transformer can prove a history or command-pair splice.
        if updated.is_empty() || updated.len() > messages.len()
            || updated.iter().any(|m| !(m["content"].is_array() || m["content"].is_string()))
            || (!metrics.native && (messages.len() != updated.len()
                || messages.iter().zip(updated).any(|(old,new)| old["role"] != new["role"])))
            || output["model"] != body["model"]
            || output["stream"] != body["stream"]
        {
            return skip("transform_error");
        }
        if legacy.is_some() { *slot = legacy; }
        drop(slot);
        let Some(compressed) = serde_json::to_string(&output).ok().map(|raw| raw.encode_utf16().count()) else {
            return skip("transform_error");
        };
        let summary = metrics.summary(chars, compressed, started.elapsed());
        (Some(output), Some(summary))
    }
}

thread_local! {
    static CANCEL: std::cell::RefCell<Option<tokio_util::sync::CancellationToken>> = const { std::cell::RefCell::new(None) };
}

pub(super) fn live() -> bool {
    CANCEL.with(|slot| slot.borrow().as_ref().is_none_or(|token| !token.is_cancelled()))
}

enum Native {
    Skipped(&'static str),
    Applied(Vec<u8>, Metrics),
}

#[derive(Default)]
struct Metrics {
    native: bool,
    reason: &'static str,
    imaged: u32,
    images: u32,
    bytes: u32,
    baseline: u32,
    tokens: u32,
    pixels: u32,
    cache: bool,
}

impl Metrics {
    fn summary(&self, chars: u64, compressed: usize, elapsed: Duration) -> Value {
        const PIXELS_PER_TOKEN: u64 = 750;
        const DEFAULT_IMAGE_TOKENS: u64 = 4761;
        let estimate = |n: u64| (n + 2) / 4;
        let before = match self.baseline {
            0 => estimate(chars),
            n => u64::from(n),
        };
        let image_tokens = match (self.tokens, self.pixels) {
            (0, 0) => u64::from(self.images) * DEFAULT_IMAGE_TOKENS,
            (0, pixels) => (u64::from(pixels) + PIXELS_PER_TOKEN / 2) / PIXELS_PER_TOKEN,
            (tokens, _) => u64::from(tokens),
        };
        let after = estimate(chars.saturating_sub(u64::from(self.imaged))) + image_tokens;
        let saved = before.saturating_sub(after);
        let pct = (saved as f64 / before.max(1) as f64 * 10000.0).round() / 100.0;
        json!({
            "applied":true,"reason":"applied","originalChars":chars,"compressedBodyChars":compressed,
            "imagedChars":self.imaged,"imageCount":self.images,"imageBytes":self.bytes,
            "tokensBeforeEst":before,"tokensAfterEst":after,"tokensSavedEst":saved,"savedPct":pct,
            "durationMs":elapsed.as_millis(),"cacheOwnsControl":self.cache,
        })
    }
}

// Gate rejections share one event shape so stats keep counting them as bypasses.
fn bypass(reason: &str, chars: u64, threshold: u64, started: Instant) -> Value {
    match reason {
        "below_threshold" => json!({"applied":false,"reason":reason,
            "originalChars":chars,"threshold":threshold}),
        "missing_body" | "unsupported_format" | "not_installed" | "disabled" => {
            json!({"applied":false,"reason":reason})
        }
        _ => json!({"applied":false,"reason":reason,"originalChars":chars,
            "durationMs":started.elapsed().as_millis()}),
    }
}

// Bound pending disk work; telemetry must not stall the request path.
fn record(pool: &SqlitePool, mut event: Value) {
    static PENDING: Semaphore = Semaphore::const_new(128);
    static WRITER: RegistryLock<()> = RegistryLock::new(());
    let Ok(permit) = PENDING.try_acquire() else {
        return;
    };
    let options = pool.connect_options();
    let Some(root) = options.get_filename().parent()
        .filter(|db| db.ends_with("db"))
        .and_then(Path::parent)
        .filter(|root| root.is_absolute())
        .map(Path::to_owned)
    else {
        return;
    };
    event["ts"] = json!(chrono::Utc::now().timestamp_millis());
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let Ok(_guard) = WRITER.lock() else {
            return;
        };
        if let Err(err) = append(&root, &event) {
            tracing::warn!(kind = ?err.kind(), "Cannot append PXPIPE event");
        }
    });
}

fn append(root: &Path, event: &Value) -> io::Result<()> {
    const ROTATE_BYTES: u64 = 5 * 1024 * 1024;
    if !root.symlink_metadata()?.is_dir() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let dir = root.canonicalize()?.join("pxpipe");
    match super::install::private_dir(&dir) {
        Ok(()) => (),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => (),
        Err(err) => return Err(err),
    }
    if dir.canonicalize()? != dir || !fs::symlink_metadata(&dir)?.is_dir() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let path = dir.join("events.jsonl");
    let mut options = File::options();
    options.append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => {
            let file = options.open(&path)?;
            let opened = file.metadata()?;
            if !opened.is_file() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if opened.nlink() != 1 || opened.ino() != meta.ino() || opened.dev() != meta.dev() {
                    return Err(io::ErrorKind::InvalidData.into());
                }
            }
            if opened.len() > ROTATE_BYTES {
                drop(file);
                fs::rename(&path, dir.join("events.jsonl.1"))?;
                options.create_new(true).open(&path)?
            } else {
                file
            }
        }
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            options.create_new(true).open(&path)?
        }
        Err(err) => return Err(err),
    };
    file.write_all(format!("{event}\n").as_bytes())
}

pub(super) fn finish_install(
    transaction: &mut super::install::Transaction,
    on_success: impl FnOnce() -> Response,
) -> Response {
    match transaction.commit() {
        Ok(()) => on_success(),
        Err((code, message)) => error(code, message),
    }
}

impl Runtime {
    pub(super) async fn install(self, root: PathBuf) -> Response {
        let Ok(permit) = self.1.clone().try_write_owned() else {
            return reply(
                StatusCode::CONFLICT,
                json!({"error":"PXPIPE busy","code":"INSTALLING"}),
            );
        };
        // Keep the transaction alive even if the HTTP client disconnects.
        tokio::spawn(async move {
            let mut state = permit;
            let base = root.clone();
            let mut transaction = match tokio::task::spawn_blocking(move || super::install::prepare(&base)).await {
                Ok(Ok(staged)) => staged,
                Ok(Err((code @ ("VERSION_CONFLICT" | "INSTALLING"), message))) => {
                    return reply(StatusCode::CONFLICT, json!({"code":code,"error":message}));
                }
                Ok(Err((code, message))) => return error(code, message),
                Err(_) => return error("INSTALL_FAILED", "Cannot prepare PXPIPE"),
            };
            let mut slot = self.0.lock().await;
            let previous = slot.take();
            let was_blocked = state.recovery_required;
            state.recovery_required = true;
            let result = async {
                transaction.activate().map_err(|_| "Cannot activate PXPIPE")?;
                let package = inspect(&root).ok_or("Invalid PXPIPE installation")?;
                if !package.native() { return Err("Unexpected PXPIPE version"); }
                let mut candidate = timeout(DEADLINE, Worker::launch(None, &package))
                    .await
                    .ok()
                    .flatten();
                let checks = health(&mut candidate, Some(&package)).await;
                let worker = candidate.ok_or("PXPIPE self-test failed")?;
                if checks["healthy"] != true {
                    return Err("PXPIPE self-test failed");
                }
                Ok((worker, package, checks))
            }.await;
            let (worker, package, checks) = match result {
                Ok(verified) => verified,
                Err(message) => {
                    let response = transaction.failure(message);
                    if response.extensions().get::<super::RollbackFailed>().is_none() {
                        state.recovery_required = was_blocked;
                        *slot = previous;
                    }
                    return response;
                }
            };
            finish_install(&mut transaction, || {
                state.recovery_required = false;
                *slot = Some(worker);
                reply(
                    StatusCode::OK,
                    json!({"installed":true,"path":null,"version":package.version,"health":checks}),
                )
            })
        })
        .await
        .unwrap_or_else(|_| error("INSTALL_FAILED", "PXPIPE installation interrupted"))
    }
}
