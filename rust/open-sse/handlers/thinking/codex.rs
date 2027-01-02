use super::scope::{digest as hash, digest_str};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const TURN: &str = "responses-turn";
const REJECTED: &str = "responses-rejected";
const ISSUER: &str = "thinking-issuer";
const FRAME: usize = 2 * 1024 * 1024;
const NATIVE: usize = 32 * 1024 * 1024;
const MAX_ITEMS: usize = 256;
const ENCRYPTED: &str = "encrypted_content";
const THOUGHT: &str = "thought_signature";
const SIGNATURE: &str = "signature";
const REASONING: &str = "reasoning";
const ASSISTANT: &str = "assistant";
const CODEX_PREFIX: &str = "gAAAA";
const PRIVATE: &[&str] = &[
    "reasoning_signature", "reasoning_opaque", ENCRYPTED, "thoughtSignature", THOUGHT,
    SIGNATURE, "reasoning_encrypted_content", "redactedContent", "reasoningOpaque",
    "reasoningEncryptedContent", "redactedData",
];
const PLACEHOLDERS: &[&str] = &[
    "4286c50f0ffa43a05f50f43790a4ae30ab18f1bbc6a362df317d0d3d0144d0b3",
    "276f0ca727639903ff8577db80ad17a8fe2fe96624b165a1fff15a9c66644fbf",
    "863a067ec25e9602a7c311bf0a8d2d80fdaf3b9a980443eb4101706f52d26c67",
    "5f65dbd4c338a456340923d0487ffdd0c7e26e4dd6a670c68e8696ab94353e03",
    "d78f0532165d150ea0263eb839fc5634c1882d28ae84e062eec79f3f4439c2c8",
];

// The caller supplies a trusted scope and a decrypted, unexpired lookup snapshot.
type Lookup<'a> = dyn Fn(&str, &Value) -> Option<Value> + 'a;

fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn flag(scope: &Value, key: &str) -> bool {
    scope[key].as_bool() == Some(true)
}

fn signature_id(v: &Value, limit: usize) -> Option<String> {
    let s = v.as_str()?;
    if s.encode_utf16().count() > limit || s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')).is_empty() {
        return None;
    }
    let id = digest_str(s);
    (!PLACEHOLDERS.contains(&id.as_str())).then_some(id)
}

fn issuer(id: &str, scope: &Value, read: &Lookup<'_>) -> Option<bool> {
    let record = read(ISSUER, &json!(id)).filter(truth)?;
    let owner = record.get("owner").filter(|o| truth(o)).unwrap_or(&record);
    Some(!truth(&record["rejected"]) && owner == &scope["owner"])
}

