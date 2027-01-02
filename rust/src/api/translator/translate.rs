use super::*;
use crate::open_sse::{
    providers,
    translator::{
        RequestFormat, RequestOptions, commandcode, kiro, ollama,
    },
};

#[path = "../../../open-sse/executors/cursor_payload.rs"]
mod cursor_payload;
#[path = "../../../open-sse/executors/cursor_request.rs"]
mod cursor_request;

use crate::open_sse::executors::GOOGLE_AI_PLAN;
const CURSOR_AGENT_URL: &str = "https://agent.api5.cursor.sh/agent.v1.AgentService/Run";
const CURSOR_PATH: &str = "/aiserver.v1.ChatService/StreamUnifiedChatWithTools";
// Uint8Array expands to one JSON map entry per byte in the Node preview.
const MAX_CURSOR_PREVIEW: usize = 256 * 1024;

// Preview has an OpenAI intermediate and no runtime transport override.
fn opencode_preview(provider: &str, model: &str) -> Option<(&'static str, RequestFormat)> {
    use RequestFormat::{OpenAi, Responses};
    let route = executors::opencode_protocol(provider, model, OpenAi)?;
    if provider == "opencode" || (provider == "opencode-go" && route.1 == Responses) {
        return Some(route);
    }
    if executors::zen_responses(model) {
        if provider == "opencode-zen" {
            return Some(route);
        }
        return executors::opencode_protocol(provider, model.rsplit('/').next()?, OpenAi);
    }
    let endpoint = providers::lookup(provider)?.endpoint;
    Some((endpoint.strip_prefix(OPENCODE_ORIGIN)?, OpenAi))
}

const OPENCODE_ORIGIN: &str = "https://opencode.ai";

fn opencode_body(body: &mut Value, provider: &str, model: &str, protocol: RequestFormat) {
    let free = provider == "opencode";
    let zen = provider == "opencode-zen";
    let responses = protocol == RequestFormat::Responses;
    let Some(map) = body.as_object_mut() else { return };
    if !free && map.get("stream") != Some(&Value::Bool(true)) {
        map.remove("stream_options");
    }
    if free && !map.get("model").is_some_and(truthy) {
        map.insert("model".into(), model.into());
    }
    if free || zen || responses {
        map.insert("stream".into(), true.into());
    }
    if responses && !zen {
        map.insert("store".into(), false.into());
        let cap = map.remove("max_completion_tokens").or(map.remove("max_tokens"));
        if let Some(cap) = cap {
            map.entry("max_output_tokens").or_insert(cap);
        }
        if free {
            let base = model.trim_end().strip_suffix(')').and_then(|s| s.rsplit_once('('))
                .map_or(model, |(id, _)| id).trim();
            if base == "muse-spark-1.3-contributor-free" && map.contains_key("tool_choice") {
                map.insert("tool_choice".into(), "auto".into());
            }
            let effort = map.get("reasoning_effort").and_then(Value::as_str)
                .or_else(|| map.get("reasoning")?["effort"].as_str());
            if let Some(effort) = effort {
                let effort = effort.trim().to_ascii_lowercase();
                map.remove("reasoning_effort");
                let reasoning = map.entry("reasoning").or_insert_with(|| json!({}));
                if !reasoning.is_object() {
                    *reasoning = json!({});
                }
                reasoning["effort"] = effort.into();
            }
        } else if let Some(effort) = map.remove("reasoning_effort") {
            map.entry("reasoning").or_insert_with(|| json!({"effort":effort}));
        }
        if let Some(reasoning) = map.get_mut("reasoning").filter(|r| r.is_object())
            && (!free || reasoning["effort"].is_string()) && !truthy(&reasoning["summary"])
        {
            reasoning["summary"] = "auto".into();
        }
    } else if free && map.get("reasoning_effort").and_then(Value::as_str) == Some("auto") {
        map.remove("reasoning_effort");
    }
    if !free {
        executors::prepare_opencode_paid_tools(provider, model, protocol, body);
    } else if responses {
        executors::normalize_opencode_response_names(body);
        executors::opencode_input(body, true);
        if !truthy(&body["tool_choice"]) {
            body["tool_choice"] = "auto".into();
        }
    }
}

