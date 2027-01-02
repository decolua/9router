// Request-contract guards for the Gemini Web executor (port of gemini-web/capabilities.js).
use serde_json::Value;

pub(crate) const GEMINI_WEB_UNSUPPORTED_CONTROL_CODE: &str = "unsupported_control_for_provider";

const SATISFIED_EFFORT_LEVELS: [&str; 2] = ["none", "minimal"];
const FORCING_TOOL_CHOICE_STRINGS: [&str; 2] = ["required", "any"];
const FORCING_TOOL_CHOICE_TYPES: [&str; 3] = ["function", "tool", "any"];

const REASONING_EFFORT_MESSAGE: &str =
    "Model provider \"gemini-web\" does not support \"reasoning_effort\". It drives the \
     gemini.google.com web UI through a typed prompt and has no thinking-budget control \
     to set, so any effort above \"minimal\" would be silently ignored. Remove \
     \"reasoning_effort\" (or send \"none\"/\"minimal\") or route to a reasoning-capable model.";

const TOOL_CHOICE_MESSAGE: &str =
    "Model provider \"gemini-web\" cannot guarantee a forced tool call. Its tool support is \
     prompt-emulated \u{2014} the model is asked to emit a tool block and may answer with prose \
     instead \u{2014} so \"tool_choice\" values that require one (\"required\", \"any\", or a named \
     function) cannot be honored. Use \"auto\" to keep best-effort tool calling, or route to \
     a model with native function calling.";

pub(crate) struct UnsupportedControl {
    pub param: &'static str,
    pub message: &'static str,
}

fn normalize_string(value: Option<&Value>) -> Option<String> {
    let text = value.and_then(Value::as_str)?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_lowercase())
}

pub(crate) fn is_forcing_tool_choice(tool_choice: &Value) -> bool {
    if let Some(as_string) = normalize_string(Some(tool_choice)) {
        return FORCING_TOOL_CHOICE_STRINGS.contains(&as_string.as_str());
    }
    if let Some(map) = tool_choice.as_object() {
        let kind = normalize_string(map.get("type"));
        return kind.is_some_and(|kind| FORCING_TOOL_CHOICE_TYPES.contains(&kind.as_str()));
    }
    false
}

pub(crate) fn requests_thinking_budget(reasoning_effort: Option<&Value>) -> bool {
    let Some(effort) = normalize_string(reasoning_effort) else {
        return false;
    };
    !SATISFIED_EFFORT_LEVELS.contains(&effort.as_str())
}

pub(crate) fn check_gemini_web_unsupported_controls(body: &Value) -> Option<UnsupportedControl> {
    if !body.is_object() {
        return None;
    }
    if requests_thinking_budget(body.get("reasoning_effort")) {
        return Some(UnsupportedControl {
            param: "reasoning_effort",
            message: REASONING_EFFORT_MESSAGE,
        });
    }
    if is_forcing_tool_choice(&body["tool_choice"]) {
        return Some(UnsupportedControl {
            param: "tool_choice",
            message: TOOL_CHOICE_MESSAGE,
        });
    }
    None
}
