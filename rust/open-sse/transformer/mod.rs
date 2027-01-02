mod claude;
pub mod interactions;
mod responses;
use crate::open_sse::translator::{
    RequestFormat,
    response::{gemini, ollama},
};
use crate::open_sse::utils::{
    buffered_usage, estimate_usage, input_tokens, normalize_envelope, now_ms, reasoning_text,
    valid_usage,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;

const COMPLETION_GRACE: Duration = Duration::from_secs(3);
pub const STREAM_STALL_TIMEOUT: Duration = Duration::from_secs(360);
pub(crate) const MAX_BUFFER: usize = 32 * 1024 * 1024;
const DONE: &str = "data: [DONE]\n\n";

#[derive(Default)]
struct Decoder {
    aliases: crate::open_sse::translator::response::ToolAliases,
    claude_tools: crate::open_sse::utils::claude_cloaking::ToolMap,
    pending: Vec<u8>,
    claude: bool,
    gemini: bool,
    antigravity: bool,
    native_gemini: bool,
    gemini_finished: bool,
    gemini_chat: bool,
    gemini_responses: bool,
    gemini_chat_eof: bool,
    retained_usage: usize,
    retained_tools: usize,
    responses: bool,
    response_terminal: bool,
    local_disconnect: bool,
    completion_expired: bool,
    native_responses: bool,
    translated_responses: bool,
    inferred_terminal: bool,
    event: String,
    closed: bool,
    failed: bool,
    unclean: bool,
    malformed_chat: bool,
    rejected: bool,
    upstream_estimate: bool,
    track_chat_estimates: bool,
    executor_chat: bool,
    ollama_final: bool,
    executor_finish: bool,
    executor_done: bool,
    chat_choice: bool,
    chat_snapshot: Option<Value>,
}

impl Decoder {
    fn read(&mut self, bytes: &[u8], eof: bool, collecting: bool, mut emit: impl FnMut(Value)) {
        if self.closed {
            return;
        }
        for piece in bytes.split_inclusive(|&b| b == b'\n') {
            if self.pending.len().saturating_add(piece.len()) > MAX_BUFFER {
                self.fail(&mut emit);
                return;
            }
            self.pending.extend_from_slice(piece);
            if piece.last() == Some(&b'\n') {
                self.line(collecting, &mut emit);
            }
            if self.closed {
                return;
            }
        }
        if eof {
            if !self.pending.is_empty() {
                self.line(collecting, &mut emit);
            }
            // Gemini ends at EOF after finishReason; later metadata still belongs to this stream.
            // A plain EOF can finalize Chat usage without proving generation success.
            self.gemini_chat_eof = self.gemini_chat && !self.closed && !self.unclean && !self.failed && !self.rejected;
            self.unclean |= !self.closed && !self.gemini_finished && !self.completion_expired
                && !((self.native_responses || self.translated_responses) && self.response_terminal);
            self.closed = true;
        }
    }

    fn fail(&mut self, emit: &mut impl FnMut(Value)) {
        self.pending = Vec::new();
        self.failed = true;
        self.closed = true;
        emit(json!({"error":{"code":502}}));
    }

    fn line(&mut self, collecting: bool, emit: &mut impl FnMut(Value)) {
        let text = String::from_utf8_lossy(&self.pending);
        // JavaScript trim also strips BOM but excludes NEXT LINE.
        let whitespace = |c: char| {
            if collecting || self.gemini {
                c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
            } else {
                c.is_whitespace()
            }
        };
        let line = text.trim_matches(whitespace);
        // Buffered Chat and Responses keep reading after [DONE] for late usage or errors.
        if let Some(event) = line.strip_prefix("event:") {
            self.rejected |= matches!(
                event.trim(),
                "error" | "response.failed" | "response.cancelled" | "response.canceled"
            );
            self.unclean |= self.rejected;
        }
        if self.responses {
            if let Some(event) = line.strip_prefix("event:") {
                self.event = event.trim().to_owned();
            }
            if line.is_empty() {
                self.event.clear();
            }
        }
        let payload = match line.strip_prefix("data:") {
            Some(data) => data.trim_matches(whitespace),
            None if collecting && !self.responses && !self.gemini => "",
            None => line,
        };
        let chat_data = !collecting && !self.claude && !self.responses && !self.gemini
            && line.starts_with("data:") && !payload.is_empty();
        let gemini_claude = self.gemini && !collecting && !self.native_gemini && !self.antigravity
            && !self.gemini_chat && !self.gemini_responses;
        let gemini_stream = self.gemini_chat || self.gemini_responses || gemini_claude;
        let gemini_collection = collecting && self.gemini;
        if (gemini_stream || gemini_collection)
            && line.strip_prefix("event:").is_some_and(gemini::failure_status)
        {
            self.fail(emit);
            return;
        }
        if gemini_stream && (matches!(text, std::borrow::Cow::Owned(_))
            || (line.starts_with("data:") && !payload.is_empty() && !payload.starts_with('{')
                && !matches!(payload, "[DONE]" | "ping" | "heartbeat" | "keep-alive")))
        {
            self.fail(emit);
            return;
        }
        if self.native_gemini && (matches!(text, std::borrow::Cow::Owned(_))
            || matches!(line.strip_prefix("event:").map(str::trim), Some("cancelled" | "canceled" | "failed"))
            || (line.starts_with("data:") && !payload.is_empty() && !payload.starts_with('{')
                && !matches!(payload, "[DONE]" | "ping" | "heartbeat" | "keep-alive")))
        {
            self.unclean = true;
        }
        if chat_data && (matches!(text, std::borrow::Cow::Owned(_))
            || (!payload.starts_with('{') && !matches!(payload, "[DONE]" | "ping" | "heartbeat" | "keep-alive")))
        {
            self.malformed_chat = true;
            self.fail(emit);
            return;
        }
        if payload == "[DONE]" {
            if !self.native_gemini {
                self.executor_done |= self.executor_chat;
                self.closed = !collecting || self.gemini;
            }
        } else if payload.starts_with('{') {
            if let Ok(mut chunk) = serde_json::from_str::<Value>(payload) {
                crate::open_sse::utils::claude_cloaking::decloak_stream_chunk(&mut chunk, &self.claude_tools);
                self.aliases.restore(&mut chunk);
                if !self.claude && !self.responses && !self.gemini
                    && chunk["choices"][0]["finish_reason"].is_string()
                {
                    self.ollama_final |= ollama::select_final(&mut chunk, collecting);
                }
                let missing_error = chunk["error"].is_null() && chunk["response"]["error"].is_null();
                if (gemini_stream || (gemini_collection && missing_error)) && gemini::failed_frame(&chunk) {
                    self.fail(emit);
                    return;
                }
                if self.antigravity && chunk["usage"].is_object() {
                    self.retained_usage = self.retained_usage.saturating_add(chunk["usage"].to_string().len());
                    if self.retained_usage > MAX_BUFFER {
                        self.fail(emit);
                        return;
                    }
                }
                if self.native_gemini || self.gemini_responses || self.gemini_chat || gemini_claude {
                    let response = chunk.get("response").filter(|v| v.is_object()).unwrap_or(&chunk);
                    if let Some(reason) = response["candidates"][0]["finishReason"].as_str() {
                        match reason.trim() {
                            "" | "FINISH_REASON_UNSPECIFIED" | "CONTINUATION" => {}
                            reason if ["ERROR", "FAILED", "CANCELED", "CANCELLED"]
                                .iter().any(|failure| reason.eq_ignore_ascii_case(failure)) => {
                                self.unclean = true;
                            }
                            _ => self.gemini_finished = true,
                        }
                    }
                    self.unclean |= [&chunk, response].into_iter().any(|frame| {
                        ["type", "status"].into_iter().any(|key| matches!(frame[key].as_str(),
                            Some("error" | "failed" | "cancelled" | "canceled" | "ERROR" | "FAILED"
                                | "CANCELLED" | "CANCELED" | "response.failed" | "response.cancelled" | "response.canceled")))
                    });
                } else if self.antigravity && self.gemini {
                    let response = chunk.get("response").filter(|v| v.is_object()).unwrap_or(&chunk);
                    self.gemini_finished |= response["candidates"][0]["finishReason"]
                        .as_str().is_some_and(|s| !s.is_empty());
                }
                // FromClaude also retains tool ids until the stream is dropped.
                if self.antigravity && self.claude && chunk["type"] == "content_block_start"
                    && chunk["content_block"]["type"] == "tool_use"
                {
                    self.retained_tools = self.retained_tools.saturating_add(payload.len());
                    if self.retained_tools > MAX_BUFFER {
                        self.fail(emit);
                        return;
                    }
                }
                if self.native_responses {
                    // Keep reading through the sentinel or EOF for trailing events and usage.
                    let event = std::mem::take(&mut self.event);
                    let kind = if event.is_empty() { chunk["type"].as_str().unwrap_or_default() } else { event.as_str() };
                    let terminal = responses::event_kind(kind, &chunk);
                    self.response_terminal |= matches!(terminal, "response.completed" | "response.done"
                        | "response.incomplete" | "response.failed" | "error");
                    self.failed |= matches!(terminal, "error" | "response.failed");
                    // Some upstreams omit both event and type on the final response.
                    if kind.is_empty() && matches!(terminal, "response.completed" | "response.failed") {
                        let inferred = terminal.to_owned();
                        self.inferred_terminal = true;
                        self.closed = true;
                        chunk["type"] = inferred.into();
                    } else if !event.is_empty() {
                        chunk["type"] = event.into();
                    }
                } else if self.responses {
                    let kind = responses::event_kind(&self.event, &chunk);
                    // Keep reading after detail-free failures, but never mark the stream clean.
                    let empty_failure = self.translated_responses && matches!(kind, "error" | "response.failed")
                        && chunk["error"].is_null() && chunk["response"]["error"].is_null();
                    if empty_failure {
                        self.rejected = true;
                        self.unclean = true;
                        self.pending.clear();
                        return;
                    }
                    self.failed |= matches!(kind, "error" | "response.failed");
                    self.response_terminal |= self.failed
                        || (!collecting && matches!(kind, "response.completed" | "response.done"));
                    // Translated streams can carry late deltas until the transport ends.
                    self.closed = self.response_terminal && !self.translated_responses;
                    if !kind.is_empty() && chunk["type"] != kind {
                        let name = kind.to_owned();
                        chunk["type"] = name.into();
                    }
                }
                if self.claude
                    && !collecting
                    && matches!(chunk["type"].as_str(), Some("message_stop"))
                {
                    self.closed = true;
                }
                if self.claude && chunk["type"] == "error" && chunk["error"].is_null() {
                    chunk = json!({"type":"error","error":{
                        "type":"server_error","message":"Upstream stream failed","code":"bad_gateway"
                    }});
                }
                if (!collecting || self.claude || self.gemini)
                    && (!chunk["error"].is_null()
                        || (self.gemini && !chunk["response"]["error"].is_null()))
                {
                    self.closed = true;
                    self.failed = true;
                }
                // Translation can hide upstream failure or cancellation from the peek buffer.
                if let Some(raw) = [&chunk, &chunk["response"], &chunk["message"]]
                    .into_iter().flat_map(|frame| [&frame["usage"], &frame["usageMetadata"]])
                    .find(|usage| usage.is_object())
                {
                    let estimated = raw["estimated"] == true;
                    self.upstream_estimate = estimated || (self.upstream_estimate
                        && (!collecting || self.claude || self.gemini));
                }
                if self.executor_chat && chunk["usage"].is_object() {
                    // Both executors attach their estimate to the verified final choice.
                    self.executor_finish = matches!(chunk["choices"][0]["finish_reason"].as_str(),
                        Some("stop" | "length" | "tool_calls"))
                        && chunk["usage"]["prompt_tokens"].is_u64()
                        && chunk["usage"]["completion_tokens"].is_u64();
                }
                if self.track_chat_estimates {
                    let choice = &chunk["choices"][0];
                    self.chat_choice |= choice["delta"].is_object() || choice["message"].is_object()
                        || choice["finish_reason"].is_string();
                    let usage = &chunk["usage"];
                    // Keep reported counters separate from local estimates, including late replacements.
                    if self.upstream_estimate && usage["prompt_tokens"].is_u64() {
                        let mut snapshot = json!({"prompt_tokens":usage["prompt_tokens"]});
                        for key in ["completion_tokens", "cached_tokens"] {
                            if let Some(n) = usage[key].as_u64() {
                                snapshot[key] = n.into();
                            }
                        }
                        if let Some(n) = usage["prompt_tokens_details"]["cached_tokens"].as_u64()
                            .filter(|&n| n > 0).or_else(|| usage["prompt_cache_hit_tokens"].as_u64())
                        {
                            snapshot["cached_tokens"] = n.into();
                        }
                        if let Some(n) = reasoning_tokens(usage) {
                            snapshot["reasoning_tokens"] = n.into();
                        }
                        if usage["estimated"] == true {
                            snapshot["estimated"] = true.into();
                        }
                        self.chat_snapshot = Some(snapshot);
                    }
                }
                self.rejected |= matches!(
                    chunk["type"].as_str(),
                    Some("error" | "response.failed" | "response.cancelled" | "response.canceled")
                ) || !chunk["response"]["error"].is_null() || !chunk["error"].is_null()
                    || [&chunk["response"]["status"], &chunk["status"], &chunk["choices"][0]["finish_reason"]]
                        .into_iter().any(|status| matches!(status.as_str(),
                            Some("error" | "failed" | "cancelled" | "canceled")));
                self.unclean |= self.rejected;
                emit(chunk);
            } else if chat_data {
                self.malformed_chat = true;
                self.fail(emit);
                return;
            } else {
                self.unclean = true;
            }
        }
        self.pending.clear();
    }
}

pub(crate) fn reasoning_tokens(usage: &Value) -> Option<u64> {
    usage["reasoning_tokens"].as_u64()
        .or_else(|| usage["completion_tokens_details"]["reasoning_tokens"].as_u64())
        .or_else(|| usage["output_tokens_details"]["reasoning_tokens"].as_u64())
        .filter(|&n| n <= i64::MAX as u64)
}

fn merge_chat_snapshot(slot: &mut Option<Value>, incoming: &Value) {
    if !incoming["prompt_tokens"].is_u64() || incoming["estimated"] == true {
        return;
    }
    let mut snapshot = json!({"prompt_tokens": incoming["prompt_tokens"],
        "completion_tokens": incoming["completion_tokens"].as_u64().unwrap_or_default()});
    for key in ["prompt_tokens_details", "completion_tokens_details"] {
        if incoming[key].is_object() {
            snapshot[key] = incoming[key].clone();
        }
    }
    if let Some(n) = incoming["prompt_tokens_details"]["cached_tokens"].as_u64()
        .filter(|&n| n > 0).or_else(|| incoming["prompt_cache_hit_tokens"].as_u64())
    {
        snapshot["cached_tokens"] = n.into();
    }
    if let Some(n) = reasoning_tokens(incoming) {
        snapshot["reasoning_tokens"] = n.into();
    }
    merge_usage(slot, &snapshot);
}

fn has_cache(usage: &Value) -> bool {
    usage["prompt_tokens_details"].is_object() || usage["cached_tokens"].is_u64()
        || usage["prompt_cache_hit_tokens"].is_u64()
}

// Token snapshots are cumulative; a later partial snapshot must not reset earlier counters.
fn merge_usage(slot: &mut Option<Value>, incoming: &Value) {
    let Some(fields) = incoming.as_object() else {
        return;
    };
    if !valid_usage(incoming) {
        return;
    }
    let usage = slot.get_or_insert_with(|| json!({}));
    for (key, value) in fields {
        let key = key.as_str();
        if value.is_object()
            || value
                .as_u64()
                .is_some_and(|n| n >= usage[key].as_u64().unwrap_or_default())
        {
            usage[key] = value.clone();
        }
    }
}

#[derive(Default)]
struct Call {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct Completion {
    first: Option<Value>,
    calls: BTreeMap<u64, Call>,
    text: String,
    reasoning: String,
    finish: Option<String>,
    usage: Option<Value>,
    error: Option<Value>,
    track_output: bool,
    saw_output: bool,
    error_after_output: bool,
}

impl Completion {
    fn add(&mut self, mut chunk: Value) {
        if !chunk["error"].is_null() {
            self.error_after_output = self.saw_output;
            self.error = Some(chunk["error"].take());
            return;
        }
        if self.track_output && !self.saw_output {
            self.saw_output = chunk["choices"].as_array().into_iter().flatten().any(|choice| {
                let delta = &choice["delta"];
                delta["content"].as_str().is_some_and(|s| !s.is_empty())
                    || delta["content"].as_array().is_some_and(|parts| !parts.is_empty())
                    || !reasoning_text(delta).is_empty()
                    || delta["tool_calls"].as_array().is_some_and(|calls| calls.iter().any(Value::is_object))
                    || delta["function_call"].is_object()
            });
        }
        let choice = &chunk["choices"][0];
        let delta = &choice["delta"];
        self.text
            .push_str(delta["content"].as_str().unwrap_or_default());
        self.reasoning.push_str(&reasoning_text(delta));
        if let Some(reason) = choice["finish_reason"].as_str().filter(|s| !s.is_empty()) {
            self.finish = Some(reason.to_owned());
        }
        for item in delta["tool_calls"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v.is_object())
        {
            let call = self
                .calls
                .entry(item["index"].as_u64().unwrap_or_default())
                .or_default();
            if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                call.id = id.to_owned();
            }
            call.name
                .push_str(item["function"]["name"].as_str().unwrap_or_default());
            call.arguments
                .push_str(item["function"]["arguments"].as_str().unwrap_or_default());
        }
        if chunk["usage"].is_object() {
            // Buffered Chat uses the last snapshot verbatim, including explicit zeroes.
            self.usage = Some(chunk["usage"].take());
        }
        if self.first.is_none() {
            self.first = Some(chunk);
        }
    }

    fn into_json(self, model: &str, ollama_final: bool) -> Option<Value> {
        if let Some(error) = self.error {
            return Some(json!({"error":error}));
        }
        let first = self.first?;
        let mut message = json!({"role":"assistant"});
        if !self.text.is_empty() || self.calls.is_empty() {
            message["content"] = self.text.into();
        } else if !ollama_final {
            message["content"] = Value::Null;
        }
        if !self.reasoning.is_empty() {
            message["reasoning_content"] = self.reasoning.into();
        }
        if !self.calls.is_empty() {
            message["tool_calls"] = Value::Array(self.calls.into_iter().map(|(index, tc)| {
                let mut call = json!({"id":tc.id,"type":"function","function":{"name":tc.name,"arguments":tc.arguments}});
                if ollama_final {
                    call["index"] = index.into();
                }
                call
            }).collect());
        }
        let now = now_ms();
        let id = first["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("chatcmpl-{now}"));
        let model = first["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(if model.is_empty() { "unknown" } else { model });
        let created = first["created"]
            .as_u64()
            .filter(|&n| n > 0)
            .unwrap_or((now / 1000) as u64);
        let mut result = json!({"id":id,"object":"chat.completion","created":created,"model":model,
            "choices":[{"index":0,"message":message,"finish_reason":self.finish.as_deref().unwrap_or("stop")}]});
        if let Some(usage) = self.usage {
            result["usage"] = usage;
        }
        Some(result)
    }
}

#[derive(Default)]
pub struct ChatCollector {
    decoder: Decoder,
    completion: Completion,
    native: Option<claude::Message>,
    gemini: Option<gemini::Collector>,
    response: Option<responses::Collector>,
}

impl ChatCollector {
    pub fn for_target(target: RequestFormat) -> Self {
        Self {
            decoder: Decoder {
                claude: target == RequestFormat::Claude,
                gemini: target == RequestFormat::Gemini,
                responses: target == RequestFormat::Responses,
                ..Decoder::default()
            },
            response: (target == RequestFormat::Responses).then(responses::Collector::default),
            gemini: (target == RequestFormat::Gemini).then(gemini::Collector::default),
            native: (target == RequestFormat::Claude).then(claude::Message::default),
            ..Self::default()
        }
    }
    fn read(&mut self, bytes: &[u8], eof: bool) {
        self.decoder.read(bytes, eof, true, |chunk| {
            if let Some(state) = &mut self.gemini {
                state.add(chunk);
            } else if let Some(response) = &mut self.response {
                response.add(chunk);
            } else if let Some(native) = &mut self.native {
                native.add(chunk);
            } else {
                self.completion.add(chunk);
            }
        });
    }
    pub fn push(&mut self, bytes: &[u8]) {
        self.read(bytes, false);
    }
    pub fn is_done(&self) -> bool {
        self.decoder.closed
    }
    pub(crate) fn require_executor_finish(&mut self) {
        self.decoder.executor_chat = true;
    }
    pub(crate) fn track_output(&mut self) {
        self.completion.track_output = true;
    }
    pub fn finish(self, model: &str) -> Option<Value> {
        self.finish_with_progress(model).0
    }
    pub(crate) fn finish_with_progress(mut self, model: &str) -> (Option<Value>, bool, bool, bool) {
        self.read(&[], true);
        let after_output = self.completion.error_after_output;
        // Translation may omit an upstream cancellation or synthesize a stop at EOF.
        let accepted = !self.decoder.failed && !self.decoder.rejected
            && (!self.decoder.executor_chat || !self.decoder.upstream_estimate
                || (self.decoder.executor_finish && self.decoder.executor_done));
        let reported = !self.decoder.upstream_estimate;
        (self.into_json(model), after_output, accepted, reported)
    }
    fn into_json(self, model: &str) -> Option<Value> {
        if let Some(state) = self.gemini {
            return state.finish(model);
        }
        if let Some(native) = self.native {
            return native.finish();
        }
        if let Some(response) = self.response {
            return response.finish(model);
        }
        self.completion.into_json(model, self.decoder.ollama_final)
    }
}

pub fn parse_sse_to_openai_response(raw: impl AsRef<[u8]>, model: &str) -> Option<Value> {
    let mut collector = ChatCollector::default();
    collector.push(raw.as_ref());
    collector.finish(model)
}

#[derive(Default)]
pub struct ChatStream {
    route: Option<claude::Route>,
    gemini: Option<gemini::Incoming>,
    antigravity: Option<gemini::Antigravity>,
    native_gemini: bool,
    responses: responses::Route,
    decoder: Decoder,
    ids: BTreeMap<(u64, u64), String>,
    input: usize,
    chars: usize,
    pub reasoning_alias_fields: bool,
    completion_deadline: Option<tokio::time::Instant>,
    usage: Option<Value>,
    finish_estimate: Option<Value>,
    awaiting_finish_usage: bool,
    reported_tokens: [bool; 2],
}

impl ChatStream {
    pub fn new(body: &Value) -> Self {
        Self {
            input: input_tokens(body),
            ..Self::default()
        }
    }
    pub fn is_done(&self) -> bool {
        self.decoder.closed
    }
    pub(crate) fn set_response_model(&mut self, model: &str) {
        if let responses::Route::Incoming(state) = &mut self.responses {
            state.set_model(model);
        }
    }
    pub(crate) fn set_tool_aliases(&mut self, aliases: crate::open_sse::translator::response::ToolAliases) {
        self.decoder.aliases = aliases;
    }
    pub(crate) fn set_claude_tools(&mut self, tools: crate::open_sse::utils::claude_cloaking::ToolMap) {
        self.decoder.claude_tools = tools;
    }
    pub(crate) fn require_response_terminal(&mut self) {
        if let responses::Route::Outgoing(state) = &mut self.responses {
            state.require_terminal = true;
        }
    }
    pub(crate) fn local_disconnect(&self) -> bool {
        self.decoder.local_disconnect
    }
    pub(crate) fn emit_disconnect(&mut self, out: &mut String) {
        self.decoder.local_disconnect = true;
        self.emit_response(out, responses::disconnected());
        out.push_str(DONE);
    }
    pub(crate) fn malformed_chat(&self) -> bool {
        self.decoder.malformed_chat
    }
    pub(crate) fn clean_terminal(&self) -> bool {
        self.is_done() && !self.decoder.failed && !self.decoder.unclean && !self.decoder.rejected
    }
    pub(crate) fn completion_deadline(&self) -> Option<tokio::time::Instant> {
        if self.is_done() || (!self.decoder.translated_responses && (self.decoder.failed || self.decoder.rejected)) {
            return None;
        }
        self.completion_deadline
    }
    pub(crate) fn expire_completion(&mut self) {
        // A verified finish with no trailer is not a transport failure.
        self.decoder.completion_expired = self.completion_deadline().is_some();
    }
    pub(crate) fn emitted_completion(&self, out: &str) -> bool {
        matches!(self.responses, responses::Route::Outgoing(_))
            && out.lines().any(|line| line == "event: response.completed")
    }
    pub(crate) fn completion_usage(&self) -> Option<&Value> {
        if self.decoder.failed || self.decoder.unclean || self.decoder.rejected || self.decoder.upstream_estimate {
            return None;
        }
        self.billing_usage().filter(|tokens| tokens["estimated"] != true)
    }
    pub(crate) fn track_chat_estimates(&mut self, executor_chat: bool) {
        self.decoder.executor_chat = executor_chat;
        self.decoder.track_chat_estimates = true;
    }
    pub(crate) fn can_record_usage(&self) -> bool {
        if let Some(snapshot) = &self.decoder.chat_snapshot {
            return self.decoder.chat_choice && self.clean_terminal()
                && (!self.decoder.executor_chat || snapshot["estimated"] != true || self.decoder.executor_finish);
        }
        !self.decoder.upstream_estimate && (self.clean_terminal()
            || (self.decoder.gemini_chat_eof && self.chars > 0 && !self.decoder.failed))
    }
    pub(crate) fn billing_usage(&self) -> Option<&Value> {
        if let Some(snapshot) = &self.decoder.chat_snapshot {
            return Some(snapshot);
        }
        self.gemini.as_ref().and_then(gemini::Incoming::translated_billing)
            .or_else(|| self.usage())
    }
    pub fn usage(&self) -> Option<&Value> {
        self.finish_estimate.as_ref().or(self.usage.as_ref())
    }
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.feed(bytes, false)
    }
    pub fn finish(&mut self) -> String {
        self.feed(&[], true)
    }
    pub fn cancel(&mut self) {
        if self.is_done() {
            return;
        }
        self.decoder.unclean = true;
        self.decoder.gemini_chat_eof = false;
        self.decoder.closed = true;
        self.decoder.pending = Vec::new();
        self.ids.clear();
        self.antigravity = None;
        self.gemini = None;
        self.route = None;
    }
    pub fn abort(&mut self, timeout: bool) -> String {
        if self.is_done() {
            return String::new();
        }
        let gemini = self.native_gemini || self.antigravity.is_some();
        let claude = self.sends_claude();
        self.cancel();
        let message = if timeout {
            "stream stall timeout"
        } else {
            "upstream connection lost"
        };
        let error = json!({"error":{"message":message,"type":"server_error","code":"internal_server_error"}});
        if gemini {
            return format!("data: {error}\n\n");
        }
        if matches!(self.responses, responses::Route::Native) {
            let mut out = String::new();
            if !self.decoder.response_terminal {
                self.emit_response(&mut out, responses::disconnected());
            }
            out.push_str(DONE);
            return out;
        }
        if self.responses.sends() {
            return responses::error(&error);
        }
        if claude {
            return claude::error(&error);
        }
        format!("data: {error}\n\n{DONE}")
    }

    fn feed(&mut self, bytes: &[u8], eof: bool) -> String {
        if self.is_done() {
            return String::new();
        }
        let mut out = String::new();
        let mut decoder = std::mem::take(&mut self.decoder);
        decoder.native_responses = matches!(self.responses, responses::Route::Native);
        decoder.translated_responses = matches!(self.responses, responses::Route::Incoming(_));
        decoder.native_gemini = self.native_gemini && !decoder.antigravity;
        decoder.gemini_chat = decoder.gemini && !self.native_gemini && !decoder.antigravity
            && !self.sends_claude() && !self.responses.sends();
        decoder.gemini_responses = decoder.gemini && self.responses.sends();
        if decoder.gemini_responses {
            // Gemini can send usage or an error after finishReason, before EOF or [DONE].
            self.require_response_terminal();
        }
        decoder.read(bytes, eof, false, |chunk| {
            // Translators can fill absent counters with zero before prepare sees them.
            if matches!(self.route, Some(claude::Route::Incoming(_))) {
                let raw = match chunk["type"].as_str() {
                    Some("message_start") => &chunk["message"]["usage"],
                    Some("message_delta" | "message_stop") => &chunk["usage"],
                    _ => &Value::Null,
                };
                self.reported_tokens[0] |= raw["input_tokens"].is_u64();
                self.reported_tokens[1] |= raw["output_tokens"].is_u64();
            } else if self.gemini.is_some() {
                let raw = chunk["response"].get("usageMetadata")
                    .filter(|v| v.is_object()).unwrap_or(&chunk["usageMetadata"]);
                if raw.is_object() {
                    self.reported_tokens = [raw["promptTokenCount"].is_u64(), raw["candidatesTokenCount"].is_u64()];
                }
            } else if self.responses_to_chat() {
                let raw = &chunk["response"]["usage"];
                self.reported_tokens = [
                    raw["input_tokens"].is_u64() || raw["prompt_tokens"].is_u64(),
                    raw["output_tokens"].is_u64() || raw["completion_tokens"].is_u64(),
                ];
            } else {
                self.reported_tokens = [chunk["usage"]["prompt_tokens"].is_u64(), chunk["usage"]["completion_tokens"].is_u64()];
            }
            // One absolute deadline: late trailers and keepalives must not extend the grace period.
            if self.completion_deadline.is_none() && self.route.is_none() && self.gemini.is_none()
                && matches!(&self.responses, responses::Route::Outgoing(state) if !state.require_terminal)
                && chunk["choices"].as_array().is_some_and(|choices| choices.iter().any(|choice| {
                    choice["finish_reason"].as_str().is_some_and(|reason| !reason.is_empty())
                }))
            {
                self.completion_deadline = Some(tokio::time::Instant::now() + COMPLETION_GRACE);
            }
            self.dispatch(&mut out, chunk);
        });
        if decoder.translated_responses && decoder.response_terminal && self.completion_deadline.is_none() {
            self.completion_deadline = Some(tokio::time::Instant::now() + COMPLETION_GRACE);
        }
        self.decoder = decoder;
        if self.antigravity.as_ref().is_some_and(gemini::Antigravity::overflowed) {
            self.decoder.failed = true;
            self.decoder.closed = true;
        }
        if self.is_done() && self.decoder.responses && !self.decoder.response_terminal {
            self.decoder.unclean = true;
            if matches!(self.responses, responses::Route::Native) {
                self.decoder.failed = true;
                self.emit_disconnect(&mut out);
                return out;
            }
        }
        if self.is_done() && !self.decoder.failed {
            // A pivot without a terminal chunk must not invent a successful completion.
            if eof && self.decoder.unclean && !self.decoder.rejected
                && (self.decoder.claude || self.decoder.gemini_responses)
                && matches!(&self.responses, responses::Route::Outgoing(state)
                    if !state.has_finish() && (!state.require_terminal || self.decoder.gemini_responses))
            {
                return out;
            }
            if self.decoder.unclean
                && matches!(&self.responses, responses::Route::Outgoing(state) if state.require_terminal)
            {
                self.decoder.failed = true;
                self.emit_disconnect(&mut out);
                return out;
            }
            if let Some(chunk) = self.gemini.as_mut().and_then(gemini::Incoming::finish) {
                self.dispatch_chat(&mut out, chunk);
            }
            self.end_responses(&mut out);
        }
        if self.is_done() && self.decoder.native_responses {
            if !self.decoder.inferred_terminal { out.push_str(DONE); }
            return out;
        }
        // Responses translated to Chat end with the finish chunk, not a sentinel.
        if self.is_done() && self.responses_to_chat() && (!self.decoder.failed || self.decoder.response_terminal) {
            return out;
        }
        if self.is_done() && (self.responses.sends() || self.native_gemini || self.antigravity.is_some()) {
            return out;
        }
        if self.is_done() && self.sends_claude() {
            self.end_claude(&mut out);
        } else if self.is_done() {
            if self.usage().is_none() && self.chars > 0 && !self.decoder.failed {
                self.usage = Some(estimate_usage(self.input, self.chars));
            }
            // Gemini-to-Chat closes after the final chunk, without a synthetic sentinel.
            if (!self.decoder.gemini_chat && !self.decoder.claude) || self.decoder.failed
                || (self.decoder.unclean && !self.decoder.gemini_chat_eof && !self.decoder.claude)
            {
                out.push_str(DONE);
            }
        }
        out
    }

    fn responses_to_chat(&self) -> bool {
        matches!(self.responses, responses::Route::Incoming(_)) && !self.sends_claude()
    }

    // True only when a raw prompt count replaced the already buffered estimate.
    fn merge_finish_usage(&mut self, incoming: &Value) -> bool {
        if !incoming.is_object() || incoming["estimated"] == true {
            return false;
        }
        let keys = ["prompt_tokens", "completion_tokens"];
        let mut snapshot = json!({});
        for (key, reported) in keys.into_iter().zip(self.reported_tokens) {
            if let Some(n) = incoming[key].as_u64().filter(|&n| reported || n > 0) {
                snapshot[key] = n.into();
            }
        }
        if let Some(n) = incoming["prompt_tokens_details"]["cached_tokens"].as_u64()
            .filter(|&n| n > 0)
            .or_else(|| incoming["prompt_cache_hit_tokens"].as_u64())
            .or_else(|| incoming["cached_tokens"].as_u64())
        {
            snapshot["cached_tokens"] = n.into();
        }
        if let Some(n) = reasoning_tokens(incoming) {
            snapshot["reasoning_tokens"] = n.into();
        }
        for details in ["prompt_tokens_details", "completion_tokens_details"] {
            if incoming[details].is_object() {
                snapshot[details] = incoming[details].clone();
            }
        }
        let Some(fields) = snapshot.as_object().filter(|fields| !fields.is_empty()) else {
            return false;
        };
        let actual = self.usage.get_or_insert_with(|| json!({}));
        for (key, value) in fields {
            let key = key.as_str();
            if value.is_object() || value.as_u64() >= actual[key].as_u64() {
                actual[key] = value.clone();
            }
        }
        let total = |u: &Value| u["prompt_tokens"].as_u64().unwrap_or_default()
            .saturating_add(u["completion_tokens"].as_u64().unwrap_or_default());
        if keys.iter().all(|&key| actual[key].is_u64()) {
            actual["total_tokens"] = total(actual).into();
            self.finish_estimate = None;
            return false;
        }
        let mut partial = estimate_usage(self.input, self.chars);
        if let (Some(fields), Some(counters)) = (partial.as_object_mut(), actual.as_object()) {
            fields.extend(counters.clone());
        }
        partial["total_tokens"] = total(&partial).into();
        self.finish_estimate = Some(partial);
        actual["prompt_tokens"].is_u64()
    }

    fn prepare(&mut self, chunk: &mut Value) -> bool {
        if !chunk["error"].is_null() {
            return true;
        }
        normalize_envelope(chunk, true);
        if chunk["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && (id.len() < 8 || id == "completion"))
        {
            let ext = &chunk["extend_fields"];
            let id = ext["requestId"]
                .as_str()
                .or(ext["traceId"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| now_ms().to_string());
            chunk["id"] = format!("chatcmpl-{id}").into();
        }
        for (i, choice) in chunk
            .get_mut("choices")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .enumerate()
        {
            let index = choice["index"].as_u64().unwrap_or(i as u64);
            let Some(delta) = choice.get_mut("delta").filter(|d| d.is_object()) else {
                continue;
            };
            if self.reasoning_alias_fields {
                let reasoning = reasoning_text(delta);
                if !reasoning.is_empty() {
                    delta["reasoning_content"] = reasoning.into();
                }
            }
            if delta["tool_calls"].as_array().is_some_and(Vec::is_empty) {
                if let Some(fields) = delta.as_object_mut() {
                    fields.remove("tool_calls");
                }
            }
            // Responses emits IDs only when announcing a tool, never on argument fragments.
            if self.responses_to_chat() {
                continue;
            }
            for tc in delta
                .get_mut("tool_calls")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
                .filter(|v| v.is_object())
            {
                let id = tc["id"].as_str().filter(|s| !s.is_empty());
                if let Some(j) = tc["index"].as_u64() {
                    if let Some(id) = id {
                        self.ids.insert((index, j), id.to_owned());
                    } else {
                        tc["id"] = self
                            .ids
                            .entry((index, j))
                            .or_insert_with(|| format!("call_{j}_{}", now_ms()))
                            .clone()
                            .into();
                    }
                } else if id.is_none() {
                    tc["id"] = format!("call_{}", now_ms()).into();
                }
            }
        }
        let choice = &chunk["choices"][0];
        let delta = &choice["delta"];
        let finished = choice["finish_reason"]
            .as_str()
            .is_some_and(|s| !s.is_empty());
        let len: usize = ["content", "reasoning_content"]
            .iter()
            .filter_map(|&k| delta[k].as_str())
            .map(|s| s.encode_utf16().count())
            .sum();
        if delta.is_object()
            && len == 0
            && !finished
            && (delta["content"].is_null() || delta["content"] == "")
            && delta["role"].is_null()
            && delta["tool_calls"].is_null()
            && delta["images"].is_null()
            && chunk["usage"].is_null()
            && reasoning_text(delta).is_empty()
            && chunk["choices"].as_array().is_some_and(|v| v.len() == 1)
        {
            return false;
        }
        self.chars = self.chars.saturating_add(len);
        let incoming = &chunk["usage"];
        if !finished && self.finish_estimate.is_some() {
            // Late Chat snapshots merge into the buffered estimate, never into raw billing counts.
            merge_chat_snapshot(&mut self.finish_estimate, incoming);
            return true;
        }
        if self.awaiting_finish_usage && chunk["choices"].as_array().is_some_and(Vec::is_empty) {
            self.merge_finish_usage(incoming);
            return true;
        }
        if finished {
            // Responses has no late Chat usage trailer, even for tool calls.
            if self.responses_to_chat() {
                if incoming.is_object() {
                    self.usage = Some(incoming.clone());
                    chunk["usage"] = buffered_usage(incoming.clone());
                }
                return true;
            }
            self.awaiting_finish_usage = choice["finish_reason"] == "tool_calls";
            self.finish_estimate = None;
            let reported_zero = (self.reported_tokens[0] && incoming["prompt_tokens"].as_u64() == Some(0))
                || (self.reported_tokens[1] && incoming["completion_tokens"].as_u64() == Some(0));
            let partial = self.reported_tokens[0] != self.reported_tokens[1];
            self.awaiting_finish_usage |= reported_zero || has_cache(incoming) || partial;
            if self.awaiting_finish_usage && !partial && !reported_zero
                && incoming["prompt_tokens"].as_u64().is_some_and(|n| n > 0)
                && incoming["completion_tokens"].as_u64().is_some_and(|n| n > 0)
                && incoming["estimated"] != true
            {
                merge_chat_snapshot(&mut self.usage, incoming);
                if let Some(actual) = &self.usage {
                    chunk["usage"] = buffered_usage(actual.clone());
                }
                return true;
            }
            if self.awaiting_finish_usage {
                self.finish_estimate = Some(estimate_usage(self.input, self.chars));
                let raw_prompt_merged = self.merge_finish_usage(incoming);
                if let Some(estimate) = &self.finish_estimate {
                    chunk["usage"] = if raw_prompt_merged {
                        buffered_usage(estimate.clone())
                    } else {
                        estimate.clone()
                    };
                } else if let Some(actual) = &self.usage {
                    chunk["usage"] = buffered_usage(actual.clone());
                }
                return true;
            }
            if !valid_usage(incoming) {
                let estimate = estimate_usage(self.input, self.chars);
                chunk["usage"] = estimate.clone();
                self.finish_estimate = Some(estimate);
                return true;
            }
        }
        if incoming.get("prompt_tokens").is_none() {
            return true;
        }
        merge_usage(&mut self.usage, incoming);
        if let Some(usage) = self.usage.as_mut().filter(|_| valid_usage(incoming)) {
            // Cache reads and reasoning are subsets, not additional input or output.
            let cached = incoming["prompt_tokens_details"]["cached_tokens"]
                .as_u64()
                .filter(|&n| n > 0)
                .or_else(|| incoming["prompt_cache_hit_tokens"].as_u64());
            let reasoning = reasoning_tokens(incoming);
            for (key, value) in [("cached_tokens", cached), ("reasoning_tokens", reasoning)] {
                if let Some(n) = value {
                    usage[key] = n.max(usage[key].as_u64().unwrap_or_default()).into();
                }
            }
            if incoming.get("prompt_cache_hit_tokens").is_some() {
                if let Some(fields) = usage.as_object_mut() {
                    fields.remove("prompt_cache_hit_tokens");
                }
            }
        }
        if finished {
            if let Some(usage) = &self.usage {
                chunk["usage"] = buffered_usage(usage.clone());
            }
        }
        true
    }
}

pub fn stream_chat<S, E>(
    source: S,
    mut state: ChatStream,
    cancel: tokio_util::sync::CancellationToken,
    stall: Duration,
) -> impl futures_util::Stream<Item = Result<bytes::Bytes, std::convert::Infallible>> + Send
where
    S: futures_util::Stream<Item = Result<bytes::Bytes, E>> + Send,
    E: Send,
{
    use futures_util::StreamExt;
    async_stream::stream! {
        let mut source = Box::pin(source);
        loop {
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => { state.cancel(); break; },
                _ = async {
                    match state.completion_deadline() {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => { state.expire_completion(); Ok(None) },
                result = tokio::time::timeout(stall, source.next()) => result,
            };
            let output = match next {
                Ok(Some(Ok(bytes))) => state.push(&bytes),
                Ok(Some(Err(_))) => state.abort(false),
                Err(_) => state.abort(true),
                Ok(None) => state.finish(),
            };
            if state.is_done() {
                drop(source);
                if !output.is_empty() { yield Ok(bytes::Bytes::from(output)); }
                break;
            }
            if !output.is_empty() { yield Ok(bytes::Bytes::from(output)); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_byte_boundary_and_trailing_usage() {
        let raw = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[{\"text\":\"nghĩ\"}]}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"đúng\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3}}"
        );
        let mut c = ChatCollector::default();
        for b in raw.as_bytes() {
            c.push(std::slice::from_ref(b));
        }
        let value = c.finish("model").unwrap();
        assert_eq!(value["choices"][0]["message"]["content"], "đúng");
        assert_eq!(value["choices"][0]["message"]["reasoning_content"], "nghĩ");
        assert_eq!(value["usage"]["prompt_tokens"], 3);
    }

    #[test]
    fn collector_keeps_bom_prefixed_tool_fragment_and_late_usage() {
        let raw = concat!(
            "\u{feff}",
            r#"data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"re","arguments":"{"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_sample","function":{"name":"ad","arguments":"}"}}]},"finish_reason":"tool_calls"}]}
data: [DONE]
"#,
            "data: \u{feff}",
            r#"{"choices":[],"usage":{"completion_tokens":2}}"#,
        );
        let mut collector = ChatCollector::default();
        for byte in raw.as_bytes() {
            collector.push(std::slice::from_ref(byte));
        }
        let value = collector.finish("fixture").unwrap();
        let message = &value["choices"][0]["message"];
        assert_eq!(
            message["tool_calls"],
            json!([{
                "id":"call_sample", "type":"function", "function":{"name":"read","arguments":"{}"}
            }])
        );
        assert_eq!(value["usage"], json!({"completion_tokens":2}));
    }

    #[test]
    fn collector_reads_only_data_and_keeps_exact_last_snapshot() {
        let mut collector = ChatCollector::default();
        collector.push(
            br#"{"error":{"status":500}}
data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":12}}
data: [DONE]
"#,
        );
        assert!(!collector.is_done());
        collector.push(br#"data: {"usage":{"prompt_tokens":0,"prompt_tokens_details":{"cached_tokens":0},"tier":"free"}}"#);
        let value = collector.finish("m").unwrap();
        assert_eq!(value["choices"][0]["message"]["content"], "ok");
        assert_eq!(
            value["usage"],
            json!({"prompt_tokens":0,"prompt_tokens_details":{"cached_tokens":0},"tier":"free"})
        );
    }

    #[test]
    fn collector_prefers_last_structured_error_over_partial_success() {
        let raw = br#"data: {"choices":[{"delta":{"content":"partial"}}]}
data: {"error":{"status":500}}
data: [DONE]
data: {"error":{"status":403}}"#;
        assert_eq!(
            parse_sse_to_openai_response(raw, "m"),
            Some(json!({"error":{"status":403}}))
        );
    }

    #[test]
    fn parallel_calls_are_ordered_by_index() {
        let raw = r#"data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"a","arguments":"{"}},{"index":0,"id":"a","function":{"name":"a","arguments":"[]"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}
data: [DONE]"#;
        let v = parse_sse_to_openai_response(raw, "m").unwrap();
        let msg = &v["choices"][0]["message"];
        assert!(msg["content"].is_null());
        assert_eq!(msg["tool_calls"][0]["id"], "a");
        assert_eq!(msg["tool_calls"][1]["function"]["arguments"], "{}");
    }

    #[test]
    fn terminal_is_unique_and_cancel_is_silent() {
        let mut s = ChatStream::default();
        assert_eq!(s.push(b"data: [DONE]\n\ndata: [DONE]\n"), DONE);
        assert!(s.finish().is_empty());
        let mut s = ChatStream::default();
        s.push(b"data: {");
        s.cancel();
        assert!(s.push(b"}\n").is_empty());
        assert!(s.finish().is_empty());
        assert!(s.abort(true).is_empty());

        for (mut terminal, expected) in [
            (json!({"response":{"status":"completed","error":null}}), "response.completed"),
            (json!({"response":{"status":"failed"}}), "response.failed"),
            (
                json!({"response":{"status":"completed","error":{"message":"failed"}}}),
                "response.failed",
            ),
            (
                json!({"response":{"status":"completed"},"error":{"message":"failed"}}),
                "response.failed",
            ),
        ] {
            let mut decoder = Decoder {
                responses: true,
                ..Decoder::default()
            };
            for status in ["completed", "failed"] {
                let tool = json!({"response":{"output":[{"type":"function_call","status":status}]}});
                decoder.read(format!("data: {tool}\n\n").as_bytes(), false, false, |chunk| {
                    assert_eq!(chunk, tool);
                });
                assert!(!decoder.closed && !decoder.failed && !decoder.unclean);
            }
            let raw = format!("data: {terminal}\n\ndata: {terminal}\n\n");
            let mut events = Vec::new();
            decoder.read(raw.as_bytes(), false, false, |chunk| events.push(chunk));
            terminal["type"] = expected.into();
            assert_eq!(events, vec![terminal]);
            assert!(decoder.closed);
            assert_eq!(decoder.failed, expected == "response.failed");
            assert_eq!(decoder.unclean, decoder.failed);
        }
    }

    #[test]
    fn split_snapshots_keep_only_last_usage_for_collected_json() {
        let raw = concat!(
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7}}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"đ\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"
        );
        let collected = parse_sse_to_openai_response(raw, "m").unwrap();
        assert_eq!(collected["usage"], json!({"completion_tokens":2}));
        for cut in 0..=raw.len() {
            let (left, right) = raw.as_bytes().split_at(cut);
            let mut stream = ChatStream::default();
            let out = stream.push(left) + &stream.push(right) + &stream.finish();
            assert_eq!(out.matches(DONE).count(), 1);
            assert!(out.contains("đ"));
            assert!(out.contains("estimated"));
            assert_eq!(stream.usage(), Some(&estimate_usage(0, 0)));
        }
    }

    #[test]
    fn cache_and_reasoning_are_subsets_of_unbuffered_usage() {
        let mut s = ChatStream::default();
        let raw = br#"data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":7},"completion_tokens_details":{"reasoning_tokens":3}}}

"#;
        let out = s.push(raw);
        let event: Value =
            serde_json::from_str(out.trim().strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(event["usage"]["total_tokens"], 2016);
        assert_eq!(event["usage"]["cached_tokens"], 7);
        assert_eq!(event["usage"]["reasoning_tokens"], 3);
        assert_eq!(s.usage().unwrap()["prompt_tokens"], 11);
        assert_eq!(s.usage().unwrap()["completion_tokens"], 5);
        assert_eq!(s.push(b"data: [DONE]\n"), DONE);
    }

    #[test]
    fn late_counters_merge_with_estimate_and_keep_cache() {
        let mut s = ChatStream::default();
        let out = s.push(b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n");
        assert!(out.contains("estimated"));
        assert!(!s.is_done());
        s.push(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":2,\"prompt_cache_hit_tokens\":4}}\n");
        assert_eq!(s.finish(), DONE);
        assert_eq!(
            s.usage().unwrap(),
            &json!({"prompt_tokens":2000,"completion_tokens":2,"cached_tokens":4,"total_tokens":2000,"estimated":true})
        );
    }

    #[test]
    fn finish_usage_distinguishes_missing_from_reported_zero_before_cancel() {
        for usage in [
            Value::Null,
            json!({}),
            json!({"prompt_tokens":0,"completion_tokens":0}),
        ] {
            let mut stream = ChatStream::new(&json!({}));
            stream.push(b"data: {\"usage\":{\"prompt_tokens\":42}}\n");
            let chunk = json!({"choices":[{"delta":{"content":"abcdef𐐀"},"finish_reason":"tool_calls"}],"usage":usage});
            let out = stream.push(format!("data: {chunk}\n").as_bytes());
            let event: Value =
                serde_json::from_str(out.trim().strip_prefix("data: ").unwrap()).unwrap();
            assert_eq!(
                event["usage"],
                if usage["completion_tokens"].is_u64() {
                    json!({"prompt_tokens":2042,"completion_tokens":0,"total_tokens":2042})
                } else {
                    json!({"prompt_tokens":2001,"completion_tokens":2,"total_tokens":2003,"estimated":true})
                }
            );
            if usage["completion_tokens"].is_u64() {
                assert_eq!(stream.usage(), Some(&json!({"prompt_tokens":42,"completion_tokens":0,"total_tokens":42})));
            } else {
                assert_eq!(stream.usage(), Some(&event["usage"]));
            }
            stream.cancel();
            assert!(stream.push(DONE.as_bytes()).is_empty());
            assert!(stream.finish().is_empty());
        }
    }

    #[test]
    fn terminal_without_finish_counts_utf16_but_disconnect_discards_tail() {
        let raw = "data: {\"choices\":[{\"delta\":{\"content\":\"abcdef𐐀\"}}]}\n";
        let mut s = ChatStream::default();
        s.push(raw.as_bytes());
        assert_eq!(s.finish(), DONE);
        assert_eq!(s.usage().unwrap()["completion_tokens"], 2);
        for timeout in [true, false] {
            let mut s = ChatStream::default();
            s.push(raw.as_bytes());
            s.push(b"data: {\"choices\":[");
            let terminal = s.abort(timeout);
            assert!(terminal.contains(if timeout {
                "stream stall timeout"
            } else {
                "upstream connection lost"
            }));
            assert_eq!(terminal.matches(DONE).count(), 1);
            assert!(s.usage().is_none());
            assert!(s.finish().is_empty());
        }
    }

    #[test]
    fn fragmented_calls_reuse_ids_by_index() {
        let mut s = ChatStream::default();
        s.push(b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\"},{\"index\":1,\"id\":\"b\"}]}}]}\n");
        let out = s.push(br#"data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"}"}},{"index":0,"function":{"arguments":"]"}}]}}]}
"#);
        let event: Value =
            serde_json::from_str(out.trim().strip_prefix("data: ").unwrap()).unwrap();
        let calls = &event["choices"][0]["delta"]["tool_calls"];
        assert_eq!(calls[0]["id"], "b");
        assert_eq!(calls[1]["id"], "a");
    }

    #[test]
    fn upstream_error_ends_both_paths_even_with_empty_delta() {
        let raw = b"data: {\"error\":{\"message\":\"failed\"},\"choices\":[{\"delta\":{}}]}\n\ndata: {\"id\":\"ignored\"}\n";
        let mut stream = ChatStream::default();
        let out = stream.push(raw);
        assert!(out.contains("failed"));
        assert!(!out.contains("ignored"));
        assert!(out.ends_with(DONE));
        assert!(stream.abort(false).is_empty());
        assert_eq!(
            parse_sse_to_openai_response(raw, "m").unwrap(),
            json!({"error":{"message":"failed"}})
        );
    }
}
