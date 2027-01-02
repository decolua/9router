use super::dedicated::{Input, SearchAuth, SearchDraft, SearchError};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use std::time::Instant;

pub(super) fn config(id: &str) -> Option<(&'static str, &'static str)> {
    Some(match id {
        "gemini" => (
            "gemini-2.5-flash",
            "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        ),
        "antigravity" => (
            "gemini-2.5-flash",
            "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
        ),
        "openai" => ("gpt-4o-mini", "https://api.openai.com/v1/chat/completions"),
        "xai" => ("grok-4.20-reasoning", "https://api.x.ai/v1/responses"),
        "kimi" => ("kimi-k3", "https://api.moonshot.cn/v1/chat/completions"),
        "minimax" => (
            "MiniMax-M2.7",
            "https://api.minimaxi.com/v1/text/chatcompletion_v2",
        ),
        "perplexity" => ("sonar", "https://api.perplexity.ai/chat/completions"),
        "perplexity-agent" => ("perplexity/sonar", "https://api.perplexity.ai/v1/responses"),
        _ => return None,
    })
}

pub(super) fn prepare(id: &str, query: &str, account: &Value) -> Result<SearchDraft, SearchError> {
    let (model, endpoint) =
        config(id).ok_or(SearchError::new(400, "Unsupported chat-search provider"))?;
    let mut headers = http::HeaderMap::new();
    let mut auth = SearchAuth::Bearer;
    let messages = json!([{"role":"user","content":query}]);
    let tools = json!([{"type":"web_search"}]);
    let body = match id {
        "gemini" => {
            auth = SearchAuth::Header("x-goog-api-key");
            json!({"contents":[{"role":"user","parts":[{"text":query}]}],"tools":[{"google_search":{}}]})
        }
        "antigravity" => {
            let project = account["projectId"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or(SearchError::new(
                    401,
                    "Antigravity account has no projectId — reconnect the account",
                ))?;
            headers.insert(
                "user-agent",
                http::HeaderValue::from_static("antigravity/hub/2.33.0 darwin/arm64"),
            );
            json!({"project":project,"model":model,"userAgent":"antigravity","requestType":"search","request":{"contents":[{"role":"user","parts":[{"text":query}]}],"tools":[{"googleSearch":{}}],"generationConfig":{"temperature":1.0,"maxOutputTokens":8192}}})
        }
        "xai" => json!({"model":model,"input":messages,"tools":tools}),
        "perplexity-agent" => json!({"model":model,"input":query,"tools":tools}),
        "kimi" => {
            json!({"model":model,"messages":messages,"tools":[{"type":"builtin_function","function":{"name":"$web_search"}}]})
        }
        "perplexity" => json!({"model":model,"messages":messages}),
        _ => json!({"model":model,"messages":messages,"tools":tools}),
    };
    let url = url::Url::parse(&endpoint.replace("{model}", model))
        .map_err(|_| SearchError::upstream())?;
    Ok(SearchDraft {
        method: http::Method::POST,
        url,
        headers,
        auth,
        local_origin: None,
        operator_search: false,
        body: Some(body),
    })
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn field<'a>(v: &'a Value, names: &[&str]) -> &'a str {
    names
        .iter()
        .find_map(|k| v[*k].as_str().filter(|s| !s.is_empty()))
        .unwrap_or_default()
}
fn add_citation(rows: &mut Vec<Value>, item: &Value) {
    let url = item.as_str().unwrap_or_else(|| field(item, &["url"]));
    if !url.is_empty() {
        rows.push(json!({"url":url,"title":field(item,&["title"]),"snippet":field(item,&["snippet"]),"content":item["content"].as_str().filter(|s| !s.is_empty())}));
    }
}

fn add_result(rows: &mut Vec<Value>, item: &Value, snippet_keys: &[&str]) {
    let url = field(item, &["url", "link"]);
    if !url.is_empty() {
        rows.push(json!({"url":url,"title":field(item,&["title"]),"snippet":field(item,snippet_keys),"content":null}));
    }
}

const CONTEXT_BEFORE: usize = 150;
const CONTEXT_AFTER: usize = 250;

fn expand(answer: &[u16], segment: &Value) -> Option<String> {
    let start = usize::try_from(segment["startIndex"].as_u64()?).ok()?;
    let end = usize::try_from(segment["endIndex"].as_u64()?).ok()?;
    if answer.is_empty() || start > end {
        return None;
    }
    let left = start.saturating_sub(CONTEXT_BEFORE).min(answer.len());
    let right = end.saturating_add(CONTEXT_AFTER).min(answer.len());
    let mut out = String::from_utf16_lossy(&answer[left..right])
        .trim()
        .to_owned();
    if left > 0 {
        out = format!(
            "...{}",
            out.trim_start_matches(|c: char| !c.is_whitespace())
        );
    }
    if right < answer.len() {
        out = format!("{}...", out.trim_end_matches(|c: char| !c.is_whitespace()));
    }
    (!out.is_empty()).then_some(out)
}

#[derive(Default)]
struct Pieces<'a> {
    snippets: Vec<&'a str>,
    seen: std::collections::HashSet<&'a str>,
    contexts: Vec<std::rc::Rc<str>>,
    expanded: std::collections::HashSet<std::rc::Rc<str>>,
}

