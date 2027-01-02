use super::scope::{digest, digest_str};
use serde_json::{Value, json};
use std::collections::HashSet;

const MODEL: &str = "model";
const TURN: &str = "signed-turn";
const ISSUER: &str = "thinking-issuer";
const FIELDS: [&str; 2] = ["thoughtSignature", "thought_signature"];
const MAX_ITEMS: usize = 256;
const FRAME: usize = 2 * 1024 * 1024;
const IMPORTED: &str = "skip_thought_signature_validator";
// Fingerprints of the four legacy placeholders, never provider-issued values.
const PLACEHOLDERS: [&str; 4] = [
    "4286c50f0ffa43a05f50f43790a4ae30ab18f1bbc6a362df317d0d3d0144d0b3",
    "276f0ca727639903ff8577db80ad17a8fe2fe96624b165a1fff15a9c66644fbf",
    "863a067ec25e9602a7c311bf0a8d2d80fdaf3b9a980443eb4101706f52d26c67",
    "5f65dbd4c338a456340923d0487ffdd0c7e26e4dd6a670c68e8696ab94353e03",
];

pub(crate) struct Scope<'a> {
    pub(crate) owner: &'a str,
    pub(crate) capture: bool,
    pub(crate) allow_history: bool,
}

fn key(value: Value) -> String {
    digest(&value)
}

fn present(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

fn field(part: &Value) -> Option<&'static str> {
    FIELDS.into_iter().find(|k| !part[*k].is_null())
}

fn signature_id(value: &Value) -> Option<String> {
    let s = value.as_str()?;
    if s == IMPORTED || s.encode_utf16().count() > FRAME || s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').is_empty() {
        return None;
    }
    let id = digest_str(s);
    (!PLACEHOLDERS.contains(&id.as_str())).then_some(id)
}

fn matches_owner(record: &Value, owner: &str) -> bool {
    !owner.is_empty() && !present(&record["rejected"])
        && record.as_str().or_else(|| record["owner"].as_str()) == Some(owner)
}

fn marker(turn: &Value) -> Option<Value> {
    let parts = turn["parts"].as_array()?;
    if !parts.iter().all(Value::is_object) {
        return None;
    }
    if turn["role"] != MODEL {
        return Some(json!([turn["role"], parts]));
    }
    let mut text = String::new();
    let mut calls = Vec::new();
    for p in parts {
        if ["inlineData", "inline_data", "fileData", "functionResponse"].iter().any(|k| present(&p[*k])) {
            return None;
        }
        if !present(&p["thought"]) {
            text.push_str(p["text"].as_str().unwrap_or_default());
        }
        let call = &p["functionCall"];
        if present(call) {
            let name = call["name"].as_str().filter(|s| !s.is_empty())?;
            let args = call.get("args").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!({}));
            calls.push(json!([name, args]));
        }
    }
    (!text.is_empty() || !calls.is_empty()).then(|| json!([MODEL, text, calls]))
}

fn payload(parts: &[Value]) -> Option<(Value, Vec<String>)> {
    let mut entries = Vec::new();
    let mut ids = Vec::new();
    let mut ordinal = 0;
    for part in parts {
        let mut entry = json!({});
        let signed = field(part);
        if let Some(k) = signed {
            ids.push(signature_id(&part[k])?);
            entry[k] = part[k].clone();
        }
        if present(&part["functionCall"]) {
            entry["ordinal"] = json!(ordinal);
            ordinal += 1;
            if let Some(id) = part["functionCall"].get("id") {
                entry["id"] = id.clone();
            }
        } else if present(&part["thought"]) {
            if signed.is_none() { continue; }
            entry["thought"] = true.into();
            if let Some(text) = part.get("text") { entry["text"] = text.clone(); }
        } else if let Some(text) = part["text"].as_str() {
            entry["length"] = text.encode_utf16().count().into();
        } else if signed.is_none() || part.as_object()?.len() != 1 {
            return None;
        }
        entries.push(entry);
    }
    (!ids.is_empty()).then(|| (json!({"entries": entries}), ids))
}

