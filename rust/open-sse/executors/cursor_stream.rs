//! Normalize decoded Cursor frames after the caller has settled any retries.
use super::{TransportError, cursor_frames::Decoder};
use crate::open_sse::utils::{estimate_usage, input_tokens, now_ms};
use futures_util::{Stream, StreamExt};
use http::StatusCode;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio_util::sync::CancellationToken;

const MAX_AGENT_BYTES: usize = 8 * 1024 * 1024;
const MAX_BUFFERED_BYTES: usize = 64 * 1024 * 1024;
const AGENT_EOF: &str = "Cursor AgentService stream ended unexpectedly";
const DONE: &str = "data: [DONE]\n\n";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Buffer,
    Agent,
}

fn response(status: StatusCode, data: impl Into<Body>, stream: bool) -> Response {
    let mut result = http::Response::<Body>::new(data.into());
    *result.status_mut() = status;
    let headers = result.headers_mut();
    if stream {
        headers.insert(
            "content-type",
            http::HeaderValue::from_static("text/event-stream"),
        );
        headers.insert("cache-control", http::HeaderValue::from_static("no-cache"));
        headers.insert("connection", http::HeaderValue::from_static("keep-alive"));
    } else {
        headers.insert(
            "content-type",
            http::HeaderValue::from_static("application/json"),
        );
    }
    result.into()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn buffer_error(error: &Value) -> Response {
    // Decoder forwards JSON trailers, not protobuf rate-limit messages.
    let debug = &error["details"][0]["debug"];
    let details = &debug["details"];
    let message = [&details["title"], &details["detail"], &error["message"]]
        .into_iter()
        .map(text)
        .find(|s| !s.is_empty())
        .unwrap_or("API Error");
    let code = debug["error"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let (status, kind) = if error["code"] == "resource_exhausted" {
        (StatusCode::TOO_MANY_REQUESTS, "rate_limit_error")
    } else {
        (StatusCode::BAD_REQUEST, "api_error")
    };
    let payload = json!({"error":{"message":message,"type":kind,"code":code}});
    response(status, payload.to_string(), false)
}

struct Tool<'a> {
    id: &'a str,
    name: &'a str,
    args: String,
    finalized: bool,
}

fn call(id: &str, name: &str, args: &str) -> Value {
    json!({"id":id,"type":"function","function":{"name":name,"arguments":args}})
}

struct Output<'a> {
    id: String,
    created: u64,
    model: &'a str,
    sse: String,
    started: bool,
}

impl Output<'_> {
    fn chunk(&mut self, delta: Value, reason: Option<&str>, usage: Option<Value>) {
        let mut frame = json!({
            "id":self.id,"created":self.created,"model":self.model,"object":"chat.completion.chunk",
            "choices":[{"index":0,"delta":delta,"finish_reason":reason}]
        });
        if let Some(usage) = usage {
            frame["usage"] = usage;
        }
        self.sse.push_str("data: ");
        self.sse.push_str(&frame.to_string());
        self.sse.push_str("\n\n");
    }

    fn content(&mut self, value: &str, agent: bool) {
        let mut delta = json!({"content":value});
        if !agent && !self.started {
            self.started = true;
            delta["role"] = "assistant".into();
        }
        self.chunk(delta, None, None);
    }
}

fn output(model: &str, agent: bool) -> Output<'_> {
    let now = now_ms();
    let prefix = if agent { "msg_" } else { "cursor-" };
    Output {
        id: format!("chatcmpl-{prefix}{now}"),
        created: (now / 1000) as u64,
        model,
        sse: String::new(),
        started: false,
    }
}

fn agent_error(out: &mut Output<'_>, message: &str) {
    let error = json!({"error":{"message":message,"type":"api_error"}});
    out.sse.push_str(&format!("data: {error}\n\n"));
}

