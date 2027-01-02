use super::*;
use std::collections::HashSet;

fn text_part(block: &Value, value: &str, cache: bool) -> Value {
    let mut part = json!({"type":TEXT,"text":value});
    if cache && !block["cache_control"].is_null() {
        part["cache_control"] = block["cache_control"].clone();
    }
    part
}

fn system(content: &Value, cache: bool) -> Option<Value> {
    if let Some(s) = content.as_str() {
        let s = strip_header(s);
        return (!s.is_empty()).then(|| s.into());
    }
    let mut parts: Vec<Value> = Vec::new();
    for block in items(content) {
        let s = strip_header(text(&block[TEXT]));
        if !s.is_empty() {
            parts.push(text_part(block, s, cache));
        } else if cache && !block["cache_control"].is_null() {
            if let Some(last) = parts.last_mut() {
                last["cache_control"] = block["cache_control"].clone();
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    if parts.iter().any(|p| !p["cache_control"].is_null()) {
        return Some(parts.into());
    }
    Some(
        parts
            .iter()
            .map(|p| text(&p[TEXT]))
            .collect::<Vec<_>>()
            .join("\n")
            .into(),
    )
}

fn image(block: &Value) -> Option<Value> {
    let src = &block["source"];
    if block["type"] != IMAGE || src["type"] != "base64" {
        return None;
    }
    let url = format!(
        "data:{};base64,{}",
        text(&src["media_type"]),
        text(&src["data"])
    );
    Some(json!({"type":IMAGE_URL,"image_url":{"url":url}}))
}

fn tool_result(block: &Value, parts: &mut Vec<Value>) -> Value {
    let content = &block["content"];
    let id = block.get("tool_use_id");
    // Chat tool replies carry only text, including when Claude marks the result as an error.
    let result = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => {
            let mut lines = Vec::new();
            let mut has_image = false;
            for part in blocks {
                if part["type"] == TEXT {
                    lines.push(text(&part[TEXT]));
                } else if let Some(img) = image(part) {
                    if !has_image {
                        let call = match id {
                            None => "undefined",
                            Some(Value::Null) => "null",
                            Some(value) => text(value),
                        };
                        parts.push(json!({"type":TEXT,"text":format!("[Image from tool result {call}]")}));
                        has_image = true;
                    }
                    parts.push(img);
                }
            }
            let joined = lines.join("\n");
            if joined.is_empty() && !has_image {
                content.to_string()
            } else {
                joined
            }
        }
        Value::Null | Value::Bool(false) => String::new(),
        Value::Number(n) if n.as_f64() == Some(0.0) => String::new(),
        _ => content.to_string(),
    };
    let mut reply = json!({"role":TOOL,"content":result});
    if let Some(id) = id {
        reply["tool_call_id"] = id.clone();
    }
    reply
}

fn message(msg: &Value, out: &mut Vec<Value>, cache: bool) {
    let c = &msg["content"];
    let blocks = if c.is_object() {
        std::slice::from_ref(c)
    } else {
        items(c)
    };
    if msg["role"] == SYSTEM {
        let s = c.as_str().map(str::to_owned).unwrap_or_else(|| {
            blocks
                .iter()
                .filter(|b| b["type"] == TEXT)
                .map(|b| text(&b[TEXT]))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        });
        if !s.trim().is_empty() {
            out.push(
                json!({"role":USER,"content":format!("<instructions>\n{s}\n</instructions>")}),
            );
        }
        return;
    }
    let mut role = if matches!(msg["role"].as_str(), Some(USER | TOOL)) {
        USER
    } else {
        ASSISTANT
    };
    if c.is_string() || (c.is_array() && blocks.is_empty()) {
        out.push(json!({"role":role,"content":text(c)}));
        return;
    }
    let (mut calls, mut parts) = (Vec::new(), Vec::new());
    let start = out.len();
    for block in blocks {
        match text(&block["type"]) {
            TEXT => parts.push(text_part(block, text(&block[TEXT]), cache)),
            IMAGE => parts.extend(image(block)),
            TOOL_USE => {
                let args = if block["input"].is_null() {
                    "{}".to_owned()
                } else {
                    block["input"].to_string()
                };
                calls.push(json!({"id":block["id"],"type":FUNCTION,"function":{"name":block["name"],"arguments":args}}));
            }
            TOOL_RESULT => out.push(tool_result(block, &mut parts)),
            _ => {}
        }
    }
    if out.len() > start {
        role = USER;
        calls.clear();
    } else if !calls.is_empty() {
        role = ASSISTANT;
    }
    if parts.is_empty() && calls.is_empty() {
        return;
    }
    let mut result = json!({"role":role});
    if !parts.is_empty() {
        result["content"] = if parts.len() == 1
            && parts[0]["type"] == TEXT
            && parts[0]["cache_control"].is_null()
        {
            parts[0][TEXT].take()
        } else {
            parts.into()
        };
    }
    if !calls.is_empty() {
        result["tool_calls"] = calls.into();
    }
    out.push(result);
}

fn reconcile(messages: Vec<Value>) -> Vec<Value> {
    let mut out = Vec::with_capacity(messages.len());
    let mut iter = messages.into_iter().peekable();
    while let Some(msg) = iter.next() {
        let ids: Vec<_> = items(&msg["tool_calls"])
            .iter()
            .map(|c| c["id"].clone())
            .collect();
        out.push(msg);
        if ids.is_empty() {
            continue;
        }
        let mut answered = HashSet::new();
        while let Some(reply) = iter.next_if(|m| {
            m["role"] == TOOL && match &m["tool_call_id"] {
                Value::Null | Value::Bool(false) => false,
                Value::String(id) => !id.is_empty(),
                Value::Number(id) => id.as_f64() != Some(0.0),
                _ => true,
            }
        }) {
            answered.insert(reply["tool_call_id"].clone());
            out.push(reply);
        }
        for id in ids {
            if !answered.contains(&id) {
                out.push(json!({"role":TOOL,"tool_call_id":id,"content":"[No response received]"}));
            }
        }
    }
    out
}

pub(super) fn convert(body: &Value, result: &mut Value, cache: bool) {
    let mut messages = Vec::new();
    if let Some(content) = system(&body[SYSTEM], cache) {
        messages.push(json!({"role":SYSTEM,"content":content}));
    }
    for msg in items(&body["messages"]) {
        message(msg, &mut messages, cache);
    }
    result["messages"] = reconcile(messages).into();
    if let Some(tools) = body["tools"].as_array() {
        result["tools"] = tools
            .iter()
            .map(|t| function_tool(t, "input_schema"))
            .collect::<Vec<_>>()
            .into();
    }
    let choice = &body["tool_choice"];
    if !choice.is_null() {
        result["tool_choice"] =
            if choice.is_string() || matches!(text(&choice["type"]), "auto" | "any" | TOOL) {
                choice.clone()
            } else {
                "auto".into()
            };
    }
    if let Some(reasoning) = body.get("reasoning") {
        result["reasoning"] = reasoning.clone();
    }
}
