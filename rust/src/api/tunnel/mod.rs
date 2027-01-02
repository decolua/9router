mod cloudflare;
#[cfg(target_os = "macos")]
#[path = "tailscale_windows.rs"]
mod app_funnel;
#[cfg(unix)]
mod tailscale;
#[cfg(windows)]
#[path = "tailscale_windows.rs"]
mod tailscale;

use super::{failure, response};
use crate::api::auto_options;
use axum::{Extension, Router, extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{fs, io::AsyncReadExt, process::Command, time::timeout};

const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const OUTPUT_LIMIT: u64 = 1024 * 1024;
const TAILSCALE_SOCKET: &str = "tailscaled.sock";

const STATE_LIMIT: u64 = 64 * 1024;
const UNIX_BINS: &[&str] = &[
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/usr/sbin",
    "/usr/bin",
    "/bin",
    "/snap/bin",
];

const RECOVERY_INTERVAL: Duration = Duration::from_secs(5);
const RECOVERY_COOLDOWN: Duration = Duration::from_secs(120);

const HEALTH: Duration = Duration::from_secs(20);
const HEALTH_POLL: Duration = Duration::from_secs(2);
const HEALTH_FETCH: Duration = Duration::from_secs(8);

#[cfg(any(unix, windows))]
async fn wait_public_health(url: &str, token: &tokio_util::sync::CancellationToken) -> Result<(), Response> {
    use tokio::time::{Instant, sleep};
    let failed = || failure(StatusCode::SERVICE_UNAVAILABLE, "Tailscale health check unavailable");
    let client = reqwest::Client::builder()
        .no_proxy()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(HEALTH_FETCH)
        .build()
        .map_err(|_| failed())?;
    let deadline = Instant::now() + HEALTH;
    loop {
        if token.is_cancelled() { return Err(failed()); }
        let ready = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(failed()),
            response = client.get(format!("{url}/api/health")).send() => {
                response.is_ok_and(|res| res.status().is_success())
            }
        };
        if ready { return Ok(()); }
        if Instant::now() >= deadline {
            tracing::warn!("Tailscale public health check timed out; continuing");
            return Ok(());
        }
        tokio::select! {
            biased;
            _ = token.cancelled() => return Err(failed()),
            _ = sleep(HEALTH_POLL) => (),
        }
    }
}

// A persisted enable flag alone is never authority to publish an endpoint.
#[derive(Clone)]
struct Grant {
    issued: i64,
    expires: i64,
    policy: [u8; 32],
}

impl Grant {
    fn policy(cfg: &Value) -> Option<[u8; 32]> {
        use sha2::{Digest, Sha256};
        if cfg["requireLogin"] != true || cfg["requireApiKey"] != true
            || !cfg["tunnelDashboardAccess"].is_boolean()
            || !cfg["password"].as_str().is_some_and(|s| !s.is_empty())
        { return None; }
        let mut fields = std::collections::BTreeMap::new();
        for (key, value) in cfg.as_object()? {
            if ["tunnelDashboardAccess", "password", "auth", "login", "sso", "oidc", "saml", "forcePassword", "mustChange"]
                .iter().any(|prefix| key.starts_with(*prefix))
            { fields.insert(key, value); }
        }
        Some(Sha256::digest(serde_json::to_vec(&(fields, dashboard_mode())).ok()?).into())
    }

    fn new(auth: &crate::lib::auth::AuthState, headers: &axum::http::HeaderMap, cfg: &Value) -> Option<Self> {
        let claims = auth.session(headers)?;
        let issued = claims["iat"].as_i64()?;
        let limit = issued.checked_add(crate::lib::auth::SESSION_SECONDS)?;
        Some(Self { issued, expires: claims["exp"].as_i64()?.min(limit), policy: Self::policy(cfg)? })
    }

    fn valid(&self, cfg: &Value) -> bool {
        (self.issued..self.expires).contains(&chrono::Utc::now().timestamp())
            && Self::policy(cfg) == Some(self.policy)
    }
}

fn dashboard_mode() -> &'static str {
    match std::env::var("ROUTER9_TUNNEL_DASHBOARD").as_deref() {
        Ok("admin") => "admin",
        Ok("read-only") => "read-only",
        _ => "disabled",
    }
}

fn admin_path(path: &str) -> bool {
    if !path.starts_with("/api/") || path.contains(['\\', '%'])
        || path[1..].split('/').any(|s| matches!(s, "" | "." | "..")) { return false; }
    let mut segments = path[5..].split('/');
    match segments.next() {
        Some("providers") => !matches!(segments.next(), Some("web-login")),
        Some("proxy-pools") => !path.ends_with("-deploy"),
        Some("oauth") => matches!(segments.nth(1), Some("authorize" | "exchange" | "device-code" | "poll"
            | "social-authorize" | "social-exchange" | "api-key" | "pat" | "import")),
        Some("usage" | "models" | "keys" | "combos" | "provider-nodes" | "pricing" | "tags" | "locale") => true,
        _ => matches!(path, "/api/settings" | "/api/settings/database" | "/api/settings/proxy-test"
            | "/api/version" | "/api/init" | "/api/tunnel/status" | "/api/translator/load" | "/api/translator/save" | "/api/translator/translate" | "/api/translator/send"
            | "/api/translator/console-logs" | "/api/translator/console-logs/stream"),
    }
}

#[derive(Clone)]
struct ViewerSession {
    policy: [u8; 32],
    expires: i64,
    stop: tokio_util::sync::CancellationToken,
}

type Viewers = std::sync::Arc<tokio::sync::Mutex<std::collections::HashMap<[u8; 32], ViewerSession>>>;

