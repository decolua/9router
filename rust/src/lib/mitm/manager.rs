// Port of src/mitm/manager.js: lifecycle of the local MITM proxy, DNS
// toggles, root-CA trust and the sudo password cache.
use super::{cert, dns, priv_exec};
use crate::db;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

const ENCRYPT_SALT: &str = "9router-mitm-pwd";
const DEFAULT_ROUTER_BASE: &str = "http://localhost:20128";
const MITM_PORT: u16 = 443;

static CACHED_PASSWORD: LazyLock<std::sync::Mutex<Option<String>>> =
    LazyLock::new(|| std::sync::Mutex::new(None));
static STOPPING: AtomicBool = AtomicBool::new(false);
static RESTARTING: AtomicBool = AtomicBool::new(false);
static RESTART_COUNT: AtomicU32 = AtomicU32::new(0);
static LAST_START_MS: AtomicI64 = AtomicI64::new(0);
const MAX_RESTARTS: u32 = 5;
const RESTART_DELAYS_MS: [u64; 5] = [5000, 10000, 20000, 30000, 60000];
const RESTART_RESET_MS: i64 = 60000;

pub(crate) struct Status {
    pub running: bool,
    pub pid: Option<u32>,
    pub cert_exists: bool,
    pub cert_trusted: bool,
    pub dns_status: Value,
}

pub(crate) fn mitm_dir() -> io::Result<PathBuf> {
    let dir = crate::cli::data_dir()?.join("mitm");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn cert_path(dir: &Path) -> PathBuf {
    dir.join("rootCA.crt")
}
fn key_path(dir: &Path) -> PathBuf {
    dir.join("rootCA.key")
}
fn pid_path(dir: &Path) -> PathBuf {
    dir.join(".mitm.pid")
}
fn lock_path(dir: &Path) -> PathBuf {
    dir.join(".mitm.lock")
}
fn aliases_path(dir: &Path) -> PathBuf {
    dir.join("aliases.json")
}

pub(crate) fn cached_password() -> Option<String> {
    CACHED_PASSWORD.lock().ok().and_then(|v| v.clone())
}
pub(crate) fn set_cached_password(pwd: Option<String>) {
    if let Ok(mut v) = CACHED_PASSWORD.lock() {
        *v = pwd;
    }
}

fn machine_id() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().find(|l| l.contains("IOPlatformUUID"))?;
        let value = line.split('=').nth(1)?.trim().trim_matches('"').to_owned();
        return (!value.is_empty()).then_some(value);
    }
    #[cfg(target_os = "windows")]
    {
        let out = std::process::Command::new("reg")
            .args(["query", r"HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().find(|l| l.contains("MachineGuid"))?;
        let value = line.split_whitespace().last()?.trim().to_owned();
        return (!value.is_empty()).then_some(value);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        for path in ["/var/lib/dbus/machine-id", "/etc/machine-id"] {
            if let Ok(text) = std::fs::read_to_string(path) {
                let value = text.trim();
                if !value.is_empty() {
                    return Some(value.to_owned());
                }
            }
        }
        None
    }
}

fn derive_key() -> [u8; 32] {
    let input = match machine_id() {
        Some(raw) => format!("{raw}{ENCRYPT_SALT}"),
        None => ENCRYPT_SALT.to_owned(),
    };
    let digest = ring::digest::digest(&ring::digest::SHA256, input.as_bytes());
    let mut key = [0u8; 32];
    key.copy_from_slice(digest.as_ref());
    key
}

fn enc_key() -> Option<ring::aead::LessSafeKey> {
    let key = ring::aead::UnboundKey::new(&ring::aead::AES_256_GCM, &derive_key()).ok()?;
    Some(ring::aead::LessSafeKey::new(key))
}

fn encrypt_password(plaintext: &str) -> Option<String> {
    use rand::RngCore;
    let key = enc_key()?;
    let mut iv = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut iv);
    let nonce = ring::aead::Nonce::assume_unique_for_key(iv);
    let mut data = plaintext.as_bytes().to_vec();
    let tag = key.seal_in_place_separate_tag(nonce, ring::aead::Aad::empty(), &mut data).ok()?;
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    Some(format!("{}:{}:{}", hex(&iv), hex(tag.as_ref()), hex(&data)))
}

