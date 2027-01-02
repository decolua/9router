use super::{cloudflared_running, command, context, failure, read_state, response};
use crate::{api::auto_options, lib::auth::AuthState, proxy::Peer};
use axum::{Extension, Router, http::HeaderMap, http::StatusCode, response::Response};
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{path::{Path, PathBuf}, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    net::TcpListener,
    process::{Child, ChildStderr, ChildStdout},
    sync::{Mutex, mpsc},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const WORKER: &str = "https://abc-tunnel.us/api/tunnel/register";
const START: Duration = Duration::from_secs(60);
const FETCH: Duration = Duration::from_secs(5);
const WATCHDOG: Duration = Duration::from_secs(60);
const RETRY: Duration = Duration::from_secs(2);
const WARMUP: Duration = Duration::from_secs(8);
const LABELS: &[u8] = b"abcdefghijklmnpqrstuvwxyz23456789";
const ID_LEN: usize = 6;
const DEFAULT_QUICK_TUNNEL_PROTOCOL: &str = "http2";
const QUICK_TUNNEL_PROTOCOLS: &[&str] = &["http2", "quic", "auto"];

pub(super) struct Running {
    child: Child,
    ingress: Ingress,
    closing: CancellationToken,
    _reservation: std::net::TcpListener,
    url: String,
    id: String,
    reachable: bool,
    grant: super::Grant,
    retry_at: Option<tokio::time::Instant>,
    url_updates: Option<mpsc::UnboundedReceiver<String>>,
    pending_url: Option<String>,
}

impl Running {
    fn alive(&mut self) -> bool {
        !self.closing.is_cancelled()
            && !self.ingress.0.is_finished()
            && matches!(self.child.try_wait(), Ok(None))
    }
}

struct Ingress(tokio::task::JoinHandle<std::io::Result<()>>);

impl Drop for Ingress {
    fn drop(&mut self) {
        self.0.abort();
    }
}

type Slot = Arc<Mutex<Option<Running>>>;
#[derive(Default)]
pub(super) struct Controller {
    slot: std::sync::OnceLock<Slot>,
    download: Arc<std::sync::atomic::AtomicU8>,
}

pub(super) type Owned = Arc<Controller>;

impl Controller {
    pub(super) fn progress(&self) -> Value {
        let state = self.download.load(std::sync::atomic::Ordering::Relaxed);
        json!({"downloading":(1..=100).contains(&state), "progress":state.saturating_sub(1)})
    }
}

pub(super) async fn status(owned: &Owned, dir: &Path, cfg: &Value) -> Result<Value> {
    let requested = cfg["tunnelEnabled"] == true;
    // The dashboard prefers settingsEnabled even when no process is running.
    let Some(owned) = owned.slot.get() else {
        return Ok(snapshot(requested, false, "", ""));
    };
    let Ok(mut slot) = owned.try_lock() else {
        // Polling during startup must not fail or advertise an unverified URL.
        return Ok(snapshot(requested, false, "", ""));
    };
    if let Some(active) = slot.as_mut() {
        if requested && cfg["tunnelProvider"] == "cloudflare" && active.grant.valid(cfg) && cfg["tunnelUrl"] == active.url
            && active.alive() && matches_state(dir, &active.id, &active.url).await?
            && active.alive()
        {
            let mut state = snapshot(true, true, &active.id, &active.url);
            state["reachable"] = json!(active.reachable);
            return Ok(state);
        }
        return Ok(snapshot(requested, false, &active.id, ""));
    }
    // Only the stable ID survives a stopped tunnel; the direct URL belongs to the child.
    let bytes = read_state(dir, "state.json").await?;
    let state: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let id = state["shortId"]
        .as_str()
        .filter(|id| id.len() == ID_LEN && id.bytes().all(|b| LABELS.contains(&b)))
        .unwrap_or_default();
    Ok(snapshot(requested, false, id, ""))
}

fn snapshot(requested: bool, running: bool, id: &str, url: &str) -> Value {
    let endpoint = if !running || id.is_empty() {
        String::new()
    } else {
        public(id)
    };
    json!({
        "enabled": requested && running, "settingsEnabled": requested, "running": running, "reachable": false,
        "tunnelUrl": url, "shortId": id, "publicUrl": endpoint
    })
}

struct Manager {
    sources: super::StatusSources,
    auth: AuthState,
    port: u16,
    client: Client,
    owned: Slot,
    download: Arc<std::sync::atomic::AtomicU8>,
    pending: Mutex<CancellationToken>,
    shutdown: CancellationToken,
}

type Shared = Arc<Manager>;
type Result<T> = std::result::Result<T, Response>;

// Mount only behind the direct-peer guard and a protected public ingress.
pub(super) fn routes(
    auth: AuthState,
    listener: &TcpListener,
    owned: Owned,
    shutdown: CancellationToken,
    tasks: &mut Vec<tokio::task::JoinHandle<()>>,
    sources: super::StatusSources,
) -> Option<Router<SqlitePool>> {
    let Ok(addr) = listener.local_addr() else {
        tracing::warn!("Tunnel controls unavailable: cannot determine listener address");
        return None;
    };
    if !matches!(addr.ip().to_string().as_str(), "127.0.0.1" | "0.0.0.0") {
        tracing::warn!("Tunnel controls unavailable: unsupported listener address");
        return None;
    }
    let Ok(client) = Client::builder()
        .no_proxy()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(FETCH)
        .build()
    else {
        tracing::warn!("Tunnel controls unavailable: HTTPS client initialization failed");
        return None;
    };
    let download = owned.download.clone();
    let owned = owned.slot.get_or_init(Slot::default).clone();
    let manager = Arc::new(Manager {
        sources, auth,
        port: addr.port(),
        client,
        owned: owned.clone(),
        download,
        pending: Mutex::new(CancellationToken::new()),
        shutdown: shutdown.clone(),
    });
    let worker = manager.clone();
    let closing = shutdown.clone();
    let client = manager.client.clone();
    tasks.push(tokio::spawn(async move {
        #[cfg(unix)]
        if restore(&worker).await.is_err() {
            tracing::warn!("Cloudflare restart not verified; manual enable required");
        }
        let mut checked = tokio::time::Instant::now();
        loop {
            tokio::select! {
                biased;
                _ = closing.cancelled() => break,
                _ = sleep(RETRY) => (),
            }
            let Ok(mut slot) = owned.try_lock() else { continue };
            let Some(active) = slot.as_mut() else { continue };
            let valid = tokio::select! {
                biased;
                _ = closing.cancelled() => break,
                _ = active.closing.clone().cancelled_owned() => false,
                result = supervise(&worker, active) => result.is_ok(),
            };
            if !valid {
                if stop(&mut slot).await.is_err() {
                    tracing::warn!("Tunnel cleanup failed; retrying");
                }
                continue;
            }
            if !active.alive() || (active.reachable && checked.elapsed() < WATCHDOG) { continue; }
            checked = tokio::time::Instant::now();
            let endpoint = public(&active.id);
            let lifetime = active.closing.clone();
            drop(slot);
            // A live child reconnects itself; never rotate its URL on a transient outage.
            let reachable = tokio::select! {
                biased;
                _ = closing.cancelled() => break,
                _ = lifetime.cancelled() => continue,
                result = healthy(&client, &endpoint) => result,
            };
            if let Ok(mut slot) = owned.try_lock()
                && !lifetime.is_cancelled()
                && let Some(active) = slot.as_mut()
                && active.alive()
            {
                active.reachable = reachable;
            }
        }
        // Retain the reservation until reaping even if the shutdown waiter is aborted.
        let cleanup = tokio::spawn(async move {
            let mut slot = owned.lock().await;
            #[cfg(unix)]
            let transfer = slot.as_ref().filter(|a| a.reachable && !a.url.is_empty())
                .map(|a| (a.grant.clone(), a.id.clone(), a.url.clone()));
            while stop(&mut slot).await.is_err() {
                tracing::warn!("Tunnel shutdown failed; retaining port and retrying");
                sleep(RETRY).await;
            }
            #[cfg(unix)]
            if let Some((grant, id, url)) = transfer
                && handoff(&worker, grant, id, url).await.is_err()
            {
                tracing::warn!("Cloudflare restart authorization not saved");
            }
        });
        if cleanup.await.is_err() {
            tracing::error!("Tunnel shutdown interrupted");
        }
    }));
    Some(
        Router::new()
            .route("/api/tunnel/enable", auto_options!(post(enable)))
            .route("/api/tunnel/disable", auto_options!(post(disable)))
            .layer(Extension(manager))
            .layer(axum::middleware::from_fn(move |request: axum::extract::Request, next: axum::middleware::Next| {
                let shutdown = shutdown.clone();
                async move {
                    tokio::select! {
                        biased;
                        _ = shutdown.cancelled() => failed(),
                        response = next.run(request) => response,
                    }
                }
            })),
    )
}

fn failed() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "Tunnel unavailable")
}

