use super::{TransportError, default};
use reqwest::header::HeaderMap;
use ring::digest::{Context, SHA256};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[path = "../services/session_manager.rs"]
mod session_manager;

pub(super) const ID: &str = "grok-cli";
const TTL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_SESSIONS: usize = 5000;
const NAME_LIMIT: usize = 128;
const HOSTED: &[&str] = &[
    "web_search", "x_search", "web_search_preview", "file_search", "image_generation",
    "code_interpreter", "mcp", "local_shell",
];
const FIELDS: &[&str] = &[
    "model", "input", "instructions", "tools", "tool_choice", "stream", "store", "reasoning",
    "include", "temperature", "top_p", "max_output_tokens", "parallel_tool_calls", "text",
    "metadata", "prompt_cache_key",
];

struct Session {
    key: [u8; 32],
    id: Uuid,
    turn: u64,
    used: Instant,
}

static SESSIONS: Mutex<VecDeque<Session>> = Mutex::new(VecDeque::new());

#[derive(Default)]
pub(crate) struct GrokRequest {
    thread: Option<[u8; 32]>,
    turn: Option<(Option<[u8; 32]>, Uuid, u64)>,
}

impl GrokRequest {
    pub(crate) fn new(body: &Value, headers: &Value) -> Self {
        Self { thread: Some(thread_key(body, headers)), turn: None }
    }

    fn resolve(&mut self, key: Option<[u8; 32]>, input: &[Value]) -> (Uuid, u64) {
        if let Some((previous, id, turn)) = self.turn && previous == key {
            return (id, turn);
        }
        let (id, turn) = next_turn(key, input);
        self.turn = Some((key, id, turn));
        (id, turn)
    }
}

fn session_key(thread: &[u8; 32], credentials: &Value) -> Option<[u8; 32]> {
    let connection = ["connectionId", "id"].into_iter()
        .filter_map(|k| credentials[k].as_str()).find(|s| !s.trim().is_empty())?;
    let workspace = credentials["providerSpecificData"]["workspaceId"].as_str().unwrap_or_default();
    let mut hash = Context::new(&SHA256);
    for part in [ID, connection, workspace] {
        hash.update(&part.len().to_be_bytes());
        hash.update(part.as_bytes());
    }
    hash.update(thread);
    Some(hash.finish().as_ref().try_into().expect("SHA256 digest length"))
}

fn thread_key(body: &Value, headers: &Value) -> [u8; 32] {
    // Only explicit conversation hints; never derive keys from messages or cache raw account IDs.
    let hints = json!({
        "prompt_cache_key": body["prompt_cache_key"], "session_id": body["session_id"],
        "conversation_id": body["conversation_id"], "metadata": {"user_id": body["metadata"]["user_id"]}
    });
    let context = json!({"rawHeaders": headers, "connectionId": ID});
    let thread = session_manager::resolve(&hints, &context);
    ring::digest::digest(&SHA256, thread.as_bytes()).as_ref().try_into().expect("SHA256 digest length")
}

fn next_turn(key: Option<[u8; 32]>, input: &[Value]) -> (Uuid, u64) {
    let count = input.iter().filter(|item| {
        item["role"] == "user" && matches!(item["type"].as_str(), None | Some("" | "message"))
    }).count().max(1) as u64;
    let Some(key) = key else { return (Uuid::new_v4(), count) };
    let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    while sessions.front().is_some_and(|s| now.duration_since(s.used) > TTL) {
        sessions.pop_front();
    }
    let previous = sessions.iter().position(|s| s.key == key).and_then(|i| sessions.remove(i));
    let (id, turn) = match previous {
        Some(s) => (s.id, count.max(s.turn.saturating_add(1))),
        None => (Uuid::new_v4(), count),
    };
    if sessions.len() >= MAX_SESSIONS {
        sessions.pop_front();
    }
    sessions.push_back(Session { key, id, turn, used: now });
    (id, turn)
}

fn stored(id: &str) -> bool {
    ["rs_", "fc_", "resp_", "msg_"].iter().any(|p| id.starts_with(*p))
}

fn native(id: &str) -> bool {
    let Some((prefix, suffix)) = id.split_once('_') else { return false };
    ["rs", "msg", "fc"].iter().any(|p| prefix.eq_ignore_ascii_case(p))
        && suffix.len() == 36 && Uuid::parse_str(suffix).is_ok()
}

fn stringify(value: Option<&Value>) -> String {
    match value {
        None => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
    }
}

