//! One observer per successful upstream response. Drop it on cancellation or transport error.
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const FRAME_CHARS: usize = 2 * 1024 * 1024;
const STREAM_CHARS: usize = 4 * FRAME_CHARS;
const ITEMS: usize = 256;
const MAX_UTF8_BYTES_PER_UNIT: usize = 3;

pub enum Provider {
    Gemini,
    Claude,
    Codex,
}

// Raw candidates only; the caller must enforce issuer, policy and history binding before use.
pub enum Turn {
    Gemini(Value),
    Claude(Vec<Value>),
    Codex(Vec<Value>),
}

impl Turn {
    /// Claude takes content directly; Gemini and Codex observe a complete JSON body.
    pub(crate) fn into_capture_input(self) -> Value {
        match self {
            Self::Claude(blocks) => Value::Array(blocks),
            Self::Gemini(message) => {
                let mut body = json!({"candidates":[{"index":0,"finishReason":"STOP"}]});
                body["candidates"][0]["content"] = message;
                body
            }
            Self::Codex(items) => {
                let mut body = json!({"status":"completed"});
                body["output"] = Value::Array(items);
                body
            }
        }
    }
}

pub struct Collector {
    provider: Provider,
    json: bool,
    pending: Vec<u8>,
    name: String,
    remaining: usize,
    parts: Vec<Value>,
    stop: Value,
    items: BTreeMap<usize, Value>,
    completed: Option<Turn>,
    failed: bool,
}

impl Collector {
    pub fn new(provider: Provider, content_type: &str) -> Option<Self> {
        let json = content_type.contains("application/json");
        if !content_type.is_empty() && !json && !content_type.contains("text/event-stream") {
            return None;
        }
        Some(Self {
            provider,
            json,
            pending: Vec::new(),
            name: String::new(),
            remaining: STREAM_CHARS,
            parts: Vec::new(),
            stop: Value::Null,
            items: BTreeMap::new(),
            completed: None,
            failed: false,
        })
    }

    pub fn push(&mut self, chunk: &[u8]) {
        if self.failed { return; }
        if self.read(chunk).is_none() {
            self.failed = true;
            self.pending = Vec::new();
            self.name = String::new();
            self.parts = Vec::new();
            self.items.clear();
            self.completed = None;
            self.stop = Value::Null;
        }
    }

    fn read(&mut self, mut chunk: &[u8]) -> Option<()> {
        while !chunk.is_empty() {
            let end = if self.json { None } else { chunk.iter().position(|&b| b == b'\n') };
            let n = end.unwrap_or(chunk.len());
            if n > FRAME_CHARS * MAX_UTF8_BYTES_PER_UNIT - self.pending.len() { return None; }
            self.pending.extend_from_slice(&chunk[..n]);
            let Some(end) = end else { break };
            self.frame()?;
            chunk = &chunk[end + 1..];
        }
        Some(())
    }

    /// Call only at clean EOF, never on a failed read.
    pub fn finish(mut self) -> Option<Turn> {
        if self.failed { return None; }
        if !self.pending.is_empty() { self.frame()?; }
        self.completed
    }

    fn frame(&mut self) -> Option<()> {
        let bytes = std::mem::take(&mut self.pending);
        let line = std::str::from_utf8(&bytes).ok()?;
        let line = if self.remaining == STREAM_CHARS { line.trim_start_matches('\u{feff}') } else { line };
        let size = line.encode_utf16().count();
        if size > FRAME_CHARS { return None; }
        self.remaining = self.remaining.checked_sub(size)?;
        let data = if self.json {
            line
        } else if let Some(name) = line.strip_prefix("event:") {
            self.name = name.trim().to_owned();
            return (self.name != "error").then_some(());
        } else if let Some(data) = line.strip_prefix("data:") {
            data.trim()
        } else {
            return Some(());
        };
        if !self.json && data == "[DONE]" { return self.completed.as_ref().map(|_| ()); }
        let event: Value = serde_json::from_str(data).ok()?;
        let name = std::mem::take(&mut self.name);
        let kind = event["type"].as_str().filter(|s| !s.is_empty()).unwrap_or(&name);
        if !event.is_object() || truthy(&event["error"]) || truthy(&event["done"])
            || matches!(kind, "error" | "response.failed" | "response.incomplete" | "response.cancelled")
        { return None; }
        if truthy(&event["response"]["error"]) || truthy(&event["incomplete_details"])
            || truthy(&event["response"]["incomplete_details"])
            || matches!(event["response"]["status"].as_str(), Some("failed" | "incomplete" | "cancelled"))
        { return None; }
        if self.completed.is_some() { return Some(()); }
        match self.provider {
            Provider::Gemini => self.gemini(&event),
            Provider::Claude => self.claude(&event, kind),
            Provider::Codex => self.codex(&event, kind),
        }
    }

    fn gemini(&mut self, event: &Value) -> Option<()> {
        let response = event.get("response").filter(|v| !v.is_null()).unwrap_or(event);
        if truthy(&response["error"]) { return None; }
        let Some(candidates) = response.get("candidates") else { return Some(()) };
        let candidates = candidates.as_array()?;
        if candidates.is_empty() { return Some(()); }
        let candidate = &candidates[0];
        if candidates.len() != 1 || !candidate.is_object() || index(&candidate["index"], 0)? != 0 {
            return None;
        }
        if let Some(parts) = candidate["content"].get("parts").filter(|v| !v.is_null()) {
            for part in parts.as_array()? {
                part.as_object()?;
                if let Some(last) = self.parts.last_mut()
                    && last["text"].is_string() && part["text"].is_string()
                    && !signed(last) && !signed(part) && last.get("thought") == part.get("thought")
                    && !truthy(&last["functionCall"]) && !truthy(&part["functionCall"])
                {
                    append(last, "text", &part["text"])?;
                } else {
                    if self.parts.len() >= ITEMS { return None; }
                    self.parts.push(part.clone());
                }
            }
        }
        if !truthy(&candidate["finishReason"]) && !self.json { return Some(()); }
        if truthy(&candidate["finishReason"]) && candidate["finishReason"] != "STOP" { return None; }
        let mut message = json!({"role":"model"});
        message["parts"] = Value::Array(std::mem::take(&mut self.parts));
        self.completed = Some(Turn::Gemini(message));
        Some(())
    }

