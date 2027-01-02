use super::{Failure, Result, model::Catalog};
use crate::open_sse::providers::{self, Model, Provider};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

const LLM: &str = "llm";
const FREE_NO_AUTH: &[&str] = &["opencode"];
const FETCH: &[&str] = &[
    "exa",
    "firecrawl",
    "jina-reader",
    "ollama",
    "tavily",
    "tinyfish",
];

fn search(provider: &str) -> Option<(&'static [&'static str], u32)> {
    Some(match provider {
        "brave-search" => (&["web", "news"], 20),
        "desearch" => (&["web"], 20),
        "exa" => (&["web", "news"], 100),
        "glm" => (&["web"], 50),
        "google-pse" => (&["web", "news"], 10),
        "jina-reader" => (&["web", "news"], 20),
        "linkup" => (&["web"], 50),
        "ollama-search" => (&["web"], 10),
        "searchapi" => (&["web", "news"], 100),
        "searxng" => (&["web", "news"], 50),
        "serper" => (&["web", "news"], 100),
        "tavily" => (&["web", "news"], 20),
        "tinyfish" => (&["web", "news", "research_paper"], 10),
        "xquik" => (&["x"], 100),
        "youcom" => (&["web", "news"], 100),
        _ => return None,
    })
}

pub(super) fn router() -> Router<SqlitePool> {
    let mut router = Router::new();
    for base in ["/v1", "/api/v1"] {
        let list = get(list).options(options);
        router = router
            .route(base, list.clone())
            .route(&format!("{base}/models"), list)
            .route(
                &format!("{base}/models/info"),
                get(info).options(info_options),
            )
            .route(
                &format!("{base}/models/{{*model}}"),
                get(detail).options(options),
            );
    }
    router
}

async fn info_options() -> Response {
    (
        StatusCode::OK,
        [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", "GET, OPTIONS"),
        ],
        (),
    )
        .into_response()
}

async fn options() -> Response {
    let mut response = info_options().await;
    response
        .headers_mut()
        .insert("access-control-allow-headers", "*".parse().unwrap());
    response
}

fn reply(status: StatusCode, data: Value) -> Response {
    (status, [("access-control-allow-origin", "*")], Json(data)).into_response()
}

async fn list(State(pool): State<SqlitePool>, request: axum::extract::Request) -> Response {
    serve(&pool, request, None).await
}

async fn detail(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Response {
    let id = id
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    serve(&pool, request, Some(id)).await
}

async fn serve(pool: &SqlitePool, request: axum::extract::Request, id: Option<String>) -> Response {
    let (parts, _) = request.into_parts();
    let live_allowed = crate::ModelOps::live_catalog_allowed(&parts.extensions)
        && !parts.headers.contains_key(crate::ModelOps::INTERNAL_MODELS_FETCH);
    let (headers, uri) = (parts.headers, parts.uri);
    let kinds: &[&str] = match id.as_deref() {
        Some("image") => &["image"],
        Some("tts") => &["tts"],
        Some("stt") => &["stt"],
        Some("embedding") => &["embedding"],
        Some("image-to-text") => &["imageToText"],
        Some("web") => &["webSearch", "webFetch"],
        _ => &[LLM],
    };
    let key = crate::proxy::extract_api_key(&headers, &uri);
    let data = match build(pool, key.as_deref(), kinds, live_allowed).await {
        Ok(data) => data,
        Err(error) => return discovery_error(error, id.is_some()),
    };
    if let Some(id) = id.filter(|_| kinds == [LLM]) {
        if let Some(row) = data.into_iter().find(|row| row["id"] == id) {
            return reply(StatusCode::OK, row);
        }
        return reply(
            StatusCode::NOT_FOUND,
            json!({"error":{
                "message":format!("The model '{id}' does not exist or you do not have access to it."),
                "type":"invalid_request_error","code":"model_not_found"
            }}),
        );
    }
    reply(StatusCode::OK, json!({"object":"list","data":data}))
}

fn discovery_error(error: Failure, cors: bool) -> Response {
    match error {
        Failure(401, message) => {
            reply(
                StatusCode::UNAUTHORIZED,
                json!({"error":{"message":message,"type":"authentication_error"}}),
            )
        }
        Failure(429, _) => {
            reply(
                StatusCode::TOO_MANY_REQUESTS,
                json!({"error":{"message":"API key limit reached","type":"rate_limit_error","code":"quota_exceeded"}}),
            )
        }
        _ => {
            let error = json!({"error":{"message":"Failed to fetch models","type":"server_error"}});
            if cors {
                reply(StatusCode::INTERNAL_SERVER_ERROR, error)
            } else {
                (StatusCode::INTERNAL_SERVER_ERROR, Json(error)).into_response()
            }
        }
    }
}

fn provider(id: &str) -> Option<&'static Provider> {
    providers::ALL
        .iter()
        .rev()
        .find(|p| p.ui_alias == id)
        .or_else(|| providers::lookup(id))
}