fn normalize_item(mut item: Value) -> Option<Value> {
    if !item.is_object() {
        return match &item {
            Value::String(s) if s.is_empty() || stored(s) => None,
            Value::Null | Value::Bool(false) => None,
            Value::Number(n) if n.as_f64() == Some(0.0) => None,
            _ => Some(item),
        };
    }
    let kind = item["type"].as_str().unwrap_or_default();
    let id = item["id"].as_str().unwrap_or_default();
    let call = || ["call_id", "id"].into_iter().filter_map(|k| item[k].as_str()).find(|s| !s.is_empty());
    match kind {
        "item_reference" => return None,
        "reasoning" if !native(id) || !item["encrypted_content"].is_string() => return None,
        "custom_tool_call_output" | "function_call_output" => {
            return Some(json!({"type":"function_call_output", "call_id":call()?,
                "output":stringify(item.get("output"))}));
        }
        "custom_tool_call" | "function_call" => {
            let name = item["name"].as_str()?.trim();
            if name.is_empty() { return None; }
            let custom = kind == "custom_tool_call";
            let args = if custom {
                let input = item.get("input").filter(|v| !v.is_null()).or_else(|| item.get("arguments"));
                json!({"input":stringify(input)}).to_string()
            } else if item["arguments"].is_null() {
                "{}".to_owned()
            } else {
                stringify(item.get("arguments"))
            };
            let mut result = json!({"type":"function_call", "call_id":call()?, "name":name, "arguments":args});
            if !custom && native(id) { result["id"] = id.into(); }
            if !custom && item["status"].is_string() { result["status"] = item["status"].take(); }
            return Some(result);
        }
        _ => {}
    }
    let remove_id = stored(id) && !native(id);
    let obj = item.as_object_mut()?;
    obj.remove("internal_chat_message_metadata_passthrough");
    if remove_id { obj.remove("id"); }
    Some(item)
}

fn normalize_input(body: &mut Value) -> Vec<Value> {
    let message = |text: &str| json!({"type":"message", "role":"user",
        "content":[{"type":"input_text", "text":text}]});
    let items = match body["input"].take() {
        Value::Array(items) if !items.is_empty() => items,
        Value::String(text) if !text.trim().is_empty() => vec![message(&text)],
        Value::String(_) | Value::Array(_) => vec![message("...")],
        _ => match body["messages"].as_array().filter(|v| !v.is_empty()) {
            Some(messages) => messages.iter().map(|m| json!({
                "type":"message", "role":m["role"].as_str().unwrap_or("user"),
                "content":stringify(m.get("content"))
            })).collect(),
            None => vec![message("...")],
        },
    };
    let mut items: Vec<_> = items.into_iter().filter_map(normalize_item).collect();
    let calls: HashSet<String> = items.iter().filter(|v| v["type"] == "function_call")
        .filter_map(|v| v["call_id"].as_str().map(str::to_owned)).collect();
    items.retain(|v| v["type"] != "function_call_output" || v["call_id"].as_str().is_some_and(|s| calls.contains(s)));
    items
}

fn tool_name(tool: &Value) -> String {
    tool["name"].as_str().or_else(|| tool["function"]["name"].as_str())
        .unwrap_or_default().trim().chars().take(NAME_LIMIT).collect()
}

fn normalize_tools(body: &mut Value) {
    let mut names = HashSet::new();
    let mut hosted = HashSet::new();
    let mut tools = Vec::new();
    if let Value::Array(entries) = body["tools"].take() {
        for mut tool in entries {
            let kind = tool["type"].as_str().unwrap_or_default();
            if HOSTED.contains(&kind) {
                hosted.insert(kind.to_owned());
                tools.push(tool);
                continue;
            }
            if !matches!(kind, "" | "function") && !tool["name"].is_string() { continue; }
            let name = tool_name(&tool);
            if name.is_empty() { continue; }
            let params = if kind == "custom" {
                json!({"type":"object", "properties":{"input":{"type":"string"}}, "required":["input"]})
            } else if tool["parameters"].is_object() {
                tool["parameters"].take()
            } else if tool["function"]["parameters"].is_object() {
                tool["function"]["parameters"].take()
            } else {
                json!({"type":"object", "properties":{}})
            };
            let mut flat = json!({"type":"function", "name":name, "parameters":params});
            if let Some(desc) = tool["description"].as_str().or_else(|| tool["function"]["description"].as_str())
                .filter(|s| !s.is_empty()) {
                flat["description"] = desc.into();
            }
            names.insert(name);
            tools.push(flat);
        }
    }
    let Some(obj) = body.as_object_mut() else { return };
    if tools.is_empty() {
        obj.remove("tools");
        obj.remove("tool_choice");
        return;
    }
    obj.insert("tools".into(), Value::Array(tools));
    let Some(choice) = obj.get("tool_choice").filter(|v| v.is_object()) else { return };
    match choice["type"].as_str().unwrap_or_default() {
        "function" | "custom" => {
            let name = tool_name(choice);
            if names.contains(&name) {
                obj.insert("tool_choice".into(), json!({"type":"function", "name":name}));
            } else {
                obj.remove("tool_choice");
            }
        }
        kind if hosted.contains(kind) => {}
        _ => { obj.remove("tool_choice"); }
    }
}

