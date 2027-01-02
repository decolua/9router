use super::{ASSISTANT, FUNCTION, IMAGE_URL, TEXT, TOOL, items, text};
use serde_json::{Value, json};
use std::collections::HashMap;

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn image(block: &Value) -> Option<&str> {
    if block["type"] != IMAGE_URL {
        return None;
    }
    let image = &block[IMAGE_URL];
    let url = image.as_str().or_else(|| image["url"].as_str())?;
    let (mime, encoded) = url.strip_prefix("data:")?.split_once(';')?;
    let data = encoded.strip_prefix("base64,")?;
    (!mime.is_empty() && !data.is_empty()).then_some(data)
}

fn tool_call(call: &Value) -> Value {
    let function = &call[FUNCTION];
    let arguments = match &function["arguments"] {
        Value::String(raw) => serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({})),
        value if truthy(value) => value.clone(),
        _ => json!({}),
    };
    json!({"type":FUNCTION, "function": {
        "index": call.get("index").filter(|v| truthy(v)).unwrap_or(&Value::from(0)),
        "name": text(&function["name"]),
        "arguments": arguments,
    }})
}

fn normalize_messages(messages: &[Value]) -> Option<Vec<Value>> {
    let mut names = HashMap::new();
    for message in messages.iter().filter(|m| m["role"] == ASSISTANT) {
        if !truthy(&message["tool_calls"]) {
            continue;
        }
        for call in message["tool_calls"].as_array()? {
            if let (Some(id), Some(name)) =
                (nonempty(&call["id"]), nonempty(&call[FUNCTION]["name"]))
            {
                names.insert(id, name);
            }
        }
    }
    let mut output = Vec::with_capacity(messages.len());
    for message in messages {
        let role = nonempty(&message["role"])?;
        let blocks = items(&message["content"]);
        let content = match &message["content"] {
            Value::String(text) => text.clone(),
            _ => blocks
                .iter()
                .filter(|b| b["type"] == TEXT)
                .filter_map(|b| nonempty(&b[TEXT]))
                .collect::<Vec<_>>()
                .join("\n"),
        };
        if content.is_empty() && role != ASSISTANT {
            continue;
        }
        let mut out = json!({"role":role});
        out["content"] = content.into();
        if role == TOOL {
            let name = nonempty(&message["tool_call_id"])
                .and_then(|id| names.get(id).copied())
                .or_else(|| nonempty(&message["name"]))
                .unwrap_or("unknown_tool");
            out["tool_name"] = name.into();
        } else if role == ASSISTANT
            && let Some(calls) = message["tool_calls"].as_array()
        {
            out["tool_calls"] = Value::Array(calls.iter().map(tool_call).collect());
        } else {
            let images: Vec<_> = blocks.iter().filter_map(image).map(Value::from).collect();
            if !images.is_empty() {
                out["images"] = Value::Array(images);
            }
        }
        output.push(out);
    }
    Some(output)
}

pub(crate) fn translate(body: &Value, model: &str, stream: bool) -> Option<Value> {
    let messages = normalize_messages(body["messages"].as_array()?)?;
    let mut payload = json!({"model":model, "stream":stream});
    payload["messages"] = Value::Array(messages);
    for (key, option) in [
        ("temperature", "temperature"),
        ("max_tokens", "num_predict"),
        ("top_p", "top_p"),
    ] {
        if let Some(value) = body.get(key) {
            payload["options"][option] = value.clone();
        }
    }
    if body["tools"].is_array() {
        payload["tools"] = body["tools"].clone();
    }
    if truthy(&body["tool_choice"]) {
        payload["tool_choice"] = body["tool_choice"].clone();
    }
    Some(payload)
}
