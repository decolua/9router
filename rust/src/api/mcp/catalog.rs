use super::{VERSION, failure};
use crate::{
    api::auto_options,
    lib::auth::SESSION_COOKIE,
    proxy::{Peer, VerifiedCli},
};
use axum::{
    Extension, Router,
    body::Bytes,
    extract::{Path, RawQuery},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response, Sse, sse::Event},
};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const PLUGIN: &str = "browsermcp";
use super::super::super::cli_tools::BROWSER_TOOLS as TOOLS;
const MAX_SESSIONS: usize = 64;
const QUEUE: usize = 16;
const IDLE: Duration = Duration::from_secs(900);
const MAX_ID_BYTES: usize = 1024;
const MAX_LISTED_ITEMS: usize = 256;

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    New,
    Initializing,
    AwaitingNotification,
    Ready,
}

struct Frame {
    body: Value,
    initializes: bool,
}

#[derive(PartialEq)]
struct Owner {
    ip: std::net::IpAddr,
    cli: bool,
    cookie: Option<[u8; 32]>,
}

impl Owner {
    // The guard has already checked access and stripped the CLI credential.
    fn bind(peer: Peer, cli: bool, headers: &HeaderMap) -> Option<Self> {
        if !cli && !peer.local {
            return None;
        }
        let mut cookie = None;
        for header in headers.get_all(header::COOKIE).iter() {
            for field in header.to_str().ok()?.split(';') {
                let Some((SESSION_COOKIE, token)) = field.trim().split_once('=') else {
                    continue;
                };
                if cookie.is_some() {
                    return None;
                }
                cookie = Some(digest(&SHA256, token.as_bytes()).as_ref().try_into().ok()?);
            }
        }
        Some(Self {
            ip: peer.client_ip?,
            cli,
            cookie,
        })
    }
}

const BRIDGE_TIMEOUT: Duration = Duration::from_secs(60);
type Bridge = tokio::sync::mpsc::Sender<Value>;