fn reasoning(body: &mut Value, model: &str) {
    let (base, suffix) = model.rsplit_once('-')
        .filter(|(_, s)| matches!(*s, "low" | "medium" | "high" | "xhigh"))
        .unwrap_or((model, "high"));
    body["model"] = base.into();
    let mut settings = body["reasoning"].take();
    if !settings.is_object() { settings = json!({}); }
    if settings["summary"].as_str().is_none_or(str::is_empty) {
        settings["summary"] = "concise".into();
    }
    if base == "grok-4.5" || base.starts_with("grok-4.5-") {
        let effort = [&settings["effort"], &body["reasoning_effort"]].into_iter()
            .filter_map(Value::as_str).find(|s| !s.is_empty()).unwrap_or(suffix).trim().to_ascii_lowercase();
        settings["effort"] = match effort.as_str() {
            "max" => "xhigh", "low" | "medium" | "xhigh" => &effort, _ => "high",
        }.into();
    } else if let Some(obj) = settings.as_object_mut() {
        obj.remove("effort");
    }
    body["reasoning"] = settings;
    if !body["include"].is_array() { body["include"] = json!([]); }
    if let Some(include) = body["include"].as_array_mut()
        && !include.iter().any(|v| v == "reasoning.encrypted_content") {
        include.push("reasoning.encrypted_content".into());
    }
}

pub(super) fn prepare(model: &str, body: &mut Value, headers: &mut HeaderMap, credentials: &Value, request: &mut GrokRequest)
    -> Result<(), TransportError> {
    if !body.is_object() { return Err(TransportError::InvalidRequest); }
    let thread = request.thread.get_or_insert_with(|| thread_key(body, &credentials["rawHeaders"]));
    let key = session_key(thread, credentials);
    let input = normalize_input(body);
    normalize_tools(body);
    reasoning(body, model);
    body["stream"] = true.into();
    body["store"] = false.into();
    body.as_object_mut().ok_or(TransportError::InvalidRequest)?.retain(|k, _| FIELDS.contains(&k.as_str()));
    let (session, turn) = request.resolve(key, &input);
    body["input"] = Value::Array(input);
    let session = default::sensitive(&session.to_string(), false)?;
    headers.insert("x-grok-session-id", session.clone());
    headers.insert("x-grok-conv-id", session);
    headers.insert("x-grok-req-id", default::sensitive(&Uuid::new_v4().to_string(), false)?);
    headers.insert("x-grok-turn-idx", default::sensitive(&turn.to_string(), false)?);
    headers.insert("user-agent", reqwest::header::HeaderValue::from_static("grok-shell/1.0.44 (linux; x86_64)"));
    headers.insert("x-grok-client-identifier", reqwest::header::HeaderValue::from_static("grok-shell"));
    headers.insert("x-grok-client-version", reqwest::header::HeaderValue::from_static("1.0.44"));
    if let Some(agent) = credentials["providerSpecificData"]["deviceId"].as_str()
        .or_else(|| credentials["providerSpecificData"]["agentId"].as_str())
        .filter(|v| !v.is_empty())
    {
        headers.insert("x-grok-agent-id", default::sensitive(agent, false)?);
    } else {
        headers.insert("x-grok-agent-id", default::sensitive(&Uuid::new_v4().to_string(), false)?);
    }
    if let Some(model) = body["model"].as_str().filter(|v| !v.is_empty()) {
        headers.insert("x-grok-model-override", default::sensitive(model, false)?);
    }
    let email = credentials["providerSpecificData"]["email"].as_str()
        .or_else(|| credentials["email"].as_str()).filter(|v| !v.is_empty());
    if let Some(email) = email { headers.insert("x-email", default::sensitive(email, false)?); }
    let user_id = credentials["providerSpecificData"]["userId"].as_str()
        .or_else(|| credentials["userId"].as_str())
        .or_else(|| credentials["providerUserId"].as_str()).filter(|v| !v.is_empty());
    if let Some(id) = user_id { headers.insert("x-userid", default::sensitive(id, false)?); }
    Ok(())
}
