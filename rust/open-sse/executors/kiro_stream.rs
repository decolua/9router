//! Validate Kiro frames before release; never reuse partial tools across attempts.
use super::super::aws_eventstream;
use crate::open_sse::{providers, translator::kiro::ToolNames, utils::now_ms};
use bytes::Buf;
use bytes::Bytes;
use reqwest::{Body, Response};
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_RAW: usize = 64 * 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const MAX_TOOLS: usize = MAX_OUTPUT / 2;
const HEARTBEAT: std::time::Duration = std::time::Duration::from_secs(10);
const MAX_PARTS: usize = 16384;
const MAX_CALLS: usize = 1024;
const DEFAULT_CONTEXT_WINDOW: u32 = 200_000;
const DEFAULT_READ_MS: u64 = 200_000;
const FRAMES_PER_YIELD: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    Limit,
    Corrupt,
    Truncated,
    Upstream,
    Quota,
    Refused,
    Incomplete,
    UnknownStop,
    InvalidOutput,
    Empty,
    InvalidTool,
}

impl Failure {
    fn sse(self) -> Bytes {
        let (status, code, message) = match self {
            Self::Quota => (429, "kiro_upstream_eventstream_error", "Kiro quota exceeded"),
            Self::Upstream => (502, "kiro_upstream_eventstream_error", "Kiro upstream stream failed"),
            Self::Refused => (400, "kiro_terminal_refusal", "Kiro refused the response"),
            Self::Limit => (502, "kiro_integrity_buffer_exceeded", "Kiro stream limit exceeded"),
            Self::UnknownStop => (502, "kiro_unknown_stop_reason", "Unknown Kiro stop reason"),
            Self::Incomplete => (502, "kiro_terminal_incomplete", "Incomplete Kiro response"),
            Self::InvalidOutput => (502, "kiro_retryable_protocol_failure", "Invalid Kiro output"),
            Self::InvalidTool => (502, "invalid_kiro_tool_call", "Invalid Kiro tool call"),
            Self::Empty | Self::Corrupt | Self::Truncated => {
                (502, "kiro_missing_terminal", "Missing or invalid Kiro stream frame")
            }
        };
        let error = json!({"error":{"type":"upstream_error","status":status,"code":code,"message":message}});
        Bytes::from(format!("data: {error}\n\ndata: [DONE]\n\n"))
    }
}

type Result<T> = std::result::Result<T, Failure>;

pub(super) struct Turn {
    pub(super) deltas: Vec<Value>,
    pub(super) finish_reason: &'static str,
    pub(super) usage: Option<Value>,
}

fn quota_code(code: &str) -> bool {
    let code = code
        .rsplit('#')
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default();
    [
        "ThrottlingException",
        "TooManyRequestsException",
        "ServiceQuotaExceededException",
        "QuotaExceededException",
        "LimitExceededException",
        "RateLimitExceededException",
        "MonthlyRequestCountExceededException",
        "MONTHLY_REQUEST_COUNT_EXCEEDED",
        "quota_exceeded",
        "rate_limit_exceeded",
        "429",
    ]
    .iter()
    .any(|name| code.trim().eq_ignore_ascii_case(name))
}

fn upstream_failure(payload: &[u8]) -> Failure {
    let Ok(value) = serde_json::from_slice::<Value>(payload) else {
        return Failure::Upstream;
    };
    for source in [&value, &value["error"]] {
        if [
            "code",
            "errorCode",
            "__type",
            "type",
            "reason",
            "statusCode",
        ]
        .iter()
        .any(|key| {
            source[*key].as_str().is_some_and(quota_code) || source[*key].as_u64() == Some(429)
        }) {
            return Failure::Quota;
        }
    }
    Failure::Upstream
}

impl From<aws_eventstream::Error> for Failure {
    fn from(error: aws_eventstream::Error) -> Self {
        match error {
            aws_eventstream::Error::Limit => Self::Limit,
            aws_eventstream::Error::Corrupt => Self::Corrupt,
            aws_eventstream::Error::Truncated => Self::Truncated,
        }
    }
}

fn event_type(frame: &aws_eventstream::Frame) -> Result<&str> {
    let message = frame.header(":message-type");
    let event = frame.header(":event-type");
    let errors = [frame.header(":exception-type"), frame.header(":error-code")];
    if errors.iter().any(Option::is_some) || matches!(message, Some("error" | "exception")) {
        if errors.into_iter().flatten().any(quota_code) || event.is_some_and(quota_code) {
            return Err(Failure::Quota);
        }
        return Err(upstream_failure(&frame.payload));
    }
    match message {
        Some("event") | None => event.filter(|v| !v.is_empty()).ok_or(Failure::Corrupt),
        _ => Err(Failure::Corrupt),
    }
}

