use super::{Failure, chat};
use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{HeaderMap, Uri},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{collections::BTreeMap, io};

const MAX_BUFFER: usize = 32 * 1024 * 1024;
const MAX_CALLS: usize = 1024;
const STREAM_ERROR: Bytes = Bytes::from_static(b"{\"error\":\"Upstream stream failed\"}\n");

pub(super) async fn post(
    State(pool): State<SqlitePool>,
    uri: Uri,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    // Route malformed input through chat authentication without supplying a routable model.
    let body = serde_json::from_slice::<Value>(&raw).unwrap_or(Value::Null);
    drop(raw);
    let model = body["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("llama3.2")
        .to_owned();
    let streaming = body["stream"] != false;
    let response = match chat::handle(&pool, uri, &headers, body).await {
        Ok(response) if !response.status().is_success() => return response,
        Ok(response) => response,
        // Preserve Node's empty flush only for the missing-model compatibility case.
        Err(Failure(400, message)) if message == "Missing model" => {
            return (
                [
                    ("content-type", "application/x-ndjson"),
                    ("access-control-allow-origin", "*"),
                ],
                frame(&model, "", true, None),
            )
                .into_response();
        }
        Err(error) => return error.into_response(),
    };
    if response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|mime| mime.starts_with("application/json"))
    {
        return complete(response, &model, streaming).await;
    }
    let mut source = response.into_body().into_data_stream();
    let output = async_stream::try_stream! {
        let mut pending = Pending::default();
        let mut line = Vec::new();
        let mut finished = false;
        let mut calls = None;
        loop {
            let (chunk, eof) = match source.next().await {
                Some(Ok(chunk)) => (chunk, false),
                Some(Err(_)) => {
                    drop(source);
                    yield STREAM_ERROR;
                    return;
                }
                None if line.is_empty() => break,
                None => (Bytes::new(), true),
            };
            // Flush the buffered tail only on clean EOF, without charging an extra byte.
            let parts = chunk.split_inclusive(|byte| *byte == b'\n');
            for part in parts.chain(eof.then_some(&[][..])) {
                if part.len() > MAX_BUFFER - line.len() {
                    Err(io::Error::other("Ollama event too large"))?;
                }
                line.extend_from_slice(part);
                if !eof && !part.ends_with(b"\n") {
                    continue;
                }
                let complete = std::mem::take(&mut line);
                let Some(data) = complete.strip_prefix(b"data:") else {
                    continue;
                };
                let data = data.trim_ascii();
                if data == b"[DONE]" {
                    finished = true;
                    continue;
                }
                let Ok(event) = serde_json::from_slice::<Value>(data) else {
                    yield STREAM_ERROR;
                    return;
                };
                let choice = &event["choices"][0];
                if !event["error"].is_null()
                    || event["type"] == "error"
                    || choice["finish_reason"] == "error"
                {
                    drop(source);
                    // Only forward known transport messages, never raw provider diagnostics.
                    let message = event["error"]["message"]
                        .as_str()
                        .or_else(|| event["message"].as_str());
                    yield match message {
                        Some(text @ ("stream stall timeout" | "upstream connection lost")) => {
                            Bytes::from(format!("{}\n", json!({"error": text})))
                        }
                        _ => STREAM_ERROR,
                    };
                    return;
                }
                if finished {
                    continue;
                }
                let delta = &choice["delta"];
                if let Some(calls) = delta["tool_calls"].as_array() {
                    pending.append(calls)?;
                }
                let content = &delta["content"];
                if content.is_array() || content.as_str().is_some_and(|s| !s.is_empty()) {
                    yield frame(&model, content, false, None);
                }
                let reason = choice["finish_reason"].as_str();
                if reason == Some("stop") || (reason == Some("tool_calls") && !pending.calls.is_empty()) {
                    finished = true;
                    calls = (!pending.calls.is_empty()).then(|| std::mem::take(&mut pending).finish());
                }
            }
            if eof {
                break;
            }
        }
        yield frame(&model, "", true, calls);
    };
    let output = output.map(|item: io::Result<Bytes>| item);
    (
        [
            ("content-type", "application/x-ndjson"),
            ("access-control-allow-origin", "*"),
        ],
        Body::from_stream(output),
    )
        .into_response()
}

async fn complete(response: Response, model: &str, streaming: bool) -> Response {
    let invalid = || Failure(502, "Invalid chat response".into()).into_response();
    let Ok(bytes) = axum::body::to_bytes(response.into_body(), MAX_BUFFER).await else {
        return invalid();
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return invalid();
    };
    let message = &body["choices"][0]["message"];
    let calls = message["tool_calls"].as_array();
    let content = &message["content"];
    let has_content = content.is_string() || content.is_array();
    if !has_content && calls.is_none_or(Vec::is_empty) {
        return invalid();
    }
    let calls = if let Some(calls) = calls.filter(|list| !list.is_empty()) {
        if calls.len() > MAX_CALLS {
            return invalid();
        }
        let mut pending = Pending::default();
        if pending.append(calls).is_err() {
            return invalid();
        }
        Some(pending.finish())
    } else {
        None
    };
    let mime = if streaming {
        "application/x-ndjson"
    } else {
        "application/json"
    };
    (
        [("content-type", mime), ("access-control-allow-origin", "*")],
        if has_content {
            frame(model, content, true, calls)
        } else {
            frame(model, "", true, calls)
        },
    )
        .into_response()
}

fn parse_args(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
}

fn frame(model: &str, text: impl serde::Serialize, done: bool, calls: Option<Vec<Value>>) -> Bytes {
    let mut message = json!({"role": "assistant", "content": text});
    if let Some(calls) = calls {
        message["tool_calls"] = Value::Array(calls);
    }
    let mut line = json!({"model": model, "message": message, "done": done}).to_string();
    line.push('\n');
    line.into()
}

#[derive(Default)]
struct Pending {
    calls: BTreeMap<(bool, u64), (String, String)>,
    bytes: usize,
}

impl Pending {
    fn append(&mut self, calls: &[Value]) -> io::Result<()> {
        for (position, call) in calls.iter().enumerate() {
            let index = call["index"]
                .as_u64()
                .or_else(|| call["index"].as_str()?.parse::<u64>().ok());
            // Node groups all missing indices under one undefined key.
            let index = match index {
                Some(index) => (false, index),
                None if call.get("index").is_none() => (true, u64::MAX),
                None => (true, position as u64),
            };
            let function = &call["function"];
            let name = function["name"].as_str().unwrap_or_default();
            let encoded;
            let args = match &function["arguments"] {
                Value::String(raw) => raw.as_str(),
                value @ Value::Object(_) => {
                    encoded = value.to_string();
                    encoded.as_str()
                }
                _ => "",
            };
            self.bytes += name.len() + args.len();
            if self.bytes > MAX_BUFFER
                || (self.calls.len() >= MAX_CALLS && !self.calls.contains_key(&index))
            {
                return Err(io::Error::other("Ollama tool calls too large"));
            }
            let entry = self.calls.entry(index).or_default();
            entry.0.push_str(name);
            entry.1.push_str(args);
        }
        Ok(())
    }

    fn finish(self) -> Vec<Value> {
        self.calls
            .into_values()
            .map(|(name, args)| {
                let args = parse_args(&args);
                json!({"function": {"name": name, "arguments": args}})
            })
            .collect()
    }
}
