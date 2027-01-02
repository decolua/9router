// DeepSeek Web tool-call translation (port of translator/deepseekWebTools.js,
// translator/deepseekWebToolBinding.js and the webTools.js helpers they use).
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const DISCLAIMER: &str = "This response is AI-generated, for reference only.";

#[derive(Clone)]
struct RequestedTool {
    original: String,
    normalized: String,
}

pub(super) struct ToolContext {
    pub(super) nonce: String,
    requested: Vec<RequestedTool>,
    tools: Vec<Value>,
}

pub(super) struct ParsedToolCalls {
    pub(super) content: String,
    pub(super) tool_calls: Option<Vec<Value>>,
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

fn random_nonce() -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut bytes = [0u8; 8];
    if ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes).is_err() {
        let uuid = *Uuid::new_v4().as_bytes();
        bytes.copy_from_slice(&uuid[..8]);
    }
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

fn normalize_tool_name(name: &str) -> String {
    name.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect()
}

fn requested_tool_names(tools: &[Value]) -> Vec<RequestedTool> {
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for tool in tools {
        let Some(record) = tool.as_object() else { continue };
        let Some(func) = record.get("function").and_then(Value::as_object) else { continue };
        let name = func.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if name.is_empty() || !seen.insert(name.to_string()) { continue; }
        names.push(RequestedTool { original: name.to_string(), normalized: normalize_tool_name(name) });
    }
    names
}

impl ToolContext {
    pub(super) fn new(tools: &[Value]) -> Self {
        Self {
            nonce: if tools.is_empty() { String::new() } else { random_nonce() },
            requested: requested_tool_names(tools),
            tools: tools.to_vec(),
        }
    }
}

fn levenshtein(a: &[char], b: &[char]) -> usize {
    if a == b { return 0; }
    if a.is_empty() { return b.len(); }
    if b.is_empty() { return a.len(); }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0usize; b.len() + 1];
    for i in 1..=a.len() {
        current[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            current[j] = (current[j - 1] + 1).min(previous[j] + 1).min(previous[j - 1] + cost);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

fn score_tool_name(emitted: &str, requested: &RequestedTool) -> f64 {
    if emitted == requested.original { return 1.0; }
    let normalized = normalize_tool_name(emitted);
    if normalized.is_empty() || requested.normalized.is_empty() { return 0.0; }
    if normalized == requested.normalized { return 0.98; }
    let shorter = normalized.chars().count().min(requested.normalized.chars().count());
    let longer = normalized.chars().count().max(requested.normalized.chars().count());
    if shorter >= 4 && (normalized.contains(&requested.normalized) || requested.normalized.contains(&normalized)) {
        return 0.86 - (longer - shorter) as f64 / longer.max(1) as f64 / 4.0;
    }
    let a: Vec<char> = normalized.chars().collect();
    let b: Vec<char> = requested.normalized.chars().collect();
    let distance = levenshtein(&a, &b);
    let similarity = 1.0 - distance as f64 / longer.max(1) as f64;
    if similarity >= 0.72 { similarity } else { 0.0 }
}

fn resolve_requested_tool_name(emitted: &str, requested: &[RequestedTool]) -> Option<String> {
    if requested.is_empty() { return Some(emitted.to_string()); }
    let mut best: Option<(String, f64)> = None;
    let mut second_best = 0.0;
    for req in requested {
        let score = score_tool_name(emitted, req);
        match &best {
            None => best = Some((req.original.clone(), score)),
            Some((_, best_score)) if score > *best_score => {
                second_best = *best_score;
                best = Some((req.original.clone(), score));
            }
            _ if score > second_best => second_best = score,
            _ => {}
        }
    }
    let (name, score) = best?;
    if score < 0.72 { return None; }
    if score < 0.98 && score - second_best < 0.08 { return None; }
    Some(name)
}

fn strip_code_fence(value: &str) -> String {
    let mut text = value.trim();
    if let Some(rest) = text.strip_prefix("```") {
        let mut consumed = 0;
        for language in ["javascript", "json", "python", "js"] {
            if rest.len() >= language.len() && rest.as_bytes()[..language.len()].eq_ignore_ascii_case(language.as_bytes()) {
                consumed = language.len();
                break;
            }
        }
        text = rest[consumed..].trim_start();
    }
    if text.ends_with("```") {
        text = text[..text.len() - 3].trim_end();
    }
    text.trim().to_string()
}

fn convert_single_quoted_strings(value: &str) -> String {
    let mut result = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for ch in value.chars() {
        if escaped {
            if ch == '"' && in_single { result.push_str("\\\""); } else { result.push(ch); }
            escaped = false;
            continue;
        }
        if ch == '\\' { result.push(ch); escaped = true; continue; }
        if ch == '"' {
            if in_single { result.push_str("\\\""); } else { in_double = !in_double; result.push(ch); }
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            result.push('"');
            continue;
        }
        result.push(ch);
    }
    result
}

fn replace_python_literals(value: &str) -> String {
    let mut result = String::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut token = String::new();
    let flush = |result: &mut String, token: &mut String| {
        match token.as_str() {
            "True" => result.push_str("true"),
            "False" => result.push_str("false"),
            "None" => result.push_str("null"),
            other => result.push_str(other),
        }
        token.clear();
    };
    for ch in value.chars() {
        if escaped {
            if !token.is_empty() { flush(&mut result, &mut token); }
            result.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            if !token.is_empty() { flush(&mut result, &mut token); }
            result.push(ch);
            escaped = in_string;
            continue;
        }
        if ch == '"' {
            if !token.is_empty() { flush(&mut result, &mut token); }
            in_string = !in_string;
            result.push(ch);
            continue;
        }
        if !in_string && ch.is_ascii_alphabetic() {
            token.push(ch);
            continue;
        }
        if !token.is_empty() { flush(&mut result, &mut token); }
        result.push(ch);
    }
    if !token.is_empty() { flush(&mut result, &mut token); }
    result
}

fn is_ident_start(b: u8) -> bool { b.is_ascii_alphabetic() || b == b'_' }
fn is_ident_char(b: u8) -> bool { b.is_ascii_alphanumeric() || b == b'_' || b == b'-' }

fn normalize_loose_json(value: &str) -> String {
    let python = replace_python_literals(&convert_single_quoted_strings(value));
    let bytes = python.as_bytes();
    let mut quoted = String::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'{' || b == b',' {
            let mut j = i + 1;
            while let Some(ch) = python[j..].chars().next() {
                if !ch.is_whitespace() { break; }
                j += ch.len_utf8();
            }
            if j < bytes.len() && is_ident_start(bytes[j]) {
                let mut k = j + 1;
                while k < bytes.len() && is_ident_char(bytes[k]) { k += 1; }
                let mut c = k;
                while let Some(ch) = python[c..].chars().next() {
                    if !ch.is_whitespace() { break; }
                    c += ch.len_utf8();
                }
                if c < bytes.len() && bytes[c] == b':' {
                    quoted.push(b as char);
                    quoted.push_str(&python[i + 1..j]);
                    quoted.push('"');
                    quoted.push_str(&python[j..k]);
                    quoted.push('"');
                    quoted.push_str(&python[k..=c]);
                    i = c + 1;
                    continue;
                }
            }
        }
        let ch = python[i..].chars().next().unwrap();
        quoted.push(ch);
        i += ch.len_utf8();
    }
    let qb = quoted.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    while i < qb.len() {
        if qb[i] == b',' {
            let mut j = i + 1;
            while let Some(ch) = quoted[j..].chars().next() {
                if !ch.is_whitespace() { break; }
                j += ch.len_utf8();
            }
            if j < qb.len() && (qb[j] == b'}' || qb[j] == b']') {
                i = j;
                continue;
            }
        }
        let ch = quoted[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_loose_json_object(raw: &str) -> Option<Value> {
    let trimmed = strip_code_fence(raw);
    if let Ok(value) = serde_json::from_str::<Value>(&trimmed) {
        return value.is_object().then_some(value);
    }
    let normalized = normalize_loose_json(&trimmed);
    let Ok(value) = serde_json::from_str::<Value>(&normalized) else { return None };
    value.is_object().then_some(value)
}

fn to_arguments_string(value: Option<&Value>) -> String {
    let Some(value) = value else { return "{}".into() };
    if let Value::String(s) = value {
        return match parse_loose_json_object(s) {
            Some(parsed) => serde_json::to_string(&parsed).unwrap_or_else(|_| s.clone()),
            None => s.clone(),
        };
    }
    serde_json::to_string(value).unwrap_or_else(|_| "{}".into())
}

fn collapse_newlines(text: &str) -> String {
    let mut out = String::new();
    let mut run = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            run += 1;
            if run > 2 { continue; }
        } else {
            run = 0;
        }
        out.push(ch);
    }
    out
}

#[derive(Clone, Copy)]
struct Range { start: usize, end: usize }

fn strip_ranges(text: &str, ranges: &[Range]) -> String {
    let mut content = text.to_string();
    let mut sorted = ranges.to_vec();
    sorted.sort_by(|a, b| b.start.cmp(&a.start));
    for range in sorted {
        if range.start > content.len() || range.end > content.len() || range.start > range.end { continue; }
        let line_start = content[..range.start].rfind('\n').map_or(0, |i| i + 1);
        let next_break = content[range.end..].find('\n').map(|i| range.end + i);
        let line_end = next_break.unwrap_or(content.len());
        let before = &content[line_start..range.start];
        let after = &content[range.end..line_end];
        let whole = before.trim().is_empty() && after.trim().is_empty();
        let start = if whole { line_start } else { range.start };
        let end = if whole { next_break.map_or(line_end, |i| i + 1) } else { range.end };
        content = format!("{}{}", &content[..start], &content[end..]);
    }
    collapse_newlines(&content).trim().to_string()
}

// ── JSON schema validation (Ajv-compatible subset; fails closed on unsupported assertions) ──

fn matches_type(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|n| n.fract() == 0.0),
        _ => false,
    }
}

fn type_matches(spec: &Value, value: &Value) -> bool {
    match spec {
        Value::String(s) => matches_type(s, value),
        Value::Array(items) => items.iter().any(|item| item.as_str().is_some_and(|s| matches_type(s, value))),
        _ => false,
    }
}

fn validate_tool_arguments(ctx: &ToolContext, name: &str, args: &Value) -> bool {
    let Some(tool) = ctx.tools.iter().find_map(|tool| {
        let func = tool.get("function")?.as_object()?;
        (func.get("name").and_then(Value::as_str) == Some(name)).then_some(func)
    }) else { return false; };
    let Some(schema) = tool.get("parameters") else { return true; };
    validate_schema(schema, args, schema, 0)
}

