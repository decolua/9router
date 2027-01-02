use super::*;

const PROMPT: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
const DOCUMENT: &str = "document";

fn data_source(url: &str) -> Option<Value> {
    let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    if mime.is_empty() || mime.contains(';') || data.is_empty() {
        return None;
    }
    Some(json!({"type":"base64","media_type":mime,"data":data}))
}

fn media(p: &Value, tool: bool) -> Option<Value> {
    match text(&p["type"]) {
        TEXT if !text(&p[TEXT]).is_empty() => Some(json!({"type":TEXT,"text":p[TEXT]})),
        IMAGE if p["source"].is_object() => Some(json!({"type":IMAGE,"source":p["source"]})),
        IMAGE_URL => {
            let url = text(&p[IMAGE_URL]["url"]);
            let source = data_source(url).or_else(|| {
                (url.starts_with("https://") || url.starts_with("http://"))
                    .then(|| json!({"type":"url","url":url}))
            })?;
            Some(json!({"type":IMAGE,"source":source}))
        }
        "file" if !tool => {
            let src = data_source(text(&p["file"]["file_data"]))?;
            (src["media_type"] == "application/pdf").then(|| json!({"type":DOCUMENT,"source":src}))
        }
        _ => None,
    }
}

fn reply(msg: &Value, native: bool) -> Value {
    let error = msg["is_error"] == true || msg["status"] == "error";
    let mut result = json!({"type":TOOL_RESULT,"is_error":error});
    if let Some(id) = msg.get(if native { "tool_use_id" } else { "tool_call_id" }) {
        result["tool_use_id"] = id.clone();
    }
    if let Some(content) = msg.get("content") {
        let mut parts = Vec::new();
        if !native {
            parts.extend(items(content).iter().filter_map(|p| media(p, true)));
        }
        result["content"] = if parts.is_empty() {
            content.clone()
        } else {
            parts.into()
        };
    }
    result
}

fn blocks(msg: &Value) -> Vec<Value> {
    let c = &msg["content"];
    let mut result = Vec::new();
    if msg["role"] == TOOL {
        return vec![reply(msg, false)];
    }
    if !text(c).is_empty() {
        result.push(json!({"type":TEXT,"text":c}));
    }
    if msg["role"] == USER {
        for p in items(c) {
            if p["type"] == TOOL_RESULT {
                result.push(reply(p, true));
            } else {
                result.extend(media(p, false));
            }
        }
    } else if msg["role"] == ASSISTANT {
        for p in items(c) {
            match text(&p["type"]) {
                TEXT => result.extend(media(p, false)),
                TOOL_USE => {
                    result.push(
                        json!({"type":TOOL_USE,"id":p["id"],"name":p["name"],"input":p["input"]}),
                    );
                }
                THINKING => {
                    let mut part = p.clone();
                    if let Some(map) = part.as_object_mut() {
                        map.remove("cache_control");
                    }
                    result.push(part);
                }
                _ => {}
            }
        }
        for call in items(&msg["tool_calls"])
            .iter()
            .filter(|c| c["type"] == FUNCTION)
        {
            let f = &call[FUNCTION];
            let args = &f["arguments"];
            let input = args
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or_else(|| args.clone());
            result.push(json!({"type":TOOL_USE,"id":call["id"],"name":f["name"],"input":input}));
        }
    }
    result
}

fn cache_hour() -> Value {
    json!({"type":"ephemeral","ttl":"1h"})
}