fn viewer_id(cookie: &str) -> Option<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let mut values = cookie.split(';').filter_map(|part| part.trim().split_once('='))
        .filter(|(name, _)| *name == crate::lib::auth::SESSION_COOKIE);
    let (_, token) = values.next()?;
    if token.is_empty() || values.next().is_some() { return None; }
    Some(Sha256::digest(token.as_bytes()).into())
}

#[derive(Clone, Default)]
struct StatusSources {
    cloud: std::sync::Weak<cloudflare::Controller>,
    #[cfg(any(unix, windows))]
    tailscale: std::sync::Arc<std::sync::OnceLock<std::sync::Weak<tailscale::Manager>>>,
}

async fn remote_status(State(pool): State<SqlitePool>, Extension(sources): Extension<StatusSources>) -> Result<Response, Response> {
    let cloud = sources.cloud.upgrade().ok_or_else(unavailable)?;
    #[cfg(any(unix, windows))]
    let manager = sources.tailscale.get().and_then(std::sync::Weak::upgrade).map(Extension);
    #[cfg(any(unix, windows))]
    return status(State(pool), Some(Extension(cloud)), manager).await;
    #[cfg(not(any(unix, windows)))]
    status(State(pool), Some(Extension(cloud))).await
}

fn authorized_ingress(auth: crate::lib::auth::AuthState, tailscale: bool, sources: StatusSources) -> Router {
    let model = ingress(auth.pool.clone());
    let mode = dashboard_mode();
    if mode == "disabled" { return model; }
    let Ok(auth) = auth.tunnel_viewer() else { return model };
    let admin = mode == "admin";
    let pages: Router = if admin {
        super::dashboard::router()
            .route("/api/tunnel/status", axum::routing::get(remote_status).layer(Extension(sources)))
            .merge(super::keys::router().layer(Extension(auth.clone())))
            .merge(super::pricing::router())
            .merge(super::proxy_pools::router().layer(Extension(auth.clone())))
            .merge(super::version::router().layer(Extension(auth.clone())))
            .merge(super::init::router())
            .with_state(auth.pool.clone())
            .merge(super::oauth::router().with_state(auth.clone()))
            .layer(axum::middleware::from_fn(super::console::service_request))
            .layer(Extension(super::console::Logs::server()))
    } else {
        super::assets::router()
            .route("/api/providers", axum::routing::get(super::usage::viewer_providers))
            .route("/api/provider-nodes", axum::routing::get(super::usage::viewer_nodes))
            .with_state(auth.pool.clone())
    };
    let pages = pages.route("/", axum::routing::get(move || async move {
            axum::response::Redirect::temporary(if admin { "/dashboard" } else { "/dashboard/usage" })
        }))
        .merge(super::auth::router().with_state(auth.clone()))
        .layer(axum::middleware::from_fn_with_state((auth, tailscale, Viewers::default(), mode), dashboard_access));
    model.merge(pages)
}

