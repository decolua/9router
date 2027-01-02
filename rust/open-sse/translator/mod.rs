mod request;
pub(crate) use request::{commandcode, gemini_to_interactions_body, kiro, ollama, prefetch};
pub(crate) mod response;
use super::utils::{buffered_usage, normalize_envelope};
pub use request::{
    RequestFormat, RequestOptions, add_default_thinking, normalize_claude_passthrough,
    prepare_claude_request, translate_request_between, apply_thinking, max_output,
};
pub use response::gemini::gemini_usage;
pub use response::{
    translate_collected_responses, translate_response_between, translate_response_for_request,
};
use serde_json::{Value, json};
#[path = "../rtk/mod.rs"]
pub mod rtk;
pub use super::transformer::{
    ChatCollector, ChatStream, STREAM_STALL_TIMEOUT, parse_sse_to_openai_response, stream_chat,
};

// Shared response codec only; request envelopes are provider-specific.
pub(crate) fn response_format(format: &str, fallback: RequestFormat) -> RequestFormat {
    match format {
        "gemini" | "vertex" | "gemini-cli" | "antigravity" => RequestFormat::Gemini,
        _ => fallback,
    }
}

fn sanitize(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(*c, '_' | '-'))
        .collect()
}

fn tool_id(value: &Value, i: usize, j: usize, name: &Value) -> String {
    let id = sanitize(value.as_str().unwrap_or_default());
    if !id.is_empty() {
        return id;
    }
    let suffix = name
        .as_str()
        .filter(|n| !n.is_empty())
        .map(|n| format!("_{}", sanitize(n)))
        .unwrap_or_default();
    format!("call_msg{i}_tc{j}{suffix}")
}

fn repair_tools(msg: &mut Value, i: usize) {
    if msg["role"] == "assistant" {
        for (j, call) in msg
            .get_mut("tool_calls")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .enumerate()
        {
            if !call.is_object() {
                continue;
            }
            call["id"] = tool_id(&call["id"], i, j, &call["function"]["name"]).into();
            if call["type"].as_str().unwrap_or_default().is_empty() {
                call["type"] = "function".into();
            }
            let args = &call["function"]["arguments"];
            if !args.is_null() && !args.is_string() {
                call["function"]["arguments"] = args.to_string().into();
            }
        }
    } else if msg["role"] == "tool" && msg["tool_call_id"].is_string() {
        msg["tool_call_id"] = tool_id(&msg["tool_call_id"], i, 0, &Value::Null).into();
    }
    for (j, part) in msg
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        let key = match part["type"].as_str() {
            Some("tool_use") => "id",
            Some("tool_result") => "tool_use_id",
            _ => continue,
        };
        if part[key].is_string() {
            part[key] = tool_id(&part[key], i, j, &part["name"]).into();
        }
    }
}

fn keep_message(msg: &mut Value, preserve_cache: bool) -> bool {
    if msg["role"] == "developer" {
        msg["role"] = "system".into();
    }
    if msg["role"] == "tool" || (msg["role"] == "assistant" && msg["tool_calls"].is_array()) {
        return true;
    }
    if let Some(text) = msg["content"].as_str() {
        return !text.trim().is_empty();
    }
    if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
        parts.retain_mut(|part| {
            if !matches!(
                part["type"].as_str(),
                Some(
                    "text"
                        | "image_url"
                        | "image"
                        | "input_audio"
                        | "audio_url"
                        | "file"
                        | "tool_result"
                )
            ) {
                return false;
            }
            if let Some(fields) = part.as_object_mut() {
                fields.remove("signature");
                if !preserve_cache {
                    fields.remove("cache_control");
                }
            }
            true
        });
        return parts.iter().any(|p| {
            p["type"] != "text" || !p["text"].as_str().unwrap_or_default().trim().is_empty()
        });
    }
    true
}

fn function_tool(tool: &Value, schema: &str) -> Value {
    let params = if tool[schema].is_null() {
        json!({"type":"object","properties":{}})
    } else {
        tool[schema].clone()
    };
    json!({"type":"function","function":{"name":tool["name"],"description":tool["description"].as_str().unwrap_or_default(),"parameters":params}})
}

