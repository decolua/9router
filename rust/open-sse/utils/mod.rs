pub(crate) mod claude_cloaking;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

const BUFFER_TOKENS: u64 = 2000;
const CHARS_PER_TOKEN: usize = 4;

pub fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

pub fn reasoning_text(delta: &Value) -> String {
    for key in ["reasoning_content", "reasoning"] {
        if let Some(text) = delta[key].as_str().filter(|s| !s.is_empty()) {
            return text.to_owned();
        }
    }
    if let Some(parts) = delta["reasoning_details"].as_array() {
        return parts.iter().filter_map(|p| p.as_str().or(p["text"].as_str()).or(p["content"].as_str())).collect();
    }
    let mut text = String::new();
    for part in delta["content"].as_array().into_iter().flatten().filter(|p| p["type"] == "thinking") {
        let thinking = &part["thinking"];
        if let Some(parts) = thinking.as_array() {
            for item in parts { text.push_str(item["text"].as_str().or(item.as_str()).unwrap_or_default()); }
        } else if let Some(s) = thinking.as_str() { text.push_str(s); }
    }
    text
}

pub fn valid_usage(usage: &Value) -> bool {
    ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens", "promptTokenCount", "candidatesTokenCount"]
        .iter().any(|&k| usage[k].as_u64().unwrap_or_default() > 0)
}

pub fn buffered_usage(mut usage: Value) -> Value {
    let Some(fields) = usage.as_object_mut() else { return usage };
    fields.retain(|key, _| matches!(key.as_str(), "prompt_tokens" | "completion_tokens" | "total_tokens" | "estimated" | "cached_tokens" | "reasoning_tokens" | "prompt_tokens_details" | "completion_tokens_details"));
    for key in ["prompt_tokens", "total_tokens"] {
        if let Some(n) = usage[key].as_u64() { usage[key] = n.saturating_add(BUFFER_TOKENS).into(); }
    }
    if usage.get("total_tokens").is_none() {
        if let (Some(p), Some(c)) = (usage["prompt_tokens"].as_u64(), usage["completion_tokens"].as_u64()) {
            usage["total_tokens"] = p.saturating_add(c).into();
        }
    }
    usage
}

pub fn input_tokens(body: &Value) -> usize {
    if body.is_object() { body.to_string().encode_utf16().count().div_ceil(CHARS_PER_TOKEN) } else { 0 }
}

pub fn estimate_usage(input: usize, chars: usize) -> Value {
    let output = (chars / CHARS_PER_TOKEN).max(usize::from(chars > 0));
    buffered_usage(json!({"prompt_tokens":input,"completion_tokens":output,"estimated":true}))
}

pub fn normalize_envelope(value: &mut Value, streaming: bool) {
    let Some(obj) = value.as_object_mut() else { return; };
    obj.remove("prompt_filter_results");
    if streaming && !obj.contains_key("choices") { return; }
    if value["object"].as_str().unwrap_or_default().is_empty() {
        value["object"] = if streaming { "chat.completion.chunk" } else { "chat.completion" }.into();
    }
    if value["created"].as_u64().unwrap_or_default() == 0 { value["created"] = ((now_ms()/1000) as u64).into(); }
    for choice in value.get_mut("choices").and_then(Value::as_array_mut).into_iter().flatten() {
        if let Some(obj) = choice.as_object_mut() { obj.remove("content_filter_results"); }
    }
}
