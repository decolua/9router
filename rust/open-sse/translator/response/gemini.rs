use super::*;

#[derive(Default)]
pub(crate) struct Antigravity {
    id: String,
    model: String,
    candidates: BTreeMap<u64, Option<BTreeMap<u64, (String, String)>>>,
    retained: usize,
    overflowed: bool,
}

impl Antigravity {
    pub(crate) fn overflowed(&self) -> bool {
        self.overflowed
    }

    pub(crate) fn push(&mut self, chunk: &Value, usage: Option<&Value>) -> Option<Value> {
        const MAX_TOOL_BYTES: usize = 8 * 1024 * 1024;
        if self.overflowed {
            return None;
        }
        if self.id.is_empty() {
            self.id = chunk["id"].as_str().filter(|s| !s.is_empty())
                .map(str::to_owned).unwrap_or_else(|| format!("resp_{}", now_ms()));
        }
        if self.model.is_empty() {
            self.model = text(&chunk["model"]).to_owned();
        }
        let choices = chunk["choices"].as_array()?;
        let mut candidates = Vec::new();
        for (pos, choice) in choices.iter().enumerate().filter(|(_, c)| c.is_object()) {
            let slot = choice["index"].as_u64().unwrap_or(pos as u64);
            if self.candidates.len() >= responses::MAX_TOOLS && !self.candidates.contains_key(&slot) {
                self.overflowed = true;
                self.candidates.clear();
                return Some(json!({"error":{"code":502,"message":"Too many candidates"}}));
            }
            let entry = self.candidates.entry(slot).or_insert_with(|| Some(BTreeMap::new()));
            let Some(calls) = entry.as_mut() else { continue };
            let delta = &choice["delta"];
            let mut parts = Vec::new();
            let thought = reasoning_text(delta);
            if !thought.is_empty() {
                parts.push(json!({"thought":true,"text":thought}));
            }
            if !text(&delta["content"]).is_empty() {
                parts.push(json!({"text":delta["content"]}));
            }
            for (pos, call) in delta["tool_calls"].as_array().into_iter().flatten().enumerate() {
                let index = call["index"].as_u64().unwrap_or(pos as u64);
                let name = text(&call["function"]["name"]);
                let raw = &call["function"]["arguments"];
                let encoded;
                let args = if raw.is_null() || raw.is_string() { text(raw) } else {
                    encoded = raw.to_string();
                    encoded.as_str()
                };
                self.retained = self.retained.saturating_add(name.len()).saturating_add(args.len());
                if !calls.contains_key(&index) {
                    self.retained = self.retained.saturating_add(std::mem::size_of::<(u64, String, String)>());
                }
                if self.retained > MAX_TOOL_BYTES {
                    self.overflowed = true;
                    self.candidates.clear();
                    return Some(json!({"error":{"code":502,"message":"Tool calls too large"}}));
                }
                let (full_name, arguments) = calls.entry(index).or_default();
                full_name.push_str(name);
                arguments.push_str(args);
            }
            let finish = text(&choice["finish_reason"]);
            if !finish.is_empty() {
                for (name, raw) in std::mem::take(calls).into_values() {
                    self.retained -= std::mem::size_of::<(u64, String, String)>() + name.len() + raw.len();
                    let args = serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({}));
                    parts.push(json!({"functionCall":{"name":name,"args":args}}));
                }
                if parts.is_empty() {
                    parts.push(json!({"text":""}));
                }
            }
            if parts.is_empty() {
                continue;
            }
            let mut candidate = json!({"content":{"role":"model","parts":parts}});
            if choice["index"].is_u64() || choices.len() > 1 {
                candidate["index"] = slot.into();
            }
            if !finish.is_empty() {
                *entry = None;
                candidate["finishReason"] = match finish {
                    "length" => "MAX_TOKENS",
                    "content_filter" => "SAFETY",
                    _ => "STOP",
                }.into();
            }
            candidates.push(candidate);
        }
        if candidates.is_empty() {
            return None;
        }
        let mut response = json!({"candidates":candidates,"modelVersion":self.model,"responseId":self.id});
        if let Some(u) = chunk.get("usage").filter(|v| v.is_object()).or(usage) {
            let mut metadata = json!({
                "promptTokenCount":count(&u["prompt_tokens"]),
                "candidatesTokenCount":count(&u["completion_tokens"]),
                "totalTokenCount":count(&u["total_tokens"]),
            });
            let reasoning = count(&u["completion_tokens_details"]["reasoning_tokens"]);
            let cached = count(&u["prompt_tokens_details"]["cached_tokens"]);
            if reasoning > 0 {
                metadata["thoughtsTokenCount"] = reasoning.into();
            }
            if cached > 0 {
                metadata["cachedContentTokenCount"] = cached.into();
            }
            response["usageMetadata"] = metadata;
        }
        Some(json!({"response":response}))
    }
}