// Only a verified local CLI may activate the administrator-selected preset.
fn bridge(owner: &Owner, peer: Peer, registration: &Registration, stop: CancellationToken, cancel: Arc<Notify>) -> Option<Bridge> {
    if !owner.cli || !peer.local || peer.via_proxy || !peer.socket.is_some_and(|ip| ip.is_loopback()) {
        return None;
    }
    let path = super::super::super::cli_tools::browser_bridge_path()?;
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Value>(QUEUE);
    let sid = registration.sid.clone();
    let sessions = Arc::downgrade(&registration.sessions);
    let wake = registration.wake.clone();
    tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use std::process::Stdio;
        let work = async {
            let first = rx.recv().await?;
            let mut cmd = tokio::process::Command::new(&path);
            cmd.env_clear().current_dir(path.parent()?).kill_on_drop(true)
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            #[cfg(windows)]
            cmd.env("SystemRoot", std::env::var_os("SystemRoot")?);
            let mut child = cmd.spawn().ok()?;
            let mut writer = child.stdin.take()?;
            let mut reader = BufReader::new(child.stdout.take()?);
            let mut pending = Some(first);
            while !stop.is_cancelled() {
                let request = match pending.take() { Some(v) => v, None => rx.recv().await? };
                if let Some(id) = request.get("id") {
                    let sessions = sessions.upgrade()?;
                    let mut active = sessions.lock().ok()?;
                    let session = active.get_mut(&sid)?;
                    if !Arc::ptr_eq(&session.wake, &wake) || session.expired() { return None; }
                    if session.take_cancelled(id) {
                        session.pending_ids.retain(|pending| pending != id);
                        continue;
                    }
                    // An earlier queued list request may have replaced the catalog.
                    if !session.listed(&request) {
                        session.pending_ids.retain(|pending| pending != id);
                        let reply = rpc_error(id, -32602, "Item no longer listed");
                        if session.enqueue(reply, false).status() != StatusCode::ACCEPTED { return None; }
                        continue;
                    }
                }
                let exchange = async {
                    let mut bytes = serde_json::to_vec(&request).ok()?;
                    bytes.push(b'\n');
                    writer.write_all(&bytes).await.ok()?;
                    writer.flush().await.ok()?;
                    if request.get("id").is_none() { return Some(()); }
                    let mut notified = false;
                    loop {
                        let mut line = Vec::new();
                        {
                        let mut bounded = (&mut reader).take(super::MAX_BYTES as u64 + 1);
                        let read = bounded.read_until(b'\n', &mut line);
                        tokio::pin!(read);
                        loop {
                            tokio::select! {
                                result = &mut read => { result.ok()?; break; }
                                _ = cancel.notified(), if !notified => {
                                    let requested = {
                                        let sessions = sessions.upgrade()?;
                                        let active = sessions.lock().ok()?;
                                        let session = active.get(&sid)?;
                                        if !Arc::ptr_eq(&session.wake, &wake) || session.expired() { return None; }
                                        session.cancelled_ids.contains(&request["id"])
                                    };
                                    if requested {
                                        let frame = json!({"jsonrpc":"2.0", "method":"notifications/cancelled",
                                            "params":{"requestId":request["id"]}});
                                        let mut bytes = serde_json::to_vec(&frame).ok()?;
                                        bytes.push(b'\n');
                                        writer.write_all(&bytes).await.ok()?;
                                        writer.flush().await.ok()?;
                                        notified = true;
                                    }
                                }
                            }
                        }
                        }
                        if line.len() > super::MAX_BYTES || !line.ends_with(b"\n") { return None; }
                        let mut reply = super::parse_json(&line).ok()?;
                        if reply["jsonrpc"] != "2.0" { return None; }
                        if reply.get("id").is_none() && reply["method"].is_string() {
                            let token = &request["params"]["_meta"]["progressToken"];
                            let params = &reply["params"];
                            if reply["method"] != "notifications/progress" || token.is_null()
                                || params["progressToken"] != *token || !params["progress"].is_number()
                                || !params.get("total").is_none_or(Value::is_number)
                                || !params.get("message").is_none_or(Value::is_string)
                                || reply.get("result").is_some() || reply.get("error").is_some()
                            { continue; }
                            let sessions = sessions.upgrade()?;
                            let mut active = sessions.lock().ok()?;
                            let session = active.get_mut(&sid)?;
                            if !Arc::ptr_eq(&session.wake, &wake) || session.expired() { return None; }
                            // Progress is optional; reserve space for every pending response.
                            if session.phase == Phase::Ready && !session.cancelled_ids.contains(&request["id"])
                                && session.queue.len() + session.pending_ids.len() < QUEUE {
                                let _ = session.enqueue(reply, false);
                            }
                            continue;
                        }
                        if reply["id"] != request["id"] || reply.get("method").is_some()
                            || reply.get("result").is_some() == reply.get("error").is_some() { return None; }
                        if request["method"] == "tools/list" && reply.get("result").is_some() {
                            reply["result"]["tools"].as_array_mut()?.retain(|t| {
                                t["name"].as_str().is_some_and(|name| TOOLS.contains(&name))
                            });
                        }
                        let sessions = sessions.upgrade()?;
                        let mut active = sessions.lock().ok()?;
                        let session = active.get_mut(&sid)?;
                        if !Arc::ptr_eq(&session.wake, &wake) || session.expired() { return None; }
                        session.pending_ids.retain(|id| *id != request["id"]);
                        if session.take_cancelled(&request["id"]) { return Some(()); }
                        if let Some(result) = reply.get("result")
                            && !session.remember_list(&request, result) {
                            reply = rpc_error(&request["id"], -32603, "Invalid or oversized plugin catalog");
                        }
                        let init = request["method"] == "initialize";
                        if init && reply.get("error").is_some() { session.phase = Phase::New; }
                        let initializes = init && reply.get("result").is_some();
                        return (session.enqueue(reply, initializes).status() == StatusCode::ACCEPTED).then_some(());
                    }
                };
                tokio::time::timeout(BRIDGE_TIMEOUT, exchange).await.ok()??;
            }
            Some(())
        };
        tokio::select! { _ = stop.cancelled() => (), _ = work => stop.cancel() }
    });
    Some(tx)
}