fn cursor_preview(body: Value, model: &str) -> Result<(Value, bool)> {
    let agent = cursor_request::is_agent_capable_request(&body);
    let frame = cursor_payload::build_frame(&body, model, false).map_err(bad)?;
    if frame.len() > MAX_CURSOR_PREVIEW {
        return Err(Failure(413, "Cursor preview too large".into()));
    }
    let bytes = frame
        .into_iter()
        .enumerate()
        .map(|(i, byte)| (i.to_string(), Value::from(byte)))
        .collect();
    Ok((Value::Object(bytes), agent))
}

type Fields = serde_json::Map<String, Value>;

fn chatgpt_tools(tools: Value, depth: usize, out: &mut Vec<Value>) -> Result<()> {
    let invalid = || bad("Invalid ChatGPT tools.");
    let Value::Array(items) = tools else { return Err(invalid()) };
    if depth > 5 {
        return Err(invalid());
    }
    for mut item in items {
        if !item.is_object() {
            return Err(invalid());
        }
        match item["type"].as_str() {
            Some("namespace") => chatgpt_tools(item["tools"].take(), depth + 1, out)?,
            Some("function" | "custom" | "web_search" | "web_search_preview") => out.push(item),
            _ => {}
        }
    }
    Ok(())
}

fn chatgpt_preview(map: &mut Fields, model: &str) -> Result<()> {
    map.retain(|key, _| !key.starts_with('_') && !matches!(key.as_str(),
        "background" | "conversation" | "max_output_tokens" | "max_tokens" | "max_completion_tokens"
        | "max_tool_calls" | "metadata" | "moderation" | "multi_agent" | "prompt"
        | "prompt_cache_retention" | "safety_identifier" | "temperature" | "top_logprobs"
        | "top_p" | "truncation" | "user" | "previous_response_id"));
    map.insert("model".into(), model.into());
    map.insert("store".into(), false.into());
    map.insert("stream".into(), true.into());
    let mut input = match map.remove("input") {
        Some(Value::String(text)) => vec![json!({"role":"user", "content":text})],
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    for item in &mut input {
        if item["type"] == "additional_tools" {
            let mut tools = Vec::new();
            chatgpt_tools(item["tools"].take(), 0, &mut tools)?;
            item["tools"] = Value::Array(tools);
        }
        if item["role"] == "system" {
            item["role"] = "developer".into();
        }
    }
    if let Some(tools) = map.remove("tools") {
        let mut supported = Vec::new();
        chatgpt_tools(tools, 0, &mut supported)?;
        let (client, hosted): (Vec<_>, Vec<_>) = supported.into_iter()
            .partition(|t| matches!(t["type"].as_str(), Some("function" | "custom")));
        if !client.is_empty() {
            input.insert(0, json!({"type":"additional_tools", "role":"developer", "tools":client}));
        }
        map.insert("tools".into(), Value::Array(hosted));
    }
    map.insert("input".into(), Value::Array(input));
    Ok(())
}

fn schema_numbers(node: &mut Value) {
    match node {
        Value::Array(items) => items.iter_mut().for_each(schema_numbers),
        Value::Object(fields) => for (key, value) in fields {
            if matches!(key.as_str(), "minimum" | "maximum" | "minLength" | "maxLength"
                | "minItems" | "maxItems" | "minProperties" | "maxProperties" | "multipleOf")
                && let Some(text) = value.as_str().map(str::trim)
                && let Ok(n) = text.parse::<f64>() && n.is_finite()
            {
                *value = text.parse::<i64>().map(Value::from).unwrap_or_else(|_| Value::from(n));
            } else {
                schema_numbers(value);
            }
        },
        _ => {}
    }
}

fn preview_params(map: &mut Fields, provider: &str, model: &str, stream: bool) {
    let name = model.to_ascii_lowercase();
    if provider != "github" && !stream && map.get("stream").and_then(Value::as_bool) != Some(true) {
        map.remove("stream_options");
    }
    if name.contains("claude") {
        map.remove("temperature");
    }
    if matches!(provider, "mistral" | "cerebras" | "nvidia") {
        map.remove("client_metadata");
    }
    match provider {
        "openai" => {
            if let Some(cap) = map.remove("max_tokens") {
                map.entry("max_completion_tokens").or_insert(cap);
            }
        }
        "github" => {
            if ["gpt-5", "gpt-6", "o1-", "o3-", "o4-"].iter().any(|s| name.contains(*s))
                && let Some(cap) = map.remove("max_tokens")
            {
                map.insert("max_completion_tokens".into(), cap);
            }
            if name.contains("gpt-5.4") {
                map.remove("temperature");
            }
            if let Some((_, suffix)) = name.split_once("claude")
                && !["opus", "sonnet"].iter().any(|s| suffix.split_once(*s)
                    .is_some_and(|(_, version)| version.contains("4.6")))
            {
                map.remove("thinking");
                map.remove("reasoning_effort");
            }
            if map.get("reasoning_effort").and_then(Value::as_str) == Some("none") {
                map.remove("reasoning_effort");
            }
        }
        "mistral" => {
            let meta = map.entry("metadata").or_insert(Value::Null);
            if !meta.is_object() { *meta = json!({}); }
            if meta["call_source"].is_null() || meta["call_source"] == "" {
                meta["call_source"] = "vibe_code".into();
            }
        }
        "nvidia" => {
            for key in ["prompt_cache_key", "service_tier", "anthropic_beta", "thinking_budget", "user_id", "custom_field"] {
                map.remove(key);
            }
            if name.contains("minimax") { map.remove("thinking"); }
            if map.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(model)
                == "nvidia/nemotron-3.5-lightning-30b-a3b"
            {
                let kwargs = map.entry("chat_template_kwargs").or_insert(Value::Null);
                if !kwargs.is_object() { *kwargs = json!({}); }
                kwargs["force_nonempty_content"] = true.into();
            }
            if let Some(tools) = map.get_mut("tools").filter(|v| v.is_array()) {
                schema_numbers(tools);
            }
        }
        "volcengine-ark" if name.contains("kimi") || name.contains("glm-5") => {
            let limit = providers::models(provider).unwrap_or_default().iter()
                .find(|m| m.id == model || m.upstream == model)
                .and_then(|m| m.caps).map(|caps| caps.max_output).filter(|n| *n > 0);
            let limit = if name.contains("kimi") { Some(limit.unwrap_or(32768).min(32768)) } else { limit };
            if let Some(limit) = limit {
                for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                    if map.get(key).and_then(Value::as_f64).is_some_and(|n| n > f64::from(limit)) {
                        map.insert(key.into(), limit.into());
                    }
                }
            }
        }
        _ => {}
    }
    let Some(messages) = map.get_mut("messages").and_then(Value::as_array_mut) else { return };
    for msg in messages.iter_mut().filter_map(Value::as_object_mut) {
        if provider == "cloudflare-ai" && let Some(parts) = msg.get("content").and_then(Value::as_array) {
            let content: String = parts.iter().filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str()).collect();
            msg.insert("content".into(), content.into());
        }
        if msg.get("role").and_then(Value::as_str) != Some("assistant") { continue; }
        if matches!(provider, "groq" | "mistral" | "cerebras") {
            for key in ["reasoning_content", "reasoning", "reasoning_details"] { msg.remove(key); }
        } else if provider == "nvidia" && let Some(reasoning) = msg.remove("reasoning")
            && msg.get("reasoning_content").is_none_or(|v| v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()))
        {
            msg.insert("reasoning_content".into(), reasoning);
        }
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

