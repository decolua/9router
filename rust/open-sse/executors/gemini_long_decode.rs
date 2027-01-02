use crate::open_sse::{
    lib::TransportError,
    providers,
    translator::response::gemini,
    transformer::{MAX_BUFFER, STREAM_STALL_TIMEOUT},
};
use bytes::Bytes;
use futures_util::Stream;
use reqwest::{Body, Response};
use serde_json::{Map, Value, json};
use std::io::{Error, ErrorKind};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use super::{NetworkPolicy, base::Request};
use tokio::time::{Instant, timeout_at};

const BASE_HOPS: usize = 20;
const LONG_DECODE_MAX_OUTPUT: u64 = 1_048_576;
const HOP_OUTPUT: u64 = 65_536;
const CARBON_JSON_OUTPUT: u64 = 32_768;
const CONTINUE: &str = "CONTINUATION";
const TRUNCATED: &str = "MAX_TOKENS";
const DONE: &[u8] = b"data: [DONE]\n\n";
const TOKEN: &str = "continuationToken";
const MAX_LINE: usize = 8 * 1024 * 1024;

fn hop_output(model: &str, stream: bool) -> u64 {
    if !stream && model == "gemini-4-carbon" {
        CARBON_JSON_OUTPUT
    } else {
        HOP_OUTPUT
    }
}

pub(super) fn enabled(provider: &str, model: &str, body: &Value, stream: bool) -> bool {
    let limit = hop_output(model, stream);
    let requested = &body["generationConfig"]["maxOutputTokens"];
    provider == "gemini"
        && requested.as_u64().or_else(|| requested.as_str()?.trim().parse().ok())
            .is_some_and(|n| n > limit)
        && providers::models(provider)
            .and_then(|models| models.iter().find(|m| m.id == model))
            .and_then(|m| m.caps)
            .is_some_and(|caps| caps.long_decode)
}

fn invalid() -> Error {
    ErrorKind::InvalidData.into()
}

fn failed_event(name: &str) -> bool {
    let name = name.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
    let name = name.strip_prefix("response.").unwrap_or(name);
    gemini::failure_status(name)
        || ["cancel", "abort", "aborted"].iter().any(|s| name.eq_ignore_ascii_case(s))
}

fn interrupted(root: &Value) -> bool {
    !root["error"].is_null() || gemini::failed_frame(root)
        || ["cancelled", "canceled", "aborted"].iter().any(|&key| root[key] == true)
        || ["type", "status", "event", "finishReason"].iter()
            .any(|&key| root[key].as_str().is_some_and(failed_event))
        || root["candidates"][0]["finishReason"].as_str().is_some_and(failed_event)
}

// Only a terminal marker on the first candidate can authorize another hop.
fn sanitize(root: &mut Value, continued: &AtomicBool) -> Option<String> {
    let top = root.as_object_mut()?.remove(TOKEN);
    let candidates = root.get_mut("candidates")?.as_array_mut()?;
    let mut token = None;
    for (index, candidate) in candidates.iter_mut().enumerate() {
        let Some(fields) = candidate.as_object_mut() else { continue };
        let local = fields.remove(TOKEN);
        if fields.get("finishReason").and_then(Value::as_str) != Some(CONTINUE) {
            continue;
        }
        if index == 0 {
            token = local.as_ref().into_iter().chain(top.as_ref())
                .filter_map(Value::as_str).find(|s| !s.trim().is_empty()).map(str::to_owned);
        }
        if index == 0 && token.is_some() {
            continued.store(true, Ordering::Relaxed);
            fields.remove("finishReason");
        } else {
            fields.insert("finishReason".into(), TRUNCATED.into());
        }
    }
    token
}

type Usage = Map<String, Value>;

fn add_usage(total: &mut Usage, snapshot: Usage) {
    for (key, value) in snapshot {
        let sum = match (total.get(&key), &value) {
            (Some(Value::Number(a)), Value::Number(b)) => {
                if let (Some(x), Some(y)) = (a.as_u64(), b.as_u64()) {
                    Value::from(x.saturating_add(y))
                } else {
                    Value::from(a.as_f64().unwrap_or_default() + b.as_f64().unwrap_or_default())
                }
            }
            _ => value,
        };
        total.insert(key, sum);
    }
}