#[derive(Default, PartialOrd, Ord, PartialEq, Eq)]
enum Stop {
    #[default]
    Normal,
    Tool,
    Length,
    Context,
    Unknown,
    Invalid,
    Cancelled,
    Refused,
}

impl Stop {
    fn parse(raw: &str) -> Self {
        let key = raw.to_ascii_lowercase().replace(['_', '-', ' '], "");
        match key.as_str() {
            "endturn" | "stop" | "stopsequence" => Self::Normal,
            "tooluse" | "toolcalls" => Self::Tool,
            "maxtokens" | "maxoutputtokens" | "length" => Self::Length,
            "modelcontextwindowexceeded" => Self::Context,
            "malformedmodeloutput" | "invalidmodeloutput" => Self::Invalid,
            "cancelled" | "canceled" | "abort" | "aborted" | "pauseturn" => Self::Cancelled,
            s if [
                "refus",
                "denied",
                "reject",
                "filter",
                "guardrail",
                "safety",
                "policy",
                "blocked",
            ]
            .iter()
            .any(|part| s.contains(*part)) =>
            {
                Self::Refused
            }
            _ => Self::Unknown,
        }
    }
}

struct Tool {
    id: String,
    name: String,
    input: Option<String>,
    object: bool,
    invalid: bool,
}

impl Tool {
    fn arguments(&self) -> Option<String> {
        if self.invalid {
            return None;
        }
        let input: Value = serde_json::from_str(self.input.as_deref()?).ok()?;
        let obj = input.as_object()?;
        if self.name == "tool_call"
            && (obj.get("name")?.as_str()?.trim().is_empty() || !obj.contains_key("arguments"))
        {
            return None;
        }
        Some(input.to_string())
    }
}

#[derive(Default)]
pub(super) struct Decoder {
    frames: aws_eventstream::Decoder,
    parts: usize,
    has_nonblank: bool,
    deltas: Vec<Value>,
    pending: String,
    pending_tools: HashSet<usize>,
    thinking_depth: usize,
    skip_thinking_lf: bool,
    explicit_stop: bool,
    cache_read: Option<u64>,
    cache_creation: Option<u64>,
    tools: Vec<Tool>,
    tool_bytes: usize,
    tool_limit: Option<usize>,
    dropped: usize,
    output_bytes: usize,
    units: usize,
    stop: Stop,
    context: Option<f64>,
    metered: bool,
    counts: Option<(u64, u64)>,
    credits: Option<(f64, String)>,
}

impl Decoder {
    fn feed(&mut self, bytes: &mut Bytes) -> Result<()> {
        let mut input = bytes.as_ref();
        let frame = self.frames.feed(&mut input)?;
        let consumed = bytes.len() - input.len();
        bytes.advance(consumed);
        let Some(frame) = frame else {
            return Ok(());
        };
        let payload = frame.payload.as_ref();
        let kind = event_type(&frame)?;
        if quota_code(kind) {
            return Err(Failure::Quota);
        }
        if kind.ends_with("Exception")
            || kind.ends_with("Error")
            || matches!(
                kind,
                "error" | "exception" | "errorEvent" | "exceptionEvent"
            )
        {
            return Err(upstream_failure(payload));
        }
        let value = if payload.iter().all(u8::is_ascii_whitespace) {
            Value::Null
        } else {
            serde_json::from_slice(payload).map_err(|_| Failure::Corrupt)?
        };
        self.event(kind, &value)
    }

