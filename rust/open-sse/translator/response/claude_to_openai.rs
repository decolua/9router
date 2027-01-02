use super::*;

fn unfence(raw: &str) -> &str {
    let prefix = raw.trim_start().strip_prefix("```").map(str::trim_start);
    let s = prefix
        .filter(|p| p.get(..4).is_some_and(|x| x.eq_ignore_ascii_case("json")))
        .map_or(raw, |p| p[4..].trim_start());
    s.trim_end().strip_suffix("```").map_or(s, str::trim_end)
}

fn usage(u: &Value, cache: bool) -> Value {
    let mut prompt = count(&u["input_tokens"]);
    let output = count(&u["output_tokens"]);
    let mut details = Value::Null;
    if cache {
        for (src, dst) in [
            ("cache_read_input_tokens", "cached_tokens"),
            ("cache_creation_input_tokens", "cache_creation_tokens"),
        ] {
            let n = count(&u[src]);
            if n > 0 {
                prompt = prompt.saturating_add(n);
                details[dst] = n.into();
            }
        }
    }
    let mut result = json!({"prompt_tokens":prompt,"completion_tokens":output,"total_tokens":prompt.saturating_add(output)});
    if !details.is_null() {
        result["prompt_tokens_details"] = details;
    }
    result
}

pub(super) fn completion(body: Value) -> Value {
    if body["choices"].is_array() || !(body["content"].is_null() || body["content"].is_array()) {
        return body;
    }
    let mut answer = String::new();
    let mut thinking = String::new();
    let mut tools = Vec::new();
    for b in body["content"].as_array().into_iter().flatten() {
        match text(&b["type"]) {
            "text" => answer.push_str(unfence(text(&b["text"]))),
            "thinking" => thinking.push_str(text(&b["thinking"])),
            "tool_use" => {
                let args = if b["input"].is_null() {
                    "{}".to_owned()
                } else {
                    b["input"].to_string()
                };
                tools.push(json!({"id":b["id"],"type":"function","function":{"name":b["name"],"arguments":args}}));
            }
            _ => {}
        }
    }
    let mut msg = json!({"role":"assistant"});
    if !answer.is_empty() || tools.is_empty() {
        msg["content"] = answer.into();
    }
    if !thinking.is_empty() {
        msg["reasoning_content"] = thinking.into();
    }
    if !tools.is_empty() {
        msg["tool_calls"] = tools.into();
    }
    let reason = match text(&body["stop_reason"]) {
        "" | "end_turn" => "stop",
        "tool_use" => "tool_calls",
        s => s,
    };
    let id = body["id"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| now_ms().to_string());
    let mut result = json!({"id":format!("chatcmpl-{id}"),"model":body["model"].as_str().unwrap_or("claude"),"choices":[{"index":0,"message":msg,"finish_reason":reason}]});
    if body["usage"].is_object() {
        result["usage"] = usage(&body["usage"], false);
    }
    result
}

#[derive(Default)]
pub(crate) struct FromClaude {
    id: String,
    model: Value,
    calls: BTreeMap<u64, (usize, Value, bool)>,
    next_call: usize,
    server_tools: std::collections::BTreeSet<u64>,
    counters: Value,
    finished: bool,
    failed: bool,
}

