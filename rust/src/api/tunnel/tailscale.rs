use super::{command, context, failure, online, response, TAILSCALE_SOCKET};
use crate::{api::auto_options, lib::auth::AuthState, proxy::Peer};
use axum::{Extension, Router, http::{HeaderMap, StatusCode}, response::Response};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{os::unix::fs::{FileTypeExt, MetadataExt}, path::{Path, PathBuf}, sync::Arc, time::Duration};
use tokio::{fs, net::{TcpListener, UnixStream}, process::Child, sync::Mutex, task::JoinHandle, time::{sleep, timeout, Instant}};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Response>;
pub(super) type Shared = Arc<Manager>;
const START: Duration = Duration::from_secs(25);
const POLL: Duration = Duration::from_millis(250);
const LOGIN: Duration = Duration::from_secs(300);
const LOGIN_WAIT: Duration = Duration::from_secs(15);
const INSTALL: Duration = Duration::from_secs(300);
const CERT: Duration = Duration::from_secs(30);
const SHORT_ID_LEN: usize = 6;
const SHORT_ID_LABELS: &[u8] = b"abcdefghijklmnpqrstuvwxyz23456789";

pub(super) struct Manager {
    #[cfg(target_os = "macos")]
    app: super::app_funnel::Shared,
    sources: super::StatusSources,
    auth: AuthState,
    port: Option<u16>,
    shutdown: CancellationToken,
    slot: Mutex<Option<Session>>,
    pending: Mutex<CancellationToken>,
}

struct Recovery {
    grant: super::Grant,
    token: CancellationToken,
    url: String,
    node: String,
    check_at: Instant,
    retry_at: Instant,
}

struct Session {
    recovery: Option<Recovery>,
    daemon: Child,
    socket_id: Option<(u64, u64)>,
    stopping: bool,
    login: Option<Child>,
    socket: PathBuf,
    uid: u32,
    cli: PathBuf,
    hostname: String,
    _tools: Option<Tools>,
    runtime: tempfile::TempDir,
    published: bool,
    restartable: bool,
    expires: Option<Instant>,
    server: JoinHandle<std::io::Result<()>>,
    reservation: std::net::TcpListener,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.server.abort();
    }
}

fn failed() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "Private Tailscale session unavailable")
}

pub(super) fn routes(auth: AuthState, listener: &TcpListener, shutdown: CancellationToken, tasks: &mut Vec<JoinHandle<()>>, sources: super::StatusSources) -> (Router<SqlitePool>, Shared) {
    let manager = Arc::new(Manager {
        #[cfg(target_os = "macos")]
        app: super::app_funnel::manager(auth.clone(), listener, shutdown.clone(), tasks, sources.clone()),
        sources, auth, port: listener.local_addr().ok().map(|addr| addr.port()),
        shutdown: shutdown.clone(), slot: Mutex::new(None),
        pending: Mutex::new(shutdown.child_token()),
    });
    let worker = manager.clone();
    tasks.push(tokio::spawn(async move {
        if restore_session(&worker).await.is_err() {
            tracing::warn!("Tailscale restart authorization unavailable; enable locally");
        }
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = sleep(Duration::from_secs(2)) => (),
            }
            let Ok(mut slot) = worker.slot.try_lock() else { continue };
            let Some(s) = slot.as_mut() else { continue };
            if shutdown.is_cancelled() { break; }
            let mut cleanup = needs_cleanup(s.stopping, s.expires, Instant::now()) || !s.owned().await;
            if !cleanup && s.expires.is_none() {
                if let Some(mut recovery) = s.recovery.take() {
                    let token = recovery.token.clone();
                    cleanup = tokio::select! {
                        biased;
                        _ = token.cancelled() => true,
                        result = timeout(START, s.recover(&worker, &mut recovery)) => !matches!(result, Ok(Ok(()))),
                    };
                    s.recovery = Some(recovery);
                } else {
                    cleanup = true;
                }
            }
            if shutdown.is_cancelled() { break; }
            if cleanup && stop(&mut slot).await.is_err() {
                tracing::warn!("Private Tailscale cleanup failed; retrying");
            }
        }
        // Aborting the shutdown waiter must not cancel reaping or release the reservation.
        let cleanup = tokio::spawn(async move {
            let mut slot = worker.slot.lock().await;
            if let Some(session) = slot.as_mut() && session.restartable && !session.stopping && session.expires.is_none()
                && !matches!(timeout(START, save_restart(&worker, session)).await, Ok(Ok(())))
            { tracing::warn!("Tailscale restart authorization not saved"); }
            while stop(&mut slot).await.is_err() {
                tracing::warn!("Private Tailscale shutdown failed; retaining port");
                sleep(POLL).await;
            }
        });
        if cleanup.await.is_err() {
            tracing::error!("Private Tailscale shutdown interrupted");
        }
    }));
    let controls = Router::new()
        .route("/api/tunnel/tailscale-install", auto_options!(post(install)))
        .route("/api/tunnel/tailscale-enable", auto_options!(post(enable)))
        .route("/api/tunnel/tailscale-disable", auto_options!(post(disable)))
        .layer(Extension(manager.clone()));
    (controls, manager)
}

impl Manager {
    pub(super) async fn snapshot(&self, funnel: bool) -> super::Snapshot {
        let mut result = super::Snapshot::default();
        let Ok(mut slot) = self.slot.try_lock() else { return result };
        let Some(s) = slot.as_mut() else {
            #[cfg(target_os = "macos")]
            if self.app.occupied().await || prefer_app().await { return self.app.snapshot(funnel).await; }
            result.needs_login = funnel;
            return result;
        };
        if self.shutdown.is_cancelled() || needs_cleanup(s.stopping, s.expires, Instant::now()) {
            return result;
        }
        let Some(status) = s.probe(false).await else { return result };
        result.needs_login = status["BackendState"] == "NeedsLogin";
        result.daemon = status["BackendState"].is_string();
        result.logged_in = online(&status);
        if funnel && result.logged_in && s.expires.is_none() {
            let Some(recovery) = s.recovery.as_ref() else { return result };
            let Ok((cfg, root)) = context(&self.auth.pool).await else { return result };
            if recovery.token.is_cancelled() || !recovery.grant.valid(&cfg)
                || cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != recovery.url
                || root.join("tailscale").join(TAILSCALE_SOCKET) != s.socket
                || status["Self"]["ID"] != recovery.node
            { return result; }
            let expected = recovery.url.clone();
            let token = recovery.token.clone();
            result.url = s.funnel_url(&status).await.ok().filter(|url| *url == expected && !token.is_cancelled());
        }
        if self.shutdown.is_cancelled() || !s.owned().await { return super::Snapshot::default(); }
        result
    }
}

fn authorize(m: &Manager, peer: Peer, headers: &HeaderMap) -> Result<()> {
    let denied = || failure(StatusCode::FORBIDDEN, "Direct admin session required");
    let port = m.port.ok_or_else(denied)?;
    let host = crate::proxy::header(headers, "host").ok_or_else(denied)?;
    if !peer.local || peer.via_proxy || !peer.socket.is_some_and(|addr| addr.is_loopback())
        || !["localhost", "127.0.0.1", "[::1]"].iter().any(|name| host == format!("{name}:{port}"))
        || headers.get_all("host").iter().count() != 1 || headers.get_all("origin").iter().count() != 1
        || crate::proxy::header(headers, "origin") != Some(format!("http://{host}").as_str())
        || headers.keys().any(|name| name.as_str().starts_with("cf-"))
        || m.auth.session(headers).is_none()
    {
        return Err(denied());
    }
    Ok(())
}