fn native_envelope(s: &str) -> bool {
    let unpadded = s.trim_end_matches('=');
    let chars = unpadded.len();
    let pad = s.len() - chars;
    const OVERHEAD: usize = 1 + 8 + 16 + 32;
    const BLOCK: usize = 16;
    let bytes = chars / 4 * 3 + (chars % 4) * 3 / 4;
    s.starts_with(CODEX_PREFIX) && pad <= 2 && chars % 4 != 1 && (pad == 0 || s.len() % 4 == 0)
        && bytes > OVERHEAD && (bytes - OVERHEAD) % BLOCK == 0
        && unpadded.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn grok_item(id: &Value) -> bool {
    let s = id.as_str().unwrap_or_default().as_bytes();
    s.get(..4).is_some_and(|p| p.eq_ignore_ascii_case(b"tco_"))
        || (s.len() == 39 && s[..3].eq_ignore_ascii_case(b"rs_")
            && s[3..].iter().enumerate().all(|(i, b)| match i {
                8 | 13 | 18 | 23 => *b == b'-',
                _ => b.is_ascii_hexdigit(),
            }))
}

fn rejection(scope: &Value, id: &str) -> Value {
    json!([scope["owner"], scope["connectionId"], id])
}

fn can_keep(v: &Value, item_id: &Value, scope: &Value, read: &Lookup<'_>) -> bool {
    let native = flag(scope, "native");
    let codex = flag(scope, "codex");
    if !flag(scope, "allowHistory") || !(native || flag(scope, "replay")) {
        return false;
    }
    let Some(id) = signature_id(v, if native && codex { NATIVE } else { FRAME }) else { return false };
    if codex && flag(scope, "capture") && read(REJECTED, &rejection(scope, &id)).as_ref().is_some_and(truth) {
        return false;
    }
    if let Some(known) = issuer(&id, scope, read) {
        return known;
    }
    let s = v.as_str().unwrap_or_default();
    if !native { return false; }
    if codex { return !grok_item(item_id) && native_envelope(s); }
    !s.starts_with(CODEX_PREFIX) && (!grok_item(item_id) || scope["policy"]["protocol"] == "grok")
}

fn call(item: &Value) -> bool {
    matches!(item["type"].as_str(), Some("function_call" | "custom_tool_call"))
}

fn output(item: &Value) -> bool {
    matches!(item["type"].as_str(), Some("function_call_output" | "custom_tool_call_output"))
}

fn supports(item: &Value) -> bool {
    call(item) || item["type"] == "mcp_approval_request"
}

fn thought(item: &Value) -> bool {
    matches!(item["type"].as_str(), Some("thinking" | "redacted_thinking" | REASONING))
}

fn opaque(item: &Value) -> &Value {
    if item["type"] == REASONING {
        if truth(&item[ENCRYPTED]) { &item[ENCRYPTED] } else { &item[SIGNATURE] }
    } else if supports(item) { &item[THOUGHT] } else { &Value::Null }
}

fn item_hash(item: &Value) -> Option<String> {
    let role = &item["role"];
    if call(item) && item["call_id"].as_str().is_some_and(|s| !s.is_empty()) {
        let args = item.get("arguments").filter(|a| !a.is_null()).unwrap_or(&item["input"]);
        let parsed = args.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok());
        return Some(hash(&json!([item["type"], item["call_id"], item["name"], parsed.as_ref().unwrap_or(args)])));
    }
    if output(item) { return Some(hash(&json!([item["type"], item["call_id"], item["output"]]))); }
    if role != "user" && role != ASSISTANT { return truth(item).then(|| hash(item)); }
    match &item["content"] {
        Value::String(s) if !s.is_empty() => Some(hash(&json!([role, s]))),
        Value::Array(parts) if !parts.is_empty() => {
            let parts: Vec<_> = parts.iter().map(|p| if p["text"].is_string() { &p["text"] } else { p }).collect();
            Some(if parts.len() == 1 { hash(&json!([role, parts[0]])) } else { hash(&json!([role, parts])) })
        }
        _ => None,
    }
}

fn replay_item(item: &Value, codex: bool) -> Value {
    if !codex { return item.clone(); }
    let mut result = json!({"type": item["type"], "summary": []});
    if let Some(v) = item.get(ENCRYPTED) { result[ENCRYPTED] = v.clone(); }
    if item["summary"].is_array() { result["summary"] = item["summary"].clone(); }
    result
}