fn restore(parts: &[Value], saved: &Value, owner: &str, read: &mut impl FnMut(&str, &str) -> Option<Value>) -> Option<Vec<Value>> {
    let entries = saved["entries"].as_array()?;
    if entries.len() > MAX_ITEMS || saved.to_string().encode_utf16().count() > FRAME
        || parts.iter().any(|p| field(p).is_some() || present(&p["thought"])) {
        return None;
    }
    let mut calls = parts.iter().filter(|p| present(&p["functionCall"]));
    let mut text = parts.iter().filter_map(|p| p["text"].as_str()).flat_map(str::encode_utf16);
    let mut result = Vec::with_capacity(entries.len());
    let mut ordinal = 0;
    let mut signed = false;
    for entry in entries {
        let mut part = if let Some(index) = entry.get("ordinal") {
            if index.as_u64()? != ordinal { return None; }
            ordinal += 1;
            let call = calls.next()?;
            let id = &call["functionCall"]["id"];
            if present(id) && present(&entry["id"]) && id != &entry["id"] { return None; }
            call.clone()
        } else if let Some(length) = entry.get("length") {
            let len = usize::try_from(length.as_u64()?).ok()?;
            if len > 4 * FRAME { return None; }
            let chunk: Vec<_> = text.by_ref().take(len).collect();
            if chunk.len() != len { return None; }
            json!({"text": String::from_utf16(&chunk).ok()?})
        } else {
            field(entry)?;
            let mut p = json!({});
            if entry["thought"] == true {
                p["thought"] = true.into();
                if let Some(s) = entry.get("text") { p["text"] = s.as_str()?.into(); }
            }
            p
        };
        if let Some(k) = field(entry) {
            let id = signature_id(&entry[k])?;
            if !matches_owner(&read(ISSUER, &id)?, owner) { return None; }
            part[k] = entry[k].clone();
            signed = true;
        }
        result.push(part);
    }
    (signed && calls.next().is_none() && text.next().is_none()).then_some(result)
}

// The lookup must distinguish an absent issuer (None) from a failed read (Some(Null)).
pub(crate) fn prepare_signed_turns(body: &mut Value, scope: &Scope<'_>, mut read: impl FnMut(&str, &str) -> Option<Value>) -> Option<String> {
    let target = if present(&body["request"]) { &mut body["request"] } else { body };
    let mut prefix = (scope.capture && !scope.owner.is_empty()).then(|| key(json!([
        scope.owner, target["system"], target["systemInstruction"], target["instructions"],
        target["tools"], target["tool_choice"], target["response_format"], target["text"]["format"]
    ])));
    for turn in target.get_mut("contents")?.as_array_mut()? {
        if !present(turn) { continue; }
        let model = turn["role"] == MODEL;
        if let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) {
            for p in parts {
                let Some(k) = field(p) else { continue };
                let keep = model && scope.allow_history && !scope.owner.is_empty()
                    && signature_id(&p[k]).is_some_and(|id| read(ISSUER, &id).is_none_or(|r| matches_owner(&r, scope.owner)));
                if let Some(obj) = p.as_object_mut() {
                    for name in FIELDS {
                        if !keep || name != k { obj.remove(name); }
                    }
                }
            }
        }
        prefix = prefix.and_then(|prev| marker(turn).map(|visible| key(json!([prev, visible]))));
        if model && scope.allow_history
            && let Some(id) = prefix.as_deref()
            && let Some(saved) = read(TURN, id)
            && let Some(parts) = turn["parts"].as_array()
            && let Some(restored) = restore(parts, &saved, scope.owner, &mut read) {
            turn["parts"] = Value::Array(restored);
        }
    }
    prefix
}

#[derive(Default)]
pub(crate) struct Capture {
    parts: Vec<Value>,
    size: usize,
    stopped: bool,
}