fn grounding(candidate: &Value, rows: &mut Vec<Value>, answer: Option<&str>, limit: usize) {
    let meta = &candidate["groundingMetadata"];
    let mut sources = std::collections::HashMap::new();
    let mut indices = Vec::new();
    for chunk in array(&meta["groundingChunks"]) {
        let web = &chunk["web"];
        let url = field(web, &["uri", "url"]);
        let mut pos = None;
        if !url.is_empty() {
            if answer.is_some() {
                pos = sources.get(url).copied();
            }
            if pos.is_none() && rows.len() < limit {
                pos = Some(rows.len());
                sources.insert(url, rows.len());
                rows.push(
                    json!({"url":url,"title":field(web,&["title"]),"snippet":"","content":null}),
                );
            }
        }
        indices.push(pos);
    }
    let Some(answer) = answer else { return };
    // Node slices JavaScript strings by UTF-16 code units.
    let answer: Vec<_> = answer.encode_utf16().collect();
    let mut pieces: Vec<_> = (0..rows.len()).map(|_| Pieces::default()).collect();
    let mut remaining = super::MAX_RESPONSE;
    for support in array(&meta["groundingSupports"]) {
        let segment = &support["segment"];
        let text = field(segment, &["text"]);
        let context: std::rc::Rc<str> = expand(&answer, segment).as_deref().unwrap_or(text).into();
        for i in array(&support["groundingChunkIndices"])
            .iter()
            .filter_map(Value::as_u64)
        {
            let Some(Some(pos)) = usize::try_from(i).ok().and_then(|i| indices.get(i)) else {
                continue;
            };
            let p = &mut pieces[*pos];
            if !text.is_empty() && text.len() <= remaining && p.seen.insert(text) {
                p.snippets.push(text);
                remaining -= text.len();
            }
            if !context.is_empty()
                && context.len() <= remaining
                && p.expanded.insert(context.clone())
            {
                p.contexts.push(context.clone());
                remaining -= context.len();
            }
        }
    }
    for (row, p) in rows.iter_mut().zip(pieces) {
        let snippet = p.snippets.join(" | ");
        let content = p
            .contexts
            .iter()
            .map(|v| v.as_ref())
            .collect::<Vec<&str>>()
            .join("\n\n");
        row["snippet"] = if snippet.trim().is_empty() {
            row["title"].clone()
        } else {
            json!(snippet.trim())
        };
        row["content"] = if content.trim().is_empty() {
            json!(row["snippet"].as_str().filter(|s| !s.is_empty()))
        } else {
            json!(content.trim())
        };
    }
}
fn calls(id: &str, msg: &Value, rows: &mut Vec<Value>) {
    for call in array(&msg["tool_calls"]) {
        let args = &call["function"]["arguments"];
        let parsed;
        let value = if let Some(s) = args.as_str() {
            let Ok(v) = serde_json::from_str::<Value>(s) else {
                continue;
            };
            parsed = v;
            &parsed
        } else {
            args
        };
        let keys: &[&str] = if id == "kimi" {
            &["search_results", "results", "references"]
        } else {
            &["results", "search_results"]
        };
        if let Some(items) = keys.iter().find_map(|k| value[*k].as_array()) {
            for item in items {
                let snippet_keys: &[&str] = if id == "kimi" {
                    &["snippet", "summary"]
                } else {
                    &["snippet"]
                };
                add_result(rows, item, snippet_keys);
            }
        }
    }
}
fn failed(data: &Value) -> bool {
    ["error", "errors"].iter().any(|key| match &data[*key] {
        Value::Null | Value::Bool(false) => false,
        Value::Array(items) => !items.is_empty(),
        Value::String(message) => !message.trim().is_empty(),
        _ => true,
    }) || data["success"] == false
        || data["status"].as_str().is_some_and(|status| {
            ["error", "failed", "failure"]
                .iter()
                .any(|name| status.trim().eq_ignore_ascii_case(name))
        })
}

