// Port of the pure data-transform half of src/mitm/handlers/kiro.js:
// CodeWhisperer (AWS) request shape → OpenAI messages[], and OpenAI SSE
// chunks → Kiro's binary EventStream events. No I/O here — the HTTP
// dispatch to 9Router's own /v1/chat/completions lives in `mod.rs`.
use super::event_stream::{build_frame, initial_response_frame};
use bytes::Bytes;
use serde_json::{Value, json};

const INLINE_IMAGE_FORMATS: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpeg", "image/jpeg"),
    ("jpg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
];

fn safe_args_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "{}".to_owned(),
        other => other.to_string(),
    }
}

fn convert_user_input_message(uim: &Value, out: &mut Vec<Value>) {
    let tool_results = uim["userInputMessageContext"]["toolResults"].as_array().cloned().unwrap_or_default();
    for tr in &tool_results {
        let text = tr["content"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| c["text"].as_str().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n");
        out.push(json!({
            "role": "tool",
            "tool_call_id": tr["toolUseId"].as_str().unwrap_or(""),
            "content": text,
        }));
    }

    let image_parts: Vec<Value> = uim["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|image| {
            let format = image["format"].as_str()?;
            let (_, mime) = INLINE_IMAGE_FORMATS.iter().find(|&&(f, _)| f == format)?;
            let bytes = image["source"]["bytes"].as_str().filter(|s| !s.is_empty())?;
            Some(json!({
                "type": "image_url",
                "image_url": { "url": format!("data:{mime};base64,{bytes}") },
            }))
        })
        .collect();

    let text = uim["content"].as_str().unwrap_or("").trim();
    if !image_parts.is_empty() {
        let mut content = Vec::new();
        if !text.is_empty() {
            content.push(json!({"type": "text", "text": text}));
        }
        content.extend(image_parts);
        out.push(json!({"role": "user", "content": content}));
    } else if !text.is_empty() || tool_results.is_empty() {
        out.push(json!({"role": "user", "content": text}));
    }
}

fn convert_assistant_response_message(arm: &Value) -> Value {
    let tool_uses = arm["toolUses"].as_array().cloned().unwrap_or_default();
    if !tool_uses.is_empty() {
        let tool_calls: Vec<Value> = tool_uses
            .iter()
            .enumerate()
            .map(|(i, tu)| {
                json!({
                    "id": tu["toolUseId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
                        .unwrap_or_else(|| format!("call_{i}")),
                    "type": "function",
                    "function": {
                        "name": tu["name"].as_str().unwrap_or(""),
                        "arguments": safe_args_string(&tu["input"]),
                    },
                })
            })
            .collect();
        return json!({
            "role": "assistant",
            // JS: `content: arm.content || null` — an empty string is falsy too.
            "content": arm["content"].as_str().filter(|s| !s.is_empty()),
            "tool_calls": tool_calls,
        });
    }
    json!({"role": "assistant", "content": arm["content"].as_str().unwrap_or("")})
}

/// Matches Node's `codeWhispererToMessages`.
pub(crate) fn code_whisperer_to_messages(body: &Value) -> Vec<Value> {
    let cs = &body["conversationState"];
    let mut messages = Vec::new();
    for item in cs["history"].as_array().into_iter().flatten() {
        if !item["userInputMessage"].is_null() {
            convert_user_input_message(&item["userInputMessage"], &mut messages);
        } else if !item["assistantResponseMessage"].is_null() {
            messages.push(convert_assistant_response_message(&item["assistantResponseMessage"]));
        }
    }
    let current = &cs["currentMessage"]["userInputMessage"];
    if !current.is_null() {
        convert_user_input_message(current, &mut messages);
    }
    messages
}

/// Matches Node's `extractTools`.
pub(crate) fn extract_tools(body: &Value) -> Vec<Value> {
    let cs = &body["conversationState"];
    let from_current = cs["currentMessage"]["userInputMessage"]["userInputMessageContext"]["tools"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let tools = if !from_current.is_empty() {
        from_current
    } else {
        cs["history"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|h| h["userInputMessage"]["userInputMessageContext"]["tools"].as_array().cloned())
            .unwrap_or_default()
    };
    tools
        .iter()
        .map(|item| {
            let spec = if item["toolSpecification"].is_object() { &item["toolSpecification"] } else { item };
            let name = spec["name"].as_str().unwrap_or("");
            json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": spec["description"].as_str().map(str::to_owned)
                        .unwrap_or_else(|| format!("Tool: {}", if name.is_empty() { "unknown" } else { name })),
                    "parameters": if spec["inputSchema"]["json"].is_object() { spec["inputSchema"]["json"].clone() }
                        else { json!({"type": "object", "properties": {}, "required": []}) },
                },
            })
        })
        .collect()
}

