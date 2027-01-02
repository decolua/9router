// Pure clean-room adapter logic (port of chatgpt-web/adapter.js request preparation).
use super::attachments::{self, AttachmentSource};
use super::tools::prepare_tool_messages;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const MAX_PROMPT_BYTES: usize = 4 * 1024 * 1024;

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_display(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(js_display).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum ModelSelection {
    Free { think_enabled: bool },
    Picker { model_label: &'static str, effort_index: u8 },
}

pub(super) struct PreparedRequestPrompt {
    pub prompt: String,
    pub has_tools: bool,
    pub requested_tools: Option<Value>,
    pub nonce: Option<String>,
}

pub(super) struct PreparedBrowserRequest {
    pub prompt: String,
    pub selection: ModelSelection,
    pub attachments: Vec<AttachmentSource>,
    pub has_tools: bool,
    pub requested_tools: Option<Value>,
    pub nonce: Option<String>,
}

fn content_text(value: Option<&Value>) -> Result<String, String> {
    let Some(value) = value else {
        return Ok(String::new());
    };
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) => Ok(text.clone()),
        Value::Array(parts) => {
            let mut output = String::new();
            for part in parts {
                if part.is_object()
                    && matches!(part["type"].as_str(), Some("text" | "input_text"))
                    && let Some(text) = part["text"].as_str()
                {
                    output.push_str(text);
                    continue;
                }
                if attachments::is_attachment_content_part(part) {
                    continue;
                }
                return Err("ChatGPT Web clean-room adapter received unsupported content".into());
            }
            Ok(output)
        }
        _ => Err("ChatGPT Web clean-room adapter supports text content only".into()),
    }
}

fn flatten_messages(messages: &[Value]) -> Result<Vec<String>, String> {
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut system_lines = Vec::new();
    let mut lines = Vec::new();
    let mut saw_tool_activity = false;

    for value in messages {
        if !value.is_object() || !value["role"].is_string() {
            return Err("ChatGPT Web clean-room adapter received an invalid message".into());
        }
        let role = value["role"].as_str().unwrap_or_default();
        let text = content_text(value.get("content"))?;
        let text = text.trim();

        match role {
            "system" | "developer" => {
                if !text.is_empty() {
                    system_lines.push(text.to_string());
                }
            }
            "user" => {
                if !text.is_empty() {
                    lines.push(format!("User:\n{text}"));
                }
            }
            "assistant" => {
                let mut parts = Vec::new();
                if !text.is_empty() {
                    parts.push(text.to_string());
                }
                if let Some(calls) = value.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let name = call["function"]["name"].as_str().unwrap_or("");
                        let raw_args = call["function"].get("arguments");
                        let args = match raw_args {
                            Some(Value::String(raw)) if !raw.is_empty() => raw.clone(),
                            Some(Value::Null) | None => "{}".to_string(),
                            Some(other) => other.to_string(),
                        };
                        if let Some(id) = call["id"].as_str().filter(|id| !id.is_empty()) {
                            call_names.insert(id.to_string(), name.to_string());
                        }
                        let name_json = Value::String(name.to_string()).to_string();
                        parts.push(format!("<tool>{{\"name\": {name_json}, \"arguments\": {args}}}</tool>"));
                        saw_tool_activity = true;
                    }
                }
                if !parts.is_empty() {
                    lines.push(format!("Assistant:\n{}", parts.join("\n")));
                }
            }
            "tool" => {
                let mapped = value["tool_call_id"]
                    .as_str()
                    .and_then(|id| call_names.get(id))
                    .filter(|name| !name.is_empty());
                let name = mapped
                    .cloned()
                    .or_else(|| {
                        value
                            .get("name")
                            .filter(|name| js_truthy(name))
                            .map(js_display)
                    })
                    .unwrap_or_else(|| "tool".to_string());
                let body = if text.is_empty() { "(no output)" } else { text };
                lines.push(format!("Tool result ({name}): {body}"));
                saw_tool_activity = true;
            }
            _ => {
                return Err(format!(
                    "ChatGPT Web clean-room adapter does not support the \"{role}\" role"
                ));
            }
        }
    }
    if saw_tool_activity {
        lines.push(
            "Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded; perform the next step or give the final answer."
                .to_string(),
        );
    }
    system_lines.extend(lines);
    Ok(system_lines)
}

pub(super) fn build_prompt(body: &Value) -> Result<PreparedRequestPrompt, String> {
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .filter(|messages| !messages.is_empty())
        .ok_or_else(|| "ChatGPT Web clean-room adapter requires messages".to_string())?;
    let only = &messages[0];
    let tools_present = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    let is_plain_turn = messages.len() == 1
        && only.is_object()
        && only["role"].as_str() == Some("user")
        && !tools_present;

    let (prompt, has_tools, requested_tools, nonce) = if is_plain_turn {
        (content_text(only.get("content"))?, false, None, None)
    } else {
        let prepared = prepare_tool_messages(body, messages);
        let prompt = flatten_messages(&prepared.effective_messages)?.join("\n\n");
        let requested = prepared.has_tools.then(|| prepared.requested_tools.clone());
        (prompt, prepared.has_tools, requested, prepared.nonce)
    };
    if prompt.trim().is_empty() {
        return Err("ChatGPT Web clean-room adapter requires non-empty text".into());
    }
    if prompt.len() > MAX_PROMPT_BYTES {
        return Err("ChatGPT Web clean-room adapter prompt is too large".into());
    }
    Ok(PreparedRequestPrompt {
        prompt,
        has_tools,
        requested_tools,
        nonce,
    })
}