struct Session {
    bridge: Option<Bridge>,
    pending_ids: Vec<Value>,
    resources: std::collections::HashSet<String>,
    prompts: std::collections::HashSet<String>,
    cancelled_ids: Vec<Value>,
    cancel: Arc<Notify>,
    plugin: String,
    owner: Owner,
    expires: Instant,
    phase: Phase,
    queue: VecDeque<Frame>,
    wake: Arc<Notify>,
    stop: CancellationToken,
}

type Sessions = Arc<Mutex<HashMap<String, Session>>>;

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

// The response body owns registration even if the stream is never polled.
struct Registration {
    sessions: Sessions,
    sid: String,
    wake: Arc<Notify>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut active) = self.sessions.lock() {
            if active
                .get(&self.sid)
                .is_some_and(|s| Arc::ptr_eq(&s.wake, &self.wake))
            {
                active.remove(&self.sid);
            }
        }
    }
}

impl Registration {
    // A backpressured response may never poll its own idle timer or shutdown signal.
    fn watch(&self, stop: CancellationToken) {
        let sessions = Arc::downgrade(&self.sessions);
        let sid = self.sid.clone();
        let wake = self.wake.clone();
        tokio::spawn(async move {
            loop {
                let expires = {
                    let Some(sessions) = sessions.upgrade() else {
                        return;
                    };
                    let Ok(mut active) = sessions.lock() else {
                        return;
                    };
                    let Some(session) = active.get(&sid) else {
                        return;
                    };
                    if !Arc::ptr_eq(&session.wake, &wake) {
                        return;
                    }
                    if session.expired() {
                        active.remove(&sid);
                        return;
                    }
                    session.expires
                };
                tokio::select! {
                    _ = stop.cancelled() => {},
                    _ = tokio::time::sleep_until(expires) => {},
                }
            }
        });
    }

    async fn next(&self) -> Option<Value> {
        loop {
            {
                let mut active = self.sessions.lock().ok()?;
                let session = active.get_mut(&self.sid)?;
                if !Arc::ptr_eq(&session.wake, &self.wake) || session.expired() {
                    return None;
                }
                if let Some(frame) = session.queue.pop_front() {
                    session.expires = Instant::now() + IDLE;
                    if frame.initializes {
                        session.phase = Phase::AwaitingNotification;
                    }
                    return Some(frame.body);
                }
            }
            self.wake.notified().await;
        }
    }
}

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/mcp/{plugin}/sse", auto_options!(get(sse)))
        .route("/api/mcp/{plugin}/message", auto_options!(post(message)))
        .layer(Extension(Sessions::default()))
}