// AWS EventStream signature sanity check — matches Node's `isBinaryEventStream`.
pub(crate) fn is_binary_event_stream(buf: &[u8]) -> bool {
    if buf.len() < 12 {
        return false;
    }
    let total_len = u32::from_be_bytes(buf[0..4].try_into().unwrap()) as usize;
    let headers_len = u32::from_be_bytes(buf[4..8].try_into().unwrap()) as usize;
    total_len > 12 && total_len < 1_000_000 && headers_len < total_len.saturating_sub(12)
}

#[derive(Default)]
pub(crate) struct KiroState {
    model_id: Option<String>,
    tool_call_init: std::collections::BTreeMap<u64, (String, String)>, // index -> (id, name)
    has_tool_calls: bool,
    finish_sent: bool,
    usage: Option<Value>,
    in_think: bool,
    think_buf: String,
    initial_sent: bool,
}

impl KiroState {
    pub(crate) fn new(model_id: &str) -> Self {
        Self { model_id: (!model_id.is_empty()).then(|| model_id.to_owned()), ..Default::default() }
    }
}

/// Extract `<thinking>`/`<think>` blocks from text, matching Node's
/// `extractThinking`, including buffering an opening tag split across chunks.
fn extract_thinking(text: &str, state: &mut KiroState) -> (Option<String>, Option<String>) {
    if text.is_empty() {
        return (None, None);
    }
    let mut working = text.to_owned();
    if state.in_think && !state.think_buf.is_empty() {
        working = std::mem::take(&mut state.think_buf) + &working;
        state.in_think = false;
    }

    let (tag, start) = ["<thinking>", "<think>"]
        .iter()
        .filter_map(|&tag| working.find(tag).map(|idx| (tag, idx)))
        .min_by_key(|&(_, idx)| idx)
        .unzip();
    let (Some(tag), Some(start_idx)) = (tag, start) else {
        return (None, Some(working).filter(|s| !s.is_empty()));
    };
    let close_tag = if tag == "<think>" { "</think>" } else { "</thinking>" };
    let Some(close_rel) = working[start_idx + tag.len()..].find(close_tag) else {
        state.in_think = true;
        let before = working[..start_idx].trim().to_owned();
        state.think_buf = working[start_idx..].to_owned();
        return (None, (!before.is_empty()).then_some(before));
    };
    let close_idx = start_idx + tag.len() + close_rel;
    let thinking = working[start_idx + tag.len()..close_idx].to_owned();
    let before = working[..start_idx].trim();
    let after = working[close_idx + close_tag.len()..].trim();
    let rest = format!("{before}{after}");
    let (_, recursed_text) = if rest.is_empty() {
        (None, None)
    } else {
        let mut scratch = KiroState::default();
        extract_thinking(&rest, &mut scratch)
    };
    (
        (!thinking.is_empty()).then_some(thinking),
        recursed_text.filter(|s| !s.is_empty()),
    )
}

fn with_initial_frame(state: &mut KiroState, mut frames: Vec<Bytes>) -> Vec<Bytes> {
    if state.initial_sent {
        return frames;
    }
    state.initial_sent = true;
    let mut out = vec![initial_response_frame()];
    out.append(&mut frames);
    out
}

fn emit_finish(state: &mut KiroState) -> Vec<Bytes> {
    let mut frames = Vec::new();
    if state.has_tool_calls {
        for (id, name) in state.tool_call_init.values() {
            frames.push(build_frame("toolUseEvent", &json!({"name": name, "stop": true, "toolUseId": id}), "application/json"));
        }
    } else {
        frames.push(build_frame("messageStopEvent", &json!({}), "application/json"));
    }
    state.finish_sent = true;
    if let Some(usage) = state.usage.take() {
        frames.push(build_frame(
            "usageEvent",
            &json!({
                "inputTokens": usage["prompt_tokens"].as_i64().unwrap_or(0),
                "outputTokens": usage["completion_tokens"].as_i64().unwrap_or(0),
            }),
            "application/json",
        ));
    }
    state.tool_call_init.clear();
    frames
}

