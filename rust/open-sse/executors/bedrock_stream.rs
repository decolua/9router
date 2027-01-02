use super::aws_eventstream::{Decoder, Error as FrameError, Frame};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::convert::Infallible;

const DONE: &[u8] = b"data: [DONE]\n\n";
const STOP: &str = "message_stop";

#[derive(Clone, Copy)]
pub(super) enum Wire {
    Messages,
    Chat,
}

struct Failure {
    kind: String,
    message: &'static str,
}

impl Failure {
    fn protocol(message: &'static str) -> Self {
        Self { kind: "api_error".into(), message }
    }

    fn upstream(frame: &Frame, error: &Value) -> Self {
        // Preserve machine-readable error types, never echo free-form provider diagnostics.
        let kind = [
            frame.header(":exception-type"),
            frame.header(":error-code"),
            error["type"].as_str(),
            error["code"].as_str(),
        ].into_iter().flatten()
            .find(|name| {
                !name.is_empty() && name.len() <= 128 && name.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'#' | b':')
                })
            })
            .unwrap_or("api_error");
        Self { kind: kind.into(), message: "Bedrock returned an EventStream error" }
    }

    fn event(self, wire: Wire) -> Bytes {
        let Self { kind, message } = self;
        let data = match wire {
            Wire::Messages => json!({"type":"error","error":{"type":kind,"message":message}}),
            Wire::Chat => json!({"error":{"type":kind,"message":message,"code":kind}}),
        };
        let prefix = match wire {
            Wire::Messages => "event: error\n",
            Wire::Chat => "",
        };
        Bytes::from(format!("{prefix}data: {data}\n\n"))
    }
}

struct State {
    wire: Wire,
    stop: Option<Bytes>,
    finished_choice: bool,
}

impl State {
    fn accept(&mut self, frame: Frame) -> Result<Option<Bytes>, Failure> {
        if matches!(frame.header(":message-type"), Some("exception" | "error"))
            || frame.header(":exception-type").is_some()
            || frame.header(":error-code").is_some()
        {
            let error = serde_json::from_slice(&frame.payload).unwrap_or(Value::Null);
            return Err(Failure::upstream(&frame, &error));
        }
        if frame.header(":event-type") != Some("chunk") {
            return Ok(None);
        }
        let outer: Value = serde_json::from_slice(&frame.payload)
            .map_err(|_| Failure::protocol("Invalid Bedrock chunk envelope"))?;
        let encoded = outer["bytes"].as_str().filter(|s| !s.is_empty())
            .ok_or_else(|| Failure::protocol("Bedrock chunk frame carried no payload bytes"))?;
        let decoded = STANDARD.decode(encoded)
            .map_err(|_| Failure::protocol("Invalid Bedrock chunk encoding"))?;
        let inner: Value = serde_json::from_slice(&decoded)
            .map_err(|_| Failure::protocol("Invalid Bedrock chunk JSON"))?;
        if !inner["error"].is_null() || inner["type"] == "error" {
            return Err(Failure::upstream(&frame, &inner["error"]));
        }
        match self.wire {
            Wire::Messages => {
                let name = inner["type"].as_str().filter(|s| !s.is_empty())
                    .ok_or_else(|| Failure::protocol("Bedrock chunk decoded to an event with no type"))?;
                if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    return Err(Failure::protocol("Invalid Bedrock message event type"));
                }
                // Forward late accounting before the held stop, never a new content block.
                if self.stop.is_some() && !(name == "message_delta" && inner["usage"].is_object()
                    && (inner["delta"].is_null() || inner["delta"].as_object().is_some_and(|d| d.is_empty())))
                {
                    return Err(Failure::protocol("Bedrock chunk after message_stop"));
                }
                let event = Bytes::from(format!("event: {name}\ndata: {inner}\n\n"));
                // Readers may stop polling immediately on message_stop; verify EOF first.
                if name == STOP {
                    self.stop = Some(event);
                    return Ok(None);
                }
                Ok(Some(event))
            }
            Wire::Chat => {
                let choices = inner["choices"].as_array()
                    .ok_or_else(|| Failure::protocol("Bedrock chunk decoded without a `choices` array"))?;
                self.finished_choice |= choices.iter().any(|choice| {
                    choice["finish_reason"].as_str().is_some_and(|s| !s.trim().is_empty())
                });
                Ok(Some(Bytes::from(format!("data: {inner}\n\n"))))
            }
        }
    }

    fn finish(self) -> Result<Bytes, Failure> {
        match self.wire {
            Wire::Messages => self.stop.ok_or_else(|| Failure::protocol("Bedrock stream ended before message_stop")),
            Wire::Chat if self.finished_choice => Ok(Bytes::from_static(DONE)),
            Wire::Chat => Err(Failure::protocol("Bedrock stream ended before any choice reported a finish_reason")),
        }
    }
}

pub(super) fn convert(mut response: Response, wire: Wire) -> Response {
    let status = response.status();
    if !status.is_success() {
        return response;
    }
    // Pull directly from the body so dropping the downstream stream cancels the read.
    let output = async_stream::stream! {
        let mut decoder = Decoder::default();
        let mut state = State { wire, stop: None, finished_choice: false };
        let end = 'read: loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break decoder.finish()
                    .map_err(|_| Failure::protocol("Bedrock stream ended mid-frame"))
                    .and_then(|()| state.finish()),
                Err(_) => break Err(Failure::protocol("Bedrock stream read failed")),
            };
            let mut input = chunk.as_ref();
            while !input.is_empty() {
                let frame = match decoder.feed(&mut input) {
                    Ok(Some(frame)) => frame,
                    Ok(None) => break,
                    Err(error) => break 'read Err(Failure::protocol(match error {
                        FrameError::Limit => "Bedrock EventStream frame bounds are invalid",
                        FrameError::Corrupt => "Bedrock EventStream CRC mismatch or invalid frame",
                        FrameError::Truncated => "Bedrock stream ended mid-frame",
                    })),
                };
                match state.accept(frame) {
                    Ok(Some(event)) => yield Ok::<Bytes, Infallible>(event),
                    Ok(None) => continue,
                    Err(error) => break 'read Err(error),
                }
            }
        };
        drop(response);
        yield Ok(end.unwrap_or_else(|error| error.event(wire)));
    };
    let mut result = http::Response::new(Body::wrap_stream(output));
    *result.status_mut() = status;
    result.headers_mut().insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static("text/event-stream"));
    result.headers_mut().insert(http::header::CACHE_CONTROL, http::HeaderValue::from_static("no-cache"));
    result.into()
}