fn validate_schema(schema: &Value, value: &Value, root: &Value, depth: usize) -> bool {
    if depth > 64 { return false; }
    match schema {
        Value::Bool(allowed) => return *allowed,
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                let target = if reference == "#" { Some(root) }
                    else { reference.strip_prefix('#').and_then(|pointer| root.pointer(pointer)) };
                let Some(target) = target else { return false };
                if !validate_schema(target, value, root, depth + 1) { return false; }
            }
            if map.contains_key("$dynamicRef") || map.contains_key("$recursiveRef") { return false; }
            if let Some(spec) = map.get("type") && !type_matches(spec, value) { return false; }
            if let Some(Value::Array(options)) = map.get("enum")
                && !options.iter().any(|option| option == value) { return false; }
            if let Some(expected) = map.get("const") && expected != value { return false; }
            if let Some(Value::Array(items)) = map.get("allOf")
                && !items.iter().all(|item| validate_schema(item, value, root, depth + 1)) { return false; }
            if let Some(Value::Array(items)) = map.get("anyOf")
                && !items.iter().any(|item| validate_schema(item, value, root, depth + 1)) { return false; }
            if let Some(Value::Array(items)) = map.get("oneOf")
                && items.iter().filter(|item| validate_schema(item, value, root, depth + 1)).count() != 1 { return false; }
            if let Some(subschema) = map.get("not")
                && validate_schema(subschema, value, root, depth + 1) { return false; }
            if let Some(condition) = map.get("if") {
                let branch = if validate_schema(condition, value, root, depth + 1) { map.get("then") } else { map.get("else") };
                if let Some(branch) = branch && !validate_schema(branch, value, root, depth + 1) { return false; }
            }
            if let Some(number) = value.as_f64() {
                let min = map.get("minimum").and_then(Value::as_f64);
                let max = map.get("maximum").and_then(Value::as_f64);
                if min.is_some_and(|min| number < min) { return false; }
                if max.is_some_and(|max| number > max) { return false; }
                match map.get("exclusiveMinimum") {
                    Some(Value::Number(v)) if v.as_f64().is_some_and(|v| number <= v) => return false,
                    Some(Value::Bool(true)) if min.is_some_and(|min| number <= min) => return false,
                    _ => {}
                }
                match map.get("exclusiveMaximum") {
                    Some(Value::Number(v)) if v.as_f64().is_some_and(|v| number >= v) => return false,
                    Some(Value::Bool(true)) if max.is_some_and(|max| number >= max) => return false,
                    _ => {}
                }
                if let Some(Value::Number(factor)) = map.get("multipleOf")
                    && factor.as_f64().is_some_and(|factor| factor != 0.0 && (number / factor).fract() != 0.0)
                { return false; }
            }
            if let Some(text) = value.as_str() {
                let len = text.chars().count() as i64;
                if map.get("minLength").and_then(Value::as_i64).is_some_and(|min| len < min) { return false; }
                if map.get("maxLength").and_then(Value::as_i64).is_some_and(|max| len > max) { return false; }
                if map.contains_key("pattern") { return false; }
            }
            if let Some(items) = value.as_array() {
                if map.contains_key("unevaluatedItems") { return false; }
                if map.get("minItems").and_then(Value::as_i64).is_some_and(|min| (items.len() as i64) < min) { return false; }
                if map.get("maxItems").and_then(Value::as_i64).is_some_and(|max| (items.len() as i64) > max) { return false; }
                if map.get("uniqueItems") == Some(&Value::Bool(true)) {
                    for i in 0..items.len() {
                        if items[i + 1..].contains(&items[i]) { return false; }
                    }
                }
                let mut start = 0usize;
                if let Some(Value::Array(prefix)) = map.get("prefixItems") {
                    for (i, sub) in prefix.iter().enumerate() {
                        if let Some(item) = items.get(i) && !validate_schema(sub, item, root, depth + 1) { return false; }
                    }
                    start = prefix.len();
                }
                match map.get("items") {
                    Some(Value::Array(positional)) => {
                        for (i, sub) in positional.iter().enumerate() {
                            if let Some(item) = items.get(i) && !validate_schema(sub, item, root, depth + 1) { return false; }
                        }
                        if items.len() > positional.len() {
                            match map.get("additionalItems") {
                                Some(Value::Bool(false)) => return false,
                                Some(extra) => for item in &items[positional.len()..] {
                                    if !validate_schema(extra, item, root, depth + 1) { return false; }
                                },
                                None => {}
                            }
                        }
                    }
                    Some(subschema) => for item in items.iter().skip(start) {
                        if !validate_schema(subschema, item, root, depth + 1) { return false; }
                    },
                    None => {}
                }
                if let Some(contains) = map.get("contains") {
                    let count = items.iter().filter(|item| validate_schema(contains, item, root, depth + 1)).count() as i64;
                    let min = map.get("minContains").and_then(Value::as_i64).unwrap_or(1);
                    let max = map.get("maxContains").and_then(Value::as_i64);
                    if count < min || max.is_some_and(|max| count > max) { return false; }
                }
            }
            if let Some(object) = value.as_object() {
                if map.contains_key("patternProperties") || map.contains_key("unevaluatedProperties") { return false; }
                if map.get("minProperties").and_then(Value::as_i64).is_some_and(|min| (object.len() as i64) < min) { return false; }
                if map.get("maxProperties").and_then(Value::as_i64).is_some_and(|max| (object.len() as i64) > max) { return false; }
                let mut known = HashSet::new();
                if let Some(Value::Object(props)) = map.get("properties") {
                    for (key, sub) in props {
                        known.insert(key.clone());
                        if let Some(item) = object.get(key) && !validate_schema(sub, item, root, depth + 1) { return false; }
                    }
                }
                if let Some(Value::Array(required)) = map.get("required") {
                    for key in required {
                        if let Some(key) = key.as_str() && !object.contains_key(key) { return false; }
                    }
                }
                match map.get("additionalProperties") {
                    Some(Value::Bool(false)) => if object.keys().any(|k| !known.contains(k)) { return false; },
                    Some(extra) => for (key, item) in object {
                        if !known.contains(key) && !validate_schema(extra, item, root, depth + 1) { return false; }
                    },
                    None => {}
                }
                if let Some(names) = map.get("propertyNames")
                    && object.keys().any(|key| !validate_schema(names, &Value::String(key.clone()), root, depth + 1))
                { return false; }
                if let Some(Value::Object(deps)) = map.get("dependentRequired") {
                    for (key, reqs) in deps {
                        if object.contains_key(key) && let Some(reqs) = reqs.as_array()
                            && reqs.iter().any(|req| req.as_str().is_some_and(|r| !object.contains_key(r)))
                        { return false; }
                    }
                }
                if let Some(Value::Object(deps)) = map.get("dependentSchemas") {
                    for (key, sub) in deps {
                        if object.contains_key(key) && !validate_schema(sub, value, root, depth + 1) { return false; }
                    }
                }
                if let Some(Value::Object(deps)) = map.get("dependencies") {
                    for (key, dep) in deps {
                        if !object.contains_key(key) { continue; }
                        match dep {
                            Value::Array(reqs) => {
                                if reqs.iter().any(|req| req.as_str().is_some_and(|r| !object.contains_key(r))) { return false; }
                            }
                            _ => if !validate_schema(dep, value, root, depth + 1) { return false; },
                        }
                    }
                }
            }
            true
        }
        _ => false,
    }
}

// ── Prompt builders ───────────────────────────────────────────────────────

pub(super) fn extract_message_text(content: &Value) -> String {
    match content {
        Value::Array(items) => items.iter()
            .filter(|item| item["type"] == "text")
            .map(|item| item.get("text").map(string_content_or_empty).unwrap_or_default())
            .collect::<Vec<_>>().join("\n"),
        Value::Null => String::new(),
        other => js_str(other),
    }
}

fn string_content_or_empty(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        other => js_str(other),
    }
}

pub(super) fn serialize_tool_prompt(tools: &[Value], nonce: &str) -> String {
    if tools.is_empty() || nonce.is_empty() { return String::new(); }
    let mut lines = Vec::new();
    for tool in tools {
        let func = tool.get("function");
        let Some(name) = func.and_then(|f| f.get("name")).filter(|v| js_truthy(v)) else { continue };
        let name = js_str(name);
        let desc = func.and_then(|f| f.get("description")).and_then(Value::as_str).unwrap_or("");
        let params = match func.and_then(|f| f.get("parameters")) {
            Some(value) if value.is_object() => {
                let mut schema = value.as_object().cloned().unwrap_or_default();
                let mut properties = schema.get("properties").and_then(Value::as_object).cloned().unwrap_or_default();
                properties.insert("_nonce".into(), json!({"type": "string", "const": nonce}));
                schema.insert("properties".into(), Value::Object(properties));
                let mut required: Vec<Value> = schema.get("required").and_then(Value::as_array)
                    .map(|items| items.iter().filter(|v| v.is_string()).cloned().collect()).unwrap_or_default();
                if !required.iter().any(|v| v.as_str() == Some("_nonce")) { required.push(json!("_nonce")); }
                schema.insert("required".into(), Value::Array(required));
                serde_json::to_string(&Value::Object(schema)).unwrap_or_default()
            }
            Some(value) if js_truthy(value) => serde_json::to_string(value).unwrap_or_default(),
            _ => String::new(),
        };
        lines.push(format!("- {name}{}{}", if desc.is_empty() { String::new() } else { format!(": {desc}") },
            if params.is_empty() { String::new() } else { format!("\n  parameters: {params}") }));
    }
    if lines.is_empty() { return String::new(); }
    let mut out = vec![
        "You can call tools. To call a tool, output ONLY this exact block (no markdown fence):".to_string(),
        format!("<tool>{{\"name\": \"<tool_name>\", \"arguments\": {{ ... }}, \"_nonce\": \"{nonce}\"}}</tool>"),
        "Rules:".to_string(),
        "- Use exactly <tool>...</tool>. Do NOT use <tool:name>, <tool_call>, <name>, <parameter>, id=/name= attributes, <｜｜DSML｜｜> markers, or code fences.".to_string(),
        format!("- Include the secret binding \"_nonce\": \"{nonce}\" exactly as shown."),
        "- \"name\" must be one of the tools below; \"arguments\" must be a JSON object.".to_string(),
        "- When a tool is needed, emit the <tool> block instead of only describing the plan.".to_string(),
        "- Emit one <tool> block per call; you may put several blocks back to back.".to_string(),
        "- If your runtime forces DSML instead, every DSML invoke MUST include this exact binding:".to_string(),
        format!("<｜｜DSML｜｜ parameter name=\"_nonce\" string=\"true\">{nonce}</｜｜DSML｜｜ parameter>"),
        "  A DSML invoke without that binding is invalid and will be rejected.".to_string(),
        "- If no tool is needed, just answer normally without any <tool> block.".to_string(),
        String::new(),
        "Available tools:".to_string(),
    ];
    out.extend(lines);
    out.join("\n")
}

pub(super) fn build_tool_conversation_prompt(messages: &[Value], tool_system_prompt: &str) -> String {
    let mut system_parts = Vec::new();
    if !tool_system_prompt.is_empty() { system_parts.push(tool_system_prompt.to_string()); }
    let mut lines: Vec<String> = Vec::new();
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut saw_tool_activity = false;
    for message in messages {
        let role = message["role"].as_str().unwrap_or("");
        match role {
            "system" => {
                let text = extract_message_text(&message["content"]).trim().to_string();
                if !text.is_empty() { system_parts.push(text); }
            }
            "user" => {
                let text = extract_message_text(&message["content"]).trim().to_string();
                if !text.is_empty() { lines.push(format!("User: {text}")); }
            }
            "assistant" => {
                let text = extract_message_text(&message["content"]).trim().to_string();
                let calls = message["tool_calls"].as_array().cloned().unwrap_or_default();
                let mut parts = Vec::new();
                if !text.is_empty() { parts.push(text); }
                for call in &calls {
                    let name = call["function"]["name"].as_str().map(str::to_owned).unwrap_or_default();
                    let raw_args = call["function"].get("arguments");
                    let args = match raw_args {
                        Some(Value::String(s)) if !s.is_empty() => s.clone(),
                        Some(value) => {
                            let empty = json!({});
                            serde_json::to_string(if value.is_null() { &empty } else { value })
                                .unwrap_or_else(|_| "{}".into())
                        }
                        None => "{}".into(),
                    };
                    if let Some(id) = call.get("id").filter(|v| js_truthy(v)) {
                        call_names.insert(js_str(id), name.clone());
                    }
                    parts.push(format!("<tool>{{\"name\": {}, \"arguments\": {}}}</tool>",
                        serde_json::to_string(&name).unwrap_or_else(|_| "\"\"".into()), args));
                    saw_tool_activity = true;
                }
                if !parts.is_empty() { lines.push(format!("Assistant: {}", parts.join("\n"))); }
            }
            "tool" => {
                let text = extract_message_text(&message["content"]).trim().to_string();
                let mapped = message.get("tool_call_id").filter(|v| js_truthy(v))
                    .and_then(|id| call_names.get(&js_str(id))).filter(|name| !name.is_empty()).cloned();
                let name = mapped.or_else(|| message.get("name").filter(|v| js_truthy(v)).map(js_str))
                    .unwrap_or_else(|| "tool".into());
                lines.push(format!("Tool result ({name}): {}", if text.is_empty() { "(no output)" } else { &text }));
                saw_tool_activity = true;
            }
            _ => {}
        }
    }
    let mut parts = Vec::new();
    if !system_parts.is_empty() { parts.push(system_parts.join("\n\n")); }
    if !lines.is_empty() { parts.push(lines.join("\n\n")); }
    if saw_tool_activity {
        parts.push("Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded; perform the next step or give the final answer.".into());
    }
    remove_markdown_images(&parts.join("\n\n"))
}

