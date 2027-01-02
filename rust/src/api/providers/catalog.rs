use super::{scalar, strings};
use crate::open_sse::providers;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

pub(super) async fn read(pool: &SqlitePool, rows: &[Value]) -> Result<Value, sqlx::Error> {
    let active: HashSet<_> = rows
        .iter()
        .filter(|row| row["isActive"] == true)
        .filter_map(|row| row["provider"].as_str())
        .filter(|id| LIVE.contains(id))
        .collect();
    let mut result = json!({});
    if active.is_empty() {
        return Ok(result);
    }
    let entries = sqlx::query_as::<_, (String, String)>(
        "SELECT key,value FROM kv WHERE scope='providerModels'",
    )
    .fetch_all(pool)
    .await?;
    for (id, raw) in entries {
        if !active.contains(id.as_str()) {
            continue;
        }
        let Ok(mut entry) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if entry["provider"] != id {
            continue;
        }
        if let Value::Array(models) = entry["models"].take() {
            let merged = merge(&id, models);
            if !merged.is_empty() {
                result[&id] = Value::Array(merged);
            }
        }
    }
    Ok(result)
}

pub(super) fn sanitize(item: &mut Value) -> bool {
    if !item["id"].as_str().is_some_and(|s| !s.trim().is_empty()) {
        return false;
    }
    if let Some(fields) = item.as_object_mut() {
        fields.retain(|k, v| match k.as_str() {
            "thinking_levels" | "supportedEffortLevels" | "capabilities" => strings(v),
            _ => MODEL_FIELDS.contains(&k.as_str()) && scalar(v),
        });
    }
    true
}

fn merge(provider: &str, models: Vec<Value>) -> Vec<Value> {
    let mut output = Vec::new();
    let mut index = HashMap::new();
    for mut model in models {
        if !sanitize(&mut model) {
            continue;
        }
        let id = model["id"].as_str().unwrap().to_owned();
        let pos = *index.entry(id).or_insert(output.len());
        if pos == output.len() {
            output.push(model);
        } else {
            output[pos] = model;
        }
    }
    if output.is_empty() {
        return output;
    }
    for model in providers::models(provider).unwrap_or_default() {
        if index.contains_key(model.id) {
            continue;
        }
        let base = if model.upstream.is_empty() {
            model.id.strip_suffix("[1m]")
        } else {
            Some(model.upstream)
        };
        if matches!(model.kind, "" | "llm") && !base.is_some_and(|id| index.contains_key(id)) {
            continue;
        }
        let mut extra = json!(model.options);
        extra["id"] = json!(model.id);
        extra["name"] = json!(model.name);
        if !model.kind.is_empty() {
            extra["kind"] = json!(model.kind);
        }
        if !model.upstream.is_empty() {
            extra["upstreamModelId"] = json!(model.upstream);
        }
        index.insert(model.id.to_owned(), output.len());
        output.push(extra);
    }
    output
}

const LIVE: &[&str] = &[
    "api-airforce",
    "baidu",
    "bazaarlink",
    "deeprelay",
    "featherless",
    "kilo-gateway",
    "llm7",
    "morph",
    "opendesign-go",
    "poolside",
    "qwencloud",
    "routerplus",
    "sensenova",
    "sensenova-intl",
    "tencent",
    "tokenrouter",
    "venice",
    "xiaomi-mimo",
    "cursor",
    "cline",
    "clinepass",
    "zed",
    "claude",
    "commandcode",
    "codebuddy-cn",
    "codebuddy-intl",
    "antigravity",
    "codex",
    "gemini-cli",
    "github",
    "grok-cli",
    "kiro",
    "kimchi",
    "qoder",
    "qoder-cn",
    "agnes",
    "alicode",
    "alicode-intl",
    "alims-intl",
    "anthropic",
    "atria",
    "bai",
    "byteplus",
    "cerebras",
    "chutes",
    "cohere",
    "dahl",
    "deepseek",
    "fireworks",
    "gemini",
    "groq",
    "hyperbolic",
    "minimax",
    "mistral",
    "muse",
    "nebius",
    "nous",
    "nvidia",
    "ollama",
    "ollama-local",
    "openai",
    "openrouter",
    "perplexity",
    "perplexity-agent",
    "siliconflow",
    "synthetic",
    "together",
    "tokenharbor",
    "vercel-ai-gateway",
    "volcengine-ark",
    "xai",
    "blackbox",
    "xiaomi-tokenplan",
    "glm",
    "glm-cn",
    "kimi",
    "minimax-code",
    "minimax-code-global",
    "opencode-go",
    "opencode-zen",
    "kilocode",
    "alitp-intl",
];
const MODEL_FIELDS: &[&str] = &[
    "id",
    "maxTokens",
    "name",
    "isFree",
    "kind",
    "upstreamModelId",
    "quotaFamily",
    "contextLength",
    "maxOutputTokens",
    "rateMultiplier",
    "description",
    "isVL",
    "isReasoning",
    "provider",
    "contextLengthInMaxMode",
    "supportsTools",
    "supportsImages",
    "supportsThinking",
    "supportsDisablingThinking",
    "supportsFastMode",
    "supportsServerSideCompaction",
    "supportedEffortLevels",
    "supportsStreamingTools",
    "supportsParallelToolCalls",
    "thinking_levels",
];
