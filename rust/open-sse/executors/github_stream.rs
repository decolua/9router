use crate::open_sse::utils::now_ms;
use bytes::Bytes;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Error, ErrorKind};

const MAX_LINE: usize = 8 * 1024 * 1024;
const DONE: &str = "data: [DONE]\n\n";

struct State {
    id: String,
    model: String,
    created: u64,
    usage: Value,
    calls: HashMap<u64, usize>,
    tool_names: Value,
    stream: bool,
    started: bool,
    finished: bool,
    done: bool,
}

impl State {
    fn usage(&mut self, usage: &Value) {
        if let Some(fields) = usage.as_object() {
            for (key, value) in fields {
                let key = match key.as_str() {
                    "input_tokens" => "prompt_tokens",
                    "output_tokens" => "completion_tokens",
                    "input_tokens_details" => "prompt_tokens_details",
                    "output_tokens_details" => "completion_tokens_details",
                    other => other,
                };
                self.usage[key] = value.clone();
            }
        }
    }

    fn line(&mut self, bytes: &[u8]) -> Result<String, Error> {
        let line = std::str::from_utf8(bytes)
            .map_err(|_| ErrorKind::InvalidData)?
            .trim();
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            return Ok(String::new());
        };
        if data == "[DONE]" {
            if !self.stream {
                return Ok(String::new());
            }
            self.done = true;
            return Ok(DONE.into());
        }
        if data.is_empty() {
            return Ok(String::new());
        }
        let e: Value = serde_json::from_str(data).map_err(|_| ErrorKind::InvalidData)?;
        let delta = &e["delta"];
        let response = &e["response"];
        let event = e["type"].as_str().unwrap_or_default();
        let key = e["index"]
            .as_u64()
            .or_else(|| e["output_index"].as_u64())
            .unwrap_or_default();
        let mut finish = None;
        let part = match event {
            "error" | "response.failed" => {
                self.done = true;
                let error = e
                    .get("error")
                    .or_else(|| response.get("error"))
                    .filter(|v| !v.is_null())
                    .unwrap_or(&e);
                return Ok(format!("data: {}\n\n", json!({"error":error})));
            }
            "message_start" | "response.created" => {
                let start = e.get("message").unwrap_or(response);
                if let Some(id) = start["id"].as_str() {
                    self.id = id.to_owned();
                }
                self.usage(&start["usage"]);
                json!({"role":"assistant","content":""})
            }
            "content_block_start" | "response.output_item.added" => {
                let block = e.get("content_block").unwrap_or(&e["item"]);
                if !matches!(block["type"].as_str(), Some("tool_use" | "function_call")) {
                    return Ok(String::new());
                }
                let index = self.calls.len();
                self.calls.insert(key, index);
                let id = block.get("call_id").unwrap_or(&block["id"]);
                let name = block["name"]
                    .as_str()
                    .and_then(|name| self.tool_names.get(name))
                    .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                    .unwrap_or(&block["name"]);
                json!({"tool_calls":[{"index":index,"id":id,"type":"function","function":{"name":name,"arguments":""}}]})
            }
            "content_block_delta" if delta["type"] == "text_delta" => {
                json!({"content":delta["text"]})
            }
            "content_block_delta" if delta["type"] == "thinking_delta" => {
                json!({"reasoning_content":delta["thinking"]})
            }
            "response.output_text.delta" => json!({"content":delta}),
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                json!({"reasoning_content":delta})
            }
            "content_block_delta" | "response.function_call_arguments.delta" => {
                let Some(args) = delta.as_str().or_else(|| delta["partial_json"].as_str()) else {
                    return Ok(String::new());
                };
                let index = self.calls.get(&key).ok_or(ErrorKind::InvalidData)?;
                json!({"tool_calls":[{"index":index,"function":{"arguments":args}}]})
            }
            "message_delta" | "message_stop" | "response.completed" | "response.incomplete" => {
                self.usage(e.get("usage").unwrap_or(&response["usage"]));
                let terminal = event != "message_delta";
                self.done = terminal && self.stream;
                let has_reason = delta["stop_reason"].as_str().is_some_and(|s| !s.is_empty());
                if !terminal && !has_reason && !self.finished {
                    self.started = true;
                    return Ok(String::new());
                }
                if self.finished {
                    let mut out = String::new();
                    if e["usage"].is_object() || response["usage"].is_object() {
                        let usage = self.snapshot();
                        let chunk = json!({"id":self.id,"created":self.created,"model":self.model,"object":"chat.completion.chunk","choices":[],"usage":usage});
                        out = format!("data: {chunk}\n\n");
                    }
                    if self.done {
                        out.push_str(DONE);
                    }
                    return Ok(out);
                }
                self.finished = true;
                finish = Some(match delta["stop_reason"].as_str() {
                    Some("max_tokens") => "length",
                    Some("tool_use") => "tool_calls",
                    _ if event == "response.incomplete" => "length",
                    _ if !self.calls.is_empty() => "tool_calls",
                    _ => "stop",
                });
                json!({})
            }
            _ => return Ok(String::new()),
        };
        self.started = true;
        let mut chunk = json!({"id":self.id,"created":self.created,"model":self.model,"object":"chat.completion.chunk","choices":[{"index":0,"delta":part,"finish_reason":finish}]});
        if finish.is_some() && self.usage.is_object() {
            chunk["usage"] = self.snapshot();
        }
        let mut out = format!("data: {chunk}\n\n");
        if self.done {
            out.push_str(DONE);
        }
        Ok(out)
    }

    fn snapshot(&self) -> Value {
        let mut usage = self.usage.clone();
        let count = |k: &str| self.usage[k].as_u64().unwrap_or_default();
        let total = count("prompt_tokens").saturating_add(count("completion_tokens"));
        usage["total_tokens"] = total.into();
        usage
    }
}