pub(super) fn strip_markdown_images(text: &str) -> String { remove_markdown_images(text) }

fn remove_markdown_images(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(open) = rest.find("![") {
        out.push_str(&rest[..open]);
        let after = &rest[open + 2..];
        let mut matched = None;
        if let Some(close_alt) = after.find(']').filter(|idx| !after[..*idx].contains('\n')) {
            let after_alt = &after[close_alt + 1..];
            if after_alt.starts_with('(') {
                let after_paren = &after_alt[1..];
                if let Some(close) = after_paren.find(')').filter(|idx| !after_paren[..*idx].contains('\n')) {
                    matched = Some(&after_paren[close + 1..]);
                }
            }
        }
        if let Some(tail) = matched {
            rest = tail;
        } else {
            out.push_str("![");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

// ── Tag / attribute helpers ───────────────────────────────────────────────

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

fn find_ci(text: &str, from: usize, needle: &str) -> Option<usize> {
    let tb = text.as_bytes();
    let nb = needle.as_bytes();
    if nb.is_empty() { return (from <= tb.len()).then_some(from); }
    if from >= tb.len() || tb.len() - from < nb.len() { return None; }
    (from..=tb.len() - nb.len()).find(|&i| tb[i..i + nb.len()].eq_ignore_ascii_case(nb))
}

#[derive(Clone)]
struct TagToken {
    start: usize,
    end: usize,
    closing: bool,
    suffix: String,
    attrs: String,
}

fn tokenize_tool_tags(text: &str) -> Vec<TagToken> {
    let bytes = text.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' { i += 1; continue; }
        let start = i;
        let mut j = i + 1;
        let closing = bytes.get(j) == Some(&b'/');
        if closing { j += 1; }
        if bytes[j..].starts_with(b"tool_call") {
            j += "tool_call".len();
        } else if bytes[j..].starts_with(b"tool") {
            j += "tool".len();
        } else { i += 1; continue; }
        let mut suffix = String::new();
        if bytes.get(j) == Some(&b':') {
            let mut k = j + 1;
            while k < bytes.len() && (bytes[k].is_ascii_alphanumeric() || matches!(bytes[k], b'_' | b'.' | b'+' | b'-')) { k += 1; }
            if k > j + 1 { suffix = text[j + 1..k].to_string(); j = k; }
        }
        let mut attrs = String::new();
        let end;
        if bytes.get(j).is_some_and(|b| b.is_ascii_whitespace()) {
            let Some(gt_rel) = bytes[j..].iter().position(|b| *b == b'>') else { i += 1; continue; };
            let gt = j + gt_rel;
            attrs = text[j..gt].to_string();
            end = gt + 1;
        } else {
            let mut k = j;
            if bytes.get(k) == Some(&b'/') { k += 1; }
            if bytes.get(k) != Some(&b'>') { i += 1; continue; }
            end = k + 1;
        }
        tokens.push(TagToken { start, end, closing, suffix, attrs });
        i = end;
    }
    tokens
}

struct ToolBlock {
    open: TagToken,
    close: TagToken,
    inner_start: usize,
    inner_end: usize,
}

fn pair_tool_blocks(tokens: &[TagToken], text_len: usize) -> Vec<ToolBlock> {
    let mut blocks = Vec::new();
    let mut stack: Vec<TagToken> = Vec::new();
    for token in tokens {
        if !token.closing { stack.push(token.clone()); continue; }
        if let Some(open) = stack.pop() {
            blocks.push(ToolBlock { inner_start: open.end, inner_end: token.start, open, close: token.clone() });
        }
    }
    for open in stack.drain(..) {
        let synthetic = TagToken { start: text_len, end: text_len, closing: true, suffix: String::new(), attrs: String::new() };
        blocks.push(ToolBlock { inner_start: open.end, inner_end: text_len, open, close: synthetic });
    }
    blocks
}

fn get_attr(attrs: &str, name: &str) -> Option<String> {
    let mut from = 0;
    while from < attrs.len() {
        let pos = attrs[from..].find(name)? + from;
        let at = pos + name.len();
        if !boundary_before(attrs, pos) {
            from = pos + 1;
            while from < attrs.len() && !attrs.is_char_boundary(from) { from += 1; }
            continue;
        }
        let mut j = at;
        while j < attrs.len() && attrs[j..].chars().next().is_some_and(|c| c.is_whitespace()) {
            j += attrs[j..].chars().next().unwrap().len_utf8();
        }
        if attrs.as_bytes().get(j) != Some(&b'=') {
            from = at;
            while from < attrs.len() && !attrs.is_char_boundary(from) { from += 1; }
            continue;
        }
        j += 1;
        while j < attrs.len() && attrs[j..].chars().next().is_some_and(|c| c.is_whitespace()) {
            j += attrs[j..].chars().next().unwrap().len_utf8();
        }
        let quote = match attrs.as_bytes().get(j) { Some(b'"') => '"', Some(b'\'') => '\'', _ => {
            from = at;
            while from < attrs.len() && !attrs.is_char_boundary(from) { from += 1; }
            continue;
        }};
        j += 1;
        let mut value = String::new();
        let mut chars = attrs[j..].chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                if let Some(next) = chars.next() { value.push(next); }
                continue;
            }
            if ch == quote { return Some(value); }
            value.push(ch);
        }
        return Some(value);
    }
    None
}

fn get_xml_child(inner: &str, tag: &str) -> Option<String> {
    let mut from = 0;
    while from < inner.len() {
        let pos = find_ci(inner, from, &format!("<{tag}"))?;
        let after = pos + 1 + tag.len();
        if !inner.is_char_boundary(after) || !boundary_after(inner, after) {
            from = pos + 1;
            continue;
        }
        let Some(gt_rel) = inner[after..].find('>') else { return None };
        let content_start = after + gt_rel + 1;
        let close = format!("</{tag}>");
        let Some(close_rel) = find_ci(inner, content_start, &close) else {
            from = pos + 1;
            continue;
        };
        return Some(inner[content_start..close_rel].trim().to_string());
    }
    None
}

fn build_args_from_parameters(inner: &str) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    let mut found = false;
    let mut from = 0;
    while from < inner.len() {
        let Some(pos) = find_ci(inner, from, "<parameter") else { break };
        let after_word = pos + "<parameter".len();
        if !inner.is_char_boundary(after_word) || !boundary_after(inner, after_word) {
            from = pos + 1;
            continue;
        }
        let Some(gt_rel) = inner[after_word..].find('>') else { break };
        let gt = after_word + gt_rel;
        let mut attrs = &inner[after_word..gt];
        if attrs.ends_with('/') { attrs = &attrs[..attrs.len() - 1]; }
        let body_start = gt + 1;
        let mut body: Option<&str> = None;
        let mut match_end = body_start;
        if inner[body_start..].starts_with("</parameter>") {
            body = Some("");
            match_end = body_start + "</parameter>".len();
        } else {
            let close = find_ci(inner, body_start, "</parameter>");
            let next_open = find_ci(inner, body_start, "<parameter")
                .filter(|p| boundary_after(inner, *p + "<parameter".len()));
            if let Some(close) = close {
                if next_open.is_none_or(|next| close < next) {
                    body = Some(&inner[body_start..close]);
                    match_end = close + "</parameter>".len();
                }
            }
        }
        from = match_end;
        let Some(name) = get_attr(attrs, "name").filter(|n| !n.is_empty()) else { continue };
        let value = get_attr(attrs, "content")
            .or_else(|| body.map(|b| b.trim().to_string()))
            .unwrap_or_default();
        out.insert(name, Value::String(value));
        found = true;
    }
    found.then_some(out)
}

fn salvage_leading_json_object(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let start = bytes.iter().position(|b| *b == b'{')?;
    let mut depth = 0i32;
    let mut quote = 0u8;
    let mut escaped = false;
    for i in start..bytes.len() {
        let ch = bytes[i];
        if escaped { escaped = false; continue; }
        if quote != 0 {
            if ch == b'\\' { escaped = true; }
            else if ch == quote { quote = 0; }
            continue;
        }
        if ch == b'"' || ch == b'\'' { quote = ch; continue; }
        if ch == b'{' { depth += 1; continue; }
        if ch == b'}' {
            depth -= 1;
            if depth == 0 { return Some(&text[start..=i]); }
        }
    }
    None
}

fn schema_param_map(tools: &[Value]) -> Vec<(String, HashSet<String>)> {
    let mut map: Vec<(String, HashSet<String>)> = Vec::new();
    for tool in tools {
        let Some(func) = tool.get("function").and_then(Value::as_object) else { continue };
        let Some(name) = func.get("name").filter(|v| js_truthy(v)) else { continue };
        let name = js_str(name);
        let keys: HashSet<String> = func.get("parameters").and_then(|p| p.get("properties"))
            .and_then(Value::as_object)
            .map(|props| props.keys().cloned().collect()).unwrap_or_default();
        if let Some(existing) = map.iter_mut().find(|(n, _)| *n == name) {
            existing.1 = keys;
        } else {
            map.push((name, keys));
        }
    }
    map
}

fn extract_call(
    tag_name: &str, inner_raw: &str, requested: &[RequestedTool], schema_map: &[(String, HashSet<String>)],
) -> Option<(String, String)> {
    let inner = inner_raw.trim();
    let name_child_raw = get_xml_child(inner, "name");
    let name_child = name_child_raw.clone().filter(|s| !s.is_empty());
    let args_child_raw = get_xml_child(inner, "arguments").or_else(|| get_xml_child(inner, "parameters"));
    let args_child_truthy = args_child_raw.as_deref().is_some_and(|s| !s.is_empty());
    let param_obj = if args_child_truthy { None } else { build_args_from_parameters(inner) };
    let has_xml_children = name_child.is_some() || args_child_truthy || param_obj.is_some();
    let mut json = if has_xml_children { None } else { parse_loose_json_object(inner) };
    if json.is_none() && !has_xml_children && let Some(salvaged) = salvage_leading_json_object(inner) {
        json = parse_loose_json_object(salvaged);
    }
    let json_name = json.as_ref().and_then(|j| {
        j.get("name").and_then(Value::as_str).filter(|s| !s.is_empty())
            .or_else(|| j.get("type").and_then(Value::as_str).filter(|s| !s.is_empty()))
            .map(str::to_owned)
    });
    let child_resolved = name_child.as_deref().and_then(|n| resolve_requested_tool_name(n, requested));
    let json_resolved = json_name.as_deref().and_then(|n| resolve_requested_tool_name(n, requested));
    let tag_resolved = (!tag_name.is_empty()).then(|| resolve_requested_tool_name(tag_name, requested)).flatten();
    let mut name: Option<String> = None;
    let mut name_from_tag = false;
    let mut pick = |candidate: Option<String>, from_tag: bool| {
        if name.is_none() && let Some(value) = candidate {
            name = Some(value);
            name_from_tag = from_tag;
        }
    };
    pick(child_resolved, false);
    pick(json_resolved, false);
    pick(tag_resolved, true);
    pick(name_child.clone(), false);
    pick(json_name.clone(), false);
    pick((!tag_name.is_empty()).then(|| tag_name.to_string()), true);
    if name.is_none() && tag_name.is_empty() && let Some(j) = &json
        && let Some(command) = j.get("command").and_then(Value::as_str).filter(|s| !s.is_empty())
        && let Some(resolved) = resolve_requested_tool_name(command, requested)
    {
        name = Some(resolved);
        name_from_tag = false;
    }
    if name.is_none() && let Some(params) = &param_obj && !schema_map.is_empty() {
        let extracted: Vec<&String> = params.keys().collect();
        if !extracted.is_empty() {
            let candidates: Vec<&String> = schema_map.iter().filter(|(_, keys)| {
                !keys.is_empty() && extracted.iter().all(|k| keys.contains(*k))
            }).map(|(n, _)| n).collect();
            if candidates.len() == 1 {
                name = Some(candidates[0].clone());
                name_from_tag = false;
            }
        }
    }
    let name = name?;
    let args_value = if args_child_truthy {
        let args_child = args_child_raw.unwrap_or_default();
        parse_loose_json_object(&args_child).unwrap_or(Value::String(args_child))
    } else if let Some(params) = param_obj {
        Value::Object(params)
    } else if let Some(j) = &json {
        if let Some(value) = j.get("arguments") { value.clone() }
        else if let Some(value) = j.get("params") { value.clone() }
        else if name_from_tag { j.clone() }
        else {
            let mut rest = j.as_object().cloned().unwrap_or_default();
            for key in ["name", "type", "id", "command", "arguments", "params"] { rest.remove(key); }
            Value::Object(rest)
        }
    } else { json!({}) };
    Some((name, to_arguments_string(Some(&args_value))))
}