fn decrypt_password(stored: &str) -> Option<String> {
    let mut parts = stored.split(':');
    let iv = parts.next()?;
    let tag = parts.next()?;
    let data = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let decode = |s: &str| -> Option<Vec<u8>> {
        if s.len() % 2 != 0 {
            return None;
        }
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
    };
    let iv = decode(iv)?;
    let tag = decode(tag)?;
    let data = decode(data)?;
    if iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    let mut iv_arr = [0u8; 12];
    iv_arr.copy_from_slice(&iv);
    let key = enc_key()?;
    let mut combined = data;
    combined.extend_from_slice(&tag);
    let nonce = ring::aead::Nonce::assume_unique_for_key(iv_arr);
    let plain = key.open_in_place(nonce, ring::aead::Aad::empty(), &mut combined).ok()?;
    String::from_utf8(plain.to_vec()).ok()
}

pub(crate) async fn load_encrypted_password(pool: &SqlitePool) -> Option<String> {
    let settings = db::get_settings(pool).await.ok()?;
    let stored = settings["mitmSudoEncrypted"].as_str()?;
    decrypt_password(stored)
}

async fn save_mitm_settings(pool: &SqlitePool, enabled: bool, password: Option<&str>) {
    let mut patch = json!({"mitmEnabled": enabled});
    if let Some(password) = password.filter(|p| !p.is_empty()) {
        if let Some(encrypted) = encrypt_password(password) {
            patch["mitmSudoEncrypted"] = Value::String(encrypted);
        }
    }
    let _ = db::update_settings(pool, &patch).await;
}

async fn clear_encrypted_password(pool: &SqlitePool) {
    let _ = db::update_settings(pool, &json!({"mitmSudoEncrypted": null})).await;
}

async fn save_dns_tool_state(pool: &SqlitePool, tool: &str, enabled: bool) -> Result<(), ()> {
    let settings = db::get_settings(pool).await.map_err(|_| ())?;
    let mut next = settings["dnsToolEnabled"].as_object().cloned().unwrap_or_default();
    next.insert(tool.to_owned(), json!(enabled));
    db::update_settings(pool, &json!({"dnsToolEnabled": Value::Object(next)}))
        .await
        .map_err(|_| ())?;
    Ok(())
}

fn tool_dns_status(hosts_text: &str) -> Value {
    let mut status = json!({});
    for &(tool, hosts) in dns::TOOL_HOSTS {
        let enabled = hosts.iter().all(|host| {
            let mut present = false;
            for line in hosts_text.lines() {
                let mut fields = line.split('#').next().unwrap_or_default().split_ascii_whitespace();
                let Some(address) = fields.next() else { continue };
                if fields.any(|name| name.trim_end_matches('.').eq_ignore_ascii_case(host)) {
                    if address != "127.0.0.1" {
                        return false;
                    }
                    present = true;
                }
            }
            present
        });
        status[tool] = json!(enabled);
    }
    status
}

fn read_hosts() -> io::Result<String> {
    std::fs::read_to_string(dns::hosts_file_path())
}

fn write_hosts(content: &str) -> io::Result<()> {
    std::fs::write(dns::hosts_file_path(), content)
}

fn apply_hosts_direct(mode: &str, tool: Option<&str>) -> io::Result<()> {
    let current = read_hosts()?;
    let next = match mode {
        "add" => dns::add_entries(tool.unwrap_or_default(), &current)?,
        "remove" => dns::remove_entries(tool.unwrap_or_default(), &current)?,
        "remove-all" => dns::remove_all(&current)?,
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unknown DNS operation")),
    };
    if let Some(next) = next {
        write_hosts(&next)?;
        flush_dns();
    }
    Ok(())
}

fn flush_dns() {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("ipconfig").arg("/flushdns").output();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("dscacheutil").arg("-flushcache").output();
        let _ = std::process::Command::new("killall").args(["-HUP", "mDNSResponder"]).output();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("resolvectl").arg("flush-caches").output();
    }
}

/// Entry point for the privileged re-exec (`--mitm-priv-op`).
pub fn privileged_op(args: &[String]) -> io::Result<()> {
    let op = args.first().map(String::as_str).unwrap_or_default();
    match op {
        "dns-add" => apply_hosts_direct("add", args.get(1).map(String::as_str)),
        "dns-remove" => apply_hosts_direct("remove", args.get(1).map(String::as_str)),
        "dns-remove-all" => apply_hosts_direct("remove-all", None),
        "install-cert" => {
            let path = PathBuf::from(args.get(1).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "cert path required"))?);
            #[cfg(target_os = "macos")]
            cert::install::install_mac(&path)?;
            #[cfg(target_os = "windows")]
            cert::install::install_windows(&path)?;
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            cert::install::install_linux_system_store(&path)?;
            Ok(())
        }
        "uninstall-cert" => {
            let path = PathBuf::from(args.get(1).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "cert path required"))?);
            #[cfg(target_os = "macos")]
            {
                let pem = std::fs::read_to_string(&path)?;
                cert::install::uninstall_mac(&pem)?;
            }
            #[cfg(target_os = "windows")]
            cert::install::uninstall_windows()?;
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            cert::install::uninstall_linux_system_store()?;
            Ok(())
        }
        "kill-pid" => {
            let pid: i32 = args.get(1).and_then(|v| v.parse().ok()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "pid required"))?;
            let signal = args.get(2).map(String::as_str).unwrap_or("term");
            kill_unix(pid, signal == "kill")
        }
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "Unknown privileged operation")),
    }
}