fn system(body: &Value) -> Value {
    let mut lines = Vec::new();
    for msg in items(&body["messages"])
        .iter()
        .filter(|m| m["role"] == SYSTEM)
    {
        let c = &msg["content"];
        for s in c.as_str().into_iter().chain(
            items(c)
                .iter()
                .filter(|p| p["type"] == TEXT)
                .map(|p| text(&p[TEXT])),
        ) {
            let clean = strip_header(s);
            if !clean.is_empty() {
                lines.push(clean.to_owned());
            }
        }
    }
    let fmt = &body["response_format"];
    match text(&fmt["type"]) {
        "json_object" => lines.push("You must respond with valid JSON. Respond ONLY with a JSON object, no other text.".into()),
        "json_schema" if !fmt["json_schema"]["schema"].is_null() => lines.push(format!("You must respond with valid JSON that strictly follows this JSON schema:\n```json\n{:#}\n```\nRespond ONLY with the JSON object, no other text.",fmt["json_schema"]["schema"])),
        _ => {}
    }
    let mut parts = vec![json!({"type":TEXT,"text":PROMPT})];
    if !lines.is_empty() {
        parts.push(json!({"type":TEXT,"text":lines.join("\n")}));
    }
    if let Some(p) = parts.last_mut() {
        p["cache_control"] = cache_hour();
    }
    parts.into()
}

pub(super) fn hoist_images(parts: &mut Vec<Value>) {
    let mut extra = Vec::new();
    for block in parts.iter_mut().filter(|b| b["type"] == TOOL_RESULT) {
        if !items(&block["content"]).iter().any(|p| p["type"] == IMAGE) {
            continue;
        }
        let label = format!("[Image from tool result {}]", text(&block["tool_use_id"]));
        extra.push(json!({"type":TEXT,"text":label}));
        if let Some(content) = block["content"].as_array_mut() {
            for part in std::mem::take(content) {
                if part["type"] == IMAGE {
                    extra.push(part);
                } else {
                    content.push(part);
                }
            }
            if content.is_empty() {
                content.push(json!({"type":TEXT,"text":"(image attached below)"}));
            }
        }
    }
    parts.extend(extra);
}

pub(super) fn text_only(provider: &str, model: &str) -> bool {
    provider == "deepseek" || (provider == "opencode-go" && model.trim().rsplit('/').next()
        .and_then(|name| name.get(..9)).is_some_and(|prefix| prefix.eq_ignore_ascii_case("deepseek-")))
}

// Anthropic accepts this stock signature on a placeholder thinking block.
const PLACEHOLDER_SIGNATURE: &str = "EpwGCkYIChgCKkCzVUuRrg7CcglSUWEef4rH6o35g9UYS8ZPe0/VomQTBsFx6sttYNj5l8GqgW6ejuHyYqpFToxIbZl0bw17l5dJEgzCnqDO0Z8fRlMrNgsaDLS1cnCjC53KBqE0CCIwAADQdo1eO+7qPAmo8J4WR3JPmr92S97kmvr5K1iPMiOpkZNj8mEXW8uzBoOJs/9ZKoMFiqHJ3UObwaJDqFOW70E9oCwDoc6jesaWVAEdN5vWfKMpIkjFJjECdjIdkxyJNJ8Ib8yXVal3qwE7uThoPRqSZDdHB5mmwPEjWE/90cSYCbtX2YsJki1265CabBb8/QEkODXg4kgRrL+c8e8rRXz/dr1RswvaPuzEdGKHRNi9UooNUeOK4/ebx1KkP9YZttyohN9GWqlts36kOoW0Cfie/ABDgF9g534BPth/sstxDM6d79QlRmh6NxizyTF74DXJI34u0M4tTRchqE5pAq85SgdJaa+dix1yJPMji8m6nZkwJbscJb9rdc2MKyKWjz8QL2+rTSSuZ2F1k1qSsW0xNcI7qLcI12Vncfn/VqY6YOIZy/saZBR0ezXvN6g+UYbuIdyVg7AyIFZt3nbrO7/kmOEb2VKzygwklHGEIJHfFgMpH3JSrAzbZIowVHOF7VaJ+KXRFDCFin7hHTOiOsdg+1ij1mML9Z/x/9CP4b7OUcaQm1llDZPSHc6rZMNL3DdB+fW5YfmNgKU35S+7AMtA10nVILzDAk1UV4T2K9Do09JlI6rjOs9UuULlIN2Z0eE8YTlANR6uQcw7lMcdfqYE8tke4rDKc2dDiaS5vVe45VewICNpdXGN11yw8QqH7p27CR1HtN30e0tHXOR3bIwWk/Yb6O5fTaKG6Ri8e5ZCPvdD9HqepVi188nM0iTjJqL58F3ni04ECIhcbyaQWnuTes1Kw4CMwiZDLQkk8Hgz7HkUOf1btQTF/0nhD7ry0n0hAEg2PaDM3V6TjOjf4hEldRmeqERcQF1PfgKb6ZM12rlIIfUqKACczWJSzTV158+47HX36o0cgux6nFlv/DE+sEiRVxgB";