// ── Double-pipe DSML dialect ──────────────────────────────────────────────

fn is_dsml_pipe(c: char) -> bool { c == '｜' || c == '|' }

fn match_dsml_mark(text: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    let mut consumed = 0;
    for _ in 0..2 {
        let (i, c) = chars.next()?;
        if !is_dsml_pipe(c) { return None; }
        consumed = i + c.len_utf8();
    }
    let rest = &text[consumed..];
    if rest.len() < 4 || !rest.as_bytes()[..4].eq_ignore_ascii_case(b"DSML") { return None; }
    consumed += 4;
    let mut count = 0;
    for c in text[consumed..].chars() {
        if !is_dsml_pipe(c) { break; }
        consumed += c.len_utf8();
        count += 1;
        if count == 2 { return Some(consumed); }
    }
    None
}

fn match_single_full_mark_mode(text: &str, ci: bool) -> Option<usize> {
    for mark in ["｜｜DSML｜｜", "|DSML|"] {
        if text.len() >= mark.len()
            && (if ci { text.as_bytes()[..mark.len()].eq_ignore_ascii_case(mark.as_bytes()) }
                else { text.starts_with(mark) })
        {
            return Some(mark.len());
        }
    }
    None
}

fn match_single_full_mark(text: &str) -> Option<usize> { match_single_full_mark_mode(text, false) }
fn match_single_full_mark_ci(text: &str) -> Option<usize> { match_single_full_mark_mode(text, true) }

fn starts_with_ci_at(text: &str, pos: usize, word: &str) -> bool {
    text.len() >= pos + word.len() && text.as_bytes()[pos..pos + word.len()].eq_ignore_ascii_case(word.as_bytes())
}

fn skip_ws(text: &str, mut pos: usize) -> usize {
    while pos < text.len() {
        let Some(ch) = text[pos..].chars().next() else { break };
        if !ch.is_whitespace() { break; }
        pos += ch.len_utf8();
    }
    pos
}

fn kind_at(text: &str, pos: usize) -> Option<(&'static str, usize)> {
    for kind in ["calls", "invoke", "parameter"] {
        if text.len() >= pos + kind.len()
            && text.as_bytes()[pos..pos + kind.len()].eq_ignore_ascii_case(kind.as_bytes())
        {
            return Some((kind, pos + kind.len()));
        }
    }
    None
}

fn has_dsml_tags(text: &str) -> bool {
    let mut pos = 0;
    while let Some(open) = text[pos..].find('<') {
        let at = pos + open;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { j += 1; }
        let Some(mark_len) = match_dsml_mark(&text[j..]) else {
            pos = at + 1;
            continue;
        };
        j += mark_len;
        j = skip_ws(text, j);
        if let Some((_, end)) = kind_at(text, j) && boundary_after(text, end) {
            return true;
        }
        pos = at + 1;
    }
    false
}

struct DsmlTag {
    start: usize,
    end: usize,
    attrs: String,
}

fn collect_dsml_tags(source: &str, kind: &str, base: usize) -> Vec<DsmlTag> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < source.len() {
        let Some(open) = source[pos..].find('<') else { break };
        let at = pos + open;
        let absorbed = at;
        let mut j = at + 1;
        let leading_close = source.as_bytes().get(j) == Some(&b'/');
        if leading_close { j += 1; }
        let Some(mark_len) = match_dsml_mark(&source[j..]) else { pos = absorbed + 1; continue };
        j += mark_len;
        let after_mark = j;
        j = skip_ws(source, j);
        if let Some((matched, end)) = kind_at(source, j)
            && matched == kind
            && boundary_after(source, end)
        {
            let Some(gt_rel) = source[end..].find('>') else { pos = absorbed + 1; continue };
            let gt = end + gt_rel;
            out.push(DsmlTag { start: base + absorbed, end: base + gt + 1, attrs: source[end..gt].to_string() });
            pos = gt + 1;
            continue;
        }
        // Second form: <MARK/ kind>
        if !leading_close {
            let mut k = after_mark;
            k = skip_ws(source, k);
            if source.as_bytes().get(k) == Some(&b'/') {
                k += 1;
                k = skip_ws(source, k);
                if source.len() >= k + kind.len() && source.as_bytes()[k..k + kind.len()].eq_ignore_ascii_case(kind.as_bytes()) {
                    let after = skip_ws(source, k + kind.len());
                    if source.as_bytes().get(after) == Some(&b'>') {
                        out.push(DsmlTag { start: base + absorbed, end: base + after + 1, attrs: String::new() });
                        pos = after + 1;
                        continue;
                    }
                }
            }
        }
        pos = absorbed + 1;
    }
    out
}

struct DsmlCall {
    start: usize,
    end: usize,
    name: String,
    args: Map<String, Value>,
}

fn build_dsml_call(
    open: &DsmlTag, close: Option<&DsmlTag>, text: &str, text_end: usize, requested: &[RequestedTool],
) -> Option<DsmlCall> {
    let raw_name = get_attr(&open.attrs, "name").filter(|s| !s.is_empty())?;
    let inner_end = close.map_or(text_end, |c| c.start);
    let inner = &text[open.end..inner_end];
    let ptags = collect_dsml_tags(inner, "parameter", open.end);
    let mut args = Map::new();
    let mut consumed_end = open.end;
    for (k, p_open) in ptags.iter().enumerate() {
        let Some(p_name) = get_attr(&p_open.attrs, "name").filter(|s| !s.is_empty()) else { continue };
        let p_close = ptags.get(k + 1);
        let body_end = p_close.map_or(inner_end, |c| c.start);
        let raw_body = text[p_open.end..body_end].trim();
        let value = if !raw_body.is_empty() { raw_body.to_string() }
            else { get_attr(&p_open.attrs, "content").unwrap_or_default() };
        args.insert(p_name, Value::String(value));
        consumed_end = p_close.map_or(inner_end, |c| c.end);
    }
    if !args.values().any(|v| v.as_str() != Some("")) { return None; }
    let name = resolve_requested_tool_name(&raw_name, requested).unwrap_or(raw_name);
    Some(DsmlCall { start: open.start, end: close.map_or(consumed_end, |c| c.end), name, args })
}

struct DsmlParsed { calls: Vec<DsmlCall>, strip: Vec<Range> }

fn find_calls_open(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut pos = from;
    while pos < text.len() {
        let at = pos + text[pos..].find('<')?;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { pos = at + 1; continue; }
        let Some(mark_len) = match_dsml_mark(&text[j..]) else { pos = at + 1; continue; };
        j += mark_len;
        j = skip_ws(text, j);
        if text.len() >= j + 5 && text.as_bytes()[j..j + 5].eq_ignore_ascii_case(b"calls") {
            let after = skip_ws(text, j + 5);
            if text.as_bytes().get(after) == Some(&b'>') { return Some((at, after + 1)); }
        }
        pos = at + 1;
    }
    None
}

fn find_calls_close(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut pos = from;
    while pos < text.len() {
        let at = pos + text[pos..].find('<')?;
        let mut j = at + 1;
        let closing_slash = text.as_bytes().get(j) == Some(&b'/');
        if closing_slash { j += 1; }
        let Some(mark_len) = match_dsml_mark(&text[j..]) else { pos = at + 1; continue; };
        j += mark_len;
        let mut k = skip_ws(text, j);
        let mut valid = false;
        if closing_slash {
            if text.len() >= k + 5 && text.as_bytes()[k..k + 5].eq_ignore_ascii_case(b"calls") {
                k = skip_ws(text, k + 5);
                if text.as_bytes().get(k) == Some(&b'>') { valid = true; k += 1; }
            }
        } else if text.as_bytes().get(k) == Some(&b'/') {
            k = skip_ws(text, k + 1);
            if text.len() >= k + 5 && text.as_bytes()[k..k + 5].eq_ignore_ascii_case(b"calls") {
                k = skip_ws(text, k + 5);
                if text.as_bytes().get(k) == Some(&b'>') { valid = true; k += 1; }
            }
        }
        if valid { return Some((at, k)); }
        pos = at + 1;
    }
    None
}

fn parse_dsml_blocks(text: &str, requested: &[RequestedTool]) -> DsmlParsed {
    let mut calls: Vec<DsmlCall> = Vec::new();
    let mut strip: Vec<Range> = Vec::new();
    let mut envelopes: Vec<Range> = Vec::new();
    let mut pos = 0;
    while let Some((open_start, open_end)) = find_calls_open(text, pos) {
        let Some((close_start, close_end)) = find_calls_close(text, open_end) else { break };
        let body = &text[open_end..close_start];
        let body_base = if body.is_empty() { open_start } else { open_end };
        envelopes.push(Range { start: open_start, end: close_end });
        strip.push(Range { start: open_start, end: body_base });
        strip.push(Range { start: close_start, end: close_end });
        let tags = collect_dsml_tags(body, "invoke", body_base);
        let mut i = 0;
        while i < tags.len() {
            if get_attr(&tags[i].attrs, "name").is_none_or(|s| s.is_empty()) { i += 1; continue; }
            let next = tags.get(i + 1);
            if let Some(call) = build_dsml_call(&tags[i], next, text, body_base + body.len(), requested) {
                calls.push(call);
            }
            i += if next.is_some() { 2 } else { 1 };
        }
        pos = close_end;
    }
    let root_tags: Vec<DsmlTag> = collect_dsml_tags(text, "invoke", 0).into_iter()
        .filter(|tag| !envelopes.iter().any(|env| tag.start >= env.start && tag.end <= env.end)).collect();
    let mut i = 0;
    while i < root_tags.len() {
        if get_attr(&root_tags[i].attrs, "name").is_none_or(|s| s.is_empty()) { i += 1; continue; }
        let next = root_tags.get(i + 1);
        if let Some(call) = build_dsml_call(&root_tags[i], next, text, text.len(), requested) {
            calls.push(call);
        }
        i += if next.is_some() { 2 } else { 1 };
    }
    calls.sort_by_key(|call| call.start);
    DsmlParsed { calls, strip }
}

fn strip_dsml_any_tags(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let mut j = at + 1;
        let leading_close = text.as_bytes().get(j) == Some(&b'/');
        if leading_close { j += 1; }
        let Some(mark_len) = match_dsml_mark(&text[j..]) else { pos = at + 1; continue; };
        j += mark_len;
        j = skip_ws(text, j);
        let mut valid = false;
        let mut end = 0;
        if let Some((_kind, kind_end)) = kind_at(text, j) {
            if boundary_after(text, kind_end) && let Some(gt) = text[kind_end..].find('>') {
                valid = true;
                end = kind_end + gt + 1;
            }
        }
        if !valid && !leading_close {
            let mut k = skip_ws(text, at + 1 + mark_len);
            if text.as_bytes().get(k) == Some(&b'/') {
                k = skip_ws(text, k + 1);
                if let Some((_, kind_end)) = kind_at(text, k) {
                    let after = skip_ws(text, kind_end);
                    if text.as_bytes().get(after) == Some(&b'>') { valid = true; end = after + 1; }
                }
            }
        }
        if valid {
            out.push_str(&text[last..at]);
            last = end;
            pos = end;
        } else {
            pos = at + 1;
        }
    }
    out.push_str(&text[last..]);
    out
}

// ── Normalizers ───────────────────────────────────────────────────────────