#[cfg(unix)]
fn kill_unix(pid: i32, force: bool) -> io::Result<()> {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let sig = if force { 9 } else { 15 };
    // SAFETY: kill has no memory safety preconditions.
    let rc = unsafe { kill(pid, sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(unix))]
fn kill_unix(_pid: i32, _force: bool) -> io::Result<()> {
    Ok(())
}

async fn run_privileged(args: &[&str], password: &str) -> io::Result<bool> {
    #[cfg(not(windows))]
    {
        if priv_exec::is_sudo_available() {
            let output = priv_exec::run_privileged(args, password).await?;
            return Ok(output.status.success());
        }
    }
    let _ = password;
    match privileged_op(&args.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>()) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => Ok(false),
        Err(e) => Err(e),
    }
}

async fn add_dns_entry(tool: &str, password: &str) -> io::Result<bool> {
    #[cfg(windows)]
    {
        let _ = password;
        if !priv_exec::is_admin() {
            return priv_exec::windows_write_hosts(false, tool);
        }
        return apply_hosts_direct("add", Some(tool)).map(|_| true);
    }
    #[cfg(not(windows))]
    run_privileged(&["dns-add", tool], password).await
}

async fn remove_dns_entry(tool: &str, password: &str) -> io::Result<bool> {
    #[cfg(windows)]
    {
        let _ = password;
        if !priv_exec::is_admin() {
            return priv_exec::windows_write_hosts(true, tool);
        }
        return apply_hosts_direct("remove", Some(tool)).map(|_| true);
    }
    #[cfg(not(windows))]
    run_privileged(&["dns-remove", tool], password).await
}

async fn remove_all_dns(password: &str) -> io::Result<bool> {
    #[cfg(windows)]
    {
        let _ = password;
        return apply_hosts_direct("remove-all", None).map(|_| true);
    }
    #[cfg(not(windows))]
    run_privileged(&["dns-remove-all"], password).await
}

pub(crate) async fn install_certificate(password: &str, cert_file: &Path) -> io::Result<()> {
    if cert::install::is_installed(cert_file) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let _ = password;
        if priv_exec::is_admin() {
            cert::install::install_windows(cert_file)
        } else {
            priv_exec::windows_install_cert(cert_file)
        }
    }
    #[cfg(not(windows))]
    {
        #[cfg(not(target_os = "macos"))]
        {
            if !priv_exec::is_sudo_available() {
                cert::install::update_nss_databases(Some(cert_file), true);
                return Ok(());
            }
        }
        let path = cert_file.to_string_lossy().into_owned();
        let ok = run_privileged(&["install-cert", &path], password).await?;
        if !ok {
            return Err(io::Error::other("Certificate install failed"));
        }
        #[cfg(not(target_os = "macos"))]
        cert::install::update_nss_databases(Some(cert_file), true);
        Ok(())
    }
}

async fn uninstall_certificate(password: &str, cert_file: &Path) -> io::Result<()> {
    if !cert::install::is_installed(cert_file) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let _ = password;
        if priv_exec::is_admin() {
            cert::install::uninstall_windows()
        } else {
            priv_exec::windows_uninstall_cert()
        }
    }
    #[cfg(not(windows))]
    {
        let path = cert_file.to_string_lossy().into_owned();
        let _ = run_privileged(&["uninstall-cert", &path], password).await;
        #[cfg(not(target_os = "macos"))]
        cert::install::update_nss_databases(None, false);
        Ok(())
    }
}

#[cfg(unix)]
fn process_alive(pid: i32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: kill(pid, 0) only probes existence.
    let rc = unsafe { kill(pid, 0) };
    rc == 0 || io::Error::last_os_error().raw_os_error() == Some(1)
}

#[cfg(not(unix))]
fn process_alive(pid: i32) -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
}

fn read_pid(path: &Path) -> Option<i32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

