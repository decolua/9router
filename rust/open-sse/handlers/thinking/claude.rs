use super::scope::{digest, digest_str};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const TURN: &str = "claude-turn";
const ISSUER: &str = "thinking-issuer";
const MAX_ITEMS: usize = 256;
const MAX_FRAME: usize = 2 * 1024 * 1024;
const ASSISTANT: &str = "assistant";
const THINKING: &str = "thinking";
const REDACTED: &str = "redacted_thinking";
const TOOL: &str = "tool_use";
const TEXT: &str = "text";

// Only fingerprints of the five non-replayable defaults are needed.
const PLACEHOLDERS: [&str; 5] = [
    "4286c50f0ffa43a05f50f43790a4ae30ab18f1bbc6a362df317d0d3d0144d0b3",
    "276f0ca727639903ff8577db80ad17a8fe2fe96624b165a1fff15a9c66644fbf",
    "863a067ec25e9602a7c311bf0a8d2d80fdaf3b9a980443eb4101706f52d26c67",
    "5f65dbd4c338a456340923d0487ffdd0c7e26e4dd6a670c68e8696ab94353e03",
    "d78f0532165d150ea0263eb839fc5634c1882d28ae84e062eec79f3f4439c2c8",
];

// The caller supplies a trusted snapshot, never client-provided records.
pub(crate) type Lookup<'a> = dyn Fn(&str, &Value) -> Option<Value> + 'a;

fn fingerprint(value: Value) -> Value {
    Value::String(digest(&value))
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn signature_id(value: &Value) -> Option<Value> {
    let s = nonempty(value)?;
    if s.encode_utf16().count() > MAX_FRAME || s.trim().is_empty() {
        return None;
    }
    let id = digest_str(s);
    (!PLACEHOLDERS.contains(&id.as_str())).then_some(Value::String(id))
}

fn signed(block: &Value) -> Option<&Value> {
    match block["type"].as_str()? {
        THINKING => block.get("signature"),
        REDACTED => block.get("data"),
        _ => None,
    }
}

fn is_thinking(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some(THINKING | REDACTED))
}

fn normalized_model(model: &str) -> String {
    let lower = model.trim().to_lowercase();
    let mut leaf = lower.rsplit('/').next().unwrap_or_default();
    for (open, close) in [('(', ')'), ('[', ']')] {
        if let Some(before) = leaf.strip_suffix(close)
            && let Some((base, suffix)) = before.rsplit_once(open)
            && !suffix.contains(close)
        {
            leaf = base.trim_end();
            break;
        }
    }
    if let Some((base, date)) = leaf.rsplit_once('-')
        && date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit())
    {
        leaf = base;
    }
    leaf.to_owned()
}

fn binding_key(binding: &Value) -> Option<Value> {
    let model = normalized_model(binding["model"].as_str()?);
    let provider = nonempty(&binding["provider"])?;
    let connection = nonempty(&binding["connectionId"])?;
    let session = nonempty(&binding["sessionKey"])?;
    if model.is_empty() {
        return None;
    }
    if !binding["owner"].is_null() {
        return nonempty(&binding["owner"]).map(Value::from);
    }
    Some(fingerprint(json!([provider, model, connection, session])))
}

fn owns(record: &Value, owner: &Value) -> bool {
    record["rejected"] != true && record.get("owner").unwrap_or(record) == owner
}

pub(crate) fn claude_signature_match(signature: &Value, binding: &Value, read: &Lookup<'_>) -> Option<bool> {
    let id = signature_id(signature)?;
    if binding["allowHistory"] == false {
        return Some(false);
    }
    let record = read(ISSUER, &id)?;
    Some(binding_key(binding).is_some_and(|owner| owns(&record, &owner)))
}

fn tool_ids(parts: &[Value]) -> Vec<&Value> {
    parts.iter().filter(|p| p["type"] == TOOL).map(|p| &p["id"]).collect()
}

fn turn_id(binding: &Value, prefix: &Value, ids: &[&Value]) -> Option<Value> {
    let owner = binding_key(binding)?;
    let mut seen = HashSet::new();
    for id in ids {
        if !seen.insert(nonempty(id)?) {
            return None;
        }
    }
    if binding["owner"].is_null() {
        return (!ids.is_empty()).then(|| json!([owner, ids]));
    }
    Some(json!([owner, nonempty(prefix)?, ids]))
}

fn advance(prefix: &Value, role: &Value, parts: &[Value]) -> Option<Value> {
    nonempty(prefix)?;
    let mut visible = Vec::new();
    for block in parts {
        if is_thinking(block) {
            continue;
        }
        visible.push(match block["type"].as_str() {
            Some(TOOL) => json!([TOOL, block["id"], block["name"], block["input"]]),
            Some(TEXT) => json!([TEXT, block["text"]]),
            _ => {
                let mut fields = block.as_object()?.clone();
                fields.shift_remove("cache_control");
                Value::Object(fields)
            }
        });
    }
    Some(fingerprint(json!([prefix, role, visible])))
}

