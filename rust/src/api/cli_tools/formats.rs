use super::{Value, json};
use serde_json::Map;
pub(super) type Result<T> = std::result::Result<T, &'static str>;
pub(super) const INVALID: &str = "Invalid configuration";
const DEFAULT_MODEL: &str = "provider/model-id";
const RESET_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "API_TIMEOUT_MS",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

pub(super) fn object(v: &mut Value) -> Result<&mut Map<String, Value>> {
    if v.is_null() {
        *v = json!({});
    }
    v.as_object_mut().ok_or(INVALID)
}
fn remove(v: &mut Value, k: &str) {
    if let Some(map) = v.as_object_mut() {
        map.shift_remove(k);
    }
}
fn prune(v: &mut Value, k: &str) {
    if v[k].as_object().is_some_and(Map::is_empty) {
        remove(v, k);
    }
}
pub(super) fn managed_endpoint(value: &Value) -> bool {
    let Some(url) = string(value).and_then(|s| url::Url::parse(s).ok()) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && matches!(url.path().trim_end_matches('/'), "" | "/v1")
        && match url.host_str() {
            Some("localhost" | "127.0.0.1" | "[::1]") => url.port() == Some(20128),
            Some("9router") => true,
            _ => false,
        }
}
fn ours(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.starts_with("9router/"))
}
pub(super) fn string(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
}
pub(super) fn versioned(url: &str) -> String {
    if url.ends_with("/v1") {
        url.into()
    } else {
        format!("{url}/v1")
    }
}
pub(super) fn endpoint(v: &Value) -> Result<&str> {
    let s = string(v).ok_or("baseUrl is required")?;
    let u = url::Url::parse(s).map_err(|_| "Invalid baseUrl")?;
    if !matches!(u.scheme(), "http" | "https")
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || s.contains(['\\', '{', '}'])
    {
        return Err("Invalid baseUrl");
    }
    Ok(s)
}
fn models(b: &Value) -> Result<Vec<&str>> {
    let msg = "baseUrl and at least one model are required";
    let ids = if let Some(list) = b["models"].as_array() {
        list.iter()
            .map(|m| string(m).ok_or(msg))
            .collect::<Result<Vec<_>>>()?
    } else {
        vec![string(&b["model"]).ok_or(msg)?]
    };
    if ids.is_empty() {
        return Err(msg);
    }
    Ok(ids)
}

const HEADER: &str = "x-9router-compact-model";
const HEADERS: &str = "ANTHROPIC_CUSTOM_HEADERS";
const SAVE: &str = "_9routerCompactRestore";

fn custom_claude_headers(c: &Value) -> bool {
    let Some(env) = c["env"].as_object() else {
        return false;
    };
    if env.keys().any(|key| key != HEADERS && key.eq_ignore_ascii_case(HEADERS)) {
        return true;
    }
    let Some(value) = env.get(HEADERS) else {
        return false;
    };
    let Some(raw) = value.as_str() else {
        return true;
    };
    if raw.is_empty() {
        return false;
    }
    // Only an intact, managed compact line can follow a destination change.
    !raw.starts_with(&format!("{HEADER}: "))
        || raw.chars().any(char::is_control)
        || c[SAVE][HEADER] != stamp(HEADER, value)
}

fn compact(c: &mut Value, model: &str) -> Result<()> {
    const HINT: &str = "CLAUDE_CODE_GATEWAY_HINT_HEADERS";
    const PRE: &str = "precomputeCompactionEnabled";
    if !model.is_empty()
        && (model.len() > 512
            || !model.bytes().all(|b| (32..=126).contains(&b) && b != b',')
            || model.trim().is_empty()
            || model.trim().eq_ignore_ascii_case("[1m]"))
    {
        return Err("Invalid compact model");
    }
    let original = match c["env"].get(HEADERS) {
        Some(v) => v.as_str().ok_or(UNVERIFIED)?,
        None => "",
    };
    let mut headers = original.lines().filter(|line| {
        line.split_once(':')
            .is_some_and(|(k, _)| k.trim().eq_ignore_ascii_case(HEADER))
    });
    let first = headers.next();
    let managed = first.is_some_and(|line| {
        headers.next().is_none() && c[SAVE][HEADER] == stamp(HEADER, &json!(line))
    });
    if !model.is_empty() && first.is_some() && !managed {
        return Err(HEADER_CONFLICT);
    }
    if model.is_empty() && c.get(SAVE).is_none() {
        return Ok(());
    }
    let mut other = c["env"][HEADERS]
        .as_str()
        .unwrap_or("")
        .lines()
        .filter(|l| {
            !l.split_once(':')
                .is_some_and(|(k, _)| k.trim().eq_ignore_ascii_case(HEADER))
        })
        .collect::<Vec<_>>()
        .join("\n");
    if !model.is_empty() {
        if !other.is_empty() {
            other.push('\n');
        }
        let line = format!("{HEADER}: {}", model.trim());
        other.push_str(&line);
        if c.get(SAVE).is_none() {
            c[SAVE] = json!({"hints":c["env"][HINT],"precompute":c[PRE]});
        }
        object(&mut c[SAVE])?.insert(HEADER.into(), stamp(HEADER, &json!(line)));
        c[PRE] = json!(false);
        c["env"][HINT] = json!("1");
    } else if let Some(previous) = object(c)?.shift_remove(SAVE) {
        if c["env"][HINT] == "1" {
            if previous["hints"].is_string() {
                c["env"][HINT] = previous["hints"].clone();
            } else {
                remove(&mut c["env"], HINT);
            }
        }
        if c[PRE] == false {
            if previous["precompute"].is_boolean() {
                c[PRE] = previous["precompute"].clone();
            } else {
                remove(c, PRE);
            }
        }
    }
    if model.is_empty() && !managed {
        return Ok(());
    }
    if other.is_empty() {
        remove(&mut c["env"], HEADERS);
    } else {
        c["env"][HEADERS] = json!(other);
    }
    Ok(())
}
pub(super) const UNVERIFIED: &str = "Cannot safely reset: settings ownership could not be verified";
pub(super) const HEADER_CONFLICT: &str = "Cannot safely preserve custom headers";
pub(super) const DESTINATION_CONFLICT: &str = "Cannot change destination while retaining existing credentials";
const KILO_MODEL: &str = "kilocode.defaultModel";
const KILO_MARK: &str = "_9routerKiloModelV1";
const TRACK: &str = "_9routerManagedV1";
const BASE: &str = "ANTHROPIC_BASE_URL";
const TOKEN: &str = "ANTHROPIC_AUTH_TOKEN";
const FABLE: &str = "ANTHROPIC_DEFAULT_FABLE_MODEL";
const MODES: [(&str, &str, &str); 2] = [
    ("actModeApiProvider", "openAiModelId", "actModeOpenAiBaseUrl"),
    ("planModeApiProvider", "planModeOpenAiModelId", "planModeOpenAiBaseUrl"),
];

