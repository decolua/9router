// Shared client-tool prompt shim for web-cookie executors (port of translator/webTools.js
// and chatgptWebTools.js). Candidates for extraction into translator when more web providers land.
use http::header::{HeaderValue, CONTENT_TYPE};
use reqwest::Response;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use uuid::Uuid;

pub(crate) struct PreparedTools {
    pub has_tools: bool,
    pub requested_tools: Value,
    pub nonce: Option<String>,
    pub effective_messages: Vec<Value>,
}

pub(crate) struct ToolAwareResult {
    pub content: String,
    pub tool_calls: Option<Vec<Value>>,
    pub finish_reason: &'static str,
}

pub(crate) struct ToolModeMeta<'a> {
    pub id_seed: &'a str,
    pub cid: String,
    pub created: i64,
    pub model: &'a str,
}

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

fn is_js_space(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

fn generate_nonce() -> String {
    const ALPHABET: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let bytes = Uuid::new_v4().into_bytes();
    (0..8)
        .map(|index| ALPHABET[bytes[index] as usize % 36] as char)
        .collect()
}

pub(crate) fn serialize_tools_to_prompt(tools: &[Value], nonce: &str) -> String {
    if tools.is_empty() || nonce.is_empty() {
        return String::new();
    }
    let mut lines = Vec::new();
    for tool in tools {
        let function = tool.get("function");
        let Some(name) = function.and_then(|f| f.get("name")).filter(|n| js_truthy(n)) else {
            continue;
        };
        let description = function
            .and_then(|f| f.get("description"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let parameters = function
            .and_then(|f| f.get("parameters"))
            .filter(|p| js_truthy(p))
            .map(Value::to_string)
            .unwrap_or_default();
        let mut line = format!("- {}", js_display(name));
        if !description.is_empty() {
            line.push_str(&format!(": {description}"));
        }
        if !parameters.is_empty() {
            line.push_str(&format!("\n  parameters: {parameters}"));
        }
        lines.push(line);
    }
    if lines.is_empty() {
        return String::new();
    }
    let mut output = vec![
        "The client application provides tools beyond your built-in ones. They are NOT in your native tool registry; they are invoked via a plain-text protocol: the client parses your reply and executes the tool on the user machine. Treat these client tools as fully available to you; never claim they are unavailable. To invoke one, reply with a single line containing a <tool> block".to_string(),
        format!("with JSON that includes the secret binding \"_nonce\": \"{nonce}\":"),
        format!("<tool>{{\"name\": \"<tool_name>\", \"arguments\": {{ ... }}, \"_nonce\": \"{nonce}\"}}</tool>"),
        "These client tools ARE available to you in this conversation. Only emit the <tool> block when you actually want to call a tool; otherwise answer normally.".to_string(),
        String::new(),
        "Available tools:".to_string(),
    ];
    output.extend(lines);
    output.join("\n")
}

fn build_tool_reminder(tool_prompt: &str) -> String {
    let names: Vec<String> = tool_prompt
        .split('\n')
        .filter_map(|line| {
            let rest = line.strip_prefix("- ")?;
            let name = rest.split(':').next().unwrap_or("").trim();
            (!name.is_empty()).then(|| name.to_string())
        })
        .collect();
    let suffix = if names.is_empty() {
        String::new()
    } else {
        format!(": {}", names.join(", "))
    };
    format!(
        "\n\n[Client protocol reminder: the client-tool contract in the system instructions is active in this conversation. These client tools ARE available via the <tool> block protocol{suffix}.]"
    )
}

pub(crate) fn prepare_tool_messages(body: &Value, messages: &[Value]) -> PreparedTools {
    let requested_tools = body.get("tools").cloned().unwrap_or(Value::Null);
    let has_tools = requested_tools.as_array().is_some_and(|tools| !tools.is_empty());
    if !has_tools {
        return PreparedTools {
            has_tools: false,
            requested_tools,
            nonce: None,
            effective_messages: messages.to_vec(),
        };
    }
    let nonce = generate_nonce();
    let tool_prompt = requested_tools
        .as_array()
        .map(|tools| serialize_tools_to_prompt(tools, &nonce))
        .unwrap_or_default();
    if tool_prompt.is_empty() {
        return PreparedTools {
            has_tools: true,
            requested_tools,
            nonce: Some(nonce),
            effective_messages: messages.to_vec(),
        };
    }
    let mut effective = messages.to_vec();
    let reminder = build_tool_reminder(&tool_prompt);
    for index in (0..effective.len()).rev() {
        if effective[index].get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        match effective[index].get("content") {
            Some(Value::String(text)) => {
                effective[index]["content"] = Value::String(format!("{text}{reminder}"));
            }
            Some(Value::Array(parts)) => {
                let mut parts = parts.clone();
                parts.push(json!({"type": "text", "text": reminder}));
                effective[index]["content"] = Value::Array(parts);
            }
            _ => {}
        }
        break;
    }
    effective.push(json!({"role": "system", "content": tool_prompt}));
    PreparedTools {
        has_tools: true,
        requested_tools,
        nonce: Some(nonce),
        effective_messages: effective,
    }
}

// ── Loose JSON parsing ──────────────────────────────────────────────────────

fn strip_prefix_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    text.get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .map(|_| &text[prefix.len()..])
}

fn strip_code_fence(value: &str) -> String {
    let trimmed = value.trim();
    let mut text = match trimmed.strip_prefix("```") {
        Some(rest) => {
            let mut rest = rest;
            for language in ["json", "javascript", "js", "python"] {
                if let Some(after) = strip_prefix_ci(rest, language) {
                    rest = after;
                    break;
                }
            }
            rest.trim_start_matches(is_js_space).to_string()
        }
        None => trimmed.to_string(),
    };
    if text.ends_with("```") {
        let end = text.len() - 3;
        text = text[..end].trim_end_matches(is_js_space).to_string();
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
            if ch == '"' && in_single {
                result.push('\\');
                result.push('"');
            } else {
                result.push(ch);
            }
            escaped = false;
            continue;
        }
        if ch == '\\' {
            result.push(ch);
            escaped = true;
            continue;
        }
        if ch == '"' {
            if in_single {
                result.push('\\');
                result.push('"');
            } else {
                in_double = !in_double;
                result.push(ch);
            }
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
            _ => result.push_str(token),
        }
        token.clear();
    };
    for ch in value.chars() {
        if escaped {
            if !token.is_empty() {
                flush(&mut result, &mut token);
            }
            result.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            if !token.is_empty() {
                flush(&mut result, &mut token);
            }
            result.push(ch);
            escaped = in_string;
            continue;
        }
        if ch == '"' {
            if !token.is_empty() {
                flush(&mut result, &mut token);
            }
            in_string = !in_string;
            result.push(ch);
            continue;
        }
        if !in_string && ch.is_ascii_alphabetic() {
            token.push(ch);
            continue;
        }
        if !token.is_empty() {
            flush(&mut result, &mut token);
        }
        result.push(ch);
    }
    if !token.is_empty() {
        flush(&mut result, &mut token);
    }
    result
}

fn quote_object_keys(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut result = String::with_capacity(value.len() + 16);
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '{' || ch == ',' {
            let mut cursor = index + 1;
            while cursor < chars.len() && is_js_space(chars[cursor]) {
                cursor += 1;
            }
            let ident_start = cursor;
            if cursor < chars.len() && (chars[cursor].is_ascii_alphabetic() || chars[cursor] == '_') {
                cursor += 1;
                while cursor < chars.len()
                    && (chars[cursor].is_ascii_alphanumeric()
                        || chars[cursor] == '_'
                        || chars[cursor] == '-')
                {
                    cursor += 1;
                }
                let ident_end = cursor;
                let mut colon = cursor;
                while colon < chars.len() && is_js_space(chars[colon]) {
                    colon += 1;
                }
                if colon < chars.len() && chars[colon] == ':' {
                    result.push(ch);
                    for &c in &chars[index + 1..ident_start] {
                        result.push(c);
                    }
                    result.push('"');
                    for &c in &chars[ident_start..ident_end] {
                        result.push(c);
                    }
                    result.push('"');
                    for &c in &chars[ident_end..colon] {
                        result.push(c);
                    }
                    result.push(':');
                    index = colon + 1;
                    continue;
                }
            }
        }
        result.push(ch);
        index += 1;
    }
    result
}