fn match_pipe_mark_range(text: &str, min: usize, max: usize) -> Option<usize> {
    let mut idx = 0usize;
    let mut count = 0usize;
    while count < max {
        let Some(ch) = text[idx..].chars().next() else { break };
        if !is_dsml_pipe(ch) { break; }
        idx += ch.len_utf8();
        count += 1;
    }
    if count < min { return None; }
    if text.len() < idx + 4 || !text.as_bytes()[idx..idx + 4].eq_ignore_ascii_case(b"DSML") { return None; }
    idx += 4;
    let mut trailing = 0usize;
    while trailing < max {
        let Some(ch) = text[idx..].chars().next() else { break };
        if !is_dsml_pipe(ch) { break; }
        idx += ch.len_utf8();
        trailing += 1;
    }
    (trailing >= min).then_some(idx)
}

fn word_at_ci<'a>(text: &str, pos: usize, words: &[&'a str]) -> Option<(&'a str, usize)> {
    for word in words {
        if text.len() >= pos + word.len()
            && text.as_bytes()[pos..pos + word.len()].eq_ignore_ascii_case(word.as_bytes())
        {
            return Some((*word, pos + word.len()));
        }
    }
    None
}

fn replace_dsml_invoke_open(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_pipe_mark_range(&text[at + 1..], 1, 2) else { pos = at + 1; continue; };
        let mut j = at + 1 + mark_len;
        let ws_start = j;
        j = skip_ws(text, j);
        if j == ws_start { pos = at + 1; continue; }
        let Some((kind, word_end)) = word_at_ci(text, j, &["calls", "invoke", "parameter"]) else { pos = at + 1; continue; };
        let Some(gt_rel) = text[word_end..].find('>') else { pos = at + 1; continue; };
        let gt = word_end + gt_rel;
        let attrs = &text[word_end..gt];
        let replacement = if kind == "calls" { String::new() } else {
            let name_attr = get_attr(attrs, "name").map_or_else(String::new, |name| format!(" name=\"{name}\""));
            if kind == "invoke" { format!("<tool{name_attr}>") } else { format!("<parameter{name_attr}>") }
        };
        out.push_str(&text[last..at]);
        out.push_str(&replacement);
        last = gt + 1;
        pos = gt + 1;
    }
    out.push_str(&text[last..]);
    out
}

fn replace_dsml_invoke_close(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        if text.as_bytes().get(at + 1) != Some(&b'/') { pos = at + 1; continue; }
        let Some(mark_len) = match_pipe_mark_range(&text[at + 2..], 1, 2) else { pos = at + 1; continue; };
        let mut j = at + 2 + mark_len;
        let ws_start = j;
        j = skip_ws(text, j);
        if j == ws_start { pos = at + 1; continue; }
        let Some((kind, word_end)) = word_at_ci(text, j, &["calls", "invoke", "parameter"]) else { pos = at + 1; continue; };
        let after = skip_ws(text, word_end);
        if text.as_bytes().get(after) != Some(&b'>') { pos = at + 1; continue; }
        let replacement = match kind {
            "calls" => "",
            "invoke" => "</tool>",
            _ => "</parameter>",
        };
        out.push_str(&text[last..at]);
        out.push_str(replacement);
        last = after + 1;
        pos = after + 1;
    }
    out.push_str(&text[last..]);
    out
}

fn normalize_dsml_invoke_markup(text: &str) -> String {
    if !text.contains("DSML") { return text.to_string(); }
    let opens = replace_dsml_invoke_open(text);
    replace_dsml_invoke_close(&opens)
}

fn strip_trailing_disclaimer(text: &str) -> String {
    let trimmed = text.trim_end();
    if trimmed.len() >= DISCLAIMER.len() && trimmed.is_char_boundary(trimmed.len() - DISCLAIMER.len())
        && trimmed[trimmed.len() - DISCLAIMER.len()..].eq_ignore_ascii_case(DISCLAIMER)
    {
        return trimmed[..trimmed.len() - DISCLAIMER.len()].trim_end().to_string();
    }
    text.to_string()
}

fn contains_tag_ci(text: &str, tag: &str) -> bool {
    let needle = format!("<{tag}");
    let mut from = 0;
    while let Some(pos) = find_ci(text, from, &needle) {
        if boundary_after(text, pos + needle.len()) { return true; }
        from = pos + 1;
        while from < text.len() && !text.is_char_boundary(from) { from += 1; }
    }
    false
}

fn contains_closing_ci(text: &str, tags: &[&str]) -> bool {
    for tag in tags {
        let needle = format!("</{tag}>");
        if find_ci(text, 0, &needle).is_some() { return true; }
    }
    false
}

fn contains_pipe_mark_any(text: &str) -> bool {
    let mut pos = 0;
    while pos < text.len() {
        let Some(i) = text[pos..].find(|c: char| is_dsml_pipe(c)) else { break };
        let at = pos + i;
        if match_pipe_mark_range(&text[at..], 1, 2).is_some() { return true; }
        pos = at + text[at..].chars().next().unwrap().len_utf8();
    }
    false
}

fn remove_dsml_envelope_tags(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { j += 1; }
        let Some(mark_len) = match_pipe_mark_range(&text[j..], 1, 2) else { pos = at + 1; continue; };
        j += mark_len;
        j = skip_ws(text, j);
        let Some((_, end)) = word_at_ci(text, j, &["calls", "tool_calls", "function_calls"]) else { pos = at + 1; continue; };
        if text.as_bytes().get(end) != Some(&b'>') { pos = at + 1; continue; }
        out.push_str(&text[last..at]);
        last = end + 1;
        pos = end + 1;
    }
    out.push_str(&text[last..]);
    out
}

fn replace_dsml_prefix_tags(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let mut j = at + 1;
        let closing = text.as_bytes().get(j) == Some(&b'/');
        if closing { j += 1; }
        if let Some(mark_len) = match_pipe_mark_range(&text[j..], 1, 2) {
            let after_mark = skip_ws(text, j + mark_len);
            if let Some((kind, end)) = word_at_ci(text, after_mark, &["invoke", "parameter"])
                && boundary_after(text, end)
            {
                out.push_str(&text[last..at]);
                out.push_str(if closing { "</" } else { "<" });
                out.push_str(if kind == "invoke" { "tool" } else { "parameter" });
                last = end;
                pos = end;
                continue;
            }
        }
        if let Some((kind, end)) = word_at_ci(text, j, &["invoke", "parameter"])
            && boundary_after(text, end)
        {
            out.push_str(&text[last..at]);
            out.push_str(if closing { "</" } else { "<" });
            out.push_str(if kind == "invoke" { "tool" } else { "parameter" });
            last = end;
            pos = end;
            continue;
        }
        pos = at + 1;
    }
    out.push_str(&text[last..]);
    out
}

fn strip_closing_after_brace(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(brace_rel) = text[pos..].find('}') else { break };
        let brace = pos + brace_rel;
        let tag_start = skip_ws(text, brace + 1);
        if text.as_bytes().get(tag_start) == Some(&b'<') && text.as_bytes().get(tag_start + 1) == Some(&b'/')
            && let Some((_, end)) = word_at_ci(text, tag_start + 2, &["parameter", "invoke", "calls", "tool_calls", "function_calls"])
            && text.as_bytes().get(end) == Some(&b'>')
        {
            out.push_str(&text[last..tag_start]);
            last = end + 1;
            pos = end + 1;
            continue;
        }
        pos = brace + 1;
    }
    out.push_str(&text[last..]);
    out
}

fn wrap_bare_parameter_blocks(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(rel) = find_ci(text, pos, "<parameter") else { break };
        let at = rel;
        if !boundary_after(text, at + "<parameter".len()) { pos = at + 1; continue; }
        let mut cursor = at;
        let mut end_ok = None;
        loop {
            let Some(close_rel) = find_ci(text, cursor + "<parameter".len(), "</parameter>") else { break };
            let after = skip_ws(text, close_rel + "</parameter>".len());
            if text[after..].starts_with("<parameter") && boundary_after(text, after + "<parameter".len()) {
                cursor = after;
                continue;
            }
            end_ok = Some(after);
            break;
        }
        if let Some(end) = end_ok {
            out.push_str(&text[last..at]);
            out.push_str("<tool>");
            out.push_str(&text[at..end]);
            out.push_str("</tool>");
            last = end;
            pos = end;
        } else {
            pos = at + 1;
        }
    }
    out.push_str(&text[last..]);
    out
}

fn normalize_deepseek_markup(text: &str) -> String {
    let mut current = normalize_dsml_invoke_markup(text);
    let triggered = contains_pipe_mark_any(&current)
        || contains_tag_ci(&current, "parameter")
        || contains_closing_ci(&current, &["parameter", "invoke", "arguments", "calls", "tool_calls", "function_calls"])
        || current.contains(DISCLAIMER);
    if !triggered { return current; }
    current = strip_trailing_disclaimer(&current);
    current = remove_dsml_envelope_tags(&current);
    current = replace_dsml_prefix_tags(&current);
    current = strip_closing_after_brace(&current);
    if contains_tag_ci(&current, "parameter") && !contains_tag_ci(&current, "tool") {
        current = wrap_bare_parameter_blocks(&current);
    }
    current
}

// ── Native token + single/full DSML dialects ──────────────────────────────

const BEGIN: [&str; 2] = ["<|tool_call_begin|>", "<｜tool▁call▁begin｜>"];
const ARG_BEGIN: [&str; 2] = ["<|tool_call_argument_begin|>", "<｜tool▁call▁argument▁begin｜>"];
const ARG_END: [&str; 2] = ["<|tool_call_argument_end|>", "<｜tool▁call▁argument▁end｜>"];
const CALL_END: [&str; 2] = ["<|tool_call_end|>", "<｜tool▁call▁end｜>"];

fn find_earliest<'a>(text: &str, from: usize, needles: &[&'a str]) -> Option<(usize, usize)> {
    let mut best: Option<(usize, usize)> = None;
    for (index, needle) in needles.iter().enumerate() {
        if let Some(pos) = text[from..].find(*needle) {
            let at = from + pos;
            if best.is_none_or(|(b, _)| at < b) { best = Some((at, index)); }
        }
    }
    best
}

fn normalize_native_arguments(args: &Value, name: &str, ctx: &ToolContext) -> Value {
    let Some(function) = ctx.tools.iter().find_map(|tool| {
        let func = tool.get("function")?.as_object()?;
        (func.get("name").and_then(Value::as_str) == Some(name)).then_some(func)
    }) else { return args.clone() };
    let Some(properties) = function.get("parameters").and_then(|p| p.get("properties")).and_then(Value::as_object) else {
        return args.clone();
    };
    let Some(map) = args.as_object() else { return args.clone() };
    let mut out = map.clone();
    for (key, value) in out.iter_mut() {
        if properties.get(key).and_then(|p| p.get("type")).and_then(Value::as_str) == Some("string")
            && !value.is_string()
        {
            *value = Value::String(serde_json::to_string(value).unwrap_or_else(|_| "null".into()));
        }
    }
    Value::Object(out)
}

fn collect_native_tokens(text: &str, id_seed: &str, ctx: &ToolContext) -> (Vec<Value>, Vec<Range>) {
    let mut calls = Vec::new();
    let mut ranges = Vec::new();
    let mut pos = 0usize;
    while pos < text.len() {
        let Some((start, begin_index)) = find_earliest(text, pos, &BEGIN) else { break };
        let mut j = start + BEGIN[begin_index].len();
        j = skip_ws(text, j);
        let name_start = j;
        while j < text.len() {
            let Some(ch) = text[j..].chars().next() else { break };
            if ch == '<' || ch.is_whitespace() { break; }
            j += ch.len_utf8();
        }
        if j == name_start { pos = start + 1; continue; }
        let name = &text[name_start..j];
        j = skip_ws(text, j);
        let Some(arg_index) = ARG_BEGIN.iter().position(|token| text[j..].starts_with(*token)) else {
            pos = start + 1;
            continue;
        };
        let body_start = j + ARG_BEGIN[arg_index].len();
        let mut search = body_start;
        let mut found = None;
        while let Some((end_start, _)) = find_earliest(text, search, &ARG_END) {
            let end_index = ARG_END.iter().position(|token| text[end_start..].starts_with(*token)).unwrap();
            let after_end = skip_ws(text, end_start + ARG_END[end_index].len());
            if let Some(call_index) = CALL_END.iter().position(|token| text[after_end..].starts_with(*token)) {
                found = Some((end_start, after_end + CALL_END[call_index].len()));
                break;
            }
            search = end_start + ARG_END[end_index].len();
        }
        let Some((body_end, match_end)) = found else { pos = start + 1; continue; };
        let Some(resolved) = resolve_requested_tool_name(name, &ctx.requested) else { pos = match_end; continue; };
        let raw = text[body_start..body_end].trim();
        let Ok(parsed) = serde_json::from_str::<Value>(raw) else { pos = match_end; continue; };
        if !parsed.is_object() { pos = match_end; continue; }
        let normalized = normalize_native_arguments(&parsed, &resolved, ctx);
        calls.push(json!({"id": format!("{id_seed}_{}", calls.len()), "type": "function", "function": {
            "name": resolved, "arguments": serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".into())
        }}));
        ranges.push(Range { start, end: match_end });
        pos = match_end;
    }
    (calls, ranges)
}

