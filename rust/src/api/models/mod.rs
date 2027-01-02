use crate::open_sse::providers::{self, Model, Provider};
use axum::{extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

mod caps {
    include!("caps.rs");

    pub(super) fn accepts_declarations(provider: &str, id: &str) -> bool {
        is_buddy(provider) || !pinned(provider, id)
    }

    pub(super) fn pinned(provider: &str, id: &str) -> bool {
        matches!(provider, "commandcode" | "cmc")
            || scoped(provider, id).is_some()
            || id
                .rsplit_once('/')
                .is_some_and(|(_, base)| scoped(provider, base).is_some())
    }
}
pub(super) mod ping;
mod saved;
pub(super) mod sync;
pub(super) use saved::{Refreshes, connection};

tokio::task_local! {
    static BUDDY_INPUT: Value;
}

impl crate::ModelOps {
    pub(crate) async fn with_buddy_input<F: Future>(
        pool: &SqlitePool,
        provider: &str,
        id: &str,
        catalog: &tokio::sync::OnceCell<Box<dyn Fn(&str, &str) -> Option<Value> + Send + Sync>>,
        input: F,
    ) -> F::Output {
        if !caps::is_buddy(provider) {
            return input.await;
        }
        let lookup = catalog
            .get_or_init(|| async {
                let live = caps::BuddyCatalog::load(pool).await;
                Box::new(move |provider: &str, id: &str| {
                    live.get(provider, id).map(|entry| entry.caps.clone())
                }) as Box<dyn Fn(&str, &str) -> Option<Value> + Send + Sync>
            })
            .await;
        match lookup(provider, id) {
            Some(live) => BUDDY_INPUT.scope(live, input).await,
            None => input.await,
        }
    }

    pub(crate) async fn catalog_overlay(
        pool: &SqlitePool,
    ) -> impl Fn(&str, &str, &mut Value) + Send + Sync + 'static + use<> {
        // Regional metadata replaces inferred modalities before custom declarations.
        let live = BUDDY_INPUT.try_with(Clone::clone).ok();
        let catalog = if live.is_some() {
            sync::Catalog::default()
        } else {
            sync::catalog(pool).await
        };
        move |provider, id, caps| match &live {
            Some(entry) => caps.clone_from(entry),
            None => catalog.apply(provider, id, caps),
        }
    }

    pub(crate) fn apply_declared_reasoning(
        provider: &str,
        id: &str,
        declared: &Value,
        caps: &mut Value,
    ) {
        if declared["reasoning"] == true && caps::accepts_declarations(provider, id) {
            caps["reasoning"] = true.into();
        }
    }

    pub(crate) fn opencode_limits(id: &str, data: &Value, caps: &mut Value) {
        let fixed = caps::provider_entry("opencode", id);
        for (key, field, short) in [("contextWindow", "contextLength", "context"), ("maxOutput", "maxOutputTokens", "output")] {
            let n = fixed.and_then(|v| v.get(key)).into_iter()
                .chain([&data[field], &data["capabilities"][key], &data["limit"][short]])
                .find_map(|v| v.as_u64().filter(|n| *n > 0 && *n <= 9_007_199_254_740_991));
            if let Some(n) = n { caps[key] = json!(n); }
        }
    }

    pub(crate) fn infer_capabilities(provider: &str, id: &str) -> Value {
        caps::public(provider, id)
    }
}

#[derive(Default)]
struct Preferences {
    aliases: HashMap<String, String>,
    disabled: HashMap<String, HashSet<String>>,
    custom: Vec<Value>,
    node_prefixes: Vec<(String, String)>,
    synced: sync::Catalog,
    buddy: caps::BuddyCatalog,
    free: Option<std::sync::Arc<[Value]>>,
}

