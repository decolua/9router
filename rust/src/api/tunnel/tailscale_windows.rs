use super::{command, context, failure, online, response, Grant, Snapshot, OUTPUT_LIMIT, PROBE_TIMEOUT};
#[cfg(windows)]
use super::{verified_exe, VerifiedExe};
#[cfg(target_os = "macos")]
type VerifiedExe = PathBuf;
#[cfg(target_os = "macos")]
const PROGRAM: &str = "/Applications/Tailscale.app/Contents/MacOS";
use crate::{api::auto_options, lib::auth::AuthState, proxy::Peer};
use axum::{Extension, Router, http::{HeaderMap, StatusCode}, response::{IntoResponse, Response, Sse, sse::Event}};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::{convert::Infallible, path::{Path, PathBuf}, process::Stdio, sync::Arc, time::Duration};
use tokio::{io::AsyncReadExt, net::TcpListener, process::Child, sync::Mutex, task::JoinHandle, time::{sleep, timeout}};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Response>;
pub(super) type Shared = Arc<Manager>;
#[cfg(windows)]
const PROGRAM: &str = r"C:\Program Files\Tailscale";
const START: Duration = Duration::from_secs(25);
const INSTALL: Duration = Duration::from_secs(300);
const POLL: Duration = Duration::from_millis(350);

pub(super) struct Manager {
    sources: super::StatusSources,
    auth: AuthState,
    port: Option<u16>,
    shutdown: CancellationToken,
    slot: Mutex<Option<Session>>,
    installing: Mutex<()>,
    login: Mutex<Option<Child>>,
}

struct Session {
    child: Child,
    server: JoinHandle<std::io::Result<()>>,
    cli: VerifiedExe,
    target: String,
    host: String,
    node: String,
    grant: Grant,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.server.abort();
        let _ = self.child.start_kill();
    }
}

fn failed() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "Tailscale session unavailable. Check the installed version, login and Funnel permission.")
}

#[cfg(windows)]
pub(super) fn routes(auth: AuthState, listener: &TcpListener, shutdown: CancellationToken, tasks: &mut Vec<JoinHandle<()>>, sources: super::StatusSources) -> (Router<SqlitePool>, Shared) {
    let manager = manager(auth, listener, shutdown, tasks, sources);
    let routes = Router::new()
        .route("/api/tunnel/tailscale-install", auto_options!(post(install)))
        .route("/api/tunnel/tailscale-enable", auto_options!(post(enable)))
        .route("/api/tunnel/tailscale-disable", auto_options!(post(disable)))
        .layer(Extension(manager.clone()));
    (routes, manager)
}

pub(super) fn manager(auth: AuthState, listener: &TcpListener, shutdown: CancellationToken, tasks: &mut Vec<JoinHandle<()>>, sources: super::StatusSources) -> Shared {
    let manager = Arc::new(Manager {
        sources, auth, port: listener.local_addr().ok().map(|addr| addr.port()), shutdown: shutdown.clone(),
        slot: Mutex::new(None), installing: Mutex::new(()), login: Mutex::new(None),
    });
    let worker = manager.clone();
    tasks.push(tokio::spawn(async move {
        if restore_session(&worker).await.is_err() {
            tracing::warn!("Tailscale restart authorization unavailable; enable locally");
        }
        let mut retry_at = tokio::time::Instant::now();
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = sleep(super::RECOVERY_INTERVAL) => (),
            }
            let mut slot = worker.slot.lock().await;
            let Some(session) = slot.as_mut() else { continue };
            if session.watchdog_active(&worker).await || shutdown.is_cancelled() { continue; }
            // Only an abnormal child exit can trigger recovery, never a changed Serve rule.
            let recovery = if matches!(session.child.try_wait(), Ok(Some(status)) if !status.success())
                && !session.server.is_finished() && tokio::time::Instant::now() >= retry_at
                && session.authorized(&worker).await {
                Some((session.host.clone(), session.node.clone(), session.grant.clone()))
            } else { None };
            if stop(&mut slot).await.is_err() {
                tracing::warn!("Failed to stop foreground Tailscale session");
                continue;
            }
            if let Some((host, node, grant)) = recovery {
                retry_at = tokio::time::Instant::now() + super::RECOVERY_COOLDOWN;
                if resume_verified(&worker, &mut slot, host, node, grant).await.is_err() {
                    tracing::warn!("Tailscale recovery unavailable; enable locally");
                }
            }
        }
        if let Some(mut login) = worker.login.lock().await.take() { let _ = login.kill().await; }
        let mut slot = worker.slot.lock().await;
        let restart = if let Some(session) = slot.as_mut() {
            restart_record(&worker, session).await.ok()
        } else { None };
        if stop(&mut slot).await.is_ok() && let Some((dir, data)) = restart
            && save_record(&dir, &data).is_err() {
            tracing::warn!("Tailscale restart authorization not saved");
        }
    }));
    manager
}

