mod compress;
mod detect;
mod proxy;

use super::{failure, response};
use crate::{api::auto_options, proxy::Peer};
use axum::{
    Extension, Router,
    body::Bytes,
    extract::{Query, State},
    http::{Method, StatusCode},
    response::Response,
};
use detect::{MARKERS, binary, command, inspect, packages};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    collections::{HashMap, VecDeque},
    process::Stdio,
    sync::{Arc, Mutex as LogMutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};
use url::Url;

const DEFAULT_URL: &str = "http://localhost:8787";
const HEALTH_TIMEOUT: Duration = Duration::from_millis(1500);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(1800);
#[derive(Clone, Default)]
struct ManagedChild(Arc<Mutex<Option<ProxyChild>>>);

struct ProxyChild {
    child: Child,
    _readers: tokio::task::JoinSet<()>,
}

static MUTATION: Mutex<()> = Mutex::const_new(());
const STARTUP_WINDOW: Duration = Duration::from_secs(8);
const STOP_GRACE: Duration = Duration::from_secs(2);
const RESTART_GRACE: Duration = Duration::from_secs(3);
const DRAIN_GRACE: Duration = Duration::from_secs(1);
const LOG_LINES: usize = 15;
const PREFIX_BYTES: usize = 96;
static LOG: LogMutex<VecDeque<String>> = LogMutex::new(VecDeque::new());

fn log_tail() -> std::sync::MutexGuard<'static, VecDeque<String>> {
    LOG.lock().unwrap_or_else(|e| e.into_inner())
}

fn record(line: String) {
    let mut log = log_tail();
    if log.len() == LOG_LINES {
        log.pop_front();
    }
    log.push_back(line);
}

// Only emit fixed labels and known distribution names, never raw subprocess text.
fn progress(prefix: &[u8]) {
    let Ok(line) = std::str::from_utf8(prefix) else { return };
    let line = line.trim_start();
    for label in [
        "Collecting", "Downloading", "Using cached", "Requirement already satisfied:",
        "Building wheel for", "Installing collected packages:", "Successfully installed",
        "Found existing installation:", "Attempting uninstall:", "Uninstalling",
        "Successfully uninstalled", "WARNING:", "ERROR:",
    ] {
        if let Some(rest) = line.strip_prefix(label) {
            let name = rest.trim_start().split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                .next().unwrap_or_default();
            let known = std::iter::once("headroom-ai")
                .chain(MARKERS.into_iter().flat_map(|(_, names)| names))
                .find(|pkg| name.eq_ignore_ascii_case(pkg));
            record(match known {
                Some(pkg) => format!("{label} {pkg}"),
                None => label.to_owned(),
            });
            return;
        }
    }
}

async fn drain(
    mut pipe: impl AsyncRead + Unpin,
    mut emit: impl FnMut(&[u8]),
) -> std::io::Result<()> {
    let mut buf = [0; 4096];
    let mut prefix = Vec::with_capacity(PREFIX_BYTES);
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            emit(&prefix);
            return Ok(());
        }
        for &byte in &buf[..n] {
            if matches!(byte, b'\r' | b'\n') {
                emit(&prefix);
                prefix.clear();
            } else if prefix.len() < PREFIX_BYTES {
                prefix.push(byte);
            }
        }
    }
}

const MAX_PROXY_LOG: u64 = 1024 * 1024;

fn open_private(database: &std::path::Path, name: &str) -> std::io::Result<std::fs::File> {
    use std::{fs, io::ErrorKind};
    let db = database.parent().filter(|p| p.ends_with("db")).ok_or(ErrorKind::InvalidInput)?;
    let root = db.parent().filter(|p| !p.as_os_str().is_empty()).ok_or(ErrorKind::InvalidInput)?;
    let dir = root.join("headroom");
    let mut builder = fs::DirBuilder::new();
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options.mode(0o600);
        // O_NOFOLLOW | O_NONBLOCK.
        #[cfg(target_vendor = "apple")]
        options.custom_flags(0x100 | 0x4);
        #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
        options.custom_flags(0x8000 | 0x800);
        #[cfg(all(target_os = "linux", any(target_arch = "x86", target_arch = "x86_64", target_arch = "riscv64")))]
        options.custom_flags(0x20000 | 0x800);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000).write(true); // FILE_FLAG_OPEN_REPARSE_POINT
        // SetEndOfFile requires write access rather than append-only access.
        if name == windows_owner::RECORD { options.append(false); }
    }
    for path in [root, dir.as_path()] {
        if path == dir.as_path() {
            if let Err(e) = builder.create(path) {
                if e.kind() != ErrorKind::AlreadyExists { return Err(e); }
            }
        }
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() || !safe_entry(&meta) {
            return Err(ErrorKind::PermissionDenied.into());
        }
    }
    let path = dir.join(name);
    match fs::symlink_metadata(&path) {
        Ok(m) if !m.is_file() || !safe_entry(&m) => return Err(ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || !safe_entry(&meta) { return Err(ErrorKind::PermissionDenied.into()); }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 { return Err(ErrorKind::PermissionDenied.into()); }
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    }
    #[cfg(windows)]
    {
        use std::{ffi::c_void, os::windows::io::AsRawHandle};
        #[repr(C)]
        struct StandardInfo { allocation: i64, size: i64, links: u32, pending: u8, directory: u8 }
        unsafe extern "system" {
            fn GetFileInformationByHandleEx(h: *mut c_void, class: i32, out: *mut c_void, len: u32) -> i32;
        }
        let mut info = std::mem::MaybeUninit::<StandardInfo>::uninit();
        // SAFETY: FileStandardInfo writes the full structure on success.
        unsafe {
            if GetFileInformationByHandleEx(file.as_raw_handle(), 1, info.as_mut_ptr().cast(), std::mem::size_of::<StandardInfo>() as u32) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if info.assume_init().links != 1 { return Err(ErrorKind::PermissionDenied.into()); }
        }
    }
    Ok(file)
}