async fn preferences(pool: &SqlitePool) -> Result<Preferences, sqlx::Error> {
    // No ORDER BY: JS reads customModels with a plain `SELECT ... WHERE scope=?` (no sort) and
    // pushes rows in that natural (insertion) order — sorting by key would reorder the list.
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT scope, key, value FROM kv WHERE scope IN ('modelAliases','disabledModels','customModels')",
    ).fetch_all(pool).await?;
    let mut prefs = Preferences::default();
    for (scope, key, raw) in rows {
        // Match the KV reader's per-row fallback without hiding database errors.
        let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
        match scope.as_str() {
            "modelAliases" => {
                if let Value::String(alias) = value {
                    prefs.aliases.insert(key, alias);
                }
            }
            "disabledModels" => {
                let ids = value
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                prefs.disabled.insert(key, ids);
            }
            "customModels" if key == "__proto__" => continue,
            "customModels" => prefs.custom.push(value),
            _ => unreachable!(),
        }
    }
    if prefs.custom.iter().any(|row| caps::declaration(row).is_some()) {
        prefs.node_prefixes = sqlx::query_as::<_, (String, String)>(
            "SELECT id, data FROM providerNodes ORDER BY rowid",
        )
        .fetch_all(pool)
        .await?
        .into_iter()
        .filter_map(|(id, raw)| {
            let node = serde_json::from_str::<Value>(&raw).ok()?;
            Some((text(&node["prefix"])?.to_owned(), id))
        })
        .collect();
    }
    Ok(prefs)
}

const LOCK_PREFIX: &str = "modelLock_";

pub(super) async fn availability(State(pool): State<SqlitePool>) -> Response {
    let Ok(rows) = crate::db::get_provider_connections(&pool, None, None).await else {
        return super::failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch model availability",
        );
    };
    let now = chrono::Utc::now().timestamp_millis();
    let mut models = Vec::new();
    for row in rows {
        let name = text(&row["name"])
            .or_else(|| text(&row["email"]))
            .or_else(|| text(&row["id"]));
        // Only expose known public statuses, never arbitrary upstream error text.
        let error = text(&row["lastError"]).map(|message| match message {
            "busy" => "busy",
            _ => "Provider request failed",
        });
        let entry = |model: &str, status: &str| {
            json!({
                "provider": row["provider"], "model": model, "status": status,
                "connectionId": row["id"], "connectionName": name, "lastError": error
            })
        };
        let before = models.len();
        for (key, until) in row.as_object().into_iter().flatten() {
            let Some(model) = key.strip_prefix(LOCK_PREFIX) else {
                continue;
            };
            let expiry = until.as_i64().or_else(|| {
                chrono::DateTime::parse_from_rfc3339(until.as_str()?)
                    .ok()
                    .map(|t| t.timestamp_millis())
            });
            if expiry.is_some_and(|t| t > now) {
                let mut item = entry(if model.is_empty() { "__all" } else { model }, "cooldown");
                item["until"] = until.clone();
                models.push(item);
            }
        }
        if models.len() == before && row["testStatus"] == "unavailable" {
            models.push(entry("__all", "unavailable"));
        }
    }
    super::response(
        StatusCode::OK,
        json!({"models": models, "unavailableCount": models.len()}),
    )
}

pub(super) async fn clear_cooldown(
    State(pool): State<SqlitePool>,
    bytes: axum::body::Bytes,
) -> Response {
    let failed = || {
        super::failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to clear cooldown",
        )
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failed();
    };
    if body.is_null() {
        return failed();
    }
    let (Some("clearCooldown"), Some(provider), Some(model)) = (
        text(&body["action"]),
        text(&body["provider"]),
        text(&body["model"]),
    ) else {
        return super::failure(StatusCode::BAD_REQUEST, "Invalid request");
    };
    match clear_locks(&pool, provider, model).await {
        Ok(()) => super::response(StatusCode::OK, json!({"ok": true})),
        Err(_) => failed(),
    }
}

