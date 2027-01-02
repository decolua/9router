use super::cursor_frames::Decoder;
use super::cursor_payload::build_frame;
use super::cursor_request::{convert_messages, is_agent_capable_request};
use super::cursor_stream::{self, Mode};
use super::{NetworkPolicy, TransportError, lookup};
use crate::open_sse::lib::client;
use TransportError::*;
use reqwest::{Response, Url, Version};
use serde_json::Value;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use super::cursor_catalog::auto_model;

pub(super) const ID: &str = "cursor";
const RUN: &str = "https://agent.api5.cursor.sh/agent.v1.AgentService/Run";
const CHAT: &str = "/aiserver.v1.ChatService/StreamUnifiedChatWithTools";
const LIMIT: Duration = Duration::from_secs(120);

const REFRESH_LEAD_MS: i64 = 60_000;

// The JWT expiry is only a refresh hint; Cursor authenticates the bearer.
fn jwt_expiry_ms(token: &str) -> Option<f64> {
    use base64::{Engine, engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD}};
    let (_, rest) = token.split_once('.')?;
    let (payload, signature) = rest.split_once('.')?;
    if signature.contains('.') {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(payload).or_else(|_| URL_SAFE.decode(payload)).ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    Some(claims["exp"].as_f64()? * 1000.0)
}

fn needs_refresh(credentials: &Value, token: &str) -> bool {
    let key = &credentials["providerSpecificData"]["dpopJwk"];
    if !credentials["refreshToken"].as_str().is_some_and(|s| s.starts_with("session_rt_"))
        || key["kty"] != "EC"
        || key["crv"] != "P-256"
        || !["x", "y", "d"].iter().all(|&field| key[field].is_string())
    {
        return false;
    }
    let expiry = jwt_expiry_ms(token).or_else(|| {
        chrono::DateTime::parse_from_rfc3339(credentials["expiresAt"].as_str()?)
            .ok().map(|date| date.timestamp_millis() as f64)
    });
    expiry.is_some_and(|ms| {
        ms.is_finite() && ms <= (chrono::Utc::now().timestamp_millis() + REFRESH_LEAD_MS) as f64
    })
}

fn session_failure(status: http::StatusCode, message: &str) -> Result<Response, TransportError> {
    let kind = if status == http::StatusCode::UNAUTHORIZED {
        "auth_error"
    } else {
        "invalid_request_error"
    };
    let body = serde_json::json!({"error": {"message": message, "type": kind, "code": ""}});
    http::Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(body.to_string())
        .map(Response::from)
        .map_err(|_| InvalidRequest)
}

pub(crate) fn translate_cursor(body: &mut Value) -> Result<(), TransportError> {
    let messages = body["messages"].as_array().ok_or(InvalidRequest)?;
    if messages.iter().any(|m| {
        !matches!(
            m["role"].as_str(),
            Some("user" | "system" | "assistant" | "tool")
        )
    }) {
        return Err(InvalidRequest);
    }
    let translated = convert_messages(messages);
    if !messages.is_empty() && translated.is_empty() {
        return Err(InvalidRequest);
    }
    body["messages"] = Value::Array(translated);
    Ok(())
}

