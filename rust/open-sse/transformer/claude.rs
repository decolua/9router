use super::*;
use crate::open_sse::translator::response::{FromClaude, ToClaude, buffer_input, update};

pub(super) enum Route {
    Incoming(FromClaude),
    Outgoing(ToClaude),
    Native,
}

fn frame(out: &mut String, value: &Value) {
    let Some(kind) = value["type"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    else {
        return;
    };
    out.push_str(&format!("event: {kind}\ndata: {value}\n\n"));
}

pub(super) fn error(value: &Value) -> String {
    let mut out = String::new();
    frame(&mut out, &json!({"type":"error","error":value["error"]}));
    out
}

impl ChatStream {
    pub fn between(source: RequestFormat, target: RequestFormat, body: &Value) -> Self {
        Self::between_provider(source, target, body, false, true, None)
    }

    pub(crate) fn between_provider(
        source: RequestFormat, target: RequestFormat, body: &Value, native_antigravity: bool,
        gemini_provider: bool, provider_id: Option<&str>,
    ) -> Self {
        use RequestFormat::*;
        let antigravity = source == Gemini && matches!(target, OpenAi | Claude | Gemini)
            && !native_antigravity && body["userAgent"] == "antigravity"
            && body["request"]["contents"].is_array();
        let pivot = if antigravity { OpenAi } else { source };
        let route = match (pivot, target) {
            (Gemini, _)
            | (OpenAi | Responses, Gemini)
            | (OpenAi, OpenAi)
            | (Responses, Responses)
            | (OpenAi, Responses)
            | (Responses, OpenAi) => None,
            (OpenAi | Responses, Claude) => Some(Route::Incoming(FromClaude::default())),
            (Claude, OpenAi | Responses | Gemini) => Some(Route::Outgoing(
                ToClaude::for_provider(provider_id, target == OpenAi),
            )),
            (Claude, Claude) => Some(Route::Native),
        };
        let mut stream = Self::new(body);
        stream.route = route;
        stream.decoder.gemini = target == Gemini;
        stream.native_gemini = pivot == Gemini && target == Gemini;
        stream.decoder.antigravity = antigravity || (stream.native_gemini && native_antigravity);
        if antigravity {
            stream.antigravity = Some(gemini::Antigravity::default());
        }
        stream.gemini = if target == Gemini && gemini_provider && pivot != Claude {
            Some(gemini::Incoming::separate_billing())
        } else {
            (target == Gemini && pivot != Gemini).then(gemini::Incoming::default)
        };
        stream.responses = responses::Route::new(source, target, body);
        if let Some(model) = body["model"].as_str() { stream.set_response_model(model); }
        stream.decoder.responses = target == Responses;
        stream.decoder.claude = target == Claude;
        stream
    }

    pub(super) fn sends_claude(&self) -> bool {
        matches!(self.route, Some(Route::Native | Route::Outgoing(_)))
    }

    fn merge_native_claude_usage(&mut self, usage: &Value) {
        let read = count(&usage["cache_read_input_tokens"]);
        let created = count(&usage["cache_creation_input_tokens"]);
        let hour = count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]);
        let merged = self.usage.get_or_insert_with(|| json!({}));
        // The first cache breakdown can replace a previously inclusive prompt count.
        let first_cache = (read.is_some() || created.is_some())
            && merged.get("cache_read_input_tokens").is_none()
            && merged.get("cache_creation_input_tokens").is_none();
        for (key, value) in [
            ("prompt_tokens", &usage["input_tokens"]),
            ("completion_tokens", &usage["output_tokens"]),
        ] {
            if let Some(n) = count(value) {
                let previous = merged[key].as_u64().unwrap_or_default();
                if (first_cache && key == "prompt_tokens") || n >= previous {
                    merged[key] = n.into();
                }
            }
        }
        for (key, next) in [
            ("cache_read_input_tokens", read),
            ("cache_creation_input_tokens", created),
            ("cache_creation_1h_input_tokens", hour),
        ] {
            if let Some(n) = next {
                merged[key] = n.max(merged[key].as_u64().unwrap_or_default()).into();
            }
        }
    }

    fn emit_claude(&mut self, out: &mut String, event: Value) {
        self.emit_claude_usage(out, event, false);
    }

    fn emit_claude_usage(&mut self, out: &mut String, mut event: Value, reported: bool) {
        let usage = if event["type"] == "message_start" {
            &event["message"]["usage"]
        } else {
            &event["usage"]
        };
        if usage.is_object() {
            if matches!(self.route, Some(Route::Native)) {
                if matches!(event["type"].as_str(), Some("message_start" | "message_delta" | "message_stop")) {
                    self.merge_native_claude_usage(usage);
                }
            } else {
                // Chat prompt counts already include cache; never mix them with Messages counters.
                if self.usage.as_ref().is_none_or(|u| u.get("prompt_tokens").is_none()) {
                    update(self.usage.get_or_insert_with(|| json!({})), usage);
                }
                if event["type"] == "message_delta" {
                    let has_tokens = ["input_tokens", "output_tokens"].iter()
                        .any(|key| usage[*key].as_u64().unwrap_or_default() > 0);
                    if !has_tokens && self.chars > 0 {
                        let estimate = estimate_usage(self.input, self.chars);
                        event["usage"] = json!({"input_tokens":estimate["prompt_tokens"],
                            "output_tokens":estimate["completion_tokens"],"estimated":true});
                    } else if reported || has_tokens || self.usage.is_some() && self.gemini.is_some() {
                        buffer_input(&mut event["usage"]);
                    }
                }
            }
        }
        frame(out, &event);
    }

    pub(super) fn dispatch(&mut self, out: &mut String, chunk: Value) {
        if self.native_gemini {
            let state = self.gemini.get_or_insert_with(gemini::Incoming::default);
            if let Some(usage) = state.native_usage(&chunk) {
                self.usage = valid_usage(&usage).then_some(usage);
            }
            out.push_str(&format!("data: {chunk}\n\n"));
            return;
        }
        if let Some(state) = &mut self.gemini {
            for c in state.push(chunk) {
                self.dispatch_chat(out, c);
            }
            return;
        }
        if self.sends_claude() && matches!(self.responses, responses::Route::Off) {
            let d = &chunk["choices"][0]["delta"];
            for key in ["content", "reasoning_content"] {
                if let Some(text) = d[key].as_str() {
                    self.chars = self.chars.saturating_add(text.encode_utf16().count());
                }
            }
        }
        let chunk = match &mut self.responses {
            responses::Route::Native => {
                self.emit_response(out, chunk);
                return;
            }
            responses::Route::Incoming(state) => {
                let Some(c) = state.push(chunk) else { return };
                c
            }
            _ => chunk,
        };
        self.dispatch_chat(out, chunk);
    }
    pub(super) fn dispatch_chat(&mut self, out: &mut String, chunk: Value) {
        if self.sends_claude() && !chunk["error"].is_null() {
            out.push_str(&error(&chunk));
            return;
        }
        let response_usage = matches!(self.responses, responses::Route::Incoming(_)) && chunk["usage"].is_object();
        let chunks = match &mut self.route {
            Some(Route::Incoming(state)) => state.push(chunk),
            Some(Route::Outgoing(state)) => {
                // Keep cumulative Chat snapshots separate from the client-facing Messages usage.
                let raw = &chunk["usage"];
                if self.gemini.is_none() && !matches!(&self.responses, responses::Route::Incoming(_))
                    && raw.is_object()
                {
                    let usage = self.usage.get_or_insert_with(|| json!({}));
                    let details = &raw["prompt_tokens_details"];
                    let cached = details["cached_tokens"].as_u64().filter(|&n| n > 0)
                        .or_else(|| raw["prompt_cache_hit_tokens"].as_u64());
                    for (key, next) in [
                        ("prompt_tokens", raw["prompt_tokens"].as_u64()),
                        ("completion_tokens", raw["completion_tokens"].as_u64()),
                        ("cached_tokens", cached),
                        ("reasoning_tokens", raw["completion_tokens_details"]["reasoning_tokens"].as_u64()),
                    ] {
                        if let Some(n) = next {
                            usage[key] = n.max(usage[key].as_u64().unwrap_or_default()).into();
                        }
                    }
                    if details.is_object() {
                        usage["prompt_tokens_details"] = details.clone();
                    }
                }
                state.push_delta(chunk, matches!(self.responses, responses::Route::Incoming(_)))
            }
            _ => vec![chunk],
        };
        for mut chunk in chunks {
            if let Some(state) = &mut self.antigravity {
                if !chunk["error"].is_null() || chunk["type"] == "error" {
                    out.push_str("data: {\"error\":{\"code\":502}}\n\n");
                    return;
                }
                // Keep provider counters separate from Chat's estimates and input buffer.
                merge_usage(&mut self.usage, &chunk["usage"]);
                if let Some(frame) = state.push(&chunk, self.usage.as_ref()) {
                    out.push_str(&format!("data: {frame}\n\n"));
                }
            } else if let responses::Route::Outgoing(state) = &mut self.responses {
                if !chunk["error"].is_null() {
                    out.push_str(&responses::error(&chunk));
                    return;
                }
                let raw = &chunk["usage"];
                if self.route.is_some() || self.gemini.is_some() {
                    merge_usage(&mut self.usage, raw);
                } else if raw["estimated"] != true && raw.get("prompt_tokens").is_some() {
                    merge_usage(&mut self.usage, raw);
                    // Nested details are snapshots; keep the cumulative subset separately.
                    if let Some(n) = raw["completion_tokens_details"]["reasoning_tokens"].as_u64() {
                        let usage = self.usage.get_or_insert_with(|| json!({}));
                        usage["reasoning_tokens"] = n.max(usage["reasoning_tokens"].as_u64().unwrap_or_default()).into();
                    }
                }
                for event in state.push(chunk) {
                    self.emit_response(out, event)
                }
            } else if self.sends_claude() {
                self.emit_claude_usage(out, chunk, response_usage);
            } else if self.prepare(&mut chunk) {
                out.push_str(&format!("data: {chunk}\n\n"));
            }
        }
    }

    pub(super) fn end_claude(&mut self, out: &mut String) {
        if self.decoder.failed {
            return;
        }
        if let Some(Route::Outgoing(state)) = &mut self.route {
            for event in state.finish() {
                self.emit_claude(out, event);
            }
        }
    }
}