fn denied() -> Response {
    failure(StatusCode::FORBIDDEN, "Direct admin session required")
}

fn authorize(manager: &Manager, peer: Peer, headers: &HeaderMap) -> Result<()> {
    let host = crate::proxy::header(headers, "host").ok_or_else(denied)?;
    if !peer.local
        || peer.via_proxy
        || !peer.socket.is_some_and(|addr| addr.is_loopback())
        || headers.get_all("host").iter().count() != 1
        || headers.get_all("origin").iter().count() != 1
        || !["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|name| host == format!("{name}:{}", manager.port))
        || crate::proxy::header(headers, "origin") != Some(format!("http://{host}").as_str())
        || headers.keys().any(|h| h.as_str().starts_with("cf-"))
        || manager.auth.session(headers).is_none()
    {
        return Err(denied());
    }
    Ok(())
}

#[cfg(unix)]
enum UnixBinary {
    System(PathBuf),
    Pinned(tempfile::TempPath),
}

#[cfg(unix)]
impl std::ops::Deref for UnixBinary {
    type Target = Path;
    fn deref(&self) -> &Path {
        match self {
            Self::System(path) => path,
            Self::Pinned(path) => path.as_ref(),
        }
    }
}

#[cfg(target_os = "macos")]
fn pinned_brew(pin: &str) -> Option<tempfile::TempPath> {
    use sha2::{Digest, Sha256};
    use std::{fs::File, io::{Read, Write}, os::unix::fs::PermissionsExt};
    const MAX_BINARY: u64 = 256 * 1024 * 1024;
    for prefix in ["/opt/homebrew", "/usr/local"] {
        let Ok(path) = Path::new(prefix).join("bin/cloudflared").canonicalize() else { continue };
        if !path.starts_with(Path::new(prefix).join("Cellar/cloudflared")) || !path.is_file() { continue; }
        let mut source = File::open(path).ok()?.take(MAX_BINARY + 1);
        // Execute only the verified snapshot, never a mutable package manager symlink.
        let mut copy = tempfile::NamedTempFile::new().ok()?;
        let mut digest = Sha256::new();
        let mut buffer = [0u8; 32768];
        loop {
            let n = source.read(&mut buffer).ok()?;
            if n == 0 { break; }
            digest.update(&buffer[..n]);
            copy.write_all(&buffer[..n]).ok()?;
        }
        if source.limit() == 0 || !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(pin) { continue; }
        copy.as_file().set_permissions(std::fs::Permissions::from_mode(0o500)).ok()?;
        return Some(copy.into_temp_path());
    }
    None
}

#[cfg(any(unix, windows))]
const MAX_RELEASE_BYTES: u64 = 256 * 1024 * 1024;

#[cfg(any(unix, windows))]
struct Download<'a>(&'a std::sync::atomic::AtomicU8);

#[cfg(any(unix, windows))]
impl Drop for Download<'_> {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering::Relaxed;
        if self.0.load(Relaxed) != 101 { self.0.store(0, Relaxed); }
    }
}