async fn sse(
    Path(plugin): Path<String>,
    Extension(sessions): Extension<Sessions>,
    Extension(peer): Extension<Peer>,
    cli: Option<Extension<VerifiedCli>>,
    cowork: Option<Extension<crate::proxy::BrowserBridge>>,
    headers: HeaderMap,
    stop: Option<Extension<CancellationToken>>,
) -> Response {
    let stop = stop
        .map(|Extension(token)| token.child_token())
        .unwrap_or_default();
    if plugin != PLUGIN {
        return (StatusCode::NOT_FOUND, format!("Unknown plugin: {plugin}")).into_response();
    }
    let Some(owner) = Owner::bind(peer, cli.is_some(), &headers) else {
        return failure(StatusCode::FORBIDDEN, "Forbidden");
    };
    let sid = Uuid::new_v4().to_string();
    let wake = Arc::new(Notify::new());
    let registration = Registration { sessions: sessions.clone(), sid: sid.clone(), wake: wake.clone() };
    {
        let Ok(mut active) = sessions.lock() else {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "MCP unavailable");
        };
        if stop.is_cancelled() || active.contains_key(&sid) {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "MCP unavailable");
        }
        // A stalled SSE reader may not poll its own timeout.
        active.retain(|_, session| !session.expired());
        if active.len() >= MAX_SESSIONS {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "Too many MCP sessions");
        }
        let cancel = Arc::new(Notify::new());
        let bridge = bridge(&owner, peer, &registration, stop.clone(), cancel.clone());
        if cowork.is_some() && bridge.is_none() {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "Browser MCP unavailable");
        }
        active.insert(
            sid.clone(),
            Session {
                bridge,
                cancel,
                pending_ids: Vec::new(),
                resources: Default::default(),
                prompts: Default::default(),
                cancelled_ids: Vec::new(),
                plugin,
                owner,
                expires: Instant::now() + IDLE,
                phase: Phase::New,
                queue: VecDeque::new(),
                wake: wake.clone(),
                stop: stop.clone(),
            },
        );
    }
    drop(sessions);
    registration.watch(stop.clone());
    let stream = async_stream::stream! {
        if stop.is_cancelled() || !registration.sessions.lock().is_ok_and(|active| {
            active.get(&registration.sid).is_some_and(|session| !session.expired())
        }) {
            return;
        }
        let endpoint = format!("/api/mcp/{PLUGIN}/message?sessionId={}", registration.sid);
        yield Ok::<_, Infallible>(Event::default().event("endpoint").data(endpoint));
        loop {
            let mut frame = tokio::select! {
                biased;
                _ = stop.cancelled() => break,
                result = registration.next() => match result {
                    Some(frame) => frame,
                    _ => break,
                },
            };
            filter_result(&mut frame);
            yield Ok(Event::default().event("message").data(frame.to_string()));
        }
    };
    let mut res = Sse::new(stream)
        .keep_alive(Default::default())
        .into_response();
    let headers = res.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-cache, no-transform"),
    );
    headers.insert(
        header::CONNECTION,
        header::HeaderValue::from_static("keep-alive"),
    );
    headers.insert("x-accel-buffering", header::HeaderValue::from_static("no"));
    res
}

const FILTER_MIN: usize = 2_000;
const MAX_TEXT: usize = 50_000;
const TRUNCATION_RESERVE: usize = 300;
const COLLAPSE_THRESHOLD: usize = 30;
const KEEP_HEAD: usize = 10;
const KEEP_TAIL: usize = 5;