struct Budget {
    continued: Arc<AtomicBool>,
    deadline: Instant,
    input: usize,
    max_hops: usize,
}

impl Budget {
    fn until(&self) -> Result<Instant, Error> {
        let now = Instant::now();
        if now >= self.deadline { return Err(ErrorKind::TimedOut.into()); }
        Ok(self.deadline.min(now + STREAM_STALL_TIMEOUT))
    }

    async fn chunk(&mut self, response: &mut Response) -> Result<Option<Bytes>, Error> {
        let bytes = timeout_at(self.until()?, response.chunk()).await
            .map_err(|_| Error::from(ErrorKind::TimedOut))?
            .map_err(|_| Error::from(ErrorKind::ConnectionAborted))?;
        if let Some(piece) = &bytes {
            self.input = self.input.checked_sub(piece.len()).ok_or_else(invalid)?;
        }
        Ok(bytes)
    }

    async fn next<F, Fut>(&self, hop: usize, send: &mut F, token: String) -> Option<Response>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = Result<Response, TransportError>>,
    {
        if hop >= self.max_hops || self.input == 0 { return None; }
        let until = self.until().ok()?;
        let next = timeout_at(until, send(token)).await.ok()?.ok()?;
        next.status().is_success().then_some(next)
    }
}

async fn read_json(response: &mut Response, budget: &mut Budget) -> Result<Value, Error> {
    let mut bytes = Vec::new();
    while let Some(piece) = budget.chunk(response).await? {
        bytes.extend_from_slice(&piece);
    }
    let root: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if !root.is_object() || root.get("response").is_some() || interrupted(&root) {
        return Err(invalid());
    }
    Ok(root)
}

async fn join_json<F, Fut>(mut response: Response, mut budget: Budget, mut send: F) -> Result<Bytes, Error>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Response, TransportError>>,
{
    let mut root = read_json(&mut response, &mut budget).await?;
    let role = root["candidates"][0]["content"]["role"].as_str()
        .filter(|role| !role.is_empty()).unwrap_or("model").to_owned();
    let mut parts = Vec::new();
    let mut usage = Usage::new();
    for hop in 1..=budget.max_hops {
        let token = sanitize(&mut root, &budget.continued);
        if let Some(Value::Object(fields)) = root.as_object_mut().and_then(|obj| obj.remove("usageMetadata")) {
            add_usage(&mut usage, fields);
        }
        let Some(candidate) = root.pointer_mut("/candidates/0").filter(|c| c.is_object()) else {
            break;
        };
        if let Some(Value::Array(batch)) = candidate.pointer_mut("/content/parts") {
            parts.append(batch);
        }
        let Some(token) = token else { break };
        candidate["finishReason"] = TRUNCATED.into();
        let Some(mut next) = budget.next(hop, &mut send, token).await else { break };
        let Ok(value) = read_json(&mut next, &mut budget).await else { break };
        let candidate = &value["candidates"][0];
        if !candidate["finishReason"].as_str().is_some_and(|s| !s.is_empty())
            || !(candidate["content"]["parts"].is_null() || candidate["content"]["parts"].is_array())
        {
            break;
        }
        root = value;
    }
    if let Some(candidate) = root.pointer_mut("/candidates/0").filter(|c| c.is_object()) {
        if !candidate["content"].is_object() { candidate["content"] = json!({}); }
        candidate["content"]["role"] = role.into();
        candidate["content"]["parts"] = Value::Array(parts);
    }
    if !usage.is_empty() { root["usageMetadata"] = Value::Object(usage); }
    let output = serde_json::to_vec(&root).map_err(|_| invalid())?;
    if output.len() > MAX_BUFFER { return Err(invalid()); }
    Ok(output.into())
}

#[derive(Default)]
struct Turn {
    base: Usage,
    latest: Usage,
    token: Option<String>,
    finished: bool,
    pending_done: bool,
}

fn event(value: &Value) -> Result<Bytes, Error> {
    let mut out = b"data: ".to_vec();
    serde_json::to_writer(&mut out, value).map_err(|_| invalid())?;
    out.extend_from_slice(b"\n\n");
    if out.len() > MAX_BUFFER { return Err(invalid()); }
    Ok(out.into())
}

