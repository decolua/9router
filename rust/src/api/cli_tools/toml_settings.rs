use super::formats::Result;
use super::{
    CONFIG, Change, FAILED, INVALID, MAX_CONFIG_BYTES, Path, Value, formats, json, store, string,
};
use toml::{Table, Value as Field};

const JKEY: &str = "JCODE_9ROUTER_API_KEY";
const ENV_FILE: &str = "provider-9router.env";
const PROVIDER: &str = "9router";
const STAMP: &str = "# 9router-managed-v1 ";
const OPENAI_FIELDS: &[&str] = &["base_url", "api_key", "model"];
const JCODE_FIELDS: &[&str] = &[
    "type",
    "base_url",
    "auth",
    "api_key_env",
    "env_file",
    "default_model",
    "requires_api_key",
];

fn fingerprint(name: &str, value: &Field) -> String {
    let input = format!("{name}={value}");
    let hash = ring::digest::digest(&ring::digest::SHA256, input.as_bytes());
    hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn unchanged(stamp: &str, name: &str, value: &Field) -> bool {
    let expected = fingerprint(name, value);
    stamp.split_ascii_whitespace().any(|v| v == expected)
}

fn remove_unchanged(table: &mut Table, fields: &[&str], stamp: &str) {
    for &name in fields {
        if table.get(name).is_some_and(|v| unchanged(stamp, name, v)) {
            table.remove(name);
        }
    }
}

fn stage(
    home: &Path,
    changes: &mut Vec<Change>,
    path: &str,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
) -> Result<()> {
    if before == after {
        return Ok(());
    }
    if after
        .as_ref()
        .is_some_and(|v| v.len() as u64 > MAX_CONFIG_BYTES)
    {
        return Err(INVALID);
    }
    if let Some(original) = &before {
        let backup = format!("{path}.9router.bak");
        if store::load(home, &backup).map_err(|_| FAILED)?.is_none() {
            changes.push(Change {
                path: backup,
                before: None,
                after: Some(original.clone()),
            });
        }
    }
    changes.push(Change {
        path: path.into(),
        before,
        after,
    });
    Ok(())
}

fn env_path(home: &Path) -> Result<String> {
    let root = super::super::location("XDG_CONFIG_HOME", home.join(".config"));
    super::home_relative(home, &root.join("jcode").join(ENV_FILE))
}

pub(super) fn saved_key(home: &Path, raw: &str, profile: &Value) -> Option<String> {
    if profile["api_key_env"] != JKEY || profile["env_file"] != ENV_FILE || profile.get("api_key").is_some() {
        return None;
    }
    let bytes = store::load(home, &env_path(home).ok()?).ok()??;
    let env = std::str::from_utf8(&bytes).ok()?;
    let mut values = env.lines().filter_map(|l| l.trim().split_once('='))
        .filter_map(|(name, v)| (name.trim() == JKEY).then(|| v.trim()));
    let value = values.next()?;
    if values.next().is_some() { return None; }
    if let Some(stamp) = raw.lines().next()?.strip_prefix(STAMP)
        && (!unchanged(stamp, JKEY, &Field::from(value))
            || !unchanged(stamp, "base_url", &Field::from(profile["base_url"].as_str()?)))
    {
        return None;
    }
    Some(value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value).to_owned())
}

