use super::{NetworkPolicy, TransportError, prepare_inner};
use reqwest::{Body, Response, header::{HeaderMap, HeaderValue, CONTENT_TYPE, CONTENT_ENCODING, CONTENT_LENGTH}};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io};

pub(super) const CN: &str = "codebuddy-cn";
pub(super) const INTL: &str = "codebuddy-intl";
const MAX_LINE: usize = 8 * 1024 * 1024;
const MAX_CHOICES: usize = 128;
const MAX_ID: usize = 128;

pub(super) async fn execute(
    id: &str,
    source: super::RequestFormat,
    model: &str,
    body: Value,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    settings: &Value,
    grok: &mut super::GrokRequest,
) -> Result<Response, TransportError> {
    if !matches!(id, CN | INTL) {
        return Err(TransportError::UnsupportedProvider);
    }
    let mut request = prepare_inner(id, source, model, body, true, credentials, policy, grok, false)?;
    transform(id, &mut request.body, &mut request.headers)?;
    super::provider_overrides::apply(settings, id, &mut request.headers);
    let mut response = request.send().await?;
    if response.status().is_success() {
        const SSE: &str = "text/event-stream";
        let mime = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok());
        if mime.and_then(|v| v.split(';').next()).is_some_and(|v| v.trim().eq_ignore_ascii_case(SSE)) {
            response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(SSE));
            return Ok(normalize(response, id == CN));
        }
        // Keep lookalikes out of the shared collector's prefix check.
        if mime.is_some_and(|v| v.starts_with(SSE)) {
            response.headers_mut().remove(CONTENT_TYPE);
        }
    }
    inspect_response(response).await
}

fn frequency_limit(value: &Value) -> bool {
    if value["code"] == 6004 { return true; }
    [&value["msg"], &value["message"], &value["error"]["message"]]
        .into_iter().filter_map(Value::as_str).find(|s| !s.is_empty())
        .is_some_and(|s| s.contains("超出频率限制") || s.contains("限额")
            || s.to_ascii_lowercase().contains("frequency limit"))
}

const LIMIT_ERROR: &str = r#"{"error":{"message":"CodeBuddy frequency limit","type":"rate_limit_error","code":"rate_limited","status":429}}"#;

async fn inspect_response(mut response: Response) -> Result<Response, TransportError> {
    const ERROR_LIMIT: usize = 64 * 1024;
    const ERROR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
    let status = response.status();
    let limit = if status.is_success() { crate::open_sse::transformer::MAX_BUFFER } else { ERROR_LIMIT };
    let read = async {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| TransportError::DeliveryUnknown)? {
            if chunk.len() > limit - bytes.len() { return Err(TransportError::DeliveryUnknown); }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    };
    let bytes = if status.is_success() {
        tokio::time::timeout(crate::open_sse::transformer::STREAM_STALL_TIMEOUT, read)
            .await.map_err(|_| TransportError::Timeout)??
    } else {
        tokio::time::timeout(ERROR_TIMEOUT, read).await.ok().and_then(Result::ok).unwrap_or_default()
    };
    let mut result = http::Response::new(());
    *result.headers_mut() = std::mem::take(response.headers_mut());
    result.headers_mut().remove(CONTENT_LENGTH);
    result.headers_mut().remove(CONTENT_ENCODING);
    if serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| frequency_limit(&v)) {
        *result.status_mut() = http::StatusCode::TOO_MANY_REQUESTS;
        return Ok(result.map(|_| Body::from(LIMIT_ERROR)).into());
    }
    *result.status_mut() = status;
    Ok(result.map(|_| Body::from(if status.is_success() { bytes } else { Vec::new() })).into())
}

fn identifier(value: &Value) -> Result<HeaderValue, TransportError> {
    let text = value.as_str().filter(|s| !s.is_empty() && s.len() <= MAX_ID
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':')))
        .ok_or(TransportError::InvalidRequest)?;
    let mut header = HeaderValue::from_str(text).map_err(|_| TransportError::InvalidRequest)?;
    header.set_sensitive(true);
    Ok(header)
}

