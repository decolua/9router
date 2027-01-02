//! Client thinking intent applied in the provider's native shape, mirroring the JS engine.
use serde_json::{Map, Value, json};
use std::sync::OnceLock;

fn tables() -> &'static Value {
    static TABLES: OnceLock<Value> = OnceLock::new();
    TABLES.get_or_init(|| serde_json::from_str(include_str!("thinking_caps.v1.json")).unwrap_or_default())
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

// Case-insensitive glob where only `*` is special.
fn matches_glob(pattern: &str, model: &str) -> bool {
    let (pattern, model) = (pattern.to_ascii_lowercase(), model.to_ascii_lowercase());
    let mut parts = pattern.split('*');
    let first = parts.next().unwrap_or_default();
    let Some(mut rest) = model.strip_prefix(first) else { return false };
    let mut tail: Vec<&str> = parts.collect();
    let Some(last) = tail.pop() else { return rest.is_empty() };
    for part in tail {
        let Some(at) = rest.find(part) else { return false };
        rest = &rest[at + part.len()..];
    }
    rest.ends_with(last)
}

fn buddy_alias(provider: &str) -> &str {
    match provider {
        "cbcn" => "codebuddy-cn",
        "cbai" => "codebuddy-intl",
        other => other,
    }
}

// "glm-5-2" and "glm-5.2" name the same model.
fn dotted_glm(model: &str) -> String {
    let parts: Vec<&str> = model.splitn(4, '-').collect();
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if parts.len() >= 3 && parts[0].eq_ignore_ascii_case("glm") && numeric(parts[1]) && numeric(parts[2]) {
        let tail = parts.get(3).map(|t| format!("-{t}")).unwrap_or_default();
        return format!("glm-{}.{}{tail}", parts[1], parts[2]);
    }
    model.to_owned()
}

fn merged(entry: &Value) -> Value {
    let mut out = tables()["defaults"].clone();
    if let (Some(out), Some(entry)) = (out.as_object_mut(), entry.as_object()) {
        out.extend(entry.clone());
    }
    out
}

/// Thinking-related capabilities of a model on a provider.
pub(super) fn capabilities(provider: &str, model: &str) -> Value {
    let t = tables();
    if model.is_empty() {
        return merged(&Value::Null);
    }
    let provider = buddy_alias(provider);
    let base = model.rsplit('/').next().unwrap_or(model);
    let commandcode = matches!(provider, "commandcode" | "cmc");
    let table = &t["providers"][if commandcode { "commandcode" } else { provider }];
    if let Some(entry) = table.get(model).or_else(|| table.get(base))
        .or_else(|| table.as_object()?.get(&format!("{provider}/{model}")))
    {
        return merged(entry);
    }
    if commandcode {
        return merged(&json!({"reasoning":true,"thinkingFormat":"commandcode",
            "thinkingEffortSupported":true,"maxOutput":200000}));
    }
    let normalized = dotted_glm(base);
    let exact = &t["models"];
    if let Some(entry) = exact.get(base).or_else(|| exact.get(model)).or_else(|| exact.get(&normalized)) {
        return merged(entry);
    }
    let spaced: String = normalized.split(|c: char| c.is_whitespace() || c == '_')
        .filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
    let entry = t["patterns"].as_array().into_iter().flatten().find(|p| {
        let pattern = text(&p["pattern"]);
        matches_glob(pattern, &normalized) || matches_glob(pattern, model) || matches_glob(pattern, &spaced)
    });
    merged(entry.map_or(&Value::Null, |p| &p["caps"]))
}

