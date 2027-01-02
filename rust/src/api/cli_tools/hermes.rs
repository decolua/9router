use super::formats::Result;
use super::{Change, FAILED, INVALID, MAX_CONFIG_BYTES, Path, Value, formats, json, store, string};
use std::collections::BTreeMap;
use std::net::SocketAddr;

pub(super) const MISSING: &str = "Hermes profile not found";
const YAML: &str = "config.yaml";
const ENV: &str = ".env";
const KEY_REF: &str = "${OPENAI_API_KEY}";
const AUDIO: &str = "stt.openai";
const MAX_ROLES: usize = 32;

struct Document<'a> {
    origin: &'a str,
    lines: Vec<String>,
    fields: BTreeMap<String, (usize, String)>,
}

fn text(bytes: &[u8]) -> Result<&str> {
    let raw = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    for line in raw.lines() {
        if line
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{feff}'))
        {
            return Err(INVALID);
        }
    }
    Ok(raw)
}

fn gateway(url: &str, origin: &str) -> bool {
    matches!(url.strip_prefix(origin), Some("" | "/" | "/v1" | "/v1/"))
}

fn atom(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_./:+@=-".contains(&c))
}

fn scalar(raw: &str) -> Result<String> {
    if raw.starts_with('"') {
        return serde_json::from_str::<String>(raw).map_err(|_| INVALID);
    }
    if let Some(inner) = raw.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        if !inner.contains('\'') {
            return Ok(inner.into());
        }
    }
    if raw.is_empty()
        || raw == KEY_REF
        || (atom(raw) && !raw.starts_with(['@', ':']) && !raw.ends_with(':') && raw != "-")
    {
        return Ok(raw.into());
    }
    Err(INVALID)
}

// Preserve untouched lines; only unmanaged roots may contain scalar sequences.
impl<'a> Document<'a> {
    fn parse(raw: &str, origin: &'a str) -> Result<Self> {
        let mut doc = Self { origin, lines: Vec::new(), fields: BTreeMap::new() };
        let mut parents: Vec<&str> = Vec::new();
        let mut previous_depth = 0;
        let mut in_list = false;
        for line in raw.split_inclusive('\n') {
            let index = doc.lines.len();
            doc.lines.push(line.into());
            let body = line.trim_end_matches(['\r', '\n']).trim_start_matches(' ');
            if body.is_empty() || body.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start_matches(' ').len();
            let depth = indent / 2;
            if indent % 2 != 0 || depth > parents.len() || depth > 12 {
                return Err(INVALID);
            }
            parents.truncate(depth);
            let item = body.strip_prefix("- ");
            // A sequence has no nested children; all siblings must have the same kind.
            if (depth == previous_depth && item.is_some() != in_list)
                || (depth < previous_depth && item.is_some())
            {
                return Err(INVALID);
            }
            previous_depth = depth;
            in_list = item.is_some();
            if let Some(raw_item) = item {
                if matches!(
                    parents.first().copied(),
                    None | Some("model" | "delegation" | "auxiliary" | "stt")
                ) {
                    return Err(INVALID);
                }
                let raw = raw_item.trim_matches(' ');
                let mut quote = raw.bytes().next().filter(|b| matches!(*b, b'\'' | b'"'));
                let mut escaped = false;
                let mut value = raw;
                for (i, byte) in raw.bytes().enumerate().skip(1) {
                    if escaped {
                        escaped = false;
                    } else if quote == Some(b'"') && byte == b'\\' {
                        escaped = true;
                    } else if quote == Some(byte) {
                        quote = None;
                    } else if quote.is_none() && byte == b'#' && raw.as_bytes()[i - 1] == b' ' {
                        value = raw[..i].trim_end_matches(' ');
                        break;
                    }
                }
                let decoded = scalar(value)?;
                if value.is_empty() || decoded.contains('$') || decoded.contains("OPENAI_API_KEY") {
                    return Err(INVALID);
                }
                continue;
            }
            let (key, rest) = body.split_once(':').ok_or(INVALID)?;
            if !super::super::valid_id(key)
                || !key.as_bytes()[0].is_ascii_alphabetic() && !key.starts_with('_')
                || matches!(
                    key.to_ascii_lowercase().as_str(),
                    "yes" | "no" | "true" | "false" | "on" | "off" | "null"
                )
                || (!rest.is_empty() && !rest.starts_with(' '))
            {
                return Err(INVALID);
            }
            parents.push(key);
            let path = parents.join(".");
            let value = rest.trim_matches(' ');
            if !value.is_empty() {
                parents.pop();
            }
            if doc.fields.insert(path, (index, scalar(value)?)).is_some() {
                return Err(INVALID);
            }
        }
        Ok(doc)
    }