pub(super) fn complete_thinking(body: &mut Value, provider: &str) {
    if text_only(provider, text(&body["model"])) {
        add_default_thinking(body, provider);
    }
}

/// Run only after native and restored thinking have been considered.
pub fn add_default_thinking(body: &mut Value, provider: &str) {
    let only_text = text_only(provider, text(&body["model"]));
    if !(only_text || matches!(provider, "claude" | "anthropic") || provider.starts_with("anthropic-compatible")) {
        return;
    }
    let kind = text(&body[THINKING]["type"]);
    if !(kind == "enabled" || (only_text && kind == "adaptive"))
        || !items(&body["messages"]).last().is_some_and(|m| m["role"] == USER)
    {
        return;
    }
    for m in body["messages"].as_array_mut().into_iter().flatten() {
        if m["role"] != ASSISTANT {
            continue;
        }
        if let Some(parts) = m["content"].as_array_mut()
            && parts.iter().any(|p| p["type"] == TOOL_USE)
            && !parts.iter().any(|p| p["type"] == THINKING || p["type"] == "redacted_thinking")
        {
            let mut placeholder = json!({"type":THINKING,"thinking":"."});
            if !only_text {
                placeholder["signature"] = PLACEHOLDER_SIGNATURE.into();
            }
            parts.insert(0, placeholder);
        }
    }
}

fn messages(body: &Value, prefill: bool, provider: &str) -> Value {
    let only_text = text_only(provider, text(&body["model"]));
    let mut turns: Vec<Value> = Vec::new();
    for msg in items(&body["messages"]) {
        let role = match text(&msg["role"]) {
            USER | TOOL => USER,
            ASSISTANT => ASSISTANT,
            _ => continue,
        };
        let mut parts = blocks(msg);
        if parts.is_empty() {
            continue;
        }
        let has_results = parts.iter().any(|p| p["type"] == TOOL_RESULT);
        if has_results {
            let (results, rest): (Vec<_>, Vec<_>) = parts.into_iter()
                .partition(|p| p["type"] == TOOL_RESULT);
            turns.push(json!({"role":USER,"content":results}));
            parts = rest;
            if parts.is_empty() {
                continue;
            }
        }
        if let Some(last) = turns.last_mut().filter(|m| !has_results && m["role"] == role
            && !items(&m["content"]).iter().any(|p| p["type"] == TOOL_USE || p["type"] == TOOL_RESULT)) {
            if let Some(arr) = last["content"].as_array_mut() {
                arr.append(&mut parts);
            }
        } else {
            turns.push(json!({"role":role,"content":parts}));
        }
    }
    let len = turns.len();
    let mut index = 0;
    turns.retain(|m| {
        index += 1;
        (index == len && m["role"] == ASSISTANT)
            || items(&m["content"]).iter().any(|p| match text(&p["type"]) {
                TEXT => !text(&p[TEXT]).trim().is_empty(),
                IMAGE | DOCUMENT | TOOL_RESULT | TOOL_USE => true,
                _ => false,
            })
    });
    // Filter each tool-use turn before merging adjacent turns, never after.
    if turns.len() > 1 {
        let mut merged: Vec<Value> = Vec::with_capacity(turns.len());
        for mut turn in turns {
            let assistant = turn["role"] == ASSISTANT;
            if let Some(parts) = turn["content"].as_array_mut() {
                if assistant {
                    let mut seen = false;
                    parts.retain(|p| {
                        seen |= p["type"] == TOOL_USE;
                        !seen || p["type"] == TOOL_USE || p["type"] == THINKING
                    });
                }
                if let Some(last) = merged.last_mut().filter(|m| (m["role"] == ASSISTANT) == assistant)
                    && let Some(previous) = last["content"].as_array_mut()
                {
                    previous.append(parts);
                    continue;
                }
            }
            merged.push(turn);
        }
        turns = merged;
    }
    if !prefill && turns.last().is_some_and(|m| m["role"] == ASSISTANT) {
        turns.push(json!({"role":USER,"content":[{"type":TEXT,"text":"Continue."}]}));
    }
    let mut marked = false;
    for (i, m) in turns.iter_mut().rev().enumerate() {
        let assistant = m["role"] == ASSISTANT;
        let Some(parts) = m["content"].as_array_mut() else {
            continue;
        };
        if !assistant {
            parts.sort_by_key(|p| p["type"] != TOOL_RESULT);
            if provider != "claude" && !provider.starts_with("anthropic-compatible") {
                hoist_images(parts);
            }
        } else if matches!(provider, "claude" | "anthropic") {
            parts.retain(|p| p["type"] != THINKING || signature::valid(text(&p["signature"])));
        } else if provider.starts_with("anthropic-compatible") || only_text {
            parts.retain(|p| p["type"] != THINKING || !text(&p[THINKING]).trim().is_empty()
                || (!only_text && signature::valid(text(&p["signature"]))));
        }
        if (assistant && !marked) || (i == 0 && parts.iter().any(|p| p["type"] == TOOL_RESULT)) {
            if let Some(last) = parts.iter_mut().rev().find(|p| p["type"] != THINKING) {
                last["cache_control"] = json!({"type":"ephemeral"});
            }
            marked |= assistant;
        }
    }
    turns.into()
}