async fn dashboard_access(
    State((auth, tailscale, viewers, mode)): State<(crate::lib::auth::AuthState, bool, Viewers, &'static str)>,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    use axum::response::{IntoResponse, Redirect};
    use crate::proxy::{Peer, header};
    let denied = || failure(StatusCode::FORBIDDEN, "Remote dashboard unavailable");
    let Ok(cfg) = crate::db::get_settings(&auth.pool).await else { return denied() };
    if cfg["tunnelDashboardAccess"] != true || dashboard_mode() != mode { return denied(); }
    let admin = mode == "admin";
    let (enabled, field, suffix) = if tailscale { ("tailscaleEnabled", "tailscaleUrl", ".ts.net") }
        else { ("tunnelEnabled", "tunnelUrl", ".trycloudflare.com") };
    let Some(host) = header(req.headers(), "host") else { return denied() };
    let origin = format!("https://{host}");
    let path = req.uri().path();
    let sso = matches!(path, "/api/auth/oidc/start" | "/api/auth/oidc/callback" | "/api/auth/saml/start"
        | "/api/auth/saml/acs" | "/api/auth/saml/metadata") && super::auth::tunnel_sso_origin(&cfg, path, &origin);
    let sso_return = sso && matches!(path, "/api/auth/oidc/callback" | "/api/auth/saml/acs");
    let saml_return = sso_return && path == "/api/auth/saml/acs";
    if cfg[enabled] != true || cfg[field] != origin || !host.ends_with(suffix)
        || !host.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'.'))
        || req.uri().authority().is_some() || req.headers().get_all("cookie").iter().count() > 1
        || !saml_return && req.headers().contains_key("origin") && header(req.headers(), "origin") != Some(origin.as_str())
        || !sso_return && req.headers().contains_key("sec-fetch-site") && !matches!(header(req.headers(), "sec-fetch-site"), Some("none" | "same-origin"))
    { return denied(); }
    let page = matches!(path, "/" | "/dashboard" | "/dashboard/") || path.starts_with("/dashboard/");
    let public = sso || matches!(path, "/login" | "/login/" | "/api/auth/status" | "/api/settings/require-login" | "/favicon.ico" | "/favicon.svg" | "/manifest.webmanifest")
        || ["/assets/", "/icons/", "/providers/", "/backgrounds/", "/i18n/literals/"].iter().any(|prefix| path.starts_with(*prefix));
    let login = path == "/api/auth/login";
    let live = (path == "/api/usage/stream" && (admin || matches!(req.uri().query(), None | Some("view=activity"))))
        || (admin && path == "/api/translator/console-logs/stream");
    let management = admin && (admin_path(path) || path == "/callback");
    let catalog = matches!(path, "/api/settings" | "/api/providers" | "/api/provider-nodes") && req.uri().query().is_none();
    match req.method().as_str() {
        "POST" if saml_return && req.uri().query().is_none() => {},
        "POST" if (login || path == "/api/auth/logout") && req.uri().query().is_none()
            && header(req.headers(), "origin") == Some(origin.as_str()) => {},
        "POST" | "PUT" | "PATCH" | "DELETE" if management && path != "/callback"
            && header(req.headers(), "origin") == Some(origin.as_str())
            && header(req.headers(), "sec-fetch-site") == Some("same-origin") => {},
        "GET" | "HEAD" if management || public || page || live || catalog || matches!(path, "/api/usage/chart" | "/api/usage/providers" | "/api/usage/stats" | "/api/usage/history") => {},
        _ => return denied(),
    }
    let logout = path == "/api/auth/logout";
    let status = path == "/api/auth/status";
    let Some(policy) = Grant::policy(&cfg) else { return denied() };
    let session = if (!public && !login) || status {
        let id = header(req.headers(), "cookie").and_then(viewer_id);
        if let (Some(id), Some(claims)) = (id, auth.active_session(req.headers()).await) {
            let mut active = viewers.lock().await;
            let current = active.get(&id).filter(|viewer| viewer.policy == policy
                && claims["exp"].as_i64() == Some(viewer.expires) && !viewer.stop.is_cancelled()).cloned();
            if logout && let Some(viewer) = active.remove(&id) { viewer.stop.cancel(); }
            current
        } else { None }
    } else { None };
    if !public && !login && !logout && session.is_none() {
        if page { return Redirect::temporary("/login").into_response(); }
        return failure(StatusCode::UNAUTHORIZED, "Login required");
    }
    if !admin && matches!(path, "/dashboard" | "/dashboard/") {
        return Redirect::temporary("/dashboard/usage").into_response();
    }
    if !admin && path == "/api/settings" {
        let mut view = json!({"requireLogin":true,"requireApiKey":true,"tunnelDashboardAccess":true});
        if let Some(theme @ ("dark" | "light" | "system")) = cfg["theme"].as_str() {
            view["theme"] = json!(theme);
        }
        return ([("cache-control", "private, no-store")], axum::Json(view)).into_response();
    }
    if path == "/api/settings/require-login" {
        let mut data = json!({"requireLogin":true,"tunnelDashboardAccess":true,"tunnelUrl":"","tailscaleUrl":""});
        data[field] = json!(origin);
        return ([("cache-control", "private, no-store")], axum::Json(data)).into_response();
    }
    if login {
        let (parts, body) = req.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, 8192).await else { return denied() };
        req = axum::extract::Request::from_parts(parts, axum::body::Body::from(bytes));
    }
    if session.is_none() && !sso_return { req.headers_mut().remove("cookie"); }
    let mut peer = Peer::from_socket(None, req.headers_mut());
    peer.secure = true;
    peer.local = false;
    peer.via_proxy = true;
    for key in ["x-9r-cli-token", "x-9r-browser-bridge", "authorization", "x-api-key", "x-goog-api-key", "x-9r-restore"] { req.headers_mut().remove(key); }
    req.extensions_mut().insert(peer);
    req.extensions_mut().insert(super::auth::TunnelOrigin(origin.clone()));
    let mut response = next.run(req).await;
    let signed_in = sso_return && response.status().is_redirection() && response.headers().get_all("set-cookie")
        .iter().filter_map(|h| h.to_str().ok()).any(|cookie| viewer_id(cookie).is_some());
    if signed_in || login && response.status().is_success() {
        const MAX_VIEWERS: usize = 128;
        let Ok(latest) = crate::db::get_settings(&auth.pool).await else { return denied() };
        if latest[enabled] != true || latest[field] != origin || Grant::policy(&latest) != Some(policy) {
            return denied();
        }
        let mut cookies = response.headers().get_all("set-cookie").iter().filter_map(|h| h.to_str().ok())
            .filter(|cookie| viewer_id(cookie).is_some());
        let Some(cookie) = cookies.next() else { return denied() };
        if cookies.next().is_some() { return denied(); }
        let Some(mut id) = viewer_id(cookie) else { return denied() };
        let mut headers = axum::http::HeaderMap::new();
        let Some(pair) = cookie.split(';').next().and_then(|v| v.parse().ok()) else { return denied() };
        headers.insert("cookie", pair);
        let Some(claims) = auth.active_session(&headers).await else { return denied() };
        if signed_in && claims[if saml_return { "saml" } else { "oidc" }] != true { return denied(); }
        let Some(expires) = claims["exp"].as_i64() else { return denied() };
        if signed_in {
            // Two callbacks for the same subject in one second must not share logout state.
            let Some(unique) = auth.viewer_sso_cookie(claims) else { return denied() };
            let Some(unique_id) = unique.to_str().ok().and_then(viewer_id) else { return denied() };
            id = unique_id;
            let remaining: Vec<_> = response.headers().get_all("set-cookie").iter()
                .filter(|h| h.to_str().ok().and_then(viewer_id).is_none()).cloned().collect();
            response.headers_mut().insert("set-cookie", unique);
            for other in remaining { response.headers_mut().append("set-cookie", other); }
        }
        let mut active = viewers.lock().await;
        let now = chrono::Utc::now().timestamp();
        active.retain(|_, viewer| {
            let valid = viewer.policy == policy && viewer.expires > now;
            if !valid { viewer.stop.cancel(); }
            valid
        });
        if active.len() >= MAX_VIEWERS && !active.contains_key(&id) { return denied(); }
        active.entry(id).or_insert_with(|| ViewerSession { policy, expires, stop: Default::default() });
    }
    if live && response.status().is_success() {
        use futures_util::StreamExt;
        let Some(ViewerSession { expires, stop, .. }) = session else { return denied() };
        let remaining = expires.saturating_mul(1000).saturating_sub(chrono::Utc::now().timestamp_millis());
        if remaining <= 0 { return denied(); }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(remaining as u64);
        let revoked = async move {
            let check = async {
                loop {
                    tokio::time::sleep(RECOVERY_INTERVAL).await;
                    let Ok(Ok(latest)) = timeout(RECOVERY_INTERVAL, crate::db::get_settings(&auth.pool)).await else { break };
                    if latest[enabled] != true || latest[field] != origin || Grant::policy(&latest) != Some(policy)
                        || chrono::Utc::now().timestamp() >= expires { break; }
                }
            };
            tokio::select! {
                _ = stop.cancelled() => (),
                _ = tokio::time::timeout_at(deadline, check) => (),
            }
        };
        let (parts, body) = response.into_parts();
        response = Response::from_parts(parts, axum::body::Body::from_stream(body.into_data_stream().take_until(revoked)));
    }
    response.headers_mut().insert("x-frame-options", axum::http::HeaderValue::from_static("DENY"));
    response.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("private, no-store"));
    response
}