fn replay_block(part: &Value, text_only: bool) -> Option<Value> {
    let text = part[THINKING].as_str().unwrap_or_default();
    if text_only {
        return (part["type"] == THINKING && !text.trim().is_empty())
            .then(|| json!({"type": THINKING, "thinking": text}));
    }
    let signature = signed(part)?;
    signature_id(signature)?;
    Some(if part["type"] == THINKING {
        json!({"type": THINKING, "thinking": text, "signature": signature})
    } else {
        json!({"type": REDACTED, "data": signature})
    })
}

fn collect_blocks(parts: &[Value], text_only: bool) -> Option<Value> {
    let mut entries = Vec::new();
    let mut skipped = 0;
    let mut size = 2;
    for (i, p) in parts.iter().enumerate().filter(|(_, p)| is_thinking(p)) {
        let Some(block) = replay_block(p, text_only) else {
            if !text_only {
                return None;
            }
            skipped += 1;
            continue;
        };
        let entry = json!({"index": i - skipped, "block": block});
        size += entry.to_string().encode_utf16().count() + usize::from(!entries.is_empty());
        if size > MAX_FRAME {
            return None;
        }
        entries.push(entry);
    }
    if entries.last()?["index"] == parts.len() - skipped - 1 {
        return None;
    }
    let tools: Vec<_> = parts.iter().enumerate().filter_map(|(i, p)| (p["type"] == TOOL).then_some(i)).collect();
    Some(json!({"blocks": entries, "tools": tools}))
}

// Commit the returned changes atomically; a null value invalidates the old turn.
pub(crate) fn store_claude_thinking(
    content: &Value, binding: &Value, store_blocks: bool, read: &Lookup<'_>,
) -> Option<Vec<Value>> {
    let owner = binding_key(binding)?;
    let parts = content.as_array().filter(|parts| parts.len() <= MAX_ITEMS)?;
    let text_only = binding["policy"]["textOnly"] == true;
    let mut changes = Vec::new();
    if !text_only {
        let mut seen = HashSet::new();
        for id in parts.iter().filter_map(signed).filter_map(signature_id) {
            if !seen.insert(id.clone()) {
                continue;
            }
            if read(ISSUER, &id).is_some_and(|record| !owns(&record, &owner)) {
                return None;
            }
            changes.push(json!({"kind": ISSUER, "id": id, "value": owner}));
        }
    }
    let prefix = if binding["owner"].is_null() {
        Value::Null
    } else {
        advance(&binding["prefix"], &Value::from(ASSISTANT), parts).unwrap_or_default()
    };
    if let Some(id) = turn_id(binding, &prefix, &tool_ids(parts)) {
        let value = store_blocks.then(|| collect_blocks(parts, text_only)).flatten();
        if value.is_some() || read(TURN, &id).is_some() {
            changes.push(json!({"kind": TURN, "id": id, "value": value}));
        }
    }
    Some(changes)
}

pub(crate) fn restore_claude_thinking(ids: &Value, binding: &Value, read: &Lookup<'_>) -> Option<Value> {
    let ids: Vec<_> = ids.as_array()?.iter().collect();
    let id = turn_id(binding, &binding["prefix"], &ids)?;
    let saved = read(TURN, &id)?;
    let entries = saved["blocks"].as_array()?;
    let tools = saved["tools"].as_array()?;
    if tools.len() != ids.len() {
        return None;
    }
    let mut segments = Vec::new();
    let mut start = 0;
    for (tool, tool_id) in tools.iter().zip(ids) {
        let end = tool.as_u64()?;
        let blocks: Vec<_> = entries.iter().filter(|e| e["index"].as_u64().is_some_and(|i| (start..end).contains(&i)))
            .map(|e| &e["block"]).collect();
        segments.push(json!({"toolUseId": tool_id, "blocks": blocks}));
        start = end.checked_add(1)?;
    }
    Some(Value::Array(segments))
}

fn apply_turn(parts: &[Value], binding: &Value, prefix: &Value, read: &Lookup<'_>) -> Option<(Value, Value)> {
    let id = turn_id(binding, prefix, &tool_ids(parts))?;
    let saved = read(TURN, &id)?;
    let entries = saved["blocks"].as_array().filter(|v| !v.is_empty() && v.len() <= MAX_ITEMS)?;
    let text_only = binding["policy"]["textOnly"] == true;
    if text_only && parts.iter().any(|p| is_thinking(p) && p[THINKING].as_str().is_some_and(|s| !s.trim().is_empty())) {
        return None;
    }
    let mut supplied = 0;
    for sig in parts.iter().filter_map(signed).filter(|s| !s.is_null() && *s != "") {
        if !entries.iter().any(|e| signed(&e["block"]) == Some(sig)) {
            return None;
        }
        supplied += 1;
    }
    let mut content: Vec<_> = parts.iter().filter(|p| !is_thinking(p)).cloned().collect();
    let mut identical = supplied == entries.len();
    let mut blocks = Vec::new();
    for entry in entries {
        let index = usize::try_from(entry["index"].as_u64()?).ok()?;
        let block = &entry["block"];
        if index > content.len() || replay_block(block, text_only)?.ne(block) {
            return None;
        }
        if !text_only && claude_signature_match(signed(block)?, binding, read) != Some(true) {
            return None;
        }
        identical &= parts.get(index).and_then(signed) == signed(block);
        content.insert(index, block.clone());
        blocks.push(block);
    }
    (!identical).then(|| (Value::Array(content), json!({"id": id, "blocks": blocks})))
}

