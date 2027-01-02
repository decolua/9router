use super::{Failure, Result};
use crate::open_sse::providers::Caps;
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

#[derive(Debug, thiserror::Error)]
pub(crate) enum LoadError {
    #[error("Database unavailable")]
    Database(#[from] sqlx::Error),
    #[error("Invalid stored configuration")]
    Configuration(#[from] serde_json::Error),
}

#[derive(Default)]
pub(crate) struct Catalog {
    pub combos: HashMap<String, Value>,
    legacy_combo_names: HashSet<String>,
    aliases: HashMap<String, Value>,
    declared_caps: HashMap<String, HashMap<String, Value>>,
    cap_prefixes: HashMap<String, String>,
    nodes: HashMap<String, String>,
    active: HashSet<String>,
}

pub(crate) fn strip_marker(name: &str) -> &str {
    let trimmed = name.trim();
    trimmed
        .strip_suffix("[1m]")
        .or_else(|| trimmed.strip_suffix("[1M]"))
        .unwrap_or(name)
}

fn infer(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    let mut parts = lower.splitn(3, '.');
    if matches!(parts.next(), Some("us" | "eu" | "ap" | "global"))
        && matches!(
            parts.next(),
            Some("anthropic" | "meta" | "amazon" | "mistral" | "xai")
        )
        && parts.next().is_some()
    {
        return "bedrock";
    }
    if lower == "codex-auto-review" {
        return "codex";
    }
    for (prefix, provider) in [
        ("gpt-5.", "codex"),
        ("gpt-6.", "codex"),
        ("gpt-6-", "codex"),
        ("gpt-daybreak-", "codex"),
        ("gpt-reserve", "codex"),
        ("claude-", "anthropic"),
        ("gemini-", "gemini"),
        ("deepseek-", "openrouter"),
    ] {
        if lower.starts_with(prefix) {
            return provider;
        }
    }
    "openai"
}

impl Catalog {
    pub async fn load(pool: &SqlitePool) -> std::result::Result<Self, LoadError> {
        let mut db = pool.begin().await?;
        let mut c = Self::default();
        for (name, data) in sqlx::query_as::<_, (String, String)>("SELECT name,models FROM combos")
            .fetch_all(&mut *db)
            .await?
        {
            if name.contains('/') {
                // Legacy names reserve allow-list entries without becoming routable combos.
                c.legacy_combo_names.insert(name.to_lowercase());
                continue;
            }
            // Keep malformed combos reserved so a same-name alias cannot take over.
            let models = serde_json::from_str(&data).unwrap_or_else(|_| Value::Array(Vec::new()));
            c.combos.insert(name, models);
        }
        for (scope, name, data) in sqlx::query_as::<_, (String, String, String)>(
            "SELECT scope,key,value FROM kv WHERE scope IN ('modelAliases','customModels')",
        )
        .fetch_all(&mut *db)
        .await?
        {
            if scope == "modelAliases" {
                if name != "__proto__" && !name.contains('/') {
                    c.aliases.insert(name, serde_json::from_str(&data)?);
                }
            } else if let Ok(custom) = serde_json::from_str::<Value>(&data) {
                c.index_caps(&custom);
            }
        }
        let kinds = ["openai-compatible", "anthropic-compatible", "custom-embedding"];
        let mut routes = kinds.map(|_| Vec::new());
        for (id, kind, data) in sqlx::query_as::<_, (String, String, String)>(
            "SELECT id,type,data FROM providerNodes ORDER BY rowid",
        )
        .fetch_all(&mut *db)
        .await?
        {
            let route = kinds.iter().position(|&k| k == kind && id.starts_with(&format!("{k}-")));
            let declared = !id.is_empty() && c.declared_caps.contains_key(&id);
            if route.is_none() && !declared {
                continue;
            }
            let node: Value = match serde_json::from_str(&data) {
                Ok(node) => node,
                Err(_) if route.is_none() => continue,
                Err(err) => return Err(err.into()),
            };
            let Some(prefix) = node["prefix"].as_str() else {
                continue;
            };
            // The last node with declarations owns the entire prefix for capabilities.
            if declared && !prefix.is_empty() {
                c.cap_prefixes.insert(prefix.into(), id.clone());
            }
            let Some(priority) = route else { continue };
            // Never shadow a provider alias or an explicit node ID.
            if prefix == "google_ai_studio"
                || kinds.iter().any(|k| prefix.starts_with(&format!("{k}-")))
                || crate::open_sse::executors::provider_overrides::canonical(prefix)
                    .is_some_and(|id| id != prefix)
            {
                continue;
            }
            routes[priority].push((prefix.to_owned(), id));
        }
        // Routing still takes the first match by type, then row order.
        for (prefix, id) in routes.into_iter().flatten() {
            c.nodes.entry(prefix).or_insert(id);
        }
        c.active = sqlx::query_scalar::<_, String>(
            "SELECT DISTINCT provider FROM providerConnections WHERE isActive=1",
        )
        .fetch_all(&mut *db)
        .await?
        .into_iter()
        .collect();
        db.commit().await?;
        Ok(c)
    }

    fn index_caps(&mut self, custom: &Value) {
        let (Some(alias), Some(id), Some(caps)) = (
            custom["providerAlias"].as_str(),
            custom["id"].as_str(),
            custom["caps"].as_object(),
        ) else {
            return;
        };
        // Any positive declaration reserves the provider before prefix lookup.
        if !caps.values().any(|value| value == true) {
            return;
        }
        let declared = serde_json::json!({
            "reasoning": custom["caps"]["reasoning"] == true,
            "vision": custom["caps"]["vision"] == true,
            "audioInput": custom["caps"]["audioInput"] == true,
            "pdf": custom["caps"]["pdf"] == true,
        });
        let mut insert = |provider: &str| {
            self.declared_caps.entry(provider.to_owned()).or_default()
                .insert(id.to_owned(), declared.clone());
        };
        insert(alias);
        if matches!(alias, "cbcn" | "cbai")
            && let Some(provider) = crate::open_sse::providers::lookup(alias)
        {
            insert(provider.id);
        }
    }

    fn declared(&self, provider: &str, model: &str) -> Option<&Value> {
        self.declared_caps.get(provider)
            .or_else(|| self.declared_caps.get(self.cap_prefixes.get(provider)?))?
            .get(model)
    }

    pub(crate) fn declared_reasoning(&self, provider: &str, model: &str) -> Option<bool> {
        if matches!(provider, "codex" | "zed") {
            return None;
        }
        let base = crate::open_sse::translator::RequestFormat::caps_model(provider, model);
        (self.declared(provider, base)?["reasoning"] == true).then_some(true)
    }

    pub(crate) async fn input_caps(&self, pool: &SqlitePool, provider: &str, model: &str) -> Caps {
        let mut caps = crate::ModelOps::infer_capabilities(provider, model);
        let overlay = crate::ModelOps::catalog_overlay(pool).await;
        overlay(provider, model, &mut caps);
        if let Some(declared) = self.declared(provider, model) {
            // Media declarations follow the same provider override gate as reasoning.
            let mut allowed = serde_json::json!({});
            crate::ModelOps::apply_declared_reasoning(
                provider, model, &serde_json::json!({"reasoning": true}), &mut allowed,
            );
            if allowed["reasoning"] == true {
                for key in ["vision", "pdf", "audioInput"] {
                    if declared[key] == true {
                        caps[key] = true.into();
                    }
                }
            }
        }
        let limit = |key: &str| caps[key].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or_default();
        Caps {
            vision: caps["vision"] == true,
            pdf: caps["pdf"] == true,
            audio_input: caps["audioInput"] == true,
            video_input: caps["videoInput"] == true,
            image_output: caps["imageOutput"] == true,
            audio_output: caps["audioOutput"] == true,
            search: caps["search"] == true,
            tools: caps["tools"] == true,
            reasoning: caps["reasoning"] == true,
            thinking_can_disable: caps["thinkingCanDisable"] == true,
            context_window: limit("contextWindow"),
            max_output: limit("maxOutput"),
            long_decode: caps["longDecode"] == true,
        }
    }

    pub fn resolve(&self, name: &str) -> Result<(String, String)> {
        self.resolve_with_origin(name).map(|(target, _)| target)
    }

    pub(crate) fn leaf_provider(&self, name: &str) -> Option<String> {
        let ((provider, model), broken_alias) = self.resolve_with_origin(name).ok()?;
        (!broken_alias && !model.trim().is_empty()).then_some(provider)
    }

    fn resolve_with_origin(&self, name: &str) -> Result<((String, String), bool)> {
        let direct = name.split_once('/');
        let alias = self.aliases.get(name);
        let pair = direct.or_else(|| match alias? {
            Value::String(target) => target.split_once('/'),
            Value::Object(target) => {
                let provider = target.get("provider")?.as_str()?;
                let model = target.get("model")?.as_str()?;
                (!provider.is_empty() && !model.is_empty()).then_some((provider, model))
            }
            _ => None,
        });
        // Alias fallback is valid for dispatch, but cannot authorize automatic routing.
        let broken_alias = alias.is_some() && pair.is_none();
        let (prefix, model) = pair.unwrap_or_else(|| {
            if name == "grok-build" {
                ("gcli", name)
            } else {
                (infer(name), name)
            }
        });
        if prefix.is_empty() || model.is_empty() {
            return Err(Failure(400, "Invalid model format".into()));
        }
        let mut provider = match prefix {
            "xmtp" => "xiaomi-tokenplan",
            _ => crate::open_sse::providers::model_provider_id(prefix)
                .or_else(|| direct.and_then(|_| self.nodes.get(prefix).map(String::as_str)))
                .unwrap_or(prefix),
        };
        if direct.is_none()
            && provider == "anthropic"
            && !self.active.contains(provider)
            && self.active.contains("claude")
        {
            provider = "claude";
        }
        Ok(((provider.to_owned(), model.to_owned()), broken_alias))
    }

    // Reserve Unicode case variants without granting access to another spelling.
    pub(crate) fn reserves_combo_entry(&self, entry: &str) -> bool {
        let lower = entry.to_lowercase();
        self.combos.keys().any(|key| {
            if key.is_ascii() {
                key.eq_ignore_ascii_case(&lower)
            } else {
                key.to_lowercase() == lower
            }
        })
    }

    pub fn allowed(&self, name: &str, allow: &[String]) -> Result<bool> {
        if self.combos.contains_key(name) {
            return Ok(allow.iter().any(|entry| name.eq_ignore_ascii_case(entry.trim())));
        }
        let target = self.resolve(name)?;
        for entry in allow {
            let entry = entry.trim();
            if entry.contains('/') && self.legacy_combo_names.contains(&entry.to_lowercase()) {
                continue;
            }
            if self.reserves_combo_entry(entry) {
                continue;
            }
            if let Ok((provider, model)) = self.resolve(entry) {
                if provider.eq_ignore_ascii_case(&target.0) && model.eq_ignore_ascii_case(&target.1)
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_combo_permission() {
        let mut c = Catalog::default();
        c.combos
            .insert("Main".into(), serde_json::json!(["openai/a"]));
        let list = ["Main".to_string()];
        assert_eq!(c.allowed("Main", &list).ok(), Some(true));
        assert_eq!(c.allowed("MAIN", &list).ok(), Some(false));
        assert_eq!(c.allowed("openai/a", &list).ok(), Some(false));
        assert_eq!(strip_marker(" openai/a[1M] "), "openai/a");
    }
}