#[cfg(unix)]
fn release_image(bytes: &[u8]) -> Option<tempfile::TempPath> {
    use std::{io::{Read, Write}, os::unix::fs::PermissionsExt};
    let mut output = tempfile::NamedTempFile::new().ok()?;
    if cfg!(target_os = "macos") {
        // Read only the regular executable from the verified archive; never unpack paths.
        let mut archive = flate2::read::GzDecoder::new(bytes).take(MAX_RELEASE_BYTES + 1);
        let mut header = [0u8; 512];
        loop {
            archive.read_exact(&mut header).ok()?;
            if header.iter().all(|&b| b == 0) { return None; }
            let name = std::str::from_utf8(&header[..100]).ok()?.trim_end_matches(char::from(0));
            let size = std::str::from_utf8(&header[124..136]).ok()?.trim_matches([' ', char::from(0)]);
            let size = u64::from_str_radix(size, 8).ok()?;
            if size > MAX_RELEASE_BYTES { return None; }
            if matches!(name, "cloudflared" | "./cloudflared") && matches!(header[156], 0 | b'0') {
                if size == 0 || std::io::copy(&mut Read::by_ref(&mut archive).take(size), &mut output).ok()? != size { return None; }
                break;
            }
            let skip = size.div_ceil(512) * 512;
            if std::io::copy(&mut Read::by_ref(&mut archive).take(skip), &mut std::io::sink()).ok()? != skip { return None; }
        }
    } else {
        output.write_all(bytes).ok()?;
    }
    output.as_file().set_permissions(std::fs::Permissions::from_mode(0o500)).ok()?;
    Some(output.into_temp_path())
}

const DEFAULT_RELEASE_VERSION: &str = "2026.12.2";

fn default_release_pin() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    { return Some("9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3"); }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    { return Some("f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97"); }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    { return Some("758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2"); }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    { return Some("4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947"); }
    #[cfg(all(windows, target_arch = "x86_64"))]
    { return Some("6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264"); }
    #[cfg(all(windows, any(target_arch = "aarch64", target_arch = "x86")))]
    { return Some("017709a6d7e6bebb1e6691a0e856002a78ba1431531a31495ce85a04c69305b1"); }
    #[allow(unreachable_code)]
    None
}

#[cfg(any(unix, windows))]
fn configured_pin(name: &str) -> Option<String> {
    std::env::var(name).ok().or_else(|| match name {
        "CLOUDFLARED_VERSION" => option_env!("CLOUDFLARED_VERSION").map(str::to_owned),
        "CLOUDFLARED_RELEASE_SHA256" => option_env!("CLOUDFLARED_RELEASE_SHA256").map(str::to_owned),
        "CLOUDFLARED_WINDOWS_SHA256" => option_env!("CLOUDFLARED_WINDOWS_SHA256").map(str::to_owned),
        _ => None,
    })
}

#[cfg(any(unix, windows))]
fn release_version() -> String {
    configured_pin("CLOUDFLARED_VERSION").unwrap_or_else(|| DEFAULT_RELEASE_VERSION.to_owned())
}

#[cfg(any(unix, windows))]
async fn fetch_release(manager: &Manager, version: &str, platform: &str, arch: &str, pin: &str) -> Result<Vec<u8>> {
    use sha2::{Digest, Sha256};
    use std::sync::atomic::Ordering::Relaxed;
    let mut bytes = Vec::new();
    manager.download.store(1, Relaxed);
    let _guard = Download(&manager.download);
    let suffix = match platform { "darwin" => ".tgz", "windows" => ".exe", _ => "" };
    let url = format!("https://github.com/cloudflare/cloudflared/releases/download/{version}/cloudflared-{platform}-{arch}{suffix}");
    let client = Client::builder().no_proxy().https_only(true).timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let url = attempt.url();
            if attempt.previous().len() <= 3 && url.scheme() == "https" && url.port().is_none()
                && url.username().is_empty() && url.password().is_none()
                && matches!(url.host_str(), Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com"))
            { attempt.follow() } else { attempt.stop() }
        })).build().map_err(|_| failed())?;
    let mut res = client.get(url).send().await.map_err(|_| failed())?;
    let total = res.content_length().unwrap_or(0);
    if res.status() != StatusCode::OK || total > MAX_RELEASE_BYTES { return Err(failed()); }
    while let Some(chunk) = res.chunk().await.map_err(|_| failed())? {
        if bytes.len() + chunk.len() > MAX_RELEASE_BYTES as usize { return Err(failed()); }
        bytes.extend_from_slice(&chunk);
        if total > 0 { manager.download.store(1 + (bytes.len() as u64 * 100 / total).min(99) as u8, Relaxed); }
    }
    if bytes.is_empty() || format!("{:x}", Sha256::digest(&bytes)) != pin { return Err(failed()); }
    manager.download.store(101, Relaxed);
    Ok(bytes)
}

#[cfg(unix)]
async fn release_binary(manager: &Manager, root: &Path) -> Result<UnixBinary> {
    use sha2::{Digest, Sha256};
    use std::sync::atomic::Ordering::Relaxed;
    let platform = match std::env::consts::OS { "macos" => "darwin", "linux" => "linux", _ => return Err(failed()) };
    let arch = match std::env::consts::ARCH { "x86_64" => "amd64", "aarch64" => "arm64", _ => return Err(failed()) };
    let version = release_version();
    let pin = configured_pin("CLOUDFLARED_RELEASE_SHA256")
        .or_else(|| default_release_pin().map(str::to_owned))
        .ok_or_else(failed)?.to_ascii_lowercase();
    if version.len() > 32 || version.split('.').count() != 3
        || !version.split('.').all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        || pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(failed()); }
    let dir = root.join("tunnel");
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    match builder.create(&dir).await {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(failed()),
    }
    use std::os::unix::fs::MetadataExt;
    let folder = fs::symlink_metadata(&dir).await.map_err(|_| failed())?;
    let owner = fs::symlink_metadata(root).await.map_err(|_| failed())?.uid();
    if !folder.is_dir() || folder.uid() != owner || folder.mode() & 0o022 != 0 { return Err(failed()); }
    let cache = dir.join(format!("cloudflared-{pin}"));
    let verified = |bytes: &[u8]| !bytes.is_empty() && format!("{:x}", Sha256::digest(bytes)) == pin;
    let mut bytes = Vec::new();
    if let Ok(meta) = fs::symlink_metadata(&cache).await {
        if !meta.is_file() || meta.len() > MAX_RELEASE_BYTES { return Err(failed()); }
        use tokio::io::AsyncReadExt;
        fs::File::open(&cache).await.map_err(|_| failed())?.take(MAX_RELEASE_BYTES + 1)
            .read_to_end(&mut bytes).await.map_err(|_| failed())?;
        if bytes.len() as u64 > MAX_RELEASE_BYTES || !verified(&bytes) { return Err(failed()); }
    } else {
        bytes = fetch_release(manager, &version, platform, arch, &pin).await?;
        let meta = fs::symlink_metadata(&dir).await.map_err(|_| failed())?;
        if !meta.is_dir() { return Err(failed()); }
        bytes = tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let mut file = tempfile::NamedTempFile::new_in(dir)?;
            file.write_all(&bytes)?;
            file.as_file().sync_all()?;
            file.persist_noclobber(cache).map_err(|e| e.error)?;
            Ok::<_, std::io::Error>(bytes)
        }).await.map_err(|_| failed())?.map_err(|_| failed())?;
        manager.download.store(101, Relaxed);
    }
    tokio::task::spawn_blocking(move || release_image(&bytes)).await.map_err(|_| failed())?
        .map(UnixBinary::Pinned).ok_or_else(failed)
}