async fn checked_path(name: &Path) -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    let owners = [0u32];
    #[cfg(not(target_os = "linux"))]
    let owners = [0u32, process_uid().await?];
    #[cfg(target_os = "linux")]
    let path = name.to_path_buf();
    #[cfg(not(target_os = "linux"))]
    let path = fs::canonicalize(name).await.map_err(|_| failed())?;
    for part in path.ancestors() {
        let meta = fs::symlink_metadata(part).await.map_err(|_| failed())?;
        let valid = if part == path.as_path() { meta.is_file() && meta.mode() & 0o111 != 0 } else { meta.is_dir() };
        #[cfg(target_os = "linux")]
        let unsafe_mode = meta.mode() & 0o6022 != 0;
        // Homebrew prefixes are admin-group writable; keep strict checks for root-owned paths.
        #[cfg(not(target_os = "linux"))]
        let unsafe_mode = meta.mode() & 0o6002 != 0
            || (meta.uid() == 0 && meta.mode() & 0o0022 != 0);
        if !valid || !owners.contains(&meta.uid()) || unsafe_mode { return Err(failed()); }
    }
    Ok(path)
}

async fn binary(paths: &[&'static str]) -> Result<PathBuf> {
    for &name in paths {
        if let Ok(path) = checked_path(Path::new(name)).await {
            return Ok(path);
        }
    }
    Err(failed())
}

#[cfg(target_os = "macos")]
async fn brew_path() -> Result<Option<PathBuf>> {
    let Some(path) = super::locate("brew").await? else {
        return Ok(None);
    };
    let path = fs::canonicalize(path).await.map_err(|_| failed())?;
    let uid = process_uid().await?;
    for part in path.ancestors() {
        let meta = fs::symlink_metadata(part).await.map_err(|_| failed())?;
        let valid = if part == path.as_path() {
            meta.is_file() && meta.mode() & 0o111 != 0
        } else {
            meta.is_dir()
        };
        // Homebrew prefixes are commonly admin-group writable; reject foreign owners and world/set-id bits.
        if !valid || ![0u32, uid].contains(&meta.uid()) || meta.mode() & 0o6002 != 0 {
            return Err(failed());
        }
    }
    Ok(Some(path))
}

#[cfg(target_os = "macos")]
async fn install_mac_package(
    m: &Manager,
    peer: Peer,
    headers: &HeaderMap,
    root: &Path,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncWriteExt;
    const DEFAULT_VERSION: &str = "1.106.7";
    const DEFAULT_SHA256: &str = "f780fb344d96867fea5ba880237c632748454b100d13ac0fe8785d7fedb6859d";
    let version = std::env::var("ROUTER9_TAILSCALE_MAC_PKG_VERSION").ok()
        .or_else(|| option_env!("ROUTER9_TAILSCALE_MAC_PKG_VERSION").map(str::to_owned))
        .unwrap_or_else(|| DEFAULT_VERSION.to_owned());
    if version.len() > 32 || version.split('.').count() != 3
        || !version.split('.').all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
        return Err(failed());
    }
    let pin = std::env::var("ROUTER9_TAILSCALE_MAC_PKG_SHA256").ok()
        .or_else(|| option_env!("ROUTER9_TAILSCALE_MAC_PKG_SHA256").map(str::to_owned))
        .unwrap_or_else(|| DEFAULT_SHA256.to_owned());
    if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(failed());
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DOWNLOAD)
        .build()
        .map_err(|_| failed())?;
    let bytes = fetch(&client, &format!("stable/Tailscale-{version}-macos.pkg"), PACKAGE_LIMIT).await?;
    if !format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(&pin) {
        return Err(failed());
    }
    let dir = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(root)
        .map_err(|_| failed())?;
    let pkg = dir.path().join("Tailscale.pkg");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&pkg)
        .await
        .map_err(|_| failed())?;
    file.write_all(&bytes).await.map_err(|_| failed())?;
    file.sync_all().await.map_err(|_| failed())?;
    drop(file);
    for (tool, args) in [
        ("/usr/sbin/pkgutil", &["--check-signature"][..]),
        ("/usr/sbin/spctl", &["--assess", "--type", "install"][..]),
    ] {
        let program = checked_path(Path::new(tool)).await?;
        let status = timeout(EXTRACT, command(&program).args(args).arg(&pkg).status())
            .await
            .map_err(|_| failed())?
            .map_err(|_| failed())?;
        if !status.success() {
            return Err(failed());
        }
    }
    let open = checked_path(Path::new("/usr/bin/open")).await?;
    let app = Path::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    let previous = fs::symlink_metadata(app)
        .await
        .ok()
        .map(|m| (m.dev(), m.ino(), m.mtime(), m.mtime_nsec()));
    authorize(m, peer, headers)?;
    if m.shutdown.is_cancelled() {
        return Err(failed());
    }
    // Only the system Installer may request administrator approval.
    let status = timeout(
        INSTALL,
        command(&open)
            .args(["-W", "-b", "com.apple.installer"])
            .arg(&pkg)
            .status(),
    )
    .await
    .map_err(|_| failed())?
    .map_err(|_| failed())?;
    if !status.success() {
        return Err(failed());
    }
    authorize(m, peer, headers)?;
    verify_mac_app(previous).await
}

#[cfg(target_os = "macos")]
pub(super) async fn verify_mac_app(previous: Option<(u64, u64, i64, i64)>) -> Result<()> {
    let app = Path::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    if fs::canonicalize(app).await.map_err(|_| failed())? != app { return Err(failed()); }
    for parent in app.ancestors().skip(1).take(3) {
        let meta = fs::symlink_metadata(parent).await.map_err(|_| failed())?;
        if !meta.is_dir() || meta.uid() != 0 || meta.mode() & 0o022 != 0 { return Err(failed()); }
    }
    let current = fs::symlink_metadata(app).await.map_err(|_| failed())?;
    if !current.is_file()
        || current.uid() != 0
        || current.mode() & 0o6022 != 0
        || current.mode() & 0o111 == 0
        || previous
            == Some((
                current.dev(),
                current.ino(),
                current.mtime(),
                current.mtime_nsec(),
            ))
    {
        return Err(failed());
    }
    let codesign = checked_path(Path::new("/usr/bin/codesign")).await?;
    let status = timeout(
        EXTRACT,
        command(&codesign)
            .args([
                "--verify",
                "--strict",
                "--deep",
                "-R=anchor apple generic and certificate leaf[subject.OU] = \"W5364U7YZB\"",
                "/Applications/Tailscale.app",
            ])
            .status(),
    )
    .await
    .map_err(|_| failed())?
    .map_err(|_| failed())?;
    if !status.success() {
        return Err(failed());
    }
    Ok(())
}

const PACKAGE_LIMIT: usize = 96 * 1024 * 1024;
const TOOL_LIMIT: u64 = 160 * 1024 * 1024;
const DOWNLOAD: Duration = Duration::from_secs(120);
const EXTRACT: Duration = Duration::from_secs(30);

struct Package {
    name: &'static str,
    sha256: &'static str,
}

#[cfg(test)]
mod distribution_tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn rejects_invalid_and_wrong_length_signatures() {
        let signer = Ed25519KeyPair::from_seed_unchecked(&[1; 32]).unwrap();
        let keys: [PublicKey; 1] = [signer.public_key().as_ref().try_into().unwrap()];
        let message = b"distsign verification";
        let signature = signer.sign(message);
        let mut bytes = signature.as_ref().to_vec();
        assert_eq!(bytes.len(), SIGNATURE_SIZE);
        assert!(verify_any(&keys, message, &bytes).is_ok());
        assert!(verify_any(&keys, message, &bytes[..SIGNATURE_SIZE - 1]).is_err());
        bytes.push(0);
        assert!(verify_any(&keys, message, &bytes).is_err());
        bytes.truncate(SIGNATURE_SIZE);
        bytes[0] ^= 1;
        assert!(verify_any(&keys, message, &bytes).is_err());
    }

    #[test]
    fn rejects_unsupported_cpu() {
        assert!(package_for_arch("x86_64").is_ok());
        assert!(package_for_arch("aarch64").is_ok());
        assert!(matches!(package_for_arch("riscv64"), Err(err) if err.status() == StatusCode::NOT_IMPLEMENTED));
    }
}

