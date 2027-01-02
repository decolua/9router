use super::{count, text};
use crate::open_sse::{transformer::STREAM_STALL_TIMEOUT, utils::now_ms};
use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

// A process-local key keeps other OpenAI-compatible payloads out of this path.
static BUFFERED_FINAL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn final_key() -> &'static str {
    BUFFERED_FINAL.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

const MAX_LINE: usize = 8 * 1024 * 1024;
const MAX_RESPONSE: usize = 64 * 1024 * 1024;
const MAX_TOOLS: usize = 1024;
const BAD_GATEWAY: u16 = 502;

struct State {
    now: u128,
    model: String,
    started: bool,
    had_tool_calls: bool,
    calls: HashMap<u64, String>,
    next_index: u64,
    done: bool,
}

impl State {
    fn tool(&mut self, call: &Value) -> Result<Value, u16> {
        let function = &call["function"];
        if !function.is_object() {
            return Err(BAD_GATEWAY);
        }
        let supplied = call["id"].as_str().filter(|id| !id.is_empty());
        let index = function["index"]
            .as_u64()
            .or_else(|| call["index"].as_u64())
            .or_else(|| {
                supplied.and_then(|id| self.calls.iter().find_map(|(&i, v)| (v == id).then_some(i)))
            })
            .unwrap_or(self.next_index);
        self.next_index = self
            .next_index
            .max(index.checked_add(1).ok_or(BAD_GATEWAY)?);
        let mut delta = json!({"index":index,"function":{}});
        if let Some(id) = self.calls.get(&index) {
            if supplied.is_some_and(|s| s != id) {
                return Err(BAD_GATEWAY);
            }
        } else {
            if self.calls.len() >= MAX_TOOLS {
                return Err(BAD_GATEWAY);
            }
            let id = supplied
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{index}_{}", self.now));
            delta["id"] = id.clone().into();
            delta["type"] = "function".into();
            delta["function"]["name"] = text(&function["name"]).into();
            self.calls.insert(index, id);
        }
        delta["function"]["arguments"] = match &function["arguments"] {
            Value::String(s) => s.clone().into(),
            Value::Null | Value::Bool(false) => "{}".into(),
            Value::Number(n) if n.as_f64() == Some(0.0) => "{}".into(),
            args => args.to_string().into(),
        };
        Ok(delta)
    }

    fn delta(&mut self, message: &Value) -> Result<Value, u16> {
        if !message.is_object() && !(self.done && message.is_null()) {
            return Err(BAD_GATEWAY);
        }
        let mut delta = json!({});
        for (from, to) in [("content", "content"), ("thinking", "reasoning_content")] {
            if !text(&message[from]).is_empty() {
                delta[to] = message[from].clone();
            }
        }
        if let Some(calls) = message["tool_calls"]
            .as_array()
            .filter(|c| !self.done || !c.is_empty())
        {
            let tools = calls
                .iter()
                .map(|c| self.tool(c))
                .collect::<Result<_, _>>()?;
            self.had_tool_calls = true;
            delta["tool_calls"] = Value::Array(tools);
        }
        if !self.started && delta != json!({}) {
            delta["role"] = "assistant".into();
            self.started = true;
        }
        Ok(delta)
    }

    fn line(&mut self, bytes: &[u8]) -> Result<Option<Bytes>, u16> {
        let line = std::str::from_utf8(bytes).map_err(|_| BAD_GATEWAY)?;
        let line = line.trim().trim_start_matches('\u{feff}').trim_start();
        if line.is_empty() {
            return Ok(None);
        }
        let event: Value = serde_json::from_str(line).map_err(|_| BAD_GATEWAY)?;
        if !event["error"].is_null() {
            let status = &event["error"]["status"];
            return Err(status
                .as_u64()
                .or_else(|| status.as_str()?.trim().parse().ok())
                .filter(|n| (400..=599).contains(n))
                .map_or(BAD_GATEWAY, |n| n as u16));
        }
        if !self.started && event["choices"][0]["message"].is_object() {
            let mut event = event;
            let choices = event["choices"].as_array_mut().ok_or(BAD_GATEWAY)?;
            for choice in choices {
                if !choice["message"].is_object() { return Err(BAD_GATEWAY); }
                let message = choice.as_object_mut().and_then(|v| v.remove("message")).ok_or(BAD_GATEWAY)?;
                choice["delta"] = message;
                if choice["finish_reason"].is_null() { choice["finish_reason"] = "stop".into(); }
            }
            event["object"] = "chat.completion.chunk".into();
            self.done = true;
            return Ok(Some(Bytes::from(format!("data: {event}\n\ndata: [DONE]\n\n"))));
        }
        self.done = match event.get("done") {
            Some(value) => value.as_bool().ok_or(BAD_GATEWAY)?,
            None => false,
        };
        if !self.started && !text(&event["model"]).is_empty() {
            self.model = text(&event["model"]).to_owned();
        }
        let message = &event["message"];
        if !self.done && event.is_object() && message.is_null() {
            return Ok(None);
        }
        let delta = if self.done { json!({}) } else { self.delta(message)? };
        if !self.done && delta == json!({}) {
            return Ok(None);
        }
        let mut chunk = json!({"id":format!("chatcmpl-{}",self.now),"object":"chat.completion.chunk",
            "created":(self.now / 1000) as u64,"model":self.model,
            "choices":[{"index":0,"delta":delta,"finish_reason":null}]});
        if !self.done {
            return Ok(Some(Bytes::from(format!("data: {chunk}\n\n"))));
        }
        let reason = match text(&event["done_reason"]) {
            _ if self.had_tool_calls => "tool_calls",
            "tool_calls" | "tool_use" => "tool_calls",
            "length" | "max_tokens" => "length",
            _ => "stop",
        };
        chunk["choices"][0]["finish_reason"] = reason.into();
        let input = count(&event["prompt_eval_count"]);
        let output = count(&event["eval_count"]);
        let cached = count(&event["prompt_eval_cached_count"]);
        chunk["usage"] = json!({"prompt_tokens":input,"completion_tokens":output,
            "total_tokens":input.saturating_add(output)});
        if cached > 0 {
            chunk["usage"]["prompt_tokens_details"]["cached_tokens"] = cached.into();
        }
        // Only the buffered client consumes the final message; SSE sees an empty delta.
        match self.delta(message) {
            Ok(delta) if delta == json!({}) && self.calls.is_empty() => {}
            Ok(delta) => chunk[final_key()] = delta,
            Err(_) => chunk[final_key()] = Value::Null,
        }
        Ok(Some(Bytes::from(format!(
            "data: {chunk}\n\ndata: [DONE]\n\n"
        ))))
    }
}