pub(super) async fn execute(
    model: &str,
    mut body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    if policy.unresolved_proxy {
        return Err(ProxyUnavailable);
    }
    let raw = credentials["accessToken"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or(InvalidRequest)?;
    // Stored tokens may keep a "prefix::token" wrapper; upstream expects the secret part.
    let token = raw.split("::").nth(1).unwrap_or(raw);
    if token.trim().is_empty() {
        return Err(InvalidRequest);
    }
    if [raw, token].iter().any(|t| t.starts_with("cursor-safe-storage:v1:")) {
        return session_failure(
            http::StatusCode::BAD_REQUEST,
            "Cursor access token is still encrypted at rest (cursor-safe-storage). Import the decrypted session.",
        );
    }
    if needs_refresh(credentials, token) {
        return session_failure(http::StatusCode::UNAUTHORIZED, "Cursor session expired");
    }
    if !credentials["providerSpecificData"]["machineId"]
        .as_str()
        .is_some_and(|id| !id.trim().is_empty() && !id.contains(char::is_control))
    {
        return session_failure(http::StatusCode::BAD_REQUEST, "Machine ID is required for Cursor API");
    }
    // AgentService consumes system text separately; buffered protobuf has two roles.
    let mode = if is_agent_capable_request(&body) {
        Mode::Agent
    } else {
        Mode::Buffer
    };
    if matches!(mode, Mode::Buffer) {
        let messages = body["messages"].as_array_mut().ok_or(InvalidRequest)?;
        for message in messages {
            if message["role"] == "system" {
                message["role"] = "assistant".into();
            }
        }
    }
    let url = match mode {
        Mode::Agent => Url::parse(RUN),
        Mode::Buffer => Url::parse(lookup(ID).ok_or(UnsupportedProvider)?.endpoint)
            .and_then(|url| url.join(CHAT)),
    }
    .map_err(|_| InvalidDestination)?;
    let request = |http: reqwest::Client| {
        let builder = http
            .post(url.clone())
            .bearer_auth(token)
            .header("content-type", "application/connect+proto")
            .header("connect-protocol-version", "1")
            .timeout(LIMIT);
        match mode {
            Mode::Agent => builder.version(Version::HTTP_2),
            Mode::Buffer => builder,
        }
    };
    #[cfg(test)]
    if crate::sse::replay::active() {
        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|_| InvalidRequest)?;
        let frame = build_frame(&body, model, false).map_err(|_| InvalidRequest)?;
        let response = crate::sse::replay::respond(
            request(http).body(frame).build().map_err(|_| InvalidRequest)?,
        );
        return decode(response, mode, model, model, &body, stream, None, None).await;
    }
    let http = client(&url, policy, true).await?;
    let selected = if mode == Mode::Agent && matches!(model, "default" | "auto") {
        auto_model(&http, token, &credentials["providerSpecificData"]).await
    } else {
        None
    };
    let run_model = selected.as_deref().unwrap_or(model);
    let frame = build_frame(&body, run_model, false).map_err(|_| InvalidRequest)?;
    let builder = request(http);
    let deadline = tokio::time::Instant::now() + LIMIT;
    let retry = if mode == Mode::Agent {
        EmptyRetry::new(&builder, deadline, &body)
    } else {
        None
    };
    let (builder, replies) = if mode == Mode::Agent {
        let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(QUEUE);
        let upload = agent_upload(frame, rx, deadline);
        (builder.body(reqwest::Body::wrap_stream(upload)), Some((tx, deadline)))
    } else {
        (builder.body(frame), None)
    };
    let response = builder.send().await.map_err(|e| {
        if e.is_timeout() {
            Timeout
        } else if e.is_connect() {
            Connection
        } else if e.is_builder() {
            InvalidRequest
        } else {
            DeliveryUnknown
        }
    })?;
    if mode == Mode::Agent && response.version() != Version::HTTP_2 {
        return Err(DeliveryUnknown);
    }
    decode(response, mode, model, run_model, &body, stream, replies, retry).await
}

const QUEUE: usize = 8;
const MAX_EMPTY_RETRIES: u64 = 3;

fn setting(name: &str, default: u64, positive: bool) -> u64 {
    let Ok(raw) = std::env::var(name) else { return default };
    let raw = raw.trim();
    let value = if raw.is_empty() { 0.0 } else { raw.parse::<f64>().unwrap_or(f64::NAN) };
    if value.is_finite() && value >= 0.0 && (!positive || value > 0.0) {
        value.floor() as u64
    } else {
        default
    }
}

struct EmptyRetry {
    request: reqwest::RequestBuilder,
    deadline: tokio::time::Instant,
    remaining: u64,
    delay: Duration,
    tail: Value,
}