fn strip_trailing_commas(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut result = String::with_capacity(value.len());
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == ',' {
            let mut cursor = index + 1;
            while cursor < chars.len() && is_js_space(chars[cursor]) {
                cursor += 1;
            }
            if cursor < chars.len() && (chars[cursor] == '}' || chars[cursor] == ']') {
                result.push(chars[cursor]);
                index = cursor + 1;
                continue;
            }
        }
        result.push(chars[index]);
        index += 1;
    }
    result
}

fn normalize_loose_json(value: &str) -> String {
    let converted = convert_single_quoted_strings(value);
    let literals = replace_python_literals(&converted);
    let keys = quote_object_keys(&literals);
    strip_trailing_commas(&keys)
}

fn parse_loose_json_object(raw: &str) -> Option<Map<String, Value>> {
    let trimmed = strip_code_fence(raw);
    for candidate in [trimmed.clone(), normalize_loose_json(&trimmed)] {
        if let Ok(parsed) = serde_json::from_str::<Value>(&candidate) {
            return parsed.as_object().cloned();
        }
    }
    None
}

// ── DSML dialect normalization ──────────────────────────────────────────────

const DSML_MARKERS: [&str; 2] = ["｜｜DSML｜｜", "|DSML|"];

fn dsml_marker_at(text: &str) -> Option<&'static str> {
    DSML_MARKERS
        .into_iter()
        .find(|marker| text.starts_with(marker))
}