// Vertex, Gemini CLI and Antigravity share Gemini's bare or wrapped payload.
fn response(v: &Value) -> &Value {
    v.get("response").filter(|r| r.is_object()).unwrap_or(v)
}

pub(crate) fn metadata(v: &Value) -> &Value {
    response(v)
        .get("usageMetadata")
        .filter(|usage| usage.is_object())
        .unwrap_or(&v["usageMetadata"])
}

// Snapshots are cumulative but may report only some counters.
fn update_usage(counters: &mut Value, raw: &Value) -> bool {
    let Some(snapshot) = raw.as_object() else {
        return false;
    };
    let mut changed = false;
    for key in [
        "promptTokenCount",
        "candidatesTokenCount",
        "totalTokenCount",
        "thoughtsTokenCount",
        "cachedContentTokenCount",
    ] {
        if let Some(value) = snapshot.get(key).filter(|v| v.is_u64()) {
            if &counters[key] != value {
                counters[key] = value.clone();
                changed = true;
            }
        }
    }
    changed
}

fn model_version(r: &Value) -> &str {
    r["modelVersion"]
        .as_str()
        .filter(|model| !model.is_empty())
        .unwrap_or("gemini")
}

fn usage(raw: &Value) -> Value {
    usage_counts(raw, true)
}

fn usage_counts(raw: &Value, include_thoughts: bool) -> Value {
    let input = raw["promptTokenCount"].as_u64();
    let total = raw["totalTokenCount"].as_u64();
    let thoughts = raw["thoughtsTokenCount"].as_u64();
    let candidates = raw["candidatesTokenCount"].as_u64();
    let mut u = json!({});
    if let Some(n) = input {
        u["prompt_tokens"] = n.into();
    }
    if let Some(n) = total {
        u["total_tokens"] = n.into();
    }
    // Only client totals may infer output; the remainder already includes thoughts.
    if !include_thoughts {
        u["completion_tokens"] = candidates.unwrap_or_default().into();
    } else if let Some(n) = candidates {
        u["completion_tokens"] = n.saturating_add(thoughts.unwrap_or_default()).into();
    } else if let (Some(total), Some(input)) = (total, input) {
        u["completion_tokens"] = total.saturating_sub(input).max(thoughts.unwrap_or_default()).into();
    } else if let Some(n) = thoughts {
        u["completion_tokens"] = n.into();
    }
    if let Some(n) = thoughts {
        u["completion_tokens_details"] = json!({"reasoning_tokens":n});
    }
    if let Some(n) = raw["cachedContentTokenCount"].as_u64() {
        u["prompt_tokens_details"] = json!({"cached_tokens":n});
    }
    u
}

pub(crate) fn billing_usage(body: &Value) -> Value {
    usage_counts(metadata(body), false)
}

fn raw_metadata(body: &Value) -> &Value {
    body.get("usageMetadata")
        .filter(|m| m.is_object())
        .unwrap_or_else(|| metadata(body))
}

pub(crate) fn wrapped_billing_usage(body: &Value) -> Value {
    let raw = raw_metadata(body);
    if raw["estimated"] == true {
        return Value::Null;
    }
    usage_counts(raw, false)
}

fn candidate_usage(raw: &Value) -> Value {
    let prompt = count(&raw["promptTokenCount"]);
    let total = count(&raw["totalTokenCount"]);
    let candidates = count(&raw["candidatesTokenCount"]);
    let thoughts = count(&raw["thoughtsTokenCount"]);
    let cached = count(&raw["cachedContentTokenCount"]);
    let output = if candidates == 0 {
        total.saturating_sub(prompt).max(thoughts)
    } else {
        candidates.saturating_add(thoughts)
    };
    let mut usage = json!({"prompt_tokens":prompt,"completion_tokens":output,"total_tokens":total});
    if thoughts > 0 {
        usage["completion_tokens_details"] = json!({"reasoning_tokens":thoughts});
    }
    if cached > 0 {
        usage["prompt_tokens_details"] = json!({"cached_tokens":cached});
    }
    usage
}