fn env_change(
    home: &Path,
    changes: &mut Vec<Change>,
    key: Option<&str>,
    stamp: &str,
) -> Result<()> {
    let file = env_path(home)?;
    let path = file.as_str();
    let before = store::load(home, path).map_err(|_| FAILED)?;
    if before.is_none() && key.is_none() {
        return Ok(());
    }
    let raw = std::str::from_utf8(before.as_deref().unwrap_or_default()).map_err(|_| INVALID)?;
    let mut out = String::new();
    for line in raw.split_inclusive('\n') {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            let (name, value) = trimmed.split_once('=').ok_or(INVALID)?;
            let value = value.trim();
            if value.ends_with('\\')
                || (value.starts_with(['"', '\''])
                    && (value.len() < 2 || !value.ends_with(&value[..1])))
            {
                return Err(INVALID);
            }
            if name.trim() == JKEY {
                if unchanged(stamp, JKEY, &Field::from(value)) {
                    continue;
                }
                if key.is_some() {
                    return Err(INVALID);
                }
            }
        }
        out.push_str(line);
    }
    if let Some(key) = key {
        if key.contains(['"', '\\', '$', '`']) {
            return Err(INVALID);
        }
        if out.is_empty() {
            out.push_str("# jcode provider environment variables\n");
        } else if !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&format!("{JKEY}=\"{key}\"\n"));
    }
    stage(home, changes, path, before, Some(out.into_bytes()))
}

fn jcode(doc: &mut Table, b: &Value, url: Option<&str>, stamp: &str) -> Result<bool> {
    if url.is_none() && !doc.contains_key("providers") {
        return Ok(false);
    }
    let providers = doc
        .entry("providers")
        .or_insert_with(|| Field::Table(Table::new()))
        .as_table_mut()
        .ok_or(INVALID)?;
    if let Some(current) = providers.get(PROVIDER).filter(|_| url.is_some()) {
        if current.get("api_key_env").and_then(Field::as_str) != Some(JKEY)
            || current.get("env_file").and_then(Field::as_str) != Some(ENV_FILE)
        {
            return Err(INVALID);
        }
    }
    let Some(url) = url else {
        let Some(profile) = providers.get_mut(PROVIDER).and_then(Field::as_table_mut) else {
            return Ok(false);
        };
        remove_unchanged(profile, JCODE_FIELDS, stamp);
        if profile.is_empty() {
            providers.remove(PROVIDER);
        }
        return Ok(true);
    };
    let model = match &b["models"] {
        Value::Array(items) if !items.is_empty() => string(&items[0]).ok_or(INVALID)?,
        Value::Array(_) | Value::Null => "cc/claude-opus-4-7",
        _ => return Err(INVALID),
    };
    let profile = providers
        .entry(PROVIDER)
        .or_insert_with(|| Field::Table(Table::new()))
        .as_table_mut()
        .ok_or(INVALID)?;
    for (name, value) in [
        ("type", "openai-compatible"),
        ("base_url", url),
        ("auth", "bearer"),
        ("api_key_env", JKEY),
        ("env_file", ENV_FILE),
        ("default_model", model),
    ] {
        profile.insert(name.into(), Field::from(value));
    }
    profile.insert("requires_api_key".into(), Field::Boolean(true));
    Ok(true)
}

fn openai(
    doc: &mut Table,
    marked: bool,
    stamp: &str,
    b: &Value,
    url: Option<&str>,
    fallback: &str,
) -> Result<bool> {
    let fields = OPENAI_FIELDS;
    if let Some(current) = doc.get("openai") {
        let table = current.as_table().ok_or(INVALID)?;
        if url.is_none() && !fields.iter().any(|k| table.contains_key(*k)) {
            return Ok(false);
        }
        let endpoint = table.get("base_url").and_then(Field::as_str);
        if !marked
            && (url.is_some() || stamp.is_empty())
            && !formats::managed_endpoint(&json!(endpoint))
            && fields.iter().any(|k| table.contains_key(*k))
        {
            return if url.is_none() {
                Ok(false)
            } else {
                Err(INVALID)
            };
        }
    }
    let Some(url) = url else {
        let Some(table) = doc.get_mut("openai").and_then(Field::as_table_mut) else {
            return Ok(false);
        };
        remove_unchanged(table, fields, stamp);
        if table.is_empty() {
            doc.remove("openai");
        }
        return Ok(true);
    };
    let model = match &b["model"] {
        Value::Null => "provider/model-id",
        Value::String(s) if s.is_empty() => "provider/model-id",
        value => string(value).ok_or(INVALID)?,
    };
    let key = string(&b["apiKey"])
        .map(str::trim)
        .filter(|s| *s != "sk_9router")
        .unwrap_or(fallback);
    let table = doc
        .entry("openai")
        .or_insert_with(|| Field::Table(Table::new()))
        .as_table_mut()
        .ok_or(INVALID)?;
    for (name, value) in [("base_url", url), ("api_key", key), ("model", model)] {
        table.insert(name.into(), Field::from(value));
    }
    Ok(true)
}

