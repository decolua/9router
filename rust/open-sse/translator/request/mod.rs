mod antigravity;
mod claude;
mod claude_to_openai;
pub(crate) mod commandcode;
mod gemini;
pub(crate) mod kiro;
mod modality;
pub(crate) mod ollama;
mod openai_to_claude;
pub(crate) mod prefetch;
pub(crate) mod responses;
mod thinking;
mod thinking_unified;

use super::{clean_openai, function_tool, normalize_tools};
use crate::open_sse::providers;
use serde_json::{Value, json};

const USER: &str = "user";
const ASSISTANT: &str = "assistant";
const SYSTEM: &str = "system";
const TOOL: &str = "tool";
const TEXT: &str = "text";
const IMAGE: &str = "image";
const IMAGE_URL: &str = "image_url";
const TOOL_USE: &str = "tool_use";
const TOOL_RESULT: &str = "tool_result";
const FUNCTION: &str = "function";
const THINKING: &str = "thinking";
const MAX_TOKENS: u64 = 64000;
const TOOL_MIN: u64 = 32000;
const BUFFER: u64 = 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RequestFormat {
    OpenAi,
    Responses,
    Claude,
    Gemini,
}

#[derive(Clone, Copy, Default)]
pub struct RequestOptions<'a> {
    pub provider: &'a str,
    pub account: Option<&'a Value>,
    pub client_session_id: Option<&'a str>,
    pub preserve_cache_control: bool,
    pub model_max_output: Option<u64>,
    pub adaptive: Option<bool>,
    pub reasoning: Option<bool>,
    pub gemini_thinking: Option<fn(&str, &str) -> Option<(Vec<&'static str>, Option<u64>)>>,
    /// Thinking fields of the original client request, filled in by the translator.
    pub client: Option<&'a Value>,
}

// Translation reshapes or drops these, so the intent is read before it runs.
fn thinking_fields(body: &Value) -> Value {
    let mut client = json!({});
    for key in ["output_config", "reasoning_effort", "reasoning", "thinking", "thinkingConfig",
        "generationConfig", "enable_thinking", "thinking_budget"] {
        if let Some(v) = body.get(key) {
            client[key] = v.clone();
        }
    }
    if let Some(v) = body["request"].get("generationConfig") {
        client["request"] = json!({"generationConfig":v});
    }
    let turns = body["messages"].as_array().or_else(|| body["contents"].as_array());
    let waiting = turns.and_then(|t| t.last()).is_none_or(|m| matches!(text(&m["role"]), USER | TOOL));
    if !waiting && let Some(fields) = client.as_object_mut() {
        fields.shift_remove(THINKING);
    }
    client
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn strip_header(s: &str) -> &str {
    const HEADER: &str = "x-anthropic-billing-header:";
    if s.get(..HEADER.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(HEADER))
    {
        return s.split_once('\n').map_or("", |(_, rest)| rest);
    }
    s
}

fn max_tokens(body: &Value, ceiling: u64) -> u64 {
    let mut n = body["max_tokens"]
        .as_u64()
        .filter(|n| *n > 0)
        .unwrap_or(MAX_TOKENS);
    if !items(&body["tools"]).is_empty() {
        n = n.max(TOOL_MIN);
    }
    if let Some(b) = body[THINKING]["budget_tokens"].as_u64().filter(|b| *b >= n) {
        n = b.saturating_add(BUFFER);
    }
    n.min(ceiling)
}

fn model_ceiling(opts: &RequestOptions<'_>, entry: Option<&providers::Model>) -> Option<u64> {
    opts.model_max_output
        .filter(|n| *n > 0)
        .or_else(|| entry?.caps.map(|c| u64::from(c.max_output)).filter(|n| *n > 0))
}

fn output_ceiling(opts: &RequestOptions<'_>, entry: Option<&providers::Model>) -> u64 {
    model_ceiling(opts, entry).unwrap_or(MAX_TOKENS)
}

fn resolved_suffix<'a>(model: &'a str, models: &[providers::Model]) -> Option<(&'a str, String, Option<u64>)> {
    thinking::suffix(model)
        .filter(|_| !models.iter().any(|m| m.id == model || m.upstream == model))
}

