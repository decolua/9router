use super::{
    Change, FAILED, INVALID, MAX_CONFIG_BYTES, Path, Value,
    formats::{Result, UNVERIFIED, endpoint, string, versioned},
    json, store,
};
use toml::{Table, Value as Item};

const CONFIG: &str = ".codex/config.toml";
const BACKUP: &str = ".codex/config.toml.9router.bak";
const PROVIDER: &str = "9router";
const REQUIRED: &str = "baseUrl, apiKey and model are required";
const ROOT: &[&str] = &["model", "model_provider"];
const AGENT_KEYS: &[&str] = &["default_subagent_model", "subagent"];
const SECTIONS: &[(&str, &[&str])] = &[
    ("agents", AGENT_KEYS),
    ("model_providers", &[PROVIDER]),
];

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    original: Table,
    applied: Table,
}

fn parse<T: serde::de::DeserializeOwned>(raw: &[u8]) -> Result<T> {
    toml::from_str(std::str::from_utf8(raw).map_err(|_| INVALID)?).map_err(|_| INVALID)
}

fn encode(value: &impl serde::Serialize) -> Result<Vec<u8>> {
    let bytes = toml::to_string(value).map_err(|_| INVALID)?.into_bytes();
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(INVALID);
    }
    Ok(bytes)
}

fn select(doc: &Table, keys: &[&str]) -> Table {
    keys.iter()
        .filter_map(|&key| doc.get(key).map(|v| (key.to_owned(), v.clone())))
        .collect()
}

fn snapshot(doc: &Table) -> Table {
    let mut fields = select(doc, ROOT);
    for &(name, keys) in SECTIONS {
        if let Some(table) = doc.get(name).and_then(Item::as_table) {
            fields.insert(name.into(), Item::Table(select(table, keys)));
        }
    }
    fields
}

fn restore_fields(doc: &mut Table, original: &Table, applied: &Table, keys: &[&str]) {
    for &key in keys {
        if doc.get(key) != applied.get(key) || original.get(key) == applied.get(key) {
            continue;
        }
        if let Some(value) = original.get(key) {
            doc.insert(key.into(), value.clone());
        } else {
            doc.remove(key);
        }
    }
}

fn agent_model(role: Option<&Item>) -> Result<Option<&str>> {
    let value = match role {
        Some(Item::Table(table)) => table.get("model"),
        other => other,
    };
    value.map(|v| v.as_str().ok_or(INVALID)).transpose()
}

fn restore_agents(
    current: &mut Table,
    original: &Table,
    applied: &Table,
    keys: &[&str],
) -> Result<()> {
    // Both names control one override; never revive a fallback after a user edit.
    let mut edited = false;
    for &key in keys {
        let now = agent_model(current.get(key))?;
        let after = agent_model(applied.get(key))?;
        edited |= now != after || (applied.contains_key(key) && !current.contains_key(key));
    }
    for &key in keys {
        let before = agent_model(original.get(key))?;
        let after = agent_model(applied.get(key))?;
        if before == after || agent_model(current.get(key))? != after {
            continue;
        }
        if let Some(model) = before.filter(|_| !edited) {
            match current.get_mut(key) {
                Some(Item::Table(role)) => {
                    role.insert("model".into(), model.into());
                }
                None if matches!(original.get(key), Some(Item::Table(_))) => {
                    section(current, key)?.insert("model".into(), model.into());
                }
                _ => {
                    current.insert(key.into(), model.into());
                }
            }
            continue;
        }
        if let Some(Item::Table(role)) = current.get_mut(key) {
            if role.remove("model").is_none() || !role.is_empty() || original.contains_key(key) {
                continue;
            }
        }
        current.remove(key);
    }
    Ok(())
}

fn restore(doc: &mut Table, backup: &Backup) -> Result<()> {
    let provider = |fields: &Table| fields.get("model_providers").and_then(|p| p.get(PROVIDER)).cloned();
    let applied = provider(&backup.applied).ok_or(UNVERIFIED)?;
    if snapshot(&backup.original) != backup.original
        || snapshot(&backup.applied) != backup.applied
        || backup.applied.get("model_provider").and_then(Item::as_str) != Some(PROVIDER)
        || backup.applied.get("model").and_then(Item::as_str).is_none_or(|s| s.trim().is_empty())
        || applied.get("base_url").and_then(Item::as_str).is_none_or(|s| s.trim().is_empty())
        || provider(doc).as_ref() != Some(&applied)
    {
        return Err(UNVERIFIED);
    }
    // A different active provider owns the current model, even if the model names match.
    if doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER) {
        restore_fields(doc, &backup.original, &backup.applied, ROOT);
    }
    for &(name, keys) in SECTIONS {
        let original = backup.original.get(name).map(|v| v.as_table().ok_or(INVALID)).transpose()?;
        let Some(value) = backup.applied.get(name) else {
            if original.is_some() {
                return Err(INVALID);
            }
            continue;
        };
        let applied = value.as_table().ok_or(INVALID)?;
        let Some(value) = doc.get_mut(name) else {
            continue;
        };
        let current = value.as_table_mut().ok_or(INVALID)?;
        let empty = Table::new();
        if name == "agents" {
            restore_agents(current, original.unwrap_or(&empty), applied, keys)?;
        } else {
            // Keep the provider's URL and credentials together when the user edits it.
            restore_fields(current, original.unwrap_or(&empty), applied, keys);
        }
        if original.is_none() && current.is_empty() {
            doc.remove(name);
        }
    }
    Ok(())
}