    fn event(&mut self, kind: &str, value: &Value) -> Result<()> {
        let v = value.get(kind).unwrap_or(value);
        let calls = v
            .as_array()
            .filter(|_| kind == "toolUseEvent")
            .into_iter()
            .flatten();
        for source in [value, v].into_iter().chain(calls).flat_map(|item| {
            [
                item,
                &item["metadataEvent"],
                &item["MetadataEvent"],
                &item["metadata"],
                &item["messageStopEvent"],
            ]
        }) {
            for key in ["stopReason", "stop_reason"] {
                let Some(reason) = source.get(key) else {
                    continue;
                };
                let raw = reason.as_str().ok_or(Failure::Corrupt)?.trim();
                if raw.is_empty() {
                    continue;
                }
                let next = Stop::parse(raw);
                match next {
                    Stop::Refused => return Err(Failure::Refused),
                    Stop::Invalid => return Err(Failure::InvalidOutput),
                    Stop::Cancelled => return Err(Failure::Incomplete),
                    _ => {}
                }
                if next > self.stop {
                    self.stop = next;
                }
                if matches!(kind, "metadataEvent" | "MetadataEvent" | "messageStopEvent") {
                    self.explicit_stop = true;
                }
            }
        }
        match kind {
            "assistantResponseEvent" => self.text(v["content"].as_str().ok_or(Failure::Corrupt)?),
            "reasoningContentEvent" => {
                let text = v
                    .as_str()
                    .or_else(|| v["text"].as_str().filter(|s| !s.is_empty()))
                    .or_else(|| v["content"].as_str())
                    .unwrap_or_default();
                self.output_bytes += text.len();
                if self.output_bytes > MAX_OUTPUT {
                    return Err(Failure::Limit);
                }
                self.emit_field("reasoning_content", text)
            }
            "codeEvent" => {
                let text = v
                    .as_str()
                    .or_else(|| v["text"].as_str())
                    .or_else(|| v["content"].as_str());
                self.text(text.unwrap_or_default())
            }
            "toolUseEvent" => {
                let calls = v
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(std::slice::from_ref(v));
                if calls.is_empty() {
                    self.dropped += 1;
                }
                for call in calls {
                    match self.tool(call) {
                        Ok(()) => {}
                        Err(Failure::InvalidTool) => {
                            // Never release a partial call after rejecting one of its fragments.
                            if let Some(id) = call["toolUseId"].as_str()
                                && let Some(tool) = self.tools.iter_mut().find(|t| t.id == id)
                            {
                                tool.invalid = true;
                            }
                            self.dropped += 1;
                        }
                        Err(err) => return Err(err),
                    }
                }
                Ok(())
            }
            "cancelEvent" | "cancelledEvent" | "canceledEvent" | "abortEvent" | "abortedEvent" => {
                Err(Failure::Incomplete)
            }
            "messageStopEvent" => {
                if !v.is_null() && !v.is_object() {
                    return Err(Failure::Corrupt);
                }
                self.explicit_stop = true;
                Ok(())
            }
            "metricsEvent" => {
                let token = |key: &str| v[key].as_u64().or_else(|| v[key].as_str()?.parse().ok());
                let cache = |camel: &str, snake: &str| token(camel).or_else(|| token(snake));
                self.cache_read =
                    cache("cacheReadInputTokens", "cache_read_input_tokens").or(self.cache_read);
                self.cache_creation =
                    cache("cacheCreationInputTokens", "cache_creation_input_tokens")
                        .or(self.cache_creation);
                if self
                    .cache_read
                    .into_iter()
                    .chain(self.cache_creation)
                    .any(|n| n > 9_007_199_254_740_991)
                {
                    return Err(Failure::Limit);
                }
                // Late metrics can update one side without repeating the other.
                let previous = self.counts.unwrap_or_default();
                let pair = (
                    token("inputTokens").unwrap_or(previous.0),
                    token("outputTokens").unwrap_or(previous.1),
                );
                if pair.0.saturating_add(pair.1) > 9_007_199_254_740_991 {
                    return Err(Failure::Limit);
                }
                if pair != (0, 0) {
                    self.counts = Some(pair);
                }
                Ok(())
            }
            "meteringEvent" => {
                self.metered = true;
                if let Some(n) = number(&v["usage"]).filter(|n| *n >= 0.0) {
                    let unit = v["unit"].as_str().unwrap_or("credit");
                    if unit.len() > 128 {
                        return Err(Failure::Limit);
                    }
                    self.credits = Some((n, unit.to_owned()));
                }
                Ok(())
            }
            "contextUsageEvent" => {
                if let Some(n) =
                    number(&v["contextUsagePercentage"]).filter(|n| (0.0..=100.0).contains(n))
                {
                    self.context = Some(n);
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn emit(&mut self, text: &str) -> Result<()> {
        self.emit_field("content", text)
    }

    fn emit_field(&mut self, field: &str, text: &str) -> Result<()> {
        if text.is_empty() || self.thinking_depth != 0 {
            return Ok(());
        }
        if self.parts >= MAX_PARTS {
            return Err(Failure::Limit);
        }
        self.parts += 1;
        self.has_nonblank |= !text.trim().is_empty();
        self.units += text.encode_utf16().count();
        self.deltas.push(json!({(field):text}));
        Ok(())
    }

    fn text(&mut self, text: &str) -> Result<()> {
        const OPEN: &str = "<thinking>";
        const CLOSE: &str = "</thinking>";
        self.output_bytes += text.len();
        if self.output_bytes > MAX_OUTPUT {
            return Err(Failure::Limit);
        }
        let mut joined = std::mem::take(&mut self.pending);
        joined.push_str(text);
        // Only the leading candidate can enclose calls made during the previous fragment.
        if !self.pending_tools.is_empty() {
            if let Some(prefix) = joined.get(..OPEN.len()) {
                self.resolve_pending_tools(prefix.eq_ignore_ascii_case(OPEN));
            } else if !OPEN
                .get(..joined.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(&joined))
            {
                self.resolve_pending_tools(false);
            }
        }
        let mut rest = joined.as_str();
        let mut start = 0;
        while !rest.is_empty() {
            if self.skip_thinking_lf {
                self.skip_thinking_lf = false;
                rest = rest.strip_prefix('\n').unwrap_or(rest);
            }
            let Some(offset) = rest[start..].find('<') else {
                break;
            };
            let pos = start + offset;
            let suffix = &rest[pos..];
            let Some(tag) = [OPEN, CLOSE].into_iter().find(|tag| {
                suffix
                    .get(..tag.len())
                    .is_some_and(|s| s.eq_ignore_ascii_case(tag))
            }) else {
                if [OPEN, CLOSE].iter().any(|tag| {
                    tag.get(..suffix.len())
                        .is_some_and(|s| s.eq_ignore_ascii_case(suffix))
                }) {
                    self.pending.push_str(suffix);
                    return self.emit(&rest[..pos]);
                }
                start = pos + 1;
                continue;
            };
            self.emit(&rest[..pos])?;
            if tag == OPEN {
                self.thinking_depth += 1;
            } else {
                self.thinking_depth = self
                    .thinking_depth
                    .checked_sub(1)
                    .ok_or(Failure::InvalidOutput)?;
                self.skip_thinking_lf = self.thinking_depth == 0;
            }
            rest = &suffix[tag.len()..];
            start = 0;
        }
        self.emit(rest)
    }

    fn resolve_pending_tools(&mut self, hidden: bool) {
        for index in self.pending_tools.drain() {
            if hidden {
                self.tools[index].invalid = true;
            }
        }
    }

    fn tool(&mut self, call: &Value) -> Result<()> {
        let name = call["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(Failure::InvalidTool)?;
        let id = match &call["toolUseId"] {
            Value::Null => format!("call_{}", uuid::Uuid::new_v4().simple()),
            Value::String(s) if !s.trim().is_empty() => s.clone(),
            _ => return Err(Failure::InvalidTool),
        };
        let index = match self.tools.iter().position(|t| t.id == id) {
            Some(i) => i,
            None => {
                self.tool_bytes += id.len() + name.len() + 32;
                if self.tool_bytes > self.tool_limit.unwrap_or(MAX_TOOLS) || self.tools.len() >= MAX_CALLS {
                    return Err(Failure::Limit);
                }
                self.tools.push(Tool {
                    id,
                    name: name.to_owned(),
                    input: None,
                    object: false,
                    invalid: false,
                });
                self.tools.len() - 1
            }
        };
        let tool = &mut self.tools[index];
        // A hidden fragment invalidates the entire ID, including earlier and later snapshots.
        if name != tool.name {
            return Err(Failure::InvalidTool);
        }
        if self.thinking_depth != 0 {
            tool.invalid = true;
        }
        if !self.pending.is_empty() && !tool.invalid {
            self.pending_tools.insert(index);
        }
        if tool.invalid {
            return Ok(());
        }
        match call.get("input") {
            None => return Ok(()),
            Some(Value::String(s)) if !tool.object => {
                self.tool_bytes += s.len();
                if self.tool_bytes > self.tool_limit.unwrap_or(MAX_TOOLS) {
                    return Err(Failure::Limit);
                }
                tool.input.get_or_insert_with(String::new).push_str(s);
            }
            Some(obj @ Value::Object(_)) if tool.object || tool.input.is_none() => {
                let serialized = obj.to_string();
                self.tool_bytes -= tool.input.as_ref().map_or(0, String::len);
                self.tool_bytes += serialized.len();
                if self.tool_bytes > self.tool_limit.unwrap_or(MAX_TOOLS) {
                    return Err(Failure::Limit);
                }
                tool.input = Some(serialized);
                tool.object = true;
            }
            _ => return Err(Failure::InvalidTool),
        }
        Ok(())
    }

    // Consume once, only on clean EOF; transport errors must discard the decoder.
    pub(super) fn finish(mut self, context_window: u32, names: &ToolNames) -> Result<Turn> {
        self.frames.finish()?;
        match self.stop {
            Stop::Cancelled => return Err(Failure::Incomplete),
            Stop::Unknown => return Err(Failure::UnknownStop),
            Stop::Refused => return Err(Failure::Refused),
            Stop::Invalid => return Err(Failure::InvalidOutput),
            _ => {}
        }
        let length = matches!(self.stop, Stop::Length | Stop::Context);
        if length {
            if !self.has_nonblank && (self.stop == Stop::Context || !self.tools.is_empty()) {
                return Err(Failure::Incomplete);
            }
            // A parseable snapshot does not prove the call finished before truncation.
            self.dropped += self.tools.len();
            self.tools.clear();
        } else {
            if self.thinking_depth != 0 {
                return Err(Failure::Incomplete);
            }
            // EOF cannot disambiguate a split opener; never release calls caught in it.
            self.resolve_pending_tools(true);
            let pending = std::mem::take(&mut self.pending);
            self.emit(&pending)?;
        }
        let mut index = 0;
        for tool in self.tools {
            let Some(args) = tool.arguments() else {
                self.dropped += 1;
                continue;
            };
            let name = names.get(&tool.name).unwrap_or(&tool.name);
            self.output_bytes += tool.id.len() + name.len() + args.len();
            if self.output_bytes > MAX_OUTPUT {
                return Err(Failure::Limit);
            }
            self.units += tool.name.encode_utf16().count() + args.encode_utf16().count();
            self.deltas.push(
                json!({"tool_calls":[{"index":index,"id":tool.id,"type":"function",
                "function":{"name":name,"arguments":""}}]}),
            );
            self.deltas
                .push(json!({"tool_calls":[{"index":index,"function":{"arguments":args}}]}));
            index += 1;
        }
        let has_output = self.has_nonblank || index > 0;
        if !has_output {
            if self.stop == Stop::Tool || self.dropped > 0 {
                return Err(Failure::InvalidTool);
            }
            if !self.explicit_stop {
                return Err(Failure::Empty);
            }
        }
        let estimated = self.counts.is_none() && self.metered && self.context.is_some();
        if estimated {
            let prompt = self.context.unwrap_or_default() * f64::from(context_window) / 100.0;
            let completion = if self.units == 0 {
                0
            } else {
                (self.units / 4).max(1) as u64
            };
            self.counts = Some((prompt as u64, completion));
        }
        let mut counts = json!({});
        if let Some((input, output)) = self.counts {
            counts = json!({"prompt_tokens":input,"completion_tokens":output,"total_tokens":input + output});
        }
        if let Some(n) = self.cache_read {
            counts["cache_read_input_tokens"] = json!(n);
        }
        if let Some(n) = self.cache_creation {
            counts["cache_creation_input_tokens"] = json!(n);
        }
        if let Some((n, unit)) = self.credits {
            counts["kiro_credits"] = json!(n);
            counts["kiro_credit_unit"] = json!(unit);
        }
        if estimated {
            counts["estimated"] = true.into();
        }
        let usage = (counts != json!({})).then_some(counts);
        let finish_reason = if length {
            "length"
        } else if index > 0 {
            "tool_calls"
        } else {
            "stop"
        };
        Ok(Turn {
            deltas: self.deltas,
            finish_reason,
            usage,
        })
    }
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|v| v.is_finite())
}

fn restore_item(item: &mut Value, names: &ToolNames, budget: &mut usize) -> std::io::Result<()> {
    if matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    ) && let Some(raw) = item["name"].as_str().and_then(|n| names.get(n))
    {
        *budget = budget
            .checked_sub(raw.len())
            .ok_or(std::io::ErrorKind::InvalidData)?;
        item["name"] = json!(raw);
    }
    Ok(())
}

// Kiro reasoning/refusal events must map to ones the Responses-to-chat translator emits.
fn normalized_kind(kind: &str, refusal: &mut bool) -> Option<&'static str> {
    match kind {
        "response.reasoning_text.delta" | "response.reasoning.delta" => {
            Some("response.reasoning_summary_text.delta")
        }
        "response.refusal.delta" => {
            *refusal = true;
            Some("response.output_text.delta")
        }
        "response.refusal.done" if !*refusal => Some("response.output_text.delta"),
        _ => None,
    }
}

fn normalize_event(event: &mut Value, refusal: &mut bool) -> bool {
    let Some(target) = normalized_kind(event["type"].as_str().unwrap_or_default(), refusal) else {
        return false;
    };
    if event["type"] == "response.refusal.done" && target == "response.output_text.delta" {
        let text = event["refusal"].clone();
        event["delta"] = text;
    }
    event["type"] = json!(target);
    true
}

fn restore_frame(
    bytes: &[u8],
    sse: bool,
    names: &ToolNames,
    refusal: &mut bool,
) -> std::io::Result<Bytes> {
    let payload = if sse {
        let line = bytes.trim_ascii_start();
        if let Some(event) = line.strip_prefix(b"event:") {
            let name = String::from_utf8_lossy(event.trim_ascii());
            let Some(target) = normalized_kind(&name, refusal) else {
                return Ok(Bytes::copy_from_slice(bytes));
            };
            let ending = if bytes.ends_with(b"\n") { "\n" } else { "" };
            return Ok(Bytes::from(format!("event: {target}{ending}")));
        }
        let Some(data) = line.strip_prefix(b"data:") else {
            return Ok(Bytes::copy_from_slice(bytes));
        };
        data.trim_ascii()
    } else {
        bytes
    };
    if sse && (payload.is_empty() || payload == b"[DONE]") {
        return Ok(Bytes::copy_from_slice(bytes));
    }
    let mut frame: Value = match serde_json::from_slice(payload) {
        Ok(frame) => frame,
        Err(_) if names.is_empty() => return Ok(Bytes::copy_from_slice(bytes)),
        Err(err) => return Err(err.into()),
    };
    let mut budget = MAX_OUTPUT;
    if let Some(item) = frame.get_mut("item") {
        restore_item(item, names, &mut budget)?;
    }
    for path in ["/output", "/response/output"] {
        if let Some(items) = frame.pointer_mut(path).and_then(Value::as_array_mut) {
            for item in items {
                restore_item(item, names, &mut budget)?;
            }
        }
    }
    let restored = budget != MAX_OUTPUT;
    let normalized = normalize_event(&mut frame, refusal);
    if !restored && !normalized {
        return Ok(Bytes::copy_from_slice(bytes));
    }
    Ok(if sse {
        Bytes::from(format!("data: {frame}\n"))
    } else {
        Bytes::from(frame.to_string())
    })
}

// Auto mode has already negotiated Chat Completions with the caller.
pub(super) fn fallback_chat(response: Response, model: &str, names: ToolNames) -> Response {
    use crate::open_sse::translator::response::responses::{Incoming, event_kind};
    use std::io::{Error, ErrorKind};
    let model = model.to_owned();
    let mut response = response;
    let mut result = http::Response::new(());
    result.headers_mut().insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static("text/event-stream"));
    let output = async_stream::try_stream! {
        let mut incoming = Incoming::default();
        incoming.enable_chat_stream();
        let mut emitted_role = false;
        let mut line = Vec::new();
        let mut budget = MAX_RAW;
        let mut refusal = false;
        let mut event_name = String::new();
        // A later incomplete terminal must not leave executable fragments on the wire.
        let mut tools = Vec::new();
        loop {
            let chunk = response.chunk().await.map_err(|_| Error::from(ErrorKind::UnexpectedEof))?;
            let eof = chunk.is_none();
            let chunk = chunk.unwrap_or_else(|| Bytes::from_static(b"\n"));
            budget = budget.checked_sub(chunk.len()).ok_or_else(|| Error::from(ErrorKind::InvalidData))?;
            for part in chunk.split_inclusive(|b| *b == b'\n') {
                line.extend_from_slice(part);
                if !line.ends_with(b"\n") { continue; }
                if let Some(name) = line.trim_ascii().strip_prefix(b"event:") {
                    event_name = String::from_utf8_lossy(name.trim_ascii()).into_owned();
                    line.clear();
                    continue;
                }
                if line.trim_ascii().is_empty() { event_name.clear(); }
                let data = line.trim_ascii().strip_prefix(b"data:").map(|s| s.trim_ascii());
                let Some(data) = data.filter(|s| !s.is_empty()) else {
                    line.clear();
                    continue;
                };
                let mut event: Value = serde_json::from_slice(data).map_err(Error::from)?;
                line.clear();
                if let Some(item) = event.get_mut("item") {
                    restore_item(item, &names, &mut budget)?;
                }
                let kind = event_kind(&event_name, &event).to_owned();
                event_name.clear();
                if !event.is_object() { Err(Error::from(ErrorKind::InvalidData))?; }
                event["type"] = kind.into();
                normalize_event(&mut event, &mut refusal);
                let mut chat = if event_kind("", &event) == "response.incomplete" {
                    let res = &event["response"];
                    let reason = res["incomplete_details"]["reason"].as_str()
                        .or_else(|| event["incomplete_details"]["reason"].as_str());
                    let cancelled = [&event["status"], &res["status"]].iter().any(|status| {
                        matches!(status.as_str(), Some("cancelled" | "canceled"))
                    });
                    let finish = match (!cancelled, reason) {
                        (true, Some("max_output_tokens" | "compaction_required_for_model_handoff")) => "length",
                        (true, Some("content_filter")) => "content_filter",
                        _ => {
                            yield Failure::Incomplete.sse();
                            return;
                        }
                    };
                    tools.clear();
                    let usage = res.get("usage").filter(|u| u.is_object()).unwrap_or(&event["usage"]);
                    let mut terminal = incoming.push(json!({"type":"response.completed",
                        "response":{"usage":usage}})).ok_or_else(|| Error::from(ErrorKind::InvalidData))?;
                    terminal["choices"][0]["finish_reason"] = json!(finish);
                    terminal
                } else {
                    let Some(chat) = incoming.push(event) else { continue; };
                    chat
                };
                if chat.get("error").is_some() { Err(Error::from(ErrorKind::InvalidData))?; }
                chat["model"] = json!(model);
                let terminal = !chat["choices"][0]["finish_reason"].is_null();
                let delta = &mut chat["choices"][0]["delta"];
                if !emitted_role && (delta["content"].is_string() || delta["reasoning_content"].is_string()) {
                    delta["role"] = json!("assistant");
                    emitted_role = true;
                }
                if delta["tool_calls"].is_array() {
                    let frame = format!("data: {chat}\n\n");
                    if tools.len().saturating_add(frame.len()) > MAX_TOOLS {
                        Err(Error::from(ErrorKind::InvalidData))?;
                    }
                    tools.extend_from_slice(frame.as_bytes());
                    continue;
                }
                if terminal && !tools.is_empty() {
                    yield Bytes::from(std::mem::take(&mut tools));
                }
                yield Bytes::from(format!("data: {chat}\n\n"));
                if terminal {
                    yield Bytes::from_static(b"data: [DONE]\n\n");
                    return;
                }
            }
            if eof { Err(Error::from(ErrorKind::UnexpectedEof))?; }
        }
    };
    fn body(stream: impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static) -> Body {
        Body::wrap_stream(stream)
    }
    result.map(|_| body(output)).into()
}

pub(super) fn restore_responses(mut response: Response, names: ToolNames) -> Response {
    let mut result = http::Response::new(());
    *result.status_mut() = response.status();
    *result.headers_mut() = response.headers().clone();
    result.headers_mut().remove(http::header::CONTENT_LENGTH);
    let sse = result
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    let output = async_stream::stream! {
        let mut pending = Vec::new();
        let mut refusal = false;
        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(_) => {
                    drop(response);
                    yield Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
                    return;
                }
            };
            for piece in chunk.split_inclusive(|b| sse && *b == b'\n') {
                if pending.len().saturating_add(piece.len()) > MAX_RAW {
                    drop(response);
                    yield Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
                    return;
                }
                pending.extend_from_slice(piece);
                if sse && pending.ends_with(b"\n") {
                    let frame = restore_frame(&pending, true, &names, &mut refusal);
                    pending.clear();
                    if frame.is_err() {
                        drop(response);
                        yield frame;
                        return;
                    }
                    yield frame;
                }
            }
        }
        if !pending.is_empty() {
            yield restore_frame(&pending, sse, &names, &mut refusal);
        }
    };
    result.map(|_| Body::wrap_stream(output)).into()
}

