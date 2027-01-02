use super::{middleware, response, service_path};
use axum::response::{Sse, sse::Event};
use axum::{
    Extension,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::sync::OnceLock;
use std::{collections::VecDeque, convert::Infallible, time::Duration};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tracing::{
    Event as TraceEvent, Level, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{Layer, filter::LevelFilter, layer::Context, prelude::*};

const LIMIT: usize = 200;

#[derive(Default)]
struct Buffer {
    lines: VecDeque<Value>,
    revision: u64,
    generation: u64,
}

#[derive(Clone)]
pub(super) struct Logs(watch::Sender<Buffer>);

impl Default for Logs {
    fn default() -> Self {
        Self(watch::channel(Buffer::default()).0)
    }
}

static SERVER_LOGS: OnceLock<Logs> = OnceLock::new();

pub fn init_console(terminal: bool) {
    let logs = SERVER_LOGS.get_or_init(Logs::default).clone();
    tracing_subscriber::registry()
        .with(LevelFilter::INFO)
        .with(
            logs.with_filter(tracing_subscriber::filter::filter_fn(|meta| {
                // Only these call sites emit catalog literals, counters and fixed reasons.
                let file = meta.file().unwrap_or_default();
                match meta.target() {
                    "CHAT" => file.ends_with("chat_core.rs") || file.ends_with("chat.rs"),
                    "AUTH" | "FALLBACK" => file.ends_with("chat.rs"),
                    "CONNECT" => file.ends_with("console.rs") || file.ends_with("oauth/mod.rs") || file.ends_with("providers/mod.rs") || file.ends_with("oauth/antigravity.rs"),
                    "OAUTH" => file.ends_with("oauth/device.rs") || file.ends_with("device/opendesign_go.rs"),
                    _ => false,
                }
            })),
        )
        .with(terminal.then(tracing_subscriber::fmt::layer))
        .init();
}

struct Message(String);

impl Visit for Message {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

impl<S: Subscriber> Layer<S> for Logs {
    fn on_event(&self, event: &TraceEvent<'_>, _: Context<'_, S>) {
        let mut message = Message(String::new());
        event.record(&mut message);
        let level = match *event.metadata().level() {
            Level::ERROR => "error",
            Level::WARN => "warn",
            _ => "info",
        };
        self.append(event.metadata().target(), level, &message.0);
    }
}

impl Logs {
    pub(super) fn server() -> Self {
        SERVER_LOGS.get().cloned().unwrap_or_default()
    }

    pub(super) fn record(&self, operation: &'static str, status: StatusCode) {
        self.status("Translator", operation, status);
    }

    fn status(&self, context: &str, operation: &str, status: StatusCode) {
        let level = if status.is_success() { "log" } else { "error" };
        self.append(context, level, &format!("{operation} {}", status.as_u16()));
    }

    fn append(&self, context: &str, level: &str, message: &str) {
        const MAX_BYTES: usize = 512;
        if message.is_empty()
            || message.len() > MAX_BYTES
            || message.chars().any(char::is_control)
            || message.contains("://")
        {
            return;
        }
        let time = chrono::Local::now();
        let line = format!("[{}] [{context}] {message}", time.format("%H:%M:%S"));
        let entry = json!({"line":line, "level":level});
        self.0.send_modify(|state| {
            if state.lines.len() == LIMIT {
                state.lines.pop_front();
            }
            state.revision += 1;
            state.lines.push_back(entry);
        });
    }
}

fn connection_step(path: &str, method: &str) -> Option<(&'static str, &'static str)> {
    if method == "OPTIONS" { return None; }
    match path {
        "/callback/local" | "/callback/claude" => return Some(("oauth", "callback")),
        "/api/providers" if method == "POST" => return Some(("provider", "create")),
        "/api/providers/validate" => return Some(("provider", "validate")),
        "/api/providers/web-login" if method != "GET" => return Some(("provider", "web-login")),
        _ => (),
    }
    if let Some(rest) = path.strip_prefix("/api/providers/") {
        return match (method, rest.split_once('/')) {
            ("POST", Some((_, "test"))) => Some(("provider", "test")),
            ("POST", Some((_, "test-models"))) => Some(("provider", "test-models")),
            ("PUT", None) => Some(("provider", "update")),
            _ => None,
        };
    }
    let (id, action) = path.strip_prefix("/api/oauth/")?.split_once('/')?;
    let provider = crate::open_sse::providers::lookup(id).map_or("oauth", |p| p.id);
    let step = match action {
        "authorize" => "authorize", "device-code" => "device-code", "exchange" => "exchange",
        "poll" | "poll-callback" | "poll-status" | "login/status" => "poll",
        "start-proxy" => "start-proxy", "stop-proxy" => "stop-proxy",
        "cancel-callback" => "cancel", "social-exchange" => "social-exchange",
        "social-authorize" => "social-authorize", "bulk-import" => "bulk-import",
        "import" | "auto-import" | "import-token" => "import", _ => "connection",
    };
    Some((provider, step))
}

pub(super) async fn connection_log(request: axum::extract::Request, next: middleware::Next) -> Response {
    let Some((provider, step)) = connection_step(request.uri().path(), request.method().as_str()) else {
        return next.run(request).await;
    };
    let start = std::time::Instant::now();
    if step != "poll" { tracing::info!(target: "CONNECT", "{provider} {step} started"); }
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let ms = start.elapsed().as_millis();
    if !response.status().is_success() {
        tracing::warn!(target: "CONNECT", "{provider} {step} HTTP {status} in {ms}ms");
    } else if step != "poll" {
        tracing::info!(target: "CONNECT", "{provider} {step} HTTP {status} in {ms}ms");
    }
    response
}

pub(super) async fn service_request(
    Extension(logs): Extension<Logs>,
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    let operation = service_path(&request).map(|path| format!("POST {path}"));
    let response = next.run(request).await;
    if let Some(operation) = operation {
        logs.status("HTTP", &operation, response.status());
    }
    response
}

pub(super) async fn list(Extension(logs): Extension<Logs>) -> Response {
    response(
        StatusCode::OK,
        json!({"success":true,"logs":logs.0.borrow().lines}),
    )
}

pub(super) async fn clear(Extension(logs): Extension<Logs>) -> Response {
    logs.0.send_modify(|state| {
        state.lines.clear();
        state.generation += 1;
    });
    response(StatusCode::OK, json!({"success":true}))
}

pub(super) async fn stream(
    Extension(logs): Extension<Logs>,
    stop: Option<Extension<CancellationToken>>,
) -> Response {
    let mut rx = logs.0.subscribe();
    let events = async_stream::stream! {
        let mut previous: Option<(u64, u64)> = None;
        loop {
            let (clear, message) = {
                let state = rx.borrow_and_update();
                let changed = previous.is_some_and(|(generation, _)| generation != state.generation);
                let count = previous.map(|(_, revision)| (state.revision - revision) as usize);
                previous = Some((state.generation, state.revision));
                let message = match count {
                    _ if changed && state.lines.is_empty() => None,
                    Some(n) if !changed && n <= state.lines.len() => {
                        let lines: Vec<_> = state.lines.iter().skip(state.lines.len() - n).collect();
                        Some(json!({"type":"lines","lines":lines}))
                    }
                    _ => Some(json!({"type":"init","logs":state.lines})),
                };
                (changed, message)
            };
            if clear {
                yield Ok::<_, Infallible>(Event::default().data(r#"{"type":"clear"}"#));
            }
            if let Some(message) = message {
                yield Ok(Event::default().data(message.to_string()));
            }
            if rx.changed().await.is_err() { break; }
        }
    };
    let stop = stop.map(|token| token.0).unwrap_or_default();
    let events = events.take_until(stop.cancelled_owned());
    let keepalive = axum::response::sse::KeepAlive::new()
        .interval(Duration::from_secs(25))
        .text("ping");
    (
        [
            ("cache-control", "no-store, no-transform"),
            ("x-accel-buffering", "no"),
        ],
        Sse::new(events).keep_alive(keepalive),
    )
        .into_response()
}
