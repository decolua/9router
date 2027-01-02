mod assets;
pub mod auth;
mod cli_tools;
mod codex_import;
mod dashboard;
#[path = "translator/console.rs"]
mod console;
pub use console::init_console;
pub mod health;
mod init;
mod keys;
pub mod oauth;
mod pricing;
mod proxy_pools;
mod settings;
mod tunnel;
pub(crate) mod usage;
mod version;
pub use version::update_requested;

use crate::{lib::auth::AuthState, proxy, sse};
use assets::{failure, response};
use axum::{Router, middleware};

pub(crate) fn implicit_options<S>(
    route: axum::routing::MethodRouter<S>,
    methods: &[&str],
) -> axum::routing::MethodRouter<S>
where
    S: Clone + Send + Sync + 'static,
{
    use axum::http::{HeaderValue, StatusCode, header};

    let mut allow = Vec::new();
    for method in methods {
        let name = method.to_ascii_uppercase();
        if !allow.contains(&name) {
            allow.push(name);
        }
        if *method == "get" && !allow.iter().any(|m| m == "HEAD") {
            allow.push("HEAD".into());
        }
    }
    // Preserve Axum's original 405 Allow before registering OPTIONS.
    let original = HeaderValue::from_str(&allow.join(",")).expect("valid HTTP methods");
    allow.push("OPTIONS".into());
    allow.sort_unstable();
    let allow = HeaderValue::from_str(&allow.join(", ")).expect("valid HTTP methods");
    route
        .options(move || async move { (StatusCode::NO_CONTENT, [(header::ALLOW, allow)]) })
        .fallback(move || async move {
            (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, original)])
        })
}

macro_rules! auto_options {
    ($first:ident($handler:expr) $(.$method:ident($other:expr))*) => {
        $crate::api::implicit_options(
            axum::routing::MethodRouter::new().$first($handler)$(.$method($other))*,
            &[stringify!($first) $(, stringify!($method))*],
        )
    };
}
pub(crate) use auto_options;

#[derive(Clone, Copy)]
struct BoundPort(u16);

#[derive(Clone, Copy)]
struct BoundAddress(std::net::SocketAddr);

pub struct ServerTasks {
    pub oauth: tokio::task::JoinHandle<()>,
    pub auto_ping: Option<tokio::task::JoinHandle<()>>,
    pub other: Vec<tokio::task::JoinHandle<()>>,
}

impl ServerTasks {
    fn into_handles(self) -> Vec<tokio::task::JoinHandle<()>> {
        std::iter::once(self.oauth)
            .chain(self.auto_ping)
            .chain(self.other)
            .collect()
    }
}

pub fn listener_router(
    state: &AuthState,
    listener: &tokio::net::TcpListener,
    shutdown: tokio_util::sync::CancellationToken,
) -> std::io::Result<(Router, Vec<tokio::task::JoinHandle<()>>)> {
    let (app, tasks) = listener_router_with_tasks(state, listener, shutdown)?;
    Ok((app, tasks.into_handles()))
}

pub fn listener_router_with_tasks(
    state: &AuthState,
    listener: &tokio::net::TcpListener,
    shutdown: tokio_util::sync::CancellationToken,
) -> std::io::Result<(Router, ServerTasks)> {
    let addr = listener.local_addr()?;
    let port = addr.port();
    let (app, mut tasks) = state.server_router_with_tasks(shutdown.clone(), port);
    let app = app
        .layer(axum::Extension(BoundPort(port)))
        .layer(axum::Extension(BoundAddress(addr)));
    let app = tunnel::attach(app, state, listener, shutdown, &mut tasks.other);
    Ok((app, tasks))
}

// Chat emits its own summary. Only log fixed service routes, never the request URI.
pub async fn log_http_request(
    request: axum::extract::Request,
    next: middleware::Next,
) -> axum::response::Response {
    use std::io::{IsTerminal, Write};

    if let Some(path) = service_path(&request) {
        let color = std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none_or(|v| v.is_empty());
        let (start, end) = if color { ("\x1b[36m", "\x1b[0m") } else { ("", "") };
        let time = chrono::Local::now();
        let _ = writeln!(std::io::stdout(), "{start}[{}] \u{1f4e5} POST {path}{end}", time.format("%H:%M:%S"));
    }
    next.run(request).await
}