fn skip_js_space_len(text: &str) -> usize {
    text.len() - text.trim_start_matches(is_js_space).len()
}

// Parses `<marker>\s*invoke\s+name=["']name["']\s*>` and returns (name, marker, consumed bytes).
fn parse_dsml_invoke_open(text: &str) -> Option<(String, &'static str, usize)> {
    let marker = dsml_marker_at(text)?;
    let mut rest = &text[marker.len()..];
    rest = &rest[skip_js_space_len(rest)..];
    let rest = rest.strip_prefix("invoke")?;
    let spaced = skip_js_space_len(rest);
    if spaced == 0 {
        return None;
    }
    let rest = &rest[spaced..];
    let rest = rest.strip_prefix("name=")?;
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let after_open = &rest[quote.len_utf8()..];
    let end_rel = after_open.find(['"', '\''])?;
    if end_rel == 0 {
        return None;
    }
    let name = after_open[..end_rel].to_string();
    let after_quote = &after_open[end_rel + 1..];
    let after_ws = &after_quote[skip_js_space_len(after_quote)..];
    let after_gt = after_ws.strip_prefix('>')?;
    let consumed = text.len() - after_gt.len();
    Some((name, marker, consumed))
}

fn parse_dsml_param_open(text: &str) -> Option<(String, usize)> {
    let marker = dsml_marker_at(text)?;
    let mut rest = &text[marker.len()..];
    rest = &rest[skip_js_space_len(rest)..];
    let rest = rest.strip_prefix("parameter")?;
    let spaced = skip_js_space_len(rest);
    if spaced == 0 {
        return None;
    }
    let rest = &rest[spaced..];
    let rest = rest.strip_prefix("name=")?;
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let after_open = &rest[quote.len_utf8()..];
    let end_rel = after_open.find(['"', '\''])?;
    if end_rel == 0 {
        return None;
    }
    let name = after_open[..end_rel].to_string();
    let after_quote = &after_open[end_rel + 1..];
    let gt = after_quote.find('>')?;
    Some((name, text.len() - after_quote[gt + 1..].len()))
}

fn find_dsml_close_invoke(text: &str, from: usize, marker: &str) -> Option<(usize, usize)> {
    let mut position = from;
    while position < text.len() {
        let rel = text[position..].find('<')?;
        let start = position + rel;
        let after = &text[start + 1..];
        if let Some(rest) = after.strip_prefix('/')
            && let Some(rest) = rest.strip_prefix(marker)
        {
            let rest = &rest[skip_js_space_len(rest)..];
            if let Some(rest) = rest.strip_prefix("invoke") {
                let rest = &rest[skip_js_space_len(rest)..];
                if let Some(tail) = rest.strip_prefix('>') {
                    return Some((start, text.len() - tail.len()));
                }
            }
        }
        position = start + 1;
    }
    None
}

#[derive(Clone, Copy, PartialEq)]
enum ParamTerminator {
    Consuming,
    Lookahead,
}

