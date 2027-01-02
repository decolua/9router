pub(crate) use super::super::request::responses::Tools;
use super::*;
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn args(v: &Value) -> String {
    match v {
        Value::Null => "{}".into(),
        Value::String(s) => s.clone(),
        _ => v.to_string(),
    }
}
fn id(v: &Value) -> String {
    v.as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4().simple()))
}
fn usage(u: &Value, to_response: bool) -> Value {
    let mut input = u["input_tokens"]
        .as_u64()
        .unwrap_or(count(&u["prompt_tokens"]));
    let output = u["output_tokens"]
        .as_u64()
        .unwrap_or(count(&u["completion_tokens"]));
    let cached = [
        &u["input_tokens_details"]["cached_tokens"],
        &u["prompt_tokens_details"]["cached_tokens"],
        &u["cache_read_input_tokens"],
        &u["cached_tokens"],
    ]
    .into_iter()
    .find_map(Value::as_u64);
    let reasoning = [
        &u["output_tokens_details"]["reasoning_tokens"],
        &u["completion_tokens_details"]["reasoning_tokens"],
        &u["reasoning_tokens"],
    ]
    .into_iter()
    .find_map(Value::as_u64);
    let (a, b) = if to_response {
        ("input_tokens", "output_tokens")
    } else {
        if u["input_tokens_details"]["cached_tokens"].is_null() {
            input = input
                .saturating_add(count(&u["cache_read_input_tokens"]))
                .saturating_add(count(&u["cache_creation_input_tokens"]))
        }
        ("prompt_tokens", "completion_tokens")
    };
    let mut v = json!({"total_tokens":input.saturating_add(output)});
    v[a] = input.into();
    v[b] = output.into();
    if let Some(n) = cached {
        v[format!("{a}_details")]["cached_tokens"] = n.into()
    }
    if let Some(n) = reasoning {
        v[format!("{b}_details")]["reasoning_tokens"] = n.into()
    }
    if !to_response && let Some(n) = u["cache_creation_input_tokens"].as_u64() {
        v["prompt_tokens_details"]["cache_creation_tokens"] = n.into();
    }
    v
}
pub(crate) fn response_snapshot(u: &Value) -> Value {
    let mut snapshot = usage(u, true);
    snapshot["total_tokens"] = count(&u["total_tokens"]).into();
    // Flat cache counters are separate; nested breakdowns are already in the input total.
    if u["input_tokens_details"]["cached_tokens"].as_u64().is_none()
        && u["prompt_tokens_details"]["cached_tokens"].as_u64().is_none()
        && let Some(n) = snapshot["input_tokens_details"]["cached_tokens"].as_u64()
        && let Some(fields) = snapshot.as_object_mut()
    {
        fields.remove("input_tokens_details");
        fields.insert("cache_read_input_tokens".into(), n.into());
    }
    if let Some(n) = u["cache_creation_input_tokens"].as_u64() {
        snapshot["cache_creation_input_tokens"] = n.into();
    }
    snapshot
}
fn tool(map: &Tools, call: &Value) -> Value {
    let f = &call["function"];
    let name = text(&f["name"]);
    let identity = map.identity(name).unwrap_or(&Value::Null);
    let custom = identity["type"] == "custom";
    let cid = text(&call["id"]);
    let prefix = if custom { "ctc" } else { "fc" };
    let mut item = json!({"type":if custom{"custom_tool_call"}else{"function_call"},"id":format!("{prefix}_{cid}"),"call_id":cid,"name":identity["name"].as_str().unwrap_or(name)});
    if identity["namespace"].is_string() {
        item["namespace"] = identity["namespace"].clone()
    }
    let a = args(&f["arguments"]);
    if custom {
        let parsed = serde_json::from_str::<Value>(&a).unwrap_or_default();
        item["input"] = text_or(&parsed["input"], &a).into()
    } else {
        item["arguments"] = a.into()
    }
    item
}
fn text_or<'a>(v: &'a Value, default: &'a str) -> &'a str {
    v.as_str().unwrap_or(default)
}
fn message(s: &str) -> Value {
    json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":s,"annotations":[]}]})
}
fn reasoning(s: &str) -> Value {
    json!({"type":"reasoning","summary":[{"type":"summary_text","text":s}]})
}
pub(super) fn response(body: Value, request: &Value) -> Value {
    let choice = &body["choices"][0];
    if !choice.is_object() {
        return body;
    }
    let m = &choice["message"];
    let mut output = vec![];
    let thought = reasoning_text(m);
    if !thought.is_empty() {
        output.push(reasoning(&thought))
    }
    let content = text(&m["content"]);
    if !content.is_empty() {
        output.push(message(content))
    }
    let tools = Tools::prepare(request).unwrap_or_default().0;
    output.extend(list(&m["tool_calls"]).iter().map(|c| tool(&tools, c)));
    let status = match text(&choice["finish_reason"]) {
        "tool_calls" | "stop" | "" => "completed",
        s => s,
    };
    let key = text(&body["id"]);
    let created = body["created"].as_u64().filter(|n| *n > 0)
        .unwrap_or_else(|| (now_ms() / 1000) as u64);
    let model = body["model"].as_str().filter(|s| !s.is_empty()).unwrap_or("unknown");
    let u = &body["usage"];
    let prompt = count(&u["prompt_tokens"]);
    let completion = count(&u["completion_tokens"]);
    let mut totals = usage(u, true);
    if prompt > 0 {
        totals["input_tokens"] = prompt.into();
    }
    if completion > 0 {
        totals["output_tokens"] = completion.into();
    }
    totals["total_tokens"] = u["total_tokens"].as_u64().filter(|n| *n > 0)
        .unwrap_or_else(|| prompt.saturating_add(completion)).into();
    json!({
        "id":format!("resp_{}",key.strip_prefix("chatcmpl-").unwrap_or(key)),
        "object":"response", "created_at":created, "model":model, "status":status,
        "background":false, "error":null, "output":output, "usage":totals
    })
}
pub(super) fn last_message_text(body: &Value) -> &str {
    list(&body["output"])
        .iter()
        .rev()
        .filter(|item| item["type"] == "message")
        .filter_map(|item| {
            let parts = item["content"].as_array()?;
            parts
                .iter()
                .find(|part| part["type"] == "output_text")
                .and_then(|part| part["text"].as_str())
                .or_else(|| parts.iter().find_map(|part| part["text"].as_str()))
        })
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}

pub(super) fn collected_id(now: u128) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut random = uuid::Uuid::new_v4().as_u128();
    let mut id = format!("resp_{now}_");
    for _ in 0..6 {
        id.push(DIGITS[(random % DIGITS.len() as u128) as usize] as char);
        random /= DIGITS.len() as u128;
    }
    id
}