fn kind(value: &str) -> &str {
    match value {
        "image" | "tts" | "embedding" | "stt" | "imageToText" | "video" | "systemone" => value,
        _ => LLM,
    }
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

fn values(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

fn row_kind(v: &Value) -> &str {
    kind(text(&v["kind"]).or_else(|| text(&v["type"])).unwrap_or(LLM))
}

fn infer(id: &str) -> &'static str {
    let id = id.to_ascii_lowercase();
    let has = |names: &[&str]| names.iter().any(|name| id.contains(*name));
    if id.contains("embed") {
        "embedding"
    } else if has(&["tts", "speech", "audio", "voice"]) {
        "tts"
    } else if has(&[
        "image",
        "dall-e",
        "dalle",
        "flux",
        "sdxl",
        "sd-",
        "stable-diffusion",
    ]) {
        "image"
    } else {
        LLM
    }
}

fn entry(owner: &str, id: &str) -> Value {
    json!({"id":format!("{owner}/{id}"),"object":"model","owned_by":owner})
}

fn capabilities(provider: &str, id: &str, model: Option<&Model>) -> Value {
    let mut out = if let Some(c) = model.and_then(|m| m.caps) {
        json!(c)
    } else {
        let inferred = crate::ModelOps::infer_capabilities(provider, id);
        if inferred.get("thinkingFormat").is_some() {
            return inferred;
        }
        inferred
    };
    let name = id.to_ascii_lowercase().replace('.', "-");
    let format = if out["reasoning"] != true {
        None
    } else if matches!(provider, "commandcode" | "cmc") {
        Some("commandcode")
    } else if name.contains("claude") {
        Some(
            if [
                "opus-5",
                "sonnet-5",
                "fable-5",
                "opus-4-6",
                "opus-4-7",
                "opus-4-8",
                "sonnet-4-6",
                "sonnet-4-7",
            ]
            .iter()
            .any(|part| name.contains(*part))
            {
                "claude-adaptive"
            } else {
                "claude-budget"
            },
        )
    } else if name.contains("gemini-2-5") {
        Some("gemini-budget")
    } else if name.contains("gemini") {
        Some("gemini-level")
    } else if name.contains("mimo") || name.contains("deepseek") {
        Some("deepseek")
    } else if name.contains("kimi") {
        Some("kimi")
    } else if name.contains("qwen") {
        Some("qwen")
    } else if name.contains("minimax") {
        Some("minimax")
    } else if name.contains("glm") {
        Some("zai")
    } else if name.contains("step-") {
        Some("step")
    } else if name.contains("hunyuan") || name.starts_with("hy3") {
        Some("hunyuan")
    } else if name.contains("grok") && provider == "grok-cli" {
        Some("openai-responses")
    } else if name.contains("gpt-")
        || name.contains("codex")
        || name.contains("grok")
        || name.contains("muse-")
        || name.contains("laguna")
        || name.starts_with("o1")
        || name.starts_with("o3")
        || name.starts_with("o4")
    {
        Some("openai")
    } else {
        None
    };
    out["thinkingFormat"] = json!(format);
    out["thinkingRange"] = if format == Some("gemini-budget") {
        json!({"min":0,"max":24576})
    } else {
        Value::Null
    };
    out["thinkingEffortSupported"] =
        (format == Some("commandcode") || matches!(name.as_str(), "glm-5-2" | "glm-5-4")).into();
    if model.and_then(|m| m.caps).is_none() && matches!(format, Some("gemini-level" | "minimax")) {
        out["thinkingCanDisable"] = false.into();
    }
    out
}

fn thinking_pattern(pattern: &str, id: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return id.eq_ignore_ascii_case(pattern);
    };
    let Some(mut remaining) = id.strip_prefix(prefix.to_ascii_lowercase().as_str()) else {
        return false;
    };
    let rest = rest.to_ascii_lowercase();
    let mut parts = rest.split('*').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return remaining.ends_with(part);
        }
        let Some((_, tail)) = remaining.split_once(part) else {
            return false;
        };
        remaining = tail;
    }
    true
}

fn supports_kiro_effort(id: &str) -> bool {
    let parts: Vec<_> = id.split(['-', '.', '/']).collect();
    if parts.windows(3).any(|w| w == ["gpt", "5", "6"]) {
        return true;
    }
    for (index, part) in parts.iter().enumerate() {
        if *part != "claude" {
            continue;
        }
        let mut version = parts[index + 1..].iter().skip_while(|part| {
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase())
        });
        let number = |part: &&str| {
            (!part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                .then(|| part.parse::<u32>().unwrap_or(u32::MAX))
        };
        if let Some(major) = version.next().and_then(number) {
            return major > 4 || (major == 4 && matches!(version.next().and_then(number), Some(6..=999)));
        }
    }
    false
}

fn known_level(value: &Value) -> Option<&'static str> {
    let level = text(value)?;
    Provider::THINKING_FORMATS.iter().flat_map(|&(_, list)| list.iter())
        .chain(Provider::THINKING_PATTERNS.iter().flat_map(|&(_, _, list)| list.iter()))
        .copied()
        .find(|&candidate| candidate == level)
        .or_else(|| (level == "ultra").then_some("ultra"))
}