// Returns true for the first terminal event, before the caller appends DONE.
fn agent_event(out: &mut Output<'_>, event: &Value) -> bool {
    let value = &event["value"];
    let kind = text(&event["type"]);
    let reason = text(&event["finishReason"]);
    let id = text(&value["id"]);
    let name = text(&value["name"]);
    let args = text(&value["arguments"]);
    let size = [out.model, text(value), reason, id, name, args]
        .iter()
        .fold(0usize, |sum, part| sum.saturating_add(part.len()));
    if size > MAX_AGENT_BYTES {
        agent_error(out, "Cursor AgentService event too large");
        return true;
    }
    match kind {
        "text" if !text(value).is_empty() => out.content(text(value), true),
        "thinking" if !text(value).is_empty() => {
            out.chunk(json!({"reasoning_content":value}), None, None);
        }
        "tool_call" => {
            let mut item = call(id, name, args);
            item["index"] = 0.into();
            out.chunk(json!({"tool_calls":[item]}), None, None);
        }
        "done" => {
            let reason = if reason.is_empty() { "stop" } else { reason };
            out.chunk(json!({}), Some(reason), None);
            return true;
        }
        "error" => {
            agent_error(out, text(value));
            return true;
        }
        _ => {}
    }
    false
}

// Pass a turn-local token shared with the producer, never the parent request token.
pub(super) fn agent_stream(
    events: impl Stream<Item = Value> + Send + 'static,
    model: &str,
    cancel: CancellationToken,
) -> Response {
    let guard = cancel.clone().drop_guard();
    let model = model.to_owned();
    let stream = async_stream::stream! {
        let mut events = Box::pin(events);
        let mut out = output(&model, true);
        loop {
            let next = tokio::select! {
                // Cancellation is an abort; the producer signals normal completion with done.
                biased;
                _ = cancel.cancelled() => return,
                event = events.next() => event,
            };
            if cancel.is_cancelled() {
                return;
            }
            let terminal = match next {
                Some(event) => agent_event(&mut out, &event),
                None => {
                    agent_error(&mut out, AGENT_EOF);
                    true
                }
            };
            if terminal {
                break;
            }
            if !out.sse.is_empty() {
                yield Ok::<_, std::io::Error>(std::mem::take(&mut out.sse));
            }
        }
        if cancel.is_cancelled() {
            return;
        }
        drop(events);
        drop(guard);
        out.sse.push_str(DONE);
        yield Ok(out.sse);
    };
    response(StatusCode::OK, Body::wrap_stream(stream), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dropping_response_cancels_producer_before_or_after_first_chunk() {
        for started in [false, true] {
            let cancel = CancellationToken::new();
            let events = futures_util::stream::iter([
                json!({"type":"text","value":"first"}),
                json!({"type":"done"}),
            ]);
            let mut response = agent_stream(events, "agent", cancel.clone());
            if started {
                assert!(response.chunk().await.unwrap().is_some());
            }
            assert!(!cancel.is_cancelled());
            drop(response);
            assert!(cancel.is_cancelled());
        }
    }

    #[tokio::test]
    async fn producer_cancellation_skips_ready_events_and_trailer() {
        let cancel = CancellationToken::new();
        let events = futures_util::stream::iter([
            json!({"type":"text","value":"first"}),
            json!({"type":"done"}),
        ]).inspect(|event| assert_eq!(event["type"], "text"));
        let mut response = agent_stream(events, "agent", cancel.clone());
        assert!(response.chunk().await.unwrap().is_some());
        cancel.cancel();
        assert!(response.chunk().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn cancellation_during_poll_suppresses_current_event() {
        let cancel = CancellationToken::new();
        let producer = cancel.clone();
        let events = futures_util::stream::once(async move {
            producer.cancel();
            json!({"type":"text","value":"late"})
        });
        let response = agent_stream(events, "agent", cancel);
        assert!(response.bytes().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn agent_emits_only_the_first_terminal_event() {
        for terminal in [Some(json!({"type":"done"})), Some(json!({"type":"error","value":"failed"})), None] {
            let mut events = vec![json!({"type":"text","value":"first"})];
            if let Some(event) = &terminal {
                events.push(event.clone());
                events.push(json!({"type":"text","value":"late"}));
                events.push(json!({"type":"done"}));
            }
            let cancel = CancellationToken::new();
            let response = agent_stream(futures_util::stream::iter(events), "agent", cancel.clone());
            let data = response.text().await.unwrap();
            assert!(cancel.is_cancelled());
            assert!(data.ends_with(DONE));
            assert_eq!(data.matches(DONE).count(), 1);
            assert_eq!(data.matches("first").count(), 1);
            assert!(!data.contains("late"));
            let frames: Vec<Value> = data.strip_suffix(DONE).unwrap().split_terminator("\n\n")
                .map(|s| serde_json::from_str(s.strip_prefix("data: ").unwrap()).unwrap())
                .collect();
            assert_eq!(frames.len(), 2);
            match terminal {
                None => assert_eq!(frames[1]["error"]["message"], AGENT_EOF),
                Some(event) if event["type"] == "error" => assert_eq!(frames[1]["error"]["message"], "failed"),
                _ => assert_eq!(frames[1]["choices"][0]["finish_reason"], "stop"),
            }
        }
    }
}

fn trim_start(value: &str) -> &str {
    value.trim_start_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

enum StreamFailure {
    Transport(TransportError),
    Provider(Value),
}

pub(super) async fn buffer_stream(
    mut upstream: Response,
    model: &str,
    body: &Value,
) -> Result<Response, TransportError> {
    use StreamFailure::{Provider, Transport};
    use TransportError::{DeliveryUnknown, Timeout};

    let model = model.to_owned();
    let input = input_tokens(body);
    // Poll upstream only on demand; dropping the body drops the in-flight read too.
    let frames = async_stream::try_stream! {
        let mut decoder = Decoder::new(Mode::Buffer, &model);
        let mut out = output(&model, false);
        let mut indices = HashMap::new();
        let mut units = 0usize;
        let mut remaining = MAX_BUFFERED_BYTES;
        while !decoder.ended() {
            let Some(chunk) = upstream.chunk().await.map_err(|e| {
                Transport(if e.is_timeout() { Timeout } else { DeliveryUnknown })
            })? else { break };
            let mut bytes = &chunk[..];
            while !bytes.is_empty() && !decoder.ended() {
                let Some(mut event) = decoder.next_buffer(&mut bytes).map_err(|_| Transport(DeliveryUnknown))?
                else { continue };
                let error = &event["error"];
                if !error.is_null() {
                    // Cursor treats a provider trailer after usable output as a partial answer.
                    if !out.started {
                        Err(Provider(event["error"].take()))?;
                    }
                    break;
                }
                if let Some(tool) = event.get("toolCall").filter(|v| v.is_object()) {
                    let id = text(&tool["id"]);
                    let name = text(&tool["function"]["name"]);
                    let args = text(&tool["function"]["arguments"]);
                    let next = indices.len();
                    let index = *indices.entry(id.to_owned()).or_insert(next);
                    if !out.started {
                        out.content("", false);
                    }
                    if index == next || !args.is_empty() {
                        let mut item = call(id, name, args);
                        item["index"] = index.into();
                        out.chunk(json!({"tool_calls":[item]}), None, None);
                    }
                } else {
                    // A tool block takes precedence over text in the same frame.
                    for part in [text(&event["text"]), text(&event["thinking"])] {
                        if !part.is_empty() {
                            units += part.encode_utf16().count();
                            out.content(part, false);
                        }
                    }
                }
                if !out.sse.is_empty() {
                    remaining = remaining.checked_sub(out.sse.len()).ok_or(Transport(DeliveryUnknown))?;
                    yield std::mem::take(&mut out.sse);
                }
            }
        }
        decoder.finish().map_err(|_| Transport(DeliveryUnknown))?;
        drop(upstream);
        if !out.started {
            out.content("", false);
        }
        let reason = if indices.is_empty() { "stop" } else { "tool_calls" };
        out.chunk(json!({}), Some(reason), Some(estimate_usage(input, units)));
        out.sse.push_str(DONE);
        if out.sse.len() > remaining {
            Err(Transport(DeliveryUnknown))?;
        }
        yield out.sse;
    };
    // Delay HTTP 200 until the first visible delta or a validated empty completion.
    let mut frames = Box::pin(frames);
    let first = match frames.next().await {
        Some(Ok(data)) => data,
        Some(Err(Provider(error))) => return Ok(buffer_error(&error)),
        Some(Err(Transport(error))) => return Err(error),
        None => return Err(DeliveryUnknown),
    };
    let stream = async_stream::stream! {
        yield Ok::<_, std::io::Error>(first);
        while let Some(frame) = frames.next().await {
            match frame {
                Ok(data) => { yield Ok(data); }
                Err(_) => {
                    drop(frames);
                    let error = json!({"error":{"message":"Cursor stream interrupted","type":"api_error"}});
                    yield Ok(format!("data: {error}\n\n{DONE}"));
                    return;
                }
            }
        }
    };
    Ok(response(StatusCode::OK, Body::wrap_stream(stream), true))
}

pub(super) fn convert(events: &[Value], model: &str, body: &Value, mode: Mode) -> Response {
    let agent = mode == Mode::Agent;
    let out = output(model, agent);
    let composer = !agent
        && model
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .split('-')
            .next()
            .is_some_and(|s| s.eq_ignore_ascii_case("composer"));
    let mut content = String::new();
    let mut thinking = String::new();
    let mut indices = HashMap::new();
    let mut tools: Vec<Tool<'_>> = Vec::new();
    let mut calls = Vec::new();
    let mut finish = None;
    let mut ended = !agent;

    for event in events {
        let (tool, delta, thought) = if agent {
            let value = &event["value"];
            match text(&event["type"]) {
                "text" => (None, text(value), ""),
                "thinking" => (None, "", text(value)),
                "tool_call" => (Some(value), "", ""),
                "done" => {
                    ended = true;
                    finish = event["finishReason"].as_str().filter(|s| !s.is_empty());
                    break;
                }
                "error" => {
                    let error = json!({"error":{"message":text(value),"type":"api_error"}});
                    let status = if event["auth"] == true {
                        StatusCode::UNAUTHORIZED
                    } else {
                        StatusCode::BAD_REQUEST
                    };
                    return response(status, error.to_string(), false);
                }
                _ => continue,
            }
        } else {
            let error = &event["error"];
            if !error.is_null() {
                if !content.is_empty() || !indices.is_empty() {
                    break;
                }
                return buffer_error(error);
            }
            (
                event.get("toolCall").filter(|v| v.is_object()),
                text(&event["text"]),
                text(&event["thinking"]),
            )
        };

        if let Some(tool) = tool {
            let id = text(&tool["id"]);
            let function = if agent { tool } else { &tool["function"] };
            let name = text(&function["name"]);
            let args = text(&function["arguments"]);
            let next = indices.len();
            let index = *indices.entry(id).or_insert(next);
            if agent {
                calls.push(call(id, name, args));
            } else {
                if index == next {
                    tools.push(Tool {
                        id,
                        name,
                        args: String::new(),
                        finalized: false,
                    });
                }
                let entry = &mut tools[index];
                entry.args.push_str(args);
                if tool["isLast"] == true {
                    entry.finalized = true;
                    calls.push(call(id, entry.name, &entry.args));
                }
            }
            continue;
        }
        if !delta.is_empty() {
            content.push_str(delta);
        }
        if composer || agent {
            thinking.push_str(thought);
        }
    }

    if !ended {
        let error = json!({"error":{"message":AGENT_EOF,"type":"api_error"}});
        return response(StatusCode::BAD_GATEWAY, error.to_string(), false);
    }
    if composer && content.is_empty() {
        if let Some((_, suffix)) = thinking.rsplit_once("</think>") {
            content.push_str(trim_start(suffix));
        }
    }
    let reason = finish.unwrap_or(if indices.is_empty() {
        "stop"
    } else {
        "tool_calls"
    });
    let usage = || estimate_usage(input_tokens(body), content.encode_utf16().count());
    for tool in tools.into_iter().filter(|tool| !tool.finalized) {
        calls.push(call(tool.id, tool.name, &tool.args));
    }
    let mut message =
        json!({"role":"assistant","content":(!content.is_empty()).then_some(&content)});
    if agent && !thinking.is_empty() {
        message["reasoning_content"] = thinking.into();
    }
    if !calls.is_empty() {
        message["tool_calls"] = calls.into();
    }
    let completion = json!({
        "id":out.id,"object":"chat.completion","created":out.created,"model":model,
        "choices":[{"index":0,"message":message,"finish_reason":reason}],"usage":usage()
    });
    response(StatusCode::OK, completion.to_string(), false)
}
