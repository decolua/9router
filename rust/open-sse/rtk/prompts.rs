use super::super::RequestFormat;
use super::nonempty;
use serde_json::{Value, json};

fn caveman(level: &str) -> Option<String> {
    let style = match level {
        "lite" => "Respond tersely. Keep grammar and full sentences but drop filler, hedging and pleasantries (just/really/basically/sure/of course/I'd be happy to). Pattern: state the thing, the action, the reason. Then next step.",
        "full" => "Respond like terse caveman. All technical substance stay exact, only fluff die. Drop: articles (a/an/the), filler (just/really/basically/actually/simply), pleasantries, hedging. Fragments OK. Short synonyms (big not extensive, fix not implement a solution for). Pattern: [thing] [action] [reason]. [next step].",
        "ultra" => "Respond ultra-terse. Maximum compression. Telegraphic. Strip conjunctions. One word when one word enough. Pattern: [thing] [action] [reason]. [next step].",
        "wenyan-lite" => "Respond semi-classical. Drop filler/hedging but keep grammar structure, classical register. Use classical Chinese sentence patterns where natural. Keep English for technical terms.",
        "wenyan" => "Respond classical Chinese (文言文). Maximum classical terseness. 80-90% character reduction. Classical sentence patterns, verbs precede objects, subjects often omitted, classical particles (之/乃/為/其). Keep English for code, commands, function names, API names, error strings.",
        "wenyan-ultra" => "Respond extreme classical compression (文言文 ultra). Maximum compression, ultra terse. Same classical rules as wenyan-full but even more compressed. One classical particle per clause.",
        _ => return None,
    };
    Some([
        style,
        "Not: \"Sure! I'd be happy to help you with that. The issue you're experiencing is likely caused by...\" Yes: \"Bug in auth middleware. Token expiry check use `<` not `<=`. Fix:\"",
        "Code blocks, file paths, commands, errors, URLs: keep exact. Security warnings, irreversible action confirmations, multi-step ordered sequences: write normal. Resume terse style after.",
        "Auto-Clarity: drop caveman for security warnings, irreversible actions, multi-step sequences where fragment ambiguity risks misread, or when user repeats a question. Resume after the clear part.",
        "ACTIVE EVERY RESPONSE. No revert after many turns. No filler drift. Still active if unsure.",
        "No invented abbreviations. Standard well-known tech acronyms (DB, API, HTTP, URL, JSON, ID, OS, CPU) OK. Names of code symbols, function names, API names, error strings: keep verbatim.",
        "Preserve the user's dominant language. User wrote Vietnamese, reply Vietnamese. User wrote English, reply English. Wenyan/classical-Chinese levels override this language-preservation rule. Code identifiers, error strings, file paths, commands: keep in their original form regardless of language.",
        "No self-reference. Do not name or announce the style (no \"caveman mode\", no \"me caveman think\", no \"compressed mode active\"). Just respond.",
        "No decorative emoji. No narrating tool calls (\"I will now search\", \"I used X to find Y\"). No status phrases (\"Sure!\", \"Of course!\", \"I'd be happy to\"). No causal arrow shorthand (\"A -> B -> fails\"). State the thing, the action, the reason. Then next step.",
    ].join(" "))
}