async fn kill_pid_async(password: &str, pid: i32, force: bool) {
    #[cfg(unix)]
    {
        if let Ok(true) = run_privileged(&["kill-pid", &pid.to_string(), if force { "kill" } else { "term" }], password).await {
            return;
        }
        let _ = kill_unix(pid, force);
    }
    #[cfg(not(unix))]
    {
        let mut cmd = std::process::Command::new("taskkill");
        if force {
            cmd.arg("/F");
        }
        let _ = cmd.args(["/PID", &pid.to_string()]).output();
        let _ = password;
    }
}

fn check_port_443() -> &'static str {
    match std::net::TcpListener::bind(("127.0.0.1", MITM_PORT)) {
        Ok(listener) => {
            drop(listener);
            "free"
        }
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => "in-use",
        Err(_) => "no-permission",
    }
}

fn port_owner() -> Option<(u32, String)> {
    #[cfg(unix)]
    {
        let output = std::process::Command::new("/usr/sbin/lsof")
            .args(["-nP", "-iTCP:443", "-sTCP:LISTEN", "-t"])
            .output()
            .or_else(|_| std::process::Command::new("lsof").args(["-nP", "-iTCP:443", "-sTCP:LISTEN", "-t"]).output())
            .ok()?;
        let pid: u32 = String::from_utf8_lossy(&output.stdout).lines().next()?.trim().parse().ok()?;
        let name = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "unknown".to_owned());
        let short = name.rsplit('/').find(|s| !s.is_empty()).unwrap_or(&name).to_owned();
        Some((pid, short))
    }
    #[cfg(not(unix))]
    {
        let script = "$c = Get-NetTCPConnection -LocalPort 443 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.OwningProcess } else { 0 }";
        let out = std::process::Command::new("powershell")
            .args(["-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
            .output()
            .ok()?;
        let pid: u32 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
        if pid <= 4 {
            return None;
        }
        let name = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .ok()
            .and_then(|o| {
                let text = String::from_utf8_lossy(&o.stdout).into_owned();
                let first = text.split(',').next()?.trim().trim_matches('"').to_owned();
                (!first.is_empty()).then(|| first.trim_end_matches(".exe").to_owned())
            })
            .unwrap_or_else(|| "unknown".to_owned());
        Some((pid, name))
    }
}

async fn poll_health(timeout: Duration) -> Option<Option<u32>> {
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .ok()?;
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Ok(res) = client.get("https://127.0.0.1/_mitm_health").send().await
            && let Ok(json) = res.json::<Value>().await
            && json["ok"] == true
        {
            return Some(json["pid"].as_u64().map(|v| v as u32));
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

pub async fn sync_aliases(pool: &SqlitePool) {
    let Ok(dir) = mitm_dir() else { return };
    let rows = sqlx::query_as::<_, (String, String)>("SELECT key, value FROM kv WHERE scope = 'mitmAlias'")
        .fetch_all(pool)
        .await;
    let Ok(rows) = rows else { return };
    let mut all = serde_json::Map::new();
    for (key, raw) in rows {
        if let Ok(value) = serde_json::from_str::<Value>(&raw) {
            all.insert(key, value);
        }
    }
    let path = aliases_path(&dir);
    let tmp = dir.join("aliases.json.tmp");
    if std::fs::write(&tmp, Value::Object(all).to_string()).is_ok() {
        let _ = std::fs::rename(tmp, path);
    }
}

pub(crate) async fn write_alias_for_tool(tool: &str, mappings: &Value) {
    let Ok(dir) = mitm_dir() else { return };
    let path = aliases_path(&dir);
    let mut current: serde_json::Map<String, Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    current.insert(tool.to_owned(), mappings.clone());
    let tmp = dir.join("aliases.json.tmp");
    if std::fs::write(&tmp, Value::Object(current).to_string()).is_ok() {
        let _ = std::fs::rename(tmp, path);
    }
}

pub(crate) async fn status(_pool: &SqlitePool) -> Status {
    let dir = match mitm_dir() {
        Ok(dir) => dir,
        Err(_) => {
            return Status {
                running: false,
                pid: None,
                cert_exists: false,
                cert_trusted: false,
                dns_status: json!({}),
            };
        }
    };
    let mut pid = None;
    let mut running = false;
    if let Some(saved) = read_pid(&pid_path(&dir)) {
        if process_alive(saved) {
            running = true;
            pid = Some(saved as u32);
        } else {
            let _ = std::fs::remove_file(pid_path(&dir));
        }
    }
    let cert_file = cert_path(&dir);
    let cert_exists = cert_file.is_file();
    let cert_trusted = cert_exists && cert::install::is_installed(&cert_file);
    let dns_status = tokio::task::spawn_blocking(|| read_hosts().map(|t| tool_dns_status(&t)).unwrap_or_else(|_| json!({})))
        .await
        .unwrap_or_else(|_| json!({}));
    Status { running, pid, cert_exists, cert_trusted, dns_status }
}

pub(crate) enum StartError {
    PortBusy(u32, String),
    Message(String),
}

impl StartError {
    pub(crate) fn message(&self) -> String {
        match self {
            StartError::PortBusy(_, _) => String::new(),
            StartError::Message(m) => m.clone(),
        }
    }
}

fn lock_claim(dir: &Path) -> Result<PathBuf, String> {
    let lock = lock_path(dir);
    let pid = std::process::id().to_string();
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&lock) {
        Ok(mut file) => {
            use std::io::Write;
            let _ = file.write_all(pid.as_bytes());
            Ok(lock)
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let existing = read_pid(&lock);
            if existing.is_some_and(process_alive) {
                return Err("MITM server is already starting (lock contention)".into());
            }
            let _ = std::fs::remove_file(&lock);
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock)
                .map_err(|_| "MITM server is already starting (lock contention)".to_owned())?;
            use std::io::Write;
            let _ = file.write_all(pid.as_bytes());
            Ok(lock)
        }
        Err(e) => Err(e.to_string()),
    }
}

async fn resolve_router_base(pool: &SqlitePool) -> String {
    let Ok(settings) = db::get_settings(pool).await else {
        return DEFAULT_ROUTER_BASE.to_owned();
    };
    let raw = settings["mitmRouterBaseUrl"].as_str().unwrap_or("").trim();
    if raw.is_empty() {
        return DEFAULT_ROUTER_BASE.to_owned();
    }
    match url::Url::parse(raw) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.host().is_some() => {
            raw.trim_end_matches('/').to_owned()
        }
        _ => DEFAULT_ROUTER_BASE.to_owned(),
    }
}