fn match_tool_ids<'a>(
    calls: impl Iterator<Item = (usize, &'a str, &'a str)>,
    results: &[(usize, usize, &'a str, &'a str)],
) -> Vec<Option<usize>> {
    use std::collections::{HashMap, VecDeque};

    #[derive(Clone, Copy, Eq, Hash, PartialEq)]
    enum Key<'a> {
        Id(&'a str),
        Named(&'a str),
        Anonymous(&'a str),
    }
    #[derive(Default)]
    struct Group {
        slots: Vec<usize>,
        cursor: usize,
        visited: Option<usize>,
    }

    let calls: Vec<_> = calls.collect();
    let mut exact: HashMap<_, VecDeque<usize>> = HashMap::new();
    for (k, &(turn, id, name)) in calls.iter().enumerate() {
        if !id.is_empty() && !name.is_empty() {
            exact.entry((turn, id, name)).or_default().push_back(k);
        }
    }
    // Lock explicit ID + name pairs before considering ambiguous groups.
    let mut matches = vec![None; results.len()];
    let mut owners = vec![None; calls.len()];
    for (r, &(turn, _, id, name)) in results.iter().enumerate() {
        if let Some(k) = exact.get_mut(&(turn, id, name)).and_then(VecDeque::pop_front) {
            matches[r] = Some(k);
            owners[k] = Some(r);
        }
    }
    drop(exact);

    // Index each call at most twice, even when every ID and name repeats.
    let mut keys = HashMap::new();
    let mut groups = Vec::<Group>::new();
    for (k, &(turn, id, name)) in calls.iter().enumerate() {
        if owners[k].is_some() {
            continue;
        }
        let mut add = |key| {
            let g = *keys.entry((turn, key)).or_insert_with(|| {
                groups.push(Group::default());
                groups.len() - 1
            });
            groups[g].slots.push(k);
        };
        if !id.is_empty() {
            add(Key::Id(id));
        }
        if !name.is_empty() {
            add(if id.is_empty() { Key::Anonymous(name) } else { Key::Named(name) });
        }
    }
    let choices: Vec<_> = results.iter().map(|&(turn, _, id, name)| {
        let primary = if id.is_empty() { Key::Named(name) } else { Key::Id(id) };
        [keys.get(&(turn, primary)).copied(), keys.get(&(turn, Key::Anonymous(name))).copied()]
    }).collect();
    drop(keys);

    // Prefer real IDs, then names; a result with an ID can only fall back to an ID-less call.
    for identified in [true, false] {
        for (r, &(_, _, id, _)) in results.iter().enumerate() {
            if matches[r].is_some() || id.is_empty() == identified {
                continue;
            }
            for g in choices[r].into_iter().flatten() {
                let group = &mut groups[g];
                while let Some(&k) = group.slots.get(group.cursor) {
                    group.cursor += 1;
                    if owners[k].is_none() {
                        owners[k] = Some(r);
                        matches[r] = Some(k);
                        break;
                    }
                }
                if matches[r].is_some() {
                    break;
                }
            }
        }
    }

    // Find alternating paths iteratively, expanding each group once per search.
    let mut parent = vec![None; results.len()];
    let mut queue = VecDeque::new();
    let mut explored = Vec::new();
    for root in 0..results.len() {
        if matches[root].is_some() {
            continue;
        }
        queue.clear();
        explored.clear();
        queue.push_back(root);
        'search: while let Some(r) = queue.pop_front() {
            for g in choices[r].into_iter().flatten() {
                let group = &mut groups[g];
                if group.visited == Some(root) || group.slots.is_empty() {
                    continue;
                }
                group.visited = Some(root);
                explored.push(g);
                for &k in &group.slots {
                    if let Some(other) = owners[k] {
                        if !parent[other].is_some_and(|(seen, _)| seen == root) {
                            parent[other] = Some((root, r));
                            queue.push_back(other);
                        }
                        continue;
                    }
                    let (mut result, mut slot) = (r, k);
                    loop {
                        owners[slot] = Some(result);
                        let Some(previous) = matches[result].replace(slot) else { break };
                        slot = previous;
                        result = parent[result].unwrap().1;
                    }
                    break 'search;
                }
            }
        }
        if matches[root].is_none() {
            // A closed set of occupied slots cannot reach a free call in later searches.
            for &g in &explored {
                groups[g].slots.clear();
            }
        }
    }
    matches
}

fn pair_chat_tools(messages: &mut [Value], gemini: bool) -> Vec<bool> {
    use std::collections::HashSet;

    let mut calls = Vec::new();
    let mut results = Vec::new();
    let mut reserved = HashSet::new();
    let mut turn = 0;
    for (i, msg) in messages.iter().enumerate() {
        if msg["role"] != "tool" {
            turn = i;
        }
        if msg["role"] == "assistant" {
            for (j, call) in msg["tool_calls"].as_array().into_iter().flatten().enumerate() {
                if !call.is_object() {
                    continue;
                }
                let id = call["id"].as_str().unwrap_or_default();
                let name = call["function"]["name"].as_str().unwrap_or_default();
                if !id.is_empty() {
                    reserved.insert(id);
                }
                calls.push((i, j, id, name, None));
            }
        } else if msg["role"] == "tool" {
            let id = msg["tool_call_id"].as_str().unwrap_or_default();
            let name = msg["name"].as_str().unwrap_or_default();
            if !id.is_empty() {
                reserved.insert(id);
            }
            results.push((turn, i, id, name));
        }
    }
    let matched = match_tool_ids(
        calls.iter().map(|&(i, _, id, name, _)| (i, id, name)),
        &results,
    );
    for ((_, i, id, _), slot) in results.into_iter().zip(matched) {
        if let Some(k) = slot {
            calls[k].4 = Some((i, id));
        }
    }

    let mut answered = vec![false; messages.len()];
    let mut updates = Vec::new();
    let mut used = HashSet::new();
    let mut serial = 0usize;
    for (i, j, original, name, answer) in calls {
        answered[i] |= answer.is_some();
        let id = if original.is_empty() {
            answer.map_or("", |(_, id)| id)
        } else {
            original
        };
        let mut emitted = id.to_owned();
        if gemini && (id.is_empty() || !used.insert(emitted.clone())) {
            emitted = format!("call_{name}");
            while reserved.contains(emitted.as_str()) || !used.insert(emitted.clone()) {
                serial += 1;
                emitted = format!("call_{name}_{serial}");
            }
        } else if !gemini {
            let Some((_, result_id)) = answer else { continue };
            if !original.is_empty() && !result_id.is_empty() && !sanitize(id).is_empty() {
                continue;
            }
            emitted = tool_id(&Value::String(emitted), i, j, &messages[i]["tool_calls"][j]["function"]["name"]);
        }
        updates.push((i, j, answer.map(|(index, _)| index), emitted));
    }
    if gemini {
        // Unpaired results can carry real IDs that no call emitted.
        used.extend(reserved.into_iter().map(str::to_owned));
    }
    for (i, j, result, id) in updates {
        messages[i]["tool_calls"][j]["id"] = id.clone().into();
        if let Some(index) = result {
            messages[index]["tool_call_id"] = id.into();
        }
    }
    if gemini {
        for msg in messages.iter_mut().filter(|m| m["role"] == "tool") {
            if let Some(fields) = msg.as_object_mut() {
                let name = fields.remove("name").unwrap_or_default();
                if fields["tool_call_id"].as_str().unwrap_or_default().is_empty() {
                    let name = name.as_str().unwrap_or_default();
                    let mut id = format!("call_{name}");
                    while !used.insert(id.clone()) {
                        serial += 1;
                        id = format!("call_{name}_{serial}");
                    }
                    fields.insert("tool_call_id".into(), id.into());
                }
            }
        }
    }
    answered
}

fn normalize_tools(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let answered_later = pair_chat_tools(messages, false);
    for (i, msg) in messages.iter_mut().enumerate() {
        if msg.is_object() {
            repair_tools(msg, i);
        }
    }
    let mut iter = std::mem::take(messages).into_iter().peekable();
    for real_result in answered_later {
        let Some(msg) = iter.next() else { break };
        let mut missing = Vec::new();
        if let Some(next) = iter.peek().filter(|_| msg["role"] == "assistant") {
            let calls = msg["tool_calls"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["id"].as_str());
            let blocks = msg["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "tool_use")
                .filter_map(|b| b["id"].as_str());
            let ids: Vec<_> = calls.chain(blocks).collect();
            let answered = (next["role"] == "tool"
                && next["tool_call_id"]
                    .as_str()
                    .is_some_and(|id| ids.contains(&id)))
                || (next["role"] == "user"
                    && next["content"].as_array().into_iter().flatten().any(|b| {
                        b["type"] == "tool_result"
                            && b["tool_use_id"]
                                .as_str()
                                .is_some_and(|id| ids.contains(&id))
                    }));
            if !answered && !real_result {
                missing.extend(
                    ids.into_iter()
                        .map(|id| json!({"role":"tool","tool_call_id":id,"content":""})),
                );
            }
        }
        messages.push(msg);
        messages.extend(missing);
    }
}

pub fn filter_to_openai_format(body: &mut Value, preserve_cache: bool) {
    normalize_tools(body);
    clean_openai(body, preserve_cache);
}

fn clean_openai(body: &mut Value, preserve_cache: bool) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    messages.retain_mut(|msg| msg.is_object() && keep_message(msg, preserve_cache));
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        if tools.is_empty() {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("tools");
            }
        } else {
            for tool in std::mem::take(tools) {
                if tool["type"] == "function" && tool["function"].is_object() {
                    tools.push(tool);
                } else if tool["name"].is_string()
                    && (tool["input_schema"].is_object() || tool["description"].is_string())
                {
                    tools.push(function_tool(&tool, "input_schema"));
                } else if let Some(list) = tool["functionDeclarations"].as_array() {
                    tools.extend(list.iter().map(|f| function_tool(f, "parameters")));
                } else {
                    tools.push(tool);
                }
            }
        }
    }
    let choice = &body["tool_choice"];
    let converted = match choice["type"].as_str() {
        Some("any") => json!("required"),
        Some("auto") => json!("auto"),
        Some("tool") if choice["name"].is_string() => {
            json!({"type":"function","function":{"name":choice["name"]}})
        }
        _ => return,
    };
    body["tool_choice"] = converted;
}

