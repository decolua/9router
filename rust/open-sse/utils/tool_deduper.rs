use axum::http::HeaderMap;
use serde_json::{Value, json};
use std::collections::HashSet;

fn claude_client(headers: &HeaderMap, original: &Value) -> bool {
    let header = |key: &str| headers.get(key).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let ua = header("user-agent").to_ascii_lowercase();
    if original["userAgent"] == "antigravity"
        || ua.contains("githubcopilotchat")
        || header("openai-intent").eq_ignore_ascii_case("conversation-panel")
        || header("x-initiator").eq_ignore_ascii_case("user")
    {
        return false;
    }
    ua.contains("claude-cli") || ua.contains("claude-code") || header("x-app").eq_ignore_ascii_case("cli")
}

// A CLI talking to its own vendor is passed through losslessly.
fn native_client(headers: &HeaderMap, original: &Value, provider: &str) -> bool {
    let header = |key: &str| headers.get(key).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let ua = header("user-agent").to_ascii_lowercase();
    if original["userAgent"] == "antigravity" {
        return provider == "antigravity";
    }
    if ua.contains("githubcopilotchat")
        || header("openai-intent").eq_ignore_ascii_case("conversation-panel")
        || header("x-initiator").eq_ignore_ascii_case("user")
    {
        return false;
    }
    if claude_client(headers, original) {
        return matches!(provider, "claude" | "anthropic") || provider.starts_with("anthropic-compatible");
    }
    if ua.contains("gemini-cli") {
        return provider == "gemini-cli";
    }
    let codex = ["codex-tui", "codex-cli", "codex_cli_rs", "codex desktop"].iter().any(|n| ua.contains(n))
        || header("originator").to_ascii_lowercase().starts_with("codex_");
    codex && provider == "codex"
}

fn deepseek_model(model: &str) -> bool {
    const PREFIX: &str = "deepseek-";
    let model = model.trim();
    let clean = model.strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
        .map_or(model, |(id, _)| id.trim_end());
    clean.rsplit('/').next().and_then(|base| base.get(..PREFIX.len()))
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(PREFIX))
}

fn name(tool: &Value) -> &str {
    tool["name"].as_str().filter(|n| !n.is_empty())
        .or_else(|| tool["function"]["name"].as_str()).unwrap_or_default()
}

fn clean_references(body: &mut Value, stripped: &HashSet<String>) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    for message in messages {
        let Some(blocks) = message.get_mut("content").and_then(Value::as_array_mut) else { continue };
        for block in blocks {
            if block["type"] != "tool_result" {
                continue;
            }
            let Some(parts) = block.get_mut("content").and_then(Value::as_array_mut) else { continue };
            let mut removed = Vec::new();
            parts.retain(|part| {
                if part["type"] == "tool_reference"
                    && let Some(n) = part["tool_name"].as_str().filter(|n| stripped.contains(*n))
                {
                    removed.push(format!("[Tool {n} is unavailable]"));
                    return false;
                }
                true
            });
            if parts.is_empty() && !removed.is_empty() {
                parts.push(json!({"type": "text", "text": removed.join("\n")}));
            }
        }
    }
}

pub(super) fn dedupe(body: &mut Value, headers: &HeaderMap, original: &Value, model: &str) {
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else { return };
    if tools.is_empty() {
        return;
    }
    let claude = claude_client(headers, original);
    let deepseek = deepseek_model(model);
    let web = claude && tools.iter().map(name).any(|n| matches!(n,
        "mcp__exa__web_search_exa" | "mcp__exa__web_fetch_exa"
        | "mcp__tavily__tavily_search" | "mcp__tavily__tavily_extract"
    ));
    let browser = claude && tools.iter().map(name).any(|n| n.starts_with("mcp__browsermcp__"));
    if !web && !browser && !deepseek {
        return;
    }
    let mut stripped = HashSet::new();
    let mut seen = HashSet::new();
    let mut duplicates = 0;
    tools.retain(|tool| {
        let n = name(tool);
        if deepseek && !n.is_empty() && !seen.insert(n.to_owned()) {
            duplicates += 1;
            return false;
        }
        if (web && matches!(n, "WebSearch" | "WebFetch" | "mcp__workspace__web_fetch"))
            || (browser && n.starts_with("mcp__Claude_in_Chrome__"))
        {
            stripped.insert(n.to_owned());
            return false;
        }
        true
    });
    // Same-name duplicates still have a definition, so their references remain valid.
    if !stripped.is_empty() {
        clean_references(body, &stripped);
    }
    if duplicates > 0 || !stripped.is_empty() {
        tracing::debug!(target: "TOOLDEDUP", stripped = duplicates + stripped.len(), "Removed redundant tools");
    }
}