fn choice(c: &Value) -> Value {
    if c.as_str() == Some("required") {
        return json!({"type":"any"});
    }
    if !text(&c[FUNCTION]["name"]).is_empty() {
        return json!({"type":TOOL,"name":c[FUNCTION]["name"]});
    }
    if matches!(text(&c["type"]), "auto" | "any" | TOOL | "none") {
        return c.clone();
    }
    json!({"type":"auto"})
}

pub(super) fn convert(body: &Value, result: &mut Value, prefill: bool, provider: &str) {
    result["messages"] = messages(body, prefill, provider);
    result[SYSTEM] = system(body);
    if let Some(list) = body["tools"].as_array() {
        let mut tools = Vec::new();
        for tool in list {
            if !text(&tool["type"]).is_empty() && tool["type"] != FUNCTION {
                if provider == "claude" {
                    tools.push(tool.clone());
                }
                continue;
            }
            let f = tool.get(FUNCTION).filter(|f| !f.is_null()).unwrap_or(tool);
            let schema = f
                .get("parameters")
                .or_else(|| f.get("input_schema"))
                .filter(|s| !s.is_null())
                .cloned()
                .unwrap_or_else(|| json!({"type":"object","properties":{},"required":[]}));
            tools.push(json!({"name":f["name"],"description":text(&f["description"]),"input_schema":schema}));
        }
        if tools.is_empty() {
            return;
        }
        for t in &mut tools {
            if let Some(map) = t.as_object_mut() {
                map.remove("cache_control");
            }
        }
        if let Some(last) = tools.iter_mut().rev().find(|t| t["defer_loading"] != true) {
            last["cache_control"] = cache_hour();
        }
        result["tools"] = tools.into();
    }
    if !body["tool_choice"].is_null() {
        result["tool_choice"] = choice(&body["tool_choice"]);
    }
}

// Wire shape validation does not establish account ownership.
pub(super) mod signature {
    use base64::{Engine, engine::general_purpose::{STANDARD, STANDARD_NO_PAD}};