fn transform(id: &str, body: &mut Value, headers: &mut HeaderMap) -> Result<(), TransportError> {
    let obj = body.as_object_mut().ok_or(TransportError::InvalidRequest)?;
    let new_id = || Value::String(uuid::Uuid::new_v4().to_string());
    let conversation = identifier(&obj.remove("conversation_id").unwrap_or_else(new_id))?;
    let request = identifier(&obj.remove("request_id").unwrap_or_else(new_id))?;
    headers.insert("x-conversation-id", conversation);
    headers.insert("x-request-id", request.clone());
    headers.insert("x-conversation-request-id", request.clone());
    headers.insert("x-conversation-message-id", request);
    transform_fields(id, obj)
}

impl crate::open_sse::translator::RequestFormat {
    pub(crate) fn preview_codebuddy(
        id: &str,
        obj: &mut serde_json::Map<String, Value>,
    ) -> Result<(), TransportError> {
        for field in ["conversation_id", "request_id", "prompt_cache_key"] {
            obj.remove(field);
        }
        transform_fields(id, obj)
    }
}

fn transform_fields(id: &str, obj: &mut serde_json::Map<String, Value>) -> Result<(), TransportError> {
    obj.insert("stream".into(), true.into());
    obj.remove("client_metadata");
    match obj.get("reasoning_effort").and_then(Value::as_str) {
        None | Some("" | "none" | "off") => {
            obj.remove("reasoning_effort");
        }
        Some(_) => { obj.insert("reasoning_summary".into(), "auto".into()); }
    }
    if id == INTL {
        let messages = obj.get_mut("messages").and_then(Value::as_array_mut)
            .filter(|m| !m.is_empty()).ok_or(TransportError::InvalidRequest)?;
        intl_messages(messages)?;
    }
    Ok(())
}

fn intl_messages(messages: &mut Vec<Value>) -> Result<(), TransportError> {
    let mut system = String::new();
    let mut turns = Vec::with_capacity(messages.len() + 1);
    turns.push(Value::Null);
    for mut message in messages.drain(..) {
        match message["role"].as_str() {
            Some("system" | "developer") => {
                let text = match &message["content"] {
                    Value::String(s) => s.clone(),
                    Value::Array(blocks) => blocks.iter().map(|b| b["text"].as_str())
                        .collect::<Option<Vec<_>>>().ok_or(TransportError::InvalidRequest)?.join("\n"),
                    _ => return Err(TransportError::InvalidRequest),
                };
                if !text.is_empty() {
                    if !system.is_empty() { system.push_str("\n\n"); }
                    system.push_str(&text);
                }
                continue;
            }
            Some("user") if message["content"].is_string() => {
                let text = message["content"].take();
                message["content"] = json!([{"type":"text", "text":text}]);
            }
            None => return Err(TransportError::InvalidRequest),
            _ => {}
        }
        turns.push(message);
    }
    if system.is_empty() { system.push_str("Answer the user's request."); }
    turns[0] = json!({"role":"system", "content":system});
    *messages = turns;
    Ok(())
}

#[derive(Default)]
struct Choices {
    // None marks a finished choice; late deltas must not reopen it.
    states: BTreeMap<u64, Option<bool>>,
    terminal: Value,
    usage: Option<Value>,
    failed: bool,
}