async fn clear_locks(pool: &SqlitePool, provider: &str, model: &str) -> Result<(), sqlx::Error> {
    let key = format!("{LOCK_PREFIX}{model}");
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT id,data FROM providerConnections WHERE provider=?",
    )
    .bind(provider)
    .fetch_all(&mut *tx)
    .await?;
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for (id, raw) in rows {
        // Malformed connection metadata has no readable lock; leave it untouched.
        let Ok(Value::Object(mut data)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(lock) = data.get_mut(&key) else {
            continue;
        };
        if lock.is_null() || *lock == false || *lock == "" || lock.as_f64() == Some(0.0) {
            continue;
        }
        *lock = Value::Null;
        // Reactivation resets all model locks only on this matching account.
        if data.get("testStatus").and_then(Value::as_str) == Some("unavailable") {
            for (field, value) in &mut data {
                if field.starts_with(LOCK_PREFIX) {
                    *value = Value::Null;
                }
            }
            for field in ["lastError", "lastErrorAt", "errorCode", "rateLimitedUntil"] {
                data.insert(field.into(), Value::Null);
            }
            data.insert("testStatus".into(), json!("active"));
            data.insert("backoffLevel".into(), json!(0));
        }
        sqlx::query(
            "UPDATE providerConnections SET data=?,updatedAt=? WHERE id=? AND provider=?",
        )
        .bind(Value::Object(data).to_string())
        .bind(&stamp)
        .bind(id)
        .bind(provider)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

pub(super) async fn list(State(pool): State<SqlitePool>, request: axum::extract::Request) -> Response {
    match preferences(&pool).await {
        Ok(mut prefs) => {
            prefs.synced = sync::catalog(&pool).await;
            prefs.buddy = caps::BuddyCatalog::load(&pool).await;
            if crate::ModelOps::live_catalog_allowed(request.extensions()) && !prefs.disabled("oc", "opencode", "*") {
                prefs.free = crate::ModelOps::opencode_models().await;
            }
            super::response(StatusCode::OK, json!({"models": catalog(&prefs)}))
        }
        Err(_) => super::failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to fetch models"),
    }
}

pub(super) async fn update(State(pool): State<SqlitePool>, bytes: axum::body::Bytes) -> Response {
    let failed = || super::failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to update alias");
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failed();
    };
    if body.is_null() {
        return failed();
    }
    let (model, alias) = (&body["model"], &body["alias"]);
    let missing = |v: &Value| {
        v.is_null() || v == false || v.as_f64() == Some(0.0)
            || v.as_str().is_some_and(|s| s.trim().is_empty())
    };
    if missing(model) || missing(alias) {
        return super::failure(StatusCode::BAD_REQUEST, "Model and alias required");
    }
    match save_alias(&pool, model, alias).await {
        Ok(true) => super::response(
            StatusCode::OK,
            json!({"success": true, "model": model, "alias": alias}),
        ),
        Ok(false) => super::failure(StatusCode::BAD_REQUEST, "Alias already in use"),
        Err(_) => failed(),
    }
}

async fn save_alias(pool: &SqlitePool, model: &Value, alias: &Value) -> Result<bool, sqlx::Error> {
    // Unlike /api/models/alias, this route stores the model as the key.
    let query = sqlx::query(
        "INSERT INTO kv(scope,key,value) VALUES('modelAliases',?,?) \
         ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    );
    let query = match model {
        Value::String(key) => query.bind(key.as_str()),
        Value::Number(number) => query.bind(number.as_f64()),
        _ => return Err(sqlx::Error::Protocol("Invalid model key".into())),
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT key, value FROM kv WHERE scope='modelAliases' AND key <> '__proto__'",
    )
    .fetch_all(&mut *tx)
    .await?;
    for (key, raw) in rows {
        if model.as_str() == Some(key.as_str()) {
            continue;
        }
        let Ok(stored) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let duplicate = match alias {
            Value::Number(n) => stored.as_f64() == n.as_f64(),
            Value::String(_) | Value::Bool(_) => &stored == alias,
            _ => false,
        };
        if duplicate {
            tx.rollback().await?;
            return Ok(false);
        }
    }
    query.bind(alias.to_string()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(true)
}

// Flat model tables are not providers and have no transport of their own.
const TTS_KEYS: &[&str] = &[
    "openai-tts-models",
    "openai-tts-voices",
    "openrouter-tts-models",
    "openrouter-tts-voices",
    "elevenlabs-tts-models",
    "edge-tts",
    "local-device",
    "google-tts",
    "gemini-tts-models",
    "gemini-tts-voices",
    "xiaomi-mimo-tts-models",
    "ollama-local-tts-models",
    "ollama-local-tts-voices",
];

fn provider(key: &str) -> Option<&'static Provider> {
    providers::ALL
        .iter()
        .rev()
        .find(|p| p.ui_alias == key)
        .or_else(|| providers::lookup(key))
}

fn visible(p: &Provider, kind: &str) -> bool {
    !p.hidden && !p.hidden_kinds.contains(&kind)
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

impl Preferences {
    fn disabled(&self, route: &str, key: &str, id: &str) -> bool {
        let owner = provider(key);
        [Some(route), Some(key), owner.map(|p|p.id), owner.map(|p|p.alias), owner.map(|p|p.ui_alias)]
            .into_iter().flatten().any(|alias| self.disabled.get(alias).is_some_and(|set| set.contains("*") || set.contains(id)))
    }

    // `caps_key` is the provider identifier Node actually passes to
    // getCapabilitiesForModel/getThinkingLevels for this row: the raw PROVIDER_MODELS
    // alias for registry rows (route.js never resolves it), or the canonical provider id
    // for custom rows (route.js resolves `ALIAS_TO_ID[providerAlias] || providerAlias`
    // before calling either function). `key`/`route` stay the display alias/route either way.
    fn row(
        &self,
        key: &str,
        route: &str,
        id: &str,
        name: &str,
        declared: &Value,
        overrides: &Value,
        caps_key: &str,
    ) -> Value {
        let full = format!("{key}/{id}");
        let alias = self
            .aliases
            .get(&full)
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let buddy = self.buddy.get(caps_key, id);
        let mut caps = if let Some(live) = buddy {
            live.caps.clone()
        } else {
            // Node always computes dynamically from the raw alias, for every row
            // regardless of kind (llm/tts/stt/embedding/image/video/...) — mirror that
            // instead of trusting a pre-declared static Model.caps or defaulting
            // non-"llm" rows.
            let mut resolved = caps::public(caps_key, id);
            self.synced.apply(caps_key, id, &mut resolved);
            resolved
        };
        if caps::accepts_declarations(caps_key, id) {
            for field in ["vision", "search", "reasoning"] {
                if declared[field] == true {
                    caps[field] = true.into();
                }
            }
        }
        let mut data = json!({
            "provider":key, "model":id, "name":name, "fullModel":full,
            "routedModel":format!("{route}/{id}"), "alias":alias,
            "caps": {
                "vision": caps["vision"], "search": caps["search"], "reasoning": caps["reasoning"],
                "contextWindow": caps["contextWindow"], "maxOutput": caps["maxOutput"],
            },
        });
        for field in ["vision", "search", "reasoning"] {
            if let Some(value) = overrides[field].as_bool() {
                data["caps"][field] = Value::Bool(value);
            }
        }
        for field in ["contextWindow", "maxOutput"] {
            if let Some(value) = overrides[field].as_u64().filter(|v| *v > 0) {
                data["caps"][field] = value.into();
            }
        }
        let levels = match buddy {
            Some(live) => live.levels(caps_key, id, &caps),
            // CodeBuddy's live/static per-model effort sets only apply through the
            // canonicalizing shared helper — keep that path unchanged for /v1/models parity.
            None if caps::is_buddy(caps_key) => {
                crate::ModelOps::declared_thinking_levels(caps_key, id, declared)
            }
            None => caps::dashboard_thinking_levels(caps_key, id, &caps),
        };
        if !levels.is_empty() {
            data["thinking_levels"] = json!(levels);
        }
        data
    }
}

fn catalog(prefs: &Preferences) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut keys = HashSet::new();
    let mut seen = HashSet::new();
    let live: HashMap<_, _> = prefs.free.as_deref().unwrap_or_default().iter()
        .filter_map(|m| Some((text(&m["id"])?, m))).collect();
    // A hidden duplicate can still opt the listed model into additional capabilities.
    let mut declarations = HashMap::new();
    for (key, id, flags) in prefs.custom.iter().filter_map(caps::declaration) {
        declarations.entry(key).or_insert_with(HashMap::new).insert(id, flags);
        let canonical = match key {
            "cbcn" => "codebuddy-cn",
            "cbai" => "codebuddy-intl",
            _ => continue,
        };
        declarations.entry(canonical).or_default().insert(id, flags);
    }
    let mut prefixes = HashMap::new();
    for (prefix, node) in &prefs.node_prefixes {
        if let Some(models) = declarations.get(node.as_str()) {
            prefixes.insert(prefix.as_str(), models);
        }
    }
    // Direct providers own their entire namespace, including missing model ids.
    let declared_for = |owner: &str, id: &str| {
        declarations.get(owner)
            .or_else(|| prefixes.get(owner).copied())
            .and_then(|models| models.get(id).copied())
            .unwrap_or(&Value::Null)
    };
    // Only explicit tables establish insertion order. models() resolves the last defined table, including [].
    let aliases = providers::ALL
        .iter()
        .filter(|p| p.models.is_some())
        .map(|p| p.alias);
    for key in aliases.chain(TTS_KEYS.iter().copied()) {
        if !keys.insert(key) {
            continue;
        }
        let Some(models) = providers::models(key) else {
            continue;
        };
        let owner = providers::lookup(key);
        let route = owner.filter(|p| p.id == key).map_or(key, |p| p.ui_alias);
        for m in models {
            if prefs.disabled(route, key, m.id) {
                continue;
            }
            seen.insert(format!("{key}/{}", m.id));
            seen.insert(format!("{route}/{}", m.id));
            let owner = if caps::is_buddy(key) { provider(key).map_or(key, |p| p.id) } else { key };
            let declared = declared_for(owner, m.id);
            let free = providers::lookup(key).is_some_and(|p| p.id == "opencode");
            let info = if free { live.get(m.id).map(|v| &v["capabilities"]) } else { None };
            rows.push(prefs.row(key, route, m.id, m.name, declared, info.unwrap_or(&Value::Null), if free { "opencode" } else { key }));
        }
    }
    for model in prefs.free.as_deref().unwrap_or_default() {
        let Some(id) = text(&model["id"]) else { continue };
        if prefs.disabled("oc", "opencode", id) || !seen.insert(format!("oc/{id}")) { continue; }
        rows.push(prefs.row("oc", "oc", id, text(&model["name"]).unwrap_or(id), &Value::Null, &model["capabilities"], "opencode"));
    }
    for custom in &prefs.custom {
        let (Some(key), Some(id)) = (text(&custom["providerAlias"]), text(&custom["id"])) else {
            continue;
        };
        let kind = text(&custom["kind"])
            .or_else(|| text(&custom["type"]))
            .unwrap_or("llm");
        if kind != "llm" || seen.contains(&format!("{key}/{id}")) {
            continue;
        }
        // Node's custom-model loop resolves `ALIAS_TO_ID[providerAlias] || providerAlias`
        // before computing capabilities/thinking levels — unlike the registry loop above.
        let provider_id = provider(key).map_or(key, |p| p.id);
        if prefs.disabled(key, provider_id, id) || (provider_id == "opencode" && seen.contains(&format!("oc/{id}"))) { continue; }
        rows.push(prefs.row(
            key,
            key,
            id,
            text(&custom["name"]).unwrap_or(id),
            declared_for(provider_id, id),
            &custom["caps"],
            provider_id,
        ));
    }
    rows
}

#[cfg(test)]
mod tests;