    fn get(&self, path: &str) -> Option<&str> {
        self.fields.get(path).map(|(_, v)| v.as_str())
    }

    fn children(&self, path: &str) -> bool {
        let prefix = format!("{path}.");
        self.fields
            .range(prefix.clone()..)
            .next()
            .is_some_and(|(k, _)| k.starts_with(&prefix))
    }

    fn owned(&self, path: &str) -> bool {
        let (parent, provider) = if path == AUDIO {
            ("stt", "openai")
        } else {
            (path, "custom")
        };
        self.get(&format!("{parent}.provider")) == Some(provider)
            && self.get(&format!("{path}.api_key")) == Some(KEY_REF)
            && self.get(&format!("{path}.base_url")).is_some_and(|url| gateway(url, self.origin))
    }

    fn remove(&mut self, path: &str) -> Result<()> {
        if self.children(path) {
            return Err(INVALID);
        }
        if let Some((i, _)) = self.fields.remove(path) {
            self.lines[i].clear();
        }
        Ok(())
    }

    fn clear(&mut self, path: &str) -> Result<bool> {
        if !self.owned(path) {
            return Ok(false);
        }
        let model = if path == "model" { "default" } else { "model" };
        for key in [model, "base_url", "api_key"] {
            self.remove(&format!("{path}.{key}"))?;
        }
        if path == AUDIO {
            self.remove("stt.provider")?;
            if self.get("stt.enabled") == Some("true") {
                self.remove("stt.enabled")?;
            }
        } else {
            self.remove(&format!("{path}.provider"))?;
        }
        if !self.children(path) {
            self.remove(path)?;
        }
        Ok(true)
    }

    fn reset(&mut self, name: &str) -> Result<Value> {
        let mut kept = Vec::new();
        let mut removed = json!({"auxiliary":[]});
        for path in ["model", "delegation"] {
            let cleared = self.clear(path)?;
            removed[path] = json!(cleared);
            if !cleared && self.children(path) {
                kept.push(path);
            }
        }
        let mut roles: Vec<_> = self
            .fields
            .iter()
            .filter(|(k, _)| k.starts_with("auxiliary.") && k.matches('.').count() == 1)
            .map(|(k, (i, _))| (*i, k.clone()))
            .collect();
        roles.sort_unstable();
        let mut cleared = Vec::new();
        for (_, path) in roles {
            if self.clear(&path)? {
                cleared.push(path["auxiliary.".len()..].to_owned());
            }
        }
        if !cleared.is_empty() && !self.children("auxiliary") {
            self.remove("auxiliary")?;
        }
        removed["auxiliary"] = json!(cleared);
        removed["stt"] = json!(self.disable_audio()?);
        if self.children("stt") {
            kept.push("stt");
        }
        let scope = if name == "default" {
            String::new()
        } else {
            format!(" in profile \"{name}\"")
        };
        Ok(
            json!({"success":true,"profile":name,"removed":removed,"kept":kept,"message":format!("9router model blocks removed{scope}")}),
        )
    }

    fn disable_audio(&mut self) -> Result<bool> {
        let removed = self.clear(AUDIO)?;
        if removed && !self.children("stt") {
            self.remove("stt")?;
        }
        Ok(removed)
    }

    fn set(&mut self, path: &str, value: &str) -> Result<()> {
        let (parent, key) = path.rsplit_once('.').unwrap_or(("", path));
        let indent = "  ".repeat(path.matches('.').count());
        let encoded = match value {
            "" => String::new(),
            KEY_REF => format!(" {KEY_REF}"),
            "true" if path == "stt.enabled" => " true".into(),
            _ => format!(" {}", json!(value)),
        };
        let line = format!("{indent}{key}:{encoded}\n");
        if let Some((i, old)) = self.fields.get(path) {
            if value.is_empty() && !old.is_empty() || !value.is_empty() && self.children(path) {
                return Err(INVALID);
            }
            self.lines[*i] = line;
        } else if parent.is_empty() {
            if self.lines.last().is_some_and(|line| !line.ends_with('\n')) {
                self.lines.push("\n".into());
            }
            self.lines.push(line);
        } else {
            let i = self.fields.get(parent).ok_or(INVALID)?.0;
            self.lines.insert(i + 1, line);
        }
        let next = self.lines.concat();
        if next.len() as u64 > MAX_CONFIG_BYTES {
            return Err(INVALID);
        }
        *self = Self::parse(&next, self.origin)?;
        Ok(())
    }

