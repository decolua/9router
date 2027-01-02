use super::*;
use super::thinking_unified;

pub(super) const BUDGETS: [(&str, u64); 6] = [
    ("minimal", 512),
    ("low", 1024),
    ("medium", 8192),
    ("high", 24576),
    ("xhigh", 32768),
    ("max", 128000),
];

pub(super) fn suffix(model: &str) -> Option<(&str, String, Option<u64>)> {
    let (base, raw) = model.trim_end().strip_suffix(')')?.rsplit_once('(')?;
    let base = base.trim();
    let raw = raw.trim().to_ascii_lowercase();
    if base.is_empty() || raw.is_empty() {
        return None;
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let budget = raw.parse::<u64>().ok()?;
        let level = if budget == 0 { "medium" } else { level_for(budget) };
        return Some((base, level.into(), Some(budget)));
    }
    (matches!(raw.as_str(), "off" | "none" | "auto" | "ultra" | "persistent")
        || BUDGETS.iter().any(|&(level, _)| level == raw))
        .then_some((base, raw, None))
}

impl RequestFormat {
    pub(crate) fn caps_model<'a>(provider: &str, model: &'a str) -> &'a str {
        let models = providers::models(provider).unwrap_or_default();
        resolved_suffix(model, models).map_or(model, |(base, _, _)| base)
    }
}

fn level_for(budget: u64) -> &'static str {
    match budget {
        ..=768 => "minimal",
        ..=4096 => "low",
        ..=16384 => "medium",
        ..=28672 => "high",
        ..=80384 => "xhigh",
        _ => "max",
    }
}

pub(super) fn gemini_config(body: &Value) -> Option<&Value> {
    [
        &body["thinkingConfig"],
        &body["generationConfig"]["thinkingConfig"],
        &body["request"]["generationConfig"]["thinkingConfig"],
    ]
    .into_iter()
    .find(|config| config.is_object())
}

fn gemini_intent(body: &Value) -> Option<(String, Option<u64>)> {
    let config = gemini_config(body)?;
    if let Some(level) = config["thinkingLevel"].as_str() {
        return Some((level.to_ascii_lowercase(), None));
    }
    let value = &config["thinkingBudget"];
    let budget = value.as_i64().or_else(|| text(value).trim().parse().ok())?;
    match budget {
        0 => Some(("none".into(), None)),
        ..=-1 => Some(("auto".into(), None)),
        n => Some((level_for(n as u64).into(), Some(n as u64))),
    }
}

pub(super) fn intent(body: &Value) -> Option<(String, Option<u64>)> {
    for value in [
        &body["output_config"]["effort"],
        &body["reasoning_effort"],
        &body["reasoning"]["effort"],
    ] {
        if !text(value).is_empty() {
            return Some((text(value).to_ascii_lowercase(), None));
        }
    }
    let t = &body[THINKING];
    let budget = match text(&t["type"]) {
        "disabled" => return Some(("none".into(), None)),
        "enabled" | "adaptive" => &t["budget_tokens"],
        _ => {
            if let Some(intent) = gemini_intent(body) {
                return Some(intent);
            }
            match body["enable_thinking"].as_bool()? {
                false => return Some(("none".into(), None)),
                true => &body["thinking_budget"],
            }
        }
    };
    let budget = budget
        .as_u64()
        .or_else(|| text(budget).parse().ok())
        .filter(|n| *n > 0);
    Some((budget.map_or("auto", level_for).into(), budget))
}

pub(super) fn wire_target(target: RequestFormat, provider: &str) -> &'static str {
    match target {
        RequestFormat::OpenAi => "openai",
        RequestFormat::Responses => "openai-responses",
        RequestFormat::Claude => "claude",
        RequestFormat::Gemini => match provider {
            "antigravity" => "antigravity",
            "gemini-cli" => "gemini-cli",
            "vertex" => "vertex",
            _ => "gemini",
        },
    }
}

/// `body` is the client request the intent comes from; `out` is what gets sent.
pub(super) fn apply(
    body: &Value,
    out: &mut Value,
    target: RequestFormat,
    entry: Option<&providers::Model>,
    opts: &RequestOptions<'_>,
    override_intent: Option<(String, Option<u64>)>,
) {
    let model = text(&body["model"]);
    let dotted = model.replace('.', "-");
    let modern = dotted.contains("opus-5-5") || dotted.contains("sonnet-5-5") || dotted.contains("-5-6");
    if target == RequestFormat::Claude
        && modern
        && matches!(text(&out["tool_choice"]["type"]), "tool" | "any")
    {
        out["tool_choice"]["type"] = "auto".into();
        if let Some(choice) = out["tool_choice"].as_object_mut() {
            choice.remove("name");
        }
    }
    let provider = match opts.provider {
        "" if target == RequestFormat::Claude => "claude",
        "" => "openai",
        id => id,
    };
    let dynamic = if target == RequestFormat::Gemini && entry.is_none()
        && !matches!(provider, "codex" | "kiro")
    {
        opts.gemini_thinking.and_then(|resolve| resolve(provider, model))
    } else {
        None
    };
    thinking_unified::apply(
        wire_target(target, provider),
        model,
        out,
        provider,
        opts.reasoning,
        dynamic.as_ref().map(|(levels, _)| levels.as_slice()),
        thinking_unified::Intent {
            suffix: override_intent.map(|(level, budget)| thinking_unified::from_suffix(&level, budget)),
            captured: thinking_unified::extract(opts.client.unwrap_or(body)),
            display: thinking_unified::display(opts.client.unwrap_or(body)),
        },
    );
}