fn package() -> Result<Package> {
    package_for_arch(std::env::consts::ARCH)
}

fn package_for_arch(arch: &str) -> Result<Package> {
    match arch {
        "x86_64" => Ok(Package {
            name: "tailscale_1.106.6_amd64",
            sha256: "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7",
        }),
        "aarch64" => Ok(Package {
            name: "tailscale_1.106.6_arm64",
            sha256: "76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28",
        }),
        _ => Err(failure(StatusCode::NOT_IMPLEMENTED, "Unsupported Tailscale architecture")),
    }
}

#[cfg(target_os = "linux")]
async fn process_uid() -> Result<u32> {
    let status = fs::read_to_string("/proc/self/status").await.map_err(|_| failed())?;
    let ids = status.lines().find_map(|s| s.strip_prefix("Uid:"))
        .ok_or_else(failed)?.split_whitespace().collect::<Vec<_>>();
    if ids.len() != 4 || ids.iter().any(|id| *id != ids[0]) { return Err(failed()); }
    ids[0].parse::<u32>().map_err(|_| failed())
}

#[cfg(not(target_os = "linux"))]
async fn process_uid() -> Result<u32> {
    unsafe extern "C" {
        fn getuid() -> u32;
        fn geteuid() -> u32;
    }
    // SAFETY: getuid/geteuid take no arguments and return the process user IDs.
    let (uid, euid) = unsafe { (getuid(), geteuid()) };
    if uid != euid { return Err(failed()); }
    Ok(uid)
}

async fn user(root: &Path) -> Result<u32> {
    let uid = process_uid().await?;
    if uid == 0 { return Err(failure(StatusCode::FORBIDDEN, "Non-root process required")); }
    if !root.is_absolute() { return Err(failed()); }
    for part in root.ancestors() {
        let meta = fs::symlink_metadata(part).await.map_err(|_| failed())?;
        if !meta.is_dir() || ![uid, 0].contains(&meta.uid()) || meta.mode() & 0o022 != 0 {
            return Err(failed());
        }
    }
    Ok(uid)
}

struct Tools(PathBuf);

impl Drop for Tools {
    fn drop(&mut self) {
        for name in ["tailscale", "tailscaled", "package.tgz"] {
            if let Err(e) = std::fs::remove_file(self.0.join(name)) && e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("Could not clean private Tailscale file");
            }
        }
        if std::fs::remove_dir(&self.0).is_err() { tracing::warn!("Could not clean private Tailscale directory"); }
    }
}

const DIST_ROOTS: [&str; 2] = [
    "Psrabv2YNiEDhPlnLVSMtB5EKACm7zxvKxfvYD4i7X8=",
    "ZjjKhUHBtLNRSO1dhOTjrXJGJ8lDe1594WM2XDuheVQ=",
];
const BUNDLE_LIMIT: usize = 1 << 20;
const SIGNATURE_SIZE: usize = 64;
type PublicKey = [u8; 32];

fn public_key(encoded: &str) -> Result<PublicKey> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    STANDARD.decode(encoded).map_err(|_| failed())?.try_into().map_err(|_| failed())
}

fn verify_any(keys: &[PublicKey], message: &[u8], signature: &[u8]) -> Result<()> {
    use ring::signature::{ED25519, UnparsedPublicKey};
    if signature.len() != SIGNATURE_SIZE || !keys.iter().any(|key| {
        UnparsedPublicKey::new(&ED25519, key).verify(message, signature).is_ok()
    }) { return Err(failed()); }
    Ok(())
}

fn signing_keys(bundle: &[u8], signature: &[u8]) -> Result<Vec<PublicKey>> {
    let [first, second] = DIST_ROOTS.map(public_key);
    verify_any(&[first?, second?], bundle, signature)?;
    let mut keys = Vec::new();
    let mut lines = std::str::from_utf8(bundle).map_err(|_| failed())?.lines();
    while let Some(line) = lines.next() {
        if line.is_empty() { continue; }
        if line != "-----BEGIN SIGNING PUBLIC KEY-----" { return Err(failed()); }
        let key = public_key(lines.next().ok_or_else(failed)?)?;
        if lines.next() != Some("-----END SIGNING PUBLIC KEY-----") { return Err(failed()); }
        keys.push(key);
    }
    if keys.is_empty() { return Err(failed()); }
    Ok(keys)
}