// Trailers default input and output to zero without inferring output from totals.
fn merge_trailer(usage: &mut Value, raw: &Value) -> bool {
    if !raw.is_object() {
        return false;
    }
    let mut changed = false;
    for (key, value) in [
        ("prompt_tokens", Some(count(&raw["promptTokenCount"]))),
        ("completion_tokens", Some(count(&raw["candidatesTokenCount"]))),
        ("total_tokens", raw["totalTokenCount"].as_u64()),
        ("reasoning_tokens", raw["thoughtsTokenCount"].as_u64()),
        ("cached_tokens", raw["cachedContentTokenCount"].as_u64()),
    ] {
        if let Some(n) = value
            && Some(n) > usage[key].as_u64()
        {
            usage[key] = n.into();
            changed = true;
        }
    }
    changed
}

pub fn gemini_usage(body: &Value) -> Value {
    let raw = metadata(body);
    if raw.is_object() {
        usage(raw)
    } else {
        Value::Null
    }
}

fn unwrap_error(mut body: Value) -> Result<Value, Value> {
    if !body["error"].is_null() {
        return Err(body);
    }
    if !response(&body)["error"].is_null() {
        return Err(body["response"].take());
    }
    Ok(body)
}

fn image(part: &Value) -> Option<String> {
    let inline = part.get("inlineData").filter(|v| v.is_object()).or(part.get("inline_data"))?;
    let data = inline["data"].as_str().filter(|d| !d.is_empty())?;
    let mime = inline["mimeType"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| inline["mime_type"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("image/png");
    Some(format!("data:{mime};base64,{data}"))
}

fn tool(call: &Value, index: usize, stream: bool) -> Value {
    let name = text(&call["name"]);
    let id = call["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if stream {
                format!("{name}-{}-{index}", now_ms())
            } else {
                format!("call_{name}_{}_{index}", now_ms())
            }
        });
    let args = call
        .get("args")
        .filter(|v| !v.is_null())
        .map(Value::to_string)
        .unwrap_or_else(|| "{}".into());
    let mut t = json!({"id":id,"type":"function","function":{"name":name,"arguments":args}});
    if stream {
        t["index"] = index.into();
    }
    t
}

pub(super) fn from_responses(body: &Value, model: &str) -> Value {
    let answer = responses::last_message_text(body);
    let usage = &body["usage"];
    let cached = usage["cache_read_input_tokens"]
        .as_u64()
        .filter(|n| *n > 0)
        .unwrap_or_else(|| count(&usage["cached_tokens"]));
    let input = count(&usage["input_tokens"])
        .saturating_add(cached)
        .saturating_add(count(&usage["cache_creation_input_tokens"]));
    let output = count(&usage["output_tokens"]);
    let id = responses::collected_id(now_ms());
    json!({"response": {
        "candidates": [{
            "content": {"role": "model", "parts": [{"text": answer}]},
            "finishReason": "STOP",
            "index": 0
        }],
        "usageMetadata": {
            "promptTokenCount": input,
            "candidatesTokenCount": output,
            "totalTokenCount": input.saturating_add(output)
        },
        "modelVersion": model,
        "responseId": id
    }})
}

