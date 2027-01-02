use super::{NetworkPolicy, TransportError, base, default};
use crate::open_sse::providers;
use reqwest::{Response, Url, header::*};
use serde_json::{Value, json};
use std::collections::HashSet;

#[path = "codex_config.rs"]
mod config;
#[path = "../services/session_manager.rs"]
mod session_manager;
#[path = "codex_stream.rs"]
mod stream;
pub(crate) use stream::responses_json_idle;

pub(super) const ID: &str = "codex";
const ENCRYPTED: &str = "reasoning.encrypted_content";
const ALLOWED: &[&str] = &[
    "model",
    "input",
    "instructions",
    "tools",
    "tool_choice",
    "stream",
    "store",
    "reasoning",
    "service_tier",
    "include",
    "prompt_cache_key",
    "client_metadata",
    "text",
    "parallel_tool_calls",
];
const HOSTED: &[&str] = &[
    "image_generation",
    "web_search",
    "web_search_preview",
    "file_search",
    "computer",
    "computer_use_preview",
    "code_interpreter",
    "mcp",
    "local_shell",
    "tool_search",
];

fn unsupported(pattern: &str) -> bool {
    let mut class = false;
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if matches!(chars.next(), Some('p' | 'P')) && chars.as_str().starts_with('{') {
                    return true;
                }
            }
            '[' => class = true,
            ']' => class = false,
            '(' if !class => {
                if ["?=", "?!", "?<=", "?<!"]
                    .iter()
                    .any(|p| chars.as_str().starts_with(*p))
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn clean_schema(schema: &mut Value) {
    match schema {
        Value::Array(items) => items.iter_mut().for_each(clean_schema),
        Value::Object(fields) => {
            fields.remove("uniqueItems");
            if fields
                .get("pattern")
                .and_then(Value::as_str)
                .is_some_and(unsupported)
            {
                fields.remove("pattern");
            }
            for (key, value) in fields {
                match key.as_str() {
                    "default" | "enum" => {}
                    "properties" | "$defs" | "definitions" if value.is_object() => {
                        if let Some(map) = value.as_object_mut() {
                            map.values_mut().for_each(clean_schema);
                        }
                    }
                    _ => clean_schema(value),
                }
            }
        }
        _ => {}
    }
}

fn tools(body: &mut Value) {
    let Some(list) = body["tools"].as_array_mut() else {
        return;
    };
    let mut names = HashSet::<String>::new();
    list.retain_mut(|tool| match tool["type"].as_str().unwrap_or_default() {
        "namespace" => {
            for item in tool["tools"].as_array_mut().into_iter().flatten() {
                if let Some(name) = item["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    names.insert(name.chars().take(128).collect());
                }
                if let Some(schema) = item.get_mut("parameters") {
                    clean_schema(schema);
                }
            }
            true
        }
        "custom" => true,
        "function" => {
            let nested = &tool["function"];
            let name = tool["name"]
                .as_str()
                .or_else(|| nested["name"].as_str())
                .unwrap_or_default()
                .trim();
            if name.is_empty() {
                return false;
            }
            names.insert(name.to_owned());
            let mut flat =
                json!({"type":"function","name":name.chars().take(128).collect::<String>()});
            if let Some(desc) = tool["description"]
                .as_str()
                .or_else(|| nested["description"].as_str())
                .filter(|s| !s.is_empty())
            {
                flat["description"] = json!(desc);
            }
            flat["parameters"] = [&tool["parameters"], &nested["parameters"]]
                .into_iter()
                .find(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({"type":"object","properties":{}}));
            clean_schema(&mut flat["parameters"]);
            if let Some(strict) = tool["strict"]
                .as_bool()
                .or_else(|| nested["strict"].as_bool())
            {
                flat["strict"] = json!(strict);
            }
            *tool = flat;
            true
        }
        kind => HOSTED.contains(&kind) && tool["function"].is_null() && !tool["name"].is_string(),
    });
    if body["tool_choice"]["type"] == "function"
        && !names.contains(
            body["tool_choice"]["name"]
                .as_str()
                .unwrap_or_default()
                .trim(),
        )
    {
        if let Some(map) = body.as_object_mut() {
            map.remove("tool_choice");
        }
    }
}

fn web(list: &Value) -> bool {
    list.as_array()
        .is_some_and(|a| a.iter().any(|t| t["type"] == "web_search"))
}

fn tool_key(t: &Value) -> (String, String) {
    let name = t["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| t["function"]["name"].as_str())
        .unwrap_or_default();
    (
        t["type"].as_str().unwrap_or_default().to_owned(),
        name.to_owned(),
    )
}

fn message(role: &str, text: &str) -> Value {
    json!({"type":"message","role":role,"content":[{"type":"input_text","text":text}]})
}

fn server_id(id: &str) -> bool {
    ["rs_", "fc_", "resp_", "msg_"]
        .iter()
        .any(|p| id.starts_with(*p))
}

const PRIVATE_REASONING: &[&str] = &[
    "encrypted_content", "signature", "thoughtSignature", "thought_signature",
    "encryptedContent", "reasoning_signature", "reasoning_opaque", "reasoning_encrypted_content",
    "redactedContent", "reasoningOpaque", "reasoningEncryptedContent", "redactedData",
];

fn strip_private(value: &mut Value) {
    if let Some(fields) = value.as_object_mut() {
        for &key in PRIVATE_REASONING {
            fields.shift_remove(key);
        }
    }
}

fn clean_item(item: &mut Value) -> bool {
    match item["type"].as_str() {
        Some("thinking" | "redacted_thinking") => return false,
        Some("reasoning") => {
            let Some(Value::Array(summary)) = item.get_mut("summary") else {
                return false;
            };
            if summary.is_empty() {
                return false;
            }
            summary.iter_mut().for_each(strip_private);
            let summary = Value::Array(std::mem::take(summary));
            *item = json!({"type":"reasoning","summary":summary});
            return true;
        }
        _ => {}
    }
    strip_private(item);
    let assistant = item["role"] == "assistant";
    if let Some(Value::Array(parts)) = item.get_mut("content") {
        let nonempty = !parts.is_empty();
        parts.retain_mut(|part| {
            if assistant && matches!(part["type"].as_str(), Some("thinking" | "redacted_thinking" | "reasoning")) {
                return false;
            }
            strip_private(part);
            true
        });
        if assistant && nonempty && parts.is_empty() {
            return false;
        }
    }
    true
}

fn strip_stored_reference(item: &mut Value, lite: bool) -> bool {
    if let Some(id) = item.as_str() {
        return !server_id(id);
    }
    if item["type"] == "item_reference" {
        return false;
    }
    if item["role"] == "system" && (item["type"].is_null() || item["type"] == "" || item["type"] == "message") {
        item["role"] = json!("developer");
    }
    let developer = lite && item["role"] == "developer";
    if item["id"].as_str().is_some_and(|id| server_id(id) && !(developer && id.starts_with("msg_"))) {
        if let Some(fields) = item.as_object_mut() {
            fields.shift_remove("id");
        }
    }
    true
}

fn normalize_images(body: &mut Value) -> impl Iterator<Item = &mut Value> {
    body.get_mut("input")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get_mut("content")?.as_array_mut())
        .flatten()
        .filter_map(|part| {
            if part["type"] != "image_url" {
                return None;
            }
            let image = &part["image_url"];
            let url = image.as_str().or_else(|| image["url"].as_str()).filter(|s| !s.is_empty())?;
            let detail = image["detail"].as_str().filter(|s| !s.is_empty()).unwrap_or("auto");
            *part = json!({"type":"input_image","image_url":url,"detail":detail});
            part.get_mut("image_url")
        })
}

const IMAGE_LIMIT: usize = 10 * 1024 * 1024;
const IMAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
const IMAGE_PARALLELISM: usize = 4;
const IMAGE_TOTAL_LIMIT: usize = 40 * 1024 * 1024;

async fn fetch_image(raw: &str, budget: &std::sync::atomic::AtomicUsize) -> Option<String> {
    use crate::open_sse::lib::{client, public_proxy_host};
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::sync::atomic::Ordering::Relaxed;

    let url = Url::parse(raw).ok()?;
    if budget.load(Relaxed) == 0 || !public_proxy_host(&url) {
        return None;
    }
    // User images must never inherit provider headers or local-origin grants.
    let http = client(&url, &NetworkPolicy::default(), false).await.ok()?;
    if budget.load(Relaxed) == 0 {
        return None;
    }
    let mut response = http.get(url).send().await.ok()?;
    let limit = IMAGE_LIMIT.min(budget.load(Relaxed));
    if !response.status().is_success() || response.content_length().is_some_and(|n| n > limit as u64) {
        return None;
    }
    let mut bytes = Vec::new();
    loop {
        if budget.load(Relaxed) == 0 && response.content_length() != Some(0) {
            return None;
        }
        let Some(chunk) = response.chunk().await.ok()? else { break };
        // Charge even discarded responses against the shared download budget.
        let available = budget.fetch_update(Relaxed, Relaxed, |n| Some(n.saturating_sub(chunk.len()))).ok()?;
        if chunk.len() > available || chunk.len() > IMAGE_LIMIT - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let mime = match bytes.as_slice() {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [b'B', b'M', ..] => "image/bmp",
        _ => return None,
    };
    let mut data = format!("data:{mime};base64,");
    STANDARD.encode_string(bytes, &mut data);
    Some(data)
}

async fn prefetch_images(body: &mut Value, allowed: bool) {
    use futures_util::{StreamExt, stream::FuturesOrdered};
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

    let mut images = normalize_images(body);
    if !allowed || ["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline", "HTTPS_PROXY", "https_proxy",
        "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
        .iter().any(|key| std::env::var_os(key).is_some())
    {
        images.for_each(drop);
        return;
    }
    let download = AtomicUsize::new(IMAGE_TOTAL_LIMIT);
    let mut pending = FuturesOrdered::new();
    let deadline = tokio::time::Instant::now() + IMAGE_TIMEOUT;
    let mut remaining = IMAGE_TOTAL_LIMIT;
    loop {
        while pending.len() < IMAGE_PARALLELISM && remaining > 0 && download.load(Relaxed) > 0
            && tokio::time::Instant::now() < deadline
        {
            let Some(image) = images.next() else { break };
            if !image.as_str().is_some_and(|url| url.starts_with("https://")) {
                continue;
            }
            let budget = &download;
            pending.push_back(async move {
                let data = fetch_image(image.as_str()?, budget).await?;
                Some((image, data))
            });
        }
        let Ok(Some(result)) = tokio::time::timeout_at(deadline, pending.next()).await else {
            // Normalize any blocks not yet scheduled when the deadline expired.
            images.for_each(drop);
            break;
        };
        if let Some((image, data)) = result {
            if data.len() <= remaining {
                remaining -= data.len();
                *image = Value::String(data);
            }
        }
    }
}

pub(super) fn filtered_input(body: &mut Value) -> Result<Vec<Value>, TransportError> {
    use TransportError::InvalidRequest;
    let mut input = match body["input"].take() {
        Value::Array(a) => a,
        Value::String(s) if !s.trim().is_empty() => vec![message("user", &s)],
        Value::Null | Value::String(_) => vec![],
        _ => return Err(InvalidRequest),
    };
    if input.is_empty() {
        input.push(message("user", "..."));
    }
    input.retain_mut(|item| {
        // Keep only a public lookup hint until the scoped history pass.
        let hint = (item["type"] == "reasoning").then(|| item["id"].as_str())
            .flatten().filter(|id| id.starts_with("rs_") && id.len() > 3).map(str::to_owned);
        let keep = clean_item(item);
        if let Some(id) = hint {
            if !keep { *item = json!({"type":"reasoning","summary":[]}); }
            item["id"] = Value::String(id);
            return true;
        }
        keep
    });
    if let Some(reasoning) = body.get_mut("reasoning") {
        strip_private(reasoning);
    }
    Ok(input)
}

fn transform(
    body: &mut Value,
    model: &str,
    session: &str,
    restored: bool,
) -> Result<bool, TransportError> {
    use TransportError::InvalidRequest;
    let models = providers::models(ID).unwrap_or_default();
    let requested_model = body["model"].clone();
    let raw = requested_model
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(model);
    let valid_level = |level: &str| {
        matches!(level, "none" | "minimal" | "low" | "medium" | "high" | "xhigh")
    };
    let (base, parenthesized) = raw
        .trim_end()
        .strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .filter(|(id, level)| {
            !id.trim().is_empty()
                && !level.is_empty()
                && !level.contains(')')
                && !models.iter().any(|m| m.id == raw || m.upstream == raw)
        })
        .map_or((raw, None), |(id, level)| {
            let level = level.trim().to_ascii_lowercase();
            let effort = match level.as_str() {
                "off" => Some("none".to_owned()),
                s if valid_level(s) || matches!(s, "auto" | "max" | "ultra" | "persistent") => Some(level),
                s if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => {
                    // Codex uses discrete cutoffs, not the translator's budget midpoints.
                    let effort = match s.parse::<u64>().unwrap_or(u64::MAX) {
                        0 => "medium",
                        1..=768 => "minimal",
                        769..=4096 => "low",
                        4097..=16384 => "medium",
                        16385..=28672 => "high",
                        28673..=80384 => "xhigh",
                        _ => "max",
                    };
                    Some(effort.to_owned())
                }
                _ => None,
            };
            (id.trim(), effort)
        });
    let entry = models.iter().find(|m| m.id == base);
    let override_effort = entry
        .filter(|m| parenthesized.as_deref() != Some("persistent")
            || m.options.thinking_levels.contains(&"persistent"))
        .and_then(|m| m.caps)
        .filter(|caps| caps.reasoning)
        .and_then(|caps| match parenthesized.as_deref() {
            Some("none") if !caps.thinking_can_disable => Some("minimal"),
            level => level,
        })
        .or_else(|| {
            let level = parenthesized.as_deref()?;
            if entry.is_some() || level == "persistent" {
                return None;
            }
            // Unlisted GPT-5 text variants inherit reasoning before dash suffix removal.
            let name = base.to_ascii_lowercase();
            (name.starts_with("gpt-5") && !name.contains("image")).then_some(level)
        });
    let upstream = entry
        .filter(|m| !m.upstream.is_empty())
        .map_or(base, |m| m.upstream)
        .to_owned();
    let eligible = config::LITE.contains(&upstream.as_str());
    let (id, suffix) = upstream
        .rsplit_once('-')
        .filter(|(id, level)| {
            !id.trim().is_empty()
                && valid_level(level)
                && !models.iter().any(|m| m.id == upstream.as_str())
        })
        .map_or((upstream.as_str(), None), |(id, level)| (id, Some(level)));
    // The executor alone sets this after filtering and scoped restoration.
    let mut input = if restored {
        let Value::Array(items) = body["input"].take() else { return Err(InvalidRequest) };
        items
    } else {
        let mut items = filtered_input(body)?;
        items.retain_mut(clean_item);
        items
    };
    if body["_autoCodexWebSearch"] == true && !web(&body["tools"]) {
        if !body["tools"].is_array() {
            body["tools"] = json!([]);
        }
        body["tools"]
            .as_array_mut()
            .ok_or(InvalidRequest)?
            .push(json!({"type":"web_search"}));
    }
    let mut converted = false;
    if eligible
        && (web(&body["tools"])
            || input
                .iter()
                .any(|i| i["type"] == "additional_tools" && web(&i["tools"])))
    {
        let mut list = body["tools"].as_array().cloned().unwrap_or_default();
        let mut seen: HashSet<_> = list.iter().map(tool_key).collect();
        input.retain(|item| {
            if item["type"] != "additional_tools" {
                return true;
            }
            converted = true;
            for t in item["tools"].as_array().into_iter().flatten() {
                if seen.insert(tool_key(t)) {
                    list.push(t.clone());
                }
            }
            false
        });
        body["tools"] = Value::Array(list);
    }
    let lite = eligible && !web(&body["tools"]);
    if input.is_empty() {
        input.push(message("user", "..."));
    }
    input.retain_mut(|item| strip_stored_reference(item, lite));
    tools(body);
    body["stream"] = json!(true);
    body["store"] = json!(false);
    if !session.is_empty() && body["prompt_cache_key"].as_str().is_none_or(str::is_empty) {
        body["prompt_cache_key"] = json!(session);
    }
    if lite {
        if !input.iter().any(|i| i["type"] == "additional_tools") {
            let instructions = body["instructions"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(config::INSTRUCTIONS);
            input.insert(0, message("developer", instructions));
            let list = body["tools"].as_array().cloned().unwrap_or_default();
            input.insert(
                0,
                json!({"type":"additional_tools","role":"developer","tools":list}),
            );
        }
        body["instructions"] = json!("");
        body["tools"] = Value::Null;
        if body["tool_choice"].is_null() || body["tool_choice"] == "" || body["tool_choice"] == false {
            body["tool_choice"] = json!("auto");
        }
        body["parallel_tool_calls"] = json!(false);
    } else {
        body.as_object_mut()
            .ok_or(InvalidRequest)?
            .remove("parallel_tool_calls");
        if !converted
            && body["instructions"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
        {
            body["instructions"] = json!(config::INSTRUCTIONS);
        }
    }
    body["input"] = Value::Array(input);
    body["model"] = json!(id);
    let levels = models
        .iter()
        .find(|m| m.id == id)
        .map(|m| m.options.thinking_levels)
        .unwrap_or_default();
    let mut reasoning = body["reasoning"].take();
    let default_reasoning = reasoning.is_null();
    if default_reasoning {
        reasoning = json!({});
    }
    let fields = reasoning.as_object_mut().ok_or(InvalidRequest)?;
    if let Some(effort) = override_effort {
        fields.insert("effort".into(), json!(effort));
    } else if default_reasoning {
        let effort = body["reasoning_effort"]
            .as_str()
            .filter(|level| !level.is_empty())
            .or(suffix)
            .unwrap_or(if lite { "medium" } else { "low" });
        fields.insert("effort".into(), json!(effort));
    }
    if let Some(effort) = fields.get("effort").and_then(Value::as_str) {
        let normalized = match effort {
            "persistent" => levels.contains(&effort).then_some("disabled"),
            e if levels.contains(&e) => Some(e),
            "none" | "minimal" if config::LITE.contains(&id) => Some("low"),
            "ultra" if levels.contains(&"max") => Some("max"),
            "max" | "ultra" => Some("xhigh"),
            e => Some(e),
        };
        if let Some(level) = normalized {
            let value = json!(level);
            if !level.is_empty() && level != "none" {
                if !body["include"].is_array() {
                    body["include"] = json!([]);
                }
                let include = body["include"].as_array_mut().ok_or(InvalidRequest)?;
                if !include.iter().any(|v| v == ENCRYPTED) {
                    include.push(json!(ENCRYPTED));
                }
            }
            fields.insert("effort".into(), value);
        } else {
            fields.remove("effort");
        }
    }
    if lite {
        reasoning["context"] = json!("all_turns");
    } else if reasoning["summary"].is_null() || reasoning["summary"] == "" || reasoning["summary"] == false {
        reasoning["summary"] = json!("auto");
    }
    body["reasoning"] = reasoning;
    if body["service_tier"] == "fast" {
        body["service_tier"] = json!("priority");
    }
    let priority = body["service_tier"] == "priority";
    body.as_object_mut()
        .ok_or(InvalidRequest)?
        .retain(|k, _| ALLOWED.contains(&k.as_str()) && (k != "service_tier" || priority));
    Ok(lite)
}

impl crate::open_sse::translator::RequestFormat {
    pub(crate) fn preview_codex(body: &mut Value, model: &str) -> Result<(), TransportError> {
        let fields = body.as_object_mut().ok_or(TransportError::InvalidRequest)?;
        fields.remove("client_metadata");
        fields.remove("prompt_cache_key");
        transform(body, model, "", false)?;
        normalize_images(body).for_each(drop);
        Ok(())
    }
}

pub(super) fn prepare<'a>(
    mut urls: Vec<Url>,
    model: &str,
    mut body: Value,
    c: &Value,
    policy: &'a NetworkPolicy<'a>,
    restored: bool,
) -> Result<base::Request<'a>, TransportError> {
    if !body.is_object() {
        return Err(TransportError::InvalidRequest);
    }
    if body.as_object_mut().and_then(|fields| fields.remove("_compact")) == Some(Value::Bool(true)) {
        for url in &mut urls {
            url.path_segments_mut()
                .map_err(|_| TransportError::InvalidDestination)?
                .pop_if_empty()
                .push("compact");
        }
    }
    let session = session_manager::resolve(&body, c);
    let lite = transform(&mut body, model, &session, restored)?;
    let token = c["accessToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| c["apiKey"].as_str())
        .ok_or(TransportError::InvalidRequest)?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    headers.insert(AUTHORIZATION, default::sensitive(token, true)?);
    headers.insert("originator", HeaderValue::from_static("codex_cli_rs"));
    headers.insert("version", HeaderValue::from_static(config::VERSION));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_str(&format!("codex_cli_rs/{}", config::VERSION))
            .map_err(|_| TransportError::InvalidRequest)?,
    );
    headers.insert("session_id", default::sensitive(&session, false)?);
    if lite {
        headers.insert(
            "x-openai-internal-codex-responses-lite",
            HeaderValue::from_static("true"),
        );
    }
    if let Some(account) = ["workspaceId", "chatgptAccountId", "accountId"]
        .iter()
        .find_map(|key| {
            c["providerSpecificData"][*key]
                .as_str()
                .filter(|s| !s.is_empty())
        })
    {
        headers.insert("chatgpt-account-id", default::sensitive(account, false)?);
    }
    Ok(base::Request {
        urls,
        headers,
        body,
        config: super::config(ID),
        policy,
        fixed: true,
    
        claude_tools: None,})
}

pub(super) async fn execute(
    mut request: base::Request<'_>,
    credentials: &Value,
    stream: bool,
    prepared: Option<&super::thinking::Prepared>,
) -> Result<Response, TransportError> {
    let url = request.urls.first().ok_or(TransportError::InvalidDestination)?;
    let compact = url.path().ends_with("/compact");
    let allow_fetch = !compact && !cfg!(test) && request.policy.proxy.is_none()
        && !request.policy.unresolved_proxy && request.policy.local_origin.is_none();
    prefetch_images(&mut request.body, allow_fetch).await;
    let (attempts, delay) = base::retry(503, &request.config["retry"]);
    let single = credentials["availableAccountCount"]
        .as_u64()
        .is_some_and(|n| n <= 1);
    let mut attempt = 0;
    let mut recovered = false;
    // A proxied or compacting POST is never replayed on a transport error or an HTTP
    // rejection: delivery may already have happened. The one replay left is a Busy
    // overload, which peek only classifies while the handshake holds, before any output.
    let no_replay = compact || request.policy.proxy.is_some();
    loop {
        let response = if no_replay || recovered {
            let deadline = tokio::time::Instant::now() + request.timeout_limit();
            request.send_once(url, &request.body, deadline).await?
        } else {
            request.send().await?
        };
        // Compaction returns a plain JSON body the caller handles verbatim.
        if compact {
            return Ok(response);
        }
        let upstream_status = response.status();
        match stream::peek(response, !stream).await? {
            stream::ResultKind::Forward(response) => {
                // A proxied POST is delivered as-is: replaying it, for an encrypted-reasoning
                // retry or anything else, could duplicate a turn the upstream already took.
                if no_replay { return Ok(response); }
                if upstream_status.is_success() && response.status() == 504 {
                    return Err(TransportError::Timeout);
                }
                // peek normalizes only a confirmed HTTP/SSE rejection before any output.
                const INVALID: &str = "invalid_encrypted_content";
                if !recovered && response.status() == 400 && let Some(scope) = prepared
                    && scope.binding()["policy"]["recovery"] == "retry"
                    && request.body["input"].as_array().is_some_and(|items| items.iter().any(|item|
                        item["type"] == "reasoning" && item["encrypted_content"].as_str().is_some_and(|s| !s.is_empty())))
                {
                    let marker = stream::error(400, INVALID);
                    if marker.content_length().is_some() && response.content_length() == marker.content_length() {
                        let expected = marker.bytes().await.map_err(|_| TransportError::DeliveryUnknown)?;
                        let original: http::Response<reqwest::Body> = response.into();
                        let (parts, body) = original.into_parts();
                        let bytes = reqwest::Response::from(http::Response::new(body)).bytes().await
                            .map_err(|_| TransportError::DeliveryUnknown)?;
                        if bytes == expected {
                            scope.reject(INVALID, &request.body["input"]).await;
                            if let Some(items) = request.body["input"].as_array_mut() {
                                items.retain_mut(clean_item);
                            }
                            recovered = true;
                            continue;
                        }
                        return Ok(http::Response::from_parts(parts, reqwest::Body::from(bytes)).into());
                    }
                }
                if response.status() == 429 {
                    // Leave the body intact for chat_core to resolve the reset time.
                    tracing::warn!("Codex upstream rate limit reached (429)");
                }
                return Ok(response);
            }
            stream::ResultKind::Busy(message, startup, capacity) => {
                if recovered { return Ok(stream::error(503, &message)); }
                // Busy is only classified while the handshake is still held, so no output
                // was produced and replaying the same committed route cannot duplicate it.
                if startup && !single {
                    tracing::warn!("Codex SSE startup overload; account failover");
                } else if capacity {
                    tracing::warn!("Codex model at capacity; account fallback");
                } else if attempt >= attempts {
                    tracing::warn!(attempt, attempts, "Codex SSE overload retries exhausted");
                } else {
                    attempt += 1;
                    tokio::time::sleep(delay).await;
                    continue;
                }
                return Ok(stream::error(503, &message));
            }
        }
    }
}
