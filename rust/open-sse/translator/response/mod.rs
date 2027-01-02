mod claude_to_openai;
pub(crate) mod commandcode;
pub(crate) mod gemini;
pub(crate) mod ollama;
mod openai_to_claude;
pub(crate) mod responses;

use super::RequestFormat::{self, Claude, Gemini, OpenAi, Responses};
use crate::open_sse::utils::{buffered_usage, now_ms, reasoning_text};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) use claude_to_openai::FromClaude;
pub(crate) use openai_to_claude::ToClaude;

#[derive(Clone, Default)]
pub(crate) struct ToolAliases(pub(crate) std::collections::HashMap<String, String>);

impl ToolAliases {
    pub(crate) fn restore(&self, payload: &mut Value) {
        if self.0.is_empty() {
            return;
        }
        if let Some(items) = payload.as_array_mut() {
            for item in items {
                self.restore(item);
            }
            return;
        }
        let rename = |call: &mut Value| {
            if let Some(original) = call["name"].as_str().and_then(|n| self.0.get(n)) {
                call["name"] = original.clone().into();
            }
        };
        if let Some(choices) = payload.get_mut("choices").and_then(Value::as_array_mut) {
            for choice in choices {
                for key in ["delta", "message"] {
                    if let Some(calls) = choice.get_mut(key).and_then(|v| v.get_mut("tool_calls")).and_then(Value::as_array_mut) {
                        for call in calls {
                            if let Some(function) = call.get_mut("function") {
                                rename(function);
                            }
                        }
                    }
                }
            }
        }
        if let Some(block) = payload.get_mut("content_block").filter(|b| b["type"] == "tool_use") {
            rename(block);
        }
        if let Some(blocks) = payload.get_mut("content").and_then(Value::as_array_mut) {
            blocks.iter_mut().filter(|b| b["type"] == "tool_use").for_each(&rename);
        }
        let restore_item = |item: &mut Value| {
            if matches!(item["type"].as_str(), Some("function_call" | "custom_tool_call")) {
                rename(item);
            }
        };
        if let Some(item) = payload.get_mut("item") {
            restore_item(item);
        }
        for path in ["/output", "/response/output"] {
            if let Some(items) = payload.pointer_mut(path).and_then(Value::as_array_mut) {
                items.iter_mut().for_each(&restore_item);
            }
        }
        if payload["type"].is_null() && payload["event"].is_string()
            && let Some(data) = payload.get_mut("data")
        {
            self.restore(data);
        }
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn count(v: &Value) -> u64 {
    v.as_u64().unwrap_or_default()
}

fn stop(reason: &str) -> &'static str {
    match reason {
        "length" => "max_tokens",
        "tool_calls" => "tool_use",
        "content_filter" => "refusal",
        _ => "end_turn",
    }
}

pub(crate) fn update(usage: &mut Value, incoming: &Value) {
    if let Some(fields) = incoming.as_object() {
        for (key, value) in fields {
            if value.is_u64() || value.is_object() {
                usage[key.as_str()] = value.clone();
            }
        }
    }
}

pub(crate) fn buffer_input(usage: &mut Value) {
    if let Some(n) = usage["input_tokens"].as_u64() {
        usage["input_tokens"] = buffered_usage(json!({"prompt_tokens":n}))["prompt_tokens"].take();
    }
}

pub(crate) fn translate_direct_json(
    source: RequestFormat,
    target: RequestFormat,
    mut body: Value,
    request: &Value,
    antigravity_upstream: bool,
) -> Value {
    if !body.is_object() || !body["error"].is_null() {
        return body;
    }
    if source == OpenAi && target == Responses {
        return super::translate_response(body);
    }
    if source == Responses && target == Gemini {
        let grouped = responses::Tools::prepare(request)
            .is_some_and(|(tools, _)| tools.has_namespaces());
        let chat = gemini::completion(body);
        if grouped {
            return responses::response(chat, request);
        }
        let mut result = if chat["object"] == "response" {
            chat
        } else {
            super::translate_response(chat)
        };
        if result["error"].is_null() && result["object"] != "response"
            && let Some(usage) = result.get_mut("usage").and_then(Value::as_object_mut)
        {
            usage.retain(|key, _| key == "estimated");
        }
        return result;
    }
    // The chat endpoint keeps OpenAi as the response source for Antigravity envelopes.
    let antigravity_client = source == OpenAi
        && matches!(target, Claude | Gemini)
        && request["userAgent"] == "antigravity"
        && !request["input"].is_array()
        && request["request"]["contents"].is_array()
        && RequestFormat::detect_source(request) == Some(Gemini);
    if target == Gemini && (source == Gemini || (antigravity_client && antigravity_upstream)) {
        super::super::utils::normalize_envelope(&mut body, false);
        if let Some(usage) = body.get_mut("usage").and_then(Value::as_object_mut) {
            usage.retain(|key, _| matches!(key.as_str(),
                "promptTokenCount" | "candidatesTokenCount" | "totalTokenCount"
                | "cachedContentTokenCount" | "thoughtsTokenCount" | "estimated"
            ));
        }
        return body;
    }
    if antigravity_client {
        let mut chat = translate_response_for_request(source, target, body, request);
        if chat["error"].is_null() && chat["choices"].is_array()
            && let Some(usage) = chat.get_mut("usage").and_then(Value::as_object_mut)
        {
            // Only estimated survives the Gemini usage filter on Chat Completion counters.
            usage.retain(|key, _| key == "estimated");
        }
        return chat;
    }
    if source != target || !matches!(source, Claude | Responses) {
        return translate_response_for_request(source, target, body, request);
    }
    let native = (source == Claude && body["type"] == "message")
        || (source == Responses && body["object"] == "response");
    if !native {
        let absent = |v: &Value| v.is_null() || v == false || v == "" || v.as_f64() == Some(0.0);
        if absent(&body["object"]) {
            body["object"] = "chat.completion".into();
        }
        if absent(&body["created"]) {
            body["created"] = u64::try_from(now_ms() / 1000).unwrap_or(u64::MAX).into();
        }
        if let Some(fields) = body.as_object_mut() {
            fields.remove("prompt_filter_results");
        }
        if let Some(choices) = body.get_mut("choices").and_then(Value::as_array_mut) {
            for choice in choices.iter_mut().filter_map(Value::as_object_mut) {
                choice.remove("content_filter_results");
            }
        }
    }
    if !body["usage"].is_object() {
        return body;
    }
    let usage = &mut body["usage"];
    buffer_input(usage);
    if let Some(fields) = usage.as_object_mut() {
        fields.retain(|key, _| match key.as_str() {
            "input_tokens" | "output_tokens" | "estimated" => true,
            "cache_read_input_tokens" | "cache_creation_input_tokens" => source == Claude,
            "input_tokens_details" | "output_tokens_details" => source == Responses,
            _ => false,
        });
    }
    body
}

// Keep the request direction: target supplied the response, source consumes it.
pub fn translate_response_between(
    source: RequestFormat,
    target: RequestFormat,
    body: Value,
) -> Value {
    translate_response_for_request(source, target, body, &Value::Null)
}
pub fn translate_response_for_request(
    source: RequestFormat,
    target: RequestFormat,
    body: Value,
    request: &Value,
) -> Value {
    translate_json(source, target, body, request, None)
}

pub(crate) fn translate_collected(
    source: RequestFormat,
    target: RequestFormat,
    body: Value,
    request: &Value,
    model: &str,
) -> Value {
    translate_json(source, target, body, request, Some(model))
}

fn translate_json(
    source: RequestFormat,
    target: RequestFormat,
    body: Value,
    request: &Value,
    collected_model: Option<&str>,
) -> Value {
    if !body.is_object() || !body["error"].is_null() {
        return body;
    }
    if let Some(model) = collected_model
        && target == Responses
    {
        return translate_collected_responses(source, &body, model);
    }
    let mut result = match (source, target) {
        (Gemini, _) => return body,
        (OpenAi, Gemini) => gemini::completion(body),
        (Claude, Gemini) if collected_model.is_none() => {
            let mut chat = gemini::completion(body);
            if chat["choices"].is_array() {
                chat = super::translate_response(chat);
                // Claude's usage filter excludes all Gemini-derived Chat Completion counters.
                if let Some(usage) = chat.get_mut("usage").and_then(Value::as_object_mut) {
                    usage.clear();
                }
            }
            return chat;
        }
        (Claude, Gemini) => openai_to_claude::message(gemini::completion(body)),
        (Responses, Gemini) => return responses::response(gemini::completion(body), request),
        (OpenAi, Claude) => claude_to_openai::completion(body),
        (Claude, OpenAi) => openai_to_claude::message(body),
        (OpenAi, Responses) => responses::completion(&body, None),
        (Responses, OpenAi) => return responses::response(body, request),
        (Claude, Responses) => openai_to_claude::message(responses::completion(&body, None)),
        (Responses, Claude) => {
            return responses::response(claude_to_openai::completion(body), request);
        }
        (Responses, Responses) => return body,
        _ => body,
    };
    if collected_model.is_some() {
        return result;
    }
    if source == OpenAi {
        return super::translate_response(result);
    }
    if result["usage"].is_object() {
        buffer_input(&mut result["usage"]);
    }
    result
}

// Only forced SSE collection uses the final assistant message and raw usage.
pub fn translate_collected_responses(source: RequestFormat, body: &Value, model: &str) -> Value {
    if !body["output"].is_array() || !body["error"].is_null() || body["status"] == "failed" {
        return body.clone();
    }
    match source {
        Responses => body.clone(),
        Gemini => gemini::from_responses(body, model),
        OpenAi => responses::completion(body, Some(model)),
        Claude => openai_to_claude::message(responses::completion(body, Some(model))),
    }
}