fn levels(provider: &str, model: &str, caps: &Value) -> Vec<String> {
    let t = tables();
    let provider = match buddy_alias(provider) {
        "ag" => "antigravity",
        other => other,
    };
    let base = model.rsplit_once('(').filter(|_| model.trim_end().ends_with(')'))
        .map_or(model, |(id, _)| id.trim_end());
    let model_levels = (provider == "codex").then(|| t["codex"].get(base)).flatten();
    let buddy = t["buddy"][provider].get(base);
    let pattern = t["levelPatterns"].as_array().into_iter().flatten().find(|entry| {
        let owner = text(&entry["provider"]);
        (owner.is_empty() || owner == provider
            || (owner.starts_with("codebuddy-") && provider.starts_with("codebuddy-")))
            && matches_glob(text(&entry["pattern"]), model)
    });
    let lower = base.rsplit('/').next().unwrap_or(base).to_ascii_lowercase();
    let max_effort = provider.starts_with("openai-compatible-")
        && ["gpt-5.6", "gpt-6"].iter().any(|p| {
            lower.strip_prefix(p).is_some_and(|r| r.is_empty() || r.starts_with(['.', '-']))
        });
    let list = model_levels
        .or(buddy)
        .or_else(|| caps.get("thinkingLevels"))
        .or_else(|| pattern.map(|p| &p["levels"]))
        .or_else(|| max_effort.then(|| &t["codexMaxLevels"]))
        .or_else(|| t["formatLevels"].get(text(&caps["thinkingFormat"])))
        .unwrap_or(&t["baseLevels"]);
    list.as_array().into_iter().flatten().filter_map(Value::as_str)
        .filter(|&l| !(l == "none" && caps["thinkingCanDisable"] == false))
        .map(str::to_owned).collect()
}

#[derive(Clone, Debug)]
pub(super) enum Mode {
    Off,
    Auto,
    Level(String),
    Budget(i64),
}

fn named(level: &str) -> Mode {
    match level.to_ascii_lowercase().as_str() {
        "none" | "off" => Mode::Off,
        "auto" => Mode::Auto,
        other => Mode::Level(other.to_owned()),
    }
}

fn number(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_f64().map(|n| n as i64)).or_else(|| v.as_str()?.trim().parse().ok())
}

/// Override carried by a `model(value)` suffix.
pub(super) fn from_suffix(level: &str, budget: Option<u64>) -> Mode {
    budget.map_or_else(|| named(level), |b| Mode::Budget(i64::try_from(b).unwrap_or(i64::MAX)))
}

pub(super) fn extract(body: &Value) -> Option<Mode> {
    let effort = text(&body["output_config"]["effort"]);
    if !effort.is_empty() {
        return Some(named(effort));
    }
    let effort = if body["reasoning_effort"].is_null() { &body["reasoning"]["effort"] } else { &body["reasoning_effort"] };
    if !text(effort).is_empty() {
        return Some(named(text(effort)));
    }
    let thinking = &body["thinking"];
    match text(&thinking["type"]) {
        "disabled" => return Some(Mode::Off),
        "adaptive" | "enabled" => {
            return Some(number(&thinking["budget_tokens"]).filter(|&n| n > 0).map_or(Mode::Auto, Mode::Budget));
        }
        _ => {}
    }
    let config = [&body["thinkingConfig"], &body["generationConfig"]["thinkingConfig"],
        &body["request"]["generationConfig"]["thinkingConfig"]].into_iter().find(|c| c.is_object());
    if let Some(config) = config {
        if let Some(level) = config["thinkingLevel"].as_str() {
            return Some(Mode::Level(level.to_ascii_lowercase()));
        }
        if let Some(budget) = number(&config["thinkingBudget"]) {
            return Some(match budget {
                0 => Mode::Off,
                n if n < 0 => Mode::Auto,
                n => Mode::Budget(n),
            });
        }
    }
    match body["enable_thinking"].as_bool()? {
        false => Some(Mode::Off),
        true => Some(number(&body["thinking_budget"]).filter(|&n| n > 0).map_or(Mode::Auto, Mode::Budget)),
    }
}

/// Whether an OpenAI-shaped client asked to see the reasoning text.
pub(super) fn display(body: &Value) -> Option<&'static str> {
    if body["reasoning"].is_object() {
        let summary = text(&body["reasoning"]["summary"]);
        return (!summary.is_empty() && summary != "none").then_some("summarized");
    }
    body["reasoning_effort"].is_string().then_some("summarized")
}

fn budget_level(budget: i64) -> Option<&'static str> {
    Some(match budget {
        ..=0 => return None,
        ..=768 => "minimal",
        ..=4096 => "low",
        ..=16384 => "medium",
        ..=28672 => "high",
        ..=80384 => "xhigh",
        _ => "max",
    })
}

fn level_budget(level: &str) -> Option<i64> {
    super::thinking::BUDGETS.iter().find(|(name, _)| *name == level)
        .and_then(|&(_, n)| i64::try_from(n).ok())
        .or_else(|| (level == "none").then_some(0))
}