pub(crate) fn select_final(chunk: &mut Value, collecting: bool) -> bool {
    let Some(key) = BUFFERED_FINAL.get() else {
        return false;
    };
    let Some(delta) = chunk.as_object_mut().and_then(|obj| obj.remove(key.as_str())) else {
        return false;
    };
    if !collecting {
        return false;
    }
    if delta.is_null() {
        *chunk = error(BAD_GATEWAY);
        return false;
    }
    let choice = &mut chunk["choices"][0];
    if delta["tool_calls"].is_array() {
        choice["finish_reason"] = "tool_calls".into();
    }
    choice["delta"] = delta;
    true
}

fn error(status: u16) -> Value {
    json!({"error":{"message":"Ollama upstream error","type":"server_error","code":status,"status":status}})
}

// ChatCollector consumes this same SSE stream for non-streaming requests.
pub(crate) async fn convert(
    mut response: Response,
    model: &str,
    cancel: CancellationToken,
) -> Response {
    if !response.status().is_success() {
        return response;
    }
    if response.headers().get("content-type").and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next()).is_some_and(|s| s.trim().eq_ignore_ascii_case("text/event-stream")) {
        return response;
    }
    let mut state = State {
        now: now_ms(),
        model: if model.is_empty() { "ollama" } else { model }.to_owned(),
        started: false,
        had_tool_calls: false,
        calls: HashMap::new(),
        next_index: 0,
        done: false,
    };
    let cancelled = cancel.clone();
    let mut output = Box::pin(async_stream::try_stream! {
        let mut pending = Vec::new();
        let mut remaining = MAX_RESPONSE;
        loop {
            let read = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(499u16),
                result = response.chunk() => result.map_err(|_| BAD_GATEWAY),
            }?;
            let Some(bytes) = read else {
                if let Some(chunk) = state.line(&pending)? {
                    yield chunk;
                }
                if !state.done {
                    Err(BAD_GATEWAY)?;
                }
                break;
            };
            for part in bytes.split_inclusive(|&b| b == b'\n') {
                if cancel.is_cancelled() {
                    Err(499u16)?;
                }
                // Charge each record separately so packet boundaries cannot hide prior output.
                remaining = remaining.checked_sub(part.len()).ok_or(BAD_GATEWAY)?;
                if part.len() > MAX_LINE - pending.len() {
                    Err(BAD_GATEWAY)?;
                }
                pending.extend_from_slice(part);
                if part.last() == Some(&b'\n') {
                    if !state.started && pending.trim_ascii_start().starts_with(b"{")
                        && serde_json::from_slice::<Value>(&pending).is_err_and(|err|err.is_eof()) { continue; }
                    let chunk = state.line(&pending)?;
                    pending.clear();
                    if let Some(chunk) = chunk {
                        yield chunk;
                    }
                    if state.done {
                        return;
                    }
                }
            }
        }
    });
    let first = match timeout(STREAM_STALL_TIMEOUT, output.next()).await {
        Ok(Some(result)) => result,
        Ok(None) => Err(BAD_GATEWAY),
        Err(_) => Err(504u16),
    };
    let first = match first {
        Ok(bytes) => bytes,
        Err(status) => {
            let mut result = http::Response::new(Body::from(error(status).to_string()));
            *result.status_mut() =
                http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
            result.headers_mut().insert(
                "content-type",
                http::HeaderValue::from_static("application/json"),
            );
            return result.into();
        }
    };
    let body = async_stream::stream! {
        yield Ok::<_, std::io::Error>(first);
        loop {
            let status = match timeout(STREAM_STALL_TIMEOUT, output.next()).await {
                Ok(Some(Ok(bytes))) => {
                    yield Ok(bytes);
                    continue;
                }
                Ok(None) => break,
                Ok(Some(Err(499))) if cancelled.is_cancelled() => {
                    yield Err(std::io::Error::from(std::io::ErrorKind::Interrupted));
                    break;
                }
                Ok(Some(Err(status))) => status,
                Err(_) => 504,
            };
            yield Ok(Bytes::from(format!("data: {}\n\n", error(status))));
            break;
        }
    };
    let mut result = http::Response::new(Body::wrap_stream(body));
    result.headers_mut().insert(
        "content-type",
        http::HeaderValue::from_static("text/event-stream"),
    );
    result.into()
}