fn section<'a>(doc: &'a mut Table, name: &str) -> Result<&'a mut Table> {
    doc.entry(name)
        .or_insert_with(|| Item::Table(Table::new()))
        .as_table_mut()
        .ok_or(INVALID)
}

pub(super) fn models_only(body: &Value) -> Result<bool> {
    match body.get("updateModelsOnly") {
        None | Some(Value::Bool(false)) => Ok(false),
        Some(Value::Bool(true)) => {
            let fields = body.as_object().ok_or(INVALID)?;
            if fields.len() < 2 || fields.keys().any(|key| {
                !matches!(key.as_str(), "updateModelsOnly" | "model" | "subagentModel")
            }) {
                return Err(INVALID);
            }
            Ok(true)
        }
        _ => Err(INVALID),
    }
}

fn update_models(doc: &mut Table, body: &Value, partial: bool) -> Result<()> {
    if partial {
        let provider = doc.get("model_providers").and_then(|p| p.get(PROVIDER));
        if doc.get("model_provider").and_then(Item::as_str) != Some(PROVIDER)
            || provider.and_then(|p| p.get("base_url")).and_then(Item::as_str)
                .is_none_or(|url| url.trim().is_empty())
        {
            return Err(INVALID);
        }
    }
    let previous = doc.get("model").and_then(Item::as_str).map(|m| m.trim().to_owned());
    if !partial || body.get("model").is_some() {
        let model = string(&body["model"]).ok_or(if partial { INVALID } else { REQUIRED })?.trim();
        if partial && !crate::cli::connect::CodexConfig::valid(model) {
            return Err(INVALID);
        }
        doc.insert("model".into(), model.into());
    }
    let model = doc.get("model").and_then(Item::as_str).map(str::trim)
        .filter(|m| !m.is_empty()).ok_or(INVALID)?.to_owned();
    let subagent = match body.get("subagentModel") {
        None if partial => {
            let effective = AGENT_KEYS.iter().find_map(|&key| {
                let value = doc.get("agents")?.get(key)?;
                value.as_str().or_else(|| value.get("model")?.as_str())
                    .map(str::trim).filter(|m| !m.is_empty())
            });
            if effective != Some(model.as_str()) && effective != previous.as_deref() {
                return Ok(());
            }
            ""
        }
        None | Some(Value::Null) => "",
        Some(Value::String(s)) if !partial || !s.chars().any(char::is_control) => s.trim(),
        Some(Value::String(_)) => return Err(INVALID),
        _ => return Err("subagentModel must be a string"),
    };
    if subagent.chars().any(char::is_control)
        || (partial && !subagent.is_empty() && !crate::cli::connect::CodexConfig::valid(subagent))
    {
        return Err(INVALID);
    }
    let override_model = !subagent.is_empty() && subagent != model;
    let agents = if override_model {
        section(doc, "agents")?
    } else if let Some(agents) = doc.get_mut("agents").and_then(Item::as_table_mut) {
        agents
    } else {
        return Ok(());
    };
    // Clear the legacy fallback too, keeping unrelated role settings intact.
    for &key in AGENT_KEYS {
        if override_model && key == AGENT_KEYS[0] {
            match agents.get_mut(key) {
                Some(Item::Table(role)) => {
                    role.insert("model".into(), subagent.into());
                }
                None | Some(Item::String(_)) => {
                    agents.insert(key.into(), subagent.into());
                }
                _ => return Err(INVALID),
            }
            continue;
        }
        match agents.get_mut(key) {
            Some(Item::Table(role)) => {
                if role.remove("model").is_none() || !role.is_empty() {
                    continue;
                }
            }
            Some(Item::String(_)) => {}
            _ => continue,
        }
        agents.remove(key);
    }
    Ok(())
}

