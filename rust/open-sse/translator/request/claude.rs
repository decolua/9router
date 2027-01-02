use super::openai_to_claude::{hoist_images, signature};
use serde_json::{Value, json};

// Mirrors the Claude request preparation of the JS engine.
const LIMIT: usize = 4;
const THINKING_BUDGET: u64 = 10_000;
const DEFAULT_MAX_TOKENS: u64 = 64_000;
const PLACEHOLDER_TURN: &str = "Continue.";

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn truthy(v: &Value) -> bool {
    !matches!(v, Value::Null | Value::Bool(false)) && v != "" && v != 0
}

fn is_thinking(b: &Value) -> bool {
    matches!(text(&b["type"]), "thinking" | "redacted_thinking")
}

fn blank(v: &Value) -> bool {
    text(v).trim().is_empty()
}

fn keepable(b: &Value) -> bool {
    let redacted = b["type"] == "redacted_thinking";
    let value = text(&b[if redacted { "data" } else { "signature" }]);
    !value.is_empty() && (redacted || signature::valid(value))
}

fn contentful(b: &Value) -> bool {
    match text(&b["type"]) {
        "text" => !blank(&b["text"]),
        "tool_use" | "tool_result" | "image" | "document" | "container_upload" => true,
        _ => false,
    }
}

fn valid_content(msg: &Value) -> bool {
    match &msg["content"] {
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(parts) => parts.iter().any(contentful),
        v => contentful(v),
    }
}

fn drop_cache(v: &mut Value) {
    if let Some(fields) = v.as_object_mut() {
        fields.shift_remove("cache_control");
    }
}

fn wrap_bare_content(msg: &mut Value) {
    if let Some(content) = msg.get_mut("content")
        && content.is_object()
    {
        drop_cache(content);
        *content = Value::Array(vec![content.take()]);
    }
}

fn last_cacheable_tool(tools: &[Value]) -> Option<usize> {
    tools.iter().rposition(|t| t["defer_loading"] != true)
}

fn as_blocks(content: Value) -> Vec<Value> {
    match content {
        Value::Array(parts) => parts,
        v => vec![json!({"type":"text","text":v})],
    }
}

fn fix_tool_ordering(mut messages: Vec<Value>) -> Vec<Value> {
    if messages.len() <= 1 {
        return messages;
    }
    for msg in &mut messages {
        if msg["role"] != "assistant" {
            continue;
        }
        if let Some(parts) = msg["content"].as_array_mut()
            && parts.iter().any(|b| b["type"] == "tool_use")
        {
            let mut seen = false;
            parts.retain(|b| {
                seen |= b["type"] == "tool_use";
                b["type"] == "tool_use" || is_thinking(b) || !seen
            });
        }
    }
    let mut merged: Vec<Value> = Vec::new();
    for mut msg in messages {
        let content = msg.get_mut("content").map(Value::take).unwrap_or_default();
        if let Some(last) = merged.last_mut()
            && last["role"] == msg["role"]
        {
            let mut all = as_blocks(last["content"].take());
            all.extend(as_blocks(content));
            let (mut results, others): (Vec<_>, Vec<_>) =
                all.into_iter().partition(|b| b["type"] == "tool_result");
            results.extend(others);
            last["content"] = Value::Array(results);
        } else {
            merged.push(json!({"role":msg["role"],"content":as_blocks(content)}));
        }
    }
    merged
}

fn ensure_user_turn(messages: &mut Vec<Value>, prefill: bool) {
    if !prefill && messages.last().is_some_and(|m| m["role"] == "assistant") {
        messages.push(json!({"role":"user","content":[{"type":"text","text":PLACEHOLDER_TURN}]}));
    }
}

fn mark_last_block(msg: &mut Value) -> bool {
    let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) else { return false };
    let Some(block) = parts.iter_mut().rev().find(|b| b.is_object() && !is_thinking(b)) else { return false };
    block["cache_control"] = json!({"type":"ephemeral"});
    true
}