fn spawn_monitor(
    child: tokio::process::Child,
    pool: SqlitePool,
    api_key: String,
    sudo_password: String,
    dir: PathBuf,
    start_error: Arc<Mutex<String>>,
    pid: u32,
) {
    tokio::spawn(async move {
        let mut child = child;
        let _ = child.wait().await;
        if STOPPING.load(Ordering::SeqCst) {
            return;
        }
        let _ = std::fs::remove_file(pid_path(&dir));
        let _ = std::fs::remove_file(lock_path(&dir));
        let message = {
            let guard = start_error.lock().map(|s| s.clone()).unwrap_or_default();
            guard
        };
        if !message.is_empty() {
            let _ = writeln_log(&format!("Server exited: {message}"));
        }
        if !RESTARTING.load(Ordering::SeqCst) {
            schedule_restart(pool, api_key, sudo_password, Some(pid)).await;
        }
    });
}

pub(crate) async fn start_server(
    pool: &SqlitePool,
    api_key: &str,
    sudo_password: &str,
    force_kill_port_443: bool,
) -> Result<(bool, Option<u32>), StartError> {
    let dir = mitm_dir().map_err(|e| StartError::Message(e.to_string()))?;
    STOPPING.store(false, Ordering::SeqCst);
    // Reuse a live server already recorded in the PID file.
    if let Some(saved) = read_pid(&pid_path(&dir))
        && process_alive(saved)
    {
        save_mitm_settings(pool, true, Some(sudo_password)).await;
        if !sudo_password.is_empty() {
            set_cached_password(Some(sudo_password.to_owned()));
        }
        return Ok((true, Some(saved as u32)));
    } else {
        let _ = std::fs::remove_file(pid_path(&dir));
    }
    let lock = lock_claim(&dir).map_err(StartError::Message)?;
    let result: Result<(bool, Option<u32>), StartError> = async {
        // Kill leftovers recorded in the PID file.
        if let Some(saved) = read_pid(&pid_path(&dir)) {
            if process_alive(saved) {
                kill_pid_async(sudo_password, saved, true).await;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let _ = std::fs::remove_file(pid_path(&dir));
        }
        #[cfg(not(windows))]
        {
            let status = check_port_443();
            if status == "in-use" || status == "no-permission" {
                if let Some((owner_pid, owner_name)) = port_owner() {
                    if force_kill_port_443 {
                        kill_pid_async(sudo_password, owner_pid as i32, true).await;
                        tokio::time::sleep(Duration::from_millis(800)).await;
                    } else {
                        return Err(StartError::PortBusy(owner_pid, owner_name));
                    }
                }
            }
        }
        let cert_file = cert_path(&dir);
        let key_file = key_path(&dir);
        let exists = cert_file.is_file() && key_file.is_file();
        let expired = exists
            && std::fs::read_to_string(&cert_file).is_ok_and(|pem| cert::expired(&pem));
        if !exists || expired {
            if exists {
                let _ = uninstall_certificate(sudo_password, &cert_file).await;
            }
            cert::ensure_root_ca(&dir).map_err(|e| StartError::Message(e.to_string()))?;
        }
        let trusted = cert::install::is_installed(&cert_file);
        if !trusted {
            #[cfg(not(any(windows, target_os = "macos")))]
            let no_trust = !priv_exec::is_sudo_available();
            #[cfg(any(windows, target_os = "macos"))]
            let no_trust = false;
            if !no_trust {
                #[cfg(not(windows))]
                if sudo_password.is_empty() && priv_exec::is_sudo_password_required() {
                    return Err(StartError::Message("Sudo password required to install Root CA certificate".into()));
                }
                install_certificate(sudo_password, &cert_file)
                    .await
                    .map_err(|e| StartError::Message(format!("Failed to trust certificate: {e}")))?;
            }
        }
        let base = resolve_router_base(pool).await;
        let exe = std::env::current_exe().map_err(|e| StartError::Message(e.to_string()))?;
        let mut cmd;
        #[cfg(not(windows))]
        {
            if priv_exec::is_sudo_available() {
                cmd = tokio::process::Command::new("sudo");
                cmd.args(["-S", "-E"]).arg(&exe).arg("--mitm-server");
            } else {
                cmd = tokio::process::Command::new(&exe);
                cmd.arg("--mitm-server");
            }
            cmd.arg(&base).arg(api_key);
        }
        #[cfg(windows)]
        {
            cmd = tokio::process::Command::new(&exe);
            cmd.arg("--mitm-server").arg(&base).arg(api_key);
        }
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.clone());
        cmd.env("ROUTER_API_KEY", api_key)
            .env("MITM_ROUTER_BASE", &base)
            .env("NODE_ENV", "production")
            .env("HOME", &home)
            .env("DATA_DIR", crate::cli::data_dir().map_err(|e| StartError::Message(e.to_string()))?)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(false);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| StartError::Message(e.to_string()))?;
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(format!("{sudo_password}\n").as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
        let start_error = Arc::new(Mutex::new(String::new()));
        let wrong_password = Arc::new(AtomicBool::new(false));
        if let Some(stderr) = child.stderr.take() {
            let start_error = Arc::clone(&start_error);
            let wrong_password = Arc::clone(&wrong_password);
            let pool_for_stderr = pool.clone();
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() || trimmed.contains("Password:") || trimmed.contains("password for") {
                        continue;
                    }
                    if !cfg!(windows)
                        && (trimmed.contains("incorrect password") || trimmed.contains("no password was provided"))
                    {
                        wrong_password.store(true, Ordering::SeqCst);
                        set_cached_password(None);
                        clear_encrypted_password(&pool_for_stderr).await;
                        RESTARTING.store(true, Ordering::SeqCst);
                    }
                    if let Ok(mut err) = start_error.lock() {
                        *err = trimmed.to_owned();
                    }
                }
            });
        }
        let pid = child.id();
        if let Some(pid) = pid {
            let _ = std::fs::write(pid_path(&dir), pid.to_string());
            LAST_START_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
            #[cfg(target_os = "macos")]
            {
                let _ = std::process::Command::new("launchctl")
                    .args(["setenv", "NODE_EXTRA_CA_CERTS", &cert_file.to_string_lossy()])
                    .status();
            }
            #[cfg(windows)]
            {
                let _ = std::process::Command::new("setx")
                    .args(["NODE_EXTRA_CA_CERTS", &cert_file.to_string_lossy()])
                    .output();
            }
        }
        let health = poll_health(Duration::from_secs(8)).await;
        if health.is_none() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = std::fs::remove_file(pid_path(&dir));
            let reason = {
                let reason = start_error.lock().ok().map(|s| s.clone()).unwrap_or_default();
                reason
            };
            if wrong_password.load(Ordering::SeqCst) {
                RESTARTING.store(false, Ordering::SeqCst);
            }
            return Err(StartError::Message(format!(
                "MITM server failed to start. {}",
                if reason.is_empty() { "Check sudo password or port 443 access.".to_owned() } else { reason }
            )));
        }
        if let Some(pid) = pid {
            spawn_monitor(
                child,
                pool.clone(),
                api_key.to_owned(),
                sudo_password.to_owned(),
                dir.clone(),
                Arc::clone(&start_error),
                pid,
            );
        }
        let _ = db::update_settings(pool, &json!({"mitmCertInstalled": true})).await;
        save_mitm_settings(pool, true, Some(sudo_password)).await;
        if !sudo_password.is_empty() {
            set_cached_password(Some(sudo_password.to_owned()));
        }
        let _ = std::fs::remove_file(&lock);
        Ok((true, pid.or(health.flatten())))
    }
    .await;
    if result.is_err() {
        let _ = std::fs::remove_file(&lock);
    }
    result
}