fn ingress(pool: SqlitePool) -> Router {
    super::health::router()
        .merge(
            crate::sse::router().route_layer(axum::middleware::from_fn_with_state(
                pool.clone(),
                require_model_key,
            )),
        )
        .with_state(pool)
}

async fn require_model_key(
    State(pool): State<SqlitePool>,
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    use crate::proxy::{Peer, extract_api_key, validate_api_key};
    use axum::http::Method;

    let uri = request.uri();
    let path = uri
        .path()
        .strip_prefix("/api/")
        .unwrap_or_else(|| uri.path().strip_prefix('/').unwrap_or_default());
    let allowed = match *request.method() {
        Method::GET | Method::HEAD => {
            matches!(path, "v1" | "v1/models")
                || path.strip_prefix("v1/videos/").is_some_and(|id| {
                    !id.is_empty() && !id.contains('/') && !matches!(id,"." | ".." | "generations" | "edits" | "extensions")
                })
                || path.strip_prefix("v1/models/").is_some_and(|id| {
                    !id.is_empty() && !id.contains('/') && !matches!(id, "." | "..")
                })
        }
        Method::POST => matches!(
            path,
            "v1/chat/completions"
                | "v1/messages"
                | "v1/messages/count_tokens"
                | "v1/responses"
                | "v1/responses/compact"
                | "v1/embeddings"
                | "v1/videos/generations"
                | "v1/videos/edits"
                | "v1/videos/extensions"
                | "v1/images/generations"
                | "v1/audio/speech"
                | "v1/audio/transcriptions"
                | "v1/search"
                | "v1/api/chat"
        ),
        _ => false,
    };
    if !allowed {
        return failure(StatusCode::NOT_FOUND, "Not found");
    }
    let key = extract_api_key(request.headers(), uri).unwrap_or_default();
    if !validate_api_key(&pool, &key).await {
        return failure(
            StatusCode::UNAUTHORIZED,
            "API key required for remote API access",
        );
    }
    let headers = request.headers_mut();
    let peer = Peer::from_socket(None, headers);
    headers.remove("cookie");
    headers.remove("x-9r-cli-token");
    headers.remove("host");
    request.extensions_mut().insert(peer);
    next.run(request).await
}

pub(super) fn attach(
    app: Router,
    auth: &crate::lib::auth::AuthState,
    listener: &tokio::net::TcpListener,
    shutdown: tokio_util::sync::CancellationToken,
    tasks: &mut Vec<tokio::task::JoinHandle<()>>,
) -> Router {
    let owned = cloudflare::Owned::default();
    let sources = StatusSources { cloud: std::sync::Arc::downgrade(&owned), ..Default::default() };
    let Some(routes) = cloudflare::routes(auth.clone(), listener, owned.clone(), shutdown.clone(), tasks, sources.clone()) else {
        return app;
    };
    #[cfg(any(unix, windows))]
    let (app, routes) = {
        let (controls, manager) = tailscale::routes(auth.clone(), listener, shutdown, tasks, sources.clone());
        let _ = sources.tailscale.set(std::sync::Arc::downgrade(&manager));
        (app.layer(Extension(manager)), routes.merge(controls))
    };
    let controls = routes.with_state(auth.pool.clone()).layer(
        axum::middleware::from_fn_with_state(auth.clone(), crate::proxy::guard),
    );
    app.layer(Extension(owned)).merge(controls)
}

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/tunnel/status", auto_options!(get(status)))
        .route("/api/tunnel/tailscale-check", auto_options!(get(tailscale_check)))
}

fn unavailable() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "Tunnel probe unavailable")
}