#[cfg(unix)]
async fn local_binary(root: &Path) -> Option<UnixBinary> {
    use std::os::unix::fs::MetadataExt;
    use tokio::io::AsyncReadExt;
    const MIN_BINARY_BYTES: u64 = 1024 * 1024;
    let dir = root.join("bin");
    let path = dir.join("cloudflared");
    let root_meta = fs::symlink_metadata(root).await.ok()?;
    let dir_meta = fs::symlink_metadata(&dir).await.ok()?;
    let meta = fs::symlink_metadata(&path).await.ok()?;
    unsafe extern "C" { fn geteuid() -> u32; }
    // SAFETY: geteuid takes no arguments and cannot fail.
    let owner = unsafe { geteuid() };
    if !root_meta.is_dir() || root_meta.uid() != owner || root_meta.mode() & 0o022 != 0
        || !dir_meta.is_dir() || dir_meta.uid() != owner || dir_meta.mode() & 0o022 != 0
        || !meta.is_file() || meta.uid() != owner || meta.nlink() != 1
        || meta.mode() & 0o022 != 0 || meta.mode() & 0o111 == 0
        || !(MIN_BINARY_BYTES..=MAX_RELEASE_BYTES).contains(&meta.len())
    { return None; }
    let mut file = fs::File::open(&path).await.ok()?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).await.ok()?;
    let valid = if cfg!(target_os = "macos") {
        matches!(magic, [0xcf, 0xfa, 0xed, 0xfe] | [0xce, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf] | [0xfe, 0xed, 0xfa, 0xce])
    } else {
        magic == *b"\x7fELF"
    };
    valid.then_some(UnixBinary::System(path))
}

#[cfg(unix)]
async fn binary(manager: &Manager, root: &Path) -> Result<UnixBinary> {
    use std::os::unix::fs::MetadataExt;
    if let Some(path) = local_binary(root).await {
        return Ok(path);
    }
    for name in [
        "/usr/bin/cloudflared", "/usr/local/bin/cloudflared",
        #[cfg(target_os = "macos")]
        "/opt/homebrew/bin/cloudflared",
    ] {
        let path = Path::new(name);
        let mut trusted = true;
        for part in path.ancestors() {
            let Ok(meta) = fs::symlink_metadata(part).await else {
                trusted = false;
                break;
            };
            let valid = if part == path {
                meta.is_file() && meta.mode() & 0o111 != 0
            } else {
                meta.is_dir()
            };
            if !valid || meta.uid() != 0 || meta.mode() & 0o6022 != 0 {
                trusted = false;
                break;
            }
        }
        if trusted {
            return Ok(UnixBinary::System(path.to_path_buf()));
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(pin) = std::env::var("CLOUDFLARED_MACOS_SHA256").ok()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        if let Ok(Some(path)) = tokio::task::spawn_blocking(move || pinned_brew(&pin)).await {
            return Ok(UnixBinary::Pinned(path));
        }
    }
    release_binary(manager, root).await
}

#[cfg(windows)]
async fn binary(manager: &Manager, root: &Path) -> Result<super::VerifiedExe> {
    let pin = configured_pin("CLOUDFLARED_WINDOWS_SHA256")
        .or_else(|| default_release_pin().map(str::to_owned))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())).ok_or_else(failed)?;
    let dir = root.join("bin");
    if let Some(bin) = super::verified_exe(
        vec![dir.clone(), PathBuf::from(r"C:\Program Files\cloudflared"),
             PathBuf::from(r"C:\Program Files (x86)\cloudflared")],
        "cloudflared.exe", Some(&pin),
    ).await { return Ok(bin); }
    let version = release_version();
    if version.len() > 32 || version.split('.').count() != 3
        || !version.split('.').all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
        return Err(failed());
    }
    let arch = match std::env::consts::ARCH { "x86_64" => "amd64", "aarch64" | "x86" => "386", _ => return Err(failed()) };
    super::local_directory(root).ok_or_else(failed)?;
    match fs::create_dir(&dir).await {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(failed()),
    }
    let destination = super::local_directory(&dir).ok_or_else(failed)?.join("cloudflared.exe");
    if !matches!(fs::symlink_metadata(&destination).await, Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
        return Err(failed());
    }
    let bytes = fetch_release(manager, &version, "windows", arch, &pin.to_ascii_lowercase()).await?;
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new_in(destination.parent().unwrap())?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(destination).map_err(|e| e.error)?;
        Ok::<_, std::io::Error>(())
    }).await.map_err(|_| failed())?.map_err(|_| failed())?;
    super::verified_exe(vec![dir], "cloudflared.exe", Some(&pin)).await.ok_or_else(failed)
}

#[cfg(not(any(unix, windows)))]
async fn binary(_manager: &Manager, _root: &Path) -> Result<PathBuf> {
    Err(failed())
}

fn tunnel_url(line: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(line);
    for word in text.split_ascii_whitespace() {
        let Some(label) = word
            .strip_prefix("https://")
            .and_then(|s| s.strip_suffix(".trycloudflare.com"))
        else {
            continue;
        };
        if !(1..=63).contains(&label.len())
            || label == "api"
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            continue;
        }
        return Some(word.to_owned());
    }
    None
}

// Read one line without retaining more than OUTPUT_LIMIT bytes from a noisy stream.
async fn read_log_line<R: AsyncRead + Unpin>(reader: &mut BufReader<R>, line: &mut Vec<u8>) -> std::io::Result<bool> {
    line.clear();
    let mut overflow = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(!line.is_empty());
        }
        let (chunk, done) = match available.iter().position(|&b| b == b'\n') {
            Some(index) => (&available[..=index], true),
            None => (available, false),
        };
        if !overflow {
            if line.len() + chunk.len() <= super::OUTPUT_LIMIT as usize {
                line.extend_from_slice(chunk);
            } else {
                overflow = true;
            }
        }
        let consumed = chunk.len();
        reader.consume(consumed);
        if done {
            return Ok(true);
        }
    }
}

