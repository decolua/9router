// OpenAI-style messages -> single muse.ai prompt (port of muse-web/prompt.js).
use serde_json::Value;

fn js_str(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_str(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn content_to_text(content: &Value, images: &mut Vec<String>) -> String {
    match content {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Array(parts) => {
            let mut out = Vec::new();
            for part in parts {
                let Some(object) = part.as_object() else { continue; };
                match object.get("type").and_then(Value::as_str) {
                    Some("text" | "input_text" | "output_text") => {
                        if let Some(text) = object.get("text").filter(|v| js_truthy(v)) {
                            out.push(js_str(text));
                        }
                    }
                    Some("image_url" | "input_image") => {
                        let reference = match object.get("image_url") {
                            Some(value) if value.is_object() || value.is_array() => value.get("url"),
                            Some(value) => Some(value),
                            None => None,
                        };
                        if let Some(reference) = reference.filter(|v| js_truthy(v)) {
                            images.push(js_str(reference));
                        }
                    }
                    _ => {}
                }
            }
            out.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
        }
        _ => String::new(),
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64() != Some(0.0),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[allow(dead_code)]
pub(super) fn message_turns(messages: &[Value]) -> Vec<(String, String)> {
    let mut turns = Vec::new();
    let mut ignored = Vec::new();
    for message in messages {
        let text = content_to_text(&message["content"], &mut ignored).trim().to_string();
        if !text.is_empty() {
            let role = message.get("role").filter(|v| js_truthy(v)).map(js_str).unwrap_or_else(|| "user".into());
            turns.push((role, text));
        }
    }
    turns
}

pub(super) fn flatten_messages(messages: &[Value]) -> (String, Vec<String>) {
    let mut images = Vec::new();
    let mut turns: Vec<(String, String)> = Vec::new();
    for message in messages {
        let role = message.get("role").filter(|v| js_truthy(v)).map(js_str).unwrap_or_else(|| "user".into());
        let text = content_to_text(&message["content"], &mut images).trim().to_string();
        if !text.is_empty() { turns.push((role, text)); }
    }
    if turns.is_empty() { return (String::new(), images); }
    if turns.len() == 1 && turns[0].0 == "user" {
        return (turns[0].1.clone(), images);
    }
    let label = |role: &str| match role {
        "system" | "developer" => "System".to_string(),
        "user" => "User".to_string(),
        "assistant" => "Assistant".to_string(),
        "tool" => "Tool".to_string(),
        other => other.to_string(),
    };
    let mut blocks: Vec<String> = turns.iter().map(|(role, text)| format!("[{}]\n{text}", label(role))).collect();
    blocks.push("[Instruction]\nContinue the conversation above and reply as the Assistant to the last User message. Output only the reply.".into());
    (blocks.join("\n\n"), images)
}