impl RequestFormat {
    pub(crate) fn detect_source(body: &Value) -> Option<Self> {
        let source = detect(body);
        format(source, source, source).ok()
    }
}

fn detect(body: &Value) -> &'static str {
    if (body["input"].is_array() || (body["input"].is_string() && truthy(&body["input"])))
        && !truthy(&body["messages"])
    {
        return "openai-responses";
    }
    if truthy(&body["request"]["contents"]) && body["userAgent"] == "antigravity" {
        return "antigravity";
    }
    if body["contents"].is_array() {
        return "gemini";
    }
    if !body["messages"].is_array()
        || ["stream_options", "response_format", "logit_bias", "user"]
            .iter()
            .any(|key| truthy(&body[*key]))
        || [
            "logprobs",
            "top_logprobs",
            "n",
            "presence_penalty",
            "frequency_penalty",
        ]
        .iter()
        .any(|key| body.get(*key).is_some())
    {
        return "openai";
    }
    if truthy(&body["system"]) || truthy(&body["anthropic_version"]) {
        return "claude";
    }
    if let Some(parts) = body["messages"][0]["content"].as_array()
        && parts.first().is_some_and(|p| p["type"] == "text")
        && !field(body, "model").is_some_and(|m| m.contains('/'))
    {
        if parts
            .iter()
            .any(|p| p["type"] == "image" && p["source"]["type"] == "base64")
        {
            return "claude";
        }
        if parts
            .iter()
            .any(|p| p["type"] == "image_url" && truthy(&p["image_url"]["url"]))
        {
            return "openai";
        }
        if parts
            .iter()
            .any(|p| p["type"] == "tool_use" || p["type"] == "tool_result")
        {
            return "claude";
        }
    }
    if body.get("system").is_some() {
        return "claude";
    }
    "openai"
}

