use super::TransportError;
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use reqwest::{Body, Response, header::CONTENT_TYPE};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const MAX_BYTES: usize = 256 * 1024;
const MAX_EVENTS: usize = 16;
const MAX_WAIT: Duration = Duration::from_secs(4 * 60);
const INVALID: &str = "invalid_encrypted_content";
const CAPACITY: [&str; 2] = ["selected model is at capacity", "model_at_capacity"];
const OVERLOAD: [&str; 2] = ["server_is_overloaded", "service_unavailable_error"];

pub(super) enum ResultKind {
    Forward(Response),
    Busy(String, bool, bool),
}

pub(super) fn error(status: u16, message: &str) -> Response {
    let code = match status {
        400 => INVALID,
        503 => "service_unavailable",
        _ => "upstream_error",
    };
    let kind = if status >= 500 {
        "server_error"
    } else {
        "invalid_request_error"
    };
    let body = json!({"error":{"message":message,"type":kind,"code":code}});
    let mut response = http::Response::new(Body::from(body.to_string()));
    *response.status_mut() =
        http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(
        CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response.into()
}

fn rejected(err: &Value) -> bool {
    if err["code"] == INVALID {
        return true;
    }
    let message = err
        .as_str()
        .or_else(|| err["message"].as_str())
        .unwrap_or_default()
        .chars()
        .take(2000)
        .collect::<String>()
        .to_ascii_lowercase();
    ["encrypted content", "encrypted_content"]
        .iter()
        .any(|key| {
            message.split_once(*key).is_some_and(|(_, tail)| {
                [
                    "could not be verified",
                    "could not be decrypted",
                    "was not issued to this caller",
                ]
                .iter()
                .any(|p| tail.find(*p).is_some_and(|n| n <= 200))
            })
        })
}

enum Frame {
    Hold(bool),
    Release,
    Stop(ResultKind),
}

fn classify(frame: &str) -> Frame {
    let data = frame
        .lines()
        .filter_map(|l| l.strip_prefix("data:").map(str::trim_start))
        .collect::<Vec<_>>()
        .join("\n");
    if data.trim().is_empty() {
        return Frame::Hold(false);
    }
    let Ok(payload) = serde_json::from_str::<Value>(&data) else {
        return Frame::Release;
    };
    let event = frame
        .lines()
        .find_map(|l| l.strip_prefix("event:").map(str::trim))
        .filter(|s| !s.is_empty())
        .or_else(|| payload["type"].as_str())
        .unwrap_or_default();
    let err = if event == "response.failed" && !payload["response"]["error"].is_null() {
        &payload["response"]["error"]
    } else if !payload["error"].is_null() {
        &payload["error"]
    } else if payload["type"] == "error" {
        &payload
    } else {
        &Value::Null
    };
    if !err.is_null() || matches!(event, "error" | "response.failed") {
        if rejected(err) {
            return Frame::Stop(ResultKind::Forward(error(400, INVALID)));
        }
        let kind = err["type"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let code = err["code"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let message = err
            .as_str()
            .or_else(|| err["message"].as_str())
            .unwrap_or_default();
        let text = format!("{kind} {code} {message}").to_ascii_lowercase();
        let matched = if matches!(
            kind.as_str(),
            "service_unavailable_error" | "rate_limit_error"
        ) || matches!(
            code.as_str(),
            "server_is_overloaded" | "rate_limit_exceeded"
        ) {
            Some(if code.is_empty() {
                kind.as_str()
            } else {
                code.as_str()
            })
        } else {
            CAPACITY
                .into_iter()
                .chain(OVERLOAD)
                .find(|p| text.contains(*p))
        };
        if let Some(hit) = matched {
            let msg = if message.is_empty() { hit } else { message };
            return Frame::Stop(ResultKind::Busy(
                msg.to_owned(),
                true,
                CAPACITY.contains(&hit),
            ));
        }
        return Frame::Release;
    }
    match event {
        "keepalive" => Frame::Hold(false),
        "response.created"
        | "response.in_progress"
        | "response.metadata"
        | "codex.rate_limits"
        | "codex.response.metadata" => Frame::Hold(true),
        _ => Frame::Release,
    }
}

fn restore(response: Response, chunks: Vec<Bytes>) -> Response {
    let mut restored = http::Response::new(());
    *restored.status_mut() = response.status();
    *restored.version_mut() = response.version();
    *restored.headers_mut() = response.headers().clone();
    let prefix = stream::iter(chunks.into_iter().map(Ok::<Bytes, reqwest::Error>));
    restored
        .map(|_| Body::wrap_stream(prefix.chain(response.bytes_stream())))
        .into()
}

pub(crate) fn responses_json_idle() -> Duration {
    Duration::from_millis(
        std::env::var("RESPONSES_JSON_IDLE_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(120_000),
    )
}

pub(super) async fn peek(
    mut response: Response,
    buffered: bool,
) -> Result<ResultKind, TransportError> {
    let bad = response.status() == 400;
    if !response.status().is_success() && !bad {
        return Ok(ResultKind::Forward(response));
    }
    let sse = !bad
        && response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_none_or(|s| s.is_empty() || s.contains("text/event-stream"));
    let idle = responses_json_idle();
    let start = Instant::now();
    let mut chunks = Vec::new();
    let mut pending = Vec::new();
    let mut bytes = 0;
    let mut handshakes = 0;
    let mut observed_sse = false;
    let mut cursor = 0;
    'read: while bytes < MAX_BYTES {
        let next = if sse && buffered {
            match tokio::time::timeout(idle, response.chunk()).await {
                Ok(result) => result,
                Err(_) => {
                    return Ok(ResultKind::Forward(error(
                        504,
                        "Upstream Responses stream stalled while preparing JSON",
                    )));
                }
            }
        } else {
            response.chunk().await
        };
        let Some(chunk) = next.map_err(|_| TransportError::DeliveryUnknown)? else {
            if sse && let Frame::Stop(result) = classify(&String::from_utf8_lossy(&pending)) {
                return Ok(result);
            }
            if bad
                && let Ok(payload) = serde_json::from_slice::<Value>(&pending)
                && (rejected(&payload["error"]) || rejected(&payload))
            {
                return Ok(ResultKind::Forward(error(400, INVALID)));
            }
            break;
        };
        bytes += chunk.len();
        pending.extend_from_slice(&chunk);
        chunks.push(chunk);
        if bad {
            continue;
        }
        if !sse {
            let text = String::from_utf8_lossy(&pending).to_ascii_lowercase();
            if let Some(hit) = CAPACITY
                .into_iter()
                .chain(OVERLOAD)
                .find(|p| text.contains(*p))
            {
                let parsed = serde_json::from_slice::<Value>(&pending).unwrap_or_default();
                let message = parsed["error"]["message"]
                    .as_str()
                    .or_else(|| parsed["message"].as_str())
                    .unwrap_or(hit);
                return Ok(ResultKind::Busy(
                    message.to_owned(),
                    false,
                    CAPACITY.contains(&hit),
                ));
            }
            if text.contains("response.output_text.delta")
                || text.contains("response.function_call_arguments.delta")
            {
                break;
            }
            continue;
        }
        let mut consumed = 0;
        while cursor < pending.len() {
            let i = cursor;
            cursor += 1;
            if pending[i] != b'\n' {
                continue;
            }
            let slice = &pending[consumed..cursor];
            if !slice.ends_with(b"\n\n") && !slice.ends_with(b"\n\r\n") {
                continue;
            }
            consumed = cursor;
            observed_sse |= slice.split(|b| *b == b'\n').any(|line| line.starts_with(b"data:") || line.starts_with(b"event:"));
            match classify(&String::from_utf8_lossy(slice)) {
                Frame::Release => break 'read,
                Frame::Stop(result) => return Ok(result),
                Frame::Hold(handshake) => {
                    if handshake {
                        handshakes += 1;
                    }
                    if handshakes > MAX_EVENTS || start.elapsed() > MAX_WAIT {
                        break 'read;
                    }
                }
            }
        }
        pending.drain(..consumed);
        cursor -= consumed;
    }
    if observed_sse && response.headers().get(CONTENT_TYPE).is_none_or(|v| v.as_bytes().is_empty()) {
        response.headers_mut().insert(CONTENT_TYPE, http::HeaderValue::from_static("text/event-stream"));
    }
    Ok(ResultKind::Forward(restore(response, chunks)))
}