fn read_ms(key: &str, fallback: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|&ms| ms > 0 && ms <= i32::MAX as u64)
        .unwrap_or(fallback)
}

fn append(buffer: &mut Vec<u8>, frame: &str, limit: usize) -> Result<()> {
    if frame.len() > limit.saturating_sub(buffer.len()) {
        return Err(Failure::Limit);
    }
    buffer.extend_from_slice(frame.as_bytes());
    Ok(())
}

pub(super) fn convert(
    mut response: Response,
    model: &str,
    names: ToolNames,
    gate: bool,
) -> Response {
    let window = providers::models("kiro")
        .unwrap_or_default()
        .iter()
        .find(|m| m.id == model || m.upstream == model)
        .and_then(|m| m.caps)
        .map(|c| c.context_window)
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_CONTEXT_WINDOW);
    let model = model.to_owned();
    let mut result = http::Response::new(());
    result.headers_mut().insert(
        "content-type",
        http::HeaderValue::from_static("text/event-stream"),
    );
    let output = async_stream::stream! {
        let fallback = read_ms("STREAM_FIRST_CHUNK_TIMEOUT_MS", DEFAULT_READ_MS);
        let fallback = read_ms("KIRO_TOOL_CALL_REPAIR_TIMEOUT_MS", fallback);
        let first = read_ms("KIRO_TOOL_CALL_REPAIR_TTFT_TIMEOUT_MS", fallback);
        let stall = read_ms("KIRO_TOOL_CALL_REPAIR_STALL_TIMEOUT_MS", fallback);
        let limit = std::env::var("KIRO_TOOL_CALL_REPAIR_BUFFER_MAX_BYTES").ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .filter(|&n| n > 0).unwrap_or(MAX_OUTPUT).min(MAX_OUTPUT);
        let mut heartbeat = tokio::time::interval(HEARTBEAT);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let comment = Bytes::from_static(b": kiro-validation\n\n");
        if gate {
            heartbeat.tick().await;
            yield Ok::<Bytes, std::io::Error>(comment.clone());
        }
        let mut wait = first;
        let mut frames = 0usize;
        let mut decoder = Decoder {
            tool_limit: gate.then_some((limit / 2).max(1)),
            ..Decoder::default()
        };
        let mut total = 0usize;
        let mut buffer = Vec::new();
        let id = format!("chatcmpl-{}", uuid::Uuid::new_v4().simple());
        let created = now_ms() / 1000;
        let mut chunk = json!({"id":id,"created":created,"model":model,"object":"chat.completion.chunk",
            "choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]});
        let mut role = Some(format!("data: {chunk}\n\n"));
        let result = 'read: loop {
            let next = {
                let deadline = std::time::Duration::from_millis(wait);
                let read = tokio::time::timeout(deadline, response.chunk());
                tokio::pin!(read);
                loop {
                    tokio::select! {
                        value = &mut read => break value,
                        _ = heartbeat.tick(), if gate => { yield Ok(comment.clone()); }
                    }
                }
            };
            let mut bytes = match next {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => break decoder.finish(window, &names),
                Ok(Err(_)) | Err(_) => break Err(Failure::Truncated),
            };
            wait = stall;
            total = total.saturating_add(bytes.len());
            if total > MAX_RAW { break Err(Failure::Limit); }
            while !bytes.is_empty() {
                if let Err(err) = decoder.feed(&mut bytes) { break 'read Err(err); }
                frames += 1;
                if frames == FRAMES_PER_YIELD {
                    frames = 0;
                    tokio::task::yield_now().await;
                }
                for delta in decoder.deltas.drain(..) {
                    chunk["choices"][0]["delta"] = delta;
                    let frame = format!("data: {chunk}\n\n");
                    for part in role.take().into_iter().chain(std::iter::once(frame)) {
                        if !gate {
                            yield Ok(Bytes::from(part));
                        } else if let Err(err) = append(&mut buffer, &part, limit) {
                            break 'read Err(err);
                        }
                    }
                }
            }
        };
        drop(response);
        let turn = match result {
            Ok(turn) => turn,
            Err(err) => {
                yield Ok(err.sse());
                return;
            }
        };
        let frames = role.into_iter().chain(turn.deltas.into_iter().map(|delta| {
            chunk["choices"][0]["delta"] = delta;
            format!("data: {chunk}\n\n")
        }));
        for frame in frames {
            if !gate {
                yield Ok(Bytes::from(frame));
            } else if let Err(err) = append(&mut buffer, &frame, limit) {
                yield Ok(err.sse());
                return;
            }
        }
        chunk["choices"][0]["delta"] = json!({});
        chunk["choices"][0]["finish_reason"] = turn.finish_reason.into();
        if let Some(usage) = turn.usage { chunk["usage"] = usage; }
        let end = format!("data: {chunk}\n\ndata: [DONE]\n\n");
        if !gate {
            yield Ok(Bytes::from(end));
        } else if let Err(err) = append(&mut buffer, &end, limit) {
            yield Ok(err.sse());
        } else {
            yield Ok(Bytes::from(buffer));
        }
    };
    result.map(|_| Body::wrap_stream(output)).into()
}