fn target(provider: &str, extra: &Value) -> &'static str {
    if provider.starts_with("anthropic-compatible-") {
        return "claude";
    }
    if provider.starts_with("openai-compatible-") {
        return if executors::is_openai_compatible_chat(provider, extra) {
            "openai"
        } else {
            "openai-responses"
        };
    }
    providers::lookup(provider)
        .map(|p| p.format)
        .filter(|f| !f.is_empty())
        .unwrap_or("openai")
}

fn format(name: &str, source: &str, dest: &str) -> Result<RequestFormat> {
    match name {
        "openai" => Ok(RequestFormat::OpenAi),
        "openai-responses" => Ok(RequestFormat::Responses),
        "claude" => Ok(RequestFormat::Claude),
        "gemini" | "vertex" | "gemini-cli" | "antigravity" => Ok(RequestFormat::Gemini),
        _ => Err(Failure(
            501,
            format!("Unsupported translation: {source} -> {dest}"),
        )),
    }
}

fn scrub(value: &mut Value, projects: bool) {
    match value {
        Value::Object(map) => map.retain(|key, child| {
            let name = key.to_ascii_lowercase().replace(['-', '_'], "");
            if projects && matches!(name.as_str(), "project" | "projectid" | "xgooguserproject") {
                return false;
            }
            scrub(child, projects);
            true
        }),
        Value::Array(items) => items.iter_mut().for_each(|item| scrub(item, projects)),
        Value::String(text) if text.trim_start().starts_with(['{', '[']) => {
            if let Ok(mut nested) = serde_json::from_str::<Value>(text)
                && files::redact(&mut nested)
            {
                *text = nested.to_string();
            }
        }
        _ => {}
    }
}