    const MAX_LEN: usize = 32 * 1024 * 1024;
    const MARKER: u8 = 0x12;
    const CAQS_VERSION: u64 = 4;

    fn varint(input: &mut &[u8]) -> Option<u64> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = input.split_first()?;
            *input = rest;
            if shift == 63 && byte > 1 {
                return None;
            }
            value |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    }

    enum Field<'a> {
        Number(u64),
        Bytes(&'a [u8]),
        Fixed,
    }

    fn walk<'a>(mut input: &'a [u8], mut visit: impl FnMut(u64, Field<'a>) -> Option<()>) -> Option<()> {
        while !input.is_empty() {
            let tag = varint(&mut input)?;
            let key = tag >> 3;
            if key == 0 {
                return None;
            }
            let field = match tag & 7 {
                0 => Field::Number(varint(&mut input)?),
                2 => {
                    let n = usize::try_from(varint(&mut input)?).ok()?;
                    let (bytes, rest) = input.split_at_checked(n)?;
                    input = rest;
                    Field::Bytes(bytes)
                }
                wire @ (1 | 5) => {
                    input = input.get(if wire == 1 { 8.. } else { 4.. })?;
                    Field::Fixed
                }
                _ => return None,
            };
            visit(key, field)?;
        }
        Some(())
    }

    fn envelope(bytes: &[u8]) -> Option<()> {
        use Field::{Bytes, Number};
        if bytes.first() != Some(&0x08) {
            return None;
        }
        let (mut version, mut container) = (0, None);
        walk(bytes, |key, field| {
            match (key, field) {
                (1, Number(v)) => version = v,
                (2, Bytes(b)) => container = Some(b),
                (3, Number(_)) => {}
                (1..=3, _) => return None,
                _ => {}
            }
            Some(())
        })?;
        let (mut channel, mut signed_container) = (None, false);
        walk(container?, |key, field| {
            match (key, field) {
                (1, Bytes(b)) => channel = Some(b),
                (5, Bytes(b)) => signed_container = !b.is_empty(),
                (1 | 5, _) => return None,
                _ => {}
            }
            Some(())
        })?;
        let modern = version >= CAQS_VERSION;
        let mut signed = modern && signed_container;
        let (mut id, mut model, mut kind) = (false, false, false);
        walk(channel?, |key, field| {
            match (key, field) {
                (1, Number(_)) => id = true,
                (2 | 3 | 7, Number(_)) => {}
                (5, Bytes(b)) if !b.is_empty() => signed = true,
                (6, Bytes(b)) if std::str::from_utf8(b).ok()?.starts_with("claude-") => model = true,
                (8, Bytes(b)) => kind = matches!(std::str::from_utf8(b).ok()?, "thinking" | "narration"),
                (11, Bytes(b)) if b.len() == 36 => {
                    uuid::Uuid::parse_str(std::str::from_utf8(b).ok()?).ok()?;
                }
                (1..=3 | 5..=8 | 11, _) => return None,
                _ => {}
            }
            Some(())
        })?;
        (id && signed && if modern { kind } else { model }).then_some(())
    }

    fn decode(value: &[u8]) -> Option<Vec<u8>> {
        STANDARD.decode(value).or_else(|_| STANDARD_NO_PAD.decode(value)).ok()
    }

    pub(in super::super) fn valid(raw: &str) -> bool {
        let sig = raw.split_once('#').map_or(raw, |(_, s)| s).trim().as_bytes();
        if sig.is_empty() || sig.len() > MAX_LEN {
            return false;
        }
        match sig[0] {
            b'E' => decode(sig).is_some_and(|b| b.first() == Some(&MARKER)),
            b'R' => decode(sig).filter(|b| b.first() == Some(&b'E'))
                .and_then(|b| decode(&b)).is_some_and(|b| b.first() == Some(&MARKER)),
            b'C' => STANDARD.decode(sig).is_ok_and(|b| envelope(&b).is_some()),
            _ => false,
        }
    }
}