impl RequestFormat {
    pub(crate) fn direct_gemini_model(model: &str) -> &str {
        let models = providers::models("gemini").unwrap_or_default();
        resolved_suffix(model, models).map_or(model, |(base, _, _)| base)
    }

    pub(crate) fn try_translate(
        self,
        target: Self,
        body: Value,
        model: &str,
        stream: bool,
        opts: RequestOptions<'_>,
    ) -> Result<Value, &'static str> {
        let mut result = self.translate_unfiltered(target, body, model, stream, opts)?;
        // Filtering a Chat pivot can discard mixed media and tool blocks before conversion.
        if target == Self::OpenAi {
            clean_openai(&mut result, opts.preserve_cache_control);
        }
        Ok(result)
    }

    fn translate_unfiltered(
        self,
        target: Self,
        body: Value,
        model: &str,
        stream: bool,
        opts: RequestOptions<'_>,
    ) -> Result<Value, &'static str> {
        use RequestFormat::*;
        // Parse the resolved ID only at the outer boundary, never on a pivot hop.
        let ag = self == Gemini && body["userAgent"] == "antigravity" && body.get("request").is_some();
        let capture = opts.provider != "codex"
            && (ag
                || (target == Gemini && self != Gemini)
                || (matches!(target, OpenAi | Responses)
                    && (self == Gemini || body["userAgent"] == "antigravity")
                    && thinking::gemini_config(&body).is_some()));
        if !capture && (opts.provider == "codex" || !model.trim_end().ends_with(')')) {
            return self.translate_inner(target, body, model, stream, opts);
        }
        let provider = if opts.provider.is_empty() {
            match target {
                Claude => "claude",
                Gemini => "gemini",
                _ => "openai",
            }
        } else {
            opts.provider
        };
        let models = providers::models(provider).unwrap_or_default();
        let suffix = if provider == "antigravity" { thinking::suffix(model) } else { resolved_suffix(model, models) };
        let resolved = suffix.or_else(|| {
            if !capture {
                return None;
            }
            thinking::intent(&body).map(|(level, budget)| (model, level, budget))
        });
        let Some((base, level, budget)) = resolved else {
            return self.translate_inner(target, body, model, stream, opts);
        };
        let entry = models.iter().find(|m| m.id == base || m.upstream == base);
        let (level, budget) = if level == "persistent"
            && !entry.is_some_and(|m| m.options.thinking_levels.contains(&"persistent"))
        {
            // Capture client effort before removing the source fields.
            let Some(intent) = thinking::intent(&body) else {
                return self.translate_inner(target, body, base, stream, opts);
            };
            intent
        } else {
            (level, budget)
        };
        let mut body = body;
        let Some(fields) = body.as_object_mut() else { return Ok(body) };
        let mut intent = json!({"model":base});
        for key in [THINKING, "reasoning", "reasoning_effort", "enable_thinking", "thinking_budget"] {
            if let Some(value) = fields.remove(key) {
                intent[key] = value;
            }
        }
        if let Some(config) = fields.get_mut("output_config").and_then(Value::as_object_mut) {
            config.remove("effort");
            if config.is_empty() {
                fields.remove("output_config");
            }
        }
        if matches!(target, OpenAi | Responses) || ag {
            fields.remove("thinkingConfig");
            for path in ["/generationConfig", "/request/generationConfig"] {
                if let Some(config) = body.pointer_mut(path).and_then(Value::as_object_mut) {
                    config.remove("thinkingConfig");
                }
            }
        }
        let mut out = self.translate_inner(target, body, base, stream, opts)?;
        if out.is_object() {
            thinking::apply(&intent, &mut out, target, entry, &opts, Some((level, budget)));
            if self == Responses && target == Claude {
                openai_to_claude::complete_thinking(&mut out, opts.provider);
            }
        }
        Ok(out)
    }

    fn translate_inner(
        self,
        target: Self,
        body: Value,
        model: &str,
        stream: bool,
        opts: RequestOptions<'_>,
    ) -> Result<Value, &'static str> {
        use RequestFormat::*;
        let client = thinking_fields(&body);
        let opts = RequestOptions { client: opts.client.or(Some(&client)), ..opts };
        // Only re-detect OpenAi envelopes for the original OpenAi destination.
        let ag = (self == Gemini || (self == OpenAi && target == OpenAi))
            && body["userAgent"] == "antigravity"
            && body.get("request").is_some();
        if !ag {
            return Ok(translate_standard(self, target, body, model, stream, opts));
        }
        if !body["request"]["contents"].is_array() {
            return Ok(Value::Null);
        }
        let input = &body["request"];
        let Some(chat) = gemini::to_chat(input, model, stream, true) else {
            return match antigravity::inline_error(input) {
                Some(message) => Err(message),
                None => Ok(Value::Null),
            };
        };
        if target == OpenAi {
            return Ok(chat);
        }
        // A pivot must not synthesize a client request for reasoning display.
        Ok(translate_standard(OpenAi, target, chat, model, stream, opts))
    }
}