fn thinking_levels<'a>(
    owner: &str,
    id: &str,
    model: Option<&Model>,
    efforts: Option<&'a Value>,
    caps: &Value,
) -> Vec<&'a str> {
    if caps["reasoning"] != true {
        return Vec::new();
    }
    let allowed = |level: &&str| {
        *level != Provider::THINKING_DISABLED || caps["thinkingCanDisable"] != false
    };
    let buddy = matches!(owner, "codebuddy-cn" | "codebuddy-intl");
    if buddy && let Some(list) = efforts {
        let mut levels = values(list)
            .filter_map(Value::as_str)
            .filter(|level| !level.trim().is_empty())
            .peekable();
        if levels.peek().is_some() {
            return levels.filter(allowed).collect();
        }
    }
    let base = id.trim_end().strip_suffix(')')
        .and_then(|value| value.rsplit_once('('))
        .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
        .map_or(id, |(base, _)| base);
    let normalized = id.to_ascii_lowercase();
    if owner == "kiro" && !supports_kiro_effort(&normalized) {
        return Vec::new();
    }
    if buddy || owner == "codex" {
        let key = if buddy { base.rsplit('/').next().unwrap_or(base).trim() } else { base };
        if let Some(entry) = model
            .filter(|m| m.id == key)
            .or_else(|| providers::models(owner)?.iter().find(|m| m.id == key))
            .filter(|m| !m.options.thinking_levels.is_empty())
        {
            return entry.options.thinking_levels.iter().copied().filter(allowed).collect();
        }
    }
    // Registry caps omit explicit effort lists; recover them from the shared manifest.
    let inferred = model.map(|_| crate::ModelOps::infer_capabilities(owner, id));
    if let Some(levels) = caps["thinkingLevels"].as_array()
        .or_else(|| inferred.as_ref()?["thinkingLevels"].as_array())
    {
        return levels.iter().filter_map(known_level).filter(allowed).collect();
    }
    let (compatible, prefixes, compatible_levels) = Provider::THINKING_COMPATIBLE;
    let levels = Provider::THINKING_PATTERNS
        .iter()
        .find_map(|&(scope, pattern, levels)| {
            let applies = scope.is_empty()
                || scope == owner
                || (buddy && matches!(scope, "codebuddy-cn" | "codebuddy-intl"));
            (applies && thinking_pattern(pattern, &normalized)).then_some(levels)
        })
        .or_else(|| {
            if !owner.starts_with(compatible) {
                return None;
            }
            let base = base.to_ascii_lowercase();
            let mut segments = base.split('/').peekable();
            while let Some(segment) = segments.next() {
                if prefixes.iter().any(|prefix| {
                    segment.strip_prefix(*prefix).is_some_and(|tail| {
                        tail.starts_with(['.', '-']) || (tail.is_empty() && segments.peek().is_none())
                    })
                }) {
                    return Some(compatible_levels);
                }
            }
            None
        })
        .or_else(|| {
            let format = inferred.as_ref().and_then(|c| text(&c["thinkingFormat"]))
                .or_else(|| text(&caps["thinkingFormat"]))?;
            Provider::THINKING_FORMATS
                .iter()
                .find_map(|&(key, levels)| (key == format).then_some(levels))
        })
        .unwrap_or(Provider::THINKING_DEFAULT);
    levels.iter().copied().filter(allowed).collect()
}

impl crate::ModelOps {
    pub(crate) fn gemini_thinking(provider_id: &str, id: &str) -> Option<(Vec<&'static str>, Option<u64>)> {
        let owner = provider(provider_id).map_or(provider_id, |p| p.id);
        if matches!(owner, "codex" | "kiro") {
            return None;
        }
        let caps = Self::infer_capabilities(owner, id);
        if caps["reasoning"] != true || caps["imageOutput"] == true {
            return None;
        }
        let levels = match text(&caps["thinkingFormat"]) {
            Some("gemini-level") => {
                let levels = thinking_levels(owner, id, None, None, &caps);
                if levels.is_empty() {
                    return None;
                }
                levels
            }
            Some("gemini-budget") => Vec::new(),
            _ => return None,
        };
        Some((levels, caps["maxOutput"].as_u64().filter(|&n| n > 0)))
    }

    pub(crate) fn dynamic_thinking_levels(alias: &str, id: &str) -> Vec<&'static str> {
        Self::declared_thinking_levels(alias, id, &Value::Null)
    }

    pub(crate) fn declared_thinking_levels(
        alias: &str,
        id: &str,
        declared: &Value,
    ) -> Vec<&'static str> {
        let owner = provider(alias).map_or(alias, |p| p.id);
        let model = providers::models(owner)
            .unwrap_or_default()
            .iter()
            .find(|m| m.id == id);
        let mut caps = capabilities(owner, id, model);
        Self::apply_declared_reasoning(owner, id, declared, &mut caps);
        thinking_levels(owner, id, model, None, &caps)
    }
}

type Overlay<'a> = dyn Fn(&str, &str, &mut Value) -> Option<&'a Value> + Send + Sync + 'a;

fn buddy_caps(entry: &Value) -> Value {
    let caps = &entry["caps"];
    json!({
        "vision": caps["vision"], "reasoning": caps["reasoning"], "tools": true, "search": false,
        "contextWindow": caps["contextWindow"], "maxOutput": caps["maxOutput"],
        "thinkingCanDisable": caps["thinkingCanDisable"] != false,
        "thinkingFormat": (caps["reasoning"] == true).then_some("openai"),
        "thinkingRange": null, "thinkingEffortSupported": false, "pdf": false,
        "videoInput": false, "audioInput": false, "imageOutput": false, "audioOutput": false
    })
}

fn apply_declared(provider: &str, id: &str, declared: &Value, caps: &mut Value) {
    let Some(flags) = declared.as_object() else { return };
    // Reuse the provider-specific override gate without changing actual reasoning support.
    if !matches!(provider, "cbcn" | "cbai") {
        let mut allowed = json!({});
        crate::ModelOps::apply_declared_reasoning(provider, id, &json!({"reasoning": true}), &mut allowed);
        if allowed["reasoning"] != true {
            return;
        }
    }
    for (key, value) in flags {
        if value == true && caps[key].is_boolean() {
            caps[key] = true.into();
        }
    }
}