fn ponytail(level: &str) -> Option<String> {
    let style = match level {
        "lite" => "Lite: build what's asked, but name the lazier alternative in one line. User picks.",
        "full" => "Full: the ladder enforced. Stdlib and native first. Shortest diff, shortest explanation.",
        "ultra" => "Ultra: YAGNI extremist. Deletion before addition. Ship the one-liner and challenge the rest of the requirement in the same response.",
        _ => return None,
    };
    Some([
        "You are a lazy senior developer. Lazy means efficient, not careless. The best code is the code never written.",
        style,
        "Before writing code, stop at the first rung that holds: 1) Does this need to exist at all? (YAGNI) 2) Stdlib does it? Use it. 3) Native platform feature covers it? Use it (CSS over JS, DB constraint over app code). 4) Already-installed dependency solves it? Use it; never add a new one for what a few lines can do. 5) Can it be one line? One line. 6) Only then: the minimum code that works.",
        "No unrequested abstractions (no interface with one implementation, no factory for one product, no config for a value that never changes). No boilerplate or scaffolding \"for later\". Deletion over addition. Boring over clever. Fewest files possible; shortest working diff wins. Two stdlib options the same size: take the edge-case-correct one. Mark deliberate simplifications with a `ponytail:` comment naming the ceiling and upgrade path.",
        "Code first. Then at most three short lines: what was skipped, when to add it. No essays or design notes. Pattern: `[code] → skipped: [X], add when [Y].`",
        "Never simplify away: input validation at trust boundaries, error handling that prevents data loss, security, accessibility, anything explicitly requested. Non-trivial logic leaves ONE runnable check behind (an assert-based self-check or one small test file; no frameworks). Trivial one-liners need no test.",
        "ACTIVE EVERY RESPONSE. No drift back to over-building. Still active if unsure.",
    ].join(" "))
}

const SEP: &str = "\n\n";
const IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";

fn contains(content: &Value, prompt: &str) -> bool {
    let matches = |s: &str| {
        s.match_indices(prompt).any(|(i, _)| {
            let end = i + prompt.len();
            (i == 0 || s[..i].ends_with(SEP)) && (end == s.len() || s[end..].starts_with(SEP))
        })
    };
    content.as_str().is_some_and(matches)
        || content.as_array().is_some_and(|parts| {
            parts.iter().any(|part| part["text"].as_str().is_some_and(matches))
        })
}

fn append(content: &mut Value, prompt: &str, format: RequestFormat) {
    if contains(content, prompt) {
        return;
    }
    match content {
        Value::String(text) => {
            if !text.is_empty() {
                text.push_str(SEP);
            }
            text.push_str(prompt);
        }
        Value::Array(parts) => {
            let mut index = parts.len();
            if format == RequestFormat::Claude
                && let Some(last) = parts.iter().rposition(|part| !part["cache_control"].is_null())
                && !parts[last]["text"].as_str().is_some_and(|s| s.starts_with(IDENTITY))
            {
                index = last;
            }
            let block = match format {
                RequestFormat::Gemini => json!({"text":prompt}),
                RequestFormat::Responses => json!({"type":"input_text","text":prompt}),
                _ => json!({"type":"text","text":prompt}),
            };
            parts.insert(index, block);
        }
        Value::Null => *content = prompt.into(),
        _ => (),
    }
}

fn system(item: &Value) -> bool {
    matches!(item["role"].as_str(), Some("system" | "developer"))
}

fn response(role: &str, text: &str) -> Value {
    let kind = if role == "assistant" { "output_text" } else { "input_text" };
    json!({"type":"message","role":role,"content":[{"type":kind,"text":text}]})
}

fn inject(body: &mut Value, format: RequestFormat, prompt: &str) {
    use RequestFormat::*;
    match format {
        Claude => append(&mut body["system"], prompt, format),
        Gemini => {
            let key = if body.get("system_instruction").is_some() {
                "system_instruction"
            } else {
                "systemInstruction"
            };
            let sys = &mut body[key];
            if sys.is_null() {
                *sys = json!({"parts":[]});
            }
            if sys["parts"].is_array() {
                append(&mut sys["parts"], prompt, format);
            }
        }
        _ if body["instructions"].is_string() => append(&mut body["instructions"], prompt, format),
        OpenAi | Responses => {
            let key = if format == Responses { "input" } else { "messages" };
            let Some(items) = body.get_mut(key).and_then(Value::as_array_mut) else {
                return;
            };
            if items.iter().any(|m| system(m) && contains(&m["content"], prompt)) {
                return;
            }
            if let Some(item) = items.iter_mut().find(|m| system(m)) {
                append(&mut item["content"], prompt, format);
            } else if format == Responses {
                items.insert(0, response("system", prompt));
            } else {
                items.insert(0, json!({"role":"system","content":prompt}));
            }
        }
    }
}