pub(super) fn completion(body: &Value, collected_model: Option<&str>) -> Value {
    let status = text(&body["status"]);
    if status == "failed" || !body["error"].is_null() {
        return terminal_error(body, "bad_gateway");
    }
    if matches!(status, "cancelled" | "canceled") {
        return terminal_error(body, "response_cancelled");
    }
    let incomplete = if status == "incomplete" {
        let Some(reason) = incomplete_reason(body) else {
            return terminal_error(body, "response_incomplete");
        };
        Some(reason)
    } else {
        None
    };
    let collected = collected_model.is_some();
    let mut content = String::new();
    let mut thought = String::new();
    let mut calls = vec![];
    if collected {
        content.push_str(last_message_text(body));
    }
    for item in list(&body["output"]) {
        match text(&item["type"]) {
            "message" if !collected => {
                for part in list(&item["content"]) {
                    content.push_str(text(&part["text"]));
                }
            }
            "reasoning" if !collected => {
                for part in list(&item["summary"]) {
                    thought.push_str(text(&part["text"]));
                }
            }
            "function_call" | "custom_tool_call" if incomplete.is_none() => {
                if collected && item["type"] != "function_call" {
                    continue;
                }
                let call_id = if collected && text(&item["call_id"]).is_empty() {
                    format!("call_{}_{}_{}", text(&item["name"]), now_ms(), calls.len())
                } else {
                    id(&item["call_id"])
                };
                let arguments = if collected {
                    &item["arguments"]
                } else {
                    item.get("arguments").unwrap_or(&item["input"])
                };
                calls.push(json!({
                    "id": call_id, "type": "function",
                    "function": {"name": item["name"], "arguments": args(arguments)}
                }));
            }
            _ => {}
        }
    }
    if !collected && content.is_empty() {
        content.push_str(text(&body["output_text"]))
    }
    let mut m = json!({"role":"assistant","content":content});
    if !thought.is_empty() {
        m["reasoning_content"] = thought.into()
    }
    let finish = if let Some(reason) = incomplete {
        reason
    } else if !calls.is_empty() {
        if content.is_empty() {
            m["content"] = Value::Null
        }
        m["tool_calls"] = calls.into();
        "tool_calls"
    } else {
        match text(&body["status"]) {
            "completed" | "done" | "" => "stop",
            s => s,
        }
    };
    let (response_id, model, created) = match collected_model {
        Some(model) => {
            let now = now_ms();
            let response_id = body["id"].as_str().filter(|s| !s.is_empty())
                .map(str::to_owned).unwrap_or_else(|| format!("chatcmpl-{now}"));
            // Collected Responses use the requested model for downstream chat clients.
            let created = body["created_at"].as_u64().filter(|n| *n > 0)
                .unwrap_or((now / 1000) as u64);
            (Value::from(response_id), Value::from(model), Value::from(created))
        }
        None => (body["id"].clone(), body["model"].clone(), body["created_at"].clone()),
    };
    json!({"id":response_id,"model":model,"created":created,"object":"chat.completion","choices":[{"index":0,"finish_reason":finish,"message":m}],"usage":usage(&body["usage"],false)})
}
pub(crate) fn event_kind<'a>(event: &'a str, chunk: &'a Value) -> &'a str {
    let kind = text(&chunk["type"]);
    let response = &chunk["response"];
    let names = [event, kind];
    let statuses = [text(&response["status"]), text(&chunk["status"])];
    if names.contains(&"error") {
        return "error";
    }
    if names.iter().any(|s| matches!(*s, "response.failed" | "response.error"))
        || statuses.contains(&"failed")
        || !response["error"].is_null()
        || !chunk["error"].is_null()
    {
        return "response.failed";
    }
    for name in names {
        if matches!(name, "response.cancelled" | "response.canceled") {
            return name;
        }
    }
    if names.contains(&"response.incomplete") || statuses.contains(&"incomplete") {
        return "response.incomplete";
    }
    if !matches!(event, "response.completed" | "response.done")
        && !matches!(kind, "response.completed" | "response.done")
        && statuses.iter().any(|s| matches!(*s, "cancelled" | "canceled"))
    {
        return "response.cancelled";
    }
    let name = if event.is_empty() { kind } else { event };
    match name {
        "response.completed" | "response.done" => name,
        _ if response["status"] == "completed" => "response.completed",
        _ => name,
    }
}

fn incomplete_reason(body: &Value) -> Option<&'static str> {
    match text(&body["incomplete_details"]["reason"]) {
        "max_output_tokens" => Some("length"),
        "content_filter" => Some("content_filter"),
        _ => None,
    }
}

// Preserve provider wording but stop before sensitive fields or opaque values.
fn public_stream_message(message: &str) -> Option<String> {
    const MAX_ERROR_BYTES: usize = 1024;
    let message = message.trim();
    if message.is_empty() || message.len() > MAX_ERROR_BYTES || message.chars().any(char::is_control) {
        return None;
    }
    let mut offset = 0;
    for part in message.split_inclusive(char::is_whitespace) {
        let word = part.trim_end();
        let lower = word.to_ascii_lowercase();
        let sensitive = ["authorization", "bearer", "cookie", "password", "secret", "credential",
            "api_key", "api-key", "apikey", "access_token", "refresh_token", "session", "sk-", "sk_",
            "eyj", "ghp_", "github_pat_", "aiza", "x-api", "://", "@", "=", "{", "}", "\\"]
            .iter().any(|marker| lower.contains(marker))
            || lower.split(|c: char| !c.is_ascii_alphabetic()).any(|v| matches!(v, "key" | "token" | "auth" | "jwt" | "basic"))
            || word.len() > 64 || word.split(|c: char| !c.is_ascii_alphanumeric()).any(|v| v.len() > 20)
            || word.bytes().filter(u8::is_ascii_digit).count() > 10;
        if sensitive {
            let prefix = message[..offset].trim_end();
            return Some(if prefix.is_empty() { "[redacted]".into() } else { format!("{prefix} [redacted]") });
        }
        offset += part.len();
    }
    Some(message.to_owned())
}

fn terminal_error(e: &Value, fallback: &str) -> Value {
    let r = &e["response"];
    let code = [&e["error"], &r["error"], e, r]
        .into_iter()
        .filter_map(|v| v["code"].as_str())
        .find(|code| matches!(*code,
            "bad_gateway" | "server_error" | "internal_server_error" | "service_unavailable"
            | "stream_disconnected" | "rate_limit_exceeded" | "insufficient_quota"
            | "quota_exceeded" | "model_not_found" | "invalid_request_error"
            | "invalid_api_key" | "context_length_exceeded" | "content_filter"
            | "content_policy_violation" | "max_output_tokens" | "timeout"
            | "cancelled" | "canceled" | "response_cancelled" | "response_incomplete"
        ))
        .unwrap_or(fallback);
    json!({"error":{"type":"server_error","message":"Upstream stream failed","code":code}})
}