impl Turn {
    fn line(&mut self, line: &[u8], remaining: usize, reserve: usize, continued: &AtomicBool) -> Result<Option<Bytes>, Error> {
        let space = |c: char| c == '\u{feff}' || c.is_whitespace();
        let line = std::str::from_utf8(line).map_err(|_| invalid())?.trim_matches(space);
        let data = match line.strip_prefix("data:") {
            Some(data) => data.trim_matches(space),
            None if line.starts_with('{') || line == "[DONE]" => line,
            None if line.strip_prefix("event:").is_some_and(failed_event) => {
                return Err(ErrorKind::ConnectionAborted.into());
            }
            None => return Ok(None),
        };
        if data == "[DONE]" {
            self.pending_done = true;
            return Ok(None);
        }
        if data.is_empty() { return Ok(None); }
        let mut root: Value = serde_json::from_str(data).map_err(|_| invalid())?;
        if !root.is_object() || root.get("response").is_some() { return Err(invalid()); }
        if interrupted(&root) { return Err(ErrorKind::ConnectionAborted.into()); }
        // A usage-only frame must not close the turn or revoke a pending continuation.
        if let Some(fields) = root.pointer_mut("/candidates/0").and_then(Value::as_object_mut) {
            if fields.get("finishReason").and_then(Value::as_str)
                .is_some_and(|s| matches!(s.trim(), "" | "FINISH_REASON_UNSPECIFIED"))
            {
                fields.remove("finishReason");
            }
        }
        let token = sanitize(&mut root, continued);
        let finished = self.finished || root["candidates"][0]["finishReason"]
            .as_str().is_some_and(|s| !s.is_empty());
        if !finished && token.is_some() { self.token = token; }
        // Snapshots are cumulative within a hop, not increments per event.
        if let Some(Value::Object(snapshot)) = root.get_mut("usageMetadata") {
            self.latest = self.base.clone();
            add_usage(&mut self.latest, std::mem::take(snapshot));
            snapshot.clone_from(&self.latest);
        }
        let frame = event(&root)?;
        let available = if finished { remaining } else { remaining.saturating_sub(reserve) };
        if frame.len() > available { return Err(invalid()); }
        if finished {
            self.finished = true;
            self.token = None;
        }
        Ok(Some(frame))
    }

    fn truncated(self) -> Result<Bytes, Error> {
        let mut root = json!({"candidates":[{"index":0,"finishReason":TRUNCATED}]});
        if !self.latest.is_empty() { root["usageMetadata"] = Value::Object(self.latest); }
        event(&root)
    }
}