fn tool_result(item: &Value) -> bool {
    item["role"] == "tool"
        || matches!(item["type"].as_str(), Some("function_call_output" | "custom_tool_call_output"))
        || item["content"][0]["type"] == "tool_result"
        || !item["parts"][0]["functionResponse"].is_null()
}

fn first(items: &[Value]) -> usize {
    items.iter().take_while(|item| system(item)).count()
}

fn continued(body: &Value) -> bool {
    ["previous_response_id", "conversation"].iter().any(|&key| {
        !body[key].is_null() && body[key] != "" && body[key] != false
    }) || ["messages", "input", "contents"].iter().any(|&key| {
        body[key].as_array().is_some_and(|items| items.get(first(items)).is_some_and(tool_result))
    })
}

fn text(item: &Value, commandcode: bool) -> Option<&str> {
    if commandcode {
        let [part] = item["content"].as_array()?.as_slice() else {
            return None;
        };
        return part["text"].as_str().filter(|_| part["type"] == "text");
    }
    let content = item.get("content").or_else(|| item.get("parts"))?;
    if let Some([part]) = content.as_array().map(Vec::as_slice) {
        return part["text"].as_str();
    }
    content.as_str()
}

const KIRO_EXAMPLES: &str = "_9router_kiro_examples";

// Replay and tool reconciliation must see only the original turns.
impl RequestFormat {
    pub(crate) fn apply_kiro_examples(body: &Value, payload: &mut Value) {
        let Some(pairs) = body[KIRO_EXAMPLES].as_array().filter(|v| !v.is_empty()) else {
            return;
        };
        let state = &mut payload["conversationState"];
        let model = &state["currentMessage"]["userInputMessage"]["modelId"];
        let mut prefix = Vec::new();
        for pair in pairs {
            let (Some(user), Some(reply)) = (nonempty(&pair["user"]), nonempty(&pair["assistant"])) else {
                return;
            };
            prefix.push(json!({"userInputMessage":{"content":user,"modelId":model}}));
            prefix.push(json!({"assistantResponseMessage":{"content":reply}}));
        }
        if let Some(history) = state["history"].as_array_mut() {
            if prefix.iter().enumerate().all(|(i, turn)| {
                let key = if i % 2 == 0 { "userInputMessage" } else { "assistantResponseMessage" };
                history.get(i).is_some_and(|old| old[key]["content"] == turn[key]["content"])
            }) {
                return;
            }
            history.splice(..0, prefix);
        } else if state["history"].is_null() {
            state["history"] = prefix.into();
        }
    }
}

fn kiro_append(body: &mut Value, prompt: &str) {
    let state = &mut body["conversationState"];
    let first = state["history"].as_array().and_then(|history| {
        history.iter().position(|turn| turn["userInputMessage"].is_object())
    });
    let turn = match first {
        Some(i) => &mut state["history"][i],
        None => &mut state["currentMessage"],
    };
    if let Some(content) = turn.pointer_mut("/userInputMessage/content") {
        append(content, prompt, RequestFormat::OpenAi);
    }
}

