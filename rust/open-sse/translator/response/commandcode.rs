use super::{count, text};
use crate::open_sse::{transformer::STREAM_STALL_TIMEOUT, utils::now_ms};
use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Error, ErrorKind};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const MAX_LINE: usize = 8 * 1024 * 1024;
const MAX_RESPONSE: usize = 64 * 1024 * 1024;
const MAX_TOOLS: usize = 1024;
const DONE: &str = "data: [DONE]\n\n";

fn usage(raw: &Value) -> Value {
    let input = count(&raw["inputTokens"]);
    let output = count(&raw["outputTokens"]);
    let total = raw["totalTokens"]
        .as_u64()
        .unwrap_or_else(|| input.saturating_add(output));
    let mut value = json!({"prompt_tokens":input,"completion_tokens":output,"total_tokens":total});
    for (from, to) in [
        ("cacheReadTokens", "cached_tokens"),
        ("cacheWriteTokens", "cache_creation_tokens"),
    ] {
        let n = count(&raw["inputTokenDetails"][from]);
        if n > 0 {
            value["prompt_tokens_details"][to] = n.into();
        }
    }
    value
}

fn reason(event: &Value) -> &str {
    match text(&event["finishReason"]) {
        "tool-calls" | "tool_use" => "tool_calls",
        "content-filter" => "content_filter",
        "" | "error" => "stop",
        other => other,
    }
}

#[derive(Clone, Copy)]
struct Rejected;

fn rejection_status(status: u16) -> bool {
    matches!(status, 400..=405 | 413 | 415 | 422 | 429)
}

pub(crate) fn rejected(response: &Response) -> bool {
    response.extensions().get::<Rejected>().is_some()
}

struct StreamFailure {
    status: u16,
    rejected: bool,
}

impl From<u16> for StreamFailure {
    fn from(status: u16) -> Self {
        Self { status, rejected: false }
    }
}

fn explicit_status(event: &Value) -> Option<u16> {
    let error = &event["error"];
    for field in [&event["statusCode"], &error["statusCode"], &error["status"]] {
        if let Ok(status) = field.as_str().map(str::trim).unwrap_or("").parse::<u16>() {
            if (400..=599).contains(&status) {
                return Some(status);
            }
        } else if let Some(status @ 400..=599) = field.as_u64() {
            return Some(status as u16);
        }
    }
    None
}

fn inferred_status(event: &Value) -> u16 {
    let error = &event["error"];
    let message = [error, &error["message"], &error["error"], &event["message"]]
        .into_iter()
        .find_map(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| message.contains(*w));
    if has(&["rate limit", "too many requests"]) {
        429
    } else if has(&["unauthorized", "invalid api key", "authentication"]) {
        401
    } else if has(&["payment required", "billing"]) {
        402
    } else if has(&["quota", "forbidden", "permission"]) {
        403
    } else if has(&["not found"]) {
        404
    } else {
        503
    }
}

struct Tool {
    index: usize,
    consolidated: bool,
}

struct State {
    id: String,
    created: u64,
    model: String,
    started: bool,
    pre_content: bool,
    calls: HashMap<String, Tool>,
    step: Option<String>,
    usage: Value,
    finished: bool,
}

impl State {
    fn end(&mut self) -> Result<Bytes, u16> {
        if self.step.is_none() {
            return Err(502);
        }
        Ok(self.finish(&Value::Null))
    }

    fn finish(&mut self, event: &Value) -> Bytes {
        self.finished = true;
        let reason = self.step.as_deref().unwrap_or_else(|| reason(event));
        let mut chunk = self.chunk(json!({}), Some(reason));
        let raw = event.get("totalUsage")
            .filter(|v| v.is_object())
            .or_else(|| event.get("usage").filter(|v| v.is_object()))
            .unwrap_or(&self.usage);
        if raw.is_object() {
            chunk["usage"] = usage(raw);
        }
        Bytes::from(format!("data: {chunk}\n\n{DONE}"))
    }