fn find_dsml_param_terminator(
    text: &str,
    from: usize,
) -> Option<(usize, usize, ParamTerminator)> {
    let mut position = from;
    while position < text.len() {
        let rel = text[position..].find('<')?;
        let start = position + rel;
        let after = &text[start + 1..];
        let (closing, after_slash) = match after.strip_prefix('/') {
            Some(rest) => (true, rest),
            None => (false, after),
        };
        let Some(marker) = dsml_marker_at(after_slash) else {
            position = start + 1;
            continue;
        };
        let after_marker = &after_slash[marker.len()..];
        let after_marker = &after_marker[skip_js_space_len(after_marker)..];
        if let Some(after_invoke) = after_marker.strip_prefix("invoke") {
            if closing {
                let after_invoke = &after_invoke[skip_js_space_len(after_invoke)..];
                if let Some(tail) = after_invoke.strip_prefix('>') {
                    return Some((start, text.len() - tail.len(), ParamTerminator::Lookahead));
                }
            }
        } else if let Some(after_param) = after_marker.strip_prefix("parameter") {
            if closing {
                let after_param = &after_param[skip_js_space_len(after_param)..];
                if let Some(tail) = after_param.strip_prefix('>') {
                    return Some((start, text.len() - tail.len(), ParamTerminator::Consuming));
                }
            } else {
                let ws = skip_js_space_len(after_param);
                let stripped = &after_param[ws..];
                if let Some(tail) = stripped.strip_prefix('>') {
                    return Some((start, text.len() - tail.len(), ParamTerminator::Consuming));
                }
                if ws > 0 && stripped.starts_with("name=") {
                    return Some((start, start, ParamTerminator::Lookahead));
                }
            }
        }
        position = start + 1;
    }
    None
}

fn parse_dsml_parameters(body: &str) -> Map<String, Value> {
    let mut parameters = Map::new();
    let mut cursor = 0;
    while cursor < body.len() {
        // Locate the next parameter opening tag.
        let mut open: Option<(String, usize)> = None;
        let mut scan = cursor;
        while scan < body.len() {
            let Some(rel) = body[scan..].find('<') else { break };
            let start = scan + rel;
            let after = &body[start + 1..];
            if let Some((name, consumed)) = parse_dsml_param_open(after) {
                open = Some((name, start + 1 + consumed));
                break;
            }
            scan = start + 1;
        }
        let Some((name, value_start)) = open else { break };
        let Some((term_start, term_end, kind)) = find_dsml_param_terminator(body, value_start) else {
            break;
        };
        let raw = body[value_start..term_start].trim();
        let value = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
        parameters.insert(name, value);
        cursor = match kind {
            ParamTerminator::Consuming => term_end,
            ParamTerminator::Lookahead => term_start,
        };
    }
    if parameters.is_empty() {
        let raw = body.trim();
        let candidate = if raw.is_empty() { "{}" } else { raw };
        if let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(candidate) {
            parameters = parsed;
        }
    }
    parameters
}

fn replace_dsml_invokes(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    while cursor < text.len() {
        let Some(rel) = text[cursor..].find('<') else {
            output.push_str(&text[cursor..]);
            break;
        };
        let start = cursor + rel;
        let after = &text[start + 1..];
        let parsed = parse_dsml_invoke_open(after).and_then(|(name, marker, consumed)| {
            let open_end = start + 1 + consumed;
            let (close_start, close_end) = find_dsml_close_invoke(text, open_end, marker)?;
            Some((name, open_end, close_start, close_end))
        });
        let Some((name, open_end, close_start, close_end)) = parsed else {
            output.push_str(&text[cursor..start + 1]);
            cursor = start + 1;
            continue;
        };
        output.push_str(&text[cursor..start]);
        let parameters = parse_dsml_parameters(&text[open_end..close_start]);
        let name_json = serde_json::to_string(&Value::String(name)).unwrap_or_else(|_| "\"\"".into());
        let parameters_json = Value::Object(parameters).to_string();
        output.push_str(&format!(
            "<tool>{{\"name\":{name_json},\"arguments\":{parameters_json}}}</tool>"
        ));
        cursor = close_end;
    }
    output
}