pub(super) fn completion(body: Value) -> Value {
    let body = match unwrap_error(body) {
        Ok(body) => body,
        Err(error) => return error,
    };
    let r = response(&body);
    let c = &r["candidates"][0];
    if !c.is_object() {
        return body;
    }
    let mut answer = String::new();
    let mut reasoning = String::new();
    let mut calls = vec![];
    for p in c["content"]["parts"].as_array().into_iter().flatten() {
        if p["thought"] == true {
            reasoning.push_str(text(&p["text"]));
        } else {
            answer.push_str(text(&p["text"]));
        }
        if p["functionCall"].is_object() {
            calls.push(tool(&p["functionCall"], calls.len(), false));
        }
        if let Some(url) = image(p) {
            answer.push_str(&format!("\n![image]({url})\n"));
        }
    }
    let mut msg = json!({"role":"assistant"});
    if !answer.is_empty() || calls.is_empty() {
        msg["content"] = answer.into();
    }
    if !reasoning.is_empty() {
        msg["reasoning_content"] = reasoning.into();
    }
    let mut reason = c["finishReason"]
        .as_str()
        .filter(|reason| !reason.is_empty())
        .unwrap_or("stop")
        .to_ascii_lowercase();
    if !calls.is_empty() {
        msg["tool_calls"] = Value::Array(calls);
        if reason == "stop" {
            reason = "tool_calls".into();
        }
    }
    let id = r["responseId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| now_ms().to_string());
    let created = chrono::DateTime::parse_from_rfc3339(text(&r["createTime"]))
        .map(|t| t.timestamp())
        .unwrap_or_else(|_| (now_ms() / 1000) as i64);
    let model = model_version(r);
    let mut out = json!({"id":format!("chatcmpl-{id}"),"created":created,"model":model,"object":"chat.completion","choices":[{"index":0,"message":msg,"finish_reason":reason}]});
    let raw = metadata(&body);
    if raw.is_object() {
        // Unlike SSE, Node attributes thoughts to the prompt in JSON responses.
        let thoughts = count(&raw["thoughtsTokenCount"]);
        out["usage"] = json!({
            "prompt_tokens": count(&raw["promptTokenCount"]).saturating_add(thoughts),
            "completion_tokens": count(&raw["candidatesTokenCount"]),
            "total_tokens": count(&raw["totalTokenCount"]),
        });
        if thoughts > 0 {
            out["usage"]["completion_tokens_details"] = json!({"reasoning_tokens":thoughts});
        }
    }
    out
}

#[derive(Default)]
pub(crate) struct Incoming {
    id: String,
    model: String,
    candidates: BTreeMap<u64, Option<usize>>,
    counters: Value,
    usage_pending: bool,
    finish_sent: bool,
    separate_thoughts: bool,
    billing: Option<Value>,
    failed: bool,
}

pub(crate) fn failure_status(status: &str) -> bool {
    let status = status.trim();
    let status = status.strip_prefix("response.").unwrap_or(status);
    ["error", "failed", "canceled", "cancelled"]
        .iter().any(|s| status.eq_ignore_ascii_case(s))
}

pub(crate) fn failed_frame(body: &Value) -> bool {
    [body, response(body)].into_iter().any(|frame| {
        ["type", "status", "finishReason"].into_iter()
            .any(|key| frame[key].as_str().is_some_and(failure_status))
            || frame["candidates"].as_array().into_iter().flatten().any(|candidate| {
                candidate["finishReason"].as_str().is_some_and(failure_status)
            })
    })
}

impl Incoming {
    pub(crate) fn separate_billing() -> Self {
        Self { separate_thoughts: true, ..Self::default() }
    }

    pub(crate) fn translated_billing(&self) -> Option<&Value> {
        self.billing.as_ref()
    }

    pub(crate) fn native_usage(&mut self, body: &Value) -> Option<Value> {
        let raw = if self.separate_thoughts { raw_metadata(body) } else { metadata(body) };
        update_usage(&mut self.counters, raw)
            .then(|| usage_counts(&self.counters, !self.separate_thoughts))
    }

    fn chunk(&self, index: u64, delta: Value, finish: Option<&str>) -> Value {
        json!({"id":self.id,"model":self.model,"created":(now_ms()/1000) as u64,"object":"chat.completion.chunk","choices":[{"index":index,"delta":delta,"finish_reason":finish}]})
    }

    pub(crate) fn push(&mut self, body: Value) -> Vec<Value> {
        if self.failed {
            return vec![];
        }
        let body = match unwrap_error(body) {
            Ok(body) => body,
            Err(error) => {
                self.failed = true;
                self.counters = Value::Null;
                self.billing = None;
                self.usage_pending = false;
                self.candidates.clear();
                return vec![error];
            }
        };
        let r = response(&body);
        let candidates = r["candidates"].as_array().map(Vec::as_slice).unwrap_or_default();
        let raw = metadata(&body);
        if candidates.iter().any(Value::is_object) && raw.is_object() {
            // Translation replaces the whole snapshot, even when the output decreases.
            self.counters = candidate_usage(raw);
            self.usage_pending = true;
        } else {
            self.usage_pending |= merge_trailer(&mut self.counters, raw_metadata(&body));
        }
        let mut out = vec![];
        if !candidates.iter().any(Value::is_object) {
            return out;
        }
        if self.id.is_empty() {
            let id = r["responseId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("msg_{}", now_ms()));
            self.id = format!("chatcmpl-{id}");
            self.model = model_version(r).to_owned();
        }
        let mut endings = Vec::new();
        for (pos, c) in candidates.iter().enumerate().filter(|(_, c)| c.is_object()) {
            let slot = c["index"].as_u64().unwrap_or(pos as u64);
            let mut index = match self.candidates.get(&slot) {
                Some(None) => continue,
                Some(Some(index)) => *index,
                None if self.candidates.len() >= responses::MAX_TOOLS => {
                    self.failed = true;
                    self.candidates.clear();
                    self.counters = Value::Null;
                    self.usage_pending = false;
                    self.billing = None;
                    return vec![json!({"error":{"code":"bad_gateway","message":"Too many candidates"}})];
                }
                None => {
                    out.push(self.chunk(slot, json!({"role":"assistant"}), None));
                    0
                }
            };
            for p in c["content"]["parts"].as_array().into_iter().flatten() {
                let s = text(&p["text"]);
                if !s.is_empty() {
                    let delta = if p["thought"] == true {
                        json!({"reasoning_content":s})
                    } else {
                        json!({"content":s})
                    };
                    out.push(self.chunk(slot, delta, None));
                }
                if p["functionCall"].is_object() {
                    let mut call = tool(&p["functionCall"], index, true);
                    if slot != 0 && text(&p["functionCall"]["id"]).is_empty() {
                        call["id"] = format!("{}-{slot}", text(&call["id"])).into();
                    }
                    index += 1;
                    out.push(self.chunk(slot, json!({"tool_calls":[call]}), None));
                }
                if let Some(url) = image(p) {
                    out.push(self.chunk(slot,
                        json!({"images":[{"type":"image_url","image_url":{"url":url}}]}),
                        None,
                    ));
                }
            }
            if let Some(f) = c["finishReason"].as_str().filter(|s| !s.is_empty()) {
                let reason = Some(match f.to_ascii_uppercase().as_str() {
                    "MAX_TOKENS" => "length",
                    "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" => "content_filter",
                    _ if index > 0 => "tool_calls",
                    _ => "stop",
                });
                self.candidates.insert(slot, None);
                endings.push(self.chunk(slot, json!({}), reason));
            } else {
                self.candidates.insert(slot, Some(index));
            }
        }
        if let Some(last) = endings.last_mut() && self.candidates.values().all(Option::is_none) {
            self.attach_usage(last);
            self.finish_sent = true;
        }
        out.extend(endings);
        out
    }

    pub(crate) fn finish(&mut self) -> Option<Value> {
        self.candidates.clear();
        if !self.usage_pending {
            return None;
        }
        let mut chunk = json!({"choices":[]});
        self.attach_usage(&mut chunk);
        if self.finish_sent && !self.separate_thoughts {
            self.billing = Some(self.counters.clone());
        }
        Some(chunk)
    }

    fn attach_usage(&mut self, chunk: &mut Value) {
        if self.usage_pending {
            if self.separate_thoughts {
                // Candidate thoughts are already in output; only trailer reasoning is separate.
                let mut billing = self.counters.clone();
                if let Some(fields) = billing.as_object_mut() {
                    fields.remove("completion_tokens_details");
                }
                self.billing = Some(billing);
            }
            self.usage_pending = false;
            chunk["usage"] = self.counters.clone();
        }
    }
}

#[derive(Default)]
pub(crate) struct Collector {
    envelope: Value,
    parts: Vec<Value>,
    candidate: Value,
    counters: Value,
}

impl Collector {
    pub(crate) fn add(&mut self, body: Value) {
        if !self.envelope["error"].is_null() {
            return;
        }
        let body = match unwrap_error(body) {
            Ok(body) => body,
            Err(error) => {
                self.envelope = error;
                return;
            }
        };
        let raw = metadata(&body);
        if raw.is_object() {
            let mut snapshot = raw.clone();
            update_usage(&mut snapshot, &self.counters);
            update_usage(&mut snapshot, raw);
            self.counters = snapshot;
        }
        let r = response(&body);
        for key in ["responseId", "modelVersion", "createTime", "promptFeedback"] {
            if let Some(v) = r.get(key) {
                self.envelope[key] = v.clone();
            }
        }
        let c = &r["candidates"][0];
        if c.is_object() {
            self.parts.extend(
                c["content"]["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned(),
            );
            if self.candidate.is_null() {
                self.candidate = json!({"index":0,"content":{"role":"model"}});
            }
            if let Some(f) = c.get("finishReason") {
                self.candidate["finishReason"] = f.clone();
            }
        }
    }

    pub(crate) fn finish(mut self, model: &str) -> Option<Value> {
        if !self.envelope["error"].is_null() {
            return Some(self.envelope);
        }
        if self.candidate.is_null() && self.envelope["promptFeedback"].is_null() {
            return None;
        }
        if self.envelope["modelVersion"].is_null() {
            self.envelope["modelVersion"] = model.into();
        }
        if self.candidate.is_object() {
            self.candidate["content"]["parts"] = Value::Array(self.parts);
            self.envelope["candidates"] = Value::Array(vec![self.candidate]);
        }
        if self.counters.is_object() {
            self.envelope["usageMetadata"] = self.counters;
        }
        Some(self.envelope)
    }
}