fn safe_entry(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        unsafe extern "C" { fn geteuid() -> u32; }
        // SAFETY: geteuid has no arguments or preconditions.
        if meta.uid() != unsafe { geteuid() } || meta.mode() & 0o022 != 0 { return false; }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 { return false; }
    }
    !meta.is_symlink()
}

fn write_event(file: &mut std::fs::File, event: &'static str) -> std::io::Result<()> {
    use std::io::Write;
    let line = format!("{} {event}\n", chrono::Utc::now().to_rfc3339());
    file.lock()?;
    let result: std::io::Result<()> = (|| {
        if file.metadata()?.len().saturating_add(line.len() as u64) > MAX_PROXY_LOG {
            file.set_len(0)?;
        }
        #[cfg(windows)]
        std::io::Seek::seek(file, std::io::SeekFrom::End(0))?;
        file.write_all(line.as_bytes())
    })();
    file.unlock()?;
    result
}

async fn proxy_output(pipe: impl AsyncRead + Unpin, tx: tokio::sync::mpsc::Sender<&'static str>) {
    // Never enqueue arbitrary subprocess bytes, including URLs, headers or tracebacks.
    let result = drain(pipe, |prefix| {
        let line = prefix.trim_ascii_start();
        let event = if line.starts_with(b"INFO:") {
            let message = line[5..].trim_ascii_start();
            ["Started server process", "Waiting for application startup", "Application startup complete",
                "Uvicorn running", "Shutting down", "Application shutdown complete", "Finished server process"]
                .into_iter().find(|label| message.starts_with(label.as_bytes())).unwrap_or("INFO")
        }
            else if line.starts_with(b"WARNING:") { "WARNING" }
            else if line.starts_with(b"ERROR:") { "ERROR" }
            else if line.starts_with(b"Traceback (") { "Traceback" }
            else if line.is_empty() { return; }
            else { "output redacted" };
        let _ = tx.try_send(event);
    }).await;
    if result.is_err() { tracing::warn!("Cannot read Headroom output"); }
}

async fn run_pip(cmd: &mut Command) -> Result<(), String> {
    let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()
        .map_err(|_| "Cannot launch pip".to_owned())?;
    let stdout = child.stdout.take().ok_or("Cannot read pip stdout")?;
    let stderr = child.stderr.take().ok_or("Cannot read pip stderr")?;
    let pipes = async { tokio::try_join!(drain(stdout, progress), drain(stderr, progress)) };
    tokio::pin!(pipes);
    let wait = async {
        tokio::select! {
            result = &mut pipes => {
                result?;
                child.wait().await
            }
            status = child.wait() => {
                let status = status?;
                // A descendant can keep a pipe open after pip exits.
                if let Ok(result) = timeout(DRAIN_GRACE, pipes).await {
                    result?;
                }
                Ok(status)
            }
        }
    };
    let status = timeout(INSTALL_TIMEOUT, wait).await
        .map_err(|_| "Headroom pip operation timed out")?
        .map_err(|_| "Cannot monitor pip")?;
    if !status.success() {
        return Err(format!("pip exited with {status}"));
    }
    Ok(())
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    response(status, json!({"error":message,"code":code}))
}