    fn wire(&mut self, path: &str, model: &str, url: &str) -> Result<()> {
        if !atom(model) {
            return Err(INVALID);
        }
        let field = if path == "model" { "default" } else { "model" };
        if !self.owned(path)
            && ([field, "provider", "base_url", "api_key"]
                .iter()
                .any(|key| {
                    self.get(&format!("{path}.{key}"))
                        .is_some_and(|v| !v.is_empty())
                })
                || path == AUDIO && self.get("stt.provider").is_some_and(|v| !v.is_empty()))
        {
            return Err(INVALID);
        }
        if let Some((root, _)) = path.split_once('.') {
            self.set(root, "")?;
        }
        self.set(path, "")?;
        self.set(&format!("{path}.api_key"), KEY_REF)?;
        self.set(&format!("{path}.base_url"), url)?;
        if path == AUDIO {
            self.set("stt.provider", "openai")?;
            self.set("stt.enabled", "true")?;
        } else {
            self.set(&format!("{path}.provider"), "custom")?;
        }
        self.set(&format!("{path}.{field}"), model)
    }
}

fn flag(v: &Value) -> Result<bool> {
    match v {
        Value::Null => Ok(false),
        Value::Bool(b) => Ok(*b),
        Value::String(s) if matches!(s.as_str(), "true" | "1" | "false" | "0") => {
            Ok(matches!(s.as_str(), "true" | "1"))
        }
        _ => Err(INVALID),
    }
}

fn selections(b: &Value) -> Result<BTreeMap<&str, &str>> {
    let mut roles = BTreeMap::new();
    if !b["selections"].is_null() {
        for selection in b["selections"].as_array().ok_or(INVALID)? {
            let role = string(&selection["role"]).ok_or(INVALID)?;
            let model = string(&selection["model"]).ok_or(INVALID)?;
            if !super::super::valid_id(role)
                || roles.insert(role, model).is_some()
                || roles.len() > MAX_ROLES
            {
                return Err(INVALID);
            }
        }
    }
    if roles.is_empty()
        && let Some(model) = string(&b["model"])
    {
        roles.insert("default", model);
    }
    let audio = &b["audio"];
    if !roles.contains_key("default") && !audio.is_object() {
        return Err("baseUrl and model are required");
    }
    Ok(roles)
}

fn apply(doc: &mut Document<'_>, b: &Value) -> Result<()> {
    let url = formats::versioned(doc.origin);
    let roles = selections(b)?;
    let audio = &b["audio"];
    for (role, model) in roles {
        let path = match role {
            "default" => "model".into(),
            "delegation" => "delegation".into(),
            _ => format!("auxiliary.{role}"),
        };
        doc.wire(&path, model, &url)?;
    }
    if !audio.is_null() {
        if audio.get("enabled").is_none_or(Value::is_null) {
            return Err(INVALID);
        }
        if flag(&audio["enabled"])? {
            let model = string(&audio["model"])
                .ok_or("audio.model is required when enabling audio transcription")?;
            doc.wire(AUDIO, model.trim(), &url)?;
        } else {
            doc.disable_audio()?;
        }
    }
    Ok(())
}

pub(super) fn saved_key(home: &Path, name: &str) -> Option<(String, String)> {
    if !super::super::valid_id(name) || !name.as_bytes()[0].is_ascii_alphanumeric()
        || (name != "default" && name.eq_ignore_ascii_case("default"))
    {
        return None;
    }
    let dir = store::Profile::open(home, &super::super::hermes_root(name), false).ok()?;
    let yaml = dir.load(YAML).ok()??;
    let raw = text(&yaml).ok()?;
    let doc = Document::parse(raw, "").ok()?;
    let base = doc.get("model.base_url")?;
    let url = url::Url::parse(base).ok()?;
    if !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || doc.get("model.provider") != Some("custom") || doc.get("model.api_key") != Some(KEY_REF)
    {
        return None;
    }
    let bytes = dir.load(ENV).ok()??;
    let env = text(&bytes).ok()?;
    let key = env.lines().find_map(|l| l.trim().strip_prefix("OPENAI_API_KEY="))?;
    update_env(env, key).ok()?;
    Some((base.to_owned(), key.to_owned()))
}