    fn chunk(&self, delta: Value, finish: Option<&str>) -> Value {
        json!({"id":self.id,"object":"chat.completion.chunk","created":self.created,"model":self.model,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]})
    }

    fn line(&mut self, bytes: &[u8]) -> Result<Option<Bytes>, StreamFailure> {
        let line = std::str::from_utf8(bytes).map_err(|_| 502u16)?;
        let line = line.trim().trim_start_matches('\u{feff}').trim_start();
        let data = line.strip_prefix("data:").unwrap_or(line).trim();
        if data == "[DONE]" {
            if self.step.is_some() {
                return self.end().map(Some).map_err(Into::into);
            }
            self.finished = true;
            return Ok(Some(Bytes::from_static(DONE.as_bytes())));
        }
        if !data.starts_with('{') {
            self.pre_content &= line.is_empty();
            return Ok(None);
        }
        let mut e: Value = serde_json::from_str(data).map_err(|_| 502u16)?;
        let kind = text(&e["type"]);
        self.pre_content &= e["usage"].is_null() && e["totalUsage"].is_null();
        if kind == "error" || !e["error"].is_null() {
            let status = explicit_status(&e);
            return Err(StreamFailure {
                status: status.unwrap_or_else(|| inferred_status(&e)),
                rejected: self.pre_content && kind == "error" && status.is_some_and(rejection_status),
            });
        }
        self.pre_content &= matches!(kind, "start" | "start-step");
        if kind == "abort"
            || (matches!(kind, "finish" | "finish-step") && text(&e["finishReason"]) == "error")
        {
            return Err(502u16.into());
        }
        if self.model.is_empty() {
            self.model = e["model"].as_str().unwrap_or("commandcode").to_owned();
        }
        let mut delta = match kind {
            "start-step" => {
                self.step = None;
                self.usage = Value::Null;
                return Ok(None);
            }
            "text-delta" | "reasoning-delta" => {
                let mut value = text(&e["text"]);
                if value.is_empty() {
                    value = text(&e["delta"]);
                }
                if value.is_empty() {
                    return Ok(None);
                }
                if kind == "reasoning-delta" {
                    json!({"reasoning_content":value})
                } else {
                    json!({"content":value})
                }
            }
            "tool-input-start" | "tool-call" | "tool-input-delta" => {
                let ids = if kind == "tool-call" {
                    [&e["toolCallId"], &e["id"]]
                } else {
                    [&e["id"], &e["toolCallId"]]
                };
                let id = ids
                    .into_iter()
                    .find_map(|v| v.as_str().filter(|s| !s.is_empty()));
                if kind == "tool-input-delta" {
                    let Some(tool) = id.and_then(|id| self.calls.get(id)) else {
                        return Ok(None);
                    };
                    if tool.consolidated {
                        return Ok(None);
                    }
                    let args = match text(&e["delta"]) {
                        "" => text(&e["inputTextDelta"]),
                        args => args,
                    };
                    json!({"tool_calls":[{"index":tool.index,"function":{"arguments":args}}]})
                } else {
                    let index = self.calls.len();
                    let id = id.map(str::to_owned)
                        .unwrap_or_else(|| format!("call_{index}_{}", now_ms()));
                    let consolidated = kind == "tool-call";
                    // A streamed call owns its arguments even if no delta arrived.
                    if let Some(tool) = self.calls.get_mut(&id) {
                        tool.consolidated |= consolidated;
                        return Ok(None);
                    }
                    if index >= MAX_TOOLS {
                        return Err(502u16.into());
                    }
                    self.calls.insert(id.clone(), Tool { index, consolidated });
                    let args = match (kind, &e["input"]) {
                        ("tool-input-start", _) => String::new(),
                        (_, Value::String(s)) => s.clone(),
                        (_, Value::Null) => "{}".into(),
                        (_, input) => input.to_string(),
                    };
                    json!({"tool_calls":[{"index":index,"id":id,"type":"function","function":{"name":text(&e["toolName"]),"arguments":args}}]})
                }
            }
            "finish-step" => {
                self.step = Some(reason(&e).to_owned());
                if e["usage"].is_object() {
                    self.usage = e["usage"].take();
                }
                return Ok(None);
            }
            "finish" => return Ok(Some(self.finish(&e))),
            _ => return Ok(None),
        };
        if kind != "tool-input-delta" {
            self.step = None;
            self.usage = Value::Null;
        }
        if !self.started {
            delta["role"] = "assistant".into();
            self.started = true;
        }
        let chunk = self.chunk(delta, None);
        Ok(Some(Bytes::from(format!("data: {chunk}\n\n"))))
    }
}