/// Convert one OpenAI SSE chunk (or `None` to flush at stream end) into zero
/// or more EventStream binary frames. Matches Node's `convertOpenAIToKiro`.
pub(crate) fn convert_openai_chunk(chunk: Option<&Value>, state: &mut KiroState) -> Vec<Bytes> {
    let Some(chunk) = chunk else {
        if state.finish_sent {
            return Vec::new();
        }
        if state.in_think && !state.think_buf.is_empty() {
            state.in_think = false;
            let thinking = std::mem::take(&mut state.think_buf);
            let model_id = state.model_id.clone().unwrap_or_else(|| "kiro-unknown".into());
            let frame = build_frame("reasoningContentEvent", &json!({"content": thinking, "modelId": model_id}), "application/json");
            return with_initial_frame(state, vec![frame]);
        }
        let frame = build_frame("messageStopEvent", &json!({}), "application/json");
        return with_initial_frame(state, vec![frame]);
    };

    let mut frames = Vec::new();
    let choice = &chunk["choices"][0];
    let delta = &choice["delta"];

    if state.model_id.is_none()
        && let Some(model) = chunk["model"].as_str().filter(|s| !s.is_empty())
    {
        state.model_id = Some(model.to_owned());
    }
    let model_id = state.model_id.clone().unwrap_or_else(|| "unknown".into());

    if !chunk["usage"].is_null() {
        state.usage = Some(chunk["usage"].clone());
    }

    if let Some(tool_calls) = delta["tool_calls"].as_array() {
        state.has_tool_calls = true;
        for tc in tool_calls {
            let idx = tc["index"].as_u64().unwrap_or(0);
            if let (Some(id), Some(name)) = (tc["id"].as_str(), tc["function"]["name"].as_str())
                && !state.tool_call_init.contains_key(&idx)
            {
                state.tool_call_init.insert(idx, (id.to_owned(), name.to_owned()));
                frames.push(build_frame("toolUseEvent", &json!({"name": name, "toolUseId": id}), "application/json"));
            }
            if let Some(args) = tc["function"]["arguments"].as_str().filter(|s| !s.is_empty()) {
                let (id, name) = state
                    .tool_call_init
                    .get(&idx)
                    .cloned()
                    .unwrap_or_else(|| (tc["id"].as_str().unwrap_or("").to_owned(), tc["function"]["name"].as_str().unwrap_or("").to_owned()));
                frames.push(build_frame("toolUseEvent", &json!({"input": args, "name": name, "toolUseId": id}), "application/json"));
            }
        }
    }

    if let Some(reasoning) = delta["reasoning_content"].as_str().filter(|s| !s.is_empty()) {
        frames.push(build_frame("reasoningContentEvent", &json!({"content": reasoning, "modelId": model_id}), "application/json"));
    }

    if let Some(content) = delta["content"].as_str().filter(|s| !s.is_empty()) {
        let (thinking, text) = extract_thinking(content, state);
        if let Some(thinking) = thinking {
            frames.push(build_frame("reasoningContentEvent", &json!({"content": thinking, "modelId": model_id}), "application/json"));
        }
        if let Some(text) = text {
            frames.push(build_frame("assistantResponseEvent", &json!({"content": text, "modelId": model_id}), "application/json"));
        }
    }

    if !choice["finish_reason"].is_null() {
        frames.extend(emit_finish(state));
    }

    if frames.is_empty() {
        if !state.initial_sent {
            return with_initial_frame(state, Vec::new());
        }
        return Vec::new();
    }
    with_initial_frame(state, frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_turn_with_tool_results_and_text_emits_tool_then_user() {
        let body = json!({"conversationState": {"currentMessage": {"userInputMessage": {
            "content": "what now",
            "userInputMessageContext": {"toolResults": [{"toolUseId": "t1", "content": [{"text": "42"}]}]},
        }}}});
        let messages = code_whisperer_to_messages(&body);
        assert_eq!(messages, vec![
            json!({"role": "tool", "tool_call_id": "t1", "content": "42"}),
            json!({"role": "user", "content": "what now"}),
        ]);
    }

    #[test]
    fn tool_only_turn_emits_no_empty_user_message() {
        let body = json!({"conversationState": {"currentMessage": {"userInputMessage": {
            "content": "",
            "userInputMessageContext": {"toolResults": [{"toolUseId": "t1", "content": [{"text": "ok"}]}]},
        }}}});
        let messages = code_whisperer_to_messages(&body);
        assert_eq!(messages, vec![json!({"role": "tool", "tool_call_id": "t1", "content": "ok"})]);
    }

    #[test]
    fn assistant_turn_with_tool_uses_gets_tool_calls() {
        let arm = json!({"toolUses": [{"toolUseId": "call_1", "name": "search", "input": {"q": "rust"}}]});
        let msg = convert_assistant_response_message(&arm);
        assert_eq!(msg["tool_calls"][0]["function"]["name"], "search");
        assert_eq!(msg["tool_calls"][0]["function"]["arguments"], "{\"q\":\"rust\"}");
    }

    #[test]
    fn extract_tools_prefers_current_message_tools_over_history() {
        let body = json!({"conversationState": {
            "currentMessage": {"userInputMessage": {"userInputMessageContext": {"tools": [
                {"toolSpecification": {"name": "a", "inputSchema": {"json": {"type": "object"}}}}
            ]}}},
            "history": [{"userInputMessage": {"userInputMessageContext": {"tools": [
                {"toolSpecification": {"name": "b"}}
            ]}}}],
        }});
        let tools = extract_tools(&body);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["function"]["name"], "a");
    }

    #[test]
    fn binary_event_stream_signature_detection() {
        assert!(!is_binary_event_stream(b"{}"));
        assert!(!is_binary_event_stream(&[0u8; 11]));
        let plausible = build_frame("x", &json!({}), "application/json");
        assert!(is_binary_event_stream(&plausible));
    }

    #[test]
    fn text_delta_emits_assistant_response_event_with_initial_frame_first() {
        let mut state = KiroState::new("claude-x");
        let chunk = json!({"model": "claude-x", "choices": [{"delta": {"content": "hi"}}]});
        let frames = convert_openai_chunk(Some(&chunk), &mut state);
        assert_eq!(frames.len(), 2, "initial-response + assistantResponseEvent");
        assert!(state.initial_sent);
    }

    #[test]
    fn thinking_block_is_split_from_visible_text() {
        let mut state = KiroState::new("m");
        let chunk = json!({"choices": [{"delta": {"content": "<thinking>plan</thinking>answer"}}]});
        let frames = convert_openai_chunk(Some(&chunk), &mut state);
        // initial-response, reasoningContentEvent, assistantResponseEvent
        assert_eq!(frames.len(), 3);
    }

    #[test]
    fn thinking_block_without_a_closing_tag_yet_is_buffered_across_chunks() {
        // Node's extractThinking only recognizes a COMPLETE opening tag
        // substring (`/<thinking>|<think>/`); a tag split mid-marker (e.g.
        // "<thin" + "king>") is not detected at all and both halves surface
        // as plain text — that's Node's real behavior, not a gap to fix here.
        // Buffering kicks in once a complete opening tag is seen but its
        // closing tag hasn't arrived yet.
        let mut state = KiroState::new("m");
        let first = json!({"choices": [{"delta": {"content": "<thinking>partial"}}]});
        let frames1 = convert_openai_chunk(Some(&first), &mut state);
        assert!(frames1.len() <= 1, "no visible text yet, only the initial frame at most");
        assert!(state.in_think && state.think_buf.contains("partial"), "open tag without a close must be buffered");

        let second = json!({"choices": [{"delta": {"content": " thought</thinking>answer"}}]});
        let frames2 = convert_openai_chunk(Some(&second), &mut state);
        // reasoningContentEvent (full buffered thinking) + assistantResponseEvent ("answer")
        assert_eq!(frames2.len(), 2, "{frames2:?}");
    }

    #[test]
    fn finish_reason_with_tool_calls_emits_stop_per_tool_and_usage() {
        let mut state = KiroState::new("m");
        let start = json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "search", "arguments": ""}}]}}]});
        convert_openai_chunk(Some(&start), &mut state);
        let finish = json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}], "usage": {"prompt_tokens": 3, "completion_tokens": 5}});
        let frames = convert_openai_chunk(Some(&finish), &mut state);
        assert!(!frames.is_empty());
        assert!(state.finish_sent);
    }

    #[test]
    fn flush_after_finish_sent_emits_nothing() {
        let mut state = KiroState::new("m");
        state.finish_sent = true;
        assert!(convert_openai_chunk(None, &mut state).is_empty());
    }
}