async fn read_urls<R: AsyncRead + Unpin>(stream: R, tx: mpsc::UnboundedSender<String>) {
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        match read_log_line(&mut reader, &mut line).await {
            Ok(true) => {
                if let Some(url) = tunnel_url(&line) && tx.send(url).is_err() {
                    break;
                }
            }
            _ => break,
        }
    }
}

async fn discover(stdout: ChildStdout, stderr: ChildStderr) -> Result<(String, mpsc::UnboundedReceiver<String>)> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(read_urls(stdout, tx.clone()));
    tokio::spawn(read_urls(stderr, tx));
    let first = rx.recv().await.ok_or_else(failed)?;
    Ok((first, rx))
}

fn quick_tunnel_protocol() -> &'static str {
    let requested = ["TUNNEL_TRANSPORT_PROTOCOL", "CLOUDFLARED_PROTOCOL"]
        .iter()
        .find_map(|key| std::env::var_os(*key).filter(|value| !value.is_empty()))
        .map(|value| value.to_string_lossy().trim().to_ascii_lowercase());
    match requested.as_deref() {
        Some("http2") => "http2",
        Some("quic") => "quic",
        Some("auto") => "auto",
        _ => DEFAULT_QUICK_TUNNEL_PROTOCOL,
    }
}

fn public(id: &str) -> String {
    format!("https://r{id}.abc-tunnel.us")
}

async fn healthy(client: &Client, url: &str) -> bool {
    client
        .get(format!("{url}/api/health"))
        .send()
        .await
        .is_ok_and(|r| r.status().is_success())
}

async fn short_id(dir: &Path) -> Result<String> {
    let bytes = read_state(dir, "state.json").await?;
    if !bytes.is_empty() {
        let state: Value = serde_json::from_slice(&bytes).map_err(|_| failed())?;
        let id = state["shortId"].as_str().ok_or_else(failed)?;
        if id.len() != ID_LEN || !id.bytes().all(|b| LABELS.contains(&b)) {
            return Err(failed());
        }
        return Ok(id.to_owned());
    }
    Ok(uuid::Uuid::new_v4()
        .as_bytes()
        .iter()
        .take(ID_LEN)
        .map(|b| LABELS[*b as usize % LABELS.len()] as char)
        .collect())
}

async fn save(manager: &Manager, dir: &Path, id: &str, url: Option<&str>, previous: Option<&str>) -> Result<()> {
    match fs::create_dir(dir).await {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(failed()),
    }
    if !fs::symlink_metadata(dir).await.is_ok_and(|m| m.is_dir()) {
        return Err(failed());
    }
    let tmp = dir.join(uuid::Uuid::new_v4().to_string());
    let data = json!({"shortId":id,"tunnelUrl":url}).to_string();
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&tmp).await.map_err(|_| failed())?;
    use tokio::io::AsyncWriteExt;
    let write = async {
        file.write_all(data.as_bytes()).await?;
        file.sync_all().await?;
        fs::rename(&tmp, dir.join("state.json")).await
    };
    if write.await.is_err() {
        let _ = fs::remove_file(tmp).await;
        return Err(failed());
    }
    if let Some(old) = previous {
        let changed = sqlx::query("UPDATE settings SET data=json_set(data,'$.tunnelUrl',?) WHERE id=1 AND json_type(data,'$.tunnelEnabled')='true' AND json_extract(data,'$.tunnelUrl')=?")
            .bind(url.ok_or_else(failed)?).bind(old).execute(&manager.auth.pool).await.map_err(|_| failed())?;
        return if changed.rows_affected() == 1 { Ok(()) } else { Err(failed()) };
    }
    let patch = json!({"tunnelEnabled":url.is_some(),"tunnelUrl":url.unwrap_or_default()});
    crate::db::update_settings(&manager.auth.pool, &patch)
        .await
        .map_err(|_| failed())?;
    Ok(())
}

async fn stop(slot: &mut Option<Running>) -> Result<()> {
    if let Some(active) = slot {
        active.closing.cancel();
        active.ingress.0.abort();
        if !matches!(active.child.try_wait(), Ok(Some(_)))
            && active.child.kill().await.is_err()
            && !matches!(active.child.try_wait(), Ok(Some(_)))
        {
            return Err(failed());
        }
        *slot = None;
    }
    Ok(())
}

async fn launch(manager: &Manager, id: String, grant: super::Grant, token: &CancellationToken, root: &Path) -> Result<Running> {
    let bin = binary(manager, root).await?;
    let (latest, current_root) = context(&manager.auth.pool).await?;
    if token.is_cancelled() || current_root != root || !grant.valid(&latest) || latest["tunnelProvider"] != "cloudflare" {
        return Err(failed());
    }
    let reservation = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .and_then(TcpListener::into_std)
        .map_err(|_| failed())?;
    // Keep the port reserved independently of the serving task until child exit.
    let listener = reservation.try_clone().and_then(TcpListener::from_std).map_err(|_| failed())?;
    let origin = listener.local_addr().map_err(|_| failed())?;
    let app = super::authorized_ingress(manager.auth.clone(), false, manager.sources.clone());
    let closing = token.child_token();
    let lifetime = closing.clone();
    let guard = closing.clone().drop_guard();
    let ingress = Ingress(tokio::spawn(async move {
        let _guard = guard;
        let app = app.layer(axum::middleware::from_fn(
            move |request: axum::extract::Request, next: axum::middleware::Next| {
                let closing = closing.clone();
                async move {
                    tokio::select! {
                        biased;
                        _ = closing.cancelled() => failed(),
                        response = next.run(request) => response,
                    }
                }
            },
        ));
        axum::serve(listener, app).await
    }));
    if lifetime.is_cancelled() || manager.shutdown.is_cancelled() {
        return Err(failed());
    }
    let child = spawn(&bin, origin)?;
    Ok(Running {
        child,
        ingress,
        closing: lifetime,
        _reservation: reservation,
        url: String::new(),
        id,
        reachable: false,
        grant,
        retry_at: None,
        url_updates: None,
        pending_url: None,
    })
}

