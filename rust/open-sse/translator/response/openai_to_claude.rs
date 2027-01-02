use super::*;

fn message_id(body: &Value, require_long_id: bool) -> String {
    let id = text(&body["id"]);
    let id = id.strip_prefix("chatcmpl-").unwrap_or(id);
    if !id.is_empty() && (!require_long_id || id.encode_utf16().take(8).count() == 8) {
        return id.to_owned();
    }
    if require_long_id && !id.is_empty() {
        for key in ["requestId", "traceId"] {
            let s = text(&body["extend_fields"][key]);
            if !s.is_empty() {
                return s.to_owned();
            }
        }
    }
    format!("msg_{}", now_ms())
}

fn envelope(body: &Value, require_long_id: bool) -> Value {
    json!({"id":message_id(body,require_long_id),"type":"message","role":"assistant","model":body["model"].as_str().unwrap_or("unknown"),"content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}})
}

pub(super) fn message(body: Value) -> Value {
    let choice = &body["choices"][0];
    if !choice.is_object() {
        return body;
    }
    let m = &choice["message"];
    let mut content = vec![];
    if let Some(s) = [
        &m["reasoning_content"],
        &m["provider_specific_fields"]["reasoning_content"],
        &m["reasoning"],
    ]
    .into_iter()
    .map(text)
    .find(|s| !s.is_empty())
    {
        content.push(json!({"type":"thinking","thinking":s}));
    }
    let answer = text(&m["content"]);
    if !answer.is_empty() {
        content.push(json!({"type":"text","text":answer}));
    }
    for tool in m["tool_calls"].as_array().into_iter().flatten() {
        let f = &tool["function"];
        let id = tool["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("toolu_{}_{}", now_ms(), content.len()));
        let name = f["name"].as_str().unwrap_or_else(|| text(&tool["name"]));
        let args = f
            .get("arguments")
            .filter(|v| !v.is_null())
            .unwrap_or(&tool["arguments"]);
        let input = if args.is_object() || args.is_array() {
            args.clone()
        } else {
            serde_json::from_str(text(args)).unwrap_or_else(|_| json!({}))
        };
        content.push(json!({"type":"tool_use","id":id,"name":name,"input":input}));
    }
    if content.is_empty() {
        content.push(json!({"type":"text","text":""}));
    }
    let mut result = envelope(&body, false);
    result["content"] = content.into();
    result["stop_reason"] = stop(text(&choice["finish_reason"])).into();
    let u = &body["usage"];
    for (src, dst) in [
        ("prompt_tokens", "input_tokens"),
        ("completion_tokens", "output_tokens"),
    ] {
        result["usage"][dst] = u[src]
            .as_u64()
            .filter(|n| *n > 0)
            .unwrap_or_else(|| count(&u[dst]))
            .into();
    }
    copy_cache(u, &mut result["usage"]);
    result
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
}

fn sanitize(name: &str, raw: String) -> String {
    let Ok(mut args) = serde_json::from_str::<Value>(&raw) else {
        return raw;
    };
    if name == "Read" && args.is_object() {
        for key in ["limit", "offset"] {
            let s = text(&args[key]);
            if digits(s) || (key == "offset" && s.strip_prefix('-').is_some_and(digits)) {
                if let Ok(n) = s.parse::<i64>() {
                    args[key] = n.into();
                }
            }
        }
        if let Some(n) = args["limit"].as_f64() {
            if n > 2000.0 {
                args["limit"] = 2000.into();
            }
            if n < 1.0 {
                if let Some(obj) = args.as_object_mut() {
                    obj.remove("limit");
                }
            }
        }
        if args["offset"].as_f64().is_some_and(|n| n < 0.0) {
            args["offset"] = 0.into();
        }
        let pages = text(&args["pages"]);
        let valid = text(&args["file_path"])
            .to_ascii_lowercase()
            .ends_with(".pdf")
            && (digits(pages)
                || pages
                    .split_once('-')
                    .is_some_and(|(a, b)| digits(a) && digits(b)));
        if !valid {
            if let Some(obj) = args.as_object_mut() {
                obj.remove("pages");
            }
        }
    }
    args.to_string()
}

const CACHE_FIELDS: [(&str, &str); 2] = [
    ("cached_tokens", "cache_read_input_tokens"),
    ("cache_creation_tokens", "cache_creation_input_tokens"),
];

fn copy_cache(u: &Value, result: &mut Value) {
    for (src, dst) in CACHE_FIELDS {
        if let Some(n) = u[dst].as_u64().or_else(|| u["prompt_tokens_details"][src].as_u64()) {
            result[dst] = n.into();
        }
    }
}

fn usage(u: &Value) -> Value {
    let mut input = i128::from(count(&u["prompt_tokens"]));
    let mut result = json!({"output_tokens":count(&u["completion_tokens"])});
    for (src, dst) in CACHE_FIELDS {
        // Only nested OpenAI cache counts are included in prompt_tokens.
        let included = u["prompt_tokens_details"][src].as_u64();
        input -= i128::from(included.unwrap_or_default());
        let tokens = included.unwrap_or_else(|| count(&u[dst]));
        if tokens > 0 {
            result[dst] = tokens.into();
        }
    }
    result["input_tokens"] = serde_json::Number::from_i128(input)
        .map(Value::Number)
        .unwrap_or_else(|| Value::from(input as f64));
    result
}

struct Tool {
    block: usize,
    name: String,
    args: String,
}

#[derive(Default)]
pub(crate) struct ToClaude {
    kiro: bool,
    direct_kiro: bool,
    started: bool,
    next: usize,
    active: Option<(&'static str, usize)>,
    tools: Vec<Tool>,
    indices: std::collections::HashMap<Value, usize>,
    counters: Value,
    finish: Option<&'static str>,
    terminal_sent: bool,
}

impl ToClaude {
    pub(crate) fn for_provider(provider_id: Option<&str>, chat_stream: bool) -> Self {
        let kiro = provider_id == Some("kiro");
        Self { kiro, direct_kiro: kiro && chat_stream, ..Self::default() }
    }

    fn close(&mut self, out: &mut Vec<Value>) {
        if let Some((_, i)) = self.active.take() {
            out.push(json!({"type":"content_block_stop","index":i}));
        }
    }

    fn start(&mut self, out: &mut Vec<Value>, block: Value) -> usize {
        self.close(out);
        let i = self.next;
        self.next += 1;
        out.push(json!({"type":"content_block_start","index":i,"content_block":block}));
        i
    }

    pub(crate) fn push(&mut self, chunk: Value) -> Vec<Value> {
        self.push_delta(chunk, false)
    }

    pub(crate) fn push_delta(&mut self, chunk: Value, from_responses: bool) -> Vec<Value> {
        if self.kiro && self.terminal_sent {
            return vec![];
        }
        update(&mut self.counters, &chunk["usage"]);
        let mut out = vec![];
        let choice = &chunk["choices"][0];
        let final_usage = !self.kiro
            && chunk["usage"]["prompt_tokens"].is_u64()
            && chunk["usage"]["completion_tokens"].is_u64();
        if self.finish.is_some() && !(from_responses && self.terminal_sent) {
            return if final_usage { self.finish() } else { out };
        }
        if !choice.is_object() {
            return out;
        }
        if !self.started {
            self.started = true;
            let message = envelope(&chunk, !self.direct_kiro);
            out.push(json!({"type":"message_start","message":message}));
        }
        let d = &choice["delta"];
        let answer = match &d["content"] {
            Value::Array(parts) => parts
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<String>(),
            v => text(v).to_owned(),
        };
        for (kind, s) in [("thinking", reasoning_text(d)), ("text", answer)] {
            if s.is_empty() {
                continue;
            }
            let index = match self.active {
                Some((k, i)) if k == kind => i,
                _ => {
                    let i = self.start(&mut out, json!({"type":kind,(kind):""}));
                    self.active = Some((kind, i));
                    i
                }
            };
            out.push(json!({"type":"content_block_delta","index":index,"delta":{"type":format!("{kind}_delta"),(kind):s}}));
        }
        for tc in d["tool_calls"].as_array().into_iter().flatten() {
            // Keep string and numeric tool indices distinct, as in a JS Map.
            let index = match &tc["index"] {
                Value::Null => Value::from(0),
                Value::Number(n) if n.is_f64() => n.as_f64()
                    .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v < u64::MAX as f64)
                    .map(|v| Value::from(v as u64))
                    .unwrap_or_else(|| tc["index"].clone()),
                Value::Array(_) | Value::Object(_) => continue,
                v => v.clone(),
            };
            let f = &tc["function"];
            if !self.indices.contains_key(&index) && !text(&tc["id"]).is_empty() {
                let name = text(&f["name"]);
                let name = if self.direct_kiro {
                    name
                } else {
                    name.strip_prefix("proxy_").unwrap_or(name)
                };
                let block = self.start(
                    &mut out,
                    json!({"type":"tool_use","id":tc["id"],"name":name,"input":{}}),
                );
                self.indices.insert(index.clone(), self.tools.len());
                if self.terminal_sent { continue; }
                self.tools.push(Tool {
                    block,
                    name: name.to_owned(),
                    args: String::new(),
                });
            }
            if !self.terminal_sent && let Some(&slot) = self.indices.get(&index) {
                self.tools[slot].args.push_str(text(&f["arguments"]));
            }
        }
        if self.terminal_sent { return out; }
        if let Some(reason) = choice["finish_reason"].as_str().filter(|s| !s.is_empty()) {
            self.close(&mut out);
            for tool in self.tools.drain(..) {
                if !tool.args.is_empty() {
                    // Kiro already validates the complete arguments and restores tool names.
                    let args = if self.direct_kiro {
                        tool.args
                    } else {
                        sanitize(&tool.name, tool.args)
                    };
                    out.push(json!({"type":"content_block_delta","index":tool.block,"delta":{"type":"input_json_delta","partial_json":args}}));
                }
                out.push(json!({"type":"content_block_stop","index":tool.block}));
            }
            self.finish = Some(stop(reason));
            // Direct Kiro ends on finish_reason, even without usage.
            if !self.kiro || self.direct_kiro || final_usage {
                out.extend(self.finish());
            }
        }
        out
    }

    pub(crate) fn finish(&mut self) -> Vec<Value> {
        if self.terminal_sent {
            return vec![];
        }
        let Some(reason) = self.finish else {
            if !self.kiro { return vec![]; }
            self.terminal_sent = true;
            return vec![
                json!({"type":"error","error":{"type":"api_error","message":"Incomplete upstream stream"}}),
            ];
        };
        self.terminal_sent = true;
        let counters = if self.kiro {
            let mut result = json!({
                "input_tokens": count(&self.counters["prompt_tokens"]),
                "output_tokens": count(&self.counters["completion_tokens"]),
            });
            copy_cache(&self.counters, &mut result);
            result
        } else {
            usage(&self.counters)
        };
        vec![
            json!({"type":"message_delta","delta":{"stop_reason":reason},"usage":counters}),
            json!({"type":"message_stop"}),
        ]
    }
}