pub(super) async fn run(
    State(pool): State<SqlitePool>,
    Extension(logs): Extension<console::Logs>,
    input: Input,
) -> Result<Response> {
    let mut request = parse(input)?;
    if !truthy(&request["step"]) || !truthy(&request["body"]) {
        return Err(bad("Step and body required"));
    }
    let step = match request["step"].as_f64() {
        Some(1.0) => 1,
        Some(2.0) => 2,
        Some(3.0) => 3,
        _ => return Err(bad("Invalid step (1-3)")),
    };
    let mut envelope = request["body"].take();
    if step != 3 && !envelope.is_object() {
        return Err(bad("Invalid request body"));
    }
    if !truthy(&envelope["body"]) {
        if let Some(map) = envelope.as_object_mut() {
            map.remove("body");
        }
    }
    let preview = if step == 3 {
        let invalid = || bad("provider and model required");
        let provider = field(&envelope, "provider").ok_or_else(invalid)?;
        let provider = canonical_plan(provider).to_owned();
        let model = field(&envelope, "model").ok_or_else(invalid)?.to_owned();
        Some((provider, model))
    } else {
        None
    };
    if !envelope["body"].is_null() && !envelope["body"].is_object() {
        return Err(bad("Invalid request body"));
    }
    let mut reasoning = None;
    let (mut body, provider, model) = if let Some((provider, model)) = preview {
        if let Some(map) = envelope.as_object_mut() {
            map.remove("provider");
        }
        (envelope, provider, model)
    } else {
        let client = envelope.get("body").unwrap_or(&envelope);
        let (provider, model) = if !truthy(&client["model"]) {
            (String::new(), String::new())
        } else {
            if !client["model"].is_string() && !client["model"].is_array() {
                return Err(Failure(500, "modelStr.includes is not a function".into()));
            }
            let name = field(client, "model").ok_or_else(|| bad("Invalid model format"))?;
            let catalog = model::Catalog::load(&pool).await?;
            // Preview keeps an exact combo name without selecting a member.
            if !name.contains('/') && catalog.combos.contains_key(name) {
                (String::new(), name.to_owned())
            } else {
                let (provider, model) = catalog.resolve(model::strip_marker(name))?;
                if step == 2 {
                    reasoning = catalog.declared_reasoning(&provider, &model);
                }
                (provider, model)
            }
        };
        (envelope, provider, model)
    };
    if !body["body"].is_null() {
        body = body["body"].take();
    }
    let source = if step == 3 { "openai" } else { detect(&body) };
    let missing_model = step != 3 && !truthy(&body["model"]);
    let node = if step != 2 && (provider.starts_with("openai-compatible-")
        || provider.starts_with("anthropic-compatible-"))
    {
        sqlx::query_scalar::<_, String>("SELECT data FROM providerNodes WHERE id=?")
            .bind(&provider).fetch_optional(&pool).await?
            .map(|raw| serde_json::from_str::<Value>(&raw)).transpose()?
    } else {
        None
    };
    let dest = if step == 2 || provider.is_empty() {
        "openai"
    } else if provider == "opencode-zen" && executors::zen_responses(&model) {
        "openai-responses"
    } else {
        target(&provider, node.as_ref().unwrap_or(&Value::Null))
    };
    let mut identity = json!({
        "provider": (!provider.is_empty()).then_some(&provider),
        "model": (!missing_model).then_some(&model)
    });
    if files::redact(&mut identity) {
        return Err(bad("Invalid provider or model"));
    }
    let result = if step == 1 {
        identity["sourceFormat"] = source.into();
        identity["targetFormat"] = dest.into();
        identity
    } else {
        let opencode = if step == 3 { opencode_preview(&provider, &model) } else { None };
        let preserve_input = opencode.is_some()
            || (step == 2 && matches!(source, "openai" | "openai-responses"));
        let omit_stream = preserve_input && body.get("stream").is_none();
        let original_model = preserve_input.then(|| body.get("model").cloned());
        let stream = body["stream"] != false;
        // Tool arguments may become opaque strings during translation.
        let wrapped = matches!(dest, "gemini-cli" | "antigravity");
        let plan_preview = step == 3 && provider == GOOGLE_AI_PLAN;
        if plan_preview {
            active(&pool, &provider).await?;
        }
        scrub(&mut body, plan_preview || wrapped || source == "antigravity");
        files::redact(&mut body);
        let mut cursor_agent = false;
        let mut translated = if dest == "cursor" {
            let messages = match &body["messages"] {
                Value::Null => Vec::new(),
                Value::Array(items) => cursor_request::convert_messages(items),
                _ => return Err(bad("Invalid Cursor messages")),
            };
            body["messages"] = Value::Array(messages);
            body
        } else if dest == "commandcode" {
            // The executor forces streaming; never expose the helper's working directory.
            let mut preview = commandcode::translate(&body, &model, true, None);
            if let Some(config) = preview["config"].as_object_mut() {
                config.remove("workingDir");
            }
            preview
        } else if dest == "ollama" {
            // Reject malformed fields before normalization can silently drop them.
            if let Some(messages) = body["messages"].as_array()
                && messages.iter().any(|message| {
                    message["role"].as_str().is_none_or(|s| s.trim().is_empty())
                        || !matches!(
                            &message["content"],
                            Value::Null | Value::String(_) | Value::Array(_)
                        )
                        || match &message["tool_calls"] {
                            Value::Null => false,
                            Value::Array(calls) => calls.iter().any(|call| !call.is_object()),
                            _ => true,
                        }
                })
            {
                return Err(bad("Invalid request body"));
            }
            ollama::translate(&body, &model, stream).ok_or_else(|| bad("Invalid request body"))?
        } else if dest == "kiro" {
            kiro::translate_for_account(&body, &model, &Value::Null, source == "claude")
                .ok_or_else(|| bad("Invalid request body"))?
                .0
        } else {
            let ag_preview = step == 2 && source == "antigravity";
            if ag_preview {
                let turns = body["request"]["contents"].as_array_mut()
                    .ok_or_else(|| bad("Invalid request body"))?;
                for turn in turns {
                    let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
                        continue;
                    };
                    for part in parts.iter_mut().filter_map(Value::as_object_mut) {
                        if part.get("inlineData").is_some_and(|data| !truthy(data)) {
                            part.remove("inlineData");
                        }
                    }
                }
            }
            format(source, source, dest)?.try_translate(
                format(dest, source, dest)?,
                body,
                &model,
                stream,
                RequestOptions {
                    provider: if wrapped { dest } else { &provider },
                    reasoning: if step == 3 {
                        model::Catalog::load(&pool).await?.declared_reasoning(&provider, &model)
                    } else {
                        reasoning
                    },
                    gemini_thinking: Some(crate::ModelOps::gemini_thinking),
                    ..Default::default()
                },
            ).map_err(|message| {
                if ag_preview {
                    Failure(500, message.into())
                } else {
                    bad(message)
                }
            })?
        };
        let map = translated
            .as_object_mut()
            .ok_or_else(|| bad("Invalid request body"))?;
        map.remove("_toolNameMap");
        if step == 3 && !plan_preview {
            let connected: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM providerConnections WHERE provider=? AND isActive=1)",
            )
            .bind(&provider)
            .fetch_one(&pool)
            .await?;
            if !connected {
                return Err(super::missing_connection(&provider));
            }
        }
        if omit_stream {
            map.remove("stream");
        }
        if let Some(original) = original_model {
            if let Some(value) = original {
                map.insert("model".into(), value);
            } else {
                map.remove("model");
            }
        } else if missing_model {
            map.insert("model".into(), Value::Null);
        }
        if dest == "cursor" {
            (translated, cursor_agent) = cursor_preview(translated, &model)?;
        } else if step == 3 && opencode.is_none() {
            match provider.as_str() {
                "codex" => RequestFormat::preview_codex(&mut translated, &model)
                    .map_err(|_| bad("Invalid Codex request body"))?,
                "codebuddy-cn" | "codebuddy-intl" => {
                    preview_params(map, &provider, &model, stream);
                    RequestFormat::preview_codebuddy(&provider, map)
                        .map_err(|_| bad("Invalid CodeBuddy request body"))?;
                }
                "kimchi" => {
                    let backed = crate::ModelOps::kimchi_anthropic(&pool, &model).await;
                    crate::ModelOps::prepare_kimchi_body(map, &model, stream, backed);
                }
                "bedrock" | "bedrock-xai" => {
                    map.remove("model");
                    map.remove("stream");
                    if provider == "bedrock" {
                        map.insert("anthropic_version".into(), "bedrock-2023-05-31".into());
                    }
                }
                "chatgpt" => chatgpt_preview(map, &model)?,
                "azure" | "grok-cli" | "qoder" | "zed" => {}
                _ if matches!(dest, "openai" | "claude") => {
                    preview_params(map, &provider, &model, stream);
                }
                _ => {}
            }
        }
        if let Some((_, protocol)) = opencode {
            opencode_body(&mut translated, &provider, &model, protocol);
        }
        let plan_url = if plan_preview {
            let (url, request) = executors::google_ai_plan_preview(&model, &translated)
                .ok_or_else(|| bad("Invalid Google AI Plan model or input"))?;
            translated = request;
            Some(url)
        } else {
            None
        };
        if dest != "cursor" {
            scrub(&mut translated, plan_preview || wrapped);
            files::redact(&mut translated);
        }
        if step == 2 {
            json!({"body":translated})
        } else {
            let supported = providers::lookup(&provider).is_some()
                || provider.starts_with("openai-compatible-")
                || provider.starts_with("anthropic-compatible-");
            if !supported {
                return Err(Failure(501, "Unsupported provider".into()));
            }
            // Preview only static public metadata, never a credential-bearing prepared request.
            let url = providers::lookup(&provider).map_or("", |p| p.endpoint);
            let url = if provider.starts_with("openai-compatible-") || provider.starts_with("anthropic-compatible-") {
                let data = node.as_ref().ok_or_else(|| bad("Unknown provider node"))?;
                let endpoint = executors::compatible_endpoint(&provider, data)
                    .map_err(|_| bad("Invalid provider endpoint"))?;
                let mut preview = Value::String(endpoint.to_string());
                if files::redact(&mut preview) { return Err(bad("Invalid provider endpoint")); }
                endpoint.to_string()
            } else if let Some((path, _)) = opencode {
                format!("{OPENCODE_ORIGIN}{path}")
            } else if cursor_agent {
                CURSOR_AGENT_URL.to_owned()
            } else if dest == "cursor" {
                format!("{url}{CURSOR_PATH}")
            } else if let Some(url) = plan_url {
                url
            } else if matches!(provider.as_str(), "bedrock" | "bedrock-xai") {
                let family = if provider == "bedrock" { "anthropic" } else { "xai" };
                if !model.split_inclusive(['.', '/']).any(|part| part.strip_suffix('.') == Some(family)) {
                    return Err(bad("Invalid Bedrock model"));
                }
                let account = active(&pool, &provider).await?;
                let region = match &account["providerSpecificData"]["region"] {
                    Value::Null => "",
                    Value::String(value) => value.as_str(),
                    _ => return Err(bad("Invalid Bedrock region")),
                };
                let fallback;
                let region = if region.is_empty() {
                    fallback = ["AWS_REGION", "AWS_DEFAULT_REGION"].into_iter()
                        .filter_map(|key| std::env::var(key).ok()).find(|s| !s.is_empty());
                    fallback.as_deref().unwrap_or("us-east-1")
                } else { region }.trim();
                if region.len() > 31 || !crate::open_sse::lib::valid_label(region)
                    || region.bytes().any(|b| b.is_ascii_uppercase())
                {
                    return Err(bad("Invalid Bedrock region"));
                }
                let base = url.replace("{region}", region);
                let segment = url::form_urlencoded::byte_serialize(model.as_bytes())
                    .collect::<String>().replace('+', "%20").replace('*', "%2A").replace("%7E", "~");
                let action = if stream { "invoke-with-response-stream" } else { "invoke" };
                format!("{base}/model/{segment}/{action}")
            } else if wrapped || dest == "gemini" {
                let path = match dest {
                    "antigravity" => "/v1internal".to_owned(),
                    "gemini" => {
                        let model = if provider == "gemini" {
                            RequestFormat::direct_gemini_model(&model)
                        } else {
                            model.as_str()
                        };
                        if matches!(model, "" | "." | "..")
                            || !model.bytes().all(|c| {
                                c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.')
                            })
                        {
                            return Err(bad("Invalid Gemini model"));
                        }
                        format!("/{model}")
                    }
                    _ => String::new(),
                };
                let action = if stream {
                    "streamGenerateContent?alt=sse"
                } else {
                    "generateContent"
                };
                format!("{url}{path}:{action}")
            } else {
                url.to_owned()
            };
            let mut headers = json!({"Content-Type":"application/json"});
            if dest == "cursor" {
                headers = json!({
                    "content-type":"application/connect+proto",
                    "connect-protocol-version":"1",
                    "connect-accept-encoding":"gzip"
                });
            } else if dest == "kiro" || (stream && matches!(provider.as_str(), "bedrock" | "bedrock-xai")) {
                headers["Accept"] = "application/vnd.amazon.eventstream".into();
            } else if plan_preview || stream || matches!(provider.as_str(), "opencode-zen" | "chatgpt") {
                headers["Accept"] = "text/event-stream".into();
            } else if dest == "gemini-cli" || matches!(provider.as_str(),
                "github" | "bedrock" | "bedrock-xai")
            {
                headers["Accept"] = "application/json".into();
            }
            match provider.as_str() {
                "chatgpt" => headers["User-Agent"] = "9Router".into(),
                _ => {}
            }
            if matches!(provider.as_str(), "codex" | "codebuddy-cn" | "codebuddy-intl") {
                headers = json!({});
            }
            json!({"url":url,"headers":headers,"body":translated})
        }
    };
    logs.record("translate", StatusCode::OK);
    Ok(response(
        StatusCode::OK,
        json!({"success":true,"result":result}),
    ))
}