impl Capture {
    // Feed decoded successful JSON or SSE frames; commit returned changes together, encrypted.
    pub(crate) fn observe(&mut self, event: &Value, json_body: bool, scope: &Scope<'_>, prefix: &str, mut read: impl FnMut(&str, &str) -> Option<Value>) -> Option<Vec<Value>> {
        if self.stopped { return None; }
        self.stopped = true;
        if !scope.capture || scope.owner.is_empty() || prefix.is_empty() || present(&event["error"])
            || present(&event["done"]) || event["type"] == "error" { return None; }
        let size = event.to_string().encode_utf16().count();
        self.size = self.size.checked_add(size)?;
        if size > FRAME || self.size > 4 * FRAME { return None; }
        let response = event.get("response").filter(|r| present(r)).unwrap_or(event);
        let candidates = response["candidates"].as_array().map(Vec::as_slice).unwrap_or_default();
        if candidates.is_empty() {
            self.stopped = json_body;
            return None;
        }
        let [candidate] = candidates else { return None };
        if candidate["index"].as_f64().is_some_and(|i| i > 0.0) { return None; }
        if let Some(parts) = candidate["content"].get("parts").filter(|v| !v.is_null()) {
            for part in parts.as_array()? {
                part.as_object()?;
                if let Some(last) = self.parts.last_mut()
                    && let Some(s) = part["text"].as_str()
                    && field(part).is_none() && field(last).is_none()
                    && last.get("thought") == part.get("thought")
                    && !present(&part["functionCall"]) && !present(&last["functionCall"])
                    && let Some(Value::String(text)) = last.get_mut("text") {
                    text.push_str(s);
                } else {
                    if self.parts.len() >= MAX_ITEMS { return None; }
                    self.parts.push(part.clone());
                }
            }
        }
        let finish = &candidate["finishReason"];
        if !present(finish) && !json_body {
            self.stopped = false;
            return None;
        }
        if present(finish) && finish != "STOP" { return None; }
        let turn = json!({"role": MODEL, "parts": std::mem::take(&mut self.parts)});
        let id = key(json!([prefix, marker(&turn)?]));
        let Some((data, ids)) = payload(turn["parts"].as_array()?) else {
            read(TURN, &id).filter(|r| !r.is_null())?;
            return Some(vec![json!({"kind": TURN, "id": id, "value": null})]);
        };
        if data.to_string().encode_utf16().count() > FRAME { return None; }
        let mut changes = Vec::new();
        let mut seen = HashSet::new();
        for sig in ids {
            if !seen.insert(sig.clone()) { continue; }
            if read(ISSUER, &sig).is_some_and(|r| !matches_owner(&r, scope.owner)) { return None; }
            changes.push(json!({"kind": ISSUER, "id": sig, "value": scope.owner}));
        }
        changes.push(json!({"kind": TURN, "id": id, "value": data}));
        Some(changes)
    }
}

// Only run after computing the prefix, with fallback enabled by provider policy.
pub(crate) fn complete_imported_tool_history(body: &mut Value, enabled_for_model: bool) {
    if !enabled_for_model { return; }
    let target = if body["request"].is_null() { body } else { &mut body["request"] };
    let Some(contents) = target.get_mut("contents").and_then(Value::as_array_mut) else { return };
    for i in 1..contents.len() {
        let (history, replies) = contents.split_at_mut(i);
        let turn = &mut history[i - 1];
        let reply = &replies[0];
        if turn["role"] != MODEL || reply["role"] != "user" { continue; }
        let Some(first) = turn.get_mut("parts").and_then(Value::as_array_mut)
            .and_then(|parts| parts.iter_mut().find(|p| present(&p["functionCall"]))) else { continue };
        if field(first).is_some() { continue; }
        let Some(response) = reply["parts"].as_array().and_then(|parts| parts.iter()
            .map(|p| &p["functionResponse"]).find(|r| present(r))) else { continue };
        let call = &first["functionCall"];
        if present(&call["name"]) && response["name"] == call["name"]
            && (!present(&response["id"]) || !present(&call["id"]) || response["id"] == call["id"]) {
            first[FIELDS[0]] = IMPORTED.into();
        }
    }
}