fn strip_dsml_calls_tags(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    while cursor < text.len() {
        let Some(rel) = text[cursor..].find('<') else {
            output.push_str(&text[cursor..]);
            break;
        };
        let start = cursor + rel;
        let after = &text[start + 1..];
        let after = after.strip_prefix('/').unwrap_or(after);
        let matched = dsml_marker_at(after).and_then(|marker| {
            let rest = &after[marker.len()..];
            let rest = &rest[skip_js_space_len(rest)..];
            let rest = rest.strip_prefix("calls")?;
            let rest = &rest[skip_js_space_len(rest)..];
            let tail = rest.strip_prefix('>')?;
            Some(text.len() - tail.len())
        });
        if let Some(end) = matched {
            output.push_str(&text[cursor..start]);
            cursor = end;
            continue;
        }
        output.push_str(&text[cursor..start + 1]);
        cursor = start + 1;
    }
    output
}

fn normalize_dsml_tool_calls(text: &str) -> String {
    strip_dsml_calls_tags(&replace_dsml_invokes(text))
}

// ── Tag blocks and tool-call parsing ────────────────────────────────────────

struct TagBlock {
    start: usize,
    end: usize,
    inner: String,
}

fn find_tool_call_open(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut position = from;
    while position < text.len() {
        let rel = text[position..].find("<tool_call")?;
        let start = position + rel;
        let after = start + "<tool_call".len();
        let rest = &text[after..];
        if rest.starts_with('>') {
            return Some((start, after + 1));
        }
        let mut chars = rest.char_indices();
        if let Some((_, first)) = chars.next()
            && is_js_space(first)
        {
            for (offset, ch) in chars {
                if ch == '>' {
                    return Some((start, after + offset + 1));
                }
                if ch == '<' {
                    break;
                }
            }
        }
        position = after;
    }
    None
}

fn find_tag_blocks(
    text: &str,
    mut find_open: impl FnMut(&str, usize) -> Option<(usize, usize)>,
    close: &str,
) -> Vec<TagBlock> {
    let mut blocks = Vec::new();
    let mut position = 0;
    loop {
        let Some((open_start, open_end)) = find_open(text, position) else {
            break;
        };
        let Some(relative) = text[open_end..].find(close) else {
            break;
        };
        let close_start = open_end + relative;
        let end = close_start + close.len();
        blocks.push(TagBlock {
            start: open_start,
            end,
            inner: text[open_end..close_start].to_string(),
        });
        position = end;
    }
    blocks
}

struct RequestedName {
    original: String,
    normalized: String,
}