async fn context(pool: &SqlitePool) -> Result<(Value, std::path::PathBuf), Response> {
    let settings = crate::db::get_settings(pool)
        .await
        .map_err(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to read settings"))?;
    let file: String =
        sqlx::query_scalar("SELECT file FROM pragma_database_list WHERE name='main'")
            .fetch_one(pool)
            .await
            .map_err(|_| unavailable())?;
    let root = Path::new(&file)
        .parent()
        .and_then(Path::parent)
        .filter(|path| path.is_absolute())
        .ok_or_else(unavailable)?;
    Ok((settings, root.to_owned()))
}

async fn read_state(dir: &Path, name: &str) -> Result<Vec<u8>, Response> {
    match fs::symlink_metadata(dir).await {
        Ok(meta) if meta.is_dir() => (),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        _ => return Err(unavailable()),
    }
    let path = dir.join(name);
    match fs::symlink_metadata(&path).await {
        Ok(meta) if meta.is_file() && meta.len() <= STATE_LIMIT => (),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        _ => return Err(unavailable()),
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .await
        .map_err(|_| unavailable())?
        .take(STATE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 > STATE_LIMIT {
        return Err(unavailable());
    }
    Ok(bytes)
}

async fn cloudflared_running(dir: &Path) -> Result<bool, Response> {
    let bytes = read_state(dir, "cloudflared.pid").await?;
    let raw = bytes.trim_ascii();
    if !raw.iter().all(u8::is_ascii_digit) {
        return Ok(false);
    }
    let Some(pid) = std::str::from_utf8(raw)
        .ok()
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|&pid| pid > 1)
    else {
        return Ok(false);
    };
    timeout(PROBE_TIMEOUT, cloudflared_identity(pid))
        .await
        .map_err(|_| unavailable())?
}

#[cfg(target_os = "linux")]
async fn cloudflared_identity(pid: i32) -> Result<bool, Response> {
    match fs::read_link(format!("/proc/{pid}/exe")).await {
        Ok(path) => Ok(path.file_name().is_some_and(|name| name == "cloudflared")),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(unavailable()),
    }
}

#[cfg(not(target_os = "linux"))]
async fn cloudflared_identity(pid: i32) -> Result<bool, Response> {
    #[cfg(windows)]
    let mut cmd = {
        let root = std::env::var_os("SYSTEMROOT").ok_or_else(unavailable)?;
        let mut cmd = command(&PathBuf::from(root).join(r"System32\tasklist.exe"));
        cmd.args(["/NH", "/FO", "CSV", "/FI"])
            .arg(format!("PID eq {pid}"));
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut cmd = command(Path::new("/bin/ps"));
        cmd.args(["-p", &pid.to_string(), "-o", "stat=", "-o", "ucomm="]);
        cmd
    };
    let mut child = cmd
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| unavailable())?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or_else(unavailable)?
        .take(STATE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 > STATE_LIMIT {
        return Err(unavailable());
    }
    let status = child.wait().await.map_err(|_| unavailable())?;
    #[cfg(not(windows))]
    if status.code() == Some(1) && bytes.trim_ascii().is_empty() {
        return Ok(false);
    }
    if !status.success() {
        return Err(unavailable());
    }
    #[cfg(windows)]
    {
        let prefix = format!("\"cloudflared.exe\",\"{pid}\",");
        Ok(bytes
            .trim_ascii()
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix.as_bytes())))
    }
    #[cfg(not(windows))]
    {
        let mut fields = bytes
            .split(u8::is_ascii_whitespace)
            .filter(|s| !s.is_empty());
        Ok(fields.next().is_some_and(|s| !s.starts_with(b"Z"))
            && fields.next() == Some(b"cloudflared".as_slice())
            && fields.next().is_none())
    }
}

#[derive(Default)]
struct Snapshot {
    needs_login: bool,
    daemon: bool,
    logged_in: bool,
    url: Option<String>,
}

async fn status(
    State(pool): State<SqlitePool>,
    owner: Option<Extension<cloudflare::Owned>>,
    #[cfg(any(unix, windows))] manager: Option<Extension<tailscale::Shared>>,
) -> Result<Response, Response> {
    let owned = owner.map(|Extension(slot)| slot).unwrap_or_default();
    let (settings, root) = context(&pool).await?;
    let tunnel = cloudflare::status(&owned, &root.join("tunnel"), &settings).await?;
    #[cfg(any(unix, windows))]
    let (enabled, session) = match manager {
        Some(Extension(m)) if settings["tailscaleEnabled"] == true => (true, m.snapshot(true).await),
        Some(_) => (false, Snapshot::default()),
        None => (false, Snapshot::default()),
    };
    #[cfg(not(any(unix, windows)))]
    let (enabled, session) = (false, Snapshot::default());
    let running = session.url.is_some();
    let mut tailscale = json!({
        "enabled": enabled && running, "settingsEnabled": enabled, "running": running,
        "loggedIn": enabled && session.logged_in,
        "tunnelUrl": session.url.unwrap_or_default()
    });
    if enabled && session.needs_login {
        tailscale["needsLogin"] = json!(true);
    }
    let mut reply = response(
        StatusCode::OK,
        json!({
            "tunnel": tunnel,
            "tailscale": tailscale,
            "download": owned.progress()
        }),
    );
    reply.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
    Ok(reply)
}

#[cfg(unix)]
async fn executable(path: &Path) -> Result<bool, Response> {
    use std::os::unix::fs::PermissionsExt;
    match fs::metadata(path).await {
        Ok(meta) => Ok(meta.is_file() && meta.permissions().mode() & 0o111 != 0),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        _ => Err(unavailable()),
    }
}