async fn fetch(client: &reqwest::Client, path: &str, limit: usize) -> Result<Vec<u8>> {
    let mut res = client.get(format!("https://pkgs.tailscale.com/{path}"))
        .send().await.map_err(|_| failed())?;
    if res.status() != StatusCode::OK || res.content_length().is_some_and(|len| len > limit as u64) {
        return Err(failed());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| failed())? {
        if chunk.len() > limit - bytes.len() { return Err(failed()); }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() { return Err(failed()); }
    Ok(bytes)
}

impl Package {
    fn path(&self, root: &Path) -> PathBuf { root.join(format!("{}.tgz", self.name)) }

    async fn verify(&self, cached: Option<Vec<u8>>) -> Result<Vec<u8>> {
        use blake2::{Blake2s256, Digest};
        use ring::digest::{SHA256, digest};
        let client = reqwest::Client::builder().https_only(true).no_proxy()
            .redirect(reqwest::redirect::Policy::none()).timeout(DOWNLOAD)
            .build().map_err(|_| failed())?;
        let path = format!("stable/{}.tgz", self.name);
        // Refresh trust metadata even for cached packages to honor signing key rotation.
        let (keys, bytes, signature) = timeout(DOWNLOAD, async {
            let bundle = fetch(&client, "distsign.pub", BUNDLE_LIMIT).await?;
            let proof = fetch(&client, "distsign.pub.sig", SIGNATURE_SIZE).await?;
            let keys = signing_keys(&bundle, &proof)?;
            let bytes = match cached {
                Some(bytes) => bytes,
                None => fetch(&client, &path, PACKAGE_LIMIT).await?,
            };
            let signature = fetch(&client, &format!("{path}.sig"), SIGNATURE_SIZE).await?;
            Ok::<_, Response>((keys, bytes, signature))
        }).await.map_err(|_| failed())??;
        let pin = self.sha256;
        tokio::task::spawn_blocking(move || {
            let actual = digest(&SHA256, &bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>();
            if actual != pin { return Err(failed()); }
            let mut message = Blake2s256::digest(&bytes).to_vec();
            message.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
            verify_any(&keys, &message, &signature)?;
            Ok(bytes)
        }).await.map_err(|_| failed())?
    }

    async fn download(&self) -> Result<Vec<u8>> {
        self.verify(None).await
    }

    async fn cached(&self, root: &Path, uid: u32) -> Result<Option<Vec<u8>>> {
        use tokio::io::AsyncReadExt;
        let path = self.path(root);
        let meta = match fs::symlink_metadata(&path).await {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(failed()),
        };
        if !meta.is_file() || meta.uid() != uid || meta.mode() & 0o7077 != 0 || meta.len() > PACKAGE_LIMIT as u64 {
            return Err(failed());
        }
        let mut bytes = Vec::new();
        fs::File::open(path).await.map_err(|_| failed())?.take(PACKAGE_LIMIT as u64 + 1)
            .read_to_end(&mut bytes).await.map_err(|_| failed())?;
        if bytes.is_empty() || bytes.len() > PACKAGE_LIMIT { return Err(failed()); }
        self.verify(Some(bytes)).await.map(Some)
    }

    async fn unpack(&self, root: &Path, bytes: &[u8]) -> Result<Tools> {
        use std::{os::unix::fs::{DirBuilderExt, PermissionsExt}, process::Stdio};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let tar = binary(&["/usr/bin/tar"]).await?;
        binary(&["/usr/bin/gzip"]).await?;
        let dir = root.join(uuid::Uuid::new_v4().to_string());
        std::fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| failed())?;
        let tools = Tools(dir);
        for name in ["tailscale", "tailscaled"] {
            // Only stdout is consumed; archive names and permissions never reach the filesystem.
            let mut child = command(&tar).env("PATH", "/usr/bin").current_dir(&tools.0)
                .args(["-xzOf", "-", "--"]).arg(format!("{}/{name}", self.name))
                .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().map_err(|_| failed())?;
            let mut input = child.stdin.take().ok_or_else(failed)?;
            let mut output = child.stdout.take().ok_or_else(failed)?.take(TOOL_LIMIT + 1);
            let mut file = fs::OpenOptions::new().create_new(true).write(true).mode(0o600)
                .open(tools.0.join(name)).await.map_err(|_| failed())?;
            let write = async move { input.write_all(bytes).await };
            let read = async {
                let count = tokio::io::copy(&mut output, &mut file).await?;
                if count == 0 || count > TOOL_LIMIT { return Err(std::io::ErrorKind::InvalidData.into()); }
                file.sync_all().await
            };
            let (_, _, status) = tokio::try_join!(write, read, child.wait()).map_err(|_| failed())?;
            if !status.success() { return Err(failed()); }
            file.set_permissions(std::fs::Permissions::from_mode(0o500)).await.map_err(|_| failed())?;
        }
        Ok(tools)
    }
}

#[cfg(target_os = "linux")]
const CLI_PATHS: &[&str] = &["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
#[cfg(target_os = "macos")]
const CLI_PATHS: &[&str] = &[
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/usr/bin/tailscale",
    "/usr/sbin/tailscale",
];
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const CLI_PATHS: &[&str] = &["/usr/local/bin/tailscale", "/usr/bin/tailscale"];
#[cfg(target_os = "linux")]
const DAEMON_PATHS: &[&str] = &["/usr/sbin/tailscaled", "/usr/bin/tailscaled", "/usr/local/bin/tailscaled"];
#[cfg(target_os = "macos")]
const DAEMON_PATHS: &[&str] = &[
    "/opt/homebrew/bin/tailscaled",
    "/opt/homebrew/sbin/tailscaled",
    "/usr/local/bin/tailscaled",
    "/usr/local/sbin/tailscaled",
    "/usr/bin/tailscaled",
    "/usr/sbin/tailscaled",
];
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
const DAEMON_PATHS: &[&str] = &["/usr/sbin/tailscaled", "/usr/local/bin/tailscaled", "/usr/bin/tailscaled"];

#[cfg(target_os = "macos")]
pub(super) async fn prefer_app() -> bool {
    (binary(CLI_PATHS).await.is_err() || binary(DAEMON_PATHS).await.is_err()) && verify_mac_app(None).await.is_ok()
}

pub(super) async fn installed(root: &Path) -> bool {
    let Ok(uid) = user(root).await else { return false };
    #[cfg(target_os = "linux")]
    if let Ok(pkg) = package() {
        match pkg.cached(root, uid).await {
            Ok(Some(_)) => return true,
            Err(_) => return false,
            Ok(None) => (),
        }
    }
    let _ = uid;
    #[cfg(target_os = "macos")]
    if verify_mac_app(None).await.is_ok(){return true;}
    binary(CLI_PATHS).await.is_ok() && binary(DAEMON_PATHS).await.is_ok()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
const SYSTEM_SOCKET: &str = "/var/run/tailscale/tailscaled.sock";

#[cfg(target_os = "linux")]
pub(super) async fn system_status() -> super::Snapshot {
    use tokio::io::AsyncReadExt;
    let mut result = super::Snapshot::default();
    match fs::symlink_metadata(SYSTEM_SOCKET).await {
        Ok(meta) if meta.file_type().is_socket() => (),
        _ => return result,
    }
    let Ok(bin) = binary(CLI_PATHS).await else { return result };
    let status = timeout(super::PROBE_TIMEOUT, async {
        let mut child = command(&bin)
            .arg("--socket").arg(SYSTEM_SOCKET)
            .args(["status", "--json"])
            .stdout(std::process::Stdio::piped())
            .spawn().ok()?;
        let mut stdout = child.stdout.take()?;
        let mut bytes = Vec::new();
        stdout.take(super::STATE_LIMIT + 1).read_to_end(&mut bytes).await.ok()?;
        if !child.wait().await.ok()?.success() || bytes.len() as u64 > super::STATE_LIMIT { return None; }
        serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object)
    }).await.ok().flatten();
    let Some(status) = status else { return result };
    result.daemon = status["BackendState"] == "Running";
    result.logged_in = online(&status);
    result
}

#[cfg(target_os = "macos")]
pub(super) async fn system_status() -> super::Snapshot {
    // A system daemon can report status but never authorizes a private Funnel.
    timeout(super::PROBE_TIMEOUT, async {
        for path in [SYSTEM_SOCKET, "/var/run/tailscaled.socket"] {
            let Ok(meta) = fs::symlink_metadata(path).await else { continue };
            if !meta.file_type().is_socket() || meta.uid() != 0 { continue; }
            let Ok(stream) = UnixStream::connect(path).await else { continue };
            if !stream.peer_cred().is_ok_and(|peer| peer.uid() == 0) { continue; }
            if let Some(status) = local_status(stream, false).await {
                return super::Snapshot {
                    daemon: status["BackendState"] == "Running",
                    logged_in: online(&status),
                    ..Default::default()
                };
            }
        }
        super::Snapshot::default()
    }).await.unwrap_or_default()
}

async fn install(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    use axum::response::{IntoResponse, Sse, sse::Event};
    #[cfg(target_os = "linux")]
    use tokio::io::AsyncWriteExt;
    authorize(&m, peer.clone(), &headers)?;
    let (cfg, root) = context(&m.auth.pool).await?;
    if cfg["requireLogin"] != true || !cfg["password"].as_str().is_some_and(|p| !p.is_empty()) {
        return Err(failure(StatusCode::FORBIDDEN, "Protected admin session required"));
    }
    user(&root).await?;
    #[cfg(target_os = "linux")]
    let pkg = package()?;
    let stream = async_stream::stream! {
        yield Ok::<_, std::convert::Infallible>(Event::default().event("progress").data(r#"{"message":"Verifying Tailscale package"}"#));
        let action = async {
            let mut slot = m.slot.try_lock().map_err(|_| failed())?;
            if slot.is_some() { return Err(failed()); }
            #[cfg(target_os = "linux")]
            {
                let bytes = pkg.download().await?;
                let tools = timeout(EXTRACT, pkg.unpack(&root, &bytes)).await.map_err(|_| failed())??;
                let temp = tools.0.join("package.tgz");
                let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600)
                    .open(&temp).await.map_err(|_| failed())?;
                file.write_all(&bytes).await.map_err(|_| failed())?;
                file.sync_all().await.map_err(|_| failed())?;
                authorize(&m, peer, &headers)?;
                if m.shutdown.is_cancelled() { return Err(failed()); }
                std::fs::rename(temp, pkg.path(&root)).map_err(|_| failed())?;
            }
            #[cfg(target_os = "macos")]
            {
                if m.app.occupied().await { return Err(failed()); }
                if prefer_app().await { return Ok(None); }
                let Some(brew) = brew_path().await? else {
                    install_mac_package(&m,peer,&headers,&root).await?;
                    return Ok(None);
                };
                let mut brew_cmd = command(&brew);
                brew_cmd.args(["install", "tailscale"]);
                for name in ["HOME", "USER", "TMPDIR", "PATH"] {
                    if let Some(value) = std::env::var_os(name) { brew_cmd.env(name, value); }
                }
                let mut child = brew_cmd.spawn().map_err(|_| failed())?;
                let status = tokio::select! {
                    biased;
                    _ = m.shutdown.cancelled() => return Err(failed()),
                    result = timeout(INSTALL, child.wait()) => result.map_err(|_| failed())?.map_err(|_| failed())?,
                };
                if !status.success() { return Err(failed()); }
                authorize(&m, peer, &headers)?;
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            {
                let _ = &root;
                authorize(&m, peer, &headers)?;
                return Err(failure(StatusCode::NOT_IMPLEMENTED, "Automatic Tailscale installation is unavailable on this platform"));
            }
            let mut session = tokio::select! {
                biased;
                _ = m.shutdown.cancelled() => return Err(failed()),
                result = start(&root, m.auth.clone(), m.sources.clone()) => result?,
            };
            let auth_url = tokio::select! {
                biased;
                _ = m.shutdown.cancelled() => return Err(failed()),
                result = timeout(LOGIN_WAIT, session.login()) => result.unwrap_or_else(|_| Err(failed())),
            }?;
            session.expires = Some(Instant::now() + LOGIN);
            *slot = Some(session);
            Ok::<_, Response>(Some(auth_url))
        };
        let result = tokio::select! {
            _ = m.shutdown.cancelled() => Err(failed()),
            result = action => result,
        };
        yield Ok(match result {
            Ok(None) => Event::default().event("done").data(json!({"success":true,"authUrl":null,"requiresAppLogin":true}).to_string()),
            Ok(Some(auth_url)) => Event::default().event("done")
                .data(json!({"success":true,"authUrl":auth_url}).to_string()),
            Err(_) => Event::default().event("error")
                .data(r#"{"error":"Verified Tailscale installation unavailable"}"#),
        });
    };
    let mut reply = Sse::new(stream).into_response();
    reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
    Ok(reply)
}

const RESTART: &str = "tailscale-restart.json";

async fn save_restart(manager: &Manager, session: &mut Session) -> Result<()> {
    use std::io::Write;
    let (cfg, root) = context(&manager.auth.pool).await?;
    let binding = super::cloudflare::binding(&root, manager.port.filter(|p| *p != 0).ok_or_else(failed)?).ok_or_else(failed)?;
    let status = session.probe(false).await.filter(online).ok_or_else(failed)?;
    let url = session.funnel_url(&status).await?;
    let recovery = session.recovery.as_ref().ok_or_else(failed)?;
    if !recovery.grant.valid(&cfg) || cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != url
        || recovery.url != url || status["Self"]["ID"] != recovery.node { return Err(failed()); }
    let record = json!({"binding":binding,"node":recovery.node,"url":url,"issued":recovery.grant.issued,
        "expires":recovery.grant.expires,"policy":recovery.grant.policy});
    let dir = root.join("auth");
    let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| failed())?;
    temp.write_all(record.to_string().as_bytes()).and_then(|_| temp.as_file().sync_all()).map_err(|_| failed())?;
    temp.persist_noclobber(dir.join(RESTART)).map_err(|_| failed())?;
    Ok(())
}

async fn restore_session(manager: &Manager) -> Result<()> {
    let mut pending = manager.pending.lock().await;
    let mut slot = manager.slot.lock().await;
    if slot.is_some() || pending.is_cancelled() { return Ok(()); }
    let (cfg, root) = context(&manager.auth.pool).await?;
    let dir = root.join("auth");
    let path = dir.join(RESTART);
    let bytes = super::read_state(&dir, RESTART).await?;
    if bytes.is_empty() { return Ok(()); }
    let binding = super::cloudflare::binding(&root, manager.port.filter(|p| *p != 0).ok_or_else(failed)?).ok_or_else(failed)?;
    let meta = fs::symlink_metadata(&path).await.map_err(|_| failed())?;
    if !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o077 != 0 || meta.uid() != user(&root).await? {
        return Err(failed());
    }
    fs::remove_file(path).await.map_err(|_| failed())?;
    let record: Value = serde_json::from_slice(&bytes).map_err(|_| failed())?;
    #[cfg(target_os = "macos")]
    if prefer_app().await || manager.app.occupied().await { return Err(failed()); }
    let grant = super::Grant {
        issued: record["issued"].as_i64().ok_or_else(failed)?,
        expires: record["expires"].as_i64().ok_or_else(failed)?,
        policy: super::Grant::policy(&cfg).ok_or_else(failed)?,
    };
    let url = record["url"].as_str().filter(|s| !s.is_empty()).ok_or_else(failed)?.to_owned();
    let node = record["node"].as_str().filter(|s| !s.is_empty()).ok_or_else(failed)?.to_owned();
    if slot.is_some() || pending.is_cancelled() || !grant.valid(&cfg) || record["binding"] != binding
        || record["policy"] != json!(grant.policy) || cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != url
        || grant.expires.saturating_sub(grant.issued) > crate::lib::auth::SESSION_SECONDS
        || !(grant.issued..grant.expires).contains(&meta.mtime()) { return Err(failed()); }
    let token = manager.shutdown.child_token();
    *pending = token.clone();
    drop(pending);
    let action = async {
        let session = slot.insert(start(&root, manager.auth.clone(), manager.sources.clone()).await?);
        loop {
            if let Some(status) = session.probe(false).await {
                if online(&status) {
                    if status["Self"]["ID"] != node || Session::endpoint(&status)? != url || !session.empty_config().await? {
                        return Err(failed());
                    }
                    break;
                }
                if status["BackendState"] == "NeedsLogin" { return Err(failed()); }
            }
            sleep(POLL).await;
        }
        let mut recovery = Recovery { grant, token: token.clone(), url, node,
            check_at: Instant::now(), retry_at: Instant::now() };
        session.recover(manager, &mut recovery).await?;
        let status = session.probe(false).await.filter(online).ok_or_else(failed)?;
        if status["Self"]["ID"] != recovery.node || session.funnel_url(&status).await? != recovery.url
            || token.is_cancelled() { return Err(failed()); }
        session.restartable = true;
        session.recovery = Some(recovery);
        session.expires = None;
        Ok(())
    };
    let restored = tokio::select! {
        biased;
        _ = token.cancelled() => false,
        result = timeout(START, action) => matches!(result, Ok(Ok(()))),
    };
    if !restored { stop(&mut slot).await?; return Err(failed()); }
    Ok(())
}

async fn session_hostname(root: &Path) -> String {
    let dir = root.join("tunnel");
    if let Ok(bytes) = super::read_state(&dir, "state.json").await
        && let Ok(state) = serde_json::from_slice::<Value>(&bytes)
        && let Some(id) = state["shortId"].as_str().filter(|id| {
            id.len() == SHORT_ID_LEN && id.bytes().all(|b| SHORT_ID_LABELS.contains(&b))
        })
    {
        return id.to_owned();
    }
    uuid::Uuid::new_v4()
        .as_bytes()
        .iter()
        .take(SHORT_ID_LEN)
        .map(|b| SHORT_ID_LABELS[*b as usize % SHORT_ID_LABELS.len()] as char)
        .collect()
}

const LOGIN_SNAPSHOT: &str = "router9-login.state";
const DAEMON_STATE: &str = "tailscaled.state";
const LOGIN_LIMIT: u64 = 4 * 1024 * 1024;

// Copy only a private pre-Funnel snapshot. Never restart from an active daemon's Serve config.
fn copy_login(source: &Path, dest: &Path, uid: u32, optional: bool) -> Result<()> {
    use std::io::{Read, Write};
    let meta = match std::fs::symlink_metadata(source) {
        Err(e) if optional && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(meta) => meta,
        _ => return Err(failed()),
    };
    if !meta.is_file() || meta.uid() != uid || meta.mode() & 0o077 != 0 || meta.nlink() != 1
        || !(1..=LOGIN_LIMIT).contains(&meta.len()) { return Err(failed()); }
    let file = std::fs::File::open(source).map_err(|_| failed())?;
    let opened = file.metadata().map_err(|_| failed())?;
    if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) { return Err(failed()); }
    let mut bytes = Vec::new();
    file.take(LOGIN_LIMIT + 1).read_to_end(&mut bytes).map_err(|_| failed())?;
    if bytes.len() as u64 != meta.len() { return Err(failed()); }
    let state: Value = serde_json::from_slice(&bytes).map_err(|_| failed())?;
    let entries = state.as_object().filter(|obj| !obj.is_empty()).ok_or_else(failed)?;
    if entries.iter().any(|(key, value)| key.to_ascii_lowercase().contains("serve") || !value.is_string()) {
        return Err(failed());
    }
    let mut temp = tempfile::NamedTempFile::new_in(dest.parent().ok_or_else(failed)?).map_err(|_| failed())?;
    temp.write_all(&bytes).and_then(|_| temp.as_file().sync_all()).map_err(|_| failed())?;
    temp.persist(dest).map_err(|_| failed())?;
    Ok(())
}

async fn start(root: &Path, auth: AuthState, sources: super::StatusSources) -> Result<Session> {
    let uid = user(root).await?;
    #[cfg(target_os = "linux")]
    let tools = if let Ok(pkg) = package() && let Some(bytes) = pkg.cached(root, uid).await? {
        Some(timeout(EXTRACT, pkg.unpack(root, &bytes)).await.map_err(|_| failed())??)
    } else { None };
    #[cfg(not(target_os = "linux"))]
    let tools: Option<Tools> = None;
    let (cli, bin) = if let Some(tools) = &tools {
        (tools.0.join("tailscale"), tools.0.join("tailscaled"))
    } else {
        (binary(CLI_PATHS).await?, binary(DAEMON_PATHS).await?)
    };
    let hostname = session_hostname(root).await;
    let dir = root.join("tailscale");
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    if let Err(e) = builder.create(&dir).await && e.kind() != std::io::ErrorKind::AlreadyExists { return Err(failed()); }
    let meta = fs::symlink_metadata(&dir).await.map_err(|_| failed())?;
    let socket = dir.join(TAILSCALE_SOCKET);
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0
        || !matches!(fs::symlink_metadata(&socket).await, Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    { return Err(failed()); }
    let runtime = tempfile::Builder::new().prefix("session-").tempdir_in(&dir).map_err(|_| failed())?;
    let state = runtime.path().join(DAEMON_STATE);
    copy_login(&dir.join(LOGIN_SNAPSHOT), &state, uid, true)?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.map_err(|_| failed())?;
    let reservation = listener.into_std().map_err(|_| failed())?;
    let listener = TcpListener::from_std(reservation.try_clone().map_err(|_| failed())?).map_err(|_| failed())?;
    let app = super::authorized_ingress(auth, true, sources);
    // Never restore persisted Serve targets that could now point to another service.
    let daemon = command(&bin).args(["--tun=userspace-networking", "--no-logs-no-support"])
        .arg("--state").arg(&state).arg("--statedir").arg(runtime.path()).arg("--socket").arg(&socket)
        .spawn().map_err(|_| failed())?;
    Ok(Session {
        recovery: None, daemon, socket_id: None, stopping: false, login: None, socket, uid, cli, hostname, _tools: tools,
        expires: Some(Instant::now()), reservation, runtime, published: false, restartable: false,
        server: tokio::spawn(async move { axum::serve(listener, app).await }),
    })
}

fn matches_peer(uid: u32, child: Option<u32>, peer_uid: u32, peer_pid: Option<i32>) -> bool {
    uid == peer_uid && peer_pid.is_some_and(|pid| pid > 0 && Some(pid as u32) == child)
}

async fn local_status(mut stream: UnixStream, funnel: bool) -> Option<Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // Use the authenticated stream itself; HTTP/1.0 avoids chunked framing.
    let path = if funnel { "serve-config" } else { "status?peers=false" };
    let request = format!("GET /localapi/v0/{path} HTTP/1.0\r\nHost: local-tailscaled.sock\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut bytes = Vec::new();
    stream.take(super::OUTPUT_LIMIT + 1).read_to_end(&mut bytes).await.ok()?;
    if bytes.len() as u64 > super::OUTPUT_LIMIT { return None; }
    let end = bytes.windows(4).position(|w| w == b"\r\n\r\n")?;
    let mut lines = std::str::from_utf8(&bytes[..end]).ok()?.split("\r\n");
    let status = lines.next()?;
    if !status.starts_with("HTTP/1.0 200 ") && !status.starts_with("HTTP/1.1 200 ") { return None; }
    let body = &bytes[end + 4..];
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("transfer-encoding")
            || (name.eq_ignore_ascii_case("content-length") && value.trim().parse::<usize>().ok()? != body.len())
        { return None; }
    }
    serde_json::from_slice::<Value>(body).ok().filter(Value::is_object)
}

impl Session {
    async fn verified_stream(&mut self) -> Option<UnixStream> {
        if !matches!(self.daemon.try_wait(), Ok(None)) { return None; }
        let dir = fs::symlink_metadata(self.socket.parent()?).await.ok()?;
        if !dir.is_dir() || dir.uid() != self.uid || dir.mode() & 0o077 != 0 { return None; }
        let meta = fs::symlink_metadata(&self.socket).await.ok()?;
        let id = self.socket_id.unwrap_or((meta.dev(), meta.ino()));
        if !same_socket(self.uid, id, &meta) { return None; }
        let stream = timeout(super::PROBE_TIMEOUT, UnixStream::connect(&self.socket)).await.ok()?.ok()?;
        let peer = stream.peer_cred().ok()?;
        if !matches_peer(self.uid, self.daemon.id(), peer.uid(), peer.pid()) { return None; }
        let after = fs::symlink_metadata(&self.socket).await.ok()?;
        if !same_socket(self.uid, id, &after) || !matches!(self.daemon.try_wait(), Ok(None)) { return None; }
        self.socket_id = Some(id);
        Some(stream)
    }

    async fn verify_socket(&mut self) -> bool {
        self.verified_stream().await.is_some()
    }

    async fn owned(&mut self) -> bool {
        !self.stopping && !self.server.is_finished() && self.verify_socket().await
    }

    async fn probe(&mut self, funnel: bool) -> Option<Value> {
        if self.stopping || self.server.is_finished() { return None; }
        timeout(super::PROBE_TIMEOUT, async {
            let status = local_status(self.verified_stream().await?, funnel).await?;
            matches!(self.daemon.try_wait(), Ok(None)).then_some(status)
        }).await.ok()?
    }

    async fn connect(&mut self, established: bool) -> Result<Value> {
        if let Some(child) = self.login.as_mut()
            && child.try_wait().map_err(|_| failed())?.is_some()
        {
            self.login = None;
        }
        loop {
            if !matches!(self.daemon.try_wait(), Ok(None)) { return Err(failed()); }
            if let Some(status) = self.probe(false).await {
                if online(&status) { break; }
                if status["BackendState"] == "NeedsLogin"
                    && let Some(url) = super::tailscale_auth_url(&status)
                {
                    return Ok(json!({"success":false,"needsLogin":true,"authUrl":url}));
                }
                if self.login.is_none() {
                    self.login = Some(command(&self.cli).arg("--socket").arg(&self.socket)
                        .args(["up", "--accept-dns=false", "--accept-routes=false"])
                        .arg(format!("--hostname={}", self.hostname))
                        .spawn().map_err(|_| failed())?);
                }
            }
            sleep(POLL).await;
        }
        if !self.published {
            if !self.empty_config().await? || !self.owned().await { return Err(failed()); }
            let dest = self.socket.parent().ok_or_else(failed)?.join(LOGIN_SNAPSHOT);
            if copy_login(&self.runtime.path().join(DAEMON_STATE), &dest, self.uid, false).is_err() {
                tracing::warn!("Tailscale login snapshot unavailable; session will not be restored");
                self.restartable = false;
            } else { self.restartable = true; }
        }
        if (!established || self.empty_config().await?)
            && let Some(url) = self.open_funnel().await?
        {
            return Ok(json!({"success":false,"funnelNotEnabled":true,"enableUrl":url}));
        }
        let status = self.probe(false).await.filter(online).ok_or_else(failed)?;
        let url = self.funnel_url(&status).await?;
        Ok(json!({"success":true,"tunnelUrl":url}))
    }

    // Start the login flow only; Funnel stays gated by the enable path.
    async fn login(&mut self) -> Result<Option<String>> {
        let mut started = self.login.is_some();
        let deadline = Instant::now() + LOGIN_WAIT;
        loop {
            if !matches!(self.daemon.try_wait(), Ok(None)) { return Err(failed()); }
            if let Some(status) = self.probe(false).await {
                if online(&status) { return Ok(None); }
                if status["BackendState"] == "NeedsLogin"
                    && let Some(url) = super::tailscale_auth_url(&status)
                {
                    return Ok(Some(url.to_owned()));
                }
                if !started {
                    self.login = Some(command(&self.cli).arg("--socket").arg(&self.socket)
                        .args(["up", "--accept-dns=false", "--accept-routes=false"])
                        .arg(format!("--hostname={}", self.hostname))
                        .spawn().map_err(|_| failed())?);
                    started = true;
                }
            }
            if Instant::now() >= deadline { return Err(failed()); }
            sleep(POLL).await;
        }
    }

    async fn empty_config(&mut self) -> Result<bool> {
        let config = self.probe(true).await.ok_or_else(failed)?;
        Ok(config.as_object().ok_or_else(failed)?.iter().all(|(key, value)| {
            matches!(key.as_str(), "TCP" | "Web" | "AllowFunnel" | "Foreground" | "Services")
                && (value.is_null() || value.as_object().is_some_and(|rules| rules.is_empty()))
        }))
    }

    async fn open_funnel(&mut self) -> Result<Option<String>> {
        use std::process::Stdio;
        use tokio::io::AsyncReadExt;

        if !self.owned().await { return Err(failed()); }
        let target = self.target()?;
        self.published = true;
        let mut child = command(&self.cli).arg("--socket").arg(&self.socket)
            .args(["funnel", "--bg", "--https=443", &target])
            .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|_| failed())?;
        let mut stdout = child.stdout.take().ok_or_else(failed)?;
        let mut stderr = child.stderr.take().ok_or_else(failed)?;
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let (mut out_done, mut err_done) = (false, false);
        // The CLI may wait for approval without exiting, splitting the prompt across writes.
        while !out_done || !err_done {
            tokio::select! {
                n = stdout.read_buf(&mut out), if !out_done => out_done = n.map_err(|_| failed())? == 0,
                n = stderr.read_buf(&mut err), if !err_done => err_done = n.map_err(|_| failed())? == 0,
            }
            if out.len() + err.len() > super::STATE_LIMIT as usize { return Err(failed()); }
            if let Some(url) = super::funnel_consent(&out, &err, out_done, err_done) {
                terminate(&mut child).await.map_err(|_| failed())?;
                if !self.owned().await || !self.empty_config().await? { return Err(failed()); }
                return Ok(Some(url));
            }
        }
        if !child.wait().await.map_err(|_| failed())?.success() || !self.owned().await { return Err(failed()); }
        Ok(None)
    }

    async fn recover(&mut self, manager: &Manager, recovery: &mut Recovery) -> Result<()> {
        if recovery.check_at > Instant::now() { return Ok(()); }
        recovery.check_at = Instant::now() + super::RECOVERY_INTERVAL;
        let authorized = async || -> Result<PathBuf> {
            let (cfg, root) = context(&manager.auth.pool).await?;
            if !recovery.grant.valid(&cfg) || cfg["tailscaleEnabled"] != true
                || cfg["tailscaleUrl"] != recovery.url || recovery.token.is_cancelled()
            { return Err(failed()); }
            Ok(root.join("tailscale").join(TAILSCALE_SOCKET))
        };
        if authorized().await? != self.socket { return Err(failed()); }
        let Some(status) = self.probe(false).await else { return Ok(()) };
        if !online(&status) { return Ok(()); }
        if status["Self"]["ID"] != recovery.node || Self::endpoint(&status)? != recovery.url {
            return Err(failed());
        }
        if !self.empty_config().await? {
            if self.funnel_url(&status).await? != recovery.url { return Err(failed()); }
            return Ok(());
        }
        if recovery.retry_at > Instant::now() { return Ok(()); }
        recovery.retry_at = Instant::now() + super::RECOVERY_COOLDOWN;
        if authorized().await? != self.socket || !self.empty_config().await? { return Err(failed()); }
        if self.open_funnel().await?.is_some() { return Err(failed()); }
        let status = self.probe(false).await.filter(online).ok_or_else(failed)?;
        if status["Self"]["ID"] != recovery.node || self.funnel_url(&status).await? != recovery.url
            || authorized().await? != self.socket
        { return Err(failed()); }
        Ok(())
    }

    fn target(&self) -> Result<String> {
        let addr = self.reservation.local_addr().map_err(|_| failed())?;
        if !addr.ip().is_loopback() || addr.port() == 0 { return Err(failed()); }
        Ok(format!("http://{addr}"))
    }

    fn endpoint(status: &Value) -> Result<String> {
        let dns = status["Self"]["DNSName"].as_str().ok_or_else(failed)?;
        let host = dns.strip_suffix('.').unwrap_or(dns);
        if status["TUN"] != false || !host.ends_with(".ts.net") || host.split('.').count() != 4
            || !host.split('.').all(|s| (1..=63).contains(&s.len()) && !s.starts_with('-') && !s.ends_with('-') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
            || !status["CertDomains"].as_array().is_some_and(|names| names.iter().any(|name| name.as_str() == Some(host)))
        { return Err(failed()); }
        Ok(format!("https://{host}"))
    }

    async fn funnel_url(&mut self, status: &Value) -> Result<String> {
        let target = self.target()?;
        let url = Self::endpoint(status)?;
        let host = url.strip_prefix("https://").ok_or_else(failed)?;
        let key = format!("{host}:443");
        let config = self.probe(true).await.ok_or_else(failed)?;
        // More specific mounts or foreground rules can route requests elsewhere.
        if config["AllowFunnel"] != json!({(key.as_str()): true})
            || config["TCP"] != json!({"443":{"HTTPS": true}})
            || config["Web"] != json!({(key.as_str()):{"Handlers":{"/": {"Proxy": target}}}})
            || !(config["Services"].is_null() || config["Services"].as_object().is_some_and(|rules| rules.is_empty()))
            || !(config["Foreground"].is_null() || config["Foreground"].as_object().is_some_and(|rules| rules.is_empty()))
            || !self.owned().await
        { return Err(failed()); }
        Ok(url)
    }

    async fn provision_cert(&mut self, host: &str) {
        use std::os::unix::fs::PermissionsExt;
        let Some(dir) = self.socket.parent().map(|root| root.join("certs")) else { return };
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        if let Err(e) = builder.create(&dir).await && e.kind() != std::io::ErrorKind::AlreadyExists { return; }
        let Ok(meta) = fs::symlink_metadata(&dir).await else { return };
        if !meta.is_dir() || meta.uid() != self.uid || meta.mode() & 0o077 != 0 { return; }
        let cert = dir.join(format!("{host}.crt"));
        let key = dir.join(format!("{host}.key"));
        for path in [&cert, &key] {
            match fs::symlink_metadata(path).await {
                Ok(meta) if meta.is_file() && meta.uid() == self.uid => {
                    if fs::remove_file(path).await.is_err() { return; }
                }
                Ok(_) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return,
            }
        }
        let Ok(mut child) = command(&self.cli).arg("--socket").arg(&self.socket)
            .arg("cert").arg("--cert-file").arg(&cert).arg("--key-file").arg(&key).arg(host)
            .spawn()
        else { return };
        let ok = timeout(CERT, child.wait()).await.ok().and_then(|result| result.ok()).is_some_and(|status| status.success());
        if !ok {
            tracing::warn!("Tailscale certificate provisioning failed; continuing");
            return;
        }
        for path in [&cert, &key] {
            let owned = fs::symlink_metadata(path).await.is_ok_and(|meta| meta.is_file() && meta.uid() == self.uid);
            if owned {
                let _ = fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await;
            }
        }
    }
}


fn same_socket(uid: u32, id: (u64, u64), meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_socket() && meta.uid() == uid && (meta.dev(), meta.ino()) == id
}

fn needs_cleanup(stopping: bool, expires: Option<Instant>, now: Instant) -> bool {
    stopping || expires.is_some_and(|deadline| deadline <= now)
}

async fn terminate(child: &mut Child) -> std::io::Result<()> {
    if child.try_wait()?.is_none() {
        child.start_kill()?;
        child.wait().await?;
    }
    Ok(())
}

async fn stop(slot: &mut Option<Session>) -> Result<()> {
    let Some(s) = slot.as_mut() else { return Ok(()) };
    s.stopping = true;
    s.server.abort();
    // Give a just-spawned child a bounded chance to prove ownership before killing it.
    if s.socket_id.is_none() && s.daemon.id().is_some() {
        let _ = timeout(super::PROBE_TIMEOUT, async {
            while !s.verify_socket().await && s.daemon.id().is_some() {
                sleep(POLL).await;
            }
        }).await;
    }
    let login = async {
        if let Some(child) = &mut s.login { terminate(child).await?; }
        Ok::<(), std::io::Error>(())
    };
    let (login, daemon) = tokio::join!(login, terminate(&mut s.daemon));
    daemon.and(login).map_err(|_| failed())?;
    if let Some(id) = s.socket_id {
        // Keep the final check and unlink together; no detached unlink after cancellation.
        match std::fs::symlink_metadata(&s.socket) {
            Ok(meta) if same_socket(s.uid, id, &meta) => {
                std::fs::remove_file(&s.socket).map_err(|_| failed())?;
            }
            Ok(_) => tracing::warn!("Private Tailscale socket changed; leaving it untouched"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(failed()),
        }
    }
    *slot = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_peer_requires_both_identifiers() {
        assert!(matches_peer(10, Some(42), 10, Some(42)));
        assert!(!matches_peer(10, Some(42), 0, Some(42)));
        assert!(!matches_peer(10, Some(42), 10, Some(43)));
        assert!(!matches_peer(10, None, 10, None));
        assert!(!matches_peer(10, Some(42), 10, None));
        assert!(!matches_peer(10, None, 10, Some(42)));
    }

    #[test]
    fn interrupted_start_and_stop_cannot_be_reused() {
        let now = Instant::now();
        assert!(needs_cleanup(false, Some(now), now));
        assert!(needs_cleanup(true, None, now));
        assert!(needs_cleanup(true, Some(now + LOGIN), now));
        assert!(!needs_cleanup(false, Some(now + LOGIN), now));
        assert!(!needs_cleanup(false, None, now));
    }
}

async fn enable(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    authorize(&m, peer, &headers)?;
    let mut pending = m.pending.try_lock().map_err(|_| failed())?;
    let mut slot = m.slot.try_lock().map_err(|_| failed())?;
    let token = m.shutdown.child_token();
    *pending = token.clone();
    drop(pending);
    let (cfg, root) = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(failed()),
        result = context(&m.auth.pool) => result?,
    };
    let grant = super::Grant::new(&m.auth, &headers, &cfg)
        .ok_or_else(|| failure(StatusCode::FORBIDDEN, "Protected model ingress required"))?;
    if token.is_cancelled() || !grant.valid(&cfg) { return Err(failed()); }
    if let Some(s) = slot.as_mut()
        && (needs_cleanup(s.stopping, s.expires, Instant::now()) || !s.owned().await)
    {
        stop(&mut slot).await?;
    }
    #[cfg(target_os = "macos")]
    if slot.is_none() && (m.app.occupied().await || prefer_app().await) {
        return tokio::select! {
            biased;
            _ = token.cancelled() => Err(failed()),
            result = super::app_funnel::enable(Extension(m.app.clone()), Extension(peer), headers) => result,
        };
    }
    if slot.is_none() {
        let session = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(failed()),
            result = start(&root, m.auth.clone(), m.sources.clone()) => result?,
        };
        *slot = Some(session);
    }
    let s = slot.as_mut().ok_or_else(failed)?;
    // A disconnected caller must not leave a pending Funnel unattended.
    let established = s.expires.is_none();
    s.expires = Some(Instant::now());
    let action = async {
        let result = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(failed()),
            result = timeout(START, s.connect(established)) => result.unwrap_or_else(|_| Err(failed())),
        }?;
        if let Some(url) = result["tunnelUrl"].as_str() {
            let status = s.probe(false).await.filter(online).ok_or_else(failed)?;
            let node = status["Self"]["ID"].as_str().filter(|id| !id.is_empty()).ok_or_else(failed)?;
            if Session::endpoint(&status)? != url || !grant.valid(&context(&m.auth.pool).await?.0) { return Err(failed()); }
            let url = url.to_owned();
            let node = node.to_owned();
            s.recovery = Some(Recovery {
                grant, token: token.clone(), url: url.clone(), node,
                check_at: Instant::now() + super::RECOVERY_INTERVAL, retry_at: Instant::now(),
            });
            let host = url.strip_prefix("https://").ok_or_else(failed)?;
            s.provision_cert(host).await;
            super::wait_public_health(&url, &token).await?;
            let latest = context(&m.auth.pool).await?.0;
            let recovery = s.recovery.as_ref().ok_or_else(failed)?;
            if !recovery.grant.valid(&latest) || token.is_cancelled() { return Err(failed()); }
            let expected_node = recovery.node.clone();
            let status = s.probe(false).await.filter(online).ok_or_else(failed)?;
            if status["Self"]["ID"] != expected_node || s.funnel_url(&status).await? != url { return Err(failed()); }
            crate::db::update_settings(&m.auth.pool, &json!({"tailscaleEnabled":true,"tailscaleUrl":url})).await.map_err(|_| failed())?;
            s.expires = None;
        } else {
            s.expires = Some(Instant::now() + LOGIN);
        }
        let mut reply = response(StatusCode::OK, result);
        reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
        Ok(reply)
    };
    let result = tokio::select! {
        biased;
        _ = token.cancelled() => Err(failed()),
        result = action => result,
    };
    if result.is_err() { stop(&mut slot).await?; }
    result
}

async fn disable(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    authorize(&m, peer, &headers)?;
    let pending = m.pending.lock().await;
    pending.cancel();
    let mut slot = m.slot.lock().await;
    stop(&mut slot).await?;
    #[cfg(target_os = "macos")]
    if m.app.occupied().await {
        return super::app_funnel::disable(Extension(m.app.clone()), Extension(peer), headers).await;
    }
    crate::db::update_settings(&m.auth.pool, &json!({"tailscaleEnabled":false,"tailscaleUrl":""})).await.map_err(|_| failed())?;
    Ok(response(StatusCode::OK, json!({"success":true})))
}