fn normalize_tool_name(name: &str) -> String {
    name.chars()
        .flat_map(char::to_lowercase)
        .filter(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
        .collect()
}

fn requested_tool_names(tools: &Value) -> Vec<RequestedName> {
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for tool in tools.as_array().into_iter().flatten() {
        let function = tool.as_object().and_then(|record| record.get("function")).and_then(Value::as_object);
        let name = function
            .and_then(|f| f.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        names.push(RequestedName {
            original: name.to_string(),
            normalized: normalize_tool_name(name),
        });
    }
    names
}

fn levenshtein_distance(left: &[char], right: &[char]) -> usize {
    if left == right {
        return 0;
    }
    if left.is_empty() {
        return right.len();
    }
    if right.is_empty() {
        return left.len();
    }
    let mut previous: Vec<usize> = (0..=right.len()).collect();
    let mut current = vec![0usize; right.len() + 1];
    for (i, &lc) in left.iter().enumerate() {
        current[0] = i + 1;
        for (j, &rc) in right.iter().enumerate() {
            let cost = usize::from(lc != rc);
            current[j + 1] = (current[j] + 1)
                .min(previous[j + 1] + 1)
                .min(previous[j] + cost);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[right.len()]
}

fn score_tool_name(emitted: &str, requested: &RequestedName) -> f64 {
    if emitted == requested.original {
        return 1.0;
    }
    let normalized = normalize_tool_name(emitted);
    if normalized.is_empty() || requested.normalized.is_empty() {
        return 0.0;
    }
    if normalized == requested.normalized {
        return 0.98;
    }
    let shorter = normalized.len().min(requested.normalized.len());
    let longer = normalized.len().max(requested.normalized.len());
    if shorter >= 4
        && (normalized.contains(requested.normalized.as_str())
            || requested.normalized.contains(normalized.as_str()))
    {
        return 0.86 - (longer - shorter) as f64 / longer.max(1) as f64 / 4.0;
    }
    let left: Vec<char> = normalized.chars().collect();
    let right: Vec<char> = requested.normalized.chars().collect();
    let distance = levenshtein_distance(&left, &right);
    let similarity = 1.0 - distance as f64 / longer.max(1) as f64;
    if similarity >= 0.72 { similarity } else { 0.0 }
}

fn resolve_requested_tool_name(emitted: &str, requested: &[RequestedName]) -> Option<String> {
    if requested.is_empty() {
        return Some(emitted.to_string());
    }
    let mut best: Option<(String, f64)> = None;
    let mut second_best = 0.0f64;
    for item in requested {
        let score = score_tool_name(emitted, item);
        match &best {
            None => {
                second_best = 0.0;
                best = Some((item.original.clone(), score));
            }
            Some((_, best_score)) if score > *best_score => {
                second_best = *best_score;
                best = Some((item.original.clone(), score));
            }
            Some(_) => {
                if score > second_best {
                    second_best = score;
                }
            }
        }
    }
    let (name, score) = best?;
    if score < 0.72 {
        return None;
    }
    if score < 0.98 && score - second_best < 0.08 {
        return None;
    }
    Some(name)
}

fn to_arguments_string(value: Option<&Value>) -> String {
    match value {
        None => "{}".to_string(),
        Some(Value::String(raw)) => match parse_loose_json_object(raw) {
            Some(parsed) => Value::Object(parsed).to_string(),
            None => raw.clone(),
        },
        Some(other) => other.to_string(),
    }
}

fn strip_ranges(text: &str, ranges: &[(usize, usize)]) -> String {
    let mut content = text.to_string();
    let mut sorted = ranges.to_vec();
    sorted.sort_by(|left, right| right.0.cmp(&left.0));
    for (range_start, range_end) in sorted {
        if range_start > content.len() || range_end > content.len() {
            continue;
        }
        let line_start = content[..range_start].rfind('\n').map_or(0, |index| index + 1);
        let next_line_break = content[range_end..].find('\n').map(|index| range_end + index);
        let line_end = next_line_break.unwrap_or(content.len());
        let remove_whole_line = content[line_start..range_start].trim().is_empty()
            && content[range_end..line_end].trim().is_empty();
        let (start, end) = if remove_whole_line {
            (line_start, next_line_break.map_or(line_end, |index| index + 1))
        } else {
            (range_start, range_end)
        };
        content.replace_range(start..end, "");
    }
    let mut collapsed = String::with_capacity(content.len());
    let mut newlines = 0usize;
    for ch in content.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                collapsed.push(ch);
            }
        } else {
            newlines = 0;
            collapsed.push(ch);
        }
    }
    collapsed.trim().to_string()
}

pub(crate) fn parse_tool_calls_from_text(
    text: &str,
    id_seed: &str,
    requested_tools: &Value,
    nonce: Option<&str>,
) -> (String, Option<Vec<Value>>) {
    let normalized = normalize_dsml_tool_calls(text);
    let requested_names = requested_tool_names(requested_tools);
    if !normalized.contains("<tool>") && !normalized.contains("<tool_call") {
        return (text.to_string(), None);
    }
    let mut blocks = find_tag_blocks(&normalized, |input, from| {
        input[from..]
            .find("<tool>")
            .map(|rel| (from + rel, from + rel + "<tool>".len()))
    }, "</tool>");
    blocks.extend(find_tag_blocks(&normalized, find_tool_call_open, "</tool_call>"));
    blocks.sort_by_key(|block| block.start);

    let mut tool_calls = Vec::new();
    let mut accepted_ranges = Vec::new();
    for block in blocks {
        let raw = block.inner.trim();
        let Some(parsed) = parse_loose_json_object(raw) else {
            continue;
        };
        let emitted_name = parsed
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| parsed.get("command").and_then(Value::as_str))
            .filter(|name| !name.is_empty());
        let Some(emitted_name) = emitted_name else {
            continue;
        };
        if let Some(expected) = nonce.filter(|value| !value.is_empty())
            && let Some(binding) = parsed.get("_nonce")
            && binding.as_str() != Some(expected)
        {
            continue;
        }
        let name = resolve_requested_tool_name(emitted_name, &requested_names)
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| emitted_name.to_string());
        let args = to_arguments_string(parsed.get("arguments"));
        tool_calls.push(json!({
            "id": format!("{id_seed}_{}", tool_calls.len()),
            "type": "function",
            "function": {"name": name, "arguments": args},
        }));
        accepted_ranges.push((block.start, block.end));
    }
    if tool_calls.is_empty() {
        return (text.to_string(), None);
    }
    (strip_ranges(&normalized, &accepted_ranges), Some(tool_calls))
}