pub(crate) async fn stop_server(
    pool: &SqlitePool,
    sudo_password: &str,
) -> Result<(bool, Option<u32>), String> {
    STOPPING.store(true, Ordering::SeqCst);
    RESTART_COUNT.store(0, Ordering::SeqCst);
    let dir = mitm_dir().map_err(|e| e.to_string())?;
    let pid = read_pid(&pid_path(&dir)).map(|p| p as i32);
    if let Some(pid) = pid {
        kill_pid_async(sudo_password, pid, false).await;
        tokio::time::sleep(Duration::from_millis(1000)).await;
        if process_alive(pid) {
            kill_pid_async(sudo_password, pid, true).await;
        }
    }
    let _ = remove_all_dns(sudo_password).await;
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("launchctl").args(["unsetenv", "NODE_EXTRA_CA_CERTS"]).status();
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("reg")
            .args(["delete", r"HKCU\Environment", "/F", "/V", "NODE_EXTRA_CA_CERTS"])
            .output();
    }
    let _ = std::fs::remove_file(pid_path(&dir));
    let _ = std::fs::remove_file(lock_path(&dir));
    save_mitm_settings(pool, false, None).await;
    RESTARTING.store(false, Ordering::SeqCst);
    Ok((false, None))
}

pub(crate) async fn enable_tool_dns(
    pool: &SqlitePool,
    tool: &str,
    sudo_password: &str,
) -> Result<(), String> {
    let current = status(pool).await;
    if !current.running {
        return Err("MITM server is not running. Start the server first.".into());
    }
    let password = if !sudo_password.is_empty() {
        sudo_password.to_owned()
    } else {
        cached_password()
            .or(load_encrypted_password(pool).await)
            .unwrap_or_default()
    };
    let ok = add_dns_entry(tool, &password).await.map_err(|e| e.to_string())?;
    if !ok {
        return Err("Failed to update hosts file".into());
    }
    save_dns_tool_state(pool, tool, true).await.map_err(|_| "Failed to save DNS state".to_owned())?;
    Ok(())
}