impl EmptyRetry {
    fn new(request: &reqwest::RequestBuilder, deadline: tokio::time::Instant, body: &Value) -> Option<Self> {
        let messages = body["messages"].as_array()?;
        let count = messages.len();
        let remaining = setting("CURSOR_EMPTY_TURN_MAX_RETRIES", 1, false).min(MAX_EMPTY_RETRIES);
        if remaining == 0 || (count as u64) < setting("CURSOR_TAIL_ONLY_THRESHOLD", 80, true) {
            return None;
        }
        let request = request.try_clone()?;
        let mut trimmed = Vec::new();
        let mut chat = Vec::new();
        for msg in messages {
            if msg["role"] != "system" {
                chat.push(msg);
            } else if !msg["content"].as_str().unwrap_or_default().contains("[9router]") {
                trimmed.push(msg.clone());
            }
        }
        trimmed.push(serde_json::json!({"role":"system", "content":format!(
            "[9router] Long session: {count} messages trimmed to the latest turn. Answer the current request; re-read files if needed."
        )}));
        let anchor = chat.iter().rposition(|m| m["role"] == "user" || m["role"] == "tool")
            .unwrap_or_else(|| chat.len().saturating_sub(1));
        let start = if anchor > 0 && chat[anchor - 1]["role"] == "assistant" {
            anchor - 1
        } else {
            anchor
        };
        trimmed.extend(chat.into_iter().skip(start).cloned());
        let mut tail = serde_json::json!({});
        tail["messages"] = Value::Array(trimmed);
        for key in ["tools", "reasoning_effort", "reasoning"] {
            if let Some(value) = body.get(key) {
                tail[key] = value.clone();
            }
        }
        Some(Self {
            request, deadline, remaining, tail,
            delay: Duration::from_millis(setting("CURSOR_EMPTY_TURN_RETRY_DELAY_MS", 400, false)),
        })
    }

    async fn reopen(&mut self, model: &str) -> Option<(Response, Replies)> {
        if self.remaining == 0 || self.delay >= self.deadline.saturating_duration_since(tokio::time::Instant::now()) {
            return None;
        }
        self.remaining -= 1;
        tokio::time::sleep(self.delay).await;
        let frame = build_frame(&self.tail, model, false).ok()?;
        if tokio::time::Instant::now() >= self.deadline {
            return None;
        }
        let (tx, rx) = tokio::sync::mpsc::channel(QUEUE);
        let upload = agent_upload(frame, rx, self.deadline);
        let send = self.request.try_clone()?.body(reqwest::Body::wrap_stream(upload)).send();
        let response = tokio::time::timeout_at(self.deadline, send).await.ok()?.ok()?;
        (response.status() == http::StatusCode::OK && response.version() == Version::HTTP_2)
            .then_some((response, (tx, self.deadline)))
    }
}

type Replies = (tokio::sync::mpsc::Sender<Vec<u8>>, tokio::time::Instant);

fn agent_upload(
    frame: Vec<u8>,
    mut rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
    deadline: tokio::time::Instant,
) -> impl futures_util::Stream<Item = std::io::Result<Vec<u8>>> {
    async_stream::stream! {
        // The reader owns the only sender; never drain queued ACKs after it drops.
        if !rx.is_closed() && tokio::time::Instant::now() < deadline {
            yield Ok(frame);
        }
        while let Ok(Some(reply)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            if rx.is_closed() || tokio::time::Instant::now() >= deadline {
                break;
            }
            yield Ok(reply);
        }
    }
}

async fn agent_read<T>(
    (tx, deadline): &Replies,
    read: impl std::future::Future<Output = T>,
) -> Result<T, TransportError> {
    tokio::select! {
        biased;
        _ = tokio::time::sleep_until(*deadline) => Err(Timeout),
        chunk = read => Ok(chunk),
        _ = tx.closed() => Err(DeliveryUnknown),
    }
}

async fn send_ack((tx, deadline): &Replies, reply: Vec<u8>) -> Result<(), TransportError> {
    tokio::time::timeout_at(*deadline, tx.send(reply)).await
        .map_err(|_| Timeout)?.map_err(|_| DeliveryUnknown)
}