impl Manager {
    fn authorize(&self, peer: Peer, headers: &HeaderMap) -> Result<()> {
        let denied = || failure(StatusCode::FORBIDDEN, "Direct admin session required");
        let port = self.port.ok_or_else(denied)?;
        let host = crate::proxy::header(headers, "host").ok_or_else(denied)?;
        if self.shutdown.is_cancelled() || !peer.local || peer.via_proxy || !peer.socket.is_some_and(|ip| ip.is_loopback())
            || !["localhost", "127.0.0.1", "[::1]"].iter().any(|name| host == format!("{name}:{port}"))
            || headers.get_all("host").iter().count() != 1 || headers.get_all("origin").iter().count() != 1
            || crate::proxy::header(headers, "origin") != Some(format!("http://{host}").as_str())
            || headers.keys().any(|name| name.as_str().starts_with("cf-")) || self.auth.session(headers).is_none()
        { return Err(denied()); }
        Ok(())
    }

    async fn login_url(&self, cli: &Path, status: &Value) -> Result<Option<String>> {
        if online(status) { return Ok(None); }
        if status["BackendState"] != "NeedsLogin" { return Err(failed()); }
        if let Some(url) = super::tailscale_auth_url(status) { return Ok(Some(url.to_owned())); }
        let mut login = self.login.lock().await;
        if self.shutdown.is_cancelled() { return Err(failed()); }
        if login.as_mut().is_none_or(|child| !matches!(child.try_wait(), Ok(None))) {
            *login = Some(command(cli).current_dir(PROGRAM).args(["up", "--timeout=5m"])
                .spawn().map_err(|_| failed())?);
        }
        let wait = async {
            loop {
                sleep(POLL).await;
                let fresh = probe(cli, false).await.ok_or_else(failed)?;
                if online(&fresh) { return Ok(None); }
                if fresh["BackendState"] == "NeedsLogin" && let Some(url) = super::tailscale_auth_url(&fresh) {
                    return Ok(Some(url.to_owned()));
                }
                if !matches!(login.as_mut().ok_or_else(failed)?.try_wait(), Ok(None)) { return Err(failed()); }
            }
        };
        tokio::select! {
            _ = self.shutdown.cancelled() => Err(failed()),
            result = timeout(START, wait) => result.map_err(|_| failed())?,
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) async fn occupied(&self) -> bool {
        if self.slot.lock().await.is_some() { return true; }
        let mut login = self.login.lock().await;
        if login.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None))) { return true; }
        login.take();
        false
    }

    pub(super) async fn snapshot(&self, _funnel: bool) -> Snapshot {
        let Ok(mut slot) = self.slot.try_lock() else { return Snapshot::default() };
        if let Some(s) = slot.as_mut() && s.active(self).await {
            return Snapshot { daemon: true, logged_in: true, url: Some(format!("https://{}", s.host)), ..Default::default() };
        }
        #[cfg(target_os = "macos")]
        if let Some(cli) = executable().await && let Some(status) = probe(&cli, false).await {
            return Snapshot { daemon: status["BackendState"].is_string(), logged_in: online(&status),
                needs_login: status["BackendState"] == "NeedsLogin", ..Default::default() };
        }
        Snapshot::default()
    }
}

