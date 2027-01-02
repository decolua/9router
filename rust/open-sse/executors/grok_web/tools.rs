// Client-tool bridge for Grok Web (port of grok-web-tools.js).
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone)]
pub(super) struct Tool {
    name: String,
    description: Option<String>,
    parameters: Value,
}

pub(super) struct ToolRegistry {
    pub(super) enabled: bool,
    tools: Vec<Tool>,
    last_user_text: String,
    executed_tool_keys: HashSet<String>,
    completed_tool_calls: Vec<String>,
}

fn js_str(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(|v| match v {
            Value::Null => String::new(), _ => js_str(v),
        }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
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

fn extract_text_content(msg: &Value) -> String {
    // JS maps each part to (part.text ?? "") then drops falsy values.
    match &msg["content"] {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|part| {
            match part {
                Value::String(s) => (!s.is_empty()).then(|| s.clone()),
                Value::Object(map) => match map.get("text") {
                    Some(value) if js_truthy(value) => Some(js_str(value)),
                    _ => None,
                },
                _ => None,
            }
        }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn get_last_user_text(messages: &[Value]) -> String {
    for msg in messages.iter().rev() {
        if msg["role"].as_str().unwrap_or("") == "user" { return extract_text_content(msg); }
    }
    String::new()
}

fn is_js_word(c: char) -> bool { c.is_ascii_alphanumeric() || c == '_' }

fn boundary_before(text: &str, byte: usize) -> bool {
    let before = text[..byte].chars().next_back().is_some_and(is_js_word);
    let current = text[byte..].chars().next().is_some_and(is_js_word);
    before != current
}

fn boundary_after(text: &str, end: usize) -> bool {
    let last = text[..end].chars().next_back().is_some_and(is_js_word);
    let next = text[end..].chars().next().is_some_and(is_js_word);
    last != next
}

// Match JS regex \b<phrase>\b against a lower-cased haystack.
fn has_word_phrase(text: &str, phrase: &str) -> bool {
    if phrase.is_empty() { return false; }
    let mut from = 0;
    while from < text.len() {
        let Some(pos) = text[from..].find(phrase) else { break };
        let at = from + pos;
        if boundary_before(text, at) && boundary_after(text, at + phrase.len()) { return true; }
        from = at + 1;
        while from < text.len() && !text.is_char_boundary(from) { from += 1; }
    }
    false
}

fn has_any_word(text: &str, words: &[&str]) -> bool {
    words.iter().any(|w| has_word_phrase(text, w))
}

fn contains_any(text: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| text.contains(n))
}

// Match `\b(start).{0,gap}\b(end)\b` per line.
fn word_then_word(text: &str, starts: &[&str], gap: usize, ends: &[&str]) -> bool {
    for line in text.split('\n') {
        for start in starts {
            let mut from = 0;
            while from < line.len() {
                let Some(pos) = line[from..].find(start) else { break };
                let at = from + pos;
                let end = at + start.len();
                if boundary_before(line, at) && boundary_after(line, end) {
                    let cap = line.len().min(end.saturating_add(gap + 32));
                    let mut cap = cap;
                    while cap > end && !line.is_char_boundary(cap) { cap -= 1; }
                    let window = &line[end..cap];
                    for stop in ends {
                        let mut wf = 0;
                        while wf < window.len() {
                            let Some(spos) = window[wf..].find(stop) else { break };
                            let sat = wf + spos;
                            if sat <= gap {
                                let line_at = end + sat;
                                if boundary_before(line, line_at) && boundary_after(line, line_at + stop.len()) {
                                    return true;
                                }
                            }
                            wf = sat + 1;
                            while wf < window.len() && !window.is_char_boundary(wf) { wf += 1; }
                        }
                    }
                }
                from = at + 1;
                while from < line.len() && !line.is_char_boundary(from) { from += 1; }
            }
        }
    }
    false
}

// Match `left` then (on the same line) `right`, scanning every `left` occurrence.
fn subseq_same_line(text: &str, left: &str, right: &str) -> bool {
    for line in text.split('\n') {
        let mut from = 0;
        while from < line.len() {
            let Some(pos) = line[from..].find(left) else { break };
            let at = from + pos;
            if line[at + left.len()..].contains(right) { return true; }
            from = at + 1;
            while from < line.len() && !line.is_char_boundary(from) { from += 1; }
        }
    }
    false
}

fn normalize_like(value: &Value) -> String {
    match value {
        Value::String(s) => s.split_whitespace().collect::<Vec<_>>().join(" ")
            .replace(['"', '\'', '`'], "").to_lowercase(),
        _ => js_str(value),
    }
}

fn semantic_tool_key(name: &str, args: &Value) -> String {
    let empty = Map::new();
    let record = args.as_object().unwrap_or(&empty);
    let mut keys: Vec<&String> = record.keys().collect();
    keys.sort();
    let parts: Vec<String> = keys.into_iter()
        .map(|key| format!("{}={}", key, normalize_like(&record[key])))
        .collect();
    format!("{name}({})", parts.join(","))
}

fn summarize_completed_tool_call(name: &str, args: &Value) -> String {
    let empty = Map::new();
    let record = args.as_object().unwrap_or(&empty);
    let mut keys: Vec<&String> = record.keys().collect();
    keys.sort();
    let brief: Vec<String> = keys.into_iter()
        .map(|key| js_str(&record[key]).chars().take(60).collect())
        .collect();
    format!("{name}({})", brief.join(", "))
}

fn executed_tool_state(messages: &[Value]) -> (HashSet<String>, Vec<String>) {
    let mut keys = HashSet::new();
    let mut summaries = Vec::new();
    for msg in messages {
        if msg["role"].as_str().unwrap_or("") != "assistant" { continue; }
        let Some(calls) = msg["tool_calls"].as_array() else { continue };
        for call in calls {
            let empty = Map::new();
            let func = call["function"].as_object().unwrap_or(&empty);
            let raw = func.get("arguments").map(js_str).unwrap_or_default();
            let raw = if raw.is_empty() { "{}".to_string() } else { raw };
            let args = serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({}));
            let name = func.get("name").map(js_str).unwrap_or_default();
            keys.insert(semantic_tool_key(&name, &args));
            let summary_name = if name.is_empty() { "tool" } else { name.as_str() };
            summaries.push(summarize_completed_tool_call(summary_name, &args));
        }
    }
    (keys, summaries)
}

fn forced_tool_choice_name(tool_choice: &Value) -> Option<String> {
    if !tool_choice.is_object() { return None; }
    let name = tool_choice.get("function")?.get("name")?.as_str()?;
    // JS only checks typeof === "string", so "" also forces (and matches no tool).
    Some(name.to_string())
}

fn schema_properties(parameters: &Value) -> Option<&Map<String, Value>> {
    parameters.as_object()?.get("properties")?.as_object()
}

fn property_names(parameters: &Value) -> Vec<String> {
    schema_properties(parameters).map(|p| p.keys().cloned().collect()).unwrap_or_default()
}

fn schema_required(parameters: &Value) -> Vec<String> {
    parameters.as_object().and_then(|p| p.get("required")).and_then(Value::as_array)
        .map(|items| items.iter().map(js_str).collect()).unwrap_or_default()
}

fn format_tool_args_summary(parameters: &Value) -> String {
    let props = property_names(parameters);
    let required = schema_required(parameters);
    let mut segments = Vec::new();
    if !props.is_empty() { segments.push(format!("args={}", props.join(","))); }
    if !required.is_empty() { segments.push(format!("required={}", required.join(","))); }
    if segments.is_empty() { String::new() } else { format!(" ({})", segments.join("; ")) }
}

fn tool_text(tool: &Tool) -> String {
    format!("{} {}", tool.name, tool.description.as_deref().unwrap_or("")).to_lowercase()
}

fn has_any_property(tool: &Tool, names: &[&str]) -> bool {
    let lower: Vec<String> = property_names(&tool.parameters).into_iter().map(|k| k.to_lowercase()).collect();
    names.iter().any(|name| lower.iter().any(|p| p == &name.to_lowercase()))
}

const META_WORDS: &[&str] = &[
    "mcp", "mcpproxy", "upstream", "registry", "oauth", "cache key", "token usage", "handoff",
    "context management", "memory", "memories", "lsp", "language server", "plan file",
    "server management", "tool discovery",
];
const CONTEXT_WORDS: &[&str] = &[
    "ctx_", "memory", "memories", "conversation history", "session notes", "project memories", "context.db",
];
const TERMINAL_WORDS: &[&str] = &["bash", "shell", "terminal", "run_command", "execute_command", "exec", "command"];

fn is_meta_or_infrastructure_tool(tool: &Tool) -> bool {
    has_any_word(&tool_text(tool), META_WORDS)
}

fn is_context_memory_tool(tool: &Tool) -> bool {
    has_any_word(&tool_text(tool), CONTEXT_WORDS)
}

fn is_terminal_tool(tool: &Tool) -> bool {
    if is_meta_or_infrastructure_tool(tool) { return false; }
    let text = tool_text(tool);
    let name = tool.name.to_lowercase();
    let explicit_name = has_any_word(&name, TERMINAL_WORDS);
    let explicit_text = word_then_word(&text, &["run", "execute"], 24, &["shell", "bash", "terminal", "command"])
        || has_any_word(&text, &["shell", "bash", "terminal"]);
    explicit_name || (has_any_property(tool, &["command", "cmd", "shell"]) && explicit_text)
}

fn is_file_read_tool(tool: &Tool) -> bool {
    let text = tool_text(tool);
    has_any_property(tool, &["filePath", "file_path", "path"])
        && has_any_word(&text, &["read", "file", "filesystem", "open"])
        && !has_any_word(&text, &["write", "edit", "patch", "delete", "remove", "grep", "search", "bash", "shell", "command"])
}

// Mirrors /\bweb.fetch\b/ against an already lower-cased name.
fn matches_web_any_fetch(name: &str) -> bool {
    let mut from = 0;
    while from < name.len() {
        let Some(pos) = name[from..].find("web") else { return false; };
        let at = from + pos;
        if boundary_before(name, at) {
            let after_web = at + 3;
            if let Some(mid) = name[after_web..].chars().next() {
                let fetch_at = after_web + mid.len_utf8();
                if name[fetch_at..].starts_with("fetch") && boundary_after(name, fetch_at + 5) {
                    return true;
                }
            }
        }
        from = at + 1;
        while from < name.len() && !name.is_char_boundary(from) { from += 1; }
    }
    false
}

fn is_url_fetch_tool(tool: &Tool) -> bool {
    let text = tool_text(tool);
    let name = tool.name.to_lowercase();
    // \b(webfetch|web.fetch|fetch_url|url_fetch|read_url|browse_page|browsepage)\b
    let explicit_name = ["webfetch", "fetch_url", "url_fetch", "read_url", "browse_page", "browsepage"]
        .iter().any(|word| has_word_phrase(&name, word)) || matches_web_any_fetch(&name);
    let explicit_url_text = word_then_word(
        &text, &["fetch", "browse", "read"], 32, &["url", "uri", "web page", "page content"],
    ) || word_then_word(
        &text, &["url", "uri", "web page", "page content"], 32, &["fetch", "browse", "read"],
    );
    explicit_name || (!is_meta_or_infrastructure_tool(tool)
        && has_any_property(tool, &["url", "uri"]) && explicit_url_text)
}

fn is_web_search_tool(tool: &Tool) -> bool {
    let text = tool_text(tool);
    has_any_property(tool, &["query", "search"])
        && has_any_word(&text, &["web", "internet", "exa", "browser", "browse", "serp"])
        && !is_meta_or_infrastructure_tool(tool)
        && !is_context_memory_tool(tool)
}

pub(super) fn build_tool_registry(body: &Value) -> ToolRegistry {
    let tools = body["tools"].as_array().cloned().unwrap_or_default();
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    let tool_choice = match body.get("tool_choice") {
        None | Some(Value::Null) => json!("auto"),
        Some(value) => value.clone(),
    };
    let (keys, summaries) = executed_tool_state(&messages);
    if tool_choice == "none" {
        return ToolRegistry {
            enabled: false, tools: Vec::new(), last_user_text: get_last_user_text(&messages),
            executed_tool_keys: keys, completed_tool_calls: summaries,
        };
    }
    let mut function_tools = Vec::new();
    for item in &tools {
        if item["type"] != "function" { continue; }
        let Some(func) = item.get("function").and_then(Value::as_object) else { continue };
        let name = func.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if name.is_empty() { continue; }
        let description = func.get("description").and_then(Value::as_str).map(str::to_owned);
        let parameters = match func.get("parameters") {
            Some(value) if js_truthy(value) => value.clone(),
            _ => json!({"type":"object","properties":{}}),
        };
        function_tools.push(Tool { name, description, parameters });
    }
    let forced = forced_tool_choice_name(&tool_choice);
    let visible: Vec<Tool> = match forced {
        Some(name) => function_tools.into_iter().filter(|t| t.name == name).collect(),
        None => function_tools,
    };
    let mut registry = ToolRegistry {
        enabled: !visible.is_empty(), tools: Vec::new(), last_user_text: get_last_user_text(&messages),
        executed_tool_keys: keys, completed_tool_calls: summaries,
    };
    for tool in visible {
        if let Some(existing) = registry.tools.iter_mut().find(|t| t.name == tool.name) {
            *existing = tool;
        } else {
            registry.tools.push(tool);
        }
    }
    registry
}

fn base_tool_order_score(tool: &Tool) -> i32 {
    if is_url_fetch_tool(tool) { return 90; }
    if is_web_search_tool(tool) { return 85; }
    if is_file_read_tool(tool) { return 75; }
    if is_terminal_tool(tool) { return 70; }
    let text = tool_text(tool);
    if has_any_word(&text, &["glob", "grep", "search file", "search files", "file search", "content search"]) { return 60; }
    if has_any_word(&text, &["edit", "write", "patch", "modify", "apply"]) { return 50; }
    if has_any_word(&text, &["task", "agent", "delegate", "subagent"]) { return 40; }
    if is_context_memory_tool(tool) { return 20; }
    if is_meta_or_infrastructure_tool(tool) { return 10; }
    30
}

fn ordered_tool_indices(registry: &ToolRegistry) -> Vec<usize> {
    let mut indices: Vec<usize> = (0..registry.tools.len()).collect();
    indices.sort_by(|&a, &b| base_tool_order_score(&registry.tools[b])
        .cmp(&base_tool_order_score(&registry.tools[a])).then(a.cmp(&b)));
    indices
}

fn build_client_tool_manifest(registry: &ToolRegistry, tool_choice: &Value) -> String {
    if !registry.enabled { return String::new(); }
    let choice = match tool_choice {
        Value::Null => json!("auto"),
        value => value.clone(),
    };
    let mut lines = vec![
        "CLIENT_TOOLS: use this caller-runtime tool list as the tool interface for this request. To call one, respond only with <tool_call>{\"name\":\"exact_tool_name\",\"arguments\":{...}}</tool_call>. After tool results, answer normally.".to_string(),
        format!("tool_choice={}", serde_json::to_string(&choice).unwrap_or_else(|_| "null".into())),
    ];
    if !registry.completed_tool_calls.is_empty() {
        lines.push("completed_tool_calls:".into());
        lines.extend(registry.completed_tool_calls.iter().map(|s| format!("- {s}")));
        lines.push("Do not repeat completed tool calls unless a different result is required; use their tool results to answer.".into());
    }
    lines.push("tools (priority order for this request):".into());
    for (index, tool_index) in ordered_tool_indices(registry).into_iter().enumerate() {
        let tool = &registry.tools[tool_index];
        let mut line = format!("{}. name: {}{}", index + 1, tool.name, format_tool_args_summary(&tool.parameters));
        if let Some(desc) = tool.description.as_deref().filter(|d| !d.is_empty()) {
            line.push_str(&format!("\n   description: {desc}"));
        }
        lines.push(line);
    }
    lines.join("\n")
}

pub(super) fn build_grok_message(messages: &[Value], registry: &ToolRegistry, tool_choice: &Value) -> String {
    let manifest = build_client_tool_manifest(registry, tool_choice);
    let last_user_source_idx = messages.iter().rposition(|msg| msg["role"].as_str().unwrap_or("") == "user");
    let mut extracted: Vec<(String, String)> = Vec::new();
    for (i, msg) in messages.iter().enumerate() {
        // JS: String(msg?.role || "user")
        let role_raw = if js_truthy(&msg["role"]) { js_str(&msg["role"]) } else { "user".to_string() };
        let mut role = role_raw;
        if role == "developer" { role = "system".into(); }
        let mut content = extract_text_content(msg);
        if role == "tool" {
            if last_user_source_idx.is_some_and(|idx| i < idx) { continue; }
            let tool_name = msg["name"].as_str().unwrap_or("unknown_tool");
            let call_id = match msg.get("tool_call_id") {
                Some(Value::String(s)) if !s.is_empty() => s.clone(),
                Some(value) if js_truthy(value) => js_str(value),
                _ => "unknown_call".into(),
            };
            content = format!("CLIENT TOOL RESULT from caller runtime for {tool_name} ({call_id}). Use this result to answer; do not call the same tool again:\n{content}");
        } else if role == "assistant" && msg["tool_calls"].is_array() {
            if last_user_source_idx.is_some_and(|idx| i < idx) { continue; }
            let calls: Vec<Value> = msg["tool_calls"].as_array().unwrap().iter().map(|call| {
                let mut map = Map::new();
                if let Some(id) = call.get("id") { map.insert("id".into(), id.clone()); }
                if let Some(function) = call.get("function") { map.insert("function".into(), function.clone()); }
                Value::Object(map)
            }).collect();
            let encoded = serde_json::to_string(&calls).unwrap_or_else(|_| "[]".into());
            let line = format!("Previous assistant tool calls: {encoded}");
            content = if content.is_empty() { line } else { format!("{content}\n{line}") };
        }
        if content.trim().is_empty() { continue; }
        extracted.push((role, content));
    }
    let last_user_idx = extracted.iter().rposition(|(role, _)| role == "user");
    let mut parts: Vec<String> = extracted.iter().enumerate().map(|(i, (role, text))| {
        if Some(i) == last_user_idx { text.clone() } else { format!("{role}: {text}") }
    }).collect();
    if !manifest.trim().is_empty() { parts.push(manifest.trim().to_string()); }
    parts.join("\n\n")
}

fn first_string<const N: usize>(values: [Option<&Value>; N]) -> Option<String> {
    for value in values {
        if let Some(Value::String(s)) = value && !s.trim().is_empty() {
            return Some(s.clone());
        }
    }
    None
}

fn has_value(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        _ => true,
    }
}

fn default_required_value(key: &str, args: &Map<String, Value>, intent: &str) -> Option<String> {
    let lower = key.to_lowercase();
    let command = first_string([args.get("command"), args.get("cmd"), args.get("shell"), args.get("input")]);
    let path = first_string([args.get("filePath"), args.get("file_path"), args.get("path"), args.get("filename")]);
    let query = first_string([args.get("query"), args.get("search"), args.get("input")]);
    let url = first_string([args.get("url"), args.get("uri")]);
    match lower.as_str() {
        "command" | "cmd" => command,
        "filepath" | "file_path" | "path" => path,
        "query" | "search" => query,
        "url" | "uri" => url,
        "input" => query.or(url).or(command).or(path),
        "description" | "reason" => {
            if let Some(command) = command { return Some(format!("Execute shell command: {command}")); }
            if let Some(path) = path { return Some(format!("Read file: {path}")); }
            if let Some(url) = url { return Some(format!("Fetch URL: {url}")); }
            if let Some(query) = query { return Some(format!("Search: {query}")); }
            Some(format!("Grok Web {intent} tool call"))
        }
        _ => None,
    }
}

fn adapt_arguments(name: &str, args: &Value, registry: &ToolRegistry, intent: &str) -> Value {
    let Some(tool) = registry.tools.iter().find(|t| t.name == name) else {
        return args.clone();
    };
    let props = schema_properties(&tool.parameters).cloned().unwrap_or_default();
    let required = schema_required(&tool.parameters);
    let mut out: Map<String, Value> = args.as_object().cloned().unwrap_or_default();
    let assign = |out: &mut Map<String, Value>, key: &str, value: Option<String>| {
        if props.contains_key(key) && !has_value(out.get(key)) && let Some(value) = value {
            out.insert(key.into(), Value::String(value));
        }
    };
    let empty = Map::new();
    let args_obj = args.as_object().unwrap_or(&empty);
    let get = |key: &str| args_obj.get(key);
    assign(&mut out, "filePath", first_string([get("filePath"), get("file_path"), get("path"), None]));
    assign(&mut out, "file_path", first_string([get("file_path"), get("filePath"), get("path"), None]));
    assign(&mut out, "path", first_string([get("path"), get("filePath"), get("file_path"), None]));
    assign(&mut out, "query", first_string([get("query"), get("search"), get("input"), None]));
    assign(&mut out, "url", first_string([get("url"), get("uri"), None, None]));
    assign(&mut out, "uri", first_string([get("uri"), get("url"), None, None]));
    assign(&mut out, "input", first_string([get("input"), get("query"), get("command"), None]));
    for key in &required {
        if has_value(out.get(key)) { continue; }
        if let Some(value) = default_required_value(key, &out, intent) {
            out.insert(key.clone(), Value::String(value));
        }
    }
    let known: HashSet<String> = props.keys().cloned().chain(required.iter().cloned()).collect();
    if known.is_empty() { return Value::Object(out); }
    Value::Object(out.into_iter().filter(|(k, _)| known.contains(k)).collect())
}

fn tool_score(tool: &Tool, intent: &str, last_user_text: &str) -> i32 {
    let name = tool.name.to_lowercase();
    let description = tool.description.as_deref().unwrap_or("").to_lowercase();
    let prop_names: HashSet<String> = property_names(&tool.parameters).into_iter().map(|k| k.to_lowercase()).collect();
    let text = format!("{name} {description}");
    let user_text = last_user_text.to_lowercase();
    let mut score = 0;
    match intent {
        "bash" => {
            if !is_terminal_tool(tool) { score -= 80; }
            if name == "bash" { score += 100; }
            if ["shell", "terminal", "run_command", "execute_command", "exec", "command"].contains(&name.as_str()) { score += 80; }
            if prop_names.contains("command") || prop_names.contains("cmd") { score += 60; }
            if contains_any(&text, &["bash", "shell", "terminal", "command", "execute", "run"]) { score += 25; }
            if contains_any(&name, &["read", "search", "grep", "web", "http", "browser", "context", "note", "memory"]) { score -= 50; }
        }
        "readFile" => {
            if !is_file_read_tool(tool) { score -= 60; }
            if ["read", "read_file", "readfile", "file_read"].contains(&name.as_str()) { score += 100; }
            if prop_names.contains("filepath") || prop_names.contains("file_path") || prop_names.contains("path") { score += 50; }
            if subseq_same_line(&text, "read", "file") || subseq_same_line(&text, "file", "read") || text.contains("filesystem") { score += 25; }
            if contains_any(&text, &["write", "edit", "delete", "remove", "bash", "shell", "command"]) { score -= 50; }
        }
        "webSearch" | "browsePage" => {
            if is_context_memory_tool(tool) || is_meta_or_infrastructure_tool(tool) { score -= 180; }
            if intent == "browsePage" || user_text.contains("http://") || user_text.contains("https://") {
                if !is_url_fetch_tool(tool) { score -= 60; }
                if contains_any(&name, &["webfetch", "web_fetch", "fetch", "browse", "browse_page", "read_url", "url_fetch", "page"]) { score += 140; }
                if prop_names.contains("url") || prop_names.contains("uri") { score += 90; }
                if contains_any(&text, &["fetch", "browse", "url", "web page", "page content"])
                    || subseq_same_line(&text, "extract", "url")
                    || subseq_same_line(&text, "read", "url")
                { score += 55; }
                if contains_any(&name, &["websearch", "web_search", "search"]) && !(prop_names.contains("url") || prop_names.contains("uri")) { score -= 80; }
            }
            if intent == "webSearch" && !is_web_search_tool(tool) { score -= 60; }
            if ["web_search", "websearch", "search"].contains(&name.as_str()) { score += 100; }
            if prop_names.contains("query") || prop_names.contains("search") { score += 50; }
            if subseq_same_line(&text, "web", "search") || subseq_same_line(&text, "search", "web") || contains_any(&text, &["internet", "browse"]) { score += 25; }
            if contains_any(&text, &["file", "bash", "shell", "command", "write", "edit"]) { score -= 50; }
        }
        _ => {}
    }
    score
}

fn pick_declared_tool(intent: &str, registry: &ToolRegistry) -> Option<String> {
    let mut best: Option<(String, i32)> = None;
    for tool in &registry.tools {
        let score = tool_score(tool, intent, &registry.last_user_text);
        if score <= 0 { continue; }
        if best.as_ref().is_none_or(|(_, best_score)| score > *best_score) {
            best = Some((tool.name.clone(), score));
        }
    }
    best.map(|(name, _)| name)
}

pub(super) fn map_native_tool_card(card: &Value, card_id: Option<&Value>, registry: &ToolRegistry) -> Option<Value> {
    if !registry.enabled || !card.is_object() { return None; }
    let id = match card_id {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(value) if js_truthy(value) => js_str(value),
        _ => format!("call_{}", Uuid::new_v4()),
    };
    let try_intent = |intent: &str, raw_args: &Value| -> Option<Value> {
        if !raw_args.is_object() { return None; }
        let name = pick_declared_tool(intent, registry)?;
        let args = adapt_arguments(&name, raw_args, registry, intent);
        if registry.executed_tool_keys.contains(&semantic_tool_key(&name, &args)) { return None; }
        Some(json!({"id": id.clone(), "type": "function", "function": {
            "name": name, "arguments": serde_json::to_string(&args).unwrap_or_else(|_| "{}".into())
        }}))
    };
    if let Some(args) = card_args(card, "bash", None)
        && let Some(call) = try_intent("bash", args) { return Some(call); }
    if let Some(args) = card_args(card, "readFile", Some("read_file"))
        && let Some(call) = try_intent("readFile", args) { return Some(call); }
    if let Some(args) = card_args(card, "webSearch", None)
        && let Some(call) = try_intent("webSearch", args) { return Some(call); }
    if let Some(args) = card_args(card, "browsePage", Some("browse_page"))
        && let Some(call) = try_intent("browsePage", args) { return Some(call); }
    None
}

fn card_args<'a>(card: &'a Value, key: &str, alt: Option<&str>) -> Option<&'a Value> {
    let source = match card.get(key).filter(|v| js_truthy(v)) {
        Some(value) => Some(value),
        None => alt.and_then(|a| card.get(a).filter(|v| js_truthy(v))),
    }?;
    source.get("args").filter(|a| js_truthy(a))
}