const MAX_HISTORY: usize = 8 * 1024 * 1024;
pub(super) const MAX_TOOLS: usize = 1024;

#[derive(Default)]
struct Call {
    item: String,
    call: String,
    position: Option<u64>,
    announced: bool,
    needs_snapshot: bool,
    full: bool,
    name: String,
    custom: bool,
    closed: bool,
    arguments: String,
    runs: Vec<(u32, u32)>,
}

impl Call {
    fn fragments(&self) -> impl Iterator<Item = (u32, &str)> {
        self.runs.iter().scan(0usize, move |start, &(order, end)| {
            let part = &self.arguments[*start..end as usize];
            *start = end as usize;
            Some((order, part))
        })
    }
    fn distinct_from(&self, other: &Self) -> bool {
        self.custom != other.custom
            || matches!((self.position, other.position), (Some(a), Some(b)) if a != b)
            || (!self.item.is_empty() && !other.item.is_empty() && self.item != other.item)
            || (!self.call.is_empty() && !other.call.is_empty() && self.call != other.call)
    }
    fn joined_fragments(&self, other: &Self) -> (String, Vec<(u32, u32)>) {
        let mut arguments = String::with_capacity(self.arguments.len() + other.arguments.len());
        let mut runs = Vec::with_capacity(self.runs.len() + other.runs.len());
        let mut left = self.fragments().peekable();
        let mut right = other.fragments().peekable();
        loop {
            let part = match (left.peek(), right.peek()) {
                (None, None) => break,
                (Some(a), Some(b)) if a.0 < b.0 => left.next(),
                (_, Some(_)) => right.next(),
                _ => left.next(),
            };
            if let Some((order, value)) = part {
                arguments.push_str(value);
                runs.push((order, arguments.len() as u32));
            }
        }
        (arguments, runs)
    }
    fn delta(&self, index: usize) -> Value {
        json!({"index":index,"id":id(&Value::String(self.call.clone())),"type":"function",
            "function":{"name":self.name,"arguments":self.arguments}})
    }
}

#[derive(Default)]
pub(crate) struct Incoming {
    started: u64,
    model: String,
    calls: Vec<Call>,
    chat_stream: bool,
    chat_indices: Option<BTreeMap<String, usize>>,
    finish_sent: bool,
    emitted_args: std::collections::BTreeSet<usize>,
    claude: bool,
    anonymous: [bool; 2],
    saw_tool: bool,
    saw_incomplete: bool,
    finished: bool,
    retained: usize,
}
impl Incoming {
    pub(crate) fn for_openai() -> Self {
        Self { chat_indices: Some(BTreeMap::new()), ..Self::default() }
    }

    fn chat_tool_event(&mut self, kind: &str, item: &Value, event: &Value) -> Option<Value> {
        let event_id = event["item_id"].as_str().filter(|v| !v.is_empty());
        let item_id = if kind.ends_with(".delta") {
            event_id
        } else {
            item["id"].as_str().filter(|v| !v.is_empty()).or(event_id)
        };
        let call = if kind == "response.output_item.added" {
            let call_id = item["call_id"].as_str().filter(|v| !v.is_empty())
                .map(str::to_owned).unwrap_or_else(|| format!("call_{}", now_ms()));
            let key = item_id.unwrap_or(&call_id);
            let name = text(&item["name"]);
            if !self.reserve(key.len() + name.len() + call_id.len() + std::mem::size_of::<String>()) {
                return self.limit();
            }
            let slots = self.chat_indices.as_mut()?;
            let next = slots.len();
            let index = *slots.entry(key.to_owned()).or_insert(next);
            json!({"index":index,"id":call_id,"type":"function","function":{"name":name,"arguments":""}})
        } else {
            let slots = self.chat_indices.as_ref()?;
            let index = item_id.and_then(|key| slots.get(key).copied()).unwrap_or_else(|| slots.len().saturating_sub(1));
            let value = match kind {
                "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta" => &event["delta"],
                "response.output_item.done" if !self.emitted_args.contains(&index) => &item["arguments"],
                _ => return None,
            };
            let arguments = value.as_str().filter(|v| !v.is_empty())?;
            if !self.reserve(arguments.len()) { return self.limit(); }
            self.emitted_args.insert(index);
            json!({"index":index,"function":{"arguments":arguments}})
        };
        Some(self.chunk(json!({"tool_calls":[call]}), Value::Null))
    }