pub(super) fn finish(
    id: &str,
    input: &Input,
    bytes: &[u8],
    start: Instant,
    latency: u64,
) -> Result<(Value, u64), SearchError> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| SearchError::upstream())?;
    if !raw.is_object()
        || failed(&raw)
        || (id == "antigravity" && failed(&raw["response"]))
        || (id == "minimax" && raw["base_resp"]["status_code"].as_i64().is_some_and(|n| n != 0))
    {
        return Err(SearchError::upstream());
    }
    let data = if id == "antigravity" && raw["response"].is_object() {
        &raw["response"]
    } else {
        &raw
    };
    let limit = input.chat_limit();
    let mut rows = Vec::new();
    let mut text = String::new();
    match id {
        "gemini" | "antigravity" => {
            let c = &data["candidates"][0];
            for part in array(&c["content"]["parts"]) {
                text.push_str(field(part, &["text"]));
            }
            grounding(
                c,
                &mut rows,
                (id == "antigravity").then_some(text.as_str()),
                limit,
            );
        }
        "xai" | "perplexity-agent" => {
            for item in array(&data["output"]) {
                for part in array(&item["content"]) {
                    text.push_str(field(part, &["text"]));
                    for ann in array(&part["annotations"]) {
                        add_citation(
                            &mut rows,
                            if !field(ann, &["url"]).is_empty() {
                                ann
                            } else {
                                &ann["url_citation"]
                            },
                        );
                    }
                }
                if id == "perplexity-agent" {
                    for result in array(&item["results"]) {
                        add_result(&mut rows, result, &["snippet"]);
                    }
                }
            }
        }
        _ => {
            let msg = &data["choices"][0]["message"];
            text.push_str(field(msg, &["content"]));
            if id == "openai" {
                for ann in array(&msg["annotations"]) {
                    let citation = &ann["url_citation"];
                    if !citation.is_object() || rows.len() >= limit {
                        continue;
                    }
                    let mut row = json!({"title":field(citation,&["title"]),"snippet":"","content":null});
                    if let Some(url) = citation.get("url") {
                        if !url.is_null() && !url.is_string() {
                            continue;
                        }
                        row["url"] = url.clone();
                    }
                    rows.push(row);
                }
            }
            if id == "minimax" {
                for item in array(&data["web_search_results"]) {
                    add_result(&mut rows, item, &["snippet", "summary"]);
                }
            }
            if rows.is_empty() && matches!(id, "kimi" | "minimax") {
                calls(id, msg, &mut rows);
            }
        }
    }
    if rows.is_empty() && matches!(id, "openai" | "xai" | "perplexity" | "perplexity-agent") {
        for c in array(&data["citations"]) {
            add_citation(&mut rows, c);
        }
    }
    let stamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    rows.truncate(limit);
    for (i, row) in rows.iter_mut().enumerate() {
        let rank = i + 1;
        let mut result = json!({"title":row["title"],"snippet":row["snippet"],"position":rank,"score":null,"published_at":null,"favicon_url":null,"content":row["content"],"metadata":{},"citation":{"provider":id,"retrieved_at":stamp,"rank":rank},"provider_raw":null});
        if let Some(url) = row.get_mut("url") {
            result["url"] = url.take();
        }
        *row = result;
    }
    let usage = &data["usage"];
    let meta = &data["usageMetadata"];
    let prompt = meta["promptTokenCount"]
        .as_u64()
        .or_else(|| usage["prompt_tokens"].as_u64())
        .or_else(|| usage["input_tokens"].as_u64());
    let completion = meta["candidatesTokenCount"]
        .as_u64()
        .or_else(|| usage["completion_tokens"].as_u64())
        .or_else(|| usage["output_tokens"].as_u64())
        .unwrap_or_default();
    let tokens = meta["totalTokenCount"]
        .as_u64()
        .or_else(|| usage["total_tokens"].as_u64())
        .unwrap_or_else(|| prompt.unwrap_or_default().saturating_add(completion));
    let output = prompt
        .filter(|n| *n <= tokens)
        .map_or(completion.min(tokens), |n| tokens - n);
    let (model, _) = config(id).ok_or_else(SearchError::upstream)?;
    Ok((
        json!({"provider":id,"query":input.query,"results":rows,"answer":{"source":id,"text":text,"model":model},"usage":{"queries_used":1,"search_cost_usd":0,"llm_tokens":tokens},"metrics":{"response_time_ms":start.elapsed().as_millis() as u64,"upstream_latency_ms":latency,"total_results_available":null},"errors":[]}),
        output,
    ))
}