fn collect_single_full_parameters(body: &str) -> (Map<String, Value>, bool) {
    let mut args = Map::new();
    let mut found = false;
    let mut pos = 0usize;
    while pos < body.len() {
        let Some(open) = body[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark_ci(&body[at + 1..]) else { pos = at + 1; continue; };
        let after_mark = at + 1 + mark_len;
        if !starts_with_ci_at(body, after_mark, "parameter") { pos = at + 1; continue; }
        let after_kind = after_mark + "parameter".len();
        if !boundary_after(body, after_kind) { pos = at + 1; continue; }
        let Some(gt_rel) = body[after_kind..].find('>') else { pos = at + 1; continue; };
        let gt = after_kind + gt_rel;
        let attrs = &body[after_kind..gt];
        let body_start = gt + 1;
        let mut search = body_start;
        let mut close: Option<(usize, usize)> = None;
        while let Some(rel) = body[search..].find('<') {
            let c = search + rel;
            let candidate = &body[c..];
            let closing_slash = candidate.starts_with("</");
            let marker_start = if closing_slash { c + 2 } else { c + 1 };
            if let Some(m) = match_single_full_mark_ci(&body[marker_start..])
                && starts_with_ci_at(body, marker_start + m, "parameter")
            {
                let after = skip_ws(body, marker_start + m + "parameter".len());
                if body.as_bytes().get(after) == Some(&b'>') {
                    if closing_slash { close = Some((c, after + 1)); break; }
                    // An opening parameter tag without a close ends the lazy body at this tag.
                    close = Some((c, after + 1));
                    break;
                }
            }
            search = c + 1;
        }
        let Some((close_start, close_end)) = close else { pos = at + 1; continue; };
        pos = close_end;
        let Some(name) = get_attr(attrs, "name").filter(|n| !n.is_empty()) else { continue };
        let raw = body[body_start..close_start].trim();
        let value = match serde_json::from_str::<Value>(raw) {
            Ok(parsed) if !parsed.is_null() => parsed,
            _ => Value::String(raw.to_string()),
        };
        args.insert(name, value);
        found = true;
    }
    (args, found)
}

fn collect_single_full_calls(text: &str, id_seed: &str, ctx: &ToolContext) -> (Vec<Value>, Vec<Range>) {
    let mut calls = Vec::new();
    let mut ranges = Vec::new();
    let mut pos = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark_ci(&text[at + 1..]) else { pos = at + 1; continue; };
        let after_mark = at + 1 + mark_len;
        if !starts_with_ci_at(text, after_mark, "invoke") { pos = at + 1; continue; }
        let after_kind = after_mark + "invoke".len();
        if !boundary_after(text, after_kind) { pos = at + 1; continue; }
        let Some(gt_rel) = text[after_kind..].find('>') else { pos = at + 1; continue; };
        let gt = after_kind + gt_rel;
        let attrs = &text[after_kind..gt];
        let body_start = gt + 1;
        let mut search = body_start;
        let mut close: Option<(usize, usize)> = None;
        while let Some(rel) = text[search..].find("</") {
            let c = search + rel;
            if let Some(m) = match_single_full_mark_ci(&text[c + 2..])
                && starts_with_ci_at(text, c + 2 + m, "invoke")
            {
                let after = skip_ws(text, c + 2 + m + "invoke".len());
                if text.as_bytes().get(after) == Some(&b'>') { close = Some((c, after + 1)); break; }
            }
            search = c + 2;
        }
        let Some((close_start, close_end)) = close else { pos = at + 1; continue; };
        pos = close_end;
        let Some(name) = get_attr(attrs, "name").filter(|n| !n.is_empty()) else { continue };
        let Some(resolved) = resolve_requested_tool_name(&name, &ctx.requested) else { continue };
        let body = &text[body_start..close_start];
        let (args, found) = collect_single_full_parameters(body);
        if !found && !body.trim().is_empty() { continue; }
        let normalized = normalize_native_arguments(&Value::Object(args), &resolved, ctx);
        calls.push(json!({"id": format!("{id_seed}_{}", calls.len()), "type": "function", "function": {
            "name": resolved, "arguments": serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".into())
        }}));
        ranges.push(Range { start: at, end: close_end });
    }
    (calls, ranges)
}

fn has_dsml_token_pair(text: &str) -> bool {
    let mut pos = 0;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark_ci(&text[at + 1..]) else { pos = at + 1; continue; };
        let after_mark = at + 1 + mark_len;
        let Some((_, end)) = word_at_ci(text, after_mark, &["calls", "call", "invoke", "parameter"]) else { pos = at + 1; continue; };
        if !boundary_after(text, end) { pos = at + 1; continue; }
        let Some(gt_rel) = text[end..].find('>') else { pos = at + 1; continue; };
        let body_start = end + gt_rel + 1;
        let mut search = body_start;
        while let Some(rel) = text[search..].find("</") {
            let c = search + rel;
            if let Some(m) = match_single_full_mark_ci(&text[c + 2..])
                && let Some((_, k_end)) = word_at_ci(text, c + 2 + m, &["calls", "call", "invoke", "parameter"])
            {
                let after = skip_ws(text, k_end);
                if text.as_bytes().get(after) == Some(&b'>') { return true; }
            }
            search = c + 2;
        }
        pos = at + 1;
    }
    false
}

fn extend_ranges_for_single_full_wrapper(text: &str, ranges: &mut Vec<Range>) {
    let mut pos = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark_ci(&text[at + 1..]) else { pos = at + 1; continue; };
        let mut j = at + 1 + mark_len;
        if text.len() < j + 5 || !text.as_bytes()[j..j + 5].eq_ignore_ascii_case(b"calls") { pos = at + 1; continue; }
        let open_end = skip_ws(text, j + 5);
        if text.as_bytes().get(open_end) != Some(&b'>') { pos = at + 1; continue; }
        let mut search = open_end + 1;
        let mut found: Option<usize> = None;
        while let Some(rel) = text[search..].find("</") {
            let c = search + rel;
            if let Some(m) = match_single_full_mark_ci(&text[c + 2..])
                && text.len() >= c + 2 + m + 5
                && text.as_bytes()[c + 2 + m..c + 2 + m + 5].eq_ignore_ascii_case(b"calls")
            {
                let after = skip_ws(text, c + 2 + m + 5);
                if text.as_bytes().get(after) == Some(&b'>') { found = Some(after + 1); break; }
            }
            search = c + 2;
        }
        let Some(end) = found else { pos = at + 1; continue; };
        if ranges.iter().any(|range| range.start >= at && range.end <= end) {
            ranges.push(Range { start: at, end });
        }
        pos = end;
    }
}

fn collect_native_dsml_calls(text: &str, id_seed: &str, ctx: &ToolContext) -> (ParsedToolCalls, bool) {
    let (mut calls, mut ranges) = collect_native_tokens(text, id_seed, ctx);
    let (single_calls, single_ranges) = collect_single_full_calls(text, id_seed, ctx);
    if !single_calls.is_empty() {
        let base = calls.len();
        for (i, call) in single_calls.into_iter().enumerate() {
            let mut call = call;
            call["id"] = json!(format!("{id_seed}_{}", base + i));
            calls.push(call);
        }
        ranges.extend(single_ranges);
    }
    if !calls.is_empty() { extend_ranges_for_single_full_wrapper(text, &mut ranges); }
    let recognized = has_dsml_token_pair(text)
        || text.contains("<|tool_call_") || text.contains("<｜tool▁call▁");
    if calls.is_empty() {
        return (ParsedToolCalls { content: text.to_string(), tool_calls: None }, recognized);
    }
    (ParsedToolCalls { content: strip_ranges(text, &ranges), tool_calls: Some(calls) }, recognized)
}

fn extract_full_width_dsml_args(body: &str) -> Map<String, Value> {
    let mut args = Map::new();
    let mut pos = 0usize;
    while pos < body.len() {
        let Some(open) = body[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark(&body[at + 1..]) else { pos = at + 1; continue; };
        let mut j = skip_ws(body, at + 1 + mark_len);
        if !body[j..].starts_with("parameter") { pos = at + 1; continue; }
        j += "parameter".len();
        let ws = skip_ws(body, j);
        if ws == j || !body[ws..].starts_with("name=") { pos = at + 1; continue; }
        let quote_pos = ws + "name=".len();
        let Some(quote) = body[quote_pos..].chars().next().filter(|c| *c == '"' || *c == '\'') else { pos = at + 1; continue; };
        let name_start = quote_pos + quote.len_utf8();
        let Some(name_end_rel) = body[name_start..].find(quote) else { pos = at + 1; continue; };
        let name_end = name_start + name_end_rel;
        if name_end == name_start { pos = at + 1; continue; }
        let Some(gt_rel) = body[name_end..].find('>') else { pos = at + 1; continue; };
        let body_start = name_end + gt_rel + 1;
        let name = &body[name_start..name_end];
        let mut search = body_start;
        let mut body_end = None;
        let mut next_pos = body_start;
        while let Some(rel) = body[search..].find('<') {
            let c = search + rel;
            let closing_slash = body.as_bytes().get(c + 1) == Some(&b'/');
            let marker_start = if closing_slash { c + 2 } else { c + 1 };
            if let Some(m) = match_single_full_mark(&body[marker_start..]) {
                let after_mark = skip_ws(body, marker_start + m);
                if body[after_mark..].starts_with("parameter") {
                    let after_kind = skip_ws(body, after_mark + "parameter".len());
                    if body.as_bytes().get(after_kind) == Some(&b'>') {
                        body_end = Some(c);
                        next_pos = after_kind + 1;
                        break;
                    }
                    let name_ws = after_mark + "parameter".len();
                    if !closing_slash && skip_ws(body, name_ws) > name_ws && body[skip_ws(body, name_ws)..].starts_with("name=") {
                        body_end = Some(c);
                        next_pos = c;
                        break;
                    }
                }
                if closing_slash && body[after_mark..].starts_with("invoke") {
                    let after_invoke = skip_ws(body, after_mark + "invoke".len());
                    if body.as_bytes().get(after_invoke) == Some(&b'>') {
                        body_end = Some(c);
                        next_pos = after_invoke + 1;
                        break;
                    }
                }
            }
            search = c + 1;
        }
        let Some(body_end) = body_end else { pos = at + 1; continue; };
        let raw = body[body_start..body_end].trim();
        let value = match serde_json::from_str::<Value>(raw) {
            Ok(parsed) if !parsed.is_null() => parsed,
            _ => Value::String(raw.to_string()),
        };
        args.insert(name.to_string(), value);
        pos = next_pos.max(at + 1);
    }
    if args.is_empty() {
        let raw = if body.trim().is_empty() { "{}" } else { body.trim() };
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) {
            for (k, v) in map { args.insert(k, v); }
        }
    }
    args
}