#[cfg(not(unix))]
async fn executable(path: &Path) -> Result<bool, Response> {
    match fs::metadata(path).await {
        Ok(meta) => Ok(meta.is_file()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        _ => Err(unavailable()),
    }
}

async fn locate(name: &str) -> Result<Option<PathBuf>, Response> {
    let env_path = std::env::var_os("PATH").unwrap_or_default();
    let dirs = UNIX_BINS.iter().map(PathBuf::from);
    for path in dirs.chain(std::env::split_paths(&env_path).filter(|p| p.is_absolute())) {
        let candidate = path.join(name);
        if executable(&candidate).await? {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

#[cfg(not(windows))]
async fn tailscale_bin(root: &Path) -> Result<Option<PathBuf>, Response> {
    let local = root.join("bin/tailscale");
    if executable(&local).await? {
        return Ok(Some(local));
    }
    #[cfg(target_os = "macos")]
    {
        let app = Path::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
        if executable(app).await? { return Ok(Some(app.to_owned())); }
    }
    locate("tailscale").await
}

fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    cmd.env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SYSTEMROOT") {
        cmd.env("SYSTEMROOT", root);
    }
    cmd
}

#[cfg(any(unix, windows))]
fn tailscale_auth_url(status: &Value) -> Option<&str> {
    status["AuthURL"].as_str().filter(|url| {
        url.strip_prefix("https://login.tailscale.com/a/").is_some_and(|token| {
            (1..=256).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric())
        })
    })
}


#[cfg(any(unix, windows))]
fn funnel_consent(out: &[u8], err: &[u8], out_done: bool, err_done: bool) -> Option<String> {
    let streams = [String::from_utf8_lossy(out), String::from_utf8_lossy(err)];
    if !streams.iter().any(|s| s.contains("Funnel is not enabled")) { return None; }
    for (text, done) in streams.iter().zip([out_done, err_done]) {
        for url in text.split_ascii_whitespace() {
            if !done && text.ends_with(url) { continue; }
            let Some(node) = url.strip_prefix("https://login.tailscale.com/f/funnel?node=") else { continue };
            if (1..=256).contains(&node.len()) && node.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
                return Some(url.to_owned());
            }
        }
    }
    None
}

#[cfg(any(unix, windows))]
fn online(status: &Value) -> bool {
    status["BackendState"] == "Running" && status["Self"]["Online"] == true
}

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

#[cfg(windows)]
fn local_disk(letter: u8) -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn QueryDosDeviceW(name: *const u16, target: *mut u16, capacity: u32) -> u32;
    }

    let name = [u16::from(letter), u16::from(b':'), 0];
    let mut target = [0u16; 512];
    // SAFETY: name is NUL-terminated and capacity counts writable UTF-16 units.
    let len = unsafe { QueryDosDeviceW(name.as_ptr(), target.as_mut_ptr(), target.len() as u32) };
    if len == 0 {
        return false;
    }
    let current = target.split(|&unit| unit == 0).next().unwrap_or_default();
    String::from_utf16_lossy(current)
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(windows)]
fn local_directory(dir: &Path) -> Option<PathBuf> {
    use std::{os::windows::fs::MetadataExt, path::{Component, Prefix}};

    let mut parts = dir.components();
    let Component::Prefix(prefix) = parts.next()? else { return None };
    // SQLite may report a canonical Windows drive path with a verbatim prefix.
    let letter = match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
        _ => return None,
    };
    if parts.next() != Some(Component::RootDir) || !local_disk(letter) {
        return None;
    }
    let mut path = PathBuf::from(format!(r"{}:\", char::from(letter)));
    for part in parts {
        let Component::Normal(name) = part else { return None };
        let text = name.to_str()?;
        if text.contains([':', '/', '\\']) || text.ends_with(['.', ' ']) {
            return None;
        }
        path.push(name);
        let meta = std::fs::symlink_metadata(&path).ok()?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    let canonical = path.canonicalize().ok()?;
    if matches!(prefix.kind(), Prefix::VerbatimDisk(_)) && canonical != dir { return None; }
    Some(canonical)
}

#[cfg(windows)]
struct VerifiedExe {
    path: PathBuf,
    _locks: Vec<std::fs::File>,
}

#[cfg(windows)]
impl std::ops::Deref for VerifiedExe {
    type Target = Path;
    fn deref(&self) -> &Path { &self.path }
}

#[cfg(windows)]
fn tailscale_windows_pin() -> Option<String> {
    option_env!("TAILSCALE_WINDOWS_SHA256").map(str::to_owned)
        .or_else(|| std::env::var("TAILSCALE_WINDOWS_SHA256").ok())
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg(windows)]
async fn verified_exe(dirs: Vec<PathBuf>, name: &'static str, pin: Option<&str>) -> Option<VerifiedExe> {
    use sha2::{Digest, Sha256};
    use std::{io::Read, os::windows::fs::{MetadataExt, OpenOptionsExt}};
    const OPEN_REPARSE: u32 = 0x00200000;
    const BACKUP_SEMANTICS: u32 = 0x02000000;
    const SHARE_READ: u32 = 1;
    const SHARE_WRITE: u32 = 2;
    const MAX_EXE: u64 = 256 * 1024 * 1024;
    let pin = pin.filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit())).map(str::to_owned);
    timeout(PROBE_TIMEOUT, tokio::task::spawn_blocking(move || {
        dirs.into_iter().find_map(|dir| {
            let path = local_directory(&dir)?.join(name);
            let mut locks = Vec::new();
            // Hold every directory against renames and the verified image against writes through spawn.
            let mut parent = PathBuf::new();
            for part in path.parent()?.components() {
                parent.push(part.as_os_str());
                if !matches!(part, std::path::Component::Normal(_)) { continue; }
                let handle = std::fs::File::options().read(true).share_mode(SHARE_READ | SHARE_WRITE)
                    .custom_flags(OPEN_REPARSE | BACKUP_SEMANTICS).open(&parent).ok()?;
                let meta = handle.metadata().ok()?;
                if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return None; }
                locks.push(handle);
            }
            let mut image = std::fs::File::options().read(true).share_mode(SHARE_READ)
                .custom_flags(OPEN_REPARSE).open(&path).ok()?;
            let meta = image.metadata().ok()?;
            if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || !(OUTPUT_LIMIT..=MAX_EXE).contains(&meta.len()) { return None; }
            let mut hash = Sha256::new();
            let mut buf = [0u8; 65536];
            let mut magic = [0u8; 2];
            let mut seen = 0usize;
            loop {
                let n = image.read(&mut buf).ok()?;
                if n == 0 { break; }
                if seen < magic.len() {
                    let take = (magic.len() - seen).min(n);
                    magic[seen..seen + take].copy_from_slice(&buf[..take]);
                    seen += take;
                }
                hash.update(&buf[..n]);
            }
            if let Some(pin) = &pin {
                if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(pin) { return None; }
            } else if seen != magic.len() || &magic != b"MZ" {
                return None;
            }
            locks.push(image);
            Some(VerifiedExe { path, _locks: locks })
        })
    })).await.ok()?.ok()?
}