pub(crate) async fn disable_tool_dns(
    pool: &SqlitePool,
    tool: &str,
    sudo_password: &str,
) -> Result<(), String> {
    let password = if !sudo_password.is_empty() {
        sudo_password.to_owned()
    } else {
        cached_password()
            .or(load_encrypted_password(pool).await)
            .unwrap_or_default()
    };
    let ok = remove_dns_entry(tool, &password).await.map_err(|e| e.to_string())?;
    if !ok {
        return Err("Failed to update hosts file".into());
    }
    save_dns_tool_state(pool, tool, false).await.map_err(|_| "Failed to save DNS state".to_owned())?;
    Ok(())
}

pub(crate) async fn trust_cert(pool: &SqlitePool, sudo_password: &str) -> Result<(), String> {
    let dir = mitm_dir().map_err(|e| e.to_string())?;
    let cert_file = cert_path(&dir);
    if !cert_file.is_file() {
        return Err("Root CA not found. Start server first to generate it.".into());
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    if !priv_exec::is_sudo_available() {
        return Ok(());
    }
    let password = if !sudo_password.is_empty() {
        sudo_password.to_owned()
    } else {
        cached_password()
            .or(load_encrypted_password(pool).await)
            .unwrap_or_default()
    };
    #[cfg(not(windows))]
    if password.is_empty() && priv_exec::is_sudo_password_required() {
        return Err("Sudo password required to trust certificate".into());
    }
    install_certificate(&password, &cert_file)
        .await
        .map_err(|e| format!("Failed to trust certificate: {e}"))?;
    if !password.is_empty() {
        set_cached_password(Some(password));
    }
    Ok(())
}

pub(crate) async fn clear_cached_password(pool: &SqlitePool) {
    set_cached_password(None);
    clear_encrypted_password(pool).await;
}

fn writeln_log(message: &str) -> io::Result<()> {
    use std::io::Write;
    let dir = crate::cli::data_dir()?.join("logs");
    std::fs::create_dir_all(&dir)?;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("mitm.log"))?;
    writeln!(file, "{} {message}", chrono::Utc::now().to_rfc3339())
}