fn to_level(mode: &Mode) -> String {
    match mode {
        Mode::Level(level) => level.clone(),
        Mode::Budget(n) => budget_level(*n).unwrap_or("medium").into(),
        Mode::Auto => "auto".into(),
        Mode::Off => String::new(),
    }
}

// `-1` means automatic.
fn to_budget(mode: &Mode, range: &Value) -> Option<i64> {
    let budget = match mode {
        Mode::Budget(n) => *n,
        Mode::Level(level) => level_budget(level)?,
        Mode::Auto => return Some(-1),
        Mode::Off => return None,
    };
    let budget = number(&range["min"]).map_or(budget, |min| budget.max(min));
    Some(number(&range["max"]).map_or(budget, |max| budget.min(max)))
}

fn object_at<'a>(body: &'a mut Value, key: &str) -> &'a mut Value {
    if !body[key].is_object() {
        body[key] = json!({});
    }
    &mut body[key]
}

fn generation(body: &mut Value) -> &mut Value {
    if body["request"].is_object() {
        object_at(&mut body["request"], "generationConfig")
    } else {
        object_at(body, "generationConfig")
    }
}

fn set_gemini(body: &mut Value, config: Value, floor: Option<i64>, caps: &Value) {
    let generation = generation(body);
    generation["thinkingConfig"] = config;
    if let Some(floor) = floor {
        let target = number(&caps["maxOutput"]).map_or(floor, |cap| floor.min(cap));
        if number(&generation["maxOutputTokens"]).is_none_or(|n| n < target) {
            generation["maxOutputTokens"] = target.into();
        }
    }
}

fn strip(body: &mut Value) {
    let remove = |v: &mut Value, keys: &[&str]| {
        if let Some(fields) = v.as_object_mut() {
            for key in keys {
                fields.shift_remove(*key);
            }
        }
    };
    remove(body, &["thinking", "reasoning_effort", "reasoning", "thinkingConfig", "enable_thinking",
        "thinking_budget", "output_config"]);
    if let Some(v) = body.get_mut("generationConfig") {
        remove(v, &["thinkingConfig"]);
    }
    if let Some(v) = body.pointer_mut("/request/generationConfig") {
        remove(v, &["thinkingConfig"]);
    }
    if let Some(v) = body.get_mut("params") {
        remove(v, &["reasoning_effort", "thinking"]);
    }
}

fn wire_format(target: &str, model: &str, provider: &str, caps: &Value) -> String {
    if target == "commandcode" {
        return target.into();
    }
    let declared = &tables()["formats"][provider];
    for value in [&declared["transports"][target], &declared["format"]] {
        if !text(value).is_empty() {
            return text(value).into();
        }
    }
    let format = text(&caps["thinkingFormat"]);
    if target == "antigravity" {
        match format {
            "claude-adaptive" => return "gemini-level".into(),
            "claude-budget" => return "gemini-budget".into(),
            _ => {}
        }
    }
    let _ = model;
    let native = matches!(format, "gemini-level" | "gemini-budget" | "claude-budget" | "claude-adaptive" | "kiro");
    if !format.is_empty() && !(matches!(target, "openai" | "openai-responses") && native) {
        return format.into();
    }
    match target {
        "claude" => "claude-budget",
        "gemini" | "gemini-cli" | "vertex" | "antigravity" => "gemini-budget",
        "kiro" => "kiro",
        _ => "openai",
    }.into()
}

struct Request<'a> {
    format: String,
    mode: Mode,
    caps: &'a Value,
    levels: Vec<String>,
    display: Option<String>,
    model: &'a str,
    provider: &'a str,
}