    fn claude(&mut self, event: &Value, kind: &str) -> Option<()> {
        match kind {
            "content_block_start" => {
                let i = index(&event["index"], ITEMS)?;
                let block = &event["content_block"];
                block["type"].as_str()?;
                if self.parts.len() <= i { self.parts.resize(i + 1, Value::Null); }
                if !self.parts[i].is_null() { return None; }
                self.parts[i] = block.clone();
            }
            "content_block_delta" => {
                let block = self.parts.get_mut(index(&event["index"], ITEMS)?)?;
                block.as_object()?;
                let delta = &event["delta"];
                match delta["type"].as_str()? {
                    "thinking_delta" => append(block, "thinking", &delta["thinking"] )?,
                    "signature_delta" => append(block, "signature", &delta["signature"] )?,
                    "text_delta" => append(block, "text", &delta["text"] )?,
                    "input_json_delta" => append(block, "partial", &delta["partial_json"] )?,
                    _ => (),
                }
            }
            "message_delta" if truthy(&event["delta"]["stop_reason"]) => {
                self.stop = event["delta"]["stop_reason"].clone();
                if !valid_stop(&self.stop) { return None; }
            }
            _ => (),
        }
        if !self.json && kind != "message_stop" { return Some(()); }
        let reason = if truthy(&event["stop_reason"]) { &event["stop_reason"] } else { &self.stop };
        if truthy(reason) && !valid_stop(reason) {
            return None;
        }
        if self.json {
            let content = event["content"].as_array()?;
            if content.len() > ITEMS || content.iter().any(|b| !b["type"].is_string()) { return None; }
            self.parts = content.clone();
        } else {
            for block in &mut self.parts {
                let fields = block.as_object_mut()?;
                if let Some(partial) = fields.remove("partial") {
                    let partial = partial.as_str()?;
                    if !partial.is_empty() {
                        fields.insert("input".into(), serde_json::from_str(partial).ok()?);
                    }
                }
            }
        }
        self.completed = Some(Turn::Claude(std::mem::take(&mut self.parts)));
        Some(())
    }

    fn codex(&mut self, event: &Value, kind: &str) -> Option<()> {
        if kind == "response.output_item.done" {
            let i = index(&event["output_index"], self.items.len())?;
            let item = &event["item"];
            item.as_object()?;
            if self.items.insert(i, item.clone()).is_some() { return None; }
        }
        if !self.json && !matches!(kind, "response.completed" | "response.done") { return Some(()); }
        let result = if self.json { event } else { &event["response"] };
        result.as_object()?;
        if truthy(&result["error"]) || (truthy(&result["status"]) && result["status"] != "completed") {
            return None;
        }
        if let Some(output) = result.get("output") {
            let output = output.as_array()?;
            if output.len() > ITEMS { return None; }
            for (i, item) in output.iter().enumerate() {
                item.as_object()?;
                if let Some(previous) = self.items.get(&i)
                    && ["type", "id", "call_id"].iter().any(|&key| !previous[key].is_null()
                        && !item[key].is_null() && previous[key] != item[key])
                { return None; }
                if !self.items.contains_key(&i) || opaque(item).is_some() {
                    self.items.insert(i, item.clone());
                }
            }
        }
        let mut seen = HashSet::new();
        for (expected, (&index, item)) in self.items.iter().enumerate() {
            if index != expected || matches!(item["status"].as_str(),
                Some("in_progress" | "queued" | "failed" | "incomplete" | "cancelled")) {
                return None;
            }
            if let Some(v) = opaque(item) {
                let value = v.as_str()?;
                if value.trim().is_empty() || !seen.insert(value) { return None; }
            }
        }
        self.completed = Some(Turn::Codex(std::mem::take(&mut self.items).into_values().collect()));
        Some(())
    }
}

fn valid_stop(reason: &Value) -> bool {
    matches!(reason.as_str(), Some("end_turn" | "tool_use" | "stop_sequence"))
}

fn index(value: &Value, fallback: usize) -> Option<usize> {
    let i = if value.is_null() { fallback } else { usize::try_from(value.as_u64()?).ok()? };
    (i < ITEMS).then_some(i)
}

fn append(block: &mut Value, field: &str, fragment: &Value) -> Option<()> {
    let text = fragment.as_str()?;
    let target = &mut block[field];
    if target.is_null() { *target = Value::String(String::new()); }
    let Value::String(buffer) = target else { return None };
    buffer.push_str(text);
    Some(())
}

fn signed(part: &Value) -> bool {
    !part["thoughtSignature"].is_null() || !part["thought_signature"].is_null()
}

pub fn opaque(item: &Value) -> Option<&Value> {
    let value = match item["type"].as_str()? {
        "reasoning" if truthy(&item["encrypted_content"]) => &item["encrypted_content"],
        "reasoning" => &item["signature"],
        "function_call" | "custom_tool_call" | "mcp_approval_request" => &item["thought_signature"],
        _ => return None,
    };
    truthy(value).then_some(value)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