impl FromClaude {
    fn chunk(&self, delta: Value, reason: Option<&str>) -> Value {
        json!({"id":self.id,"object":"chat.completion.chunk","created":(now_ms()/1000) as u64,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":reason}]})
    }

    fn merge_usage(&mut self, incoming: &Value, start: bool) {
        if !incoming.is_object() {
            return;
        }
        for key in ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] {
            if let Some(n) = incoming[key].as_u64() {
                self.counters[key] = n.into();
            }
        }
        let output = if start { 0 } else { count(&incoming["output_tokens"]) };
        self.counters["output_tokens"] = output.into();
    }

    pub(crate) fn push(&mut self, event: Value) -> Vec<Value> {
        if self.failed {
            return vec![];
        }
        if !event["error"].is_null() || event["type"] == "error" {
            self.failed = true;
            if event["error"].is_null() {
                return vec![json!({"error":{"type":"server_error","message":"Upstream stream failed","code":"bad_gateway"}})];
            }
            let mut error = event;
            if let Some(fields) = error.as_object_mut() {
                fields.remove("usage");
                fields.remove("choices");
            }
            return vec![error];
        }
        if event["choices"].is_array() {
            return vec![event];
        }
        let mut out = vec![];
        let i = count(&event["index"]);
        let d = &event["delta"];
        let b = &event["content_block"];
        match text(&event["type"]) {
            "message_start" => {
                *self = Self::default();
                let m = &event["message"];
                let id = m["id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("msg_{}", now_ms()));
                self.id = format!("chatcmpl-{id}");
                self.model = m["model"].clone();
                self.merge_usage(&m["usage"], true);
                out.push(self.chunk(json!({"role":"assistant"}), None));
            }
            "content_block_start" | "content_block_delta" | "content_block_stop" if self.finished => {}
            "content_block_start" if b["type"] == "server_tool_use" => {
                self.server_tools.insert(i);
            }
            "content_block_delta" if self.server_tools.contains(&i) => {}
            "content_block_stop" if self.server_tools.remove(&i) => {}
            "content_block_start" if b["type"] == "tool_use" => {
                let index = self.next_call;
                self.next_call += 1;
                self.calls.insert(i, (index, b["id"].clone(), false));
                out.push(self.chunk(json!({"tool_calls":[{"index":index,"id":b["id"],"type":"function","function":{"name":b["name"],"arguments":""}}]}),None));
            }
            "content_block_delta" if d["type"] == "thinking_delta" && !text(&d["thinking"]).is_empty() => {
                out.push(self.chunk(json!({"reasoning_content":d["thinking"]}), None))
            }
            "content_block_delta" if d["type"] == "text_delta" && !text(&d["text"]).is_empty() => {
                out.push(self.chunk(json!({"content":d["text"]}), None))
            }
            "content_block_delta" if d["type"] == "input_json_delta" => {
                let args = text(&d["partial_json"]);
                if !args.is_empty() && let Some((index, id, seen)) = self.calls.get_mut(&i) {
                    *seen = true;
                    let delta = json!({"tool_calls":[{"index":index,"id":id,"function":{"arguments":args}}]});
                    out.push(self.chunk(delta, None));
                }
            }
            "content_block_stop" => {
                if let Some((index, id, false)) = self.calls.remove(&i) {
                    let delta = json!({"tool_calls":[{"index":index,"id":id,"function":{"arguments":"{}"}}]});
                    out.push(self.chunk(delta, None));
                }
            }
            "message_delta" | "message_stop" => {
                if event["type"] == "message_delta" {
                    self.merge_usage(&event["usage"], false);
                } else {
                    update(&mut self.counters, &event["usage"]);
                }
                if self.finished {
                    if event["usage"].is_object() {
                        let mut late = self.chunk(json!({}), None);
                        late["choices"] = json!([]);
                        late["usage"] = usage(&self.counters, true);
                        out.push(late);
                    }
                    return out;
                }
                let reason = match text(&d["stop_reason"]) {
                    "" if event["type"] != "message_stop" => return out,
                    "" if self.next_call > 0 => "tool_calls",
                    "max_tokens" => "length",
                    "tool_use" => "tool_calls",
                    "refusal" => {
                        let note = text(&d["stop_details"]["explanation"]);
                        if !note.is_empty() {
                            out.push(self.chunk(json!({"content":note}), None));
                        }
                        "content_filter"
                    }
                    _ => "stop",
                };
                let mut last = self.chunk(json!({}), Some(reason));
                if self.counters.is_object() {
                    last["usage"] = usage(&self.counters, event["type"] != "message_stop");
                }
                out.push(last);
                self.finished = true;
            }
            _ => {}
        }
        out
    }
}