#[cfg(windows)]
fn windows_service_running() -> bool {
    use std::ffi::c_void;
    type Handle = *mut c_void;
    const SC_MANAGER_CONNECT: u32 = 1;
    const SERVICE_QUERY_STATUS: u32 = 4;
    const SERVICE_RUNNING: u32 = 4;
    #[repr(C)]
    #[derive(Default)]
    struct ServiceStatus {
        service_type: u32,
        current_state: u32,
        controls_accepted: u32,
        win32_exit_code: u32,
        service_specific_exit_code: u32,
        check_point: u32,
        wait_hint: u32,
    }
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenSCManagerW(machine: *const u16, database: *const u16, access: u32) -> Handle;
        fn OpenServiceW(manager: Handle, name: *const u16, access: u32) -> Handle;
        fn QueryServiceStatus(service: Handle, status: *mut ServiceStatus) -> i32;
        fn CloseServiceHandle(handle: Handle) -> i32;
    }
    let name: Vec<u16> = "Tailscale\0".encode_utf16().collect();
    let mut status = ServiceStatus::default();
    // SAFETY: local SCM only, NUL-terminated name, live status buffer and single-close handles.
    unsafe {
        let manager = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() { return false; }
        let service = OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS);
        CloseServiceHandle(manager);
        if service.is_null() { return false; }
        let queried = QueryServiceStatus(service, &mut status);
        CloseServiceHandle(service);
        queried != 0 && status.current_state == SERVICE_RUNNING
    }
}

#[cfg(windows)]
async fn windows_status(_root: &Path) -> Snapshot {
    static PROBE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let Ok(Ok(permit)) = timeout(PROBE_TIMEOUT, PROBE.acquire()).await else {
        return Snapshot::default();
    };
    let Ok(Ok((true, _permit))) = timeout(PROBE_TIMEOUT, tokio::task::spawn_blocking(move || {
        (windows_service_running(), permit)
    })).await else { return Snapshot::default() };
    let service = Snapshot { daemon: true, ..Default::default() };
    let Some(bin) = verified_exe(
        vec![PathBuf::from(r"C:\Program Files\Tailscale")],
        "tailscale.exe", tailscale_windows_pin().as_deref(),
    ).await else { return service };
    timeout(PROBE_TIMEOUT, async {
        let mut child = command(&bin).current_dir(bin.parent()?).args(["status", "--json"])
            .stdout(Stdio::piped()).spawn().ok()?;
        let mut bytes = Vec::new();
        child.stdout.take()?.take(OUTPUT_LIMIT + 1).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() as u64 > OUTPUT_LIMIT || !child.wait().await.ok()?.success() { return None; }
        let status: Value = serde_json::from_slice(&bytes).ok()?;
        Some(Snapshot {
            daemon: true,
            logged_in: online(&status),
            ..Default::default()
        })
    }).await.ok().flatten().unwrap_or(service)
}