pub fn translate_request_between(
    source: RequestFormat,
    target: RequestFormat,
    body: Value,
    model: &str,
    stream: bool,
    opts: RequestOptions<'_>,
) -> Value {
    source.try_translate(target, body, model, stream, opts).unwrap_or(Value::Null)
}

fn translate_standard(
    source: RequestFormat,
    target: RequestFormat,
    mut body: Value,
    model: &str,
    stream: bool,
    opts: RequestOptions<'_>,
) -> Value {
    use RequestFormat::*;
    if !body.is_object() {
        return body;
    }
    if source == Gemini {
        if target == Gemini && !gemini::wrapped(opts.provider) && opts.provider != "vertex" {
            body["model"] = model.into();
            return body;
        }
        let Some(chat) = gemini::to_chat(&body, model, stream, false) else {
            return Value::Null;
        };
        if target == OpenAi {
            let mut chat = chat;
            apply_to_chat(&mut chat, model, &opts);
            return chat;
        }
        if target == Gemini {
            return translate_standard(OpenAi, target, chat, model, stream, opts);
        }
        body = chat;
    }
    let responses_to_claude = source == Responses && target == Claude;
    let client_prefill = responses_to_claude && items(&body["input"]).last()
        .is_some_and(|item| matches!(text(&item["role"]), ASSISTANT | "model"));
    if source == Responses {
        body["model"] = model.into();
        body["stream"] = stream.into();
        if target == Responses {
            return body;
        }
        let Some(mut converted) = responses::to_chat(body) else {
            return Value::Null;
        };
        if target == Gemini {
            // Gemini pairs results by ID; a synthetic reply would shadow a later match.
            if let Some(messages) = converted["messages"].as_array_mut() {
                for (i, msg) in messages.iter_mut().enumerate() {
                    super::repair_tools(msg, i);
                }
            }
            return gemini::translate(&converted, model, &opts);
        }
        if target == OpenAi {
            apply_to_chat(&mut converted, model, &opts);
            return converted;
        }
        if !responses_to_claude {
            return translate_standard(OpenAi, target, converted, model, stream, opts);
        }
        body = converted;
    }
    if target == Gemini && source == Claude {
        body = translate_standard(source, OpenAi, body, model, stream, opts);
        return gemini::translate(&body, model, &opts);
    }
    let role = items(&body["messages"])
        .last()
        .and_then(|m| m["role"].as_str());
    let prefill = if responses_to_claude { client_prefill } else { role == Some(ASSISTANT) };
    if !matches!(role, Some(USER | TOOL)) {
        if let Some(obj) = body.as_object_mut() {
            obj.remove(THINKING);
        }
    }
    // Gemini has already paired its own calls; a second pass invents empty replies.
    if source != Gemini && !responses_to_claude {
        normalize_tools(&mut body);
    }
    body["model"] = model.into();
    body["stream"] = stream.into();
    if source == target {
        return body;
    }
    let provider = if opts.provider.is_empty() {
        if target == Claude { "claude" } else { "openai" }
    } else {
        opts.provider
    };
    let entry = providers::models(provider)
        .unwrap_or_default()
        .iter()
        .find(|m| m.id == model || (!m.upstream.is_empty() && m.upstream == model));
    let ceiling = opts.model_max_output.filter(|n| *n > 0)
        // The JS Claude translator clamps without knowing the provider.
        .or_else(|| max_output(if target == Claude { "" } else { provider }, model))
        .unwrap_or_else(|| output_ceiling(&opts, entry));
    let mut result = json!({"model":model,"stream":stream});
    if target == Claude || body["max_tokens"].as_u64().is_some_and(|n| n > 0) {
        result["max_tokens"] = max_tokens(&body, ceiling).into();
    }
    if let Some(t) = body.get("temperature") {
        result["temperature"] = t.clone();
    }
    match target {
        Gemini => return gemini::translate(&body, model, &opts),
        Responses if source == Claude => {
            claude_to_openai::convert(&body, &mut result, opts.preserve_cache_control);
            if let Some(effort) = body.get("reasoning_effort")
                .or_else(|| body["output_config"].get("effort"))
                .or_else(|| body["reasoning"].get("effort"))
            {
                result["reasoning_effort"] = effort.clone();
            }
            result = responses::from_chat(result);
        }
        Responses if opts.provider == "codex" => return responses::from_chat(body),
        Responses => result = responses::from_chat(body.clone()),
        OpenAi => claude_to_openai::convert(&body, &mut result, opts.preserve_cache_control),
        Claude => openai_to_claude::convert(&body, &mut result, prefill, provider),
    }
    thinking::apply(&body, &mut result, target, entry, &opts, None);
    if responses_to_claude {
        openai_to_claude::complete_thinking(&mut result, provider);
    }
    result
}