fn thinking_rejected(error: &str) -> bool {
    const QUOTES: [char; 3] = ['`', '\'', '"'];
    fn unquote(word: &str) -> &str {
        let word = word.strip_prefix(QUOTES).unwrap_or(word);
        word.strip_suffix(QUOTES).unwrap_or(word)
    }
    let lower = error.to_ascii_lowercase();
    let mut words = lower.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|s| !s.is_empty());
    while let Some(word) = words.next() {
        let mut next = words.clone();
        if word.ends_with("invalid") && next.next().map(unquote) == Some("signature")
            && next.next() == Some("in") && next.next().map(unquote) == Some(THINKING)
            && next.next().is_some_and(|s| s.starts_with("block"))
        {
            return true;
        }
        if word.strip_suffix(QUOTES).unwrap_or(word).ends_with(THINKING)
            && next.next() == Some("or") && next.next().map(unquote) == Some(REDACTED)
            && ["blocks", "in", "the", "latest", "assistant", "message", "cannot", "be"]
                .into_iter().all(|s| next.next() == Some(s))
            && next.next().is_some_and(|s| s.starts_with("modified"))
        {
            return true;
        }
    }
    false
}

pub(super) fn rejected_turns(error: &str, body: &Value, binding: &Value, read: &Lookup<'_>) -> Option<Vec<Value>> {
    let owner = binding_key(binding)?;
    let restored = binding["restored"].as_object()?;
    if restored.is_empty() || !thinking_rejected(error) { return None; }
    let target = error.match_indices("messages.").find_map(|(pos, key)| {
        let rest = &error[pos + key.len()..];
        let len = rest.bytes().take_while(u8::is_ascii_digit).count();
        (len > 0 && rest[len..].starts_with(".content")).then_some(&rest[..len])
    }).map(str::parse::<usize>).transpose().ok()?;
    let mut changes = Vec::new();
    for (index, msg) in body["messages"].as_array()?.iter().enumerate() {
        if target.is_some_and(|i| i != index) || msg["role"] != ASSISTANT { continue; }
        let Some(record) = restored.get(&index.to_string()) else { continue };
        let id = &record["id"];
        let Some(parts) = msg["content"].as_array() else { continue };
        if id.get(0) != Some(&owner) || id.get(2) != Some(&json!(tool_ids(parts))) { continue; }
        let blocks = record["blocks"].as_array()?;
        if !parts.iter().filter_map(signed).filter_map(nonempty)
            .any(|sig| blocks.iter().filter_map(signed).any(|s| s == sig)) { continue; }
        // A newer response may already have replaced this turn.
        let Some(current) = read(TURN, id) else { continue };
        if current["blocks"].as_array()?.iter().map(|entry| &entry["block"]).eq(blocks.iter()) {
            changes.push(json!({"kind": TURN, "id": id, "value": null}));
        }
    }
    Some(changes)
}

// Run after prompt and tool transformations, with a fresh server-side binding.
pub(crate) fn prepare_claude_turns(body: &mut Value, binding: &mut Value, read: &Lookup<'_>) {
    if binding["capture"] != true || !body["messages"].is_array() {
        return;
    }
    let mut prefix = fingerprint(json!([binding["owner"], body["system"], body["systemInstruction"],
        body["instructions"], body["tools"], body["tool_choice"], body["response_format"], body["text"]["format"]]));
    let active = binding["replay"] == true && binding["allowHistory"] != false && body["thinking"]["type"] != "disabled"
        && (binding["policy"]["textOnly"] != true || body["tools"].as_array().is_some_and(|v| !v.is_empty()));
    let mut restored = serde_json::Map::new();
    let Some(messages) = body["messages"].as_array_mut() else { return };
    for (index, msg) in messages.iter_mut().enumerate() {
        let text;
        let parts = match &msg["content"] {
            Value::String(s) => {
                text = [json!({"type": TEXT, "text": s})];
                text.as_slice()
            }
            Value::Array(parts) => parts.as_slice(),
            _ => { prefix = Value::Null; break; }
        };
        prefix = advance(&prefix, &msg["role"], parts).unwrap_or_default();
        if prefix.is_null() {
            break;
        }
        if active && msg["role"] == ASSISTANT
            && let Some((content, record)) = apply_turn(parts, binding, &prefix, read)
        {
            msg["content"] = content;
            restored.insert(index.to_string(), record);
        }
    }
    binding["prefix"] = prefix;
    binding["restored"] = Value::Object(restored);
}