fn update_env(raw: &str, key: &str) -> Result<String> {
    if !atom(key) {
        return Err(INVALID);
    }
    let mut found = false;
    let mut out = String::new();
    for line in raw.split_inclusive('\n') {
        let body = line.trim();
        if !body.is_empty() && !body.starts_with('#') {
            let (name, value) = body.split_once('=').ok_or(INVALID)?;
            if !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                || name.is_empty()
                || value.contains(['\'', '"', '\\', '#'])
            {
                return Err(INVALID);
            }
            if name == "OPENAI_API_KEY" {
                if found {
                    return Err(INVALID);
                }
                found = true;
                out.push_str(&format!("OPENAI_API_KEY={key}\n"));
                continue;
            }
        }
        out.push_str(line);
    }
    if !found {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&format!("OPENAI_API_KEY={key}\n"));
    }
    Ok(out)
}

fn refresh(doc: &mut Document<'_>, name: &str, url: &str, model: Option<&str>) -> Result<Value> {
    let main = doc.get("model.default").filter(|m| !m.is_empty());
    let selected = if let Some(current) = main {
        if !doc.owned("model") {
            let provider = doc
                .get("model.provider")
                .filter(|s| super::super::valid_id(s))
                .unwrap_or("unknown");
            let reason = format!(
                "main model uses provider \"{provider}\" — configure this profile individually"
            );
            return Ok(json!({"profile":name,"status":"skipped","reason":reason}));
        }
        if !atom(current) {
            return Err(INVALID);
        }
        let selected = current.to_owned();
        // Only change endpoints; keep each profile's model choices and STT intact.
        let mut paths = Vec::new();
        for (key, (_, value)) in &doc.fields {
            let Some(path) = key.strip_suffix(".base_url") else {
                continue;
            };
            if value == url || !doc.owned(path) {
                continue;
            }
            if path == "model"
                || (path == "delegation" || auxiliary(path))
                    && doc
                        .get(&format!("{path}.model"))
                        .is_some_and(|v| !v.is_empty())
            {
                if paths.len() >= MAX_ROLES {
                    return Err(INVALID);
                }
                paths.push(key.clone());
            }
        }
        for path in paths {
            doc.set(&path, url)?;
        }
        selected
    } else if let Some(model) = model {
        doc.wire("model", model, url)?;
        model.to_owned()
    } else {
        return Ok(json!({"profile":name,"status":"skipped","reason":"no main model configured"}));
    };
    Ok(json!({"profile":name,"status":"updated","model":selected}))
}

fn auxiliary(path: &str) -> bool {
    path.strip_prefix("auxiliary.")
        .is_some_and(super::super::valid_id)
}

fn apply_all(home: &Path, b: &Value, origin: &str) -> Result<Value> {
    let model = selections(b)?.get("default").copied();
    if model.is_some_and(|m| !atom(m))
        || string(&b["apiKey"]).is_some_and(|k| !atom(k))
    {
        return Err(INVALID);
    }
    let audio = &b["audio"];
    if !audio.is_null() && !audio.is_object() {
        return Err(INVALID);
    }
    if flag(&audio["enabled"])? && string(&audio["model"]).is_none_or(|m| m.trim().is_empty()) {
        return Err("audio.model is required when enabling audio transcription");
    }
    let url = formats::versioned(origin);
    let root = home.join(".hermes");
    let mut names = vec![String::from("default")];
    if super::super::directory(&root).map_err(|_| FAILED)? {
        names.extend(super::super::names(&root.join("profiles"), true).map_err(|_| FAILED)?);
    }
    let mut results = Vec::new();
    let mut updated = 0_usize;
    for name in names {
        let result = save_profile(home, b, false, &name, Some((&url, model)), origin)
            .unwrap_or_else(|reason| json!({"profile":name,"status":"failed","reason":reason}));
        if result["status"] == "updated" {
            updated += 1;
        }
        results.push(result);
    }
    Ok(json!({
        "success": updated > 0, "bulk": true, "results": results, "updated": updated,
        "skipped": results.len() - updated,
        "message": format!("Updated endpoint on {updated} profile(s)")
    }))
}