fn join_stream<F, Fut>(mut response: Response, mut budget: Budget, mut send: F) -> impl Stream<Item = Result<Bytes, Error>>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Response, TransportError>>,
{
    async_stream::stream! {
        let mut turn = Turn::default();
        let mut pending = Vec::new();
        let mut remaining = MAX_BUFFER;
        let terminal = match Turn::default().truncated() {
            Ok(frame) => frame,
            Err(err) => { yield Err(err); return; }
        };
        'hops: for hop in 1..=BASE_HOPS {
            loop {
                let (bytes, eof) = match budget.chunk(&mut response).await {
                    Ok(Some(bytes)) => (bytes, false),
                    Ok(None) => (Bytes::from_static(b"\n"), true),
                    Err(err) => {
                        if hop == 1 && turn.token.is_none() { yield Err(err); return; }
                        break 'hops;
                    }
                };
                for piece in bytes.split_inclusive(|&b| b == b'\n') {
                    if Instant::now() >= budget.deadline {
                        if hop == 1 && turn.token.is_none() { yield Err(ErrorKind::TimedOut.into()); return; }
                        break 'hops;
                    }
                    if pending.len().saturating_add(piece.len()) > MAX_LINE {
                        if hop == 1 && turn.token.is_none() { yield Err(invalid()); return; }
                        break 'hops;
                    }
                    pending.extend_from_slice(piece);
                    if piece.last() != Some(&b'\n') { continue; }
                    let line = turn.line(&pending, remaining, terminal.len(), &budget.continued);
                    pending.clear();
                    match line {
                        Ok(Some(frame)) => {
                            remaining -= frame.len();
                            yield Ok(frame);
                        }
                        Ok(None) => {}
                        Err(err) if err.kind() == ErrorKind::ConnectionAborted => {
                            let failure = Bytes::from_static(b"event: error\ndata: {\"error\":{}}\n\n");
                            if failure.len() > remaining { yield Err(invalid()); return; }
                            yield Ok(failure);
                            return;
                        }
                        Err(err) => {
                            if hop == 1 && turn.token.is_none() { yield Err(err); return; }
                            break 'hops;
                        }
                    }
                }
                if eof { break; }
            }
            if turn.finished { break; }
            let Some(token) = turn.token.take() else {
                if hop == 1 { turn.finished = true; }
                break;
            };
            if remaining <= terminal.len() { break; }
            let Some(next) = budget.next(hop, &mut send, token).await else { break };
            turn.pending_done = false;
            turn.base.clone_from(&turn.latest);
            response = next;
        }
        let done = turn.pending_done;
        if done {
            let Some(left) = remaining.checked_sub(DONE.len()) else { yield Err(invalid()); return; };
            remaining = left;
        }
        if !turn.finished {
            if remaining < terminal.len() { yield Err(invalid()); return; }
            let frame = turn.truncated().ok().filter(|f| f.len() <= remaining).unwrap_or(terminal);
            yield Ok(frame);
        }
        if done {
            if Instant::now() >= budget.deadline { yield Err(ErrorKind::TimedOut.into()); return; }
            yield Ok(Bytes::from_static(DONE));
        }
    }
}

// The caller pins the original request and destination; dropping the body cancels all work.
pub(super) async fn execute(request: Request<'_>, stream: bool, continued: Arc<AtomicBool>)
    -> Result<Response, TransportError>
{
    let deadline = Instant::now() + request.timeout_limit();
    let (first, url) = timeout_at(deadline, request.send_with_url()).await
        .map_err(|_| TransportError::Timeout)??;
    if !first.status().is_success() { return Ok(first); }

    let local = request.policy.local_origin.map(str::to_owned);
    let proxy = request.policy.proxy.map(str::to_owned);
    let unresolved_proxy = request.policy.unresolved_proxy;
    let fixed = request.fixed;
    // Use the pinned Gemini endpoint, not a caller-supplied body model.
    let model = url.path().rsplit('/').next().and_then(|part| part.split_once(':'))
        .map_or("", |(model, _)| model);
    let max_hops = BASE_HOPS.max(LONG_DECODE_MAX_OUTPUT.div_ceil(hop_output(model, stream)) as usize);
    let budget = Budget { continued, deadline, input: MAX_BUFFER, max_hops };
    let original = Arc::new((url, request.headers, request.body));
    Ok(wrap(first, stream, budget, move |token| {
        let original = original.clone();
        let local = local.clone();
        let proxy = proxy.clone();
        async move {
            let (url, headers, body) = &*original;
            let policy = NetworkPolicy {
                local_origin: local.as_deref(), proxy: proxy.as_deref(), unresolved_proxy,
                ..Default::default()
            };
            let mut next = Request {
                claude_tools: None,
                urls: vec![url.clone()], headers: headers.clone(), body: body.clone(),
                config: Value::Null, policy: &policy, fixed,
            };
            next.body[TOKEN] = Value::String(token);
            next.send_once(url, &next.body, deadline).await
        }
    }))
}

fn wrap<F, Fut>(first: Response, stream: bool, budget: Budget, send: F) -> Response
where
    F: FnMut(String) -> Fut + Send + 'static,
    Fut: Future<Output = Result<Response, TransportError>> + Send + 'static,
{
    let mut result = http::Response::new(());
    *result.status_mut() = first.status();
    *result.version_mut() = first.version();
    *result.headers_mut() = first.headers().clone();
    for name in ["content-length", "content-encoding", "transfer-encoding"] {
        result.headers_mut().remove(name);
    }
    let body = if stream {
        Body::wrap_stream(join_stream(first, budget, send))
    } else {
        Body::wrap_stream(futures_util::stream::once(join_json(first, budget, send)))
    };
    result.map(|_| body).into()
}