fn spawn(bin: &Path, origin: std::net::SocketAddr) -> Result<Child> {
    #[cfg(windows)]
    let (cwd, config) = (bin.parent().ok_or_else(failed)?, "NUL");
    #[cfg(not(windows))]
    let (cwd, config) = (Path::new("/"), "/dev/null");
    command(bin)
        .current_dir(cwd)
        .env("TUNNEL_TRANSPORT_PROTOCOL", quick_tunnel_protocol())
        .args(["tunnel", "--url"])
        .arg(format!("http://{origin}"))
        .args(["--config", config, "--no-autoupdate", "--retries", "99"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| failed())
}

// Only a clean shutdown can leave a single-use, local restart authorization.
#[cfg(unix)]
const HANDOFF: &str = "cloudflare-restart.json";

#[cfg(unix)]
pub(super) fn binding(root: &Path, port: u16) -> Option<Value> {
    use std::os::unix::fs::MetadataExt;
    if std::env::var_os("JWT_SECRET").is_some() { return None; }
    let auth = root.join("auth");
    let dir = std::fs::symlink_metadata(&auth).ok()?;
    unsafe extern "C" { fn geteuid() -> u32; }
    // SAFETY: geteuid takes no arguments and returns the process effective UID.
    let uid = unsafe { geteuid() };
    if !dir.is_dir() || dir.uid() != uid || dir.mode() & 0o077 != 0 { return None; }
    for path in root.ancestors() {
        let meta = std::fs::symlink_metadata(path).ok()?;
        if !meta.is_dir() || ![0, dir.uid()].contains(&meta.uid()) || meta.mode() & 0o022 != 0 {
            return None;
        }
    }
    // Bind to the local installation and key generation without reading key material.
    let key = std::fs::symlink_metadata(root.join("jwt-secret")).ok()?;
    if !key.is_file() || key.uid() != dir.uid() || key.mode() & 0o077 != 0 || key.nlink() != 1 {
        return None;
    }
    Some(json!([port, dir.uid(), dir.dev(), dir.ino(), key.dev(), key.ino(), key.ctime(), key.ctime_nsec()]))
}

#[cfg(unix)]
async fn handoff(manager: &Manager, grant: super::Grant, id: String, url: String) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let (cfg, root) = context(&manager.auth.pool).await?;
    if !grant.valid(&cfg) || cfg["tunnelEnabled"] != true || cfg["tunnelProvider"] != "cloudflare"
        || cfg["tunnelUrl"] != url || !matches_state(&root.join("tunnel"), &id, &url).await?
    { return Err(denied()); }
    let local = binding(&root, manager.port).ok_or_else(denied)?;
    let data = json!({"binding":local,"issued":grant.issued,"expires":grant.expires,
        "policy":grant.policy,"id":id,"url":url});
    let mut file = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600)
        .open(root.join("auth").join(HANDOFF)).map_err(|_| failed())?;
    file.write_all(data.to_string().as_bytes()).and_then(|_| file.sync_all()).map_err(|_| failed())
}

#[cfg(unix)]
async fn restore(manager: &Manager) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let mut pending = manager.pending.lock().await;
    let mut slot = manager.owned.lock().await;
    let (cfg, root) = context(&manager.auth.pool).await?;
    let Some(local) = binding(&root, manager.port) else { return Ok(()) };
    let auth = root.join("auth");
    let path = auth.join(HANDOFF);
    let bytes = read_state(&auth, HANDOFF).await?;
    if bytes.is_empty() { return Ok(()); }
    let meta = fs::symlink_metadata(&path).await.map_err(|_| failed())?;
    if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.nlink() != 1
        || meta.uid() != fs::symlink_metadata(&auth).await.map_err(|_| failed())?.uid()
    { return Err(denied()); }
    fs::remove_file(&path).await.map_err(|_| failed())?;
    let record: Value = serde_json::from_slice(&bytes).map_err(|_| denied())?;
    let grant = super::Grant {
        issued: record["issued"].as_i64().ok_or_else(denied)?,
        expires: record["expires"].as_i64().ok_or_else(denied)?,
        policy: super::Grant::policy(&cfg).ok_or_else(denied)?,
    };
    let dir = root.join("tunnel");
    let id = short_id(&dir).await?;
    let old = cfg["tunnelUrl"].as_str().filter(|s| !s.is_empty()).ok_or_else(denied)?;
    let age = chrono::Utc::now().timestamp().saturating_sub(meta.mtime());
    if !(0..=super::RECOVERY_COOLDOWN.as_secs() as i64).contains(&age)
        || pending.is_cancelled() || slot.is_some() || manager.shutdown.is_cancelled()
        || !grant.valid(&cfg) || grant.expires.saturating_sub(grant.issued) > crate::lib::auth::SESSION_SECONDS
        || record["binding"] != local
        || record["policy"] != json!(grant.policy) || record["id"] != id || record["url"] != old
        || cfg["tunnelEnabled"] != true || cfg["tunnelProvider"] != "cloudflare"
        || !matches_state(&dir, &id, old).await? || cloudflared_running(&dir).await?
    { return Err(denied()); }
    let (latest, current_root) = context(&manager.auth.pool).await?;
    if current_root != root || !grant.valid(&latest) || latest["tunnelEnabled"] != true
        || latest["tunnelProvider"] != "cloudflare" || latest["tunnelUrl"] != old
    { return Err(denied()); }
    let token = manager.shutdown.child_token();
    *pending = token.clone();
    drop(pending);
    let mut active = launch(manager, id, grant, &token, &root).await?;
    active.url = old.to_owned();
    let active = slot.insert(active);
    if let Err(error) = initialize(manager, active, &dir).await {
        stop(&mut slot).await?;
        return Err(error);
    }
    Ok(())
}

async fn matches_state(dir: &Path, id: &str, url: &str) -> Result<bool> {
    let bytes = read_state(dir, "state.json").await?;
    Ok(serde_json::from_slice::<Value>(&bytes).ok() == Some(json!({"shortId":id,"tunnelUrl":url})))
}