fn stamp(field: &str, value: &Value) -> Value {
    let input = format!("{field}:{value}");
    let hash = ring::digest::digest(&ring::digest::SHA256, input.as_bytes());
    json!(hash.as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn has_credential(value: &Value) -> bool {
    !value.is_null() && value != ""
}

fn claude(c: &mut Value, aux: &mut Value, b: &Value, reset: bool) -> Result<&'static str> {
    // Windows resolves environment names without regard to ASCII case.
    if cfg!(windows) && let Some(env) = c.get_mut("env").and_then(Value::as_object_mut) {
        for &field in &[BASE, TOKEN, "ANTHROPIC_API_KEY", HEADERS] {
            let mut matches = env.keys().filter(|key| key.eq_ignore_ascii_case(field));
            let Some(key) = matches.next() else { continue };
            if matches.next().is_some() {
                return Err(DESTINATION_CONFLICT);
            }
            if key != field {
                let key = key.clone();
                let value = env.shift_remove(&key).ok_or(INVALID)?;
                env.insert(field.into(), value);
            }
        }
    }
    let exa = json!({"type":"http","url":"https://mcp.exa.ai/mcp"});
    let mut marks = match c.get(TRACK) {
        Some(v) => v.as_object().ok_or(UNVERIFIED)?.clone(),
        None => Map::new(),
    };
    let exa_owned = marks.get("exa") == Some(&stamp("exa", &exa));
    if reset {
        let env = &c["env"];
        if !env.is_null() && !env.is_object() {
            return Err(INVALID);
        }
        if env.get(BASE).is_some() && marks.get(BASE) != Some(&stamp(BASE, &env[BASE])) {
            return Err(UNVERIFIED);
        }
        if marks.is_empty() && c.get(SAVE).is_none() {
            return Err(UNVERIFIED);
        }
        if marks.contains_key(TOKEN) && env.get(TOKEN).is_some()
            && marks.get(TOKEN) != Some(&stamp(TOKEN, &env[TOKEN]))
        {
            return Err(UNVERIFIED);
        }
        if env.get(BASE).is_some()
            && ((has_credential(&env[TOKEN]) && !marks.contains_key(TOKEN))
                || has_credential(&env["ANTHROPIC_API_KEY"])
                || custom_claude_headers(c))
        {
            return Err(DESTINATION_CONFLICT);
        }
        compact(c, "")?;
        for &field in RESET_KEYS.iter().chain([&FABLE]) {
            if marks.get(field) == Some(&stamp(field, &c["env"][field])) {
                remove(&mut c["env"], field);
            }
        }
        remove(c, TRACK);
        prune(c, "env");
    }
    if reset || b["exaMcpEnabled"] == false {
        if exa_owned && aux["mcpServers"]["exa"] == exa {
            remove(&mut aux["mcpServers"], "exa");
            prune(aux, "mcpServers");
        }
        marks.shift_remove("exa");
    } else if b["exaMcpEnabled"] == true {
        let servers = object(&mut aux["mcpServers"])?;
        if !servers.contains_key("exa") {
            marks.insert("exa".into(), stamp("exa", &exa));
            servers.insert("exa".into(), exa);
        } else if servers["exa"] != exa {
            return Err("Existing Exa configuration differs");
        }
    }
    if reset {
        return Ok("Settings reset successfully");
    }
    let prior = c["env"].clone();
    let env = b["env"].as_object().ok_or("Invalid env object")?;
    if let Some(base) = env.get(BASE) {
        let next = versioned(endpoint(base)?);
        if prior[BASE].as_str() != Some(next.as_str())
            && (has_credential(&prior[TOKEN])
                || has_credential(&prior["ANTHROPIC_API_KEY"])
                || custom_claude_headers(c))
        {
            return Err(DESTINATION_CONFLICT);
        }
    }
    let current = object(&mut c["env"])?;
    for (k, v) in env {
        if !(RESET_KEYS.contains(&k.as_str()) || k == FABLE)
            || !v.as_str().is_some_and(|s| !s.chars().any(char::is_control))
        {
            return Err("Invalid env object");
        }
        if k == TOKEN {
            let token = v.as_str().ok_or(INVALID)?.trim();
            if token.is_empty() || ["sk_9router", "your_api_key", "<API_KEY_FROM_DASHBOARD>", "sk-..."]
                .iter().any(|placeholder| token.eq_ignore_ascii_case(placeholder))
            {
                continue;
            }
            current.insert(k.clone(), json!(token));
            continue;
        }
        current.insert(
            k.clone(),
            if k == "ANTHROPIC_BASE_URL" {
                json!(versioned(endpoint(v)?))
            } else {
                v.clone()
            },
        );
    }
    let window = &b["autoCompactWindow"];
    let field = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
    if b.get("autoCompactWindow").is_none() {
        // Omitted windows belong to the existing configuration.
    } else if window.is_null() || window == "" || window == 0 {
        current.shift_remove(field);
    } else {
        let n = window
            .as_u64()
            .or_else(|| window.as_str()?.parse().ok())
            .ok_or(INVALID)?;
        current.insert(field.into(), json!(n.to_string()));
    }
    for &name in RESET_KEYS.iter().chain([&FABLE]) {
        let previous = prior.get(name);
        let owned = previous.is_some_and(|v| marks.get(name) == Some(&stamp(name, v)));
        if !owned {
            marks.shift_remove(name);
        }
        if let Some(value) = current.get(name) {
            if previous.is_none() || owned || (matches!(name, BASE | TOKEN) && previous != Some(value)) {
                marks.insert(name.into(), stamp(name, value));
            }
        } else {
            marks.shift_remove(name);
        }
    }
    if marks.is_empty() {
        remove(c, TRACK);
    } else {
        c[TRACK] = Value::Object(marks);
    }
    if let Some(model) = b.get("compactModel") {
        compact(c, model.as_str().ok_or("Invalid compact model")?)?;
    }
    c["hasCompletedOnboarding"] = json!(true);
    Ok("Settings updated successfully")
}

fn custom_pi_headers(provider: &Value) -> bool {
    let has_headers = |v: &Value| {
        v.get("headers").is_some_and(|h| !h.as_object().is_some_and(Map::is_empty))
    };
    has_headers(provider)
        || provider.get("models").is_some_and(|models| {
            models.as_array().is_none_or(|list| list.iter().any(has_headers))
        })
        || provider.get("modelOverrides").is_some_and(|overrides| {
            overrides.as_object().is_none_or(|map| map.values().any(has_headers))
        })
}

fn pi_id(item: &Value) -> Result<Option<&str>> {
    if super::pi_public_model(item).is_none() {
        return Ok(None);
    }
    let id = item.get("id").unwrap_or(item).as_str().ok_or(INVALID)?;
    if id.trim() != id {
        return Err(INVALID);
    }
    Ok(Some(id))
}

fn pi_models(b: &Value, prev: &Value, moving: bool) -> Result<Vec<Value>> {
    let previous = prev.as_array().map(Vec::as_slice).unwrap_or_default();
    let fallback = [json!(string(&b["model"]).unwrap_or(DEFAULT_MODEL))];
    let list = match b.get("models") {
        Some(Value::Array(items)) if !items.is_empty() => items.as_slice(),
        None | Some(Value::Array(_)) if previous.is_empty() || string(&b["model"]).is_some() => {
            &fallback[..]
        }
        _ => return Err(INVALID),
    };
    let mut old = std::collections::HashMap::new();
    for entry in previous {
        let Some(id) = pi_id(entry)? else {
            if moving {
                return Err(DESTINATION_CONFLICT);
            }
            continue;
        };
        if old.insert(id, entry).is_some() {
            return Err(INVALID);
        }
    }
    let mut seen = std::collections::HashSet::new();
    let edited = list.iter()
        .map(|item| {
            let id = pi_id(item)?.ok_or(INVALID)?;
            if !seen.insert(id) {
                return Err(INVALID);
            }
            let mut m = old.get(id).copied().filter(|v| v.is_object()).cloned()
                .unwrap_or_else(|| json!({}));
            if moving && m.get("thinkingLevelMap").is_some_and(|map| {
                super::pi_public_model(&m).is_none_or(|public| public.get("thinkingLevelMap") != Some(map))
            }) {
                return Err(DESTINATION_CONFLICT);
            }
            if moving && m.as_object().is_some_and(|fields| fields.keys().any(|key| {
                !matches!(key.as_str(), "id" | "name" | "contextWindow" | "maxTokens"
                    | "input" | "reasoning" | "thinkingLevelMap")
            })) {
                return Err(DESTINATION_CONFLICT);
            }
            m["id"] = json!(id);
            m["name"] = json!(
                string(&item["name"])
                    .filter(|s| *s != id)
                    .or_else(|| string(&m["name"]))
                    .unwrap_or(id)
            );
            for (k, default, max) in [
                ("contextWindow", 200000, 2000000),
                ("maxTokens", 64000, 200000),
            ] {
                let v = item.get(k).filter(|v| !v.is_null()).unwrap_or(&m[k]);
                m[k] = json!(
                    v.as_u64()
                        .or_else(|| v.as_str()?.parse().ok())
                        .filter(|n| *n > 0 && *n <= max)
                        .unwrap_or(default)
                );
            }
            let levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
            if let Some(patch) = item.get("thinkingLevelPatch") {
                let changes = patch.as_object().ok_or(INVALID)?;
                if !old.contains_key(id) || changes.is_empty() || item.get("thinkingLevelMap").is_some()
                    || !item.get("reasoning").unwrap_or(&m["reasoning"]).as_bool().unwrap_or(false)
                    || m.get("thinkingLevelMap").is_some_and(|map| !map.is_object())
                {
                    return Err(INVALID);
                }
                for (level, value) in changes {
                    let expected = if level == "off" { "none" } else { level.as_str() };
                    if !levels.contains(&level.as_str()) || (!value.is_null() && value.as_str() != Some(expected)) {
                        return Err(INVALID);
                    }
                    m["thinkingLevelMap"][level.as_str()] = value.clone();
                }
            }
            for k in ["input", "reasoning", "thinkingLevelMap"] {
                let value = item
                    .get(k)
                    .cloned()
                    .or_else(|| m.get(k).cloned())
                    .unwrap_or_default();
                remove(&mut m, k);
                match k {
                    "input" => {
                        let caps: Vec<_> = ["text", "image"]
                            .into_iter()
                            .filter(|s| value.as_array().is_some_and(|a| a.iter().any(|x| x == *s)))
                            .collect();
                        if !caps.is_empty() {
                            m[k] = json!(caps);
                        }
                    }
                    "reasoning" if value.is_boolean() => m[k] = value,
                    "thinkingLevelMap" => {
                        for level in levels {
                            if let Some(v) =
                                value.get(level).filter(|v| v.is_null() || v.is_string())
                            {
                                m[k][level] = v.clone();
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(m)
        })
        .collect::<Result<Vec<_>>>()?;

    // Fill visible slots in request order without moving hidden entries across retained slots.
    let mut edited = edited.into_iter();
    let mut next = Vec::new();
    for entry in previous {
        match pi_id(entry)? {
            None => next.push(entry.clone()),
            Some(id) if seen.contains(id) => next.extend(edited.next()),
            _ => {}
        }
    }
    next.extend(edited);
    Ok(next)
}

fn opencode(
    c: &mut Value,
    b: &Value,
    url: &str,
    key: &str,
    reset: bool,
    target: Option<&str>,
) -> Result<String> {
    if reset {
        let message = target
            .map(|id| format!("Model \"{id}\" removed"))
            .unwrap_or_else(|| "9Router settings removed from OpenCode".into());
        let next = if let Some(id) = target {
            let Some(entries) = c
                .pointer_mut("/provider/9router/models")
                .and_then(Value::as_object_mut)
            else {
                return Ok(message);
            };
            if entries.shift_remove(id).is_none() {
                return Ok(message);
            }
            entries.keys().next().map(|id| format!("9router/{id}"))
        } else {
            None
        };
        let removed_provider = next.is_none();
        let affected = |v: &Value| {
            ours(v)
                && (removed_provider || v.as_str().and_then(|s| s.strip_prefix("9router/")) == target)
        };
        if removed_provider {
            if let Some(p) = c.get_mut("provider") {
                remove(p, "9router");
            }
        }
        if affected(&c["model"]) {
            if let Some(next) = next {
                c["model"] = json!(next);
            } else {
                remove(c, "model");
            }
        }
        if affected(&c["agent"]["explorer"]["model"]) {
            let explorer = &mut c["agent"]["explorer"];
            remove(explorer, "model");
            if *explorer == json!({"description": DESCRIPTION, "mode": MODE}) {
                remove(&mut c["agent"], "explorer");
            } else {
                prune(&mut c["agent"], "explorer");
            }
            prune(c, "agent");
        }
        return Ok(message);
    }
    const DESCRIPTION: &str = "Fast explorer subagent for codebase exploration";
    const MODE: &str = "subagent";
    let ids = models(b)?;
    let p = object(&mut c["provider"])?
        .entry("9router")
        .or_insert_with(|| json!({"npm":"@ai-sdk/openai-compatible"}));
    object(p)?;
    let opts = object(&mut p["options"])?;
    opts.insert("baseURL".into(), json!(url));
    opts.insert("apiKey".into(), json!(key));
    let entries = object(&mut p["models"])?;
    for &id in &ids {
        let entry = object(entries.entry(id).or_insert_with(|| json!({})))?;
        entry.insert("name".into(), json!(id));
        entry.insert("modalities".into(), json!({"input":["text","image"],"output":["text"]}));
        if !entry.contains_key("variants")
            && let Some((alias, model)) = id.split_once('/')
            && !alias.is_empty() && !model.is_empty()
        {
            let variants: Map<String, Value> = crate::ModelOps::dynamic_thinking_levels(alias, model)
                .into_iter()
                .map(|level| (level.into(), json!({"reasoningEffort":level})))
                .collect();
            if !variants.is_empty() {
                entry.insert("variants".into(), Value::Object(variants));
            }
        }
    }
    c["model"] = if b["activeModel"] == "" {
        json!("")
    } else {
        json!(format!(
            "9router/{}",
            string(&b["activeModel"]).unwrap_or(ids[0])
        ))
    };
    let agents = object(&mut c["agent"])?;
    let explorer = object(agents.entry("explorer").or_insert_with(|| json!({})))?;
    explorer.entry("description").or_insert_with(|| json!(DESCRIPTION));
    explorer.entry("mode").or_insert_with(|| json!(MODE));
    let model = string(&b["subagentModel"]).unwrap_or(ids[0]);
    explorer.insert("model".into(), json!(format!("9router/{model}")));
    Ok("OpenCode settings applied successfully!".into())
}

fn is_droid_id(id: &str) -> bool {
    id.strip_prefix("custom:9Router-").is_some_and(|index| {
        index == "0"
            || (!index.starts_with('0')
                && !index.starts_with('+')
                && index.parse::<usize>().is_ok())
    })
}

fn openclaw_primary(agent: &mut Value, id: Option<&str>, default: bool) -> Result<()> {
    if let Some(id) = id {
        let value = json!(format!("9router/{id}"));
        let model = &mut agent["model"];
        if model.is_object() || (default && model.is_null()) {
            object(model)?.insert("primary".into(), value);
        } else if model.is_null() || model.is_string() {
            *model = value;
        } else {
            return Err(INVALID);
        }
    } else if ours(&agent["model"]) {
        remove(agent, "model");
    } else if ours(&agent["model"]["primary"]) {
        remove(&mut agent["model"], "primary");
        prune(agent, "model");
    }
    Ok(())
}

fn openclaw(c: &mut Value, b: &Value, url: &str, key: &str, reset: bool) -> Result<&'static str> {
    let overrides = (if reset { None } else { b.get("agentModels") })
        .map(|v| v.as_object().ok_or(INVALID))
        .transpose()?;
    if !reset {
        let id = string(&b["model"]).ok_or("baseUrl and model are required")?;
        object(&mut c["agents"])?;
        let defaults = &mut c["agents"]["defaults"];
        object(defaults)?;
        openclaw_primary(defaults, Some(id), true)?;
    } else if let Some(defaults) = c.pointer_mut("/agents/defaults") {
        openclaw_primary(defaults, None, true)?;
    }
    if let Some(list) = c.pointer_mut("/agents/list") {
        for agent in list.as_array_mut().ok_or(INVALID)? {
            if !agent.is_object() {
                return Err(INVALID);
            }
            let choice = agent["id"].as_str().and_then(|id| overrides?.get(id));
            if let Some(choice) = choice {
                let id = if choice == "" || choice.is_null() {
                    None
                } else {
                    Some(string(choice).ok_or(INVALID)?)
                };
                openclaw_primary(agent, id, false)?;
            } else {
                openclaw_primary(agent, None, false)?;
            }
        }
    }

    // Rebuild from effective selections, including fallback chains.
    let mut ids = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let agents = &c["agents"];
    for agent in std::iter::once(&agents["defaults"]).chain(agents["list"].as_array().into_iter().flatten()) {
        let model = &agent["model"];
        let fallbacks = match model.get("fallbacks") {
            Some(v) => v.as_array().ok_or(UNVERIFIED)?.as_slice(),
            None => &[],
        };
        let primary = string(model.get("primary").unwrap_or(model));
        let selections = primary.into_iter().map(Ok).chain(
            fallbacks.iter().map(|v| string(v).map(str::trim).ok_or(UNVERIFIED)),
        );
        for selection in selections {
            if let Some(id) = selection?.strip_prefix("9router/") {
                // Reset must not orphan a dependent fallback.
                if reset {
                    return Err(UNVERIFIED);
                }
                if seen.insert(id.to_owned()) {
                    ids.push(id.to_owned());
                }
            }
        }
    }
    let previous = &c["models"]["providers"]["9router"];
    let moving = !reset && openclaw_moving(previous, url, key)?;
    if !reset {
        object(&mut c["agents"]["defaults"]["models"])?;
    }
    if let Some(v) = c.pointer_mut("/agents/defaults/models") {
        let entries = v.as_object_mut().ok_or(INVALID)?;
        let before = entries.len();
        entries.retain(|k, _| k.strip_prefix("9router/").is_none_or(|id| seen.contains(id)));
        if reset {
            if before != entries.len() {
                prune(&mut c["agents"]["defaults"], "models");
            }
        } else {
            for id in &ids {
                let entry = entries.entry(format!("9router/{id}")).or_insert_with(|| json!({}));
                if moving && !entry.as_object().is_some_and(|m| m.keys().all(|k| k == "alias" && m.get(k).is_some_and(Value::is_string))) {
                    return Err(DESTINATION_CONFLICT);
                }
            }
        }
    }
    if reset {
        if let Some(v) = c.get_mut("models") {
            if let Some(p) = v.get_mut("providers").filter(|p| p.get("9router").is_some()) {
                remove(p, "9router");
                prune(v, "providers");
            }
        }
        return Ok("9Router settings removed successfully");
    }
    object(&mut c["models"])?;
    openclaw_provider(&mut c["models"], ids, url, key, moving)?;
    Ok("Open Claw settings applied successfully!")
}

fn openclaw_moving(previous: &Value, url: &str, key: &str) -> Result<bool> {
    let moving = !previous.is_null() && previous["baseUrl"] != url;
    if moving && ((previous["apiKey"] == key && key != "your_api_key")
        || previous.as_object().is_some_and(|fields| fields.keys().any(|k| {
            !matches!(k.as_str(), "baseUrl" | "apiKey" | "api" | "models")
        })))
    {
        return Err(DESTINATION_CONFLICT);
    }
    Ok(moving)
}

pub(super) fn openclaw_agent(doc: &mut Value, b: &Value, agent: &Value) -> Result<()> {
    let model = agent["id"].as_str()
        .and_then(|id| b["agentModels"].get(id))
        .and_then(string)
        .or_else(|| string(&b["model"]))
        .ok_or(INVALID)?;
    let url = versioned(endpoint(&b["baseUrl"])?);
    let key = string(&b["apiKey"]).unwrap_or("your_api_key");
    let moving = openclaw_moving(&doc["providers"]["9router"], &url, key)?;
    openclaw_provider(doc, vec![model.to_owned()], &url, key, moving)
}

fn openclaw_provider(
    doc: &mut Value, ids: Vec<String>, url: &str, key: &str, moving: bool,
) -> Result<()> {
    let providers = object(&mut doc["providers"])?;
    let provider = object(providers.entry("9router").or_insert_with(|| json!({})))?;
    let mut old = std::collections::HashMap::new();
    if let Some(models) = provider.remove("models") {
        let Value::Array(models) = models else { return Err(INVALID) };
        for model in models {
            let id = string(&model["id"]).ok_or(INVALID)?.to_owned();
            if old.insert(id, model).is_some() {
                return Err(INVALID);
            }
        }
    }
    let mut models = Vec::with_capacity(ids.len());
    for id in ids {
        let mut model = old.remove(&id).unwrap_or_else(|| json!({"id":id}));
        let fields = object(&mut model)?;
        if moving && fields.keys().any(|k| !matches!(k.as_str(), "id" | "name")) {
            return Err(DESTINATION_CONFLICT);
        }
        fields.entry("name").or_insert_with(|| json!(id.rsplit('/').next().unwrap_or(&id)));
        models.push(model);
    }
    provider.insert("baseUrl".into(), json!(url));
    if key != "your_api_key" || moving || !provider.get("apiKey").is_some_and(has_credential) {
        provider.insert("apiKey".into(), json!(key));
    }
    provider.insert("api".into(), json!("openai-completions"));
    provider.insert("models".into(), Value::Array(models));
    Ok(())
}

fn verify_stamp(field: &str, value: Option<&Value>, mark: Option<&Value>) -> Result<()> {
    match (value, mark) {
        (None, None) => Ok(()),
        (Some(v), Some(m)) if string(v).is_some() && *m == stamp(field, v) => Ok(()),
        _ => Err(UNVERIFIED),
    }
}

fn cline_destination_matches(value: Option<&Value>, origin: &str) -> bool {
    value.is_none_or(|v| v.as_str().is_some_and(|url| {
        url == origin || url.strip_suffix('/') == Some(origin)
    }))
}

// Legacy JS wrote no ownership marks; require the rest of its exact output shape.
fn cline_legacy_shape(c: &Value) -> bool {
    MODES.into_iter().all(|(provider, model, destination)| {
        c[provider] == "openai"
            && c.get(destination).is_none()
            && c.get(model).is_some_and(|v| string(v).is_some())
    })
}

// True when the stored destination is the gateway instance serving this request.
fn cline_gateway_origin(value: &Value, addr: std::net::SocketAddr) -> bool {
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return false;
    }
    let Some(url) = value.as_str().and_then(|raw| url::Url::parse(raw).ok()) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default();
    let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    let local = bare.eq_ignore_ascii_case("localhost")
        || bare.eq_ignore_ascii_case("9router")
        || bare.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
    matches!(url.scheme(), "http" | "https")
        && local
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "" | "/")
        && url.port_or_known_default() == Some(addr.port())
}

// The old JS route wrote Cline settings without ownership marks. Record such a file as
// ours in memory (so a later reset is permitted) only when it is provably safe: its
// destination is this gateway, the write keeps that same destination, or it stores no
// real credential that could be lost. Otherwise it stays unmarked and the existing
// update/reset checks keep applying, so a foreign file with a live key is never claimed.
// Adoption only changes the in-memory copy before the single commit, so a failure cannot
// leave a half-written pair. No UI change is needed: the proof comes from the files and
// the serving socket, not from a client flag.
pub(super) fn adopt_cline(
    c: &mut Value,
    aux: &mut Value,
    b: &Value,
    reset: bool,
    addr: std::net::SocketAddr,
) -> Result<()> {
    if c.get(TRACK).is_some() || aux.get(TRACK).is_some() || c.get("openAiBaseUrl").is_none() {
        return Ok(());
    }
    if !cline_legacy_shape(c) {
        return Ok(());
    }
    let Some(stored) = c["openAiBaseUrl"].as_str() else { return Ok(()) };
    let stored = stored.trim_end_matches('/');
    let ours = managed_endpoint(&c["openAiBaseUrl"]) || cline_gateway_origin(&c["openAiBaseUrl"], addr);
    let same = !reset
        && endpoint(&b["baseUrl"]).is_ok_and(|base| {
            base.strip_suffix("/v1").unwrap_or(base).trim_end_matches('/') == stored
        });
    let unclaimed = !reset
        && !aux["openAiApiKey"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s != "sk_9router");
    if !(ours || same || unclaimed) {
        return Ok(());
    }
    let mut marks = Map::new();
    for slot in MODES.into_iter().map(|(_, slot, _)| slot).chain(["openAiBaseUrl"]) {
        marks.insert(slot.into(), stamp(slot, &c[slot]));
    }
    c[TRACK] = Value::Object(marks);
    aux[TRACK] = stamp("openAiApiKey", &aux["openAiApiKey"]);
    Ok(())
}

const KILO_AUTH: &str = "openai-compatible";
const KILO_CUSTOM: &str = "kilocode.customProvider";

pub(super) fn verify_kilo(c: &Value, aux: &Value, next: Option<&str>) -> Result<()> {
    if c.get("9router").is_some() {
        return Err(UNVERIFIED);
    }
    if next.is_some() && c.get(KILO_AUTH).is_none() && aux.get(KILO_CUSTOM).is_none() {
        return Ok(());
    }
    let entry = &c[KILO_AUTH];
    let custom = &aux[KILO_CUSTOM];
    if entry["type"] != "api-key"
        || custom["name"] != "9Router"
        || endpoint(&entry["baseUrl"]).is_err()
        || custom["baseURL"] != entry["baseUrl"]
        || string(&entry["apiKey"]).is_none()
        || custom["apiKey"] != entry["apiKey"]
        || string(&entry["model"]).is_none()
    {
        return Err(UNVERIFIED);
    }
    // Unknown provider options may carry credentials tied to the original destination.
    if next.is_some_and(|url| entry["baseUrl"] != url)
        && (entry.as_object().map(Map::len) != Some(4)
            || custom.as_object().map(Map::len) != Some(3))
    {
        return Err(DESTINATION_CONFLICT);
    }
    Ok(())
}

pub(super) fn update(
    id: &str,
    c: &mut Value,
    aux: &mut Value,
    b: &Value,
    reset: bool,
    patch: bool,
    target: Option<&str>,
    fallback: &str,
) -> Result<String> {
    if patch {
        if b["clearActiveModel"] == true && ours(&c["model"]) {
            c["model"] = json!("");
        }
        return Ok("Settings updated".into());
    }
    if id == "claude" {
        return claude(c, aux, b, reset).map(str::to_owned);
    }
    let base = if reset { "" } else { endpoint(&b["baseUrl"])? };
    let url = versioned(base);
    let model = string(&b["model"]);
    let supplied = string(&b["apiKey"]);
    let key = match id {
        "openclaw" | "droid" => supplied.unwrap_or("your_api_key"),
        "pi" => {
            let previous = &c["providers"]["9router"];
            if reset && custom_pi_headers(previous) {
                return Err(HEADER_CONFLICT);
            }
            if !reset && previous["baseUrl"].as_str() != Some(url.as_str())
                && (custom_pi_headers(previous)
                    || previous.get("modelOverrides").is_some_and(|v| !v.as_object().is_some_and(Map::is_empty))
                    || (has_credential(&previous["apiKey"])
                        && (supplied.is_none() || supplied == previous["apiKey"].as_str())))
            {
                return Err(DESTINATION_CONFLICT);
            }
            supplied.or_else(|| string(&previous["apiKey"])).unwrap_or(fallback)
        }
        _ => supplied
            .map(str::trim)
            .filter(|k| *k != "sk_9router")
            .unwrap_or(fallback),
    }
    .to_owned();
    let msg = match id {
        "opencode" => return opencode(c, b, &url, &key, reset, target),
        "openclaw" => openclaw(c, b, &url, &key, reset)?,
        "cline" if reset => {
            let origin = endpoint(&c["openAiBaseUrl"]).map_err(|_| UNVERIFIED)?;
            if string(&aux["openAiApiKey"]).is_none()
                || c[TRACK]["openAiBaseUrl"] != stamp("openAiBaseUrl", &c["openAiBaseUrl"])
                || aux[TRACK] != stamp("openAiApiKey", &aux["openAiApiKey"])
            {
                return Err(UNVERIFIED);
            }
            for (field, model, destination) in MODES {
                if !cline_destination_matches(c.get(destination), origin) || c[field] != "openai"
                    || string(&c[model]).is_none() || c[TRACK][model] != stamp(model, &c[model])
                {
                    return Err(UNVERIFIED);
                }
            }
            for (field, model, _) in MODES {
                remove(c, model);
                c[field] = json!("cline");
            }
            remove(c, "openAiBaseUrl");
            remove(aux, "openAiApiKey");
            for (_, slot, _) in MODES {
                remove(&mut c[TRACK], slot);
            }
            remove(&mut c[TRACK], "openAiBaseUrl");
            prune(c, TRACK);
            remove(aux, TRACK);
            "9Router settings removed from Cline"
        }
        "kilo" if reset => {
            verify_kilo(c, aux, None)?;
            if aux[KILO_MODEL] == c[KILO_AUTH]["model"]
                && aux[KILO_MARK] == stamp(KILO_MODEL, &aux[KILO_MODEL])
            {
                remove(aux, KILO_MODEL);
                remove(aux, KILO_MARK);
            }
            for field in ["type", "apiKey", "baseUrl", "model"] {
                remove(&mut c[KILO_AUTH], field);
            }
            for field in ["name", "baseURL", "apiKey"] {
                remove(&mut aux[KILO_CUSTOM], field);
            }
            prune(c, KILO_AUTH);
            prune(aux, KILO_CUSTOM);
            "9Router settings removed from Kilo Code"
        }
        "cline" | "kilo" => {
            let (Some(model), Some(key)) = (model, supplied) else {
                return Err("baseUrl, apiKey and model are required");
            };
            if id == "cline" {
                let origin = base.strip_suffix("/v1").unwrap_or(base);
                endpoint(&json!(origin))?;
                for (field, slot, destination) in MODES {
                    if !cline_destination_matches(c.get(destination), origin)
                        || [field, slot].iter().any(|k| c.get(*k).is_some_and(|v| !v.is_string()))
                    {
                        return Err(DESTINATION_CONFLICT);
                    }
                }
                let old_key = &aux["openAiApiKey"];
                if c.get("openAiBaseUrl").is_some_and(|v| !v.is_string())
                    || aux.get("openAiApiKey").is_some_and(|v| !v.is_string())
                    || (c["openAiBaseUrl"] != origin && has_credential(old_key) && old_key != key)
                {
                    return Err(DESTINATION_CONFLICT);
                }
                let mut marks = match c.get(TRACK) {
                    Some(v) => v.as_object().ok_or(UNVERIFIED)?.clone(),
                    None => Map::new(),
                };
                let managed = aux.get(TRACK).is_some()
                    || marks.contains_key("openAiBaseUrl")
                    || MODES.into_iter().any(|(_, slot, _)| marks.contains_key(slot));
                // Reset restores only the default provider; never replace a different selection.
                if managed {
                    if aux.get(TRACK).is_none() || !marks.contains_key("openAiBaseUrl")
                        || MODES.into_iter().any(|(field, slot, _)| {
                            c[field] != "openai" || !marks.contains_key(slot)
                        })
                    {
                        return Err(UNVERIFIED);
                    }
                } else if MODES.into_iter().any(|(field, _, _)| {
                    c.get(field).is_some_and(|provider| provider != "cline")
                }) {
                    return Err(UNVERIFIED);
                }
                for slot in MODES.into_iter().map(|(_, slot, _)| slot).chain(["openAiBaseUrl"]) {
                    verify_stamp(slot, c.get(slot), marks.get(slot))?;
                }
                verify_stamp("openAiApiKey", aux.get("openAiApiKey"), aux.get(TRACK))?;
                for (field, slot, _) in MODES {
                    c[field] = json!("openai");
                    c[slot] = json!(model);
                    marks.insert(slot.into(), stamp(slot, &c[slot]));
                }
                c["openAiBaseUrl"] = json!(origin);
                marks.insert("openAiBaseUrl".into(), stamp("openAiBaseUrl", &c["openAiBaseUrl"]));
                c[TRACK] = Value::Object(marks);
                aux[TRACK] = stamp("openAiApiKey", &json!(key));
                aux["openAiApiKey"] = json!(key);
                "Cline settings applied successfully!"
            } else {
                verify_kilo(c, aux, Some(&url))?;
                let update_model = aux.get(KILO_MODEL).is_none() || aux.get(KILO_MARK).is_some();
                if update_model {
                    verify_stamp(KILO_MODEL, aux.get(KILO_MODEL), aux.get(KILO_MARK))?;
                    if aux.get(KILO_MARK).is_some() && aux[KILO_MODEL] != c[KILO_AUTH]["model"] {
                        return Err(UNVERIFIED);
                    }
                    aux[KILO_MARK] = stamp(KILO_MODEL, &json!(model));
                    aux[KILO_MODEL] = json!(model);
                }
                c[KILO_AUTH]["type"] = json!("api-key");
                c[KILO_AUTH]["apiKey"] = json!(key);
                c[KILO_AUTH]["baseUrl"] = json!(url);
                c[KILO_AUTH]["model"] = json!(model);
                aux[KILO_CUSTOM]["name"] = json!("9Router");
                aux[KILO_CUSTOM]["baseURL"] = json!(url);
                aux[KILO_CUSTOM]["apiKey"] = json!(key);
                "Kilo Code settings applied successfully!"
            }
        }
        "smelt" if reset && c["_managedBy"] != "9router" => "No managed settings to reset",
        "smelt" if reset => {
            for k in ["baseUrl", "apiKey", "model", "_managedBy"] {
                remove(c, k);
            }
            "Smelt 9Router settings removed"
        }
        "smelt" => {
            c["baseUrl"] = json!(url);
            c["apiKey"] = json!(key);
            c["model"] = json!(
                model
                    .or_else(|| string(&c["model"]))
                    .unwrap_or(DEFAULT_MODEL)
            );
            c["_managedBy"] = json!("9router");
            "Smelt settings applied successfully!"
        }
        "pi" | "crush" if reset => {
            if let Some(p) = c
                .get_mut("providers")
                .filter(|p| p.get("9router").is_some())
            {
                remove(p, "9router");
                prune(c, "providers");
            }
            if id == "pi" {
                "9Router removed from Pi"
            } else {
                "9Router removed from Crush"
            }
        }
        "crush" => {
            let m = model.unwrap_or(DEFAULT_MODEL);
            object(&mut c["providers"])?.insert("9router".into(),json!({"type":"openai-compat","base_url":url,"api_key":key,"models":[{"id":m,"name":m,"context_window":128000}]}));
            "Crush settings applied successfully!"
        }
        "pi" => {
            let p = object(&mut c["providers"])?
                .entry("9router")
                .or_insert_with(|| json!({}));
            object(p)?;
            if p.get("models").is_some_and(|v| !v.is_array()) {
                return Err(HEADER_CONFLICT);
            }
            let moving = p["baseUrl"].as_str() != Some(url.as_str());
            let next = pi_models(b, &p["models"], moving)?;
            let retained: std::collections::HashMap<_, _> = next
                .iter()
                .filter_map(|m| Some((string(&m["id"])?, m.get("headers")?)))
                .collect();
            for old in p["models"].as_array().into_iter().flatten() {
                if let Some(headers) = old.get("headers")
                    && !headers.as_object().is_some_and(Map::is_empty)
                    && string(&old["id"]).and_then(|id| retained.get(id).copied()) != Some(headers)
                {
                    return Err(HEADER_CONFLICT);
                }
            }
            p["models"] = Value::Array(next);
            p["baseUrl"] = json!(url);
            p["apiKey"] = json!(key);
            if string(&p["api"]).is_none() {
                p["api"] = json!("openai-completions");
            }
            "Pi settings applied! Use /model in Pi to select the 9Router model."
        }
        "copilot" => {
            let list = c.as_array_mut().ok_or(INVALID)?;
            if reset {
                list.retain(|m| m["name"] != "9Router");
                "9Router removed from Copilot config"
            } else {
                if !b["models"].is_array() {
                    return Err("baseUrl and models are required");
                }
                let entries:Vec<_>=models(b)?.into_iter().map(|m|json!({"id":m,"name":m,"url":format!("{base}/chat/completions#models.ai.azure.com"),"toolCalling":true,"vision":false,"maxInputTokens":128000,"maxOutputTokens":16000})).collect();
                let item = json!({"name":"9Router","vendor":"azure","apiKey":key,"models":entries});
                if let Some(v) = list.iter_mut().find(|m| m["name"] == "9Router") {
                    *v = item;
                } else {
                    list.push(item);
                }
                "Copilot settings applied! Reload VS Code to take effect."
            }
        }
        "droid" => {
            if reset && !c["customModels"].as_array().is_some_and(|a| !a.is_empty()) {
                return Ok("9Router settings removed successfully".into());
            }
            let list = object(c)?
                .entry("customModels")
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .ok_or(INVALID)?;
            list.retain(|v| !v["id"].as_str().is_some_and(is_droid_id));
            if reset {
                if list.is_empty() {
                    remove(c, "customModels");
                }
                "9Router settings removed successfully"
            } else {
                let ids = models(b)?;
                let start = list.len();
                for (i, m) in ids.iter().enumerate() {
                    list.push(json!({"model":m,"id":format!("custom:9Router-{i}"),"index":i,"baseUrl":url,"apiKey":key,"displayName":m,"maxOutputTokens":131072,"noImageSupport":false,"provider":"openai"}));
                }
                if b["activeModel"] != "" {
                    let index = ids.iter().position(|m| b["activeModel"] == *m).unwrap_or(0);
                    // Dashboard echoes the first model; only a later choice or single-model CLI setup promotes it.
                    if index != 0 || !b["models"].is_array() {
                        let first = list.remove(start + index);
                        list.insert(0, first);
                    }
                    for (i, m) in list.iter_mut().enumerate() {
                        object(m)?.insert("index".into(), json!(i));
                    }
                }
                "Factory Droid settings applied successfully!"
            }
        }
        _ => return Err(INVALID),
    };
    Ok(msg.into())
}