fn count(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_str()?.trim().parse::<u64>().ok())
        .filter(|&n| n <= i64::MAX as u64)
}

#[derive(Default)]
pub(super) struct Message {
    message: Option<Value>,
    blocks: BTreeMap<u64, Value>,
    args: BTreeMap<u64, String>,
    error: Option<Value>,
}

impl Message {
    pub(super) fn add(&mut self, mut e: Value) {
        let i = e["index"].as_u64().unwrap_or_default();
        let d = &e["delta"];
        if !e["error"].is_null() {
            self.error = Some(e);
            return;
        }
        match e["type"].as_str() {
            Some("message_start") if e["message"].is_object() => {
                let mut message = e["message"].take();
                if let Some(usage) = message.get_mut("usage") {
                    Self::normalize_usage(usage);
                }
                self.message = Some(message);
            }
            Some("content_block_start") if e["content_block"].is_object() => {
                self.blocks.insert(i, e["content_block"].take());
            }
            Some("content_block_delta") => {
                let Some(block) = self.blocks.get_mut(&i) else {
                    return;
                };
                if let Some(s) = d["partial_json"].as_str() {
                    self.args.entry(i).or_default().push_str(s);
                }
                for key in ["text", "thinking", "signature"] {
                    if let Some(s) = d[key].as_str() {
                        let mut value = block[key].take();
                        if let Value::String(prev) = &mut value {
                            prev.push_str(s);
                        } else {
                            value = s.into();
                        }
                        block[key] = value;
                    }
                }
            }
            Some("message_delta" | "message_stop") => {
                let Some(m) = &mut self.message else { return };
                if e["type"] == "message_delta" {
                    for key in ["stop_reason", "stop_sequence", "stop_details"] {
                        if let Some(value) = d.get(key) {
                            m[key] = value.clone();
                        }
                    }
                }
                if e["usage"].is_object() {
                    if !m["usage"].is_object() {
                        m["usage"] = json!({});
                    }
                    let usage = &mut e["usage"];
                    Self::normalize_usage(usage);
                    Self::merge_usage(&mut m["usage"], usage);
                }
            }
            _ => {}
        }
    }