async fn authorized_dir(manager: &Manager, active: &Running) -> Result<std::path::PathBuf> {
    let (cfg, root) = context(&manager.auth.pool).await?;
    if cfg["tunnelProvider"] != "cloudflare" || !active.grant.valid(&cfg) || active.closing.is_cancelled() || manager.shutdown.is_cancelled()
        || cfg["tunnelEnabled"] != true || cfg["tunnelUrl"].as_str() != Some(active.url.as_str())
    { return Err(denied()); }
    let dir = root.join("tunnel");
    if !matches_state(&dir, &active.id, &active.url).await? { return Err(denied()); }
    Ok(dir)
}

fn changed_url(active: &mut Running) -> Option<String> {
    let mut next = None;
    let mut closed = false;
    if let Some(updates) = active.url_updates.as_mut() {
        loop {
            match updates.try_recv() {
                Ok(url) => next = Some(url),
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
    }
    if closed { active.url_updates = None; }
    if let Some(url) = next { active.pending_url = Some(url); }
    if active.pending_url.as_deref() == Some(active.url.as_str()) {
        active.pending_url = None;
    }
    active.pending_url.clone()
}

async fn register_url(manager: &Manager, active: &mut Running, dir: &Path, url: &str) -> Result<()> {
    if url == active.url.as_str() || authorized_dir(manager, active).await?.as_path() != dir || !active.alive() {
        return Err(failed());
    }
    let registration = json!({"shortId":&active.id,"tunnelUrl":url});
    let res = manager.client.post(WORKER).json(&registration)
        .send().await.map_err(|_| failed())?;
    if !res.status().is_success() {
        return Err(failed());
    }
    save(manager, dir, &active.id, Some(url), Some(active.url.as_str())).await?;
    active.url = url.to_owned();
    active.reachable = false;
    active.pending_url = None;
    Ok(())
}

async fn supervise(manager: &Manager, active: &mut Running) -> Result<()> {
    if active.url.is_empty() || active.ingress.0.is_finished() { return Err(failed()); }
    let dir = authorized_dir(manager, active).await?;
    // Only a reaped child of this slot may be replaced; live children reconnect in place.
    if active.child.try_wait().map_err(|_| failed())?.is_none() {
        if let Some(url) = changed_url(active) {
            // Keep the pending URL for the next tick if registration is temporarily unavailable.
            let _ = register_url(manager, active, &dir, &url).await;
        }
        return Ok(());
    }
    active.reachable = false;
    active.url_updates = None;
    active.pending_url = None;
    if active.retry_at.is_some_and(|at| at > tokio::time::Instant::now()) { return Ok(()); }
    active.retry_at = Some(tokio::time::Instant::now() + super::RECOVERY_INTERVAL);
    if manager.client.head(WORKER).send().await.is_err() { return Ok(()); }
    let root = dir.parent().ok_or_else(failed)?;
    let bin = binary(manager, root).await?;
    let origin = active._reservation.local_addr().map_err(|_| failed())?;
    if !origin.ip().is_loopback() || cloudflared_running(&dir).await?
        || authorized_dir(manager, active).await? != dir || active.ingress.0.is_finished()
    { return Err(failed()); }
    active.retry_at = Some(tokio::time::Instant::now() + super::RECOVERY_COOLDOWN);
    let child = spawn(&bin, origin)?;
    active.child = child;
    let mut check = tokio::time::interval(super::RECOVERY_INTERVAL);
    let id = active.id.clone();
    let old = active.url.clone();
    let grant = active.grant.clone();
    let result = tokio::select! {
        biased;
        _ = async {
            loop {
                check.tick().await;
                let Ok((cfg, root)) = context(&manager.auth.pool).await else { break };
                if !grant.valid(&cfg) || root.join("tunnel") != dir || cfg["tunnelEnabled"] != true
                    || cfg["tunnelUrl"] != old || !matches!(short_id(&dir).await, Ok(current) if current == id)
                { break; }
            }
        } => return Err(denied()),
        result = initialize(manager, active, &dir) => result,
    };
    if result.is_err() {
        if active.child.try_wait().map_err(|_| failed())?.is_none() {
            active.child.kill().await.map_err(|_| failed())?;
        }
        authorized_dir(manager, active).await?;
        tracing::warn!("Tunnel reconnect failed; waiting for cooldown");
    }
    Ok(())
}

async fn initialize(manager: &Manager, active: &mut Running, dir: &Path) -> Result<()> {
    let stdout = active.child.stdout.take().ok_or_else(failed)?;
    let stderr = active.child.stderr.take().ok_or_else(failed)?;
    let id = &active.id;
    let (url, updates) = tokio::select! {
        biased;
        _ = active.closing.cancelled() => return Err(failed()),
        _ = active.child.wait() => return Err(failed()),
        result = async {
            let (url, updates) = timeout(START, discover(stdout, stderr)).await.map_err(|_| failed())??;
            let (cfg, root) = context(&manager.auth.pool).await?;
            if !active.grant.valid(&cfg) || cfg["tunnelProvider"] != "cloudflare" || root.join("tunnel") != dir
                || (!active.url.is_empty() && (cfg["tunnelEnabled"] != true || cfg["tunnelUrl"] != active.url))
            { return Err(denied()); }
            if !active.url.is_empty() && url == active.url { return Err(failed()); }
            let registration = json!({"shortId":id,"tunnelUrl":url});
            let res = manager.client.post(WORKER).json(&registration)
                .send().await.map_err(|_| failed())?;
            if !res.status().is_success() {
                return Err(failed());
            }
            let endpoint = public(id);
            timeout(START, async {
                while !healthy(&manager.client, &endpoint).await {
                    sleep(RETRY).await;
                }
                let _ = healthy(&manager.client, &url).await;
                sleep(WARMUP).await;
            }).await.map_err(|_| failed())?;
            Ok::<_, Response>((url, updates))
        } => result?,
    };
    active.url_updates = Some(updates);
    active.pending_url = None;
    if !active.alive() {
        return Err(failed());
    }
    let previous = if active.url.is_empty() {
        if !active.grant.valid(&context(&manager.auth.pool).await?.0) { return Err(denied()); }
        None
    } else {
        if authorized_dir(manager, active).await? != dir { return Err(denied()); }
        Some(active.url.as_str())
    };
    save(manager, dir, &active.id, Some(&url), previous).await?;
    active.url = url;
    active.reachable = true;
    if !active.alive() {
        return Err(failed());
    }
    Ok(())
}

fn success(active: &Running, reused: bool) -> Response {
    let mut data = json!({"success":true,"tunnelUrl":active.url,"shortId":active.id,"publicUrl":public(&active.id)});
    if reused {
        data["alreadyRunning"] = json!(true);
    }
    response(StatusCode::OK, data)
}

async fn enable(
    Extension(manager): Extension<Shared>,
    Extension(peer): Extension<Peer>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&manager, peer, &headers)?;
    let mut pending = manager.pending.lock().await;
    let mut slot = manager.owned.try_lock().map_err(|_| failed())?;
    if manager.shutdown.is_cancelled() {
        return Err(failed());
    }
    let token = slot.as_ref().filter(|active| !active.closing.is_cancelled())
        .map(|_| pending.clone()).unwrap_or_else(|| manager.shutdown.child_token());
    *pending = token.clone();
    drop(pending);
    let (cfg, root) = context(&manager.auth.pool).await?;
    let grant = super::Grant::new(&manager.auth, &headers, &cfg).ok_or_else(denied)?;
    if !grant.valid(&cfg) || cfg["tunnelProvider"] != "cloudflare" { return Err(denied()); }
    let dir = root.join("tunnel");
    if cloudflared_running(&dir).await? {
        return Err(failed());
    }
    let id = short_id(&dir).await?;
    let start = async {
        if let Some(active) = slot.as_mut() {
            let endpoint = public(&active.id);
            let checks = tokio::join!(
                healthy(&manager.client, &active.url),
                healthy(&manager.client, &endpoint)
            );
            if checks == (true, true) && active.alive() && active.id == id
                && cfg["tunnelEnabled"] == true && cfg["tunnelUrl"] == active.url
            {
                active.grant = grant;
                active.reachable = true;
                return Ok(None);
            }
            stop(&mut slot).await?;
        }
        launch(&manager, id, grant, &token, &root).await.map(Some)
    };
    let started = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(failed()),
        result = start => result?,
    };
    let Some(active) = started else {
        if token.is_cancelled() {
            return Err(failed());
        }
        return Ok(success(slot.as_ref().ok_or_else(failed)?, true));
    };
    // A dropped request leaves cleanup to the supervisor, never to Child::drop.
    let active = slot.insert(active);
    let guard = active.closing.clone().drop_guard();
    if let Err(error) = initialize(&manager, active, &dir).await {
        stop(&mut slot).await?;
        return Err(error);
    }
    let result = success(active, false);
    guard.disarm();
    Ok(result)
}