fn parse_full_width_dsml_calls(text: &str, id_seed: &str, ctx: &ToolContext) -> (ParsedToolCalls, bool) {
    let mut has_marker = false;
    let mut mpos = 0;
    while let Some(rel) = text[mpos..].find('<') {
        let at = mpos + rel;
        if match_single_full_mark(&text[at + 1..]).is_some() { has_marker = true; break; }
        mpos = at + 1;
    }
    if !has_marker {
        return (ParsedToolCalls { content: text.to_string(), tool_calls: None }, false);
    }
    let nonce = ctx.nonce.clone();
    let mut calls = Vec::new();
    let mut ranges = Vec::new();
    let mut saw_invoke = false;
    let mut rejected = false;
    let mut pos = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark(&text[at + 1..]) else { pos = at + 1; continue; };
        let marker = text[at + 1..at + 1 + mark_len].to_string();
        let mut j = skip_ws(text, at + 1 + mark_len);
        if !text[j..].starts_with("invoke") { pos = at + 1; continue; }
        j += "invoke".len();
        let after_ws = skip_ws(text, j);
        if after_ws == j || !text[after_ws..].starts_with("name=") { pos = at + 1; continue; }
        let quote_pos = after_ws + "name=".len();
        let Some(quote) = text[quote_pos..].chars().next().filter(|c| *c == '"' || *c == '\'') else { pos = at + 1; continue; };
        let name_start = quote_pos + quote.len_utf8();
        let Some(name_end_rel) = text[name_start..].find(quote) else { pos = at + 1; continue; };
        let name_end = name_start + name_end_rel;
        if name_end == name_start { pos = at + 1; continue; }
        let after_quote = skip_ws(text, name_end + quote.len_utf8());
        if text.as_bytes().get(after_quote) != Some(&b'>') { pos = at + 1; continue; }
        let body_start = after_quote + 1;
        let close_needle = format!("</{marker}");
        let mut search = body_start;
        let mut close: Option<(usize, usize)> = None;
        while let Some(rel) = text[search..].find(&close_needle) {
            let c = search + rel;
            let after_mark = skip_ws(text, c + close_needle.len());
            if text[after_mark..].starts_with("invoke") {
                let after_invoke = skip_ws(text, after_mark + "invoke".len());
                if text.as_bytes().get(after_invoke) == Some(&b'>') {
                    close = Some((c, after_invoke + 1));
                    break;
                }
            }
            search = c + close_needle.len();
        }
        let Some((close_start, close_end)) = close else { pos = at + 1; continue; };
        pos = close_end;
        saw_invoke = true;
        let name = &text[name_start..name_end];
        let resolved = resolve_requested_tool_name(name, &ctx.requested);
        if nonce.is_empty() || resolved.is_none() { rejected = true; continue; }
        let resolved = resolved.unwrap();
        let parsed_args = extract_full_width_dsml_args(&text[body_start..close_start]);
        let nested = parsed_args.get("arguments").and_then(Value::as_object).cloned();
        let emitted = match parsed_args.get("_nonce") {
            Some(value) if !value.is_null() => Some(value),
            _ => nested.as_ref().and_then(|n| n.get("_nonce")),
        };
        if emitted != Some(&Value::String(nonce.clone())) { rejected = true; continue; }
        let mut args = if let Some(nested) = nested {
            let mut map = nested; map.remove("_nonce"); map
        } else {
            let mut map = parsed_args; map.remove("_nonce"); map.remove("name"); map
        };
        let args_value = Value::Object(std::mem::take(&mut args));
        if !validate_tool_arguments(ctx, &resolved, &args_value) { rejected = true; continue; }
        calls.push(json!({"id": format!("{id_seed}_{}", calls.len()), "type": "function", "function": {
            "name": resolved, "arguments": serde_json::to_string(&args_value).unwrap_or_else(|_| "{}".into())
        }}));
        ranges.push(Range { start: at, end: close_end });
    }
    if rejected || calls.is_empty() {
        return (ParsedToolCalls { content: text.to_string(), tool_calls: None }, saw_invoke);
    }
    let mut tpos = 0usize;
    while tpos < text.len() {
        let Some(rel) = text[tpos..].find('<') else { break };
        let at = tpos + rel;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { j += 1; }
        if let Some(mark_len) = match_single_full_mark(&text[j..]) {
            let after_mark = skip_ws(text, j + mark_len);
            if text[after_mark..].starts_with("calls") {
                let after = skip_ws(text, after_mark + 5);
                if text.as_bytes().get(after) == Some(&b'>') {
                    ranges.push(Range { start: at, end: after + 1 });
                    tpos = after + 1;
                    continue;
                }
            }
        }
        tpos = at + 1;
    }
    (ParsedToolCalls { content: strip_ranges(text, &ranges), tool_calls: Some(calls) }, true)
}

// ── Generic webTools tag parser ───────────────────────────────────────────

fn normalize_dsml_tool_calls(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(open) = text[pos..].find('<') else { break };
        let at = pos + open;
        let Some(mark_len) = match_single_full_mark(&text[at + 1..]) else { pos = at + 1; continue; };
        let marker = text[at + 1..at + 1 + mark_len].to_string();
        let mut j = skip_ws(text, at + 1 + mark_len);
        if !text[j..].starts_with("invoke") { pos = at + 1; continue; }
        j += "invoke".len();
        let after_ws = skip_ws(text, j);
        if after_ws == j || !text[after_ws..].starts_with("name=") { pos = at + 1; continue; }
        let quote_pos = after_ws + "name=".len();
        let Some(quote) = text[quote_pos..].chars().next().filter(|c| *c == '"' || *c == '\'') else { pos = at + 1; continue; };
        let name_start = quote_pos + quote.len_utf8();
        let Some(name_end_rel) = text[name_start..].find(quote) else { pos = at + 1; continue; };
        let name_end = name_start + name_end_rel;
        if name_end == name_start { pos = at + 1; continue; }
        let after_quote = skip_ws(text, name_end + quote.len_utf8());
        if text.as_bytes().get(after_quote) != Some(&b'>') { pos = at + 1; continue; }
        let body_start = after_quote + 1;
        let close_needle = format!("</{marker}");
        let mut search = body_start;
        let mut close: Option<(usize, usize)> = None;
        while let Some(rel) = text[search..].find(&close_needle) {
            let c = search + rel;
            let after_mark = skip_ws(text, c + close_needle.len());
            if text[after_mark..].starts_with("invoke") {
                let after_invoke = skip_ws(text, after_mark + "invoke".len());
                if text.as_bytes().get(after_invoke) == Some(&b'>') { close = Some((c, after_invoke + 1)); break; }
            }
            search = c + close_needle.len();
        }
        let Some((close_start, close_end)) = close else { pos = at + 1; continue; };
        let body = &text[body_start..close_start];
        let mut params = Map::new();
        let mut ppos = 0usize;
        while ppos < body.len() {
            let Some(prel) = body[ppos..].find('<') else { break };
            let p = ppos + prel;
            let Some(m) = match_single_full_mark(&body[p + 1..]) else { ppos = p + 1; continue; };
            let mut k = skip_ws(body, p + 1 + m);
            if !body[k..].starts_with("parameter") { ppos = p + 1; continue; }
            k += "parameter".len();
            let kw = skip_ws(body, k);
            if kw == k || !body[kw..].starts_with("name=") { ppos = p + 1; continue; }
            let qp = kw + 5;
            let Some(q) = body[qp..].chars().next().filter(|c| *c == '"' || *c == '\'') else { ppos = p + 1; continue; };
            let ns = qp + q.len_utf8();
            let Some(ne_rel) = body[ns..].find(q) else { ppos = p + 1; continue; };
            let ne = ns + ne_rel;
            if ne == ns { ppos = p + 1; continue; }
            let Some(gt_rel) = body[ne..].find('>') else { ppos = p + 1; continue; };
            let val_start = ne + gt_rel + 1;
            let mut s2 = val_start;
            let mut val_end = val_start;
            let mut next = val_start;
            while let Some(r2) = body[s2..].find('<') {
                let c2 = s2 + r2;
                let slash = body.as_bytes().get(c2 + 1) == Some(&b'/');
                let mstart = if slash { c2 + 2 } else { c2 + 1 };
                if let Some(m2) = match_single_full_mark(&body[mstart..]) {
                    let am = skip_ws(body, mstart + m2);
                    if body[am..].starts_with("parameter") {
                        let ak = skip_ws(body, am + 9);
                        if body.as_bytes().get(ak) == Some(&b'>') { val_end = c2; next = ak + 1; break; }
                        let nw = am + 9;
                        if !slash && skip_ws(body, nw) > nw && body[skip_ws(body, nw)..].starts_with("name=") {
                            val_end = c2; next = c2; break;
                        }
                    }
                    if slash && body[am..].starts_with("invoke") {
                        let ai = skip_ws(body, am + 6);
                        if body.as_bytes().get(ai) == Some(&b'>') { val_end = c2; next = ai + 1; break; }
                    }
                }
                s2 = c2 + 1;
            }
            let raw = body[val_start..val_end].trim();
            let value = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
            params.insert(body[ns..ne].to_string(), value);
            ppos = next.max(p + 1);
        }
        if params.is_empty()
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body.trim())
        {
            params = map;
        }
        let name = &text[name_start..name_end];
        let replacement = format!("<tool>{{\"name\":{},\"arguments\":{}}}</tool>",
            serde_json::to_string(name).unwrap_or_else(|_| "\"\"".into()),
            serde_json::to_string(&Value::Object(params)).unwrap_or_else(|_| "{}".into()));
        out.push_str(&text[last..at]);
        out.push_str(&replacement);
        last = close_end;
        pos = close_end;
    }
    out.push_str(&text[last..]);
    let mut result = String::new();
    let mut rpos = 0usize;
    let mut rlast = 0usize;
    while rpos < out.len() {
        let Some(rel) = out[rpos..].find('<') else { break };
        let at = rpos + rel;
        let mut j = at + 1;
        if out.as_bytes().get(j) == Some(&b'/') { j += 1; }
        if let Some(m) = match_single_full_mark(&out[j..]) {
            let am = skip_ws(&out, j + m);
            if out[am..].starts_with("calls") {
                let ak = skip_ws(&out, am + 5);
                if out.as_bytes().get(ak) == Some(&b'>') {
                    result.push_str(&out[rlast..at]);
                    rlast = ak + 1;
                    rpos = ak + 1;
                    continue;
                }
            }
        }
        rpos = at + 1;
    }
    result.push_str(&out[rlast..]);
    result
}

fn find_tool_blocks(text: &str) -> Vec<(usize, usize, String)> {
    let mut blocks = Vec::new();
    // <tool> ... </tool>
    let mut pos = 0;
    while let Some(open_rel) = text[pos..].find("<tool>") {
        let open = pos + open_rel;
        let inner_start = open + "<tool>".len();
        let Some(close_rel) = text[inner_start..].find("</tool>") else { break };
        let close = inner_start + close_rel;
        blocks.push((open, close + "</tool>".len(), text[inner_start..close].to_string()));
        pos = close + "</tool>".len();
    }
    // <tool_call ...> ... </tool_call>
    let mut pos = 0;
    while pos < text.len() {
        let Some(rel) = text[pos..].find("<tool_call") else { break };
        let open = pos + rel;
        let after_name = open + "<tool_call".len();
        let Some(next) = text[after_name..].chars().next() else { break };
        let open_end = if next == '>' {
            after_name + 1
        } else if next.is_whitespace() {
            let mut k = after_name + next.len_utf8();
            while k < text.len() && !matches!(text[k..].chars().next(), Some('<' | '>')) {
                k += text[k..].chars().next().unwrap().len_utf8();
            }
            if text.as_bytes().get(k) != Some(&b'>') { pos = open + 1; continue; }
            k + 1
        } else { pos = open + 1; continue; };
        let inner_start = open_end;
        let Some(close_rel) = text[inner_start..].find("</tool_call>") else { break };
        let close = inner_start + close_rel;
        blocks.push((open, close + "</tool_call>".len(), text[inner_start..close].to_string()));
        pos = close + "</tool_call>".len();
    }
    blocks.sort_by_key(|b| b.0);
    blocks
}