fn update(doc: &mut Table, body: &Value) -> Result<()> {
    if models_only(body)? {
        return update_models(doc, body, true);
    }
    let key = string(&body["apiKey"]).ok_or(REQUIRED)?;
    let base = endpoint(&body["baseUrl"])?;
    update_models(doc, body, false)?;
    doc.insert("model_provider".into(), PROVIDER.into());
    let mut headers = Table::new();
    headers.insert("Authorization".into(), format!("Bearer {key}").into());
    let mut provider = Table::new();
    provider.insert("name".into(), "9Router".into());
    provider.insert("base_url".into(), versioned(base).into());
    provider.insert("wire_api".into(), "responses".into());
    provider.insert("http_headers".into(), Item::Table(headers));
    section(doc, "model_providers")?.insert(PROVIDER.into(), Item::Table(provider));
    Ok(())
}

impl crate::cli::connect::CodexConfig {
    pub(crate) const SUPPORTED: bool = true;

    pub(crate) fn apply(home: &Path, body: &Value, reset: bool) -> Result<bool> {
        let _guard = super::WRITE.lock().map_err(|_| FAILED)?;
        save_settings(home, body, reset).map(|(_, changed)| changed)
    }
}

pub(super) fn save(home: &Path, body: &Value, reset: bool) -> Result<Value> {
    save_settings(home, body, reset).map(|(response, _)| response)
}

fn save_settings(home: &Path, body: &Value, reset: bool) -> Result<(Value, bool)> {
    let before = store::load(home, CONFIG).map_err(|_| FAILED)?;
    if reset && before.is_none() {
        return Ok((json!({"success":true,"message":"No config file to reset"}), false));
    }
    let saved = store::load(home, BACKUP).map_err(|_| FAILED)?;
    let removed = json!({"success":true,"message":"9Router settings removed successfully"});
    let mut doc: Table = before
        .as_deref()
        .map(parse)
        .transpose()?
        .unwrap_or_default();
    if reset && saved.is_none() {
        let active = doc.get("model_provider")
            .map(|v| v.as_str().ok_or(UNVERIFIED))
            .transpose()?;
        let providers = doc.get("model_providers")
            .map(|v| v.as_table().ok_or(UNVERIFIED))
            .transpose()?;
        if active == Some(PROVIDER) || providers.is_some_and(|p| p.contains_key(PROVIDER)) {
            return Err(UNVERIFIED);
        }
        return Ok((json!({"success":true,"message":"No 9Router settings to reset"}), false));
    }
    if let Some(agents) = doc.get("agents") {
        let agents = agents.as_table().ok_or(INVALID)?;
        for &key in AGENT_KEYS {
            agent_model(agents.get(key))?;
        }
    }
    let current = snapshot(&doc);
    let backup = saved.as_deref().map(parse::<Backup>).transpose()?;
    let next = if reset {
        restore(&mut doc, &backup.ok_or(INVALID)?)?;
        None
    } else {
        let original = if let Some(backup) = backup {
            // Ignore unrelated siblings, but never overwrite an externally edited managed field.
            let fields = |mut fields: Table| {
                for &(name, _) in SECTIONS {
                    if matches!(fields.get(name), Some(Item::Table(t)) if t.is_empty()) {
                        fields.remove(name);
                    }
                }
                fields
            };
            if before.is_none() || fields(current.clone()) != fields(backup.applied) {
                return Err(INVALID);
            }
            backup.original
        } else {
            current.clone()
        };
        update(&mut doc, body)?;
        let applied = snapshot(&doc);
        if applied == current {
            saved.clone()
        } else {
            Some(encode(&Backup { original, applied })?)
        }
    };
    let mut changes = Vec::new();
    if saved != next {
        changes.push(Change {
            path: BACKUP.into(),
            before: saved,
            after: next,
        });
    }
    if current != snapshot(&doc) {
        changes.push(Change {
            path: CONFIG.into(),
            before,
            after: Some(encode(&doc)?),
        });
    }
    if reset {
        changes.reverse();
    }
    let changed = !changes.is_empty();
    if changed {
        store::commit(home, changes).map_err(|_| FAILED)?;
    }
    if reset {
        if doc.get("model_provider").and_then(Item::as_str) == Some(PROVIDER)
            || doc.get("model_providers").and_then(|p| p.get(PROVIDER)).is_some()
        {
            return Ok((json!({
                "success": true,
                "message": "Codex settings restored; 9Router configuration retained",
            }), changed));
        }
        return Ok((removed, changed));
    }
    Ok((json!({
        "success": true,
        "message": "Codex settings applied successfully!",
    }), changed))
}