fn filter_result(frame: &mut Value) {
    let Some(content) = frame
        .get_mut("result")
        .and_then(|v| v.get_mut("content"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for block in content {
        if block["type"] != "text" {
            continue;
        }
        let Some(text) = block["text"].as_str() else {
            continue;
        };
        let original = text.encode_utf16().count();
        if original < FILTER_MIN {
            continue;
        }
        let mut out = collapse(text);
        if out.encode_utf16().count() > MAX_TEXT {
            let mut kept = 0;
            let end = out
                .char_indices()
                .find_map(|(offset, ch)| {
                    if kept + ch.len_utf16() > MAX_TEXT - TRUNCATION_RESERVE {
                        return Some(offset);
                    }
                    kept += ch.len_utf16();
                    None
                })
                .unwrap_or(out.len());
            out.truncate(end);
            out.push_str(&format!("\n\n... [truncated {} chars by 9router bridge. Page is large; ask user to scroll/navigate to a specific section, or click an element with the refs shown above]", original.saturating_sub(kept)));
        }
        block["text"] = Value::String(out);
    }
}

fn role(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim_start();
    let rest = trimmed.strip_prefix('-')?.trim_start();
    let n = rest.bytes().take_while(u8::is_ascii_alphabetic).count();
    if n == 0
        || rest
            .as_bytes()
            .get(n)
            .is_some_and(|b| b.is_ascii_digit() || *b == b'_')
    {
        return None;
    }
    Some((&line[..line.len() - trimmed.len()], &rest[..n]))
}

fn collapse(text: &str) -> String {
    let lines: Vec<_> = text
        .split('\n')
        .map(|line| {
            let node = line.trim().strip_prefix('-').map(str::trim_start);
            if matches!(node, Some("generic" | "generic:"))
                || node
                    .and_then(|n| n.strip_prefix("text:"))
                    .is_some_and(|t| t.trim() == "\"\"")
            {
                ""
            } else {
                line
            }
        })
        .collect();
    let mut out = String::new();
    let mut i = 0;
    while i < lines.len() {
        if i != 0 {
            out.push('\n');
        }
        let Some((indent, name)) = role(lines[i]) else {
            out.push_str(lines[i]);
            i += 1;
            continue;
        };
        let mut siblings = vec![i];
        let mut end = i + 1;
        while end < lines.len() {
            if role(lines[end]) == Some((indent, name)) {
                siblings.push(end);
            } else if !lines[end]
                .strip_prefix(indent)
                .is_some_and(|s| s.starts_with([' ', '\t']))
            {
                break;
            }
            end += 1;
        }
        // Bound both slices to this group, including nested children of retained siblings.
        if end - i >= COLLAPSE_THRESHOLD && siblings.len() > KEEP_HEAD + KEEP_TAIL {
            let omitted = end - i - KEEP_HEAD - KEEP_TAIL;
            out.push_str(&lines[i..siblings[KEEP_HEAD]].join("\n"));
            out.push_str(&format!(
                "\n{indent}... [{omitted} similar \"{name}\" items omitted by 9router bridge]\n"
            ));
            out.push_str(&lines[siblings[siblings.len() - KEEP_TAIL]..end].join("\n"));
        } else {
            out.push_str(&lines[i..end].join("\n"));
        }
        i = end;
    }
    out
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn valid_id(id: &Value) -> bool {
    id.is_i64() || id.is_u64() || id.as_str().is_some_and(|s| s.len() <= MAX_ID_BYTES)
}

impl Session {
    fn expired(&self) -> bool {
        self.stop.is_cancelled() || Instant::now() >= self.expires
    }

    fn enqueue(&mut self, body: Value, initializes: bool) -> Response {
        if self.queue.len() + self.pending_ids.len() >= QUEUE {
            return failure(StatusCode::TOO_MANY_REQUESTS, "MCP queue full");
        }
        if initializes {
            self.phase = Phase::Initializing;
        }
        self.queue.push_back(Frame { body, initializes });
        self.wake.notify_one();
        StatusCode::ACCEPTED.into_response()
    }

    fn take_cancelled(&mut self, id: &Value) -> bool {
        if let Some(index) = self.cancelled_ids.iter().position(|other| other == id) {
            self.cancelled_ids.swap_remove(index);
            return true;
        }
        false
    }

    fn listed(&self, input: &Value) -> bool {
        let params = &input["params"];
        match input["method"].as_str() {
            Some("resources/read") => params["uri"].as_str().is_some_and(|uri| self.resources.contains(uri)),
            Some("prompts/get") => params["name"].as_str().is_some_and(|name| self.prompts.contains(name)),
            _ => true,
        }
    }

    // Only resolve items advertised by this plugin in the current session.
    fn remember_list(&mut self, request: &Value, result: &Value) -> bool {
        let (items, field, known) = match request["method"].as_str() {
            Some("resources/list") => (&result["resources"], "uri", &mut self.resources),
            Some("prompts/list") => (&result["prompts"], "name", &mut self.prompts),
            _ => return true,
        };
        let Some(items) = items.as_array() else { return false; };
        let first = request["params"].get("cursor").is_none();
        let retained = if first { 0 } else { known.len() };
        let mut additions = std::collections::HashSet::new();
        for item in items {
            let Some(value) = item[field].as_str().filter(|value| {
                !value.trim().is_empty() && value.len() <= MAX_ID_BYTES && !value.contains(char::is_control)
            }) else { return false; };
            if first || !known.contains(value) { additions.insert(value); }
            if retained + additions.len() > MAX_LISTED_ITEMS {
                return false;
            }
        }
        if first { known.clear(); }
        known.extend(additions.into_iter().map(str::to_owned));
        true
    }

    fn accept(&mut self, input: &Value) -> Response {
        let id = &input["id"];
        let method = input["method"].as_str();
        let rpc = input["jsonrpc"] == "2.0";
        let result = input.get("result").is_some();
        let error = input.get("error").is_some();
        // Never answer a response: the catalog has no outstanding server requests.
        if rpc
            && input.get("method").is_none()
            && (result ^ error)
            && (valid_id(id) || (error && input.get("id").is_some_and(Value::is_null)))
        {
            return StatusCode::ACCEPTED.into_response();
        }
        let valid =
            rpc && method.is_some() && input.get("id").is_none_or(valid_id) && !result && !error;
        let params = &input["params"];
        let valid_params = input.get("params").is_none_or(Value::is_object)
            && params.get("_meta").is_none_or(Value::is_object)
            && params["_meta"]
                .get("progressToken")
                .is_none_or(|v| v.is_string() || v.is_number());
        if valid && input.get("id").is_none() {
            match method {
                Some("notifications/initialized")
                    if valid_params && self.phase == Phase::AwaitingNotification =>
                {
                    if let Some(tx) = &self.bridge && tx.try_send(input.clone()).is_err() {
                        self.stop.cancel();
                        return stopped();
                    }
                    self.phase = Phase::Ready;
                    self.expires = Instant::now() + IDLE;
                }
                Some("notifications/cancelled")
                    if valid_params
                        && valid_id(&params["requestId"])
                        && params.get("reason").is_none_or(Value::is_string) =>
                {
                    let id = &params["requestId"];
                    if self.phase == Phase::Ready && self.pending_ids.contains(id) && !self.cancelled_ids.contains(id) {
                        self.cancelled_ids.push(id.clone());
                        self.cancel.notify_one();
                    }
                    if let Some(index) = self.queue.iter().position(|frame| {
                        !frame.initializes && frame.body["id"] == params["requestId"]
                    }) {
                        self.queue.remove(index);
                        self.expires = Instant::now() + IDLE;
                    }
                }
                _ => {}
            }
            return StatusCode::ACCEPTED.into_response();
        }
        if valid && (self.pending_ids.contains(id) || self.queue.iter().any(|frame| frame.body["id"] == *id)) {
            return failure(StatusCode::CONFLICT, "Duplicate MCP request id");
        }
        if valid && valid_params && let Some(tx) = &self.bridge {
            let allowed = match method {
                Some("initialize") => self.phase == Phase::New && self.reply(input).get("result").is_some(),
                Some("tools/list") => self.phase == Phase::Ready && params.get("cursor").is_none_or(Value::is_string),
                Some("tools/call") => self.phase == Phase::Ready && params["name"].as_str().is_some_and(|name| TOOLS.contains(&name))
                    && params.get("arguments").is_none_or(Value::is_object),
                Some("resources/list" | "prompts/list" | "resources/templates/list") => self.phase == Phase::Ready
                    && params.get("cursor").is_none_or(Value::is_string),
                Some("resources/read") => self.phase == Phase::Ready && self.listed(input),
                Some("prompts/get") => self.phase == Phase::Ready && self.listed(input)
                    && params.get("arguments").is_none_or(|args| args.as_object()
                        .is_some_and(|fields| fields.values().all(Value::is_string))),
                _ => false,
            };
            if allowed {
                if self.pending_ids.len() + self.queue.len() >= QUEUE || tx.try_send(input.clone()).is_err() {
                    return failure(StatusCode::TOO_MANY_REQUESTS, "MCP queue full");
                }
                if method == Some("initialize") { self.phase = Phase::Initializing; }
                self.pending_ids.push(id.clone());
                self.expires = Instant::now() + IDLE;
                return StatusCode::ACCEPTED.into_response();
            }
        }
        let body = if !valid {
            rpc_error(&Value::Null, -32600, "Invalid Request")
        } else if !valid_params {
            rpc_error(id, -32602, "Invalid params")
        } else if self.bridge.is_some() && matches!(method, Some("resources/read" | "prompts/get" | "resources/list" | "resources/templates/list" | "prompts/list")) {
            if self.phase != Phase::Ready { rpc_error(id, -32002, "Not initialized") }
            else { rpc_error(id, -32602, "Invalid params") }
        } else if method == Some("tools/call") && self.phase == Phase::Ready {
            if params["name"]
                .as_str()
                .is_some_and(|name| TOOLS.contains(&name))
                && params.get("arguments").is_none_or(Value::is_object)
            {
                return stopped();
            }
            rpc_error(id, -32602, "Invalid params")
        } else {
            self.reply(input)
        };
        let initializes = method == Some("initialize") && body.get("result").is_some();
        self.enqueue(body, initializes)
    }

    // Only preset metadata is available; no request is forwarded to a process.
    fn reply(&self, input: &Value) -> Value {
        let id = &input["id"];
        let params = &input["params"];
        let result = match input["method"].as_str() {
            Some("initialize") if self.phase != Phase::New => {
                return rpc_error(id, -32600, "Already initialized");
            }
            Some("initialize") => {
                let client = &params["clientInfo"];
                if !params["protocolVersion"].is_string()
                    || !params["capabilities"].is_object()
                    || !client["name"].is_string()
                    || !client["version"].is_string()
                {
                    return rpc_error(id, -32602, "Invalid params");
                }
                let version = match params["protocolVersion"].as_str() {
                    Some(v @ ("2024-11-05" | "2025-03-26")) => v,
                    _ => VERSION,
                };
                json!({
                    "protocolVersion":version,"capabilities":{"tools":{}},
                    "serverInfo":{"name":"9router-catalog","version":env!("CARGO_PKG_VERSION")},
                    "instructions":"Catalog only. Tool execution is disabled."
                })
            }
            Some("ping") => json!({}),
            Some("tools/list" | "tools/call") if self.phase != Phase::Ready => {
                return rpc_error(id, -32002, "Not initialized");
            }
            Some("tools/list") if !params.get("cursor").is_none_or(Value::is_string) => {
                return rpc_error(id, -32602, "Invalid params");
            }
            Some("tools/list") => {
                let tools: Vec<_> = TOOLS
                    .iter()
                    .map(|name| {
                        json!({
                            "name":name,"description":"Catalog only. Tool execution is disabled.",
                            "inputSchema":{"type":"object"}
                        })
                    })
                    .collect();
                json!({"tools":tools})
            }
            _ => return rpc_error(id, -32601, "Method not found"),
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }
}

fn stopped() -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        &format!("Bridge not running: {PLUGIN}"),
    )
}

async fn message(
    Path(plugin): Path<String>,
    Extension(sessions): Extension<Sessions>,
    Extension(peer): Extension<Peer>,
    cli: Option<Extension<VerifiedCli>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    if plugin != PLUGIN {
        return failure(StatusCode::NOT_FOUND, &format!("Unknown plugin: {plugin}"));
    }
    let Some(owner) = Owner::bind(peer, cli.is_some(), &headers) else {
        return stopped();
    };
    let Ok(value) = super::parse_json(&body) else {
        return failure(StatusCode::INTERNAL_SERVER_ERROR, "Invalid JSON");
    };
    let mut ids = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "sessionId");
    let Some((_, sid)) = ids.next().filter(|_| ids.next().is_none()) else {
        return stopped();
    };
    let Ok(mut active) = sessions.lock() else {
        return stopped();
    };
    let Some(session) = active.get_mut::<str>(sid.as_ref()) else {
        return stopped();
    };
    if session.plugin != plugin || session.owner != owner {
        return stopped();
    }
    if session.expired() {
        active.remove::<str>(sid.as_ref());
        return stopped();
    }
    if session.bridge.is_some() && (!peer.local || peer.via_proxy || !peer.socket.is_some_and(|ip| ip.is_loopback())) {
        return stopped();
    }
    session.accept(&value)
}