async fn decode(
    mut response: Response,
    mode: Mode,
    model: &str,
    run_model: &str,
    body: &Value,
    stream: bool,
    mut replies: Option<Replies>,
    mut retry: Option<EmptyRetry>,
) -> Result<Response, TransportError> {
    use futures_util::{StreamExt, TryStreamExt};

    if response.status().is_redirection() {
        return Err(Redirect);
    }
    if !response.status().is_success() {
        return Ok(response);
    }
    if mode == Mode::Buffer && stream {
        return cursor_stream::buffer_stream(response, model, body).await;
    }
    let requested_model = model.to_owned();
    let run_model = run_model.to_owned();
    let events = async_stream::try_stream! {
        loop {
            let mut decoder = Decoder::new(mode, &requested_model);
            let mut terminal = Vec::new();
            while !decoder.ended() {
                let read = if let Some(channel) = &replies {
                    agent_read(channel, response.chunk()).await?
                } else {
                    response.chunk().await
                };
                let Some(chunk) = read.map_err(|e| {
                    if e.is_timeout() { Timeout } else { DeliveryUnknown }
                })? else { break };
                if mode == Mode::Buffer {
                    decoder.push(&chunk).map_err(|_| DeliveryUnknown)?;
                    continue;
                }
                let mut bytes = &chunk[..];
                while !bytes.is_empty() && !decoder.ended() {
                    let batch = decoder.next_agent(&mut bytes).map_err(|_| DeliveryUnknown)?;
                    if let Some(channel) = &replies {
                        for reply in decoder.replies.drain(..) {
                            // ACK backpressure shares the original request deadline.
                            send_ack(channel, reply).await?;
                        }
                    } else {
                        decoder.replies.clear();
                    }
                    if response.status() == http::StatusCode::OK && bytes.is_empty()
                        && decoder.confirmed_empty() && retry.is_some()
                    {
                        terminal = batch;
                        break;
                    }
                    for event in batch {
                        yield event;
                    }
                }
            }
            drop(replies.take());
            drop(response);
            let last = decoder.finish().map_err(|_| DeliveryUnknown)?;
            if !terminal.is_empty() {
                if let Some(plan) = retry.as_mut() {
                    if let Some((next, channel)) = plan.reopen(&run_model).await {
                        response = next;
                        replies = Some(channel);
                        continue;
                    }
                }
            }
            for event in terminal.into_iter().chain(last) {
                yield event;
            }
            break;
        }
    };
    if stream {
        let events = events.map(|event: Result<Value, TransportError>| {
            event.unwrap_or_else(|_| serde_json::json!({"type":"error","value":"Cursor stream interrupted"}))
        });
        return Ok(cursor_stream::agent_stream(events, model, CancellationToken::new()));
    }
    let events: Vec<Value> = events.try_collect().await?;
    Ok(cursor_stream::convert(&events, model, body, mode))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use tokio::{sync::mpsc, time::Instant};

    #[tokio::test]
    async fn expired_deadline_stops_read_blocked_ack_and_queued_upload() {
        let (tx, rx) = mpsc::channel(1);
        tx.try_send(vec![1]).unwrap();
        let deadline = Instant::now() - Duration::from_secs(1);
        let channel = (tx, deadline);
        let mut input = futures_util::stream::iter([1]);
        let mut upload = Box::pin(agent_upload(vec![0], rx, deadline));
        tokio::time::timeout(Duration::from_secs(1), async {
            assert!(matches!(agent_read(&channel, input.next()).await, Err(Timeout)));
            assert_eq!(input.next().await, Some(1));
            assert!(matches!(send_ack(&channel, vec![2]).await, Err(Timeout)));
            assert!(upload.next().await.is_none());
        }).await.expect("expired deadline was reset");
    }

    #[tokio::test]
    async fn dropping_reader_discards_queued_ack() {
        let (tx, rx) = mpsc::channel(1);
        let channel = (tx, Instant::now() + LIMIT);
        let mut upload = Box::pin(agent_upload(vec![0], rx, channel.1));
        assert_eq!(upload.next().await.unwrap().unwrap(), vec![0]);
        assert!(send_ack(&channel, vec![1]).await.is_ok());
        drop(channel);
        assert!(upload.next().await.is_none());
    }

    #[tokio::test]
    async fn dropping_upload_interrupts_read_and_ack() {
        let (tx, rx) = mpsc::channel(1);
        let channel = (tx, Instant::now() + LIMIT);
        let upload = agent_upload(vec![0], rx, channel.1);
        let mut input = futures_util::stream::once(tokio::task::yield_now()).boxed();
        drop(upload);
        assert!(matches!(agent_read(&channel, input.next()).await, Err(DeliveryUnknown)));
        assert!(matches!(send_ack(&channel, vec![1]).await, Err(DeliveryUnknown)));
    }
}