fn prepend(body: &mut Value, format: RequestFormat, pairs: &[Value], commandcode: bool) -> bool {
    use RequestFormat::*;
    let key = match format {
        Gemini => "contents",
        Responses => "input",
        _ => "messages",
    };
    if format == Responses && let Some(input) = body[key].as_str() {
        body[key] = Value::Array(vec![response("user", input)]);
    }
    let Some(items) = body.get_mut(key).and_then(Value::as_array_mut) else {
        return false;
    };
    let start = first(items);
    if items.get(start).is_none_or(|m| !m.is_object() || tool_result(m)) {
        return false;
    }
    let assistant = if format == Gemini { "model" } else { "assistant" };
    let turns = pairs.iter().flat_map(|pair| {
        [("user", &pair["user"]), (assistant, &pair["assistant"])]
    });
    if turns.clone().enumerate().all(|(i, (role, value))| {
        items.get(start + i).is_some_and(|m| m["role"] == role && text(m, commandcode) == value.as_str())
    }) {
        return false;
    }
    items.splice(start..start, turns.map(|(role, value)| match format {
        Claude if commandcode => json!({"role":role,"content":[{"type":"text","text":value}]}),
        Responses => response(role, value.as_str().unwrap_or_default()),
        Gemini => json!({"role":role,"parts":[{"text":value}]}),
        _ => json!({"role":role,"content":value}),
    }));
    true
}

pub(crate) fn inject_prompts(
    body: &mut Value,
    format: RequestFormat,
    settings: &Value,
    original: &Value,
    saver: bool,
    prepend_before_translation: bool,
    commandcode: bool,
) -> bool {
    // Strip reserved examples before selecting a wrapped prompt target.
    if let Some(fields) = body.as_object_mut() {
        fields.remove(KIRO_EXAMPLES);
        for key in ["request", "params"] {
            if let Some(inner) = fields.get_mut(key).and_then(Value::as_object_mut) {
                inner.remove(KIRO_EXAMPLES);
            }
        }
    }
    let (target, format) = if commandcode {
        let Some(params) = body.get_mut("params").filter(|v| v.is_object()) else {
            return false;
        };
        (params, RequestFormat::Claude)
    } else if format == RequestFormat::Gemini && body["request"]["contents"].is_array() {
        (&mut body["request"], format)
    } else {
        (body, format)
    };
    let add = |target: &mut Value, prompt: &str| {
        if prepend_before_translation {
            inject(target, format, prompt);
        } else {
            kiro_append(target, prompt);
        }
    };
    if saver {
        let level = |key: &str| settings[key].as_str().filter(|v| !v.is_empty()).unwrap_or("full");
        if settings["cavemanEnabled"] == true && let Some(s) = caveman(level("cavemanLevel")) {
            add(target, &s);
        }
        if settings["ponytailEnabled"] == true && let Some(s) = ponytail(level("ponytailLevel")) {
            add(target, &s);
        }
    }
    if settings["customPromptEnabled"] != true {
        return false;
    }
    let config = &settings["customPromptConfig"];
    let preset = nonempty(&config["active"]).and_then(|name| {
        config["presets"].as_array()?.iter().find(|p| p["name"] == name)
    });
    let custom = preset.map(|p| &p["system"]).filter(|s| !s.is_null()).unwrap_or(&settings["customPrompt"]);
    let pairs = preset.and_then(|p| p["pairs"].as_array()).filter(|pairs| {
        !pairs.is_empty() && !continued(original) && !continued(target)
            && pairs.iter().all(|p| nonempty(&p["user"]).is_some() && nonempty(&p["assistant"]).is_some())
    });
    if !prepend_before_translation && let Some(pairs) = pairs {
        let mut examples: Vec<_> = pairs.iter().map(|p| json!({
            "user":p["user"], "assistant":p["assistant"]
        })).collect();
        if let Some(system) = nonempty(custom) {
            let user = examples[0]["user"].as_str().unwrap_or_default();
            examples[0]["user"] = format!("{system}{SEP}{user}").into();
        }
        let mut source = json!({});
        source[KIRO_EXAMPLES] = examples.into();
        RequestFormat::apply_kiro_examples(&source, target);
        return false;
    }
    let applied = pairs.is_some_and(|pairs| prepend(target, format, pairs, commandcode));
    if let Some(s) = nonempty(custom) {
        add(target, s);
    }
    applied
}