async fn schedule_restart(pool: SqlitePool, api_key: String, password: String, _dead_pid: Option<u32>) {
    if RESTARTING.swap(true, Ordering::SeqCst) {
        return;
    }
    loop {
        let settings = db::get_settings(&pool).await.unwrap_or_default();
        if settings["mitmEnabled"] != true || STOPPING.load(Ordering::SeqCst) {
            break;
        }
        let now = chrono::Utc::now().timestamp_millis();
        if now.saturating_sub(LAST_START_MS.load(Ordering::SeqCst)) >= RESTART_RESET_MS {
            RESTART_COUNT.store(0, Ordering::SeqCst);
        }
        let count = RESTART_COUNT.load(Ordering::SeqCst);
        if count >= MAX_RESTARTS {
            let _ = writeln_log("Max restart attempts reached. Giving up.");
            break;
        }
        let delay = RESTART_DELAYS_MS[count.min(RESTART_DELAYS_MS.len() as u32 - 1) as usize];
        RESTART_COUNT.store(count + 1, Ordering::SeqCst);
        let _ = writeln_log(&format!("Restarting in {}s... ({}/{MAX_RESTARTS})", delay / 1000, count + 1));
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if STOPPING.load(Ordering::SeqCst) {
            break;
        }
        let settings = db::get_settings(&pool).await.unwrap_or_default();
        if settings["mitmEnabled"] != true {
            break;
        }
        let pwd = cached_password()
            .filter(|v| !v.is_empty())
            .or(load_encrypted_password(&pool).await);
        let pwd = match pwd {
            Some(pwd) => pwd,
            None if !cfg!(windows) => {
                let _ = writeln_log("No cached password, cannot auto-restart");
                break;
            }
            None => String::new(),
        };
        let password = if pwd.is_empty() { password.clone() } else { pwd };
        match start_server(&pool, &api_key, &password, false).await {
            Ok(_) => {
                RESTART_COUNT.store(0, Ordering::SeqCst);
                break;
            }
            Err(err) => {
                let message = match &err {
                    StartError::PortBusy(pid, name) => format!("Port 443 in use by {name} ({pid})"),
                    StartError::Message(m) => m.clone(),
                };
                let _ = writeln_log(&format!("Restart attempt failed: {message}"));
                if STOPPING.load(Ordering::SeqCst) {
                    break;
                }
            }
        }
    }
    RESTARTING.store(false, Ordering::SeqCst);
}

/// Auto-start MITM and restore per-tool DNS when it was previously enabled.
pub async fn auto_start(pool: SqlitePool) {
    let settings = match db::get_settings(&pool).await {
        Ok(settings) => settings,
        Err(_) => return,
    };
    if settings["mitmEnabled"] != true {
        return;
    }
    if status(&pool).await.running {
        return;
    }
    let password = load_encrypted_password(&pool).await.unwrap_or_default();
    if password.is_empty() && !cfg!(windows) {
        let _ = writeln_log("MITM was enabled but no saved password found, skipping auto-start");
        return;
    }
    let key: Option<String> = sqlx::query_scalar(
        "SELECT key FROM apiKeys WHERE isActive=1 AND key<>'' ORDER BY createdAt,id LIMIT 1",
    )
    .fetch_optional(&pool)
    .await
    .ok()
    .flatten();
    let key = key.unwrap_or_else(|| "sk_9router".to_owned());
    let _ = writeln_log("MITM was enabled, auto-starting...");
    match start_server(&pool, &key, &password, false).await {
        Ok(_) => {
            let _ = writeln_log("MITM auto-started");
            if let Ok(settings) = db::get_settings(&pool).await {
                if let Some(enabled) = settings["dnsToolEnabled"].as_object() {
                    for (tool, value) in enabled {
                        if value == true && dns::hosts_for(tool).is_some() {
                            let _ = add_dns_entry(tool, &password).await;
                        }
                    }
                }
            }
        }
        Err(err) => {
            let message = match &err {
                StartError::PortBusy(pid, name) => format!("Port 443 in use by {name} ({pid})"),
                StartError::Message(m) => m.clone(),
            };
            let _ = writeln_log(&format!("MITM auto-start failed: {message}"));
        }
    }
}