async fn config(pool: &SqlitePool) -> Result<(Url, Value), Response> {
    let settings = crate::db::get_settings(pool)
        .await
        .map_err(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Cannot read settings"))?;
    let url = configured_url(&settings)
        .ok_or_else(|| failure(StatusCode::BAD_REQUEST, "Invalid Headroom URL"))?;
    if !approved(pool, &url).await {
        return Err(failure(StatusCode::FORBIDDEN, "Approve the Headroom URL on the host before use"));
    }
    Ok((url, settings))
}

pub(in crate::api) async fn approved(pool: &SqlitePool, url: &Url) -> bool {
    if local(url) && url.path() == "/" && url.scheme() == "http" && url.port() == Some(8787) { return true; }
    if std::env::var("HEADROOM_URL").ok().and_then(|v| crate::db::headroom_url(&v)).as_ref() == Some(url) {
        return true;
    }
    sqlx::query_scalar::<_, String>("SELECT value FROM _meta WHERE key='approvedHeadroomUrl'")
        .fetch_optional(pool).await.is_ok_and(|value| value.as_deref() == Some(base_url(url)))
}

fn base_url(url: &Url) -> &str {
    url.as_str().trim_end_matches('/')
}

fn configured_url(settings: &Value) -> Option<Url> {
    if let Some(value) = settings["headroomUrl"].as_str().filter(|s| !s.is_empty()) {
        return crate::db::headroom_url(value);
    }
    let default = std::env::var("HEADROOM_URL").unwrap_or_default();
    crate::db::headroom_url(if default.is_empty() { DEFAULT_URL } else { &default })
}

fn append_path(url: &mut Url, path: &str) {
    url.set_path(&format!("{}{path}", url.path().trim_end_matches('/')));
}

fn local(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

const SIDECAR_ORIGIN: &str = "http://headroom:8787";

fn external_compressor(url: &Url) -> bool {
    !local(url) && url.username().is_empty() && url.password().is_none()
}

async fn compression_client(url: &Url) -> Option<reqwest::Client> {
    let mut builder = local_client().retry(reqwest::retry::never());
    if !local(url) {
        if !external_compressor(url) { return None; }
        if url.scheme() == "https" {
            builder = builder.https_only(true);
        } else if url.origin().ascii_serialization() == SIDECAR_ORIGIN {
            // Docker service discovery must resolve exclusively to private addresses.
            let name = url.host_str()?;
            let pins: Vec<_> = tokio::net::lookup_host((name, url.port()?)).await.ok()?.collect();
            if pins.is_empty() || pins.iter().any(|addr| match addr.ip() {
                std::net::IpAddr::V4(ip) => !ip.is_private(),
                std::net::IpAddr::V6(ip) => !ip.is_unique_local(),
            }) { return None; }
            builder = builder.resolve_to_addrs(name, &pins);
        }
    }
    builder.build().ok()
}

fn local_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .resolve("localhost", ([127, 0, 0, 1], 0).into())
        .redirect(reqwest::redirect::Policy::none())
}

// An inherited locked file distinguishes our process from a reused PID after a crash.
#[cfg(unix)]
fn lease(database: &std::path::Path) -> std::io::Result<std::fs::File> {
    let file = open_private(database, "proxy.owner")?;
    file.try_lock().map_err(|_| std::io::ErrorKind::WouldBlock)?;
    file.set_len(0)?;
    Ok(file)
}

#[cfg(target_os = "linux")]
fn owns_listener(id: u32, port: u16, ipv6: bool, file: &std::fs::File) -> Option<()> {
    use std::{fs, os::unix::fs::MetadataExt};
    let proc = std::path::PathBuf::from(format!("/proc/{id}"));
    let meta = file.metadata().ok()?;
    let stdin = fs::metadata(proc.join("fd/0")).ok()?;
    if (meta.dev(), meta.ino()) != (stdin.dev(), stdin.ino())
        || fs::metadata(&proc).ok()?.uid() != meta.uid() {
        return None;
    }
    let sockets: std::collections::HashSet<_> = fs::read_dir(proc.join("fd")).ok()?
        .flatten().filter_map(|e| fs::read_link(e.path()).ok()).collect();
    let (table, address) = if ipv6 {
        ("/proc/net/tcp6", "00000000000000000000000001000000")
    } else { ("/proc/net/tcp", "0100007F") };
    let addr = format!("{address}:{port:04X}");
    let mut found = false;
    for line in fs::read_to_string(table).ok()?.lines().skip(1) {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.get(3)? != &"0A" || fields.get(1)? != &addr.as_str() { continue; }
        let socket = std::path::PathBuf::from(format!("socket:[{}]", fields.get(9)?));
        if !sockets.contains(&socket) || found { return None; }
        found = true;
    }
    found.then_some(())
}

#[cfg(target_os = "macos")]
fn owns_listener(id: u32, port: u16, ipv6: bool, file: &std::fs::File) -> Option<()> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    let output = std::process::Command::new("/usr/sbin/lsof").env_clear()
        .args(["-nP", "-b", "-a", "-p", &id.to_string(), "-FpuftDinT"])
        .output().ok()?;
    let text = std::str::from_utf8(&output.stdout).ok()?;
    let mut records = text.split("\nf");
    let header = records.next()?;
    if !header.lines().any(|line| line == format!("u{}", meta.uid())) { return None; }
    let mut inherited = false;
    let mut listening = false;
    for record in records {
        let has = |value: &str| record.lines().any(|line| line == value);
        inherited |= record.lines().next() == Some("0") && has("tREG")
            && has(&format!("i{}", meta.ino())) && has(&format!("D{:#x}", meta.dev()));
        let host = if ipv6 { "[::1]" } else { "127.0.0.1" };
        listening |= has("TST=LISTEN") && has(&format!("n{host}:{port}"));
    }
    (inherited && listening).then_some(())
}

#[cfg(windows)]
mod windows_owner {
    use super::{Child, open_private};
    use std::{
        fs::File,
        io::{Read, Write},
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
        path::Path,
    };
    use uuid::Uuid;