fn marker_count(body: &Value) -> usize {
    let marked = |v: &Value| v.as_array().map_or(0, |a| a.iter().filter(|b| truthy(&b["cache_control"])).count());
    marked(&body["system"]) + marked(&body["tools"])
        + body["messages"].as_array().into_iter().flatten()
            .map(|m| marked(&m["content"]) + usize::from(truthy(&m["content"]["cache_control"])))
            .sum::<usize>()
}

fn mark_final_tool_results(body: &mut Value) {
    let eligible = body["messages"].as_array().and_then(|m| m.last()).is_some_and(|last| {
        last["role"] == "user" && last["content"].as_array().is_some_and(|parts| {
            parts.iter().any(|b| b["type"] == "tool_result")
                && !parts.iter().any(|b| truthy(&b["cache_control"]))
        })
    });
    if eligible
        && marker_count(body) < LIMIT
        && let Some(last) = body["messages"].as_array_mut().and_then(|m| m.last_mut())
    {
        mark_last_block(last);
    }
}

/// Final cleanup for every translated request bound for a Claude-format endpoint.
pub fn prepare_claude_request(
    body: &mut Value,
    provider: &str,
    max_output: Option<u64>,
    client_prefill: bool,
) {
    if !body.is_object() {
        return;
    }
    let model = text(&body["model"]).to_ascii_lowercase();
    let claude = provider == "claude";
    let compatible = provider.starts_with("anthropic-compatible");
    let anthropic_serving = claude || provider.starts_with("anthropic-compatible-");
    let policy_native = claude || provider == "anthropic";
    let text_only = super::openai_to_claude::text_only(provider, text(&body["model"]));
    if matches!(provider, "minimax" | "minimax-cn")
        && !model.contains("minimax-m4")
        && let Some(fields) = body.as_object_mut()
    {
        fields.shift_remove("output_config");
    }
    if !anthropic_serving && let Some(fields) = body.as_object_mut() {
        fields.shift_remove("context_management");
    }
    if (claude || compatible) && let Some(obj) = body.as_object_mut() {
        obj.remove("top_k");
        if obj.get("top_p").is_some() {
            let thinking = matches!(obj.get("thinking").and_then(|t| t.get("type")).and_then(Value::as_str), Some("enabled" | "adaptive"));
            let low = !matches!(obj.get("top_p"), Some(Value::Number(_)))
                || obj.get("top_p").and_then(Value::as_f64).is_some_and(|v| v < 0.95);
            if (thinking && low) || obj.get("temperature").is_some() {
                obj.remove("top_p");
            }
        }
    }
    let sonnet_55 = model.contains("sonnet-5-5") || model.contains("sonnet-5.5");
    if sonnet_55 && body["thinking"]["type"] == "disabled" {
        body["thinking"] = json!({"type":"between_tools"});
        if matches!(text(&body["output_config"]["effort"]), "xhigh" | "max") {
            body["output_config"]["effort"] = "high".into();
        }
    }
    let no_forced_tool = sonnet_55 || ["opus-5-5", "opus-5.5", "opus-5-6", "sonnet-5-6"].iter().any(|m| model.contains(m));
    if no_forced_tool && matches!(text(&body["tool_choice"]["type"]), "any" | "tool") {
        let parallel = body["tool_choice"].get("disable_parallel_tool_use").cloned();
        body["tool_choice"] = json!({"type":"auto"});
        if let Some(value) = parallel {
            body["tool_choice"]["disable_parallel_tool_use"] = value;
        }
    }
    if let Some(mut max) = body["max_tokens"].as_u64().filter(|&n| n > 0) {
        let ceiling = max_output.filter(|&n| n > 0).unwrap_or(DEFAULT_MAX_TOKENS);
        if max > ceiling {
            max = ceiling;
            body["max_tokens"] = max.into();
        }
        if body["thinking"]["type"] == "enabled"
            && let Some(budget) = body["thinking"]["budget_tokens"].as_u64().filter(|&b| b > 0 && b >= max)
        {
            max = budget.saturating_add(1024).min(ceiling);
            body["max_tokens"] = max.into();
            if budget >= max {
                body["thinking"]["budget_tokens"] = max.saturating_sub(1024).max(1024).into();
            }
        }
    }
    if let Some(blocks) = body.get_mut("system").and_then(Value::as_array_mut) {
        let len = blocks.len();
        for (i, block) in blocks.iter_mut().enumerate() {
            drop_cache(block);
            if i + 1 == len && block.is_object() {
                block["cache_control"] = json!({"type":"ephemeral","ttl":"1h"});
            }
        }
    }
    if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
        let prefill = messages.last().is_some_and(|m| m["role"] == "assistant") && client_prefill;
        let len = messages.len();
        let mut kept = Vec::with_capacity(len);
        for (i, mut msg) in std::mem::take(messages).into_iter().enumerate() {
            wrap_bare_content(&mut msg);
            if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
                parts.iter_mut().for_each(drop_cache);
            }
            if (i + 1 == len && msg["role"] == "assistant") || valid_content(&msg) {
                kept.push(msg);
            }
        }
        *messages = fix_tool_ordering(kept);
        ensure_user_turn(messages, prefill);
        let mut anchored = false;
        for msg in messages.iter_mut().rev() {
            if msg["role"] != "assistant" {
                continue;
            }
            let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) else { continue };
            if !anchored && !parts.is_empty() {
                // Client blocks may be bare strings, which cannot carry a marker.
                if let Some(block) = parts.iter_mut().rev().find(|b| !is_thinking(b)).filter(|b| b.is_object()) {
                    block["cache_control"] = json!({"type":"ephemeral"});
                }
                anchored = true;
            }
            if policy_native || text_only || compatible {
                parts.retain(|b| {
                    if !is_thinking(b) {
                        return true;
                    }
                    let valid = keepable(b);
                    !(policy_native && !valid)
                        && !(blank(&b["thinking"]) && (!valid || text_only))
                });
            }
        }
    }
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        if !claude {
            // DeepSeek's Claude endpoint only accepts its own web search tool types.
            let allowed: Option<&[&str]> = (provider == "deepseek")
                .then_some(&["web_search_20250305", "web_search_20260209"]);
            tools.retain(|t| {
                let kind = text(&t["type"]);
                kind.is_empty() || kind == "function" || allowed.is_some_and(|a| a.contains(&kind))
            });
            for tool in tools.iter_mut() {
                if tool["function"].is_object() {
                    let f = &tool["function"];
                    let mut next = json!({});
                    for (key, from) in [("name", "name"), ("description", "description"), ("input_schema", "parameters")] {
                        if let Some(v) = f.get(from) {
                            next[key] = v.clone();
                        }
                    }
                    *tool = next;
                } else if allowed.is_none() && let Some(fields) = tool.as_object_mut() {
                    fields.shift_remove("type");
                }
            }
        }
        let last = last_cacheable_tool(tools);
        for (i, tool) in tools.iter_mut().enumerate() {
            drop_cache(tool);
            if Some(i) == last && tool.is_object() {
                tool["cache_control"] = json!({"type":"ephemeral","ttl":"1h"});
            }
        }
        if tools.is_empty()
            && let Some(fields) = body.as_object_mut()
        {
            fields.shift_remove("tools");
            fields.shift_remove("tool_choice");
        }
    }
    if !claude
        && !compatible
        && let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut)
    {
        for msg in messages.iter_mut().filter(|m| m["role"] == "user") {
            if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
                hoist_images(parts);
            }
        }
    }
    mark_final_tool_results(body);
}

