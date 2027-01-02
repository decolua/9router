use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) const MAX_CONFIG_BYTES: usize = 1024 * 1024;

fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub(super) fn clean(config: &Value) -> Result<Value, &'static str> {
    let (Some(presets), Some(active)) = (config["presets"].as_array(), config["active"].as_str())
    else {
        return Err("Invalid prompt presets");
    };
    if config.to_string().len() > MAX_CONFIG_BYTES {
        return Err("Prompt presets exceed 1 MB");
    }
    let mut names = HashSet::new();
    let mut selected = presets.is_empty() && active.is_empty();
    let mut clean = Vec::with_capacity(presets.len());
    for preset in presets {
        let name = preset["name"].as_str().unwrap_or_default();
        if name.is_empty() || name != trim(name) {
            return Err("Enter a preset name");
        }
        if !names.insert(name.to_lowercase()) {
            return Err("Preset names must be unique");
        }
        selected |= name == active;
        let (Some(system), Some(pairs)) = (preset["system"].as_str(), preset["pairs"].as_array())
        else {
            return Err("Invalid prompt preset");
        };
        let mut messages = Vec::with_capacity(pairs.len());
        for pair in pairs {
            let user = pair["user"].as_str().unwrap_or_default();
            let assistant = pair["assistant"].as_str().unwrap_or_default();
            if trim(user).is_empty() || trim(assistant).is_empty() {
                return Err("Complete both messages in each pair");
            }
            messages.push(json!({"user": user, "assistant": assistant}));
        }
        clean.push(json!({"name": name, "system": system, "pairs": messages}));
    }
    if !selected {
        return Err("Invalid active preset");
    }
    Ok(json!({"active": active, "presets": clean}))
}