fn annotate(
    overlay: &Overlay<'_>,
    catalog_provider: &str,
    declared: &Value,
    row: &mut Value,
    provider: &str,
    id: &str,
    model: Option<&Model>,
    live: Option<&Value>,
    typed: Option<&str>,
    service: &str,
    as_llm: bool,
) {
    let mut fallback = capabilities(provider, id, model);
    let buddy = overlay(catalog_provider, id, &mut fallback);
    apply_declared(provider, id, declared, &mut fallback);
    let live = live.filter(|_| service != LLM || buddy.is_none());
    let mut caps = json!({});
    if let Some(source) = live.and_then(|m| m["capabilities"].as_object()) {
        for (key, value) in source {
            match key.as_str() {
                "vision" | "pdf" | "audioInput" | "videoInput" | "imageOutput" | "audioOutput"
                | "tools" | "reasoning" | "search" | "thinkingCanDisable" | "thinking" | "agentic"
                    if value.is_boolean() =>
                {
                    caps[key] = value.clone()
                }
                "contextWindow" | "maxOutput"
                    if value.as_u64().is_some_and(|n| n > 0 && n <= 9_007_199_254_740_991) =>
                {
                    caps[key] = value.clone()
                }
                _ => {}
            }
        }
    } else {
        caps = match typed {
            Some("imageToText") => json!({"vision":true}),
            Some("image") => json!({"imageOutput":true}),
            Some("tts") => json!({"audioOutput":true}),
            Some("stt") => json!({"audioInput":true}),
            Some("embedding") => json!({"tools":false}),
            _ if service == LLM => fallback.clone(),
            _ => Value::Null,
        };
    }
    if service == LLM
        && let Some(m) = live
    {
        for (key, target) in [
            ("contextLength", "contextWindow"),
            ("maxOutputTokens", "maxOutput"),
        ] {
            if m[key].as_u64().is_some_and(|n| n > 0) {
                caps[target] = m[key].clone();
            }
        }
        for (key, target) in [("isVL", "vision"), ("isReasoning", "reasoning")] {
            if m[key].is_boolean() {
                caps[target] = m[key].clone();
            }
        }
    }
    if provider == "opencode" && service == LLM {
        let mut merged = fallback.clone();
        if let (Some(map), Some(extra)) = (merged.as_object_mut(), caps.as_object()) { map.extend(extra.clone()); }
        crate::ModelOps::opencode_limits(id, live.unwrap_or(&Value::Null), &mut merged);
        caps = merged;
    }
    if as_llm {
        for (key, target) in [
            ("contextWindow", "context_length"),
            ("maxOutput", "max_completion_tokens"),
        ] {
            if let Some(limit) = [&caps[key], &fallback[key]]
                .into_iter()
                .find(|v| v.as_u64().is_some_and(|n| n > 0))
            {
                row[target] = limit.clone();
            }
        }
        let efforts = buddy.map(|entry| &entry["thinkingLevels"]);
        let levels = thinking_levels(provider, id, model, efforts, &fallback);
        if !levels.is_empty() {
            row["thinking_levels"] = json!(levels);
        }
    }
    if !caps.is_null() {
        row["capabilities"] = caps;
    }
}

struct Combo {
    name: String,
    kind: String,
    seats: Vec<String>,
}

fn combo_row(
    overlay: &Overlay<'_>,
    prefs: &Preferences,
    combo: &Combo,
    combos: &HashMap<&str, &Combo>,
) -> Value {
    let mut row = json!({"id":combo.name,"owned_by":"combo","object":"model"});
    if matches!(combo.kind.as_str(), "webFetch" | "webSearch") {
        row["kind"] = json!(combo.kind);
        return row;
    }
    let mut stack: Vec<_> = combo.seats.iter().rev().collect();
    let mut visited = HashSet::from([combo.name.as_str()]);
    let mut seats = Vec::new();
    while let Some(seat) = stack.pop() {
        if !seat.contains('/')
            && let Some(next) = combos.get(seat.as_str())
        {
            if visited.insert(next.name.as_str()) {
                stack.extend(next.seats.iter().rev());
            }
            continue;
        }
        let (alias, model) = seat.split_once('/').unwrap_or(("", seat));
        let model = model
            .trim()
            .strip_suffix(')')
            .and_then(|s| s.rsplit_once('('))
            .map_or(model, |(id, _)| id)
            .trim();
        let owner = provider(alias).map_or(alias, |p| p.id);
        let m = providers::models(owner)
            .unwrap_or_default()
            .iter()
            .find(|m| m.id == model);
        let mut caps = capabilities(owner, model, m);
        let _ = overlay(owner, model, &mut caps);
        apply_declared(owner, model, prefs.declared(owner, model), &mut caps);
        seats.push(caps);
    }
    if let Some(mut out) = seats.first().cloned() {
        for k in [
            "vision",
            "pdf",
            "audioInput",
            "videoInput",
            "imageOutput",
            "audioOutput",
            "search",
        ] {
            out[k] = seats.iter().any(|s| s[k] == true).into();
        }
        out["tools"] = seats.iter().all(|s| s["tools"] == true).into();
        out["contextWindow"] = json!(
            seats
                .iter()
                .filter_map(|s| s["contextWindow"].as_u64())
                .min()
        );
        out["maxOutput"] = json!(seats.iter().filter_map(|s| s["maxOutput"].as_u64()).max());
        out.as_object_mut()
            .unwrap()
            .remove("thinkingEffortSupported");
        row["context_length"] = out["contextWindow"].clone();
        row["max_completion_tokens"] =
            json!(seats.iter().filter_map(|s| s["maxOutput"].as_u64()).min());
        row["capabilities"] = out;
    }
    row
}

#[derive(Default)]
struct Preferences {
    disabled: HashMap<String, HashSet<String>>,
    custom: Vec<Value>,
    declarations: HashMap<String, HashMap<String, usize>>,
    node_prefixes: HashMap<String, String>,
    aliases: Vec<String>,
    saved: HashMap<String, Value>,
}

impl Preferences {
    fn disabled(&self, aliases: &[&str], id: &str) -> bool {
        aliases.iter().any(|alias| {
            self.disabled
                .get(*alias)
                .is_some_and(|set| set.contains("*") || set.contains(id))
        })
    }