#[cfg(target_os = "macos")]
async fn executable() -> Option<VerifiedExe> {
    super::tailscale::verify_mac_app(None).await.ok()?;
    Some(Path::new(PROGRAM).join("Tailscale"))
}

#[cfg(windows)]
async fn executable() -> Option<VerifiedExe> {
    verified_exe(vec![PathBuf::from(PROGRAM)], "tailscale.exe", super::tailscale_windows_pin().as_deref()).await
}

async fn probe(bin: &Path, serve: bool) -> Option<Value> {
    timeout(PROBE_TIMEOUT, async {
        let mut cmd = command(bin);
        if serve { cmd.arg("serve"); }
        let mut child = cmd.current_dir(PROGRAM).args(["status", "--json"]).stdout(Stdio::piped()).spawn().ok()?;
        let mut bytes = Vec::new();
        child.stdout.take()?.take(OUTPUT_LIMIT + 1).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() as u64 > OUTPUT_LIMIT || !child.wait().await.ok()?.success() { return None; }
        let value = serde_json::from_slice::<Value>(&bytes).ok()?;
        if serve && value.is_null() { return Some(json!({})); }
        value.is_object().then_some(value)
    }).await.ok().flatten()
}

fn endpoint(status: &Value) -> Option<&str> {
    let dns = status["Self"]["DNSName"].as_str()?;
    let host = dns.strip_suffix('.').unwrap_or(dns);
    (online(status) && host.ends_with(".ts.net") && host.split('.').count() == 4
        && host.split('.').all(|s| (1..=63).contains(&s.len()) && !s.starts_with('-') && !s.ends_with('-')
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        && status["CertDomains"].as_array()?.iter().any(|n| n.as_str() == Some(host))).then_some(host)
}

fn idle(config: &Value) -> bool {
    config.as_object().is_some_and(|obj| obj.iter().all(|(key, v)| {
        matches!(key.as_str(), "TCP" | "Web" | "AllowFunnel" | "Foreground" | "Services")
            && (v.is_null() || v.as_object().is_some_and(|m| m.is_empty()))
    }))
}

impl Session {
    async fn ownership(&mut self) -> Option<bool> {
        if self.server.is_finished() || !matches!(self.child.try_wait(), Ok(None)) { return Some(false); }
        let status = probe(&self.cli, false).await?;
        if endpoint(&status) != Some(self.host.as_str()) || status["Self"]["ID"] != self.node { return Some(false); }
        let mut config = probe(&self.cli, true).await?;
        let Some(fg) = config.as_object_mut().and_then(|obj| obj.remove("Foreground")) else { return Some(false) };
        let Some(rules) = fg.as_object().filter(|m| m.len() == 1).and_then(|m| m.values().next()) else { return Some(false) };
        let key = format!("{}:443", self.host);
        Some(idle(&config) && rules["TCP"] == json!({"443":{"HTTPS":true}})
            && rules["AllowFunnel"] == json!({(key.as_str()):true})
            && rules["Web"] == json!({(key.as_str()):{"Handlers":{"/":{"Proxy":self.target}}}})
            && matches!(self.child.try_wait(), Ok(None)))
    }

    async fn owned(&mut self) -> bool {
        self.ownership().await == Some(true)
    }

    async fn watchdog_active(&mut self, manager: &Manager) -> bool {
        if !self.authorized(manager).await { return false; }
        match self.ownership().await {
            Some(owned) => owned,
            // Only retry unavailable status, never a confirmed ownership mismatch.
            None => tokio::select! {
                biased;
                _ = manager.shutdown.cancelled() => false,
                _ = sleep(POLL) => self.active(manager).await,
            },
        }
    }

    async fn active(&mut self, manager: &Manager) -> bool {
        self.authorized(manager).await && self.owned().await
    }

    async fn authorized(&mut self, manager: &Manager) -> bool {
        let Ok((cfg, _)) = context(&manager.auth.pool).await else { return false };
        !manager.shutdown.is_cancelled() && self.grant.valid(&cfg) && cfg["tailscaleEnabled"] == true
            && cfg["tailscaleUrl"] == format!("https://{}", self.host)
    }
}

async fn stop(slot: &mut Option<Session>) -> Result<()> {
    if let Some(mut session) = slot.take() {
        session.server.abort();
        if session.child.try_wait().map_err(|_| failed())?.is_none() {
            timeout(PROBE_TIMEOUT, session.child.kill()).await.map_err(|_| failed())?.map_err(|_| failed())?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn ensure_service(m: &Manager, peer: Peer, headers: &HeaderMap, cli: &Path) -> Result<Value> {
    m.authorize(peer, headers)?;
    probe(cli, false).await.ok_or_else(|| failure(StatusCode::SERVICE_UNAVAILABLE, "Open Tailscale and sign in before enabling Funnel"))
}

#[cfg(windows)]
async fn ensure_service(m:&Manager,peer:Peer,headers:&HeaderMap,cli:&Path)->Result<Value> {
    if let Some(status)=probe(cli,false).await {return Ok(status);}
    m.authorize(peer,headers)?;
    if m.shutdown.is_cancelled() {return Err(failed());}
    let system=Path::new(r"C:\Windows\System32");
    let mut cmd=command(&system.join("sc.exe"));
    cmd.current_dir(system).args(["start","Tailscale"]);
    let status=timeout(PROBE_TIMEOUT,cmd.status()).await.map_err(|_|failed())?.map_err(|_|failed())?;
    // The service may already have been started by the installer.
    if !status.success() && status.code()!=Some(1056){return Err(failed());}
    timeout(Duration::from_secs(30),async {
        loop {
            if m.shutdown.is_cancelled(){return Err(failed());}
            if let Some(status)=probe(cli,false).await {m.authorize(peer,headers)?;return Ok(status);}
            tokio::time::sleep(POLL).await;
        }
    }).await.map_err(|_|failed())?
}

pub(super) async fn enable(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    m.authorize(peer, &headers)?;
    let _guard = m.installing.try_lock().map_err(|_| failed())?;
    let mut slot = m.slot.try_lock().map_err(|_| failed())?;
    let (cfg, _) = context(&m.auth.pool).await?;
    let grant = Grant::new(&m.auth, &headers, &cfg).filter(|g| g.valid(&cfg))
        .ok_or_else(|| failure(StatusCode::FORBIDDEN, "Protected model ingress required"))?;
    if let Some(s) = slot.as_mut() && s.active(&m).await {
        return Ok(response(StatusCode::OK, json!({"success":true,"tunnelUrl":format!("https://{}",s.host)})));
    }
    stop(&mut slot).await?;
    let cli = executable().await.ok_or_else(failed)?;
    let status = ensure_service(&m,peer,&headers,&cli).await?;
    if let Some(url) = m.login_url(&cli, &status).await? {
        let data = json!({"success":false,"needsLogin":true,"authUrl":url});
        let mut reply = response(StatusCode::OK, data);
        reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
        return Ok(reply);
    }
    let status = ensure_service(&m,peer,&headers,&cli).await?;
    let host = endpoint(&status).ok_or_else(failed)?.to_owned();
    let node = status["Self"]["ID"].as_str().filter(|id| !id.is_empty()).ok_or_else(failed)?.to_owned();
    publish(&m, &mut slot, cli, host, node, grant, false).await
}

#[cfg(target_os = "macos")]
const RESTART: &str = "tailscale-app-restart.json";
#[cfg(windows)]
const RESTART: &str = "tailscale-windows-restart.json";

#[cfg(target_os = "macos")]
fn restart_dir(dir: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let meta = dir.symlink_metadata().ok()?;
    if !meta.is_dir() || meta.mode() & 0o077 != 0 || dir.canonicalize().ok()? != dir { return None; }
    Some(dir.to_owned())
}
#[cfg(windows)]
use super::local_directory as restart_dir;
#[cfg(windows)]
fn restart_pin() -> Option<String> {
    Some(super::tailscale_windows_pin().unwrap_or_else(|| "local-install".to_owned()))
}
#[cfg(target_os = "macos")]
fn restart_pin() -> Option<String> { Some(PROGRAM.to_owned()) }

async fn restart_record(m: &Manager, session: &mut Session) -> Result<(PathBuf, Vec<u8>)> {
    let (cfg, root) = context(&m.auth.pool).await?;
    let dir = root.join("auth");
    let port = m.port.filter(|p| *p != 0).ok_or_else(failed)?;
    let url = format!("https://{}", session.host);
    if !session.grant.valid(&cfg) || cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != url
        || !session.owned().await { return Err(failed()); }
    let record = json!({"root":restart_dir(&dir).ok_or_else(failed)?,"port":port,
        "node":session.node,"url":url,"issued":session.grant.issued,"expires":session.grant.expires,
        "policy":session.grant.policy,"pin":restart_pin().ok_or_else(failed)?}).to_string();
    let tag = ring::hmac::sign(&m.auth.tailscale_restart_key(), record.as_bytes());
    let mut bytes = tag.as_ref().to_vec();
    bytes.extend_from_slice(record.as_bytes());
    Ok((dir, bytes))
}

fn save_record(dir: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(dir.join(RESTART)).map_err(|e| e.error)?;
    Ok(())
}

async fn restore_session(m: &Manager) -> Result<()> {
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    #[cfg(target_os = "macos")]
    use std::os::unix::fs::MetadataExt;
    let _guard = m.installing.lock().await;
    let mut slot = m.slot.lock().await;
    let (cfg, root) = context(&m.auth.pool).await?;
    let dir = root.join("auth");
    let canonical = restart_dir(&dir).ok_or_else(failed)?;
    let path = dir.join(RESTART);
    let meta = match tokio::fs::symlink_metadata(&path).await {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        #[cfg(target_os = "macos")]
        Ok(v) if v.is_file() && v.nlink() == 1 && v.mode() & 0o077 == 0 && v.uid() == std::fs::metadata(&dir).map_err(|_| failed())?.uid() => v,
        #[cfg(windows)]
        Ok(v) if v.is_file() && v.file_attributes() & super::FILE_ATTRIBUTE_REPARSE_POINT == 0 => v,
        _ => return Err(failed()),
    };
    let bytes = super::read_state(&dir, RESTART).await?;
    let (tag, body) = bytes.split_at_checked(32).ok_or_else(failed)?;
    ring::hmac::verify(&m.auth.tailscale_restart_key(), body, tag).map_err(|_| failed())?;
    tokio::fs::remove_file(path).await.map_err(|_| failed())?;
    let record: Value = serde_json::from_slice(body).map_err(|_| failed())?;
    let grant = Grant { issued: record["issued"].as_i64().ok_or_else(failed)?,
        expires: record["expires"].as_i64().ok_or_else(failed)?, policy: Grant::policy(&cfg).ok_or_else(failed)? };
    let modified = meta.modified().map_err(|_| failed())?.duration_since(std::time::UNIX_EPOCH).map_err(|_| failed())?.as_secs() as i64;
    if slot.is_some() || m.shutdown.is_cancelled() || !grant.valid(&cfg) || cfg["tailscaleEnabled"] != true
        || record["url"] != cfg["tailscaleUrl"] || record["policy"] != json!(grant.policy)
        || record["port"] != json!(m.port.filter(|p| *p != 0).ok_or_else(failed)?) || record["root"] != json!(canonical)
        || record["pin"] != restart_pin().ok_or_else(failed)?
        || grant.expires.saturating_sub(grant.issued) > crate::lib::auth::SESSION_SECONDS
        || !(grant.issued..grant.expires).contains(&modified) { return Err(failed()); }
    #[cfg(target_os = "macos")]
    if !super::tailscale::prefer_app().await { return Err(failed()); }
    let host = record["url"].as_str().and_then(|url| url.strip_prefix("https://")).ok_or_else(failed)?.to_owned();
    let node = record["node"].as_str().ok_or_else(failed)?.to_owned();
    resume_verified(m, &mut slot, host, node, grant).await
}

async fn resume_verified(m: &Manager, slot: &mut Option<Session>, host: String, node: String, grant: Grant) -> Result<()> {
    if node.is_empty() || slot.is_some() || m.shutdown.is_cancelled() { return Err(failed()); }
    let cli = executable().await.ok_or_else(failed)?;
    let status = probe(&cli, false).await.ok_or_else(failed)?;
    if endpoint(&status) != Some(host.as_str()) || status["Self"]["ID"] != node { return Err(failed()); }
    let _ = publish(m, slot, cli, host, node, grant, true).await?;
    if slot.is_none() { return Err(failed()); }
    Ok(())
}

async fn publish(m: &Manager, slot: &mut Option<Session>, cli: VerifiedExe, host: String, node: String, grant: Grant, restoring: bool) -> Result<Response> {
    if !probe(&cli, true).await.as_ref().is_some_and(idle) {
        return Err(failure(StatusCode::CONFLICT, "Existing Tailscale Serve configuration will not be replaced"));
    }
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.map_err(|_| failed())?;
    let target = format!("http://{}", listener.local_addr().map_err(|_| failed())?);
    let cfg = context(&m.auth.pool).await?.0;
    if m.shutdown.is_cancelled() || !grant.valid(&cfg)
        || restoring && (cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != format!("https://{host}")) {
        return Err(failed());
    }
    // Foreground rules live only for this child; never reset unrelated system rules.
    let mut child = command(&cli).current_dir(PROGRAM).args(["funnel", "--https=443", &target])
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|_| failed())?;
    let mut stdout = child.stdout.take().ok_or_else(failed)?;
    let mut stderr = child.stderr.take().ok_or_else(failed)?;
    let app = super::authorized_ingress(m.auth.clone(), true, m.sources.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let mut session = Session { child, server, cli, target, host, node, grant };
    let ready = async {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let (mut out_done, mut err_done) = (false, false);
        let mut poll = tokio::time::interval(POLL);
        loop {
            tokio::select! {
                n = stdout.read_buf(&mut out), if !out_done => out_done = n.map_err(|_| failed())? == 0,
                n = stderr.read_buf(&mut err), if !err_done => err_done = n.map_err(|_| failed())? == 0,
                _ = poll.tick() => {
                    if session.owned().await { return Ok::<_, Response>(None); }
                    if out_done && err_done && !matches!(session.child.try_wait(), Ok(None)) { return Err(failed()); }
                }
            }
            if out.len() + err.len() > super::STATE_LIMIT as usize { return Err(failed()); }
            if let Some(url) = super::funnel_consent(&out, &err, out_done, err_done) { return Ok(Some(url)); }
        }
    };
    let consent = tokio::select! {
        _ = m.shutdown.cancelled() => return Err(failed()),
        result = timeout(START, ready) => result.map_err(|_| failed())??,
    };
    if let Some(url) = consent {
        if session.child.try_wait().map_err(|_| failed())?.is_none() {
            session.child.kill().await.map_err(|_| failed())?;
        }
        if !probe(&session.cli, true).await.as_ref().is_some_and(idle) { return Err(failed()); }
        let mut reply = response(StatusCode::OK, json!({"success":false,"funnelNotEnabled":true,"enableUrl":url}));
        reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
        return Ok(reply);
    }
    // Drain the foreground process without retaining its output or blocking the child.
    tokio::spawn(async move {
        let (mut out, mut err) = (tokio::io::sink(), tokio::io::sink());
        let _ = tokio::join!(tokio::io::copy(&mut stdout, &mut out), tokio::io::copy(&mut stderr, &mut err));
    });
    super::wait_public_health(&format!("https://{}", session.host), &m.shutdown).await?;
    let cfg = context(&m.auth.pool).await?.0;
    if m.shutdown.is_cancelled() || !session.grant.valid(&cfg) || !session.owned().await { return Err(failed()); }
    let url = format!("https://{}", session.host);
    if restoring {
        if cfg["tailscaleEnabled"] != true || cfg["tailscaleUrl"] != url { return Err(failed()); }
    } else {
        crate::db::update_settings(&m.auth.pool, &json!({"tailscaleEnabled":true,"tailscaleUrl":url})).await.map_err(|_| failed())?;
    }
    *slot = Some(session);
    Ok(response(StatusCode::OK, json!({"success":true,"tunnelUrl":url})))
}

pub(super) async fn disable(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    m.authorize(peer, &headers)?;
    let mut slot = m.slot.lock().await;
    m.authorize(peer, &headers)?;
    if let Some(mut login) = m.login.lock().await.take() {
        if login.try_wait().map_err(|_| failed())?.is_none() { login.kill().await.map_err(|_| failed())?; }
    }
    stop(&mut slot).await?;
    crate::db::update_settings(&m.auth.pool, &json!({"tailscaleEnabled":false,"tailscaleUrl":""})).await.map_err(|_| failed())?;
    Ok(response(StatusCode::OK, json!({"success":true})))
}

#[cfg(windows)]
async fn install(Extension(m): Extension<Shared>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Result<Response> {
    m.authorize(peer, &headers)?;
    let (cfg, root) = context(&m.auth.pool).await?;
    if cfg["requireLogin"] != true || !cfg["password"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err(failure(StatusCode::FORBIDDEN, "Protected admin session required"));
    }
    let stream = async_stream::stream! {
        yield Ok::<_, Infallible>(Event::default().event("progress").data(r#"{"message":"Checking Tailscale installation"}"#));
        let action = async {
            let _guard = m.installing.try_lock().map_err(|_| failed())?;
            if executable().await.is_none() {
                install_package(&m, peer, &headers, &root).await?;
            }
            let cli = executable().await.ok_or_else(failed)?;
            let status = ensure_service(&m,peer,&headers,&cli).await?;
            m.authorize(peer, &headers)?;
            Ok::<_, Response>(json!(m.login_url(&cli, &status).await?))
        };
        let outcome = tokio::select! {
            _ = m.shutdown.cancelled() => Err(failed()),
            result = timeout(INSTALL, action) => result.unwrap_or_else(|_| Err(failed())),
        };
        yield Ok(match outcome {
            Ok(auth) => Event::default().event("done").data(json!({"success":true,"authUrl":auth}).to_string()),
            Err(_) => Event::default().event("error").data(r#"{"error":"Verified Tailscale installation unavailable; check package pins or install the approved version manually."}"#),
        });
    };
    let mut reply = Sse::new(stream).into_response();
    reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
    Ok(reply)
}

#[cfg(windows)]
async fn install_package(m: &Manager, peer: Peer, headers: &HeaderMap, root: &Path) -> Result<()> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    const PACKAGE: &str = "tailscale.msi";
    const LIMIT: u64 = 256 * 1024 * 1024;
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return Err(failed()),
    };
    const DEFAULT_VERSION: &str = "1.106.6";
    const DEFAULT_MSI_AMD64: &str = "9b7bef47bc3b6eb717118fc591413321eb0737c59b801c5347ec71dd25cab38b";
    const DEFAULT_MSI_ARM64: &str = "a1eee062b29e7cb4464e212d29aa7f2c7dad526ba2ac710d1d8070515e0b0e99";
    let configured_version = option_env!("TAILSCALE_WINDOWS_VERSION").map(str::to_owned)
        .or_else(|| std::env::var("TAILSCALE_WINDOWS_VERSION").ok());
    let configured_pin = option_env!("TAILSCALE_WINDOWS_MSI_SHA256").map(str::to_owned)
        .or_else(|| std::env::var("TAILSCALE_WINDOWS_MSI_SHA256").ok());
    let (version, pin) = match (configured_version, configured_pin) {
        (Some(version), Some(pin)) => (version, pin),
        (None, None) => (
            DEFAULT_VERSION.to_owned(),
            if arch == "arm64" { DEFAULT_MSI_ARM64 } else { DEFAULT_MSI_AMD64 }.to_owned(),
        ),
        _ => return Err(failed()),
    };
    if version.len() > 32 || version.split('.').count() != 3
        || !version.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        || pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(failed());
    }
    let cfg = context(&m.auth.pool).await?.0;
    if cfg["outboundProxyEnabled"] == true { return Err(failed()); }
    let url = format!("https://pkgs.tailscale.com/stable/tailscale-setup-{version}-{arch}.msi");
    let mut download = reqwest::Client::builder().https_only(true).no_proxy()
        .redirect(reqwest::redirect::Policy::none()).timeout(INSTALL).build().map_err(|_| failed())?
        .get(url).send().await.map_err(|_| failed())?;
    if download.status() != StatusCode::OK || download.content_length().is_some_and(|n| n > LIMIT) { return Err(failed()); }
    let dir = root.join(uuid::Uuid::new_v4().to_string());
    tokio::fs::create_dir(&dir).await.map_err(|_| failed())?;
    struct Staging(PathBuf);
    impl Drop for Staging {
        fn drop(&mut self) {
            if super::local_directory(&self.0).is_some() {
                let _ = std::fs::remove_file(self.0.join(PACKAGE));
                let _ = std::fs::remove_dir(&self.0);
            }
        }
    }
    let staging = Staging(dir);
    if super::local_directory(&staging.0).is_none() { return Err(failed()); }
    let mut file = tokio::fs::OpenOptions::new().create_new(true).write(true)
        .open(staging.0.join(PACKAGE)).await.map_err(|_| failed())?;
    let mut size = 0u64;
    let mut hash = Sha256::new();
    while let Some(chunk) = download.chunk().await.map_err(|_| failed())? {
        size = size.checked_add(chunk.len() as u64).filter(|n| *n <= LIMIT).ok_or_else(failed)?;
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(|_| failed())?;
    }
    file.flush().await.map_err(|_| failed())?;
    drop(file);
    if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&pin) { return Err(failed()); }
    let verified = verified_exe(vec![staging.0.clone()], PACKAGE, Some(&pin)).await.ok_or_else(failed)?;
    let current = context(&m.auth.pool).await?.0;
    m.authorize(peer, headers)?;
    if current["requireLogin"] != true || current["password"] != cfg["password"] { return Err(failed()); }
    // Use the interactive Windows installer; do not bypass consent or cache admin credentials.
    let system = Path::new(r"C:\Windows\System32");
    let mut installer = command(&system.join("msiexec.exe"));
    let status = installer.current_dir(system).arg("/i").arg(&verified.path)
        .args(["TS_NOLAUNCH=true", "/norestart"]).status().await.map_err(|_| failed())?;
    if !status.success() { return Err(failed()); }
    Ok(())
}