impl Request<'_> {
    fn has(&self, level: &str) -> bool {
        self.levels.iter().any(|l| l == level)
    }

    fn openai_level(&self, level: String) -> String {
        if !matches!(level.as_str(), "max" | "ultra") || self.has(&level) {
            return level;
        }
        if level == "ultra" && self.has("max") { "max".into() } else { "xhigh".into() }
    }

    fn apply(&self, body: &mut Value) {
        let none = matches!(self.mode, Mode::Off);
        let can_disable = self.caps["thinkingCanDisable"] != false;
        let off = none && can_disable;
        let mut mode = if none && !can_disable { Mode::Level("minimal".into()) } else { self.mode.clone() };
        if self.caps.get("thinkingLevels").is_some() && !self.levels.is_empty() && !matches!(mode, Mode::Off) {
            let level = to_level(&mode);
            if !self.has(&level) {
                let fallback = match level.as_str() {
                    "minimal" => "low".into(),
                    "xhigh" | "max" | "ultra" => self.levels.last().cloned().unwrap_or_default(),
                    _ => "high".into(),
                };
                mode = Mode::Level(fallback);
            }
        }
        let level = to_level(&mode);
        let range = &self.caps["thinkingRange"];
        let typed = |kind: &str| json!({"type":kind});
        let budgeted = |budget: i64, display: Option<&str>| {
            let mut t = json!({"type":"enabled"});
            if budget != -1 {
                t["budget_tokens"] = (if budget == 0 { 8192 } else { budget }).into();
            }
            if let Some(display) = display {
                t["display"] = display.into();
            }
            t
        };
        match self.format.as_str() {
            "openai" => {
                if off {
                    body["reasoning_effort"] = "none".into();
                } else if !level.is_empty() {
                    body["reasoning_effort"] = self.openai_level(level).into();
                }
            }
            "openai-responses" => {
                if off {
                    return;
                }
                if !level.is_empty() {
                    let reasoning = object_at(body, "reasoning");
                    reasoning["effort"] = self.openai_level(level).into();
                    if text(&reasoning["summary"]).is_empty() {
                        reasoning["summary"] = "auto".into();
                    }
                }
            }
            "claude-adaptive" => {
                if off {
                    body["thinking"] = typed("disabled");
                    return;
                }
                let claude = self.model.to_ascii_lowercase().contains("claude");
                let display = self.display.as_deref();
                if can_disable || (display.is_some() && level != "minimal" && claude) {
                    let mut t = typed("adaptive");
                    if let Some(display) = display {
                        t["display"] = display.into();
                    }
                    body["thinking"] = t;
                }
                let effort = match level.as_str() {
                    "auto" => "high",
                    "minimal" => "low",
                    "xhigh" if !self.has("xhigh") => "high",
                    other => other,
                };
                body["output_config"] = json!({"effort":effort});
            }
            "claude-budget" => {
                body["thinking"] = if off {
                    typed("disabled")
                } else {
                    budgeted(to_budget(&mode, range).unwrap_or(0), self.display.as_deref())
                };
            }
            "gemini-level" => {
                let mut wanted = match (&mode, none) {
                    (_, true) => "minimal".to_owned(),
                    (Mode::Auto, _) => "high".into(),
                    _ => level.clone(),
                };
                if !none {
                    if wanted == "ultra" {
                        wanted = "max".into();
                    }
                    let supported = !self.levels.is_empty() && (self.has(&wanted)
                        || (wanted == "max" && self.has("xhigh"))
                        || (matches!(wanted.as_str(), "max" | "xhigh") && self.has("high")));
                    wanted = match wanted.as_str() {
                        w if supported && self.has(w) => w.into(),
                        "max" if supported && self.has("xhigh") => "xhigh".into(),
                        "max" | "xhigh" if supported => "high".into(),
                        "none" | "off" => "minimal".into(),
                        "max" => "high".into(),
                        other => other.into(),
                    };
                }
                if let Some(lowest) = self.levels.iter().find(|l| *l != "none")
                    && !self.has(&wanted)
                {
                    wanted = lowest.clone();
                }
                let floor = match wanted.as_str() {
                    "minimal" => 4096,
                    "low" => 8192,
                    "medium" => 16384,
                    _ => 65535,
                };
                let config = json!({"thinkingLevel":wanted,"includeThoughts":wanted != "minimal"});
                set_gemini(body, config, Some(floor), self.caps);
            }
            "gemini-budget" => {
                if off {
                    set_gemini(body, json!({"thinkingBudget":0,"includeThoughts":false}), None, self.caps);
                    return;
                }
                let budget = to_budget(&mode, range).unwrap_or(-1);
                let floor = match budget {
                    -1 => 32768,
                    ..=1024 => 8192,
                    ..=8192 => 16384,
                    ..=24576 => 32768,
                    _ => 65535,
                };
                set_gemini(body, json!({"thinkingBudget":budget,"includeThoughts":true}), Some(floor), self.caps);
            }
            "zai" => {
                if off {
                    body["enable_thinking"] = false.into();
                    return;
                }
                body["thinking"] = typed("enabled");
                if self.caps["thinkingEffortSupported"] == true {
                    body["reasoning_effort"] = match level.as_str() {
                        "low" | "minimal" => "low",
                        "high" | "medium" => "high",
                        _ => "max",
                    }.into();
                }
            }
            "qwen" => {
                body["enable_thinking"] = (!off).into();
                if !off
                    && let Some(budget) = to_budget(&mode, range).filter(|&b| b > 0)
                {
                    body["thinking_budget"] = budget.into();
                }
            }
            "deepseek" => {
                if off {
                    body["thinking"] = typed("disabled");
                    return;
                }
                // Self-hosted gateways validate an explicit budget.
                body["thinking"] = match self.mode {
                    Mode::Budget(n) if n > 0 && self.provider.starts_with("openai-compatible-") => {
                        json!({"type":"enabled","budget_tokens":n})
                    }
                    _ => typed("enabled"),
                };
                let max = matches!(level.as_str(), "xhigh" | "max")
                    && (self.levels.is_empty() || self.has("max"));
                let low = matches!(level.as_str(), "low" | "minimal") && self.has("low");
                body["reasoning_effort"] = if max { "max" } else if low { "low" } else { "high" }.into();
            }
            "kimi" => {
                if off {
                    body["thinking"] = typed("disabled");
                    return;
                }
                let effort = match level.as_str() {
                    "auto" => "high",
                    "minimal" => "low",
                    "xhigh" => "max",
                    v @ ("low" | "medium" | "high" | "max") => v,
                    _ => return,
                };
                body["reasoning_effort"] = effort.into();
            }
            "minimax" => body["thinking"] = typed(if off { "disabled" } else { "adaptive" }),
            "hunyuan" => {
                body["thinking"] = if off {
                    typed("disabled")
                } else {
                    budgeted(to_budget(&mode, range).unwrap_or(0), None)
                };
            }
            "step" => {
                if !off && !level.is_empty() {
                    body["reasoning_effort"] =
                        if matches!(level.as_str(), "xhigh" | "max") { "high" } else { &level }.into();
                }
            }
            "nous" => {
                if !off {
                    let level = if matches!(mode, Mode::Auto) { "medium".into() } else { level };
                    let mut reasoning = Map::from_iter([("enabled".to_owned(), true.into())]);
                    if !level.is_empty() {
                        reasoning.insert("effort".into(), level.into());
                    }
                    body["reasoning"] = reasoning.into();
                }
            }
            "tokenrouter" => {
                if !none && !matches!(mode, Mode::Auto) && !level.is_empty() {
                    body["reasoning_effort"] = level.into();
                }
            }
            "commandcode" => {
                let params = object_at(body, "params");
                if off {
                    return;
                }
                let level = match level.as_str() {
                    "auto" => "high",
                    "minimal" => "low",
                    other => other,
                };
                if ["off", "low", "medium", "high", "xhigh", "max"].contains(&level) {
                    params["reasoning_effort"] = level.into();
                }
            }
            _ => {}
        }
    }
}