    async fn load(pool: &SqlitePool) -> Result<Self> {
        let mut out = Self::default();
        let rows = sqlx::query_as::<_, (String, String, String)>(
            "SELECT scope,key,value FROM kv WHERE scope IN ('disabledModels','customModels','modelAliases','providerModels') ORDER BY scope,key",
        ).fetch_all(pool).await?;
        for (scope, key, raw) in rows {
            match scope.as_str() {
                "disabledModels" => {
                    if let Ok(Value::Array(ids)) = serde_json::from_str(&raw) {
                        let disabled = ids.iter().filter_map(Value::as_str).map(str::to_owned).collect();
                        out.disabled.insert(key, disabled);
                    }
                }
                "customModels" => {
                    let item: Value = serde_json::from_str(&raw)?;
                    if let (Some(alias), Some(id), Some(caps)) = (
                        item["providerAlias"].as_str(),
                        item["id"].as_str(),
                        item["caps"].as_object(),
                    ) && caps.values().any(|value| value == true)
                    {
                        let canonical = match alias {
                            "cbcn" => Some("codebuddy-cn"),
                            "cbai" => Some("codebuddy-intl"),
                            _ => None,
                        };
                        for key in std::iter::once(alias).chain(canonical) {
                            out.declarations.entry(key.to_owned()).or_default()
                                .insert(id.to_owned(), out.custom.len());
                        }
                    }
                    out.custom.push(item);
                }
                "modelAliases" => {
                    if let Ok(Value::String(id)) = serde_json::from_str(&raw) {
                        out.aliases.push(id);
                    }
                }
                "providerModels" => {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw)
                        && crate::ModelOps::valid_catalog(&key, &v)
                    {
                        out.saved.insert(key, v);
                    }
                }
                _ => {}
            }
        }
        if !out.declarations.is_empty() {
            let nodes = sqlx::query_as::<_, (String, String)>(
                "SELECT id,data FROM providerNodes ORDER BY rowid",
            ).fetch_all(pool).await?;
            for (id, raw) in nodes {
                if out.declarations.contains_key(&id)
                    && let Ok(node) = serde_json::from_str::<Value>(&raw)
                    && let Some(prefix) = text(&node["prefix"])
                {
                    out.node_prefixes.insert(prefix.to_owned(), id);
                }
            }
        }
        Ok(out)
    }

    fn declared(&self, provider: &str, id: &str) -> &Value {
        if provider.is_empty() || id.is_empty() {
            return &Value::Null;
        }
        // A direct provider shadows the entire prefix map, even for missing models.
        self.declarations.get(provider)
            .or_else(|| self.declarations.get(self.node_prefixes.get(provider)?))
            .and_then(|models| models.get(id))
            .map_or(&Value::Null, |&index| &self.custom[index]["caps"])
    }

    fn fallback(&self, overlay: &Overlay<'_>, kinds: &[&str], rows: &mut Vec<Value>) {
        let mut visited = HashSet::new();
        for p in providers::ALL {
            if p.models.is_none() || !visited.insert(p.alias) {
                continue;
            }
            // Keep the first catalog position, but resolve collisions by UI then last transport alias.
            let alias = p.alias;
            let p = providers::ALL.iter().rev().find(|p| p.ui_alias == alias)
                .or_else(|| providers::ALL.iter().rev().find(|p| p.alias == alias))
                .unwrap_or(p);
            if !supports(Some(p), kinds) {
                continue;
            }
            for m in providers::models(alias).unwrap_or_default() {
                let image = kinds.contains(&"image") && m.caps.is_some_and(|caps| caps.image_output);
                if (!kinds.contains(&kind(m.kind)) && !image) || self.disabled(&[alias, p.id, p.ui_alias], m.id) {
                    continue;
                }
                let mut row = entry(alias, m.id);
                let mut caps = capabilities(p.id, m.id, Some(m));
                let _ = overlay(alias, m.id, &mut caps);
                let mut declared = self.declared(alias, m.id);
                if declared.is_null() && matches!(alias, "cbcn" | "cbai") {
                    declared = self.declared(p.id, m.id);
                }
                apply_declared(alias, m.id, declared, &mut caps);
                row["capabilities"] = caps;
                rows.push(row);
            }
        }
        if kinds.contains(&LLM) {
            for custom in &self.custom {
                if let (Some(alias), Some(id)) =
                    (text(&custom["providerAlias"]), text(&custom["id"]))
                    && !id.trim().is_empty()
                    && text(&custom["type"]).unwrap_or(LLM) == LLM
                {
                    let owner = provider(alias);
                    let prefixes = [alias, owner.map_or(alias, |p| p.alias), owner.map_or(alias, |p| p.id)];
                    if self.disabled(&prefixes, id.trim()) {
                        continue;
                    }
                    rows.push(entry(alias, id.trim()));
                }
            }
        }
    }

    // Mirror BuddyCatalog validation and alias precedence without adding routable IDs.
    fn buddy_index(&self, owner: &str) -> HashMap<&str, &Value> {
        let mut index = HashMap::new();
        if !matches!(owner, "codebuddy-cn" | "codebuddy-intl") {
            return index;
        }
        if let Some(snapshot) = self.saved.get(owner)
        {
            let published: HashSet<_> = values(&snapshot["models"]).filter_map(|m| text(&m["id"])).collect();
            let mut entries = HashMap::new();
            let mut aliases = HashMap::new();
            for entry in values(&snapshot["metadata"]) {
                let Some(id) = text(&entry["id"]).filter(|id| published.contains(*id)) else { continue };
                let caps = &entry["caps"];
                if !caps["vision"].is_boolean() || !caps["reasoning"].is_boolean()
                    || caps.get("thinkingCanDisable").is_some_and(|v| !v.is_boolean())
                    || caps.get("tools").is_some_and(|v| v != true)
                    || !caps["contextWindow"].as_u64().is_some_and(|n| n > 0)
                    || !caps["maxOutput"].as_u64().is_some_and(|n| n > 0)
                {
                    continue;
                }
                entries.insert(id, entry);
                aliases.insert(id, id);
                for alias in values(&entry["aliases"]).filter_map(text) {
                    aliases.insert(alias, id);
                }
            }
            for (alias, target) in [("hy4", "hy4std"), ("hy4-flash", "hy4flash"), ("hy4-preview", "hy4-preview-x")] {
                if entries.contains_key(target) {
                    aliases.insert(alias, target);
                }
            }
            for (alias, id) in aliases {
                index.insert(alias, entries[id]);
            }
        }
        index
    }

    async fn active(
        &self,
        live_allowed: bool,
        overlay: &Overlay<'_>,
        owner: &str,
        data: &Value,
        accounts: &[Value],
        kinds: &[&str],
        rows: &mut Vec<Value>,
    ) {
        let p = providers::ALL.iter().find(|p| p.id == owner);
        if !supports(p, kinds) {
            return;
        }
        let alias = p.map_or(owner, |p| p.alias);
        let output = text(&data["prefix"])
            .unwrap_or_else(|| p.map_or(alias, |p| p.ui_alias))
            .trim();
        let compatible = owner.starts_with("openai-compatible-")
            || owner.starts_with("anthropic-compatible-");
        let catalog_provider = if compatible { output } else { owner };
        let mut prefixes = vec![output, alias, owner];
        if self.disabled(&prefixes, "*") {
            return;
        }
        let models = providers::models(alias).unwrap_or_default();
        let catalog: HashMap<_, _> = models.iter().map(|m| (m.id, m)).collect();
        // Only Azure pools supplement the first active connection's explicit list.
        let mut enabled: Vec<_> = values(&data["enabledModels"])
            .filter_map(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .collect();
        if owner == "azure" {
            for a in accounts.iter().filter(|a| {
                a["provider"] == owner && a["providerSpecificData"]["deploymentMode"] == "pool"
            }) {
                enabled.extend(
                    values(&a["providerSpecificData"]["enabledModels"])
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                );
            }
        }
        let dynamic = if owner == "opencode" && live_allowed { crate::ModelOps::opencode_models().await } else { None };
        let mut live = HashMap::new();
        let mut ids = Vec::new();
        if !enabled.is_empty() || values(&data["enabledModels"]).next().is_some() {
            ids = enabled;
            for item in dynamic.as_deref().unwrap_or_default() {
                if let Some(id) = text(&item["id"]) { live.insert(id, item); }
            }
        } else if let Some(saved) = self.saved.get(owner) {
            for item in values(&saved["models"]) {
                if let Some(id) = text(&item["id"]) {
                    ids.push(id);
                    live.insert(id, item);
                }
            }
            ids.extend(values(&saved["routable"]).filter_map(text));
            let mut present: HashSet<_> = ids.iter().copied().collect();
            for m in models {
                let base = if m.upstream.is_empty() {
                    m.id.strip_suffix("[1m]")
                } else {
                    Some(m.upstream)
                };
                if (kind(m.kind) != LLM || base.is_some_and(|id| present.contains(id)))
                    && present.insert(m.id)
                {
                    ids.push(m.id);
                }
            }
        } else {
            for item in dynamic.as_deref().unwrap_or_default() {
                if let Some(id) = text(&item["id"]) {
                    ids.push(id);
                    live.insert(id, item);
                }
            }
            if ids.is_empty() {
                ids.extend(models.iter().map(|m| m.id));
            }
        }
        // Compatible endpoints supply IDs only; infer service kinds after stripping aliases.
        let discovered;
        if live_allowed && compatible && ids.is_empty() {
            discovered = crate::ModelOps::compatible_model_ids(owner, accounts).await;
            ids.extend(discovered.iter().map(String::as_str));
        }
        for id in &mut ids {
            *id = strip(*id, &prefixes).unwrap_or(*id);
        }
        let matches = |k: &str| kinds.contains(&k) || (k == "imageToText" && kinds.contains(&LLM));
        let mut custom = HashMap::new();
        for item in &self.custom {
            let k = text(&item["kind"])
                .or_else(|| text(&item["type"]))
                .unwrap_or(LLM);
            if matches(k)
                && text(&item["providerAlias"]).is_some_and(|a| prefixes.contains(&a))
                && let Some(id) = text(&item["id"])
            {
                ids.push(id.trim());
                custom.insert(id.trim(), k);
            }
        }
        ids.extend(self.aliases.iter().filter_map(|s| strip(s, &prefixes)));
        let mut seen = HashSet::new();
        for id in ids {
            if id.trim().is_empty() || !seen.insert(id) || self.disabled(&prefixes, id) {
                continue;
            }
            let model = catalog.get(id).copied();
            let known = model.map(|m| kind(m.kind));
            let item = live.get(id).copied();
            let typed = custom.get(id).copied().or_else(|| {
                item.map(|v| known.filter(|k| *k != LLM).unwrap_or_else(|| row_kind(v)))
            });
            let service = typed.or(known).unwrap_or_else(|| infer(id));
            let image = kinds.contains(&"image") && model.and_then(|m| m.caps).is_some_and(|c| c.image_output);
            if !matches(service) && !image {
                continue;
            }
            let mut row = entry(output, id);
            annotate(
                overlay,
                catalog_provider,
                self.declared(owner, id),
                &mut row,
                owner,
                id,
                model,
                item,
                typed,
                service,
                kinds.contains(&LLM),
            );
            rows.push(row);
        }
        for (k, id, supported) in [
            ("webSearch", "search", search(owner).is_some()),
            ("webFetch", "fetch", FETCH.contains(&owner)),
        ] {
            if supported && kinds.contains(&k) && !self.disabled(&prefixes, id) {
                let mut row = entry(output, id);
                row["kind"] = json!(k);
                rows.push(row);
            }
        }
    }
}