// Both client modes consume OpenAI SSE; ChatCollector handles the JSON path.
pub(crate) async fn convert(
    mut response: Response,
    model: &str,
    cancel: CancellationToken,
) -> Response {
    if !response.status().is_success() {
        if rejection_status(response.status().as_u16()) {
            response.extensions_mut().insert(Rejected);
        }
        return response;
    }
    let now = now_ms();
    let mut state = State {
        id: format!("chatcmpl-{now}"),
        created: (now / 1000) as u64,
        model: model.to_owned(),
        started: false,
        pre_content: true,
        calls: HashMap::new(),
        step: None,
        usage: Value::Null,
        finished: false,
    };
    let body_cancel = cancel.clone();
    let mut output = Box::pin(async_stream::try_stream! {
        let mut pending = Vec::new();
        let mut remaining = MAX_RESPONSE;
        while !state.finished {
            let read = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(499u16),
                result = timeout(STREAM_STALL_TIMEOUT, response.chunk()) => {
                    result.map_err(|_| 504u16).and_then(|r| r.map_err(|_| 502u16))
                },
            }?;
            let Some(bytes) = read else {
                // Flush the last NDJSON record without counting a synthetic newline.
                if !pending.is_empty() {
                    if let Some(chunk) = state.line(&pending)? {
                        yield chunk;
                    }
                }
                if cancel.is_cancelled() {
                    Err(499u16)?;
                }
                if !state.finished {
                    yield state.end()?;
                }
                return;
            };
            remaining = remaining.checked_sub(bytes.len()).ok_or(502u16)?;
            for part in bytes.split_inclusive(|&b| b == b'\n') {
                if cancel.is_cancelled() {
                    Err(499u16)?;
                }
                if part.len() > MAX_LINE - pending.len() {
                    Err(502u16)?;
                }
                pending.extend_from_slice(part);
                if part.last() == Some(&b'\n') {
                    let chunk = state.line(&pending)?;
                    pending.clear();
                    if let Some(chunk) = chunk {
                        yield chunk;
                    }
                    if state.finished {
                        return;
                    }
                }
            }
        }
    });
    let first = match timeout(STREAM_STALL_TIMEOUT, output.next()).await {
        Ok(Some(Ok(bytes))) => bytes,
        Ok(Some(Err(status))) => return failure(status),
        Ok(None) => return failure(502u16.into()),
        Err(_) => return failure(504u16.into()),
    };
    let guard = body_cancel.drop_guard();
    let body = async_stream::stream! {
        let _guard = guard;
        yield Ok::<_, Error>(first);
        while let Some(item) = output.next().await {
            yield item.map_err(|err: StreamFailure| match err.status {
                499 => Error::from(ErrorKind::Interrupted),
                _ => Error::from(ErrorKind::InvalidData),
            });
        }
    };
    let mut result = http::Response::new(Body::wrap_stream(body));
    result.headers_mut().insert(
        "content-type",
        http::HeaderValue::from_static("text/event-stream"),
    );
    result.into()
}

fn failure(StreamFailure { status, rejected }: StreamFailure) -> Response {
    let kind = match status {
        401 => "authentication_error",
        402 => "billing_error",
        403 => "permission_error",
        404 => "invalid_request_error",
        429 => "rate_limit_error",
        _ => "server_error",
    };
    let error = json!({"error":{"message":"CommandCode upstream error","type":kind,"code":status,"status":status}});
    let mut response = http::Response::new(Body::from(error.to_string()));
    if rejected {
        response.extensions_mut().insert(Rejected);
    }
    *response.status_mut() =
        http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(
        "content-type",
        http::HeaderValue::from_static("application/json"),
    );
    response.into()
}