pub(crate) fn prepare_reasoning_input(input: &Value, scope: &mut Value, body: &Value, read: &Lookup<'_>) -> Value {
    let Some(items) = input.as_array() else { return input.clone() };
    if !scope.is_object() { return input.clone(); }
    let codex = flag(scope, "codex");
    let replay = flag(scope, "replay");
    let translated = flag(scope, "translated");
    let native = codex && flag(scope, "native") && flag(scope, "capture")
        && scope["connectionId"].as_str().is_some_and(|s| !s.is_empty());
    let mut hints = Vec::new();
    let mut outputs = HashSet::new();
    let mut present = HashSet::new();
    if (translated || native) && replay {
        for item in items {
            if output(item) { outputs.insert(item.get("call_id")); }
            if let Some(s) = opaque(item).as_str() { present.insert(digest_str(s)); }
        }
    }
    // Session owners may span accounts; native anchors must not.
    let mut prefix = if (translated || native) && flag(scope, "capture") {
        let owner = if native { json!([scope["owner"], scope["connectionId"]]) } else { scope["owner"].clone() };
        json!(hash(&json!([owner, body["system"], body["systemInstruction"], body["instructions"],
            body["tools"], body["tool_choice"], body["response_format"], body["text"]["format"]])))
    } else { Value::Bool(false) };
    let mut result = Vec::with_capacity(items.len());
    let mut has_reasoning = false;
    for item in items {
        let value = opaque(item);
        if item["type"] == REASONING {
            if native { hints.push(&item["id"]); }
            if !(codex && flag(scope, "native")) && can_keep(value, &item["id"], scope, read) && (!codex || truth(&item[ENCRYPTED]))
                && (!truth(&item[SIGNATURE]) || !truth(&item[ENCRYPTED]) || can_keep(&item[SIGNATURE], &Value::Null, scope, read)) {
                result.push(replay_item(item, codex));
                has_reasoning = true;
            } else if !codex && !truth(value) && !truth(&item["reasoning_encrypted_content"])
                && !truth(&item[THOUGHT]) && !truth(&item["thoughtSignature"]) {
                result.push(item.clone());
            } else if item["summary"].as_array().is_some_and(|a| !a.is_empty()) {
                result.push(json!({"type": REASONING, "summary": item["summary"]}));
            }
            continue;
        }
        if thought(item) { continue; }
        let mut clean = item.clone();
        if truth(&item["role"]) || supports(item) {
            if let Some(obj) = clean.as_object_mut() {
                for &key in PRIVATE { obj.shift_remove(key); }
            }
            if !codex && can_keep(value, &Value::Null, scope, read) { clean[THOUGHT] = value.clone(); }
            if item["role"] == ASSISTANT && let Some(Value::Array(parts)) = clean.get_mut("content") {
                let had_parts = !parts.is_empty();
                parts.retain(|part| !thought(part));
                if had_parts && parts.is_empty() { continue; }
            }
        }
        if truth(&prefix) {
            prefix = item_hash(item).map_or(Value::Null, |marker| json!(hash(&json!([prefix, marker]))));
            let matched = if call(item) { outputs.contains(&item.get("call_id")) } else { item["role"] == ASSISTANT };
            if truth(&prefix) && matched && !has_reasoning && replay
                && (!native || !hints.is_empty())
                && let Some(saved) = read(TURN, &prefix)
                && let Some(rows) = saved["items"].as_array()
                && (!native || (rows.len() == hints.len() && rows.iter().zip(&hints).all(|(row, id)| {
                    row["type"] == REASONING && row["id"] == **id && !grok_item(id)
                        && id.as_str().is_some_and(|s| s.starts_with("rs_") && s.len() > 3)
                        && signature_id(&row[ENCRYPTED], FRAME).is_some_and(|key| issuer(&key, scope, read) == Some(true))
                })))
                && rows.iter().all(|r| can_keep(opaque(r), &r["id"], scope, read) && !present.contains(&hash(opaque(r)))) {
                for _ in 0..if native { rows.len() } else { usize::from(!rows.is_empty()) } {
                    if !result.last().is_some_and(|r| r["type"] == REASONING && !truth(opaque(r))) { break; }
                    result.pop();
                }
                for row in rows {
                    result.push(replay_item(row, codex));
                    present.insert(hash(opaque(row)));
                }
                if call(item) && !codex && signature_id(&saved[SIGNATURE], FRAME).and_then(|id| issuer(&id, scope, read)) == Some(true) {
                    clean[THOUGHT] = saved[SIGNATURE].clone();
                }
            }
        }
        hints.clear();
        has_reasoning = false;
        result.push(clean);
    }
    scope["prefix"] = prefix;
    Value::Array(result)
}

pub(crate) fn reject_reasoning_input(input: &Value, scope: &Value) -> Vec<Value> {
    if !flag(scope, "capture") || !flag(scope, "codex") { return Vec::new(); }
    input.as_array().into_iter().flatten().filter(|item| item["type"] == REASONING).filter_map(|item| {
        let id = signature_id(&item[ENCRYPTED], NATIVE)?;
        Some(json!({"kind": REJECTED, "id": rejection(scope, &id), "value": true}))
    }).collect()
}

// Retain markers rather than assistant text, call arguments or tool results between events.
struct Entry {
    marker: Option<Option<String>>,
    signature: Option<String>,
    reasoning: Option<Value>,
    is_call: bool,
    invalid: bool,
}