fn strip<'a>(id: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    prefixes
        .iter()
        .find_map(|prefix| id.strip_prefix(*prefix)?.strip_prefix('/'))
}

fn supports(p: Option<&Provider>, kinds: &[&str]) -> bool {
    p.filter(|p| !p.service_kinds.is_empty()).map_or_else(
        || kinds.contains(&LLM),
        |p| kinds.iter().any(|k| p.service_kinds.contains(k)),
    )
}

async fn load_combos(pool: &SqlitePool) -> Result<Vec<Combo>> {
    let mut combos = Vec::new();
    for (name, kind, raw) in sqlx::query_as::<_, (String, Option<String>, String)>(
        "SELECT name,kind,models FROM combos ORDER BY createdAt,rowid",
    )
    .fetch_all(pool)
    .await?
    {
        combos.push(Combo {
            name,
            kind: kind.filter(|k| !k.is_empty()).unwrap_or_else(|| LLM.into()),
            seats: serde_json::from_str(&raw)?,
        });
    }
    Ok(combos)
}

impl crate::ModelOps {
    pub(crate) async fn cli_caps(pool: &SqlitePool, ids: &[&str]) -> Result<Vec<Value>> {
        let combos = load_combos(pool).await?;
        let by_name: HashMap<_, _> = combos.iter().map(|c| (c.name.as_str(), c)).collect();
        let prefs = Preferences::load(pool).await?;
        let catalog = crate::sse::model::Catalog::load(pool).await.map_err(|_| super::Failure(500, "Model catalog unavailable".into()))?;
        let overlay = Self::catalog_overlay(pool).await;
        let apply = |owner: &str, id: &str, caps: &mut Value| { overlay(owner, id, caps); None };
        ids.iter().map(|&id| {
            if let Some(combo) = by_name.get(id) {
                let mut row = combo_row(&apply, &prefs, combo, &by_name);
                if combo.kind != LLM || !row["capabilities"].is_object() {
                    return Err(super::Failure(400, "Select a nonempty chat combo".into()));
                }
                let mut caps = row["capabilities"].take();
                caps["combo"] = json!(true);
                return Ok(caps);
            }
            let (owner, model) = catalog.resolve(id).unwrap_or_else(|_| (String::new(), id.to_owned()));
            let declared = prefs.declared(&owner, &model);
            let mut caps = Self::infer_capabilities(&owner, &model);
            overlay(&owner, &model, &mut caps);
            apply_declared(&owner, &model, declared, &mut caps);
            caps["thinking_levels"] = json!(Self::declared_thinking_levels(&owner, &model, declared));
            Ok(caps)
        }).collect()
    }
}

