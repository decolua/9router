// Flat prompt builders for the stateless Gemini web UI (port of gemini-web.js prompt helpers).
use serde_json::Value;

fn content_of(message: &Value) -> Option<&str> {
    message.get("content").and_then(Value::as_str)
}

fn role_of(message: &Value) -> Option<&str> {
    message.get("role").and_then(Value::as_str)
}

pub(crate) fn build_gemini_prompt(messages: &[Value]) -> String {
    let mut text_messages: Vec<&Value> = Vec::new();
    for message in messages {
        if content_of(message).is_some_and(|content| !content.trim().is_empty()) {
            text_messages.push(message);
        }
    }
    let mut last_user_index: Option<usize> = None;
    for (index, message) in text_messages.iter().enumerate() {
        if role_of(message) == Some("user") {
            last_user_index = Some(index);
        }
    }
    let last_user_content = last_user_index
        .and_then(|index| content_of(text_messages[index]))
        .unwrap_or("")
        .to_string();

    let mut prior_turns: Vec<&Value> = Vec::new();
    if let Some(last) = last_user_index {
        for (index, message) in text_messages.iter().enumerate() {
            if index < last && matches!(role_of(message), Some("user" | "assistant")) {
                prior_turns.push(*message);
            }
        }
    }

    let mut system_parts: Vec<&str> = Vec::new();
    for &message in &text_messages {
        if role_of(message) == Some("system")
            && let Some(content) = content_of(message)
        {
            system_parts.push(content);
        }
    }
    let system_text = system_parts.join("\n\n");

    if prior_turns.is_empty() && system_text.is_empty() {
        return last_user_content;
    }
    if prior_turns.is_empty() {
        return format!("System:\n{system_text}\n\n{last_user_content}");
    }

    let mut history_lines = Vec::new();
    for &message in &prior_turns {
        let label = if role_of(message) == Some("assistant") { "Assistant" } else { "User" };
        history_lines.push(format!("{label}: {}", content_of(message).unwrap_or("")));
    }
    let mut parts = Vec::new();
    if !system_text.is_empty() {
        parts.push(format!("System:\n{system_text}"));
    }
    parts.push(format!("Previous conversation:\n{}", history_lines.join("\n\n")));
    parts.push(format!("Current user message:\n{last_user_content}"));
    parts.join("\n\n")
}

#[allow(dead_code)]
pub(crate) fn build_gemini_tool_prompt(effective_messages: &[Value]) -> String {
    let mut tool_parts: Vec<&str> = Vec::new();
    for message in effective_messages {
        if role_of(message) == Some("system")
            && let Some(content) = content_of(message)
        {
            tool_parts.push(content);
        }
    }
    let tool_prompt = tool_parts.join("\n\n");
    let mut last_user_index: Option<usize> = None;
    for (index, message) in effective_messages.iter().enumerate() {
        if role_of(message) == Some("user") {
            last_user_index = Some(index);
        }
    }
    let user_text = last_user_index
        .and_then(|index| content_of(&effective_messages[index]))
        .unwrap_or("")
        .to_string();

    let mut prior: Vec<String> = Vec::new();
    for (index, message) in effective_messages.iter().enumerate() {
        if Some(index) == last_user_index {
            continue;
        }
        if let Some(content) = content_of(message)
            && !content.trim().is_empty()
        {
            match role_of(message) {
                Some("user") => prior.push(format!("User: {content}")),
                Some("assistant") => prior.push(format!("Assistant: {content}")),
                Some("tool") => {
                    let id = message.get("tool_call_id").and_then(Value::as_str).unwrap_or("");
                    if id.is_empty() {
                        prior.push(format!("Tool result: {content}"));
                    } else {
                        prior.push(format!("Tool result [{id}]: {content}"));
                    }
                }
                _ => {}
            }
        }
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let function = call.get("function");
                let name = function
                    .and_then(|f| f.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let args = function
                    .and_then(|f| f.get("arguments"))
                    .and_then(Value::as_str)
                    .unwrap_or("{}");
                let id = call
                    .get("id")
                    .and_then(Value::as_str)
                    .map(|id| format!(" [{id}]"))
                    .unwrap_or_default();
                prior.push(format!("Assistant requested tool{id}: {name}({args})"));
            }
        }
    }

    if prior.is_empty() {
        return if tool_prompt.is_empty() {
            user_text
        } else {
            format!("{tool_prompt}\n\n{user_text}")
        };
    }
    let mut parts = Vec::new();
    if !tool_prompt.is_empty() {
        parts.push(tool_prompt);
    }
    parts.push(format!("Previous conversation:\n{}", prior.join("\n\n")));
    parts.push(format!("Current user message:\n{user_text}"));
    parts.join("\n\n")
}