pub(super) fn save(home: &Path, b: &Value, reset: bool, listener: SocketAddr) -> Result<Value> {
    let addr = crate::cli::dashboard_address(listener);
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err(INVALID);
    }
    let origin = format!("http://{addr}");
    if !reset {
        let base = formats::endpoint(&b["baseUrl"])?;
        // Accept the local alias as input only; persist the numeric listener address.
        if !gateway(base, &origin) && !gateway(base, &format!("http://localhost:{}", addr.port())) {
            return Err(INVALID);
        }
    }
    if !reset && flag(&b["applyToAll"])? {
        return apply_all(home, b, &origin);
    }
    let name = match &b["profile"] {
        Value::Null => "default",
        Value::String(s) if s.trim().is_empty() => "default",
        Value::String(s) => s.trim(),
        _ => return Err(INVALID),
    };
    save_profile(home, b, reset, name, None, &origin)
}

fn save_profile(
    home: &Path,
    b: &Value,
    reset: bool,
    name: &str,
    bulk: Option<(&str, Option<&str>)>,
    origin: &str,
) -> Result<Value> {
    let default = name == "default";
    if !super::super::valid_id(name)
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !default && name.eq_ignore_ascii_case("default")
    {
        return Err("Invalid Hermes profile");
    }
    let root = super::super::hermes_root(name);
    let dir = match store::Profile::open(home, &root, false) {
        Ok(dir) => Some(dir),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && default => None,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(MISSING),
        Err(_) => return Err(FAILED),
    };
    let load = |file: &str| {
        dir.as_ref()
            .map(|d| d.load(file))
            .transpose()
            .map(Option::flatten)
            .map_err(|_| FAILED)
    };
    let before = load(YAML)?;
    if reset && before.is_none() {
        return Ok(json!({"success":true,"profile":name,"message":"No config file to reset"}));
    }
    let mut doc = Document::parse(text(before.as_deref().unwrap_or_default())?, origin)?;
    let mut changes = Vec::new();
    let mut stage = |file: &str, before: Option<Vec<u8>>, after: String| -> Result<()> {
        if after.len() as u64 > MAX_CONFIG_BYTES {
            return Err(INVALID);
        }
        if before.as_deref().unwrap_or_default() != after.as_bytes() {
            changes.push(Change {
                path: file.into(),
                before,
                after: Some(after.into_bytes()),
            });
        }
        Ok(())
    };
    let response = if reset {
        doc.reset(name)?
    } else if let Some((url, model)) = bulk {
        let result = refresh(&mut doc, name, url, model)?;
        if result["status"] != "updated" {
            return Ok(result);
        }
        result
    } else {
        apply(&mut doc, b)?;
        let message = if default {
            "Hermes settings applied successfully!".into()
        } else {
            format!("Hermes settings applied to profile \"{name}\"!")
        };
        let profile_dir = home.join(root.replace('/', std::path::MAIN_SEPARATOR_STR));
        json!({
            "success": true,
            "message": message,
            "profile": {"name": name, "dir": profile_dir, "isDefault": default},
            "stt9Router": doc.owned(AUDIO),
            "configPath": profile_dir.join(YAML)
        })
    };
    let yaml = doc.lines.concat();
    Document::parse(&yaml, origin)?;
    stage(YAML, before, yaml)?;
    if !reset && let Some(key) = string(&b["apiKey"]) {
        let mut wired = false;
        for (path, (_, value)) in &doc.fields {
            if value.contains("OPENAI_API_KEY") {
                let owner = path.strip_suffix(".api_key").ok_or(INVALID)?;
                if !doc.owned(owner)
                    || !matches!(owner, "model" | "delegation" | AUDIO) && !auxiliary(owner)
                {
                    return Err(INVALID);
                }
                wired = true;
            }
        }
        if !wired {
            return Err(INVALID);
        }
        let env = load(ENV)?;
        let updated = update_env(text(env.as_deref().unwrap_or_default())?, key)?;
        stage(ENV, env, updated)?;
    }
    if !changes.is_empty() {
        let dir = match dir {
            Some(dir) => dir,
            None => store::Profile::open(home, &root, true).map_err(|_| FAILED)?,
        };
        dir.commit(changes).map_err(|_| FAILED)?;
    }
    Ok(response)
}