pub(super) fn save(home: &Path, id: &str, b: &Value, reset: bool, fallback: &str) -> Result<Value> {
    let (path, header, title) = match id {
        "codewhale" => (
            ".codewhale/config.toml",
            "# CodeWhale config — managed by 9Router",
            "CodeWhale",
        ),
        "forge" => (
            ".forge/config.toml",
            "# Forge config — managed by 9Router",
            "ForgeCode",
        ),
        "jcode" => (".jcode/config.toml", "", "jcode"),
        _ => return Err(INVALID),
    };
    let before = store::load(home, path).map_err(|_| FAILED)?;
    let raw = std::str::from_utf8(before.as_deref().unwrap_or_default()).map_err(|_| INVALID)?;
    let mut doc = toml::from_str::<Table>(raw).map_err(|_| INVALID)?;
    let mut lines = raw.lines();
    let marked = !header.is_empty() && lines.clone().next() == Some(header);
    if marked {
        lines.next();
    }
    let stamp = lines
        .next()
        .and_then(|l| l.strip_prefix(STAMP))
        .unwrap_or_default();
    let url = if reset {
        None
    } else {
        Some(formats::versioned(
            formats::endpoint(&b["baseUrl"])?.trim_end_matches('/'),
        ))
    };
    let mut changes = Vec::new();
    let message = if id == "jcode" {
        if !jcode(&mut doc, b, url.as_deref(), stamp)? {
            return Ok(json!({"success":true,"message":"No configuration to remove"}));
        }
        if reset && stamp.is_empty() {
            return Err(INVALID);
        }
        let key = if reset { None } else { string(&b["apiKey"]) };
        env_change(home, &mut changes, key, stamp)?;
        if reset {
            "9router configuration removed from jcode".to_owned()
        } else {
            "jcode configured successfully. Use: jcode --provider-profile 9router".to_owned()
        }
    } else {
        if !openai(&mut doc, marked, stamp, b, url.as_deref(), fallback)? {
            return Ok(json!({"success":true,"message":"No config file to reset"}));
        }
        if reset {
            if stamp.is_empty() {
                return Err(INVALID);
            }
            format!("9Router removed from {title}")
        } else {
            format!("{title} settings applied successfully!")
        }
    };
    let after = if reset && doc.is_empty() {
        None
    } else {
        let mut content = toml::to_string(&doc).map_err(|_| INVALID)?;
        if !reset {
            let (profile, fields) = if id == "jcode" {
                (&doc["providers"][PROVIDER], JCODE_FIELDS)
            } else {
                (&doc["openai"], OPENAI_FIELDS)
            };
            let mut hashes: Vec<_> = fields
                .iter()
                .map(|&name| fingerprint(name, &profile[name]))
                .collect();
            if id == "jcode" {
                let key = string(&b["apiKey"]).ok_or(INVALID)?;
                hashes.push(fingerprint(JKEY, &Field::from(format!("\"{key}\""))));
            }
            content.insert_str(0, &format!("{STAMP}{}\n\n", hashes.join(" ")));
            if !header.is_empty() {
                content.insert_str(0, &format!("{header}\n"));
            }
        }
        Some(content.into_bytes())
    };
    stage(home, &mut changes, path, before, after)?;
    store::commit(home, changes).map_err(|_| FAILED)?;
    let mut result = json!({"success":true,"message":message});
    if !reset {
        result[CONFIG] = json!(home.join(path.replace('/', std::path::MAIN_SEPARATOR_STR)));
    }
    Ok(result)
}