async fn tailscale_check(
    State(pool): State<SqlitePool>,
    #[cfg(any(unix, windows))] manager: Option<Extension<tailscale::Shared>>,
) -> Result<Response, Response> {
    let (_, root) = context(&pool).await?;
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let brew = cfg!(target_os = "macos") && locate("brew").await?.is_some();
    #[cfg(any(unix, windows))]
    let session = match manager {
        Some(Extension(m)) => m.snapshot(false).await,
        None => Snapshot::default(),
    };
    #[cfg(windows)]
    let system = windows_status(&root).await;
    #[cfg(not(any(unix, windows)))]
    let session = Snapshot::default();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let system = tailscale::system_status().await;
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let system = Snapshot::default();
    let daemon_running = session.daemon || system.daemon;
    let custom_daemon = cfg!(unix) && session.daemon;
    let logged_in = if session.daemon { session.logged_in } else { system.logged_in };
    #[cfg(target_os = "linux")]
    let installed = session.daemon || system.daemon || tailscale::installed(&root).await;
    #[cfg(not(any(target_os = "linux", windows)))]
    let installed = session.daemon || system.daemon || tailscale_bin(&root).await?.is_some();
    #[cfg(windows)]
    let installed = session.daemon || verified_exe(
        vec![PathBuf::from(r"C:\Program Files\Tailscale")],
        "tailscale.exe", tailscale_windows_pin().as_deref(),
    ).await.is_some();
    Ok(response(
        StatusCode::OK,
        json!({
            "installed": installed, "platform": platform, "brewAvailable": brew,
            "loggedIn": logged_in, "daemonRunning": daemon_running,
            "customDaemonRunning": custom_daemon, "systemDaemonRunning": system.daemon,
            "hasCachedPassword": false
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::ingress;
    use axum::{body::Body, http::{Request, StatusCode}};
    use std::{env, process::Command};
    use tower::ServiceExt;

    pub(super) fn isolated_home() -> Option<std::path::PathBuf> {
        const CHILD: &str = "TUNNEL_TEST_CHILD";
        let test = std::thread::current();
        let name = test.name().unwrap();
        if let Some(marker) = env::var_os(CHILD) {
            assert_eq!(marker.to_str(), Some(name));
            for (key, _) in env::vars_os() {
                // CoreFoundation initializes this locale hint even after env_clear().
                #[cfg(target_os = "macos")]
                if key == "__CF_USER_TEXT_ENCODING" { continue; }
                assert!(matches!(key.to_str(), Some(CHILD | "HOME" | "USERPROFILE" | "DATA_DIR" | "SYSTEMROOT")),
                    "Unexpected variable in isolated tunnel test: {key:?}");
            }
            let home = env::current_dir().unwrap().canonicalize().unwrap();
            for key in ["HOME", "USERPROFILE", "DATA_DIR"] {
                assert_eq!(env::var_os(key).as_deref(), Some(home.as_os_str()));
            }
            assert!(env::var_os("JWT_SECRET").is_none());
            assert!(home.read_dir().unwrap().next().is_none());
            return Some(home);
        }

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let mut child = Command::new(env::current_exe().unwrap());
        child.arg("--exact").arg(name)
            .current_dir(&home)
            .env_clear()
            .env(CHILD, name)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("DATA_DIR", &home);
        #[cfg(windows)]
        child.env("SYSTEMROOT", env::var_os("SYSTEMROOT").unwrap());
        assert!(child.status().unwrap().success());
        None
    }

    #[tokio::test]
    async fn status_hides_stale_tailscale_url_without_controller() {
        use serde_json::{Value, json};

        let Some(home) = isolated_home() else { return };
        let pool = crate::db::open(&home).await.unwrap();
        let stale_url = "https://old.example.ts.net";
        crate::db::update_settings(
            &pool,
            &json!({"tailscaleEnabled": true, "tailscaleUrl": stale_url}),
        ).await.unwrap();
        let settings = crate::db::get_settings(&pool).await.unwrap();
        assert_eq!(settings["tailscaleEnabled"], true);
        assert_eq!(settings["tailscaleUrl"], stale_url);

        let request = Request::get("/api/tunnel/status").body(Body::empty()).unwrap();
        let response = super::router().with_state(pool.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), super::STATE_LIMIT as usize).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["tailscale"], json!({
            "enabled": false, "settingsEnabled": false, "running": false,
            "loggedIn": false, "tunnelUrl": ""
        }));
        assert!(!body.to_string().contains(stale_url));
        pool.close().await;
    }

    #[tokio::test]
    async fn tailscale_controls_reject_invalid_origin_or_missing_session_before_start() {
        use crate::lib::auth::{AuthState, SESSION_COOKIE};
        use axum::{Router, extract::ConnectInfo};
        use std::net::{Ipv4Addr, SocketAddr};
        use tokio::net::TcpListener;
        use tokio_util::sync::CancellationToken;

        let Some(home) = isolated_home() else { return };
        let pool = crate::db::open(&home).await.unwrap();
        let auth = AuthState::new(pool.clone(), &home).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let mut tasks = Vec::new();
        let app = super::attach(Router::new(), &auth, &listener, shutdown.clone(), &mut tasks);
        let expected = if cfg!(unix) {
            StatusCode::FORBIDDEN
        } else {
            StatusCode::NOT_FOUND
        };
        for uri in [
            "/api/tunnel/tailscale-install",
            "/api/tunnel/tailscale-enable",
            "/api/tunnel/tailscale-disable",
        ] {
            for (origin, session) in [
                (format!("http://localhost:{}", addr.port()), Some(cookie.as_str())),
                (format!("http://{addr}"), None),
                #[cfg(not(unix))]
                (format!("http://{addr}"), Some(cookie.as_str())),
            ] {
                let mut request = Request::post(uri)
                    .extension(ConnectInfo::<SocketAddr>(addr))
                    .header("host", addr.to_string())
                    .header("origin", origin);
                if let Some(value) = session {
                    request = request.header("cookie", value);
                }
                let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
                assert_eq!(response.status(), expected, "POST {uri}, session={}", session.is_some());
                #[cfg(unix)]
                {
                    let bytes = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
                    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    let error = if session.is_some() {
                        "Direct admin session required"
                    } else {
                        "Local only: CLI token required"
                    };
                    assert_eq!(body["error"], error);
                }
            }
        }
        shutdown.cancel();
        for task in tasks {
            task.await.unwrap();
        }
    }

    #[test]
    fn ingress_only_exposes_health_and_authenticated_models() {
        let Some(home) = isolated_home() else { return };
        let home = home.as_path();

        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let pool = crate::db::open(home).await.unwrap();
                sqlx::query("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('ingress','active',1,CURRENT_TIMESTAMP)")
                    .execute(&pool).await.unwrap();
                let app = ingress(pool.clone());
                for (uri, key, expected) in [
                    ("/api/health", None, StatusCode::OK),
                    ("/v1/models", None, StatusCode::UNAUTHORIZED),
                    ("/api/v1/models", Some("wrong"), StatusCode::UNAUTHORIZED),
                    ("/v1/models", Some("active"), StatusCode::OK),
                    ("/api/v1/models", Some("active"), StatusCode::OK),
                    ("/dashboard", Some("active"), StatusCode::NOT_FOUND),
                    ("/api/settings", Some("active"), StatusCode::NOT_FOUND),
                    ("/api/keys", Some("active"), StatusCode::NOT_FOUND),
                    ("/api/tunnel/status", Some("active"), StatusCode::NOT_FOUND),
                    ("/v1/models/a/b", None, StatusCode::NOT_FOUND),
                ] {
                    let mut request = Request::get(uri);
                    if let Some(key) = key {
                        request = request.header("authorization", format!("Bearer {key}"));
                    }
                    let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
                    assert_eq!(response.status(), expected, "GET {uri}");
                }
                pool.close().await;
            });
    }
}