fn reasoning_effort(body: &Value) -> Option<String> {
    if let Some(effort) = body["reasoning_effort"].as_str() {
        return Some(effort.to_lowercase());
    }
    let reasoning = body.get("reasoning").filter(|value| value.is_object());
    if let Some(effort) = reasoning.and_then(|value| value.get("effort")).and_then(Value::as_str) {
        return Some(effort.to_lowercase());
    }
    None
}

fn effort_index(effort: Option<&str>) -> Result<u8, String> {
    match effort {
        None | Some("medium") => Ok(1),
        Some("none" | "off" | "minimal" | "low") => Ok(0),
        Some("high") => Ok(2),
        Some("xhigh" | "max") => Ok(3),
        Some(other) => Err(format!(
            "ChatGPT Web clean-room adapter does not support reasoning effort {other}"
        )),
    }
}

fn normalized_model(model: &str) -> String {
    let normalized = model.trim().to_lowercase();
    let normalized = normalized.strip_prefix("chatgpt-web/").unwrap_or(&normalized);
    let normalized = normalized.strip_prefix("cgpt-web/").unwrap_or(normalized);
    normalized.replace('.', "-")
}

pub(super) fn resolve_selection(model: &str, body: &Value) -> Result<ModelSelection, String> {
    let normalized = normalized_model(model);
    let picker = |label: &'static str, effort: u8| -> Result<ModelSelection, String> {
        Ok(ModelSelection::Picker {
            model_label: label,
            effort_index: effort,
        })
    };
    match normalized.as_str() {
        "gpt-5-6-luna-free" => Ok(ModelSelection::Free { think_enabled: false }),
        "gpt-5-6-luna-free-thinking" => Ok(ModelSelection::Free { think_enabled: true }),
        "gpt-5-6-pro" => picker("GPT-5.6 Sol", 4),
        "gpt-5-6-instant" | "gpt-5-6" => picker("GPT-5.6 Sol", 0),
        "gpt-5-6-thinking" | "gpt-5-6-sol" => {
            picker("GPT-5.6 Sol", effort_index(reasoning_effort(body).as_deref())?)
        }
        "gpt-5-5-pro" => picker("GPT-5.5", 4),
        "gpt-5-5-instant" => picker("GPT-5.5", 0),
        "gpt-5-5" | "gpt-5-5-thinking" => {
            picker("GPT-5.5", effort_index(reasoning_effort(body).as_deref())?)
        }
        _ => Err(format!(
            "ChatGPT Web clean-room adapter received an unsupported model: {model}"
        )),
    }
}

#[allow(dead_code)]
pub(super) fn direct_model(selection: &ModelSelection) -> (String, bool) {
    match selection {
        ModelSelection::Free { think_enabled } => ("auto".to_string(), *think_enabled),
        ModelSelection::Picker {
            model_label,
            effort_index,
        } => {
            let base = if *model_label == "GPT-5.6 Sol" { "gpt-5-6" } else { "gpt-5-5" };
            if *effort_index == 4 {
                (format!("{base}-pro"), false)
            } else {
                (base.to_string(), *effort_index > 0)
            }
        }
    }
}

fn plugin_hint_valid(hint: &str) -> bool {
    let Some(rest) = hint.strip_prefix("plugin:") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[allow(dead_code)]
pub(super) fn resolve_plugin_hints(value: Option<&Value>) -> Vec<String> {
    let raw: Vec<String> = match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().unwrap_or("").trim().to_string())
            .collect(),
        Some(Value::String(text)) => text
            .split(|ch| ch == ',' || ch == '\n')
            .map(|part| part.trim().to_string())
            .collect(),
        _ => Vec::new(),
    };
    let mut seen = HashSet::new();
    let mut hints = Vec::new();
    for hint in raw {
        if !plugin_hint_valid(&hint) || !seen.insert(hint.clone()) {
            continue;
        }
        hints.push(hint);
    }
    hints
}

pub(super) fn prepare_browser_request(
    model: &str,
    body: &Value,
) -> Result<PreparedBrowserRequest, String> {
    if !body.is_object() {
        return Err("ChatGPT Web clean-room adapter requires an object body".into());
    }
    let prepared = build_prompt(body)?;
    let attachments = attachments::extract_attachment_sources(&body["messages"])?;
    let selection = resolve_selection(model, body)?;
    Ok(PreparedBrowserRequest {
        prompt: prepared.prompt,
        selection,
        attachments,
        has_tools: prepared.has_tools,
        requested_tools: prepared.requested_tools,
        nonce: prepared.nonce,
    })
}