async fn disable(
    Extension(manager): Extension<Shared>,
    Extension(peer): Extension<Peer>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&manager, peer, &headers)?;
    let pending = manager.pending.lock().await;
    pending.cancel();
    let mut slot = manager.owned.lock().await;
    stop(&mut slot).await?;
    let (_, root) = context(&manager.auth.pool).await?;
    #[cfg(unix)]
    if binding(&root, manager.port).is_some() {
        match fs::remove_file(root.join("auth").join(HANDOFF)).await {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(failed()),
        }
    }
    let dir = root.join("tunnel");
    if cloudflared_running(&dir).await? {
        return Err(failed());
    }
    if read_state(&dir, "state.json").await?.is_empty() {
        let patch = json!({"tunnelEnabled":false,"tunnelUrl":""});
        crate::db::update_settings(&manager.auth.pool, &patch)
            .await
            .map_err(|_| failed())?;
    } else {
        save(&manager, &dir, &short_id(&dir).await?, None, None).await?;
    }
    Ok(response(StatusCode::OK, json!({"success":true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lib::auth::SESSION_COOKIE;
    use std::net::Ipv4Addr;

    #[tokio::test]
    async fn tunnel_admin_rejects_invalid_requests_before_pending_lock() {
        const PORT: u16 = 20128;
        let Some(dir) = super::super::tests::isolated_home() else { return };
        let pool = SqlitePool::connect_lazy("sqlite::memory:").unwrap();
        let manager = Arc::new(Manager {
            sources: Default::default(),
            auth: AuthState::new(pool, &dir).unwrap(),
            port: PORT,
            client: Client::builder().no_proxy().https_only(true).build().unwrap(),
            owned: Arc::new(Mutex::new(None)),
            download: Arc::default(),
            pending: Mutex::new(CancellationToken::new()),
            shutdown: CancellationToken::new(),
        });
        let mut valid = HeaderMap::new();
        let host = format!("localhost:{PORT}");
        valid.insert("host", host.parse().unwrap());
        valid.insert("origin", format!("http://{host}").parse().unwrap());
        let cookie = format!("{SESSION_COOKIE}={}", manager.auth.issue());
        valid.insert("cookie", cookie.parse().unwrap());
        let local = Ipv4Addr::LOCALHOST;
        let peer = Peer::from_socket(Some(local.into()), &mut valid);
        assert!(authorize(&manager, peer, &valid).is_ok());

        let mut wrong_port = valid.clone();
        let other = format!("localhost:{}", PORT + 1);
        wrong_port.insert("host", other.parse().unwrap());
        wrong_port.insert("origin", format!("http://{other}").parse().unwrap());
        let mut mismatch = valid.clone();
        mismatch.insert("origin", format!("http://{local}:{PORT}").parse().unwrap());
        let mut anonymous = valid.clone();
        anonymous.remove("cookie");

        // Hold the first post-authorization lock so a regression cannot start any work.
        let _pending = manager.pending.lock().await;
        for (case, ip, mut headers) in [
            ("remote", Ipv4Addr::new(192, 0, 2, 1), valid),
            ("wrong listener port", local, wrong_port),
            ("different local origin", local, mismatch),
            ("missing session", local, anonymous),
        ] {
            let peer = Peer::from_socket(Some(ip.into()), &mut headers);
            let start = enable(Extension(manager.clone()), Extension(peer), headers.clone());
            let stop = disable(Extension(manager.clone()), Extension(peer), headers);
            assert_forbidden(case, "enable", start).await;
            assert_forbidden(case, "disable", stop).await;
        }
    }

    async fn assert_forbidden(
        case: &str,
        action: &str,
        request: impl std::future::Future<Output = Result<Response>>,
    ) {
        let result = tokio::select! {
            biased;
            result = request => result,
            _ = std::future::ready(()) => panic!("{action}: {case} reached pending work"),
        };
        assert_eq!(result.unwrap_err().status(), StatusCode::FORBIDDEN, "{action}: {case}");
    }
}