fn parse_tool_calls_from_text(text: &str, id_seed: &str, ctx: &ToolContext) -> ParsedToolCalls {
    let normalized = normalize_dsml_tool_calls(text);
    if !normalized.contains("<tool>") && !normalized.contains("<tool_call") {
        return ParsedToolCalls { content: text.to_string(), tool_calls: None };
    }
    let mut tool_calls = Vec::new();
    let mut accepted = Vec::new();
    for (start, end, inner) in find_tool_blocks(&normalized) {
        let raw = inner.trim();
        let Some(parsed) = parse_loose_json_object(raw) else { continue };
        let emitted = match parsed.get("name") {
            Some(Value::String(s)) => s.clone(),
            _ => match parsed.get("command") { Some(Value::String(s)) => s.clone(), _ => continue },
        };
        if emitted.is_empty() { continue; }
        if !ctx.nonce.is_empty()
            && let Some(nonce) = parsed.get("_nonce")
            && nonce != &Value::String(ctx.nonce.clone())
        { continue; }
        let name = resolve_requested_tool_name(&emitted, &ctx.requested).unwrap_or(emitted);
        let args = to_arguments_string(parsed.get("arguments"));
        tool_calls.push(json!({"id": format!("{id_seed}_{}", tool_calls.len()), "type": "function", "function": {
            "name": name, "arguments": args
        }}));
        accepted.push(Range { start, end });
    }
    if tool_calls.is_empty() {
        return ParsedToolCalls { content: text.to_string(), tool_calls: None };
    }
    ParsedToolCalls { content: strip_ranges(&normalized, &accepted), tool_calls: Some(tool_calls) }
}

// ── Finalizers and public parser ────────────────────────────────────────────

fn finalize_bound_calls(raw_text: &str, mut parsed: ParsedToolCalls, ctx: &ToolContext) -> ParsedToolCalls {
    let Some(calls) = parsed.tool_calls.take() else { return parsed; };
    let mut cleaned = Vec::new();
    for call in calls {
        let args_raw = call["function"]["arguments"].as_str().unwrap_or("");
        let Some(args) = parse_loose_json_object(args_raw) else {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        };
        let Some(nonce_value) = args.get("_nonce") else {
            cleaned.push(call);
            continue;
        };
        if nonce_value != &Value::String(ctx.nonce.clone()) {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        }
        let mut rest = args.as_object().cloned().unwrap_or_default();
        rest.remove("_nonce");
        let rest_value = Value::Object(rest);
        let name = call["function"]["name"].as_str().unwrap_or("");
        if !validate_tool_arguments(ctx, name, &rest_value) {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        }
        let mut updated = call.clone();
        updated["function"]["arguments"] = json!(serde_json::to_string(&rest_value).unwrap_or_else(|_| "{}".into()));
        cleaned.push(updated);
    }
    parsed.tool_calls = Some(cleaned);
    parsed
}

fn finalize_parsed_calls(raw_text: &str, mut parsed: ParsedToolCalls, ctx: &ToolContext) -> ParsedToolCalls {
    let Some(calls) = parsed.tool_calls.take() else { return parsed; };
    let mut cleaned = Vec::new();
    for call in calls {
        let args_raw = call["function"]["arguments"].as_str().unwrap_or("");
        let Some(args) = parse_loose_json_object(args_raw) else {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        };
        if let Some(nonce) = args.get("_nonce")
            && nonce != &Value::String(ctx.nonce.clone())
        {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        }
        let mut rest = args.as_object().cloned().unwrap_or_default();
        rest.remove("_nonce");
        let rest_value = Value::Object(rest);
        let name = call["function"]["name"].as_str().unwrap_or("");
        if !validate_tool_arguments(ctx, name, &rest_value) {
            return ParsedToolCalls { content: raw_text.to_string(), tool_calls: None };
        }
        let mut updated = call.clone();
        updated["function"]["arguments"] = json!(serde_json::to_string(&rest_value).unwrap_or_else(|_| "{}".into()));
        cleaned.push(updated);
    }
    parsed.tool_calls = Some(cleaned);
    parsed
}

fn contains_has_tag_block(text: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = text[from..].find("<tool") {
        let at = from + pos;
        let next = text[at + 5..].chars().next();
        if next.is_none() || next.is_some_and(|c| !is_js_word(c)) { return true; }
        from = at + 5;
    }
    false
}

fn strip_parameter_tags(text: &str) -> String {
    // Remove <parameter ...>...</parameter> (or unclosed to end) then structural tag remnants.
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < text.len() {
        let Some(rel) = find_ci(text, pos, "<parameter") else { break };
        let at = rel;
        if !boundary_after(text, at + "<parameter".len()) { pos = at + 1; continue; }
        let Some(gt_rel) = text[at + "<parameter".len()..].find('>') else { pos = at + 1; continue; };
        let gt = at + "<parameter".len() + gt_rel;
        let close = find_ci(text, gt + 1, "</parameter>");
        let end = close.map_or(text.len(), |c| c + "</parameter>".len());
        out.push_str(&text[last..at]);
        last = end;
        pos = end;
    }
    out.push_str(&text[last..]);
    let mut result = String::new();
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < out.len() {
        let Some(rel) = out[pos..].find('<') else { break };
        let at = pos + rel;
        let mut j = at + 1;
        if out.as_bytes().get(j) == Some(&b'/') { j += 1; }
        if let Some((_, end)) = word_at_ci(&out, j, &["parameter", "invoke", "tool", "calls", "tool_calls", "function_calls"])
            && boundary_after(&out, end)
            && let Some(gt_rel) = out[end..].find('>')
        {
            let gt = end + gt_rel + 1;
            result.push_str(&out[last..at]);
            last = gt;
            pos = gt;
            continue;
        }
        pos = at + 1;
    }
    result.push_str(&out[last..]);
    collapse_newlines(&result).trim().to_string()
}

pub(super) fn parse_tool_calls(text: &str, id_seed: &str, ctx: &ToolContext) -> ParsedToolCalls {
    if text.is_empty() {
        return ParsedToolCalls { content: String::new(), tool_calls: None };
    }
    let mut current = strip_trailing_disclaimer(text);
    let mut dsml: Option<DsmlParsed> = None;
    if has_dsml_tags(&current) {
        let parsed = parse_dsml_blocks(&current, &ctx.requested);
        if !parsed.calls.is_empty() { dsml = Some(parsed); }
    }
    if dsml.is_none() {
        let has_tag_block = contains_has_tag_block(&current);
        let claims = |parsed: &ParsedToolCalls| parsed.tool_calls.as_ref().is_some_and(|c| !c.is_empty()) || !has_tag_block;
        let (fork, recognized) = parse_full_width_dsml_calls(&current, id_seed, ctx);
        if recognized && claims(&fork) { return finalize_parsed_calls(&current, fork, ctx); }
        let (native, recognized) = collect_native_dsml_calls(&current, id_seed, ctx);
        if recognized && claims(&native) { return finalize_parsed_calls(&current, native, ctx); }
        current = normalize_deepseek_markup(&current);
    }
    let tokens = tokenize_tool_tags(&current);
    if tokens.is_empty() && dsml.is_none() {
        let parsed = parse_tool_calls_from_text(&current, id_seed, ctx);
        return finalize_parsed_calls(&current, parsed, ctx);
    }
    let schema_map = schema_param_map(&ctx.tools);
    let blocks = pair_tool_blocks(&tokens, current.len());
    let leaf: Vec<&ToolBlock> = blocks.iter().enumerate().filter(|(index, block)| !blocks.iter().enumerate().any(|(other_index, other)| {
        other_index != *index && other.open.start >= block.inner_start && other.close.end <= block.inner_end
    })).map(|(_, block)| block).collect();
    let mut leaf_sorted = leaf;
    leaf_sorted.sort_by_key(|block| block.open.start);
    let mut found: Vec<(usize, usize, String, String)> = Vec::new();
    for block in leaf_sorted {
        let tag_name = if !block.open.suffix.is_empty() { block.open.suffix.clone() }
            else if let Some(name) = get_attr(&block.open.attrs, "name").filter(|s| !s.is_empty()) { name }
            else if let Some(id) = get_attr(&block.open.attrs, "id").filter(|s| !s.is_empty()) { id }
            else { String::new() };
        let inner = strip_dsml_any_tags(&current[block.inner_start..block.inner_end]);
        let Some((name, args)) = extract_call(&tag_name, &inner, &ctx.requested, &schema_map) else { continue };
        if !ctx.nonce.is_empty()
            && let Some(parsed) = parse_loose_json_object(&inner)
            && parsed.get("name").is_some_and(Value::is_string)
            && let Some(nonce) = parsed.get("_nonce")
            && nonce != &Value::String(ctx.nonce.clone())
        { continue; }
        found.push((block.open.start, block.close.end, name, args));
    }
    let mut dsml_strip = Vec::new();
    if let Some(dsml) = &dsml {
        dsml_strip = dsml.strip.clone();
        for call in &dsml.calls {
            found.push((call.start, call.end, call.name.clone(), to_arguments_string(Some(&Value::Object(call.args.clone())))));
        }
    }
    if found.is_empty() {
        return ParsedToolCalls { content: current, tool_calls: None };
    }
    found.sort_by_key(|(start, _, _, _)| *start);
    let mut calls = Vec::new();
    let mut accepted = Vec::new();
    for (start, end, name, args) in found {
        calls.push(json!({"id": format!("{id_seed}_{}", calls.len()), "type": "function", "function": {
            "name": name, "arguments": args
        }}));
        accepted.push(Range { start, end });
    }
    let within = |token: &TagToken| accepted.iter().any(|r| token.start >= r.start && token.end <= r.end);
    let mut ranges: Vec<Range> = accepted.clone();
    ranges.extend(dsml_strip);
    ranges.extend(tokens.iter().filter(|t| !within(t)).map(|t| Range { start: t.start, end: t.end }));
    let mut content = strip_ranges(&current, &ranges);
    if !calls.is_empty() { content = strip_parameter_tags(&content); }
    finalize_bound_calls(&current, ParsedToolCalls { content, tool_calls: Some(calls) }, ctx)
}

pub(super) fn has_malformed_tool_markup(text: &str) -> bool {
    if text.trim().is_empty() { return false; }
    // </?(?:｜｜|\|\|?)DSML(?:｜｜|\|\|?)\s*(?:calls|invoke|parameter)\b  (i)
    let mut pos = 0;
    while pos < text.len() {
        let Some(rel) = text[pos..].find('<') else { break };
        let at = pos + rel;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { j += 1; }
        let left = ["｜｜", "||", "|"].iter().find(|m| text[j..].starts_with(**m));
        if let Some(left) = left {
            let mut k = j + left.len();
            if k + 4 <= text.len() && text.as_bytes()[k..k + 4].eq_ignore_ascii_case(b"DSML") {
                k += 4;
                if let Some(right) = ["｜｜", "||", "|"].iter().find(|m| text[k..].starts_with(**m)) {
                    k = skip_ws(text, k + right.len());
                    if let Some((_, end)) = word_at_ci(text, k, &["calls", "invoke", "parameter"])
                        && boundary_after(text, end)
                    {
                        return true;
                    }
                }
            }
        }
        pos = at + 1;
    }
    // </?(?:tool|tool_call)(?::|\s|>)
    let mut pos = 0;
    while pos < text.len() {
        let Some(rel) = text[pos..].find('<') else { break };
        let at = pos + rel;
        let mut j = at + 1;
        if text.as_bytes().get(j) == Some(&b'/') { j += 1; }
        let rest = &text[j..];
        let name_len = if rest.len() >= 9 && rest.as_bytes()[..9].eq_ignore_ascii_case(b"tool_call") {
            Some((9, true))
        } else if rest.len() >= 4 && rest.as_bytes()[..4].eq_ignore_ascii_case(b"tool") {
            Some((4, false))
        } else { None };
        if let Some((len, long)) = name_len {
            let next = text[j + len..].chars().next();
            let ok = match next {
                Some(':') | Some('>') => true,
                Some(c) if c.is_whitespace() => true,
                _ if long => false,
                _ => false,
            };
            if ok { return true; }
        }
        pos = at + 1;
    }
    false
}

pub(super) fn has_malformed_tool_intent(text: &str, ctx: &ToolContext) -> bool {
    if has_malformed_tool_markup(text) { return true; }
    if text.trim().is_empty() { return false; }
    let Some(parsed) = parse_loose_json_object(text) else { return false };
    if !parsed.as_object().is_some_and(|m| m.contains_key("arguments")) { return false; }
    let emitted = ["name", "command"].iter().find_map(|key| {
        parsed.get(*key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
    });
    emitted.is_some_and(|name| resolve_requested_tool_name(&name, &ctx.requested).is_some())
}