pub(super) fn convert(mut response: Response, model: &str, tool_names: Value, stream: bool) -> Response {
    let now = now_ms();
    let mut state = State {
        id: format!("chatcmpl-{now}"),
        model: model.to_owned(),
        created: (now / 1000) as u64,
        usage: Value::Null,
        calls: HashMap::new(),
        tool_names,
        stream,
        started: false,
        finished: false,
        done: false,
    };
    let mut result = http::Response::new(());
    *result.status_mut() = response.status();
    *result.version_mut() = response.version();
    *result.headers_mut() = response.headers().clone();
    for name in ["content-length", "content-encoding", "transfer-encoding"] {
        result.headers_mut().remove(name);
    }
    result.headers_mut().insert(
        "content-type",
        http::HeaderValue::from_static("text/event-stream"),
    );
    let output = async_stream::stream! {
        let mut pending = Vec::new();
        while !state.done {
            let (bytes, eof) = match response.chunk().await {
                Ok(Some(bytes)) => (bytes, false),
                Ok(None) => (Bytes::from_static(b"\n"), true),
                Err(_) => {
                    yield Err(Error::from(ErrorKind::ConnectionAborted));
                    return;
                }
            };
            for piece in bytes.split_inclusive(|&b| b == b'\n') {
                if pending.len().saturating_add(piece.len()) > MAX_LINE {
                    yield Err(Error::from(ErrorKind::InvalidData));
                    return;
                }
                pending.extend_from_slice(piece);
                if piece.last() == Some(&b'\n') {
                    match state.line(&pending) {
                        Ok(line) if !line.is_empty() => yield Ok(Bytes::from(line)),
                        Ok(_) => {}
                        Err(err) => {
                            yield Err(err);
                            return;
                        }
                    }
                    pending.clear();
                    if state.done { return; }
                }
            }
            if eof {
                // Buffered chat consumes empty bodies and completed turns without a sentinel.
                if state.stream || (state.started && !state.finished) {
                    yield Err(Error::from(ErrorKind::UnexpectedEof));
                }
                return;
            }
        }
    };
    result.map(|_| Body::wrap_stream(output)).into()
}