pub fn translate_request(body: Value, model: &str, stream: bool) -> Value {
    translate_request_between(
        RequestFormat::OpenAi,
        RequestFormat::OpenAi,
        body,
        model,
        stream,
        RequestOptions::default(),
    )
}

pub fn translate_response(mut body: Value) -> Value {
    if !body.is_object() || !body["error"].is_null() {
        return body;
    }
    normalize_envelope(&mut body, false);
    if body["usage"].is_object() {
        body["usage"] = buffered_usage(body["usage"].take());
    }
    for (i, choice) in body
        .get_mut("choices")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if !choice.is_object() {
            continue;
        }
        if i == 0
            && choice["message"]["tool_calls"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
        {
            choice["finish_reason"] = "tool_calls".into();
        }
        if let Some(msg) = choice.get_mut("message").and_then(Value::as_object_mut) {
            if msg.get("reasoning_content").is_some_and(|value| match value {
                Value::Null | Value::Bool(false) => false,
                Value::Number(n) => n.as_f64() != Some(0.0),
                Value::String(s) => !s.is_empty(),
                _ => true,
            }) && msg
                .get("content")
                .is_some_and(|c| c.is_array() || c.as_str().is_some_and(|s| !s.is_empty()))
            {
                msg.remove("reasoning_content");
            }
        }
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_link_and_error_survive_translation() {
        let input = json!({"messages":[
            {"role":"developer","content":"rules"},
            {"role":"assistant","tool_calls":[{"id":"a.b","function":{"name":"read","arguments":{}}}]},
            {"role":"tool","tool_call_id":"a.b","is_error":true,"content":"failed"}
        ],"tools":[]});
        let body = translate_request(input, "model", true);
        assert!(body.get("tools").is_none());
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[1]["tool_calls"][0]["function"]["arguments"], "{}");
        assert_eq!(
            messages[2]["tool_call_id"],
            messages[1]["tool_calls"][0]["id"]
        );
        assert_eq!(messages[2]["is_error"], true);
    }

    #[test]
    fn json_keeps_reasoning_only_when_needed() {
        let result = translate_response(json!({"choices":[
            {"message":{"content":"","reasoning_content":"thought"}},
            {"message":{"content":"answer","reasoning_content":"thought"}}
        ],"usage":{"prompt_tokens":3,"completion_tokens":1}}));
        assert_eq!(result["usage"]["total_tokens"], 2004);
        assert_eq!(
            result["choices"][0]["message"]["reasoning_content"],
            "thought"
        );
        assert!(
            result["choices"][1]["message"]
                .get("reasoning_content")
                .is_none()
        );
    }
}