// Pivots that stop at Chat still owe the destination its thinking shape.
fn apply_to_chat(chat: &mut Value, model: &str, opts: &RequestOptions<'_>) {
    thinking::apply(&json!({"model":model}), chat, RequestFormat::OpenAi, None, opts, None);
}

// The verifier must bind each original signature to this request, account, session, model and part.
#[allow(unused_imports)]
pub(crate) use gemini::interactions::body as gemini_to_interactions_body;
pub use openai_to_claude::add_default_thinking;

/// The model's real output ceiling, as the JS capability tables define it.
pub fn max_output(provider: &str, model: &str) -> Option<u64> {
    thinking_unified::capabilities(provider, model)["maxOutput"].as_u64().filter(|&n| n > 0)
}

/// Normalizes thinking when the client and the provider speak the same format.
/// The intent is read from `out`, which already carries any provider override.
pub fn apply_thinking(
    format: RequestFormat,
    model: &str,
    out: &mut Value,
    provider: &str,
    reasoning: Option<bool>,
) {
    // A thinking block only applies when the conversation waits on the model.
    if let Some(turns) = out["messages"].as_array()
        && !turns.last().is_some_and(|m| matches!(text(&m["role"]), USER | TOOL))
        && let Some(fields) = out.as_object_mut()
    {
        fields.shift_remove(THINKING);
    }
    let intent = thinking_unified::Intent {
        suffix: None,
        captured: thinking_unified::extract(out),
        display: thinking_unified::display(out),
    };
    let target = thinking::wire_target(format, provider);
    thinking_unified::apply(target, model, out, provider, reasoning, None, intent);
}
pub use claude::{normalize_claude_passthrough, prepare_claude_request};
