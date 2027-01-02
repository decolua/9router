use super::{Path, Value, identifier, io, json, names};
use super::{
    MAX_CONFIG_BYTES, formats::Result,
    store::{Change, Profile},
    valid_id,
};
use toml::Table;

const ROOT: &str = ".codex";
const MAX_MODEL_LEN: usize = 256;
const INVALID_NAME: &str = "Profile name can only contain alphanumeric characters, dashes, underscores and cannot be 'config'";
pub(super) const MISSING: &str = "Profile not found";
pub(super) const SAVE_FAILED: &str = "Failed to save profile";
pub(super) const DELETE_FAILED: &str = "Failed to delete profile";

fn profile(name: &str, model: &str) -> Value {
    json!({"name": name, "model": model, "command": format!("codex -p {name}")})
}

fn model_id(model: &str) -> Option<&str> {
    identifier(model).filter(|id| id.len() <= MAX_MODEL_LEN)
}

fn parse(bytes: &[u8]) -> Option<Table> {
    toml::from_str(std::str::from_utf8(bytes).ok()?).ok()
}

pub(super) fn list(home: &Path) -> io::Result<Value> {
    #[cfg(unix)]
    let dir = match Profile::open(home, ROOT, false) {
        Ok(dir) => dir,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(json!({"profiles": []})),
        Err(e) => return Err(e),
    };
    let mut profiles = Vec::new();
    for name in names(&home.join(ROOT), false)? {
        #[cfg(unix)]
        let bytes = dir.load(&format!("{name}.config.toml")).ok().flatten();
        #[cfg(windows)]
        let bytes = match super::read_bytes(home, &format!("{ROOT}/{name}.config.toml")) {
            Ok(Some(bytes)) => Some(bytes),
            _ => continue,
        };
        let doc = bytes.as_deref().and_then(parse);
        let model = doc
            .as_ref()
            .and_then(|table| table.get("model"))
            .and_then(toml::Value::as_str)
            .and_then(model_id)
            .unwrap_or_default();
        profiles.push(profile(&name, model));
    }
    Ok(json!({"profiles": profiles}))
}

pub(super) fn save(home: &Path, body: &Value, reset: bool) -> Result<Value> {
    let name = body["name"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !valid_id(&name) || name == "config" {
        return Err(if reset {
            "Invalid profile name"
        } else {
            INVALID_NAME
        });
    }
    let model = if reset {
        None
    } else {
        let id = body["model"].as_str().and_then(model_id);
        Some(id.ok_or("Invalid model name")?)
    };
    let failed = if reset { DELETE_FAILED } else { SAVE_FAILED };
    let dir = match Profile::open(home, ROOT, !reset) {
        Ok(dir) => dir,
        Err(e) if reset && e.kind() == io::ErrorKind::NotFound => return Err(MISSING),
        Err(_) => return Err(failed),
    };
    let path = format!("{name}.config.toml");
    // A lowercased request must not target a differently cased profile.
    for entry in std::fs::read_dir(home.join(ROOT)).map_err(|_| failed)? {
        let file = entry.map_err(|_| failed)?.file_name();
        if let Some(existing) = file.to_str() {
            if existing != path && existing.eq_ignore_ascii_case(&path) {
                return Err(failed);
            }
        }
    }
    let before = dir.load(&path).map_err(|_| failed)?;
    let (after, response) = if let Some(model) = model {
        let mut doc = match before.as_deref() {
            Some(bytes) => parse(bytes).ok_or(SAVE_FAILED)?,
            None => Table::new(),
        };
        let response = json!({"success": true, "profile": profile(&name, model)});
        let mut changed = false;
        for (key, value) in [("model", model), ("model_provider", "9router")] {
            if let Some(current) = doc.get(key) {
                if current.as_str().ok_or(SAVE_FAILED)? == value {
                    continue;
                }
            }
            doc.insert(key.into(), value.into());
            changed = true;
        }
        if !changed {
            return Ok(response);
        }
        let text = toml::to_string(&doc).map_err(|_| SAVE_FAILED)?;
        let bytes = format!("# codex -p {name}\n{text}").into_bytes();
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(SAVE_FAILED);
        }
        (Some(bytes), response)
    } else {
        if before.is_none() {
            return Err(MISSING);
        }
        let message = format!("Profile {name} deleted");
        (None, json!({"success": true, "message": message}))
    };
    if before != after {
        let change = Change {
            path,
            before,
            after,
        };
        dir.commit(vec![change]).map_err(|_| failed)?;
    }
    Ok(response)
}