async fn build(pool: &SqlitePool, key: Option<&str>, kinds: &[&str], live_allowed: bool) -> Result<Vec<Value>> {
    let access = super::auth::access(pool, key).await?;
    if access.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }
    let accounts = crate::db::get_provider_connections(pool, None, Some(true)).await?;
    let combos = load_combos(pool).await?;
    let prefs = Preferences::load(pool).await?;
    let by_name: HashMap<_, _> = combos.iter().map(|c| (c.name.as_str(), c)).collect();
    let catalog = crate::ModelOps::catalog_overlay(pool).await;
    let cn = prefs.buddy_index("codebuddy-cn");
    let intl = prefs.buddy_index("codebuddy-intl");
    let overlay = |owner: &str, id: &str, caps: &mut Value| {
        // Never mix a newer regional catalog with the published IDs, even on a miss.
        let index = match owner {
            "codebuddy-cn" | "cbcn" => &cn,
            "codebuddy-intl" | "cbai" => if intl.is_empty() { &cn } else { &intl },
            _ => {
                catalog(owner, id, caps);
                return None;
            }
        };
        let base = id.rsplit('/').next()?.trim();
        let key = base.strip_suffix(')').and_then(|s| s.rsplit_once('('))
            .filter(|(_, effort)| !effort.is_empty() && !effort.contains(')'))
            .map_or(base, |(name, _)| name.trim_end());
        let entry = index.get(key).copied()?;
        *caps = buddy_caps(entry);
        Some(entry)
    };
    let mut rows: Vec<_> = combos
        .iter()
        .filter(|c| kinds.contains(&c.kind.as_str()))
        .map(|c| combo_row(&overlay, &prefs, c, &by_name))
        .collect();
    if accounts.is_empty() {
        prefs.fallback(&overlay, kinds, &mut rows);
    } else {
        let mut seen = HashSet::new();
        for account in &accounts {
            if let Some(id) = text(&account["provider"])
                && seen.insert(id)
            {
                prefs.active(
                    live_allowed,
                    &overlay,
                    id,
                    &account["providerSpecificData"],
                    &accounts,
                    kinds,
                    &mut rows,
                ).await;
            }
        }
        for &id in FREE_NO_AUTH {
            if seen.insert(id) {
                prefs.active(live_allowed, &overlay, id, &Value::Null, &accounts, kinds, &mut rows).await;
            }
        }
    }
    let mut seen = HashSet::new();
    rows.retain(|row| text(&row["id"]).is_some_and(|id| seen.insert(id.to_owned())));
    if let Some(allow) = access {
        let reserved = combos.iter().map(|c| c.name.to_lowercase()).collect();
        filter_access(pool, allow, reserved, &mut rows).await?;
    }
    Ok(rows)
}