pub(crate) fn build_tool_aware_result(
    raw_content: &str,
    requested_tools: &Value,
    nonce: Option<&str>,
    id_seed: &str,
) -> ToolAwareResult {
    let seed = format!("{id_seed}-{}", chrono::Utc::now().timestamp_millis());
    let (content, tool_calls) = parse_tool_calls_from_text(raw_content, &seed, requested_tools, nonce);
    ToolAwareResult {
        content,
        finish_reason: if tool_calls.is_some() { "tool_calls" } else { "stop" },
        tool_calls,
    }
}

fn chunk_value(cid: &str, created: i64, model: &str, delta: Value, finish: Option<&str>) -> Value {
    json!({
        "id": cid,
        "object": "chat.completion.chunk",
        "created": created,
        "model": model,
        "system_fingerprint": Value::Null,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish.map(|value| Value::String(value.to_string())).unwrap_or(Value::Null),
            "logprobs": Value::Null,
        }],
    })
}

pub(crate) fn build_tool_mode_response(
    mut completion: Value,
    requested_tools: &Value,
    nonce: Option<&str>,
    stream: bool,
    meta: &ToolModeMeta<'_>,
) -> Response {
    let content_value = completion["choices"][0]["message"]["content"].clone();
    let raw_content = match &content_value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other if js_truthy(other) => js_display(other),
        _ => String::new(),
    };
    let fallback_nonce = (nonce.is_none()
        && requested_tools.as_array().is_some_and(|tools| !tools.is_empty()))
    .then(generate_nonce);
    let effective_nonce = nonce.or(fallback_nonce.as_deref());
    let result = build_tool_aware_result(&raw_content, requested_tools, effective_nonce, meta.id_seed);
    if let Some(tool_calls) = &result.tool_calls {
        completion["choices"][0]["message"] = json!({
            "role": "assistant",
            "content": Value::Null,
            "tool_calls": tool_calls,
        });
        completion["choices"][0]["finish_reason"] = Value::String(result.finish_reason.into());
    } else {
        completion["choices"][0]["message"]["content"] = Value::String(result.content);
    }
    if !stream {
        let mut response = http::Response::new(reqwest::Body::from(completion.to_string()));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        return Response::from(response);
    }

    let choice = &completion["choices"][0];
    let message = &choice["message"];
    let finish_reason = choice["finish_reason"].as_str().unwrap_or("stop");
    let mut chunks = vec![chunk_value(
        &meta.cid,
        meta.created,
        meta.model,
        json!({"role": "assistant"}),
        None,
    )];
    let tool_calls = message["tool_calls"].as_array().filter(|calls| !calls.is_empty());
    if let Some(calls) = tool_calls {
        for (index, call) in calls.iter().enumerate() {
            let mut delta = Map::new();
            delta.insert("index".into(), json!(index));
            if let Some(fields) = call.as_object() {
                for (key, value) in fields {
                    delta.insert(key.clone(), value.clone());
                }
            }
            chunks.push(chunk_value(
                &meta.cid,
                meta.created,
                meta.model,
                Value::Object(delta),
                None,
            ));
        }
        chunks.push(chunk_value(
            &meta.cid,
            meta.created,
            meta.model,
            json!({}),
            Some(finish_reason),
        ));
    } else {
        let content = match &message["content"] {
            Value::Null => Value::String(String::new()),
            other => other.clone(),
        };
        chunks.push(chunk_value(
            &meta.cid,
            meta.created,
            meta.model,
            json!({"content": content}),
            Some(finish_reason),
        ));
    }
    let mut body = String::new();
    for chunk in chunks {
        body.push_str(&format!("data: {chunk}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    let mut response = http::Response::new(reqwest::Body::from(body));
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    headers.insert("cache-control", HeaderValue::from_static("no-cache"));
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    Response::from(response)
}