fn normalize_arbitrary_args(value: Option<&Value>) -> Value {
    let Some(value) = value else { return json!({}) };
    if !js_truthy(value) { return json!({}); }
    match value {
        Value::Object(_) | Value::Array(_) => value.clone(),
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(parsed @ (Value::Object(_) | Value::Array(_))) => parsed,
            _ => json!({"input": s}),
        },
        _ => json!({}),
    }
}

pub(super) fn parse_client_tool_call_markup(text: &str, registry: &ToolRegistry) -> Option<Vec<Value>> {
    if !registry.enabled || !text.contains("<tool_call>") { return None; }
    let mut calls = Vec::new();
    let mut position = 0;
    while let Some(rel_open) = text[position..].find("<tool_call>") {
        let open = position + rel_open;
        let inner_start = open + "<tool_call>".len();
        let Some(rel_close) = text[inner_start..].find("</tool_call>") else { break };
        let close = inner_start + rel_close;
        let inner = text[inner_start..close].trim();
        position = close + "</tool_call>".len();
        let Ok(parsed) = serde_json::from_str::<Value>(inner) else { continue };
        if !parsed.is_object() { continue; }
        let name = parsed["name"].as_str().unwrap_or("").trim().to_string();
        if name.is_empty() || !registry.tools.iter().any(|t| t.name == name) { continue; }
        let raw_args = normalize_arbitrary_args(parsed.get("arguments"));
        let args = adapt_arguments(&name, &raw_args, registry, "clientTool");
        if registry.executed_tool_keys.contains(&semantic_tool_key(&name, &args)) { continue; }
        let id = match parsed.get("id").and_then(Value::as_str) {
            Some(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => format!("call_{}", Uuid::new_v4()),
        };
        calls.push(json!({"id": id, "type": "function", "function": {
            "name": name, "arguments": serde_json::to_string(&args).unwrap_or_else(|_| "{}".into())
        }}));
    }
    (!calls.is_empty()).then_some(calls)
}

pub(super) fn has_open_tool_call_markup(text: &str) -> bool {
    // Mirrors /<tool(?:_call)?$|<tool_call[^>]*$/: an unterminated tag start at the tail.
    if text.ends_with("<tool") || text.ends_with("<tool_call") { return true; }
    if let Some(pos) = text.rfind("<tool_call") {
        if !text[pos..].contains('>') { return true; }
    }
    text.contains("<tool_call>") && !text.contains("</tool_call>")
}

#[allow(dead_code)]
pub(super) fn strip_client_tool_manifest(text: &str) -> String {
    let trimmed = match text.find("CLIENT_TOOLS: ") {
        Some(start) => {
            let body_start = start + "CLIENT_TOOLS: ".len();
            let end = text[body_start..].find("\n\n").map_or(text.len(), |i| body_start + i);
            format!("{}{}", &text[..start], &text[end..])
        }
        None => text.to_string(),
    };
    trimmed.trim().to_string()
}