// Haiku below 5 rejects adaptive thinking and output effort.
fn adaptive_unsupported(model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    let Some(at) = model.find("haiku") else { return false };
    let separator = |c: char| matches!(c, '-' | '.' | '_');
    let digits = |s: &str| s.chars().take_while(char::is_ascii_digit).collect::<String>();
    let after = &model[at + 5..];
    let after = after.strip_prefix(separator).unwrap_or(after);
    let version = digits(after).parse::<u32>().ok().or_else(|| {
        let before = model[..at].strip_suffix(separator).unwrap_or(&model[..at]);
        // Model ids may hold multi-byte characters, so step by the matched width.
        let start = before.char_indices().rfind(|&(_, c)| !(c.is_ascii_digit() || separator(c)))
            .map_or(0, |(i, c)| i + c.len_utf8());
        before[start..].split(separator).find(|s| !s.is_empty())?.parse().ok()
    });
    version.is_none_or(|v| v < 5)
}

fn mid_conversation_system(body: &Value, model: &str) -> bool {
    let has_system = body["system"].as_str().is_some_and(|s| !s.trim().is_empty())
        || body["system"].as_array().is_some_and(|a| !a.is_empty());
    let messages = body["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let user_before = messages.iter().position(|m| m["role"] == "system")
        .is_some_and(|at| messages[..at].iter().any(|m| m["role"] == "user"));
    has_system
        && body["tools"].as_array().is_some_and(|t| !t.is_empty())
        && user_before
        && ["claude-opus", "claude-fable", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-haiku-5-5"]
            .iter().any(|p| model.starts_with(p))
}

/// Keeps a native Claude client body within what the Messages API accepts.
pub fn normalize_claude_passthrough(body: &mut Value, model: &str, provider: &str) {
    if !body.is_object() {
        return;
    }
    let keep_system = provider == "claude" && mid_conversation_system(body, model);
    if adaptive_unsupported(model) {
        if body["thinking"]["type"] == "adaptive" {
            body["thinking"] = json!({"type":"enabled","budget_tokens":THINKING_BUDGET});
        }
        if !body["output_config"]["effort"].is_null()
            && let Some(config) = body["output_config"].as_object_mut()
        {
            config.shift_remove("effort");
            if config.is_empty()
                && let Some(fields) = body.as_object_mut()
            {
                fields.shift_remove("output_config");
            }
        }
    }
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    let prefill = messages.last().is_some_and(|m| m["role"] == "assistant");
    messages.iter_mut().for_each(wrap_bare_content);
    if !keep_system {
        let mut folded: Vec<Value> = Vec::new();
        for msg in std::mem::take(messages) {
            if msg["role"] != "system" {
                folded.push(msg);
                continue;
            }
            let value = match &msg["content"] {
                Value::String(s) => s.clone(),
                Value::Array(parts) => parts.iter()
                    .map(|b| b.as_str().unwrap_or_else(|| text(&b["text"])))
                    .collect::<Vec<_>>().join("\n"),
                _ => String::new(),
            };
            if value.trim().is_empty() {
                continue;
            }
            let block = json!({"type":"text","text":value});
            if let Some(prev) = folded.last_mut()
                && prev["role"] == "user"
            {
                let mut parts = match prev["content"].take() {
                    Value::String(s) => vec![json!({"type":"text","text":s})],
                    Value::Array(parts) => parts,
                    _ => Vec::new(),
                };
                parts.push(block);
                prev["content"] = Value::Array(parts);
                continue;
            }
            folded.push(json!({"role":"user","content":[block]}));
        }
        *messages = folded;
    }
    let mut dropped = std::collections::HashSet::new();
    for msg in messages.iter_mut().filter(|m| m["role"] == "assistant") {
        if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
            parts.retain(|b| {
                if is_thinking(b) {
                    return keepable(b);
                }
                let id = text(&b["id"]);
                let native = id.strip_prefix("srvtoolu_").is_some_and(|rest| {
                    !rest.is_empty() && rest.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                });
                if b["type"] == "server_tool_use" && !native {
                    dropped.insert(id.to_owned());
                    return false;
                }
                true
            });
        }
    }
    if !dropped.is_empty() {
        for msg in messages.iter_mut() {
            if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
                parts.retain(|b| {
                    !(matches!(text(&b["type"]), "tool_result" | "web_search_tool_result")
                        && dropped.contains(text(&b["tool_use_id"])))
                });
            }
        }
    }
    let signed_empty = matches!(provider, "claude" | "anthropic");
    messages.retain_mut(|msg| match msg.get_mut("content") {
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Array(parts)) => {
            parts.retain(|b| {
                !(b["type"] == "text" && blank(&b["text"]))
                    && !(b["type"] == "thinking" && blank(&b["thinking"]) && !(signed_empty && keepable(b)))
            });
            !parts.is_empty()
        }
        _ => true,
    });
    ensure_user_turn(messages, prefill);
}