impl Entry {
    fn new(item: &Value) -> Self {
        let value = opaque(item);
        let is_call = call(item);
        let valid = signature_id(value, FRAME).is_some();
        Self {
            marker: (is_call || item["role"] == ASSISTANT).then(|| item_hash(item)),
            signature: value.as_str().filter(|_| valid).map(str::to_owned),
            reasoning: (valid && item["type"] == REASONING).then(|| item.clone()),
            is_call,
            invalid: truth(value) && !valid,
        }
    }
}

fn remember(items: BTreeMap<usize, Entry>, scope: &Value, read: &Lookup<'_>) -> Option<Vec<Value>> {
    let mut prefix = scope["prefix"].clone();
    let mut changes = Vec::new();
    let mut pending = Vec::new();
    let mut seen = HashSet::new();
    for item in items.into_values() {
        if item.invalid { return None; }
        if let Some(s) = &item.signature {
            let id = digest_str(s);
            if issuer(&id, scope, read) == Some(false) || !seen.insert(id.clone()) { return None; }
            changes.push(json!({"kind": ISSUER, "id": id, "value": {"owner": scope["owner"], "provider": scope["provider"]}}));
            if let Some(row) = item.reasoning { pending.push(row); }
        }
        if !truth(&prefix) { continue; }
        let Some(marker) = item.marker else { continue };
        prefix = json!(hash(&json!([prefix, marker?])));
        let signature = item.signature.filter(|_| item.is_call);
        let value = if !pending.is_empty() || signature.is_some() {
            let mut value = json!({"items": []});
            value["items"] = Value::Array(std::mem::take(&mut pending));
            if let Some(s) = signature { value[SIGNATURE] = Value::String(s); }
            value
        } else if (scope["policy"]["scope"] != "session" || (flag(scope, "codex") && flag(scope, "native")))
            && read(TURN, &prefix).as_ref().is_some_and(truth) {
            Value::Null
        } else { continue };
        changes.push(json!({"kind": TURN, "id": prefix, "value": value}));
    }
    Some(changes)
}

#[derive(Default)]
pub(crate) struct CaptureReasoning {
    items: BTreeMap<usize, Entry>,
    stopped: bool,
}

impl CaptureReasoning {
    // None continues observation; Some ends it and returns one atomic batch for encrypted storage.
    pub(crate) fn observe(&mut self, event: &Value, json_body: bool, kind: &str, scope: &Value, read: &Lookup<'_>) -> Option<Vec<Value>> {
        if self.stopped { return Some(Vec::new()); }
        let result = self.collect(event, json_body, kind, scope, read);
        if result.is_some() {
            self.stopped = true;
            self.items.clear();
        }
        result
    }

    fn collect(&mut self, event: &Value, json_body: bool, kind: &str, scope: &Value, read: &Lookup<'_>) -> Option<Vec<Value>> {
        if !flag(scope, "trackIssuer") || truth(&event["error"]) || truth(&event["done"])
            || matches!(kind, "response.failed" | "response.incomplete") {
            return Some(Vec::new());
        }
        if kind == "response.output_item.done" && truth(&event["item"]) {
            let index = match &event["output_index"] {
                Value::Null => self.items.len(),
                Value::Number(n) => match n.as_f64() {
                    Some(i) if i.fract() == 0.0 && i >= 0.0 => i as usize,
                    _ => return Some(Vec::new()),
                },
                _ => return Some(Vec::new()),
            };
            if index >= MAX_ITEMS { return Some(Vec::new()); }
            self.items.insert(index, Entry::new(&event["item"]));
        }
        if !json_body && !matches!(kind, "response.completed" | "response.done") { return None; }
        let result = if json_body { event } else { &event["response"] };
        if !truth(result) || truth(&result["error"]) || (truth(&result["status"]) && result["status"] != "completed") {
            return Some(Vec::new());
        }
        if let Some(output) = result["output"].as_array() {
            if output.len() > MAX_ITEMS { return Some(Vec::new()); }
            for (index, item) in output.iter().enumerate() {
                if !self.items.contains_key(&index) || truth(opaque(item)) {
                    self.items.insert(index, Entry::new(item));
                }
            }
        }
        Some(remember(std::mem::take(&mut self.items), scope, read).unwrap_or_default())
    }
}