impl Choices {
    fn line(&mut self, bytes: &[u8], cn: bool) -> io::Result<(Vec<u8>, bool)> {
        let line = std::str::from_utf8(bytes).map_err(|_| io::ErrorKind::InvalidData)?.trim();
        if line.strip_prefix("event:").is_some_and(|s| s.trim() == "error") {
            self.failed = true;
        }
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            return Ok((bytes.to_vec(), false));
        };
        if !cn && data == "[DONE]" { return Ok((bytes.to_vec(), false)); }
        if data == "[DONE]" {
            let mut out = String::new();
            if !self.failed {
                let choices: Vec<_> = self.states.iter().filter_map(|(&index, &state)| {
                    let reason = if state? { "tool_calls" } else { "stop" };
                    Some(json!({"index":index,"delta":{},"finish_reason":reason}))
                }).collect();
                if !choices.is_empty() {
                    self.terminal["choices"] = Value::Array(choices);
                    if let Some(usage) = self.usage.take() { self.terminal["usage"] = usage; }
                    out = format!("data: {}\n\n", self.terminal);
                }
            }
            out.push_str("data: [DONE]\n\n");
            return Ok((out.into_bytes(), true));
        }
        let Ok(mut chunk) = serde_json::from_str::<Value>(data) else {
            return Ok((bytes.to_vec(), false));
        };
        if frequency_limit(&chunk) {
            return Ok((format!("data: {LIMIT_ERROR}\n\n").into_bytes(), true));
        }
        if !cn { return Ok((bytes.to_vec(), false)); }
        self.failed |= !chunk["error"].is_null() || chunk["type"] == "error";
        if chunk["usage"].is_object() { self.usage = Some(chunk["usage"].clone()); }
        let mut changed = false;
        let mut active = false;
        if let Some(choices) = chunk.get_mut("choices").and_then(Value::as_array_mut) {
            for (position, choice) in choices.iter_mut().enumerate() {
                let index = choice["index"].as_u64().unwrap_or(position as u64);
                if choice["finish_reason"] == "" {
                    choice["finish_reason"] = Value::Null;
                    changed = true;
                }
                if !choice["finish_reason"].is_null() {
                    self.states.insert(index, None);
                } else if choice["delta"].is_object()
                    && let Some(tool) = self.states.entry(index).or_insert(Some(false))
                {
                    *tool |= choice["delta"]["tool_calls"].as_array().is_some_and(|a| !a.is_empty());
                    active = true;
                }
                if self.states.len() > MAX_CHOICES { return Err(io::ErrorKind::InvalidData.into()); }
            }
        }
        if active {
            self.terminal = json!({"object":"chat.completion.chunk"});
            for key in ["id", "model", "created"] {
                if let Some(value) = chunk.get(key) { self.terminal[key] = value.clone(); }
            }
        }
        Ok((if changed { format!("data: {chunk}\n").into_bytes() } else { bytes.to_vec() }, false))
    }
}

fn normalize(mut response: Response, cn: bool) -> Response {
    let mut result = http::Response::new(());
    *result.status_mut() = response.status();
    *result.headers_mut() = std::mem::take(response.headers_mut());
    result.headers_mut().remove(CONTENT_LENGTH);
    result.headers_mut().remove(CONTENT_ENCODING);
    let stream = async_stream::try_stream! {
        let mut pending = Vec::new();
        let mut state = Choices::default();
        while let Some(chunk) = response.chunk().await.map_err(|_| io::Error::from(io::ErrorKind::UnexpectedEof))? {
            for part in chunk.split_inclusive(|&b| b == b'\n') {
                if part.len() > MAX_LINE - pending.len() {
                    Err(io::Error::from(io::ErrorKind::InvalidData))?;
                }
                pending.extend_from_slice(part);
                if pending.ends_with(b"\n") {
                    let (line, done) = state.line(&pending, cn)?;
                    pending.clear();
                    yield line;
                    if done { return; }
                }
            }
        }
        if !pending.is_empty() {
            let (line, _) = state.line(&pending, cn)?;
            yield line;
        }
    };
    fn bounded<S: futures_util::Stream<Item = io::Result<Vec<u8>>> + Send + 'static>(s: S) -> Body {
        Body::wrap_stream(s)
    }
    result.map(|_| bounded(stream)).into()
}