async fn filter_access(
    pool: &SqlitePool,
    allow: Vec<String>,
    reserved: HashSet<String>,
    rows: &mut Vec<Value>,
) -> Result<()> {
    let catalog = Catalog::load(pool).await?;
    let mut names = HashSet::new();
    let mut owners = HashSet::new();
    let mut models = HashSet::new();
    let mut seen_allow = HashSet::new();
    for value in &allow {
        let name = value.trim();
        let normalized = name.to_lowercase();
        if name.is_empty() || !seen_allow.insert(normalized.clone()) {
            continue;
        }
        if reserved.contains(&normalized) {
            names.insert(name.to_ascii_lowercase());
            continue;
        }
        if !name.contains('/') {
            // Web permissions use UI aliases only; transport aliases cannot grant access.
            let owner = providers::ALL.iter()
                .find(|p| p.ui_alias == name || p.id == name)
                .map_or(name, |p| p.id);
            if owner == provider(name).map_or(name, |p| p.id) {
                owners.insert(owner.to_ascii_lowercase());
            }
        }
        if let Ok((provider, model)) = catalog.resolve(name)
        {
            models.insert((provider.to_ascii_lowercase(), model.to_ascii_lowercase()));
        }
    }
    rows.retain(|row| {
        let Some(id) = text(&row["id"]) else {
            return false;
        };
        if row["owned_by"] == "combo" {
            return names.contains(&id.to_ascii_lowercase());
        }
        let Ok((owner, model)) = catalog.resolve(id) else {
            return false;
        };
        if matches!(text(&row["kind"]), Some("webSearch" | "webFetch")) {
            return owners.contains(&owner.to_ascii_lowercase());
        }
        models.contains(&(owner.to_ascii_lowercase(), model.to_ascii_lowercase()))
    });
    Ok(())
}

async fn visible_info(pool: &SqlitePool, key: Option<&str>, id: &str, kind: Option<&str>) -> Result<Option<Value>> {
    let access = super::auth::access(pool, key).await?;
    let Some(row) = metadata(id, kind) else {
        return Ok(None);
    };
    let Some(allow) = access else {
        return Ok(Some(row));
    };
    let reserved = sqlx::query_scalar::<_, String>("SELECT name FROM combos")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|name| name.to_lowercase())
        .collect();
    let mut rows = vec![row];
    filter_access(pool, allow, reserved, &mut rows).await?;
    Ok(rows.pop())
}

async fn info(State(pool): State<SqlitePool>, headers: HeaderMap, uri: Uri) -> Response {
    let query = |key: &str| {
        url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.is_empty())
    };
    let Some(id) = query("id") else {
        return reply(
            StatusCode::BAD_REQUEST,
            json!({"error":{"message":"Missing required query param: id (e.g. ?id=openai/dall-e-3)","type":"invalid_request_error"}}),
        );
    };
    let key = crate::proxy::extract_api_key(&headers, &uri);
    match visible_info(&pool, key.as_deref(), &id, query("kind").as_deref()).await {
        Ok(Some(row)) => return reply(StatusCode::OK, row),
        Err(error) => return discovery_error(error, true),
        Ok(None) => {}
    }
    reply(
        StatusCode::NOT_FOUND,
        json!({"error":{"message":format!("Model not found: {id}"),"type":"not_found"}}),
    )
}

fn metadata(id: &str, requested: Option<&str>) -> Option<Value> {
    let (alias, name) = id.split_once('/')?;
    let p = provider(alias);
    let owner = p.map_or(alias, |p| p.id);
    let mut row = json!({"id":id,"owned_by":alias});
    let service = if let Some(m) = providers::models(alias)
        .or_else(|| providers::models(owner))
        .unwrap_or_default()
        .iter()
        .find(|m| {
            m.id == name
                && requested.is_none_or(|k| k == if m.kind.is_empty() { LLM } else { m.kind })
        }) {
        row["name"] = json!(if m.name.is_empty() { name } else { m.name });
        if let Some(context) = m.options.context_length.filter(|n| *n > 0) {
            row["contextWindow"] = context.into();
        }
        let options = json!(m.options);
        for field in [
            "params",
            "capabilities",
            "dimensions",
        ] {
            if !options[field].is_null() {
                row[field] = options[field].clone();
            }
        }
        if kind(m.kind) == "tts"
            && matches!(
                owner,
                "elevenlabs" | "edge-tts" | "deepgram" | "inworld" | "local-device"
            )
        {
            row["voicesUrl"] = json!(format!("/v1/audio/voices?provider={owner}"));
        }
        if m.kind.is_empty() { LLM } else { m.kind }
    } else if name == "search" {
        let (types, max) = search(owner)?;
        row["name"] = json!(format!("{} Search", p?.name));
        row["searchTypes"] = json!(types);
        row["maxResults"] = max.into();
        row["params"] = json!([
            "query",
            "max_results",
            "country",
            "language",
            "time_range",
            "domain_filter",
            "search_type"
        ]);
        "webSearch"
    } else if name == "fetch" && FETCH.contains(&owner) {
        row["name"] = json!(format!("{} Fetch", p?.name));
        row["params"] = json!(["url", "format", "max_characters"]);
        "webFetch"
    } else {
        return None;
    };
    row["kind"] = json!(service);
    row["endpoint"] = json!(match service {
        "llm" | "imageToText" => Some("/v1/chat/completions"),
        "image" => Some("/v1/images/generations"),
        "tts" => Some("/v1/audio/speech"),
        "stt" => Some("/v1/audio/transcriptions"),
        "embedding" => Some("/v1/embeddings"),
        "webSearch" => Some("/v1/search"),
        "webFetch" => Some("/v1/fetch"),
        _ => None,
    });
    Some(row)
}