    const JOB_OBJECT_QUERY: u32 = 0x0004;
    const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_TIMEOUT: u32 = 258;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_PID_LISTENER: i32 = 3;
    const AF_INET6: u32 = 23;
    const IPV4_ROW_WORDS: usize = 6;
    const IPV6_ROW_WORDS: usize = 14;
    pub(super) const RECORD: &str = "proxy.owner";

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attrs: RawHandle, name: *const u16) -> RawHandle;
        fn GetLastError() -> u32;
        fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
        fn OpenJobObjectW(access: u32, inherit: i32, name: *const u16) -> RawHandle;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
        fn IsProcessInJob(process: RawHandle, job: RawHandle, result: *mut i32) -> i32;
        fn WaitForSingleObject(handle: RawHandle, millis: u32) -> u32;
        fn GetProcessTimes(process: RawHandle, created: *mut u64, exited: *mut u64,
            kernel: *mut u64, user: *mut u64) -> i32;
    }

    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn GetExtendedTcpTable(table: *mut u32, size: *mut u32, sort: i32,
            family: u32, class: i32, reserved: u32) -> u32;
    }

    fn name(key: Uuid) -> Vec<u16> {
        format!("Local\\9router-headroom-{key}\0").encode_utf16().collect()
    }

    fn created(process: RawHandle) -> Option<u64> {
        let (mut start, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        // FILETIME occupies two contiguous DWORDs; all four outputs remain live.
        unsafe {
            (GetProcessTimes(process, &mut start, &mut exit, &mut kernel, &mut user) != 0)
                .then_some(start)
        }
    }

    pub(super) fn register(child: &Child) -> Option<(Uuid, u64)> {
        let key = Uuid::new_v4();
        let label = name(key);
        let process = child.raw_handle()?;
        // Only assign the live child handle to a fresh job, never a PID from disk.
        unsafe {
            let raw = CreateJobObjectW(std::ptr::null_mut(), label.as_ptr());
            if raw.is_null() { return None; }
            let existing = GetLastError() == ERROR_ALREADY_EXISTS;
            let job = OwnedHandle::from_raw_handle(raw);
            if existing || AssignProcessToJobObject(job.as_raw_handle(), process) == 0 { return None; }
        }
        // The job survives its last handle while its processes are alive.
        Some((key, created(process)?))
    }

    pub(super) fn save(db: &Path, pid: u32, port: u16, key: Uuid, start: u64) -> std::io::Result<()> {
        let mut file = open_private(db, RECORD)?;
        file.try_lock().map_err(|_| std::io::ErrorKind::WouldBlock)?;
        file.set_len(0)?;
        writeln!(file, "{pid}:{port}:{key}:{start}")?;
        file.sync_data()
    }

    fn member(job: &OwnedHandle, pid: u32) -> Option<OwnedHandle> {
        if pid <= 1 { return None; }
        // OpenProcess returns a new owned handle or NULL; no termination access.
        unsafe {
            let raw = OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, 0, pid);
            if raw.is_null() { return None; }
            let process = OwnedHandle::from_raw_handle(raw);
            let mut inside = 0;
            (IsProcessInJob(raw, job.as_raw_handle(), &mut inside) != 0 && inside != 0)
                .then_some(process)
        }
    }

    fn listener(port: u16, ipv6: bool) -> Option<u32> {
        let (family, width, port_index) = if ipv6 { (AF_INET6, IPV6_ROW_WORDS, 5) }
            else { (AF_INET, IPV4_ROW_WORDS, 2) };
        let mut bytes = 0;
        // Size probe followed by an aligned MIB_TCPTABLE_OWNER_PID buffer.
        let query = |ptr, len: &mut u32| unsafe {
            GetExtendedTcpTable(ptr, len, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0)
        };
        if query(std::ptr::null_mut(), &mut bytes) != ERROR_INSUFFICIENT_BUFFER { return None; }
        let mut table = vec![0u32; (bytes as usize).div_ceil(size_of::<u32>())];
        if query(table.as_mut_ptr(), &mut bytes) != 0 { return None; }
        let (&count, rows) = table.split_first()?;
        let mut found = None;
        for row in rows.get(..(count as usize).checked_mul(width)?)?.chunks_exact(width) {
            if u16::from_be(row[port_index] as u16) != port { continue; }
            if ipv6 {
                // MIB_TCP6ROW_OWNER_PID starts with the network-order address and scope ID.
                let mut bytes = [0u8; 16];
                for (word, chunk) in row[..4].iter().zip(bytes.chunks_exact_mut(4)) {
                    chunk.copy_from_slice(&word.to_ne_bytes());
                }
                let address = std::net::Ipv6Addr::from(bytes);
                if address.is_unspecified() { return None; }
                if !address.is_loopback() || row[4] != 0 { continue; }
            } else {
                if row[1] == 0 { return None; }
                if row[1].to_ne_bytes() != [127, 0, 0, 1] { continue; }
            }
            if found.replace(row[width - 1]).is_some() { return None; }
        }
        found
    }

    pub(super) fn recover(db: &Path, port: u16, ipv6: bool) -> Option<u32> {
        if port == 0 || !db.parent()?.parent()?.join("headroom").join(RECORD).is_file() { return None; }
        let file: File = open_private(db, RECORD).ok()?;
        file.try_lock_shared().ok()?;
        let mut text = String::new();
        (&file).take(128).read_to_string(&mut text).ok()?;
        if text.len() == 128 { return None; }
        let mut fields = text.trim_end().split(':');
        let pid = fields.next()?.parse().ok()?;
        if fields.next()?.parse::<u16>().ok()? != port { return None; }
        let label = name(fields.next()?.parse().ok()?);
        let start = fields.next()?.parse::<u64>().ok()?;
        if fields.next().is_some() { return None; }
        // The label is NUL-terminated and the returned job handle is owned.
        let job = unsafe {
            let raw = OpenJobObjectW(JOB_OBJECT_QUERY, 0, label.as_ptr());
            if raw.is_null() { return None; }
            OwnedHandle::from_raw_handle(raw)
        };
        let root = member(&job, pid)?;
        if created(root.as_raw_handle())? != start { return None; }
        // Python launchers may delegate the listener to a child in the same job.
        let server = listener(port, ipv6)?;
        let worker = member(&job, server)?;
        if listener(port, ipv6)? != server { return None; }
        // Both owned handles remain open throughout the nonblocking liveness checks.
        unsafe {
            (WaitForSingleObject(root.as_raw_handle(), 0) == WAIT_TIMEOUT
                && WaitForSingleObject(worker.as_raw_handle(), 0) == WAIT_TIMEOUT).then_some(pid)
        }
    }
}