pub(super) struct Intent {
    /// Suffix override, which wins over the client's own fields.
    pub suffix: Option<Mode>,
    pub captured: Option<Mode>,
    pub display: Option<&'static str>,
}

/// Rewrites the thinking fields of a translated body for its destination.
pub(super) fn apply(
    target: &str,
    model: &str,
    body: &mut Value,
    provider: &str,
    reasoning: Option<bool>,
    dynamic_levels: Option<&[&str]>,
    intent: Intent,
) {
    if !body.is_object() {
        return;
    }
    let mut caps = capabilities(provider, model);
    if !reasoning.unwrap_or(caps["reasoning"] == true || dynamic_levels.is_some()) {
        strip(body);
        return;
    }
    let mut levels = levels(provider, model, &caps);
    if let Some(dynamic) = dynamic_levels.filter(|l| !l.is_empty()) {
        levels = dynamic.iter().map(|&l| l.to_owned()).collect();
        if !text(&caps["thinkingFormat"]).starts_with("gemini") {
            caps["thinkingFormat"] = "gemini-level".into();
        }
    }
    let Some(mode) = intent.suffix.or(intent.captured).or_else(|| extract(body)) else { return };
    let format = wire_format(target, model, provider, &caps);
    let display = body["thinking"]["display"].as_str().or(intent.display).map(str::to_owned);
    strip(body);
    Request { format, mode, caps: &caps, levels, display, model, provider }.apply(body);
}
