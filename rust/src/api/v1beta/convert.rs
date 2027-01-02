use axum::{
    Json,
    body::{Body, to_bytes},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde_json::{Value, json};

const MAX_RESPONSE: usize = 64 * 1024 * 1024;

fn text(content: &Value) -> String {
    content["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|part| part["text"].as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn request(body: &Value, model: &str, stream: bool) -> Value {
    let mut messages = Vec::new();
    let system = text(&body["systemInstruction"]);
    if !system.is_empty() {
        messages.push(json!({"role":"system","content":system}));
    }
    for content in body["contents"].as_array().into_iter().flatten() {
        let role = if content["role"] == "model" {
            "assistant"
        } else {
            "user"
        };
        messages.push(json!({"role":role,"content":text(content)}));
    }
    let mut out = json!({"model":model,"messages":messages,"stream":stream});
    for (key, target) in [
        ("maxOutputTokens", "max_tokens"),
        ("temperature", "temperature"),
        ("topP", "top_p"),
    ] {
        if let Some(value) = body["generationConfig"].get(key) {
            out[target] = value.clone();
        }
    }
    out
}

fn candidate(body: &Value, model: &str, stream: bool) -> Option<Value> {
    let choice = body["choices"].get(0).filter(|v| v.is_object())?;
    let message = &choice[if stream { "delta" } else { "message" }];
    let mut parts = Vec::new();
    if let Some(s) = message["reasoning_content"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        parts.push(json!({"text":s,"thought":true}));
    }
    let text = message["content"].as_str().unwrap_or_default();
    let reason = choice["finish_reason"].as_str().unwrap_or_default();
    if stream && parts.is_empty() && text.is_empty() && reason.is_empty() {
        return None;
    }
    if !stream || !text.is_empty() || parts.is_empty() {
        parts.push(json!({"text":text}));
    }
    let mut item = json!({"content":{"role":"model","parts":parts},"index":0});
    if !stream || !reason.is_empty() {
        item["finishReason"] = json!(match reason {
            "length" => "MAX_TOKENS",
            "content_filter" => "SAFETY",
            _ => "STOP",
        });
    }
    let mut out = json!({"candidates":[item]});
    let usage = &body["usage"];
    if !stream || (!reason.is_empty() && usage.is_object()) {
        let version = body["model"].as_str().filter(|v| !v.is_empty());
        out["modelVersion"] = json!(version.unwrap_or(model));
        if usage.is_object() {
            let count = |key: &str| usage[key].as_u64().unwrap_or_default();
            out["usageMetadata"] = json!({
                "promptTokenCount":count("prompt_tokens"),
                "candidatesTokenCount":count("completion_tokens"),
                "totalTokenCount":count("total_tokens")
            });
            let thoughts = &usage["completion_tokens_details"]["reasoning_tokens"];
            if thoughts.as_u64().unwrap_or_default() > 0 {
                out["usageMetadata"]["thoughtsTokenCount"] = thoughts.clone();
            }
        }
    }
    Some(out)
}

fn event(line: &[u8], model: &str) -> Option<String> {
    let data = line.strip_prefix(b"data:")?.trim_ascii();
    if data.is_empty() || data == b"[DONE]" {
        return None;
    }
    let value: Value = serde_json::from_slice(data).ok()?;
    let item = if !value["error"].is_null() {
        json!({"error":{"code":502,"status":"UNAVAILABLE","message":"Upstream stream failed"}})
    } else if value["candidates"].is_array() {
        value
    } else {
        candidate(&value, model, true)?
    };
    Some(format!("data: {item}\r\n\r\n"))
}

fn sse(body: Body, model: String) -> Response {
    let mut input = body.into_data_stream();
    let output = async_stream::stream! {
        let mut line = Vec::new();
        while let Some(chunk) = input.next().await {
            let chunk = match chunk {
                Ok(bytes) => bytes,
                Err(error) => { yield Err(error); return; }
            };
            for piece in chunk.split_inclusive(|&b| b == b'\n') {
                if line.len() + piece.len() > MAX_RESPONSE {
                    yield Err(axum::Error::new(std::io::Error::other("SSE line too long")));
                    return;
                }
                line.extend_from_slice(piece);
                if piece.ends_with(b"\n") {
                    if let Some(frame) = event(&line, &model) {
                        yield Ok(frame);
                    }
                    line.clear();
                }
            }
        }
        if let Some(frame) = event(&line, &model) {
            yield Ok(frame);
        }
    };
    (
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
            ("access-control-allow-origin", "*"),
        ],
        Body::from_stream(output),
    )
        .into_response()
}

pub(super) async fn response(response: Response, model: String, stream: bool) -> Response {
    if !response.status().is_success() {
        return response;
    }
    if stream {
        return sse(response.into_body(), model);
    }
    let (parts, body) = response.into_parts();
    let Ok(bytes) = to_bytes(body, MAX_RESPONSE).await else {
        return super::error(502, "Cannot read chat response");
    };
    let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    if value["candidates"].is_null() && value["error"].is_null() {
        value = candidate(&value, &model, false).unwrap_or(value);
    }
    (
        parts.status,
        [("access-control-allow-origin", "*")],
        Json(value),
    )
        .into_response()
}
