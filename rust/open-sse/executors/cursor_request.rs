use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn string<'a>(value: &'a Value, fallback: &'a str) -> &'a str {
    value.as_str().filter(|s| !s.is_empty()).unwrap_or(fallback)
}

fn text(content: &Value, separator: &str) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    items(content)
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join(separator)
}

fn text_part(part: &Value) -> bool {
    part.is_null() || part.is_string() || part == false || part == 0 || part["type"] == "text"
}

pub(crate) fn is_agent_capable_request(body: &Value) -> bool {
    let messages = items(&body["messages"]);
    !messages.is_empty()
        && messages.iter().all(|message| {
            items(&message["tool_results"]).is_empty()
                && items(&message["images"]).is_empty()
                && match &message["content"] {
                    Value::Null | Value::String(_) => true,
                    Value::Array(parts) => parts.iter().all(text_part),
                    _ => false,
                }
        })
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn result_block(name: &str, id: &str, content: &Value) -> String {
    let mut result = text(content, "");
    result.retain(|c| !c.is_ascii_control() || matches!(c, '\n' | '\r' | '\t'));
    format!(
        "<tool_result>\n<tool_name>{}</tool_name>\n<tool_call_id>{}</tool_call_id>\n<result>{}</result>\n</tool_result>",
        escape_xml(name),
        escape_xml(id),
        escape_xml(&result)
    )
}

fn short_id(id: &str) -> &str {
    id.split_once('\n').map_or(id, |(first, _)| first)
}

fn tool_names(messages: &[Value]) -> HashMap<&str, &str> {
    let mut names = HashMap::new();
    for msg in messages.iter().filter(|msg| msg["role"] == "assistant") {
        let calls = items(&msg["tool_calls"])
            .iter()
            .map(|call| (&call["id"], &call["function"]["name"]));
        let uses = items(&msg["content"])
            .iter()
            .filter(|part| part["type"] == "tool_use")
            .map(|part| (&part["id"], &part["name"]));
        for (id, name) in calls.chain(uses) {
            let id = string(id, "");
            let name = string(name, "tool");
            if !id.is_empty() {
                names.insert(id, name);
                if !short_id(id).is_empty() {
                    names.insert(short_id(id), name);
                }
            }
        }
    }
    names
}

fn assistant_calls(msg: &Value) -> Vec<Value> {
    let mut calls = items(&msg["tool_calls"]).to_vec();
    if !calls.is_empty() {
        for call in &mut calls {
            if let Some(fields) = call.as_object_mut() {
                fields.remove("index");
            }
        }
        return calls;
    }
    items(&msg["content"])
        .iter()
        .filter(|part| part["type"] == "tool_use" && !string(&part["id"], "").is_empty())
        .map(|part| {
            let input = &part["input"];
            let arguments = if input.is_null() {
                "{}".to_owned()
            } else {
                input.to_string()
            };
            json!({"id":part["id"], "type":"function", "function":{
                "name":string(&part["name"], "tool"), "arguments":arguments
            }})
        })
        .collect()
}

// Keep non-text parts in order, including images nested inside tool results.
fn append_media(parts: &mut Vec<Value>, content: &Value) {
    if content.is_object() {
        parts.push(content.clone());
    } else {
        parts.extend(items(content).iter().filter(|p| !text_part(p)).cloned());
    }
}

fn user_content(content: &Value, names: &HashMap<&str, &str>) -> Value {
    let mut parts = Vec::new();
    for block in items(content) {
        if block["type"] == "tool_result" {
            let id = string(&block["tool_use_id"], "");
            let name = names.get(id).or_else(|| names.get(short_id(id)));
            let result = result_block(name.copied().unwrap_or("tool"), id, &block["content"]);
            parts.push(json!({"type":"text", "text":result}));
            append_media(&mut parts, &block["content"]);
        } else if !text_part(block) || !string(block, string(&block["text"], "")).is_empty() {
            parts.push(block.clone());
        }
    }
    if parts.iter().all(text_part) {
        Value::String(text(&Value::Array(parts), "\n"))
    } else {
        Value::Array(parts)
    }
}

pub(crate) fn convert_messages(messages: &[Value]) -> Vec<Value> {
    let names = tool_names(messages);
    let mut output = Vec::with_capacity(messages.len());
    for msg in messages {
        let source = &msg["content"];
        let assistant = msg["role"] == "assistant";
        let mut content = match msg["role"].as_str() {
            Some("system") => {
                output.push(json!({
                    "role": "user",
                    "content": format!("[System Instructions]\n{}", text(source, ""))
                }));
                continue;
            }
            Some("tool") => {
                let id = string(&msg["tool_call_id"], "");
                let name = string(&msg["name"], names.get(id).copied().unwrap_or("tool"));
                Value::String(result_block(name, id, source))
            }
            Some("user") if source.is_array() => user_content(source, &names),
            Some("user" | "assistant") => Value::String(text(source, "")),
            _ => continue,
        };
        if !content.is_array() && !(msg["role"] == "user" && source.is_array()) {
            let mut media = Vec::new();
            append_media(&mut media, source);
            if assistant {
                media.retain(|part| part["type"] != "tool_use");
            }
            if !media.is_empty() {
                if content != "" {
                    media.insert(0, json!({"type":"text", "text":content}));
                }
                content = Value::Array(media);
            }
        }
        let role = if assistant { "assistant" } else { "user" };
        let mut entry = json!({"role":role});
        if assistant {
            let calls = assistant_calls(msg);
            if !calls.is_empty() {
                entry["tool_calls"] = Value::Array(calls);
            }
        }
        for key in ["tool_results", "images"] {
            if !items(&msg[key]).is_empty() {
                entry[key] = msg[key].clone();
            }
        }
        if content != ""
            || entry.get("tool_calls").is_some()
            || entry.get("tool_results").is_some()
            || entry.get("images").is_some()
        {
            entry["content"] = content;
            output.push(entry);
        }
    }
    normalize_messages(&output)
}

fn result_ids(message: &Value) -> HashSet<&str> {
    items(&message["tool_results"])
        .iter()
        .filter_map(|result| result["tool_call_id"].as_str())
        .collect()
}

pub(crate) fn normalize_messages(messages: &[Value]) -> Vec<Value> {
    let mut output = Vec::with_capacity(messages.len());
    for (i, message) in messages.iter().enumerate() {
        let mut entry = message.clone();
        if message["role"] != "assistant"
            || items(&message["tool_calls"]).is_empty()
            || items(&message["tool_results"]).is_empty()
        {
            output.push(entry);
            continue;
        }
        let results = entry["tool_results"].take();
        entry["tool_results"] = json!([]);
        output.push(entry);
        let ids = result_ids(message);
        let duplicate = messages.get(i + 1).is_some_and(|next| {
            next["role"] == "assistant" && !ids.is_empty() && ids == result_ids(next)
        });
        if !duplicate {
            output.push(json!({"role":"assistant", "content":"", "tool_results":results}));
        }
    }
    output
}

pub(crate) fn agent_conversation(messages: &[Value]) -> (String, Vec<(bool, String)>) {
    let mut system = Vec::new();
    let mut chat = Vec::new();
    for msg in messages {
        if msg["role"] == "system" {
            let prompt = text(&msg["content"], "\n");
            if !prompt.is_empty() {
                system.push(prompt);
            }
        } else {
            chat.push(msg);
        }
    }
    let current = chat
        .iter()
        .rposition(|msg| msg["role"] == "user")
        .unwrap_or_else(|| chat.len().saturating_sub(1));
    let prompt = chat
        .get(current)
        .map(|msg| text(&msg["content"], "\n"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Continue.".to_owned());
    system.push(prompt);
    let mut history = Vec::new();
    for msg in &chat[..current] {
        let assistant = msg["role"] == "assistant";
        let mut lines = vec![text(&msg["content"], "\n")];
        if assistant {
            for call in items(&msg["tool_calls"]) {
                lines.push(format!(
                    "[tool_call id={} name={} args={}]",
                    string(&call["id"], ""),
                    string(&call["function"]["name"], "tool"),
                    string(&call["function"]["arguments"], "{}")
                ));
            }
        } else if msg["role"] == "tool" {
            lines.push(format!(
                "[tool_result id={}]",
                string(&msg["tool_call_id"], "")
            ));
        }
        lines.retain(|line| !line.is_empty());
        if !lines.is_empty() {
            history.push((assistant, lines.join("\n")));
        }
    }
    (system.join("\n\n"), history)
}
