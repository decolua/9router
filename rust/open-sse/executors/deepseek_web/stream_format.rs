// Pure DeepSeek stream content and citation formatting (port of deepseek-web/stream-format.js).
use serde_json::Value;

pub(super) fn is_thinking_model(model: &str) -> bool {
    let m = model.to_lowercase();
    m.contains("think") || m.contains("r1") || m.contains("reason")
}

pub(super) fn is_search_model(model: &str) -> bool {
    let m = model.to_lowercase();
    m.contains("search") || m.contains("fold")
}

pub(super) fn clean_deepseek_token(text: &str) -> String {
    let without_finished = text.replace("FINISHED", "");
    for prefix in ["SEARCH", "WEB_SEARCH", "SEARCHING"] {
        if without_finished.len() >= prefix.len()
            && without_finished.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
        {
            let rest = &without_finished[prefix.len()..];
            let trimmed = rest.trim_start_matches(|c: char| c.is_whitespace());
            return trimmed.to_string();
        }
    }
    without_finished
}

fn replace_citations(text: &str, silent: bool) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(pos) = rest.find("[citation:") {
        out.push_str(&rest[..pos]);
        rest = &rest[pos..];
        let after = &rest["[citation:".len()..];
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && after.as_bytes().get(digits) == Some(&b']') {
            let number = &after[..digits];
            if !silent { out.push('['); out.push_str(number); out.push(']'); }
            rest = &after[digits + 1..];
            continue;
        }
        out.push_str("[");
        rest = &rest[1..];
    }
    out.push_str(rest);
    out
}

pub(super) fn format_stream_content(raw: &str, model: &str) -> String {
    let text = clean_deepseek_token(raw);
    if !is_search_model(model) { return text; }
    replace_citations(&text, model.to_lowercase().contains("search-silent"))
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

fn js_number(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
        Value::Bool(true) => 1.0,
        Value::Null | Value::Bool(false) | Value::Array(_) | Value::Object(_) => 0.0,
    }
}

fn js_template(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(v)) => v.to_string(),
        Some(Value::Number(v)) => v.to_string(),
        Some(Value::String(v)) => v.clone(),
        Some(Value::Array(items)) => items.iter().map(|v| match v {
            Value::Null => String::new(), _ => js_template(Some(v)),
        }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

pub(super) fn append_search_citations(search_results: &[Value], model: &str) -> String {
    if search_results.is_empty() || model.to_lowercase().contains("search-silent") {
        return String::new();
    }
    let mut rows: Vec<(f64, String)> = search_results.iter().filter_map(|row| {
        let cite = row.get("cite_index")?;
        if !js_truthy(cite) { return None; }
        let line = format!("[{}]: [{}]({})",
            js_template(Some(cite)),
            js_template(row.get("title")),
            js_template(row.get("url")));
        Some((js_number(cite), line))
    }).collect();
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    rows.into_iter().map(|(_, line)| line).collect::<Vec<_>>().join("\n")
}