    fn normalize_usage(usage: &mut Value) {
        Self::normalize_counts(usage, &[
            "input_tokens", "output_tokens", "cache_read_input_tokens",
            "cache_creation_input_tokens",
        ]);
        if let Some(cache) = usage.get_mut("cache_creation") {
            if cache.is_object() {
                Self::normalize_counts(
                    cache,
                    &["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"],
                );
            } else {
                *cache = Value::Null;
            }
        }
    }

    fn normalize_counts(usage: &mut Value, keys: &[&str]) {
        let Some(fields) = usage.as_object_mut() else { return };
        for &key in keys {
            let Some(value) = fields.get_mut(key) else { continue };
            if let Some(n) = count(value) {
                *value = n.into();
            } else {
                fields.remove(key);
            }
        }
    }

    // Usage snapshots are cumulative and may update only part of a cache breakdown.
    fn merge_usage(current: &mut Value, incoming: &Value) {
        let Some(fields) = incoming.as_object() else { return };
        for (key, value) in fields {
            let key = key.as_str();
            if value.is_object() && current[key].is_object() {
                Self::merge_usage(&mut current[key], value);
            } else if value.is_u64() || value.is_object() {
                current[key] = value.clone();
            }
        }
    }

    pub(super) fn finish(mut self) -> Option<Value> {
        if self.error.is_some() {
            return self.error;
        }
        let mut m = self.message?;
        for (index, s) in self.args {
            if !s.is_empty() {
                self.blocks.get_mut(&index)?["input"] = serde_json::from_str(&s).ok()?;
            }
        }
        if !self.blocks.is_empty() {
            m["content"] = Value::Array(self.blocks.into_values().collect());
        }
        Some(m)
    }
}