fn service_path(request: &axum::extract::Request) -> Option<&str> {
    if request.method() != axum::http::Method::POST {
        return None;
    }
    let path = request.extensions().get::<axum::extract::MatchedPath>()?.as_str();
    let path = path.strip_prefix("/api")
        .or_else(|| path.strip_prefix("/v1").filter(|p| p.starts_with("/v1/")))
        .unwrap_or(path);
    matches!(path, "/v1/embeddings" | "/v1/search" | "/v1/web/fetch" | "/v1/audio/speech"
        | "/v1/audio/transcriptions" | "/v1/systemone" | "/systemone"
        | "/v1/images/generations" | "/v1/videos").then_some(path)
}

pub fn router(state: AuthState) -> Router {
    let worker = std::sync::Arc::new(std::sync::OnceLock::new());
    routes(state.clone()).layer(middleware::from_fn(
        move |request: axum::extract::Request, next: middleware::Next| {
            let worker = worker.clone();
            worker.get_or_init(|| {
                let stop = tokio_util::sync::CancellationToken::new();
                drop(state.start_oauth_worker(stop.clone()));
                stop.drop_guard()
            });
            async move {
                // Keep the worker alive even when oneshot consumes the last router.
                let _worker = worker;
                next.run(request).await
            }
        },
    ))
}

// Exercise the installed routes without starting listeners, OAuth workers or scheduled jobs.
pub async fn update_probe(state: AuthState) -> std::io::Result<()> {
    use tower::ServiceExt;
    use axum::{body::{Body, to_bytes}, http::{Request, StatusCode}};
    let request = Request::builder().uri("/api/health").body(Body::empty())
        .map_err(std::io::Error::other)?;
    let app = routes(state);
    let response = app.clone().oneshot(request).await.unwrap_or_else(|never| match never {});
    if response.status() != StatusCode::OK { return Err(std::io::Error::other("Health route unavailable")); }
    let bytes = to_bytes(response.into_body(), 1024).await.map_err(std::io::Error::other)?;
    let health: serde_json::Value = serde_json::from_slice(&bytes).map_err(std::io::Error::other)?;
    if health["ok"] != true { return Err(std::io::Error::other("Invalid health response")); }
    let login = Request::builder().uri("/login").header("accept", "text/html").body(Body::empty())
        .map_err(std::io::Error::other)?;
    let response = app.oneshot(login).await.unwrap_or_else(|never| match never {});
    if response.status() != StatusCode::OK || !response.headers().get("content-type")
        .and_then(|v| v.to_str().ok()).is_some_and(|value| value.starts_with("text/html"))
        || to_bytes(response.into_body(), 4 * 1024 * 1024).await.map_err(std::io::Error::other)?.is_empty()
    { return Err(std::io::Error::other("Dashboard entry unavailable")); }
    Ok(())
}

fn routes(state: AuthState) -> Router {
    health::router()
        .merge(init::router())
        .merge(version::router().layer(axum::Extension(state.clone())))
        .merge(sse::router().layer(axum::Extension(state.clone())))
        .merge(cli_tools::router().layer(axum::Extension(state.clone())))
        .merge(dashboard::router().layer(axum::Extension(state.clone())))
        .merge(keys::router().layer(axum::Extension(state.clone())))
        .merge(pricing::router())
        .merge(proxy_pools::router().layer(axum::Extension(state.clone())))
        .merge(tunnel::router())
        .with_state(state.pool.clone())
        .merge(
            auth::router()
                .merge(oauth::router())
                .merge(codex_import::router())
                .with_state(state.clone()),
        )
        .layer(middleware::from_fn_with_state(state.clone(),oauth::resolve_import))
        .layer(axum::Extension(oauth::LocalImports::default()))
        .layer(middleware::from_fn(console::service_request))
        .layer(axum::Extension(console::Logs::server()))
        .layer(middleware::from_fn_with_state(state, proxy::guard))
        .layer(middleware::from_fn(console::connection_log))
}


pub(crate) fn media_upload_limit() -> usize {
    const MIB: usize = 1024 * 1024;
    const DEFAULT: usize = 128 * MIB;
    static LIMIT: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *LIMIT.get_or_init(|| {
        let Ok(raw) = std::env::var("NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE") else { return DEFAULT };
        let value = raw.trim().to_ascii_lowercase();
        let (amount, unit) = [("gb", 1024 * MIB), ("mb", MIB), ("kb", 1024), ("b", 1)]
            .into_iter().find_map(|(suffix, unit)| value.strip_suffix(suffix).map(|n| (n.trim(), unit)))
            .unwrap_or((&value, 1));
        let Ok(n) = amount.parse::<f64>() else { return DEFAULT };
        let bytes = n * unit as f64;
        if bytes >= 1.0 && bytes < isize::MAX as f64 { bytes as usize } else { DEFAULT }
    })
}