// Windows verifies the job, process creation time and loopback listener together.
async fn managed_owner(pool: &SqlitePool, url: &Url) -> Option<u32> {
    #[cfg(windows)]
    {
        if !matches!(url.scheme(), "http" | "https") || !local(url) {
            return None;
        }
        let options = pool.connect_options();
        let port = url.port_or_known_default()?;
        let ipv6 = url.host_str() == Some("[::1]");
        timeout(HEALTH_TIMEOUT, tokio::task::spawn_blocking(move || {
            windows_owner::recover(options.get_filename(), port, ipv6)
        })).await.ok()?.ok()?
    }
    #[cfg(not(windows))]
    owner(pool, url).await
}

async fn owner(pool: &SqlitePool, url: &Url) -> Option<u32> {
    if !matches!(url.scheme(), "http" | "https") || !local(url) {
        return None;
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let options = pool.connect_options();
        let port = url.port_or_known_default()?;
        let ipv6 = url.host_str() == Some("[::1]");
        return timeout(HEALTH_TIMEOUT, tokio::task::spawn_blocking(move || {
            use std::io::Read;
            let database = options.get_filename();
            let root = database.parent()?.parent()?;
            if !root.join("headroom/proxy.owner").is_file() { return None; }
            let file = open_private(database, "proxy.owner").ok()?;
            if !matches!(file.try_lock(), Err(std::fs::TryLockError::WouldBlock)) { return None; }
            let mut record = String::new();
            (&file).take(64).read_to_string(&mut record).ok()?;
            let (pid, saved_port) = record.trim().split_once(':')?;
            let id = pid.parse::<u32>().ok()?;
            if id <= 1 || saved_port.parse::<u16>().ok()? != port { return None; }
            owns_listener(id, port, ipv6, &file)?;
            Some(id)
        })).await.ok()?.ok()?;
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    { let _ = pool; None }
}

#[cfg(not(windows))]
async fn running(pool: &SqlitePool, url: Url, id: Option<u32>) -> bool {
    if id.is_none() { return false; }
    let Ok(client) = local_client().timeout(HEALTH_TIMEOUT).build() else { return false; };
    let mut health = url.clone();
    append_path(&mut health, "/health");
    client.get(health).send().await.is_ok_and(|r| r.status().is_success())
        && owner(pool, &url).await == id
}

fn pid(slot: &mut Option<ProxyChild>) -> std::io::Result<Option<u32>> {
    if let Some(ProxyChild { child, .. }) = slot {
        if child.try_wait()?.is_none() {
            return Ok(child.id());
        }
        *slot = None;
    }
    Ok(None)
}

fn host(peer: &Peer, headers: &axum::http::HeaderMap, write: bool) -> bool {
    crate::api::cli_tools::cowork_origin(peer, headers, write) && (!write || crate::api::keys::same_origin(headers))
}

fn valid_json(headers: &axum::http::HeaderMap) -> bool {
    crate::proxy::header(headers, "content-type").and_then(|s| s.split(';').next())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
}

async fn approve(State(pool): State<SqlitePool>, Extension(peer): Extension<Peer>, headers: axum::http::HeaderMap, body: Bytes) -> Response {
    if !host(&peer, &headers, true) { return failure(StatusCode::FORBIDDEN, "Approve on the 9Router host"); }
    if !valid_json(&headers) { return failure(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected JSON"); }
    let input = serde_json::from_slice::<Value>(&body).unwrap_or_default();
    let Some(url) = input["url"].as_str().filter(|_| input["approve"] == true) else {
        return failure(StatusCode::BAD_REQUEST, "Confirm the Headroom URL");
    };
    match crate::db::approve_headroom(&pool, url).await {
        Ok(true) => response(StatusCode::OK, json!({"success":true})),
        Ok(false) => failure(StatusCode::CONFLICT, "Headroom URL changed or is invalid. Recheck before approving."),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save Headroom approval"),
    }
}

async fn status(
    State(pool): State<SqlitePool>,
    Extension(managed): Extension<ManagedChild>,
    Extension(peer): Extension<Peer>, headers: axum::http::HeaderMap,
) -> Result<Response, Response> {
    let settings = crate::db::get_settings(&pool).await.map_err(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Cannot read settings"))?;
    let on_host = host(&peer, &headers, false);
    let default = configured_url(&json!({"headroomUrl":std::env::var("HEADROOM_URL").ok()}))
        .map(|u| base_url(&u).to_owned()).unwrap_or_else(|| DEFAULT_URL.to_owned());
    let url = configured_url(&settings);
    let allowed = match &url { Some(u) => approved(&pool, u).await, None => false };
    if !allowed {
        return Ok(response(StatusCode::OK, json!({"local":on_host,"url":url.as_ref().map(base_url),"defaultUrl":default,
            "approvalRequired":true,"running":false,"canStart":false,"installed":false,"localUrl":false})));
    }
    let url = url.ok_or_else(|| failure(StatusCode::BAD_REQUEST, "Invalid Headroom URL"))?;
    let bin = binary();
    let ((python, mut data), verified) = tokio::join!(inspect(bin.as_deref()), managed_owner(&pool, &url));
    #[cfg(not(windows))]
    let active = running(&pool, url.clone(), verified).await;
    #[cfg(windows)]
    let active = verified.is_some();
    let external = external_compressor(&url);
    let active = if external {
        let mut health = url.clone();
        append_path(&mut health, "/health");
        timeout(HEALTH_TIMEOUT, async {
            let Some(client) = compression_client(&health).await else { return false; };
            client.get(health).send().await.is_ok_and(|r| r.status().is_success())
        }).await.unwrap_or(false)
    } else { active };
    if bin.is_none() {
        data["version"] = Value::Null;
        data["extras"] = json!({"code":false,"ml":false});
    }
    let managed = pid(&mut *managed.0.lock().await)
        .map_err(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Cannot check process"))?;
    data["installed"] = json!(bin.is_some());
    data["local"] = json!(on_host);
    data["defaultUrl"] = json!(default);
    data["approvalRequired"] = json!(false);
    if on_host {
        data["path"] = json!(bin);
        data["python"] = json!(python);
    }
    data["running"] = json!(active);
    data["localUrl"] = json!(local(&url) && url.path() == "/");
    data["canStart"] = json!(on_host && bin.is_some() && local(&url) && url.path() == "/" && url.scheme() == "http" && (cfg!(any(unix, windows)) || url.host_str() != Some("[::1]")));
    data["url"] = json!(base_url(&url));
    if on_host { data["managedPid"] = json!(managed.or(verified)); }
    Ok(response(StatusCode::OK, data))
}

async fn extras(Extension(peer): Extension<Peer>, headers: axum::http::HeaderMap, Query(query): Query<HashMap<String, String>>) -> Response {
    if query.get("log").is_some_and(|v| v == "1") {
        if !peer.local || peer.via_proxy || !crate::api::cli_tools::cowork_origin(&peer, &headers, false) {
            return failure(StatusCode::FORBIDDEN, "Manage Headroom packages on the 9Router host.");
        }
        let log = log_tail().iter().cloned().collect::<Vec<_>>().join("\n");
        return response(StatusCode::OK, json!({"log":log}));
    }
    let (_, mut data) = inspect(binary().as_deref()).await;
    data["available"] = json!(MARKERS.map(|(name, _)| name));
    response(StatusCode::OK, data)
}

fn missing() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "NOT_INSTALLED",
        "headroom-ai not installed",
    )
}

async fn change(Extension(peer): Extension<Peer>, headers: axum::http::HeaderMap, method: Method, body: Bytes) -> Response {
    if !crate::api::cli_tools::cowork_origin(&peer, &headers, true) || !crate::api::keys::same_origin(&headers) {
        return failure(StatusCode::FORBIDDEN, "Local only");
    }
    if !valid_json(&headers) { return failure(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected JSON"); }
    let remove = method == Method::DELETE;
    let parsed = serde_json::from_slice::<Value>(&body).unwrap_or_default();
    let Some(requested) = parsed["extras"].as_array().filter(|values| {
        (!remove || !values.is_empty())
            && values.len() <= MARKERS.len()
            && values.iter().filter_map(Value::as_str).collect::<std::collections::HashSet<_>>().len() == values.len()
            && values
                .iter()
                .all(|v| MARKERS.iter().any(|(k, _)| v.as_str() == Some(*k)))
    }) else {
        return error(StatusCode::BAD_REQUEST, "INVALID_EXTRAS", "Invalid extras");
    };
    let _guard = MUTATION.lock().await;
    log_tail().clear();
    let bin = binary();
    let (Some(py), current) = inspect(bin.as_deref()).await else {
        return error(
            StatusCode::BAD_REQUEST,
            "NO_PYTHON",
            "Python >= 3.10 not found",
        );
    };
    if remove && (bin.is_none() || current["installed"] != true) {
        return missing();
    }
    let mut spec = vec!["proxy"];
    let mut removed = Vec::new();
    for (key, names) in MARKERS {
        if requested.iter().any(|v| v.as_str() == Some(key)) {
            spec.push(key);
            removed.extend(names);
        }
    }
    let spec = format!("headroom-ai[{}]", spec.join(","));
    let mut cmd = command(&py);
    if let Some(dir) = py.parent() {
        cmd.current_dir(dir);
    }
    cmd.args(["-E", "-u", "-m", "pip", "--isolated", "--no-input"]);
    let code = if remove {
        cmd.args(["uninstall", "-y"]).args(&removed);
        "UNINSTALL_FAILED"
    } else {
        cmd.args(["install", "--upgrade", &spec]);
        "INSTALL_FAILED"
    };
    record(if remove {
        format!("Removing {}", removed.join(", "))
    } else {
        format!("Installing {spec}")
    });
    if let Err(message) = run_pip(&mut cmd).await {
        record(format!("{code}: {message}"));
        return error(StatusCode::INTERNAL_SERVER_ERROR, code, &message);
    }
    let Some(mut data) = packages(&py).await else {
        record("Verification failed".into());
        return error(StatusCode::INTERNAL_SERVER_ERROR, code, "Cannot verify extras");
    };
    if data["installed"] != true || requested.iter().filter_map(Value::as_str).any(|name| data["extras"][name] != !remove) {
        record("Verification failed".into());
        return error(StatusCode::INTERNAL_SERVER_ERROR, code, "The requested Headroom packages could not be verified");
    }
    record("Completed".into());
    data["success"] = json!(true);
    data["code"] = json!(0);
    if remove {
        data["removed"] = json!(removed);
    } else {
        data["spec"] = json!(spec);
    }
    response(StatusCode::OK, data)
}

async fn stop_child(slot: &mut Option<ProxyChild>, grace: Duration) -> std::io::Result<Option<u32>> {
    let Some(id) = pid(slot)? else { return Ok(None) };
    if let Some(ProxyChild { child, .. }) = slot {
        // Keep the owned handle locked and unreaped until signalling finishes.
        #[cfg(unix)]
        {
            let signal = command(std::path::Path::new("/bin/kill"))
                .arg("-TERM").arg(id.to_string()).status().await;
            if signal.is_ok_and(|s| s.success()) {
                if let Ok(result) = timeout(grace, child.wait()).await {
                    result?;
                    *slot = None;
                    return Ok(Some(id));
                }
            }
        }
        #[cfg(not(unix))]
        let _ = grace;
        if child.try_wait()?.is_none() {
            child.kill().await?;
        }
        *slot = None;
    }
    Ok(Some(id))
}

fn stop_failure() -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "STOP_FAILED",
        "Cannot stop Headroom",
    )
}

async fn stop(Extension(peer): Extension<Peer>, Extension(managed): Extension<ManagedChild>, headers: axum::http::HeaderMap) -> Response {
    if !host(&peer, &headers, true) { return failure(StatusCode::FORBIDDEN, "Local only"); }
    let _guard = MUTATION.lock().await;
    match stop_child(&mut *managed.0.lock().await, STOP_GRACE).await {
        Ok(Some(id)) => response(StatusCode::OK, json!({"stopped":true,"pid":id})),
        Ok(None) => response(
            StatusCode::CONFLICT,
            json!({"stopped":false,"reason":"not_running"}),
        ),
        Err(_) => stop_failure(),
    }
}

async fn launch(
    pool: SqlitePool,
    managed: ManagedChild,
    restart: bool,
) -> Result<Response, Response> {
    let _guard = MUTATION.lock().await;
    let (url, settings) = config(&pool).await?;
    if !local(&url) || url.path() != "/" {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "EXTERNAL_PROXY",
            "External Headroom proxies must be started outside 9Router",
        ));
    }
    let ipv6 = url.host_str() == Some("[::1]");
    if url.scheme() != "http" || (ipv6 && !cfg!(any(unix, windows))) {
        return Err(failure(StatusCode::BAD_REQUEST, "Managed Headroom requires a supported local HTTP listener"));
    }
    let bin = binary().ok_or_else(missing)?;
    let mut slot = managed.0.lock().await;
    if !restart {
        if let Some(id) = pid(&mut slot).map_err(|_| stop_failure())? {
            return Ok(response(
                StatusCode::OK,
                json!({"success":true,"pid":id,"alreadyRunning":true}),
            ));
        }
    }
    if slot.is_none() && let Some(id) = managed_owner(&pool, &url).await {
        if restart { return Err(error(StatusCode::CONFLICT, "OWNER_BUSY", "No live process handle for restart")); }
        return Ok(response(StatusCode::OK, json!({"success":true,"pid":id,"alreadyRunning":true})));
    }
    let options = pool.connect_options();
    let file = tokio::task::spawn_blocking(move || open_private(options.get_filename(), "proxy.log"))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| error(StatusCode::INTERNAL_SERVER_ERROR, "LOG_FAILED", "Cannot open Headroom proxy log"))?;
    if restart {
        stop_child(&mut slot, RESTART_GRACE).await.map_err(|_| stop_failure())?;
    }
    let port = url.port_or_known_default().ok_or_else(|| failure(StatusCode::BAD_REQUEST, "Invalid Headroom port"))?;
    let bind = if ipv6 { std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST) }
        else { std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) };
    if tokio::net::TcpListener::bind((bind, port)).await.is_err() {
        return Err(error(StatusCode::CONFLICT, "PORT_BUSY", "Headroom port unavailable"));
    }
    let mut cmd = command(&bin);
    #[cfg(unix)]
    let mut proof = {
        let options = pool.connect_options();
        let proof = tokio::task::spawn_blocking(move || lease(options.get_filename())).await
            .ok().and_then(Result::ok).ok_or_else(|| error(StatusCode::CONFLICT, "OWNER_BUSY", "Cannot acquire Headroom ownership"))?;
        cmd.stdin(Stdio::from(proof.try_clone().map_err(|_| stop_failure())?));
        proof
    };
    cmd.args(["proxy", "--port"]).arg(port.to_string());
    if ipv6 { cmd.args(["--host", "::1"]); }
    if settings["headroomCodeAware"] == true {
        cmd.arg("--code-aware");
    }
    if settings["headroomKompress"] == false {
        cmd.arg("--disable-kompress");
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| {
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SPAWN_FAILED",
            "Cannot launch Headroom",
        )
    })?;
    #[cfg(windows)]
    let registration = windows_owner::register(&child);
    drop(cmd);
    let mut readers = tokio::task::JoinSet::new();
    let (tx, mut rx) = tokio::sync::mpsc::channel(128);
    let mut writer = tokio::spawn(async move {
        let mut file = file;
        while let Some(event) = rx.recv().await {
            match tokio::task::spawn_blocking(move || {
                write_event(&mut file, event)?;
                Ok::<_, std::io::Error>(file)
            }).await {
                Ok(Ok(handle)) => file = handle,
                _ => {
                    tracing::warn!("Cannot write Headroom proxy log");
                    break;
                }
            }
        }
    });
    let _ = tx.try_send("starting");
    if let Some(pipe) = child.stdout.take() {
        readers.spawn(proxy_output(pipe, tx.clone()));
    }
    if let Some(pipe) = child.stderr.take() {
        readers.spawn(proxy_output(pipe, tx.clone()));
    }
    drop(tx);
    if let Ok(result) = timeout(STARTUP_WINDOW, child.wait()).await {
        let _ = timeout(DRAIN_GRACE, &mut writer).await;
        let message = match result {
            Ok(status) => format!("Headroom exited during startup ({status})"),
            Err(_) => "Cannot monitor Headroom startup".to_owned(),
        };
        return Err(error(StatusCode::INTERNAL_SERVER_ERROR, "EARLY_EXIT", &message));
    }
    let id = child.id().ok_or_else(|| {
        error(StatusCode::INTERNAL_SERVER_ERROR, "SPAWN_FAILED", "Missing Headroom PID")
    })?;
    #[cfg(unix)]
    {
        use std::io::Write;
        writeln!(&mut proof, "{id}:{port}").and_then(|_| proof.sync_data())
            .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "OWNER_FAILED", "Cannot record Headroom ownership"))?;
    }
    #[cfg(windows)]
    {
        let options = pool.connect_options();
        let saved = if let Some((key, start)) = registration {
            matches!(tokio::task::spawn_blocking(move || {
                windows_owner::save(options.get_filename(), id, port, key, start)
            }).await, Ok(Ok(())))
        } else { false };
        if !saved { tracing::warn!("Headroom recovery unavailable; managing live child only"); }
    }
    #[cfg(unix)]
    drop(proof);
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if owner(&pool, &url).await != Some(id) {
        return Err(error(StatusCode::CONFLICT, "OWNER_FAILED", "Cannot verify Headroom listener"));
    }
    *slot = Some(ProxyChild { child, _readers: readers });
    Ok(response(
        StatusCode::OK,
        json!({"success":true,"pid":id,"alreadyRunning":false}),
    ))
}

async fn start(
    State(pool): State<SqlitePool>,
    Extension(managed): Extension<ManagedChild>,
    Extension(peer): Extension<Peer>, headers: axum::http::HeaderMap,
) -> Result<Response, Response> {
    if !host(&peer, &headers, true) { return Err(failure(StatusCode::FORBIDDEN, "Local only")); }
    launch(pool, managed, false).await
}

async fn restart(
    State(pool): State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    Extension(managed): Extension<ManagedChild>, headers: axum::http::HeaderMap,
) -> Result<Response, Response> {
    if !host(&peer, &headers, true) {
        return Err(failure(StatusCode::FORBIDDEN, "Local only"));
    }
    launch(pool, managed, true).await
}

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route(
            "/api/headroom/proxy/{*path}",
            auto_options!(get(proxy::forward)),
        )
        .route("/api/headroom/status", auto_options!(get(status).post(approve)))
        .route(
            "/api/headroom/extras",
            auto_options!(get(extras).post(change).delete(change)),
        )
        .route("/api/headroom/start", auto_options!(post(start)))
        .route("/api/headroom/restart", auto_options!(post(restart)))
        .route("/api/headroom/stop", auto_options!(post(stop)))
        .layer(Extension(ManagedChild::default()))
}