    pub(crate) fn for_claude() -> Self {
        Self { claude: true, ..Self::for_openai() }
    }
    pub(crate) fn set_model(&mut self, model: &str) {
        if self.chat_indices.is_some() && !model.is_empty() {
            self.model = model.to_owned();
        }
    }
    // Kiro buffers separate Chat frames itself and requires a tool-free terminal.
    pub(crate) fn enable_chat_stream(&mut self) {
        self.chat_stream = true;
    }
    fn reserve(&mut self, bytes: usize) -> bool {
        self.retained = self.retained.saturating_add(bytes);
        self.retained <= MAX_HISTORY
    }
    fn end(&mut self) {
        self.finished = true;
        self.calls = Vec::new();
        self.retained = 0;
    }
    fn limit(&mut self) -> Option<Value> {
        self.end();
        Some(json!({"error":{"type":"server_error","message":"Upstream response too large","code":"bad_gateway"}}))
    }
    fn snapshot_args(output: &Value) -> String {
        [&output["arguments"], &output["input"]].into_iter()
            .find(|v| !v.is_null()).map(args).unwrap_or_default()
    }
    // Array offsets are usable only if the entire snapshot agrees with the stream.
    fn snapshot_plan(&self, outputs: &[Value]) -> Option<Vec<(usize, Option<u64>)>> {
        let mut plan = Vec::new();
        let mut covered = vec![false; self.calls.len()];
        let mut items = std::collections::BTreeSet::new();
        let mut call_keys = BTreeMap::new();
        let mut positions = std::collections::BTreeSet::new();
        let mut ordered = true;
        let mut inferred = false;
        let mut joins_closed = false;
        for (offset, output) in outputs.iter().enumerate() {
            let slot = offset as u64;
            let explicit = output["output_index"].as_u64();
            ordered &= explicit.is_none_or(|p| p == slot);
            if !matches!(text(&output["type"]), "function_call" | "custom_tool_call") {
                continue;
            }
            let item = text(&output["id"]);
            let call = text(&output["call_id"]);
            let name = text(&output["name"]);
            let custom = output["type"] == "custom_tool_call";
            if plan.len() >= MAX_TOOLS || (!item.is_empty() && !items.insert(item)) {
                return None;
            }
            if !call.is_empty() && call_keys.insert(call, item).is_some_and(|prior: &str| {
                prior.is_empty() || item.is_empty()
            }) {
                return None;
            }
            let mut matches = self.calls.iter().enumerate().filter(|(_, c)| {
                (!item.is_empty() && c.item == item)
                    || (!call.is_empty() && c.call == call && (item.is_empty() || c.item.is_empty()))
            });
            let matched = matches.next();
            if matches.next().is_some() {
                return None;
            }
            let mut position = explicit;
            if let Some((i, c)) = matched {
                if covered[i] || c.custom != custom
                    || (!call.is_empty() && !c.call.is_empty() && c.call != call)
                    || (!name.is_empty() && !c.name.is_empty() && c.name != name)
                    || (explicit.is_some() && c.position.is_some() && explicit != c.position)
                {
                    return None;
                }
                covered[i] = true;
                ordered &= c.position.is_none_or(|p| p == slot);
                if position.is_none() && c.position.is_none() && !item.is_empty()
                    && c.item == item
                {
                    if let Some(fragment) = self.calls.iter().find(|f| f.position == Some(slot)) {
                        if c.closed && c.full && !self.chat_stream
                            && fragment.item.is_empty() && fragment.call.is_empty()
                            && !fragment.closed && !fragment.needs_snapshot
                            && (!fragment.name.is_empty() || !fragment.arguments.is_empty())
                        {
                            // The sealed copy must confirm the slot's bytes, not append to them.
                            if c.arguments != Self::snapshot_args(output)
                                || !c.arguments.starts_with(fragment.arguments.as_str())
                                || (fragment.full && fragment.arguments != c.arguments)
                            {
                                return None;
                            }
                            joins_closed = true;
                            inferred = true;
                            position = Some(slot);
                        } else if fragment.item.is_empty() && fragment.call.is_empty()
                            && [c, fragment].iter().all(|f| !f.full && !f.closed
                                && !f.arguments.is_empty() && f.custom == custom)
                        {
                            // Validate bytes only after choosing the pair by slot and ID.
                            if c.joined_fragments(fragment).0 != Self::snapshot_args(output) {
                                return None;
                            }
                            inferred = true;
                            position = Some(slot);
                        }
                    }
                }
            } else if position.is_none() {
                inferred = true;
                position = Some(slot);
            }
            if let Some(p) = position.or_else(|| matched.and_then(|(_, c)| c.position)) {
                if !positions.insert(p) {
                    return None;
                }
                if let Some((i, c)) = self.calls.iter().enumerate().find(|(_, c)| c.position == Some(p)) {
                    if (covered[i] && matched.is_none_or(|(j, _)| j != i)) || c.custom != custom
                        || (!item.is_empty() && !c.item.is_empty() && c.item != item)
                        || (!call.is_empty() && !c.call.is_empty() && c.call != call)
                        || (!name.is_empty() && !c.name.is_empty() && c.name != name)
                    {
                        return None;
                    }
                    if matched.is_none() && explicit.is_none() && !c.arguments.is_empty()
                        && !c.needs_snapshot && !self.chat_stream
                    {
                        let value = Self::snapshot_args(output);
                        if !value.is_empty() && !value.starts_with(c.arguments.as_str()) {
                            return None;
                        }
                    }
                    covered[i] = true;
                }
            }
            plan.push((offset, position));
        }
        // A compact list cannot prove a sealed ID belongs to an anonymous slot.
        if joins_closed && (plan.len() < 2 || items.len() != plan.len()
            || positions.len() != plan.len()
            || self.calls.iter().filter(|c| c.position.is_some()).count() != plan.len())
        {
            return None;
        }
        if ordered && covered.iter().all(|v| *v) {
            // A covered array can place ID-only calls in otherwise vacant slots.
            for (offset, position) in &mut plan {
                let slot = *offset as u64;
                if position.is_none() && !positions.contains(&slot) {
                    *position = Some(slot);
                }
            }
        } else if inferred {
            return None;
        }
        Some(plan)
    }
    fn call_delta(
        &mut self,
        item: &Value,
        event: &Value,
        position: Option<u64>,
        value: &str,
        snapshot: bool,
    ) -> Option<Value> {
        self.saw_tool = true;
        let mut item_id = text(&item["id"]);
        if item_id.is_empty() {
            item_id = text(&event["item_id"]);
        }
        let call_id = item["call_id"].as_str().filter(|id| !id.is_empty())
            .unwrap_or_else(|| text(&event["call_id"]));
        let final_output = matches!(text(&event["type"]), "response.completed" | "response.done");
        let done = final_output || event["type"] == "response.output_item.done";
        let full = snapshot && !value.is_empty() && event["type"] != "response.output_item.added";
        let event_name = if event["type"] == "response.function_call_arguments.done" {
            text(&event["name"])
        } else {
            ""
        };
        let name = item["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(event_name);
        let custom = match text(&event["type"]) {
            "response.custom_tool_call_input.delta" | "response.custom_tool_call_input.done" => true,
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => false,
            _ => item["type"] == "custom_tool_call",
        };
        if (item["type"] == "function_call" && custom)
            || (item["type"] == "custom_tool_call" && !custom)
        {
            self.saw_incomplete = true;
            return None;
        }
        if position.is_none() && item_id.is_empty() && call_id.is_empty() {
            // A missing fragment may leave syntactically valid but incorrect JSON.
            self.anonymous[custom as usize] = true;
            let mut candidate = false;
            for c in &mut self.calls {
                if c.custom == custom && !c.closed && !c.full {
                    c.needs_snapshot = true;
                    candidate = true;
                }
            }
            if !candidate && !self.calls.is_empty() {
                self.saw_incomplete = true;
            }
            return None;
        }
        if (!event_name.is_empty() && event_name != name)
            || (!text(&event["item_id"]).is_empty() && event["item_id"] != item_id)
            || (!text(&event["call_id"]).is_empty() && event["call_id"] != call_id)
        {
            self.saw_incomplete = true;
            return None;
        }
        // Only an explicit link may join records; shared client call IDs are not unique.
        let mut index = None;
        let mut linked = None;
        for (i, c) in self.calls.iter().enumerate() {
            let by_item = !item_id.is_empty() && c.item == item_id;
            let by_position = position.is_some() && position == c.position;
            let by_call = !call_id.is_empty() && c.call == call_id
                && (item_id.is_empty() || c.item.is_empty())
                && (final_output || position.is_none() || c.position.is_none() || c.position == position);
            if !by_item && !by_position && !by_call {
                continue;
            }
            if c.custom != custom
                || (!item_id.is_empty() && !c.item.is_empty() && c.item != item_id)
                || (position.is_some() && c.position.is_some() && position != c.position)
                || (!call_id.is_empty() && !c.call.is_empty() && c.call != call_id)
                || (!name.is_empty() && !c.name.is_empty() && c.name != name)
            {
                self.saw_incomplete = true;
                return None;
            }
            if let Some(first) = index {
                let prior: &Call = &self.calls[first];
                let bridges = (by_position && ((!item_id.is_empty() && prior.item == item_id)
                    || (!call_id.is_empty() && prior.call == call_id)))
                    || (position.is_some() && prior.position == position && (by_item || by_call));
                if linked.is_some() || self.chat_stream || !bridges
                    || prior.distinct_from(c)
                    || (!full && prior.full && c.full && prior.arguments != c.arguments)
                    || (!prior.name.is_empty() && !c.name.is_empty() && prior.name != c.name)
                {
                    self.saw_incomplete = true;
                    return None;
                }
                linked = Some(i);
            } else {
                index = Some(i);
            }
        }
        // Kiro already buffered its frames; validate terminal identities without replaying them.
        if self.chat_stream && final_output {
            return None;
        }
        let idx = index.unwrap_or(self.calls.len());
        if let Some(i) = linked {
            // Both keys are explicit or confirmed by the entire ordered snapshot.
            let other = self.calls.remove(i);
            let prior = &mut self.calls[idx];
            prior.position = prior.position.or(other.position);
            prior.closed |= other.closed;
            if !full {
                if other.full {
                    prior.arguments = other.arguments;
                    prior.runs.clear();
                } else if !prior.full {
                    (prior.arguments, prior.runs) = prior.joined_fragments(&other);
                }
                prior.full |= other.full;
                prior.needs_snapshot = !prior.full && (prior.needs_snapshot || other.needs_snapshot);
            }
            if prior.name.is_empty() { prior.name = other.name; }
            if prior.call.is_empty() { prior.call = other.call; }
            if prior.item.is_empty() { prior.item = other.item; }
        }
        if idx == self.calls.len() {
            if idx >= MAX_TOOLS {
                self.retained = MAX_HISTORY + 1;
                return None;
            }
            self.calls.push(Call {
                custom,
                needs_snapshot: self.anonymous[custom as usize],
                ..Call::default()
            });
        }
        let c = &self.calls[idx];
        // Late identity evidence still matters after the argument buffer is sealed.
        let sealed = (c.closed && !final_output && (!full || c.full) && linked.is_none())
            || (c.full && !snapshot);
        let value = if sealed { "" } else { value };
        let full = full && !sealed;
        let replace = full && !c.announced;
        let suffix = if replace || !snapshot {
            value
        } else if value.is_empty() {
            ""
        } else if let Some(rest) = value.strip_prefix(c.arguments.as_str()) {
            rest
        } else {
            // Already streamed Chat bytes cannot be retracted.
            self.saw_incomplete = true;
            return None;
        };
        // Retained bytes increase strictly on each recorded suffix and fit within MAX_HISTORY.
        let record = !self.chat_stream && !full && !c.full && !suffix.is_empty();
        let order = self.retained as u32;
        let bytes = suffix.len().saturating_sub(if replace { c.arguments.len() } else { 0 })
            + if record { std::mem::size_of::<(u32, u32)>() } else { 0 }
            + if c.name.is_empty() { name.len() } else { 0 }
            + if c.item.is_empty() { item_id.len() } else { 0 }
            + if c.call.is_empty() { call_id.len() } else { 0 };
        if !self.reserve(bytes) {
            return None;
        }
        let c = &mut self.calls[idx];
        if c.item.is_empty() {
            c.item.push_str(item_id);
        }
        if c.call.is_empty() {
            c.call.push_str(call_id);
        }
        if c.name.is_empty() {
            c.name.push_str(name);
        }
        c.position = c.position.or(position);
        c.closed |= done && (item["status"].is_null() || item["status"] == "completed");
        if done && !item["status"].is_null() && item["status"] != "completed" {
            self.saw_incomplete = true;
        }
        if full {
            c.full = true;
            c.needs_snapshot = false;
            c.runs = Vec::new();
            self.anonymous[custom as usize] = false;
        }
        if replace {
            c.arguments.clear();
        }
        c.arguments.push_str(suffix);
        if record {
            c.runs.push((order, c.arguments.len() as u32));
        }
        if !self.chat_stream || c.name.is_empty() {
            return None;
        }
        if !c.announced {
            c.announced = true;
            return Some(c.delta(idx));
        }
        if suffix.is_empty() {
            return None;
        }
        Some(json!({"index":idx,"function":{"arguments":suffix}}))
    }
    fn chunk(&self, d: Value, reason: Value) -> Value {
        json!({"id":format!("chatcmpl-{}",self.started),"created":self.started/1000,"model":self.model,"object":"chat.completion.chunk","choices":[{"index":0,"delta":d,"finish_reason":reason}]})
    }
    pub(crate) fn finish(&mut self) -> Option<Value> {
        self.finish_stream(false)
    }
    fn finish_stream(&mut self, completed: bool) -> Option<Value> {
        if self.finished || self.finish_sent || self.started == 0 {
            return None;
        }
        if let Some(slots) = &self.chat_indices {
            let announced = !slots.is_empty();
            self.finish_sent = true;
            return Some(self.chunk(json!({}), json!(if announced { "tool_calls" } else { "stop" })));
        }
        let unresolved = self.anonymous.contains(&true);
        // A compact snapshot may repeat an ID without proving which slot it belongs to.
        let ready = !unresolved && !self.calls.is_empty() && !self.saw_incomplete
            && self.calls.iter().enumerate().all(|(i, c)| {
                self.calls[..i].iter().all(|other| c.distinct_from(other))
                    && !c.needs_snapshot && !c.name.trim().is_empty() && (completed || c.closed)
                    && if c.custom && !self.claude {
                        !c.arguments.is_empty()
                    } else {
                        serde_json::from_str::<Value>(&c.arguments).is_ok_and(|args| args.is_object())
                    }
            });
        if self.saw_tool && !ready {
            self.end();
            // Claude's finalizer already emits an error when no finish reason was sent.
            return (!self.claude).then(|| terminal_error(&Value::Null, "response_incomplete"));
        }
        // Chat and Claude tools are executable: publish the batch only after validation.
        let delta = if ready && !self.chat_stream {
            let calls: Vec<_> = self.calls.iter().enumerate().map(|(i, c)| c.delta(i)).collect();
            json!({"tool_calls":calls})
        } else {
            json!({})
        };
        self.end();
        Some(self.chunk(delta, json!(if ready { "tool_calls" } else { "stop" })))
    }
    pub(crate) fn push(&mut self, e: Value) -> Option<Value> {
        if self.finished {
            return None;
        }
        if self.started == 0 {
            self.started = now_ms() as u64;
            if self.model.is_empty() { self.model = "unknown".into(); }
        }
        let r = &e["response"];
        if self.chat_indices.is_none() && let Some(m) = r["model"].as_str() {
            self.model = m.into()
        }
        let item = &e["item"];
        let kind = event_kind("", &e);
        if matches!(kind, "error" | "response.failed") {
            if self.chat_indices.is_some() && e["type"].is_string()
                && e["error"].is_null() && r["error"].is_null() { return None; }
            if self.finish_sent { return None; }
            if self.chat_indices.is_some() { self.finish_sent = true; } else { self.end(); }
            let failure = terminal_error(&e, "bad_gateway");
            if self.chat_indices.is_some() {
                let error = e.get("error").filter(|v| !v.is_null()).unwrap_or(&r["error"]);
                if error.is_null() { return Some(failure); }
                let message = error["message"].as_str().and_then(public_stream_message)
                    .unwrap_or_else(|| text(&failure["error"]["message"]).to_owned());
                return Some(self.chunk(json!({"content":format!("[Error] {message}")}), json!("stop")));
            }
            return Some(failure);
        }
        if matches!(kind, "response.cancelled" | "response.canceled")
            || matches!(text(&r["status"]), "cancelled" | "canceled")
            || matches!(text(&e["status"]), "cancelled" | "canceled")
        {
            if self.chat_indices.is_some() { return None; }
            self.end();
            return Some(terminal_error(&e, "response_cancelled"));
        }
        if kind == "response.incomplete" {
            self.saw_incomplete = true;
            return None;
        }
        let tool = matches!(text(&item["type"]), "function_call" | "custom_tool_call");
        let d = match kind {
            "response.output_text.delta" | "response.reasoning_summary_text.delta" => {
                let delta = e["delta"].as_str().filter(|s| !s.is_empty())?;
                if !self.reserve(delta.len()) {
                    return self.limit();
                }
                if kind == "response.output_text.delta" {
                    json!({"content":delta})
                } else {
                    json!({"reasoning_content":delta})
                }
            }
            "response.output_item.added" | "response.output_item.done"
            | "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta"
            | "response.function_call_arguments.done" | "response.custom_tool_call_input.done"
                if tool || !kind.starts_with("response.output_item.") =>
            {
                if self.chat_indices.is_some() {
                    return self.chat_tool_event(kind, item, &e);
                }
                let delta = kind.ends_with(".delta");
                let value = if delta {
                    e["delta"].as_str().filter(|s| !s.is_empty())?.to_owned()
                } else {
                    [&item["arguments"], &item["input"], &e["arguments"], &e["input"]]
                        .into_iter().find(|v| !v.is_null()).map(args).unwrap_or_default()
                };
                let call = self.call_delta(item, &e, e["output_index"].as_u64(), &value, !delta);
                if self.retained > MAX_HISTORY {
                    return self.limit();
                }
                let call = call?;
                json!({"tool_calls":[call]})
            }
            "response.completed" | "response.done" => {
                if self.chat_indices.is_none() && !self.saw_incomplete && (!self.chat_stream || self.saw_tool) {
                    let outputs = list(&r["output"]);
                    let Some(plan) = self.snapshot_plan(outputs) else {
                        self.saw_tool = true;
                        self.saw_incomplete = true;
                        return self.finish_stream(true);
                    };
                    for (offset, position) in plan {
                        let output = &outputs[offset];
                        let value = Self::snapshot_args(output);
                        self.call_delta(output, &e, position, &value, true);
                        if self.retained > MAX_HISTORY {
                            return self.limit();
                        }
                    }
                }
                let mut chunk = self.finish_stream(true)?;
                let u = &r["usage"];
                if u.is_object() {
                    chunk["usage"] = if self.chat_indices.is_some() {
                        let fallback = |primary: &Value, alias: &Value| {
                            primary.as_u64().filter(|&n| n > 0).unwrap_or_else(|| count(alias))
                        };
                        let input = fallback(&u["input_tokens"], &u["prompt_tokens"]);
                        let output = fallback(&u["output_tokens"], &u["completion_tokens"]);
                        let cached = fallback(&u["input_tokens_details"]["cached_tokens"], &u["cache_read_input_tokens"]);
                        let mut totals = json!({"prompt_tokens":input,"completion_tokens":output,
                            "total_tokens":input.saturating_add(output)});
                        if cached > 0 {
                            totals["prompt_tokens_details"] = json!({"cached_tokens":cached});
                        }
                        totals
                    } else {
                        usage(&usage(u, true), false)
                    };
                }
                return Some(chunk);
            }
            _ => return None,
        };
        Some(self.chunk(d, Value::Null))
    }
}
#[derive(Default)]
struct Choice {
    active: Option<usize>,
    message_done: bool,
    reasoning: Option<usize>,
    reasoning_done: bool,
    pending_reasoning: String,
    calls: BTreeMap<u64, usize>,
    thinking: bool,
    finished: bool,
}

#[derive(Default)]
pub(crate) struct Outgoing {
    tools: Tools,
    header: Value,
    seq: u64,
    items: Vec<Value>,
    choices: BTreeMap<u64, Choice>,
    output_indices: Vec<u64>,
    completed: BTreeMap<u64, usize>,
    retained: usize,
    grouped: bool,
    ended: bool,
    pub(crate) require_terminal: bool,
    usage: Value,
}
impl Outgoing {
    pub(crate) fn new(request: &Value) -> Self {
        let tools = Tools::prepare(request).unwrap_or_default().0;
        Self {
            grouped: tools.has_namespaces(),
            tools,
            ..Self::default()
        }
    }
    fn send(&mut self, out: &mut Vec<Value>, kind: &str, mut e: Value) {
        self.seq += 1;
        e["sequence_number"] = self.seq.into();
        e["type"] = format!("response.{kind}").into();
        out.push(e)
    }
    fn close_reasoning(&mut self, out: &mut Vec<Value>, state: &mut Choice) {
        if !state.reasoning_done && let Some(i) = state.reasoning {
            state.reasoning_done = true;
            self.close_item(out, i);
        }
    }
    fn close(&mut self, out: &mut Vec<Value>, state: &mut Choice) {
        if !state.message_done && let Some(i) = state.active {
            state.message_done = true;
            self.close_item(out, i);
        }
        self.close_reasoning(out, state);
    }
    fn close_item(&mut self, out: &mut Vec<Value>, i: usize) {
        let item = self.items[i].clone();
        let thought = item["type"] == "reasoning";
        let (part, suffix, part_kind) = if thought {
            (
                &item["summary"][0],
                "reasoning_summary_text",
                "reasoning_summary_part",
            )
        } else {
            (&item["content"][0], "output_text", "content_part")
        };
        let mut event = json!({"item_id":item["id"],"output_index":self.output_indices[i]});
        event[if thought {
            "summary_index"
        } else {
            "content_index"
        }] = 0.into();
        let mut done = event.clone();
        done["text"] = part["text"].clone();
        if !thought { done["logprobs"] = json!([]); }
        self.send(out, &format!("{suffix}.done"), done);
        event["part"] = part.clone();
        self.send(out, &format!("{part_kind}.done"), event);
        self.done(out, i)
    }
    fn done(&mut self, out: &mut Vec<Value>, i: usize) {
        self.completed.insert(self.output_indices[i], i);
        self.send(
            out,
            "output_item.done",
            json!({"output_index":self.output_indices[i],"item":self.items[i]}),
        )
    }
    fn append(&mut self, out: &mut Vec<Value>, state: &mut Choice, index_hint: u64, thought: bool, s: &str) {
        if self.ended || (s.is_empty() && !(thought && state.thinking)) {
            return;
        }
        let (key, suffix, part_kind, prefix, index) = if thought {
            (
                "summary",
                "reasoning_summary_text",
                "reasoning_summary_part",
                "rs",
                "summary_index",
            )
        } else {
            (
                "content",
                "output_text",
                "content_part",
                "msg",
                "content_index",
            )
        };
        if !thought { self.close_reasoning(out, state); }
        let slot = if thought { &mut state.reasoning } else { &mut state.active };
        let i = if let Some(i) = *slot {
            i
        } else {
            let i = self.items.len();
            if i >= MAX_TOOLS {
                self.limit(out);
                return;
            }
            let mut item = if thought { reasoning("") } else { message("") };
            let wire = index_hint;
            self.output_indices.push(wire);
            if !thought { item["content"][0]["logprobs"] = json!([]); }
            item["id"] = format!("{prefix}_{}_{}", text(&self.header["id"]), wire).into();
            let mut empty = item.clone();
            empty[key] = json!([]);
            self.send(
                out,
                "output_item.added",
                json!({"output_index":self.output_indices[i],"item":empty}),
            );
            self.send(
                out,
                &format!("{part_kind}.added"),
                json!({"item_id":item["id"],"output_index":self.output_indices[i],(index):0,"part":item[key][0]}),
            );
            if thought && !state.pending_reasoning.is_empty() {
                item["summary"][0]["text"] = std::mem::take(&mut state.pending_reasoning).into();
            }
            self.items.push(item);
            *slot = Some(i);
            i
        };
        if s.is_empty() { return; }
        let closed = if thought { state.reasoning_done } else { state.message_done };
        if !closed && let Value::String(content) = &mut self.items[i][key][0]["text"] {
            content.push_str(s)
        }
        let mut event = json!({"item_id":self.items[i]["id"],"output_index":self.output_indices[i],(index):0,"delta":s});
        if !thought { event["logprobs"] = json!([]); }
        self.send(out, &format!("{suffix}.delta"), event)
    }
    pub(crate) fn push(&mut self, c: Value) -> Vec<Value> {
        let mut out = vec![];
        if self.ended {
            return out;
        }
        let u = &c["usage"];
        let input = u["input_tokens"].as_u64().or_else(|| u["prompt_tokens"].as_u64());
        let output = u["output_tokens"].as_u64().or_else(|| u["completion_tokens"].as_u64());
        // Partial trailers and all-zero placeholders must not replace a complete snapshot.
        if input.zip(output).is_some_and(|(i, o)| i > 0 || o > 0) {
            self.usage = usage(u, true);
        }
        let choices = list(&c["choices"]).first().filter(|c| c.is_object());
        if choices.is_some() && self.header.is_null() {
            let id = c["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| now_ms().to_string());
            self.header = json!({"id":format!("resp_{id}"),"object":"response","created_at":(now_ms()/1000) as u64,"status":"in_progress"});
            let mut r = self.header.clone();
            r["background"] = false.into();
            r["error"] = Value::Null;
            r["output"] = json!([]);
            self.send(&mut out, "created", json!({"response":r}));
            self.send(&mut out, "in_progress", json!({"response":self.header}))
        }
        if let Some(choice) = choices {
            let index = choice["index"].as_u64().unwrap_or_default();
            if self.choices.get(&index).is_some_and(|state| state.finished) {
                return out;
            }
            let delta = &choice["delta"];
            let tools = list(&delta["tool_calls"]);
            self.retained = self.retained.saturating_add(text(&delta["content"]).len())
                .saturating_add(reasoning_text(delta).len());
            for call in tools {
                self.retained = self.retained.saturating_add(call.to_string().len());
            }
            if self.retained > MAX_HISTORY || tools.len() > MAX_TOOLS
                || (self.choices.len() >= MAX_TOOLS && !self.choices.contains_key(&index))
            {
                self.limit(&mut out);
                return out;
            }
            let mut state = self.choices.remove(&index).unwrap_or_default();
            self.push_choice(&mut out, &mut state, index, choice);
            if self.ended {
                return out;
            }
            self.choices.insert(index, state);
        }
        // Only the stream owner can finalize; a later trailer may replace the usage snapshot.
        out
    }
    fn release(&mut self) {
        self.ended = true;
        self.choices.clear();
        self.completed.clear();
        self.items = Vec::new();
        self.output_indices = Vec::new();
        self.retained = 0;
    }
    fn limit(&mut self, out: &mut Vec<Value>) {
        self.release();
        self.send(out, "failed", json!({"response":{"id":self.header["id"],"status":"failed",
            "error":{"code":"server_error","message":"Upstream response too large"}}}));
    }
    fn push_choice(&mut self, out: &mut Vec<Value>, state: &mut Choice, index: u64, choice: &Value) {
        let d = &choice["delta"];
        self.append(out, state, index, true, &reasoning_text(d));
        let content = text(&d["content"]);
        let stripped;
        let mut rest = content;
        if content.contains("<think>") {
            state.thinking = true;
            stripped = content.replacen("<think>", "", 1);
            rest = &stripped;
        }
        if let Some((summary, answer)) = rest.split_once("</think>") {
            if !state.thinking && state.reasoning.is_none() && !summary.is_empty() {
                state.pending_reasoning.push_str(summary);
                self.send(out, "reasoning_summary_text.delta",
                    json!({"item_id":"","output_index":-1,"summary_index":0,"delta":summary}));
            } else {
                self.append(out, state, index, true, summary);
            }
            if self.ended { return; }
            self.close_reasoning(out, state);
            state.thinking = false;
            rest = answer;
        }
        self.append(out, state, index, state.thinking, rest);
        if self.ended || (state.thinking && !rest.is_empty()) {
            return;
        }
        for tc in list(&d["tool_calls"]) {
            self.close_reasoning(out, state);
            self.close(out, state);
            let idx = match &tc["index"] {
                Value::Null => 0,
                v => match v.as_u64().or_else(|| v.as_str()?.parse::<u64>().ok()) {
                    Some(n) => n,
                    None => continue,
                },
            };
            if self.items.len() >= MAX_TOOLS && !state.calls.contains_key(&idx) {
                self.limit(out);
                return;
            }
            let i = *state.calls.entry(idx).or_insert_with(|| {
                let i = self.items.len();
                self.output_indices.push(idx);
                self.items.push(json!({"id":"","function":{"name":"","arguments":""}}));
                i
            });
            let raw_args = &tc["function"]["arguments"];
            let encoded;
            let a = if raw_args.is_null() || raw_args.is_string() {
                text(raw_args)
            } else {
                encoded = raw_args.to_string();
                encoded.as_str()
            };
            if self.items[i]["type"].is_null() {
                let raw = &mut self.items[i];
                if !text(&tc["id"]).is_empty() {
                    raw["id"] = tc["id"].clone();
                }
                let name = text(&tc["function"]["name"]);
                if let Value::String(buf) = &mut raw["function"]["name"] {
                    if !self.grouped && !name.is_empty() {
                        buf.clear();
                    }
                    buf.push_str(name);
                }
                // Announce and flush older fragments before forwarding the current delta.
                if !self.grouped || !a.is_empty() || !text(&raw["function"]["arguments"]).is_empty() {
                    self.start_call(out, i);
                }
                if self.items[i]["type"].is_null() {
                    if let Value::String(buf) = &mut self.items[i]["function"]["arguments"] {
                        buf.push_str(a);
                    }
                    continue;
                }
            }
            let custom = self.items[i]["type"] == "custom_tool_call";
            let call_id = text(&tc["id"]);
            if !call_id.is_empty() && self.items[i]["call_id"] != call_id {
                let prefix = if custom { "ctc" } else { "fc" };
                self.items[i]["id"] = format!("{prefix}_{call_id}").into();
                self.items[i]["call_id"] = call_id.into();
            }
            if a.is_empty() {
                continue;
            }
            if let Value::String(v) = &mut self.items[i][if custom { "input" } else { "arguments" }]
            {
                v.push_str(a)
            }
            if !custom {
                self.send(
                    out,
                    "function_call_arguments.delta",
                    json!({"item_id":self.items[i]["id"],"output_index":tc.get("index").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| idx.into()),"delta":a}),
                )
            }
        }
        if !text(&choice["finish_reason"]).is_empty() {
            state.finished = true;
            self.close(out, state);
            self.close_calls(out, state);
        }
    }
    fn start_call(&mut self, out: &mut Vec<Value>, i: usize) {
        let raw = &mut self.items[i];
        if !raw["type"].is_null() || text(&raw["id"]).is_empty() || text(&raw["function"]["name"]).is_empty() {
            return;
        }
        let buffered = raw["function"]["arguments"].take();
        raw["function"]["arguments"] = "".into();
        let mut item = tool(&self.tools, raw);
        self.send(out, "output_item.added", json!({"output_index":self.output_indices[i],"item":item}));
        let custom = item["type"] == "custom_tool_call";
        if !custom && !text(&buffered).is_empty() {
            self.send(out, "function_call_arguments.delta",
                json!({"item_id":item["id"],"output_index":self.output_indices[i],"delta":buffered}));
        }
        item[if custom { "input" } else { "arguments" }] = buffered;
        self.items[i] = item;
    }
    fn close_calls(&mut self, out: &mut Vec<Value>, state: &mut Choice) {
        for i in std::mem::take(&mut state.calls).into_values() {
            self.start_call(out, i);
            if self.items[i]["type"].is_null() {
                if text(&self.items[i]["id"]).is_empty() {
                    continue;
                }
                self.items[i] = tool(&self.tools, &self.items[i]);
            }
            let custom = self.items[i]["type"] == "custom_tool_call";
            let (key, suffix) = if custom {
                ("input", "custom_tool_call_input")
            } else {
                ("arguments", "function_call_arguments")
            };
            if text(&self.items[i][key]).is_empty() {
                self.items[i][key] = "{}".into();
            }
            if custom {
                if let Ok(v) = serde_json::from_str::<Value>(text(&self.items[i][key])) {
                    if v["input"].is_string() {
                        self.items[i][key] = v["input"].clone()
                    }
                }
                self.send(out,"custom_tool_call_input.delta",json!({"item_id":self.items[i]["id"],"output_index":self.output_indices[i],"delta":self.items[i][key]}))
            }
            self.send(
                out,
                &format!("{suffix}.done"),
                json!({"item_id":self.items[i]["id"],"output_index":self.output_indices[i],(key):self.items[i][key]}),
            );
            self.done(out, i)
        }
    }
    pub(crate) fn has_finish(&self) -> bool {
        self.choices.values().any(|choice| choice.finished)
    }
    pub(crate) fn finish(&mut self) -> Vec<Value> {
        let mut out = vec![];
        if self.ended || (self.header.is_null() && self.usage.is_null()) {
            return out;
        }
        // A usage-only stream has no choice to initialize the response header.
        if self.header.is_null() {
            let now = now_ms();
            self.header = json!({"id":format!("resp_{now}"),"object":"response","created_at":now/1000});
        }
        self.ended = true;
        for mut state in std::mem::take(&mut self.choices).into_values() {
            self.close(&mut out, &mut state);
            self.close_calls(&mut out, &mut state);
        }
        let mut r = self.header.take();
        r["status"] = "completed".into();
        r["background"] = false.into();
        r["error"] = Value::Null;
        // Keep the last completed item per output index, including standalone reasoning.
        r["output"] = Value::Array(self.completed.values().map(|&i| self.items[i].take()).collect());
        if !self.usage.is_null() {
            r["usage"] = self.usage.take()
        }
        self.release();
        self.send(&mut out, "completed", json!({"response":r}));
        out
    }
}
