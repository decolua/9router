//! Stateless Google AI Plan response conversion. Each invocation owns one interaction.
use super::{Decoder, MAX_BUFFER, STREAM_STALL_TIMEOUT};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};
use tokio_util::sync::CancellationToken;

const HEAD_WAIT: Duration = Duration::from_secs(15);
const IMPORTED_HISTORY: &str = "skip_thought_signature_validator";
const SIGNATURE_PREFIX: &str = "gaip1:";

#[derive(Debug)]
pub enum Failure {
    Cancelled,
    Upstream(u16),
    Plan { code: u16, reason: PlanReason },
    PrematureEnd,
    BufferLimit,
}

#[derive(Debug)]
pub enum PlanReason {
    Unavailable,
    Allowance { resets_at_ms: Option<u64> },
    Burst,
    InsufficientScope,
    PermissionPropagating,
    Configuration,
    UnsupportedLocation,
}

const RESET_COUNTDOWN_MIN_MS: u64 = 300_000;

fn detail<'a>(details: &'a [Value], kind: &str) -> Option<&'a Value> {
    details.iter().find(|d| string(&d["@type"]).ends_with(kind))
}

fn retry_ms(details: &[Value]) -> Option<u64> {
    let retry = detail(details, "google.rpc.RetryInfo")?;
    let seconds = string(&retry["retryDelay"]).strip_suffix('s')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (whole, fraction) = seconds.split_once('.').unwrap_or((seconds, "0"));
    if !digits(whole) || !digits(fraction) {
        return None;
    }
    let ms = (seconds.parse::<f64>().ok()? * 1000.0).round();
    (ms < u64::MAX as f64).then_some(ms as u64)
}

fn sanitized_limit(message: &str) -> Option<bool> {
    let (_, rest) = message.split_once("rate limit exceeded ")?;
    let rest = match rest.strip_prefix("for model ") {
        Some(model) => model.split_once(' ')?.1,
        None => rest,
    };
    let (body, _) = rest.strip_prefix('(')?.split_once(')')?;
    let (zero, unit) = match body.strip_prefix("limit: ") {
        Some(limit) => {
            let (number, unit) = limit.split_once(' ')?;
            if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (number == "0", unit)
        }
        None => (false, body),
    };
    let (resource, period) = unit.split_once(" per ")?;
    (matches!(resource, "tokens" | "requests" | "usage" | "allowance")
        && matches!(period, "month" | "day"))
    .then_some(zero)
}

fn quota_reason(message: &str, details: &[Value], retry_after_ms: Option<u64>) -> PlanReason {
    use std::time::{SystemTime, UNIX_EPOCH};

    let wait = retry_ms(details).or(retry_after_ms);
    let countdown = wait.filter(|ms| *ms >= RESET_COUNTDOWN_MIN_MS);
    let violations = detail(details, "google.rpc.QuotaFailure")
        .and_then(|d| d["violations"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    let allowance = violations.iter().find(|v| {
        let id = string(&v["quotaId"]);
        ["Month", "Per30Days", "Week", "PerDay"]
            .iter()
            .any(|part| id.contains(*part))
    });
    let zero = allowance.or_else(|| violations.first()).is_some_and(|v| {
        let value = &v["quotaValue"];
        value
            .as_f64()
            .or_else(|| value.as_str()?.trim().parse().ok())
            == Some(0.0)
    });
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let reached = message.lines().any(|line| {
        ["reached your monthly", "reached today's"]
            .into_iter()
            .any(|prefix| {
                line.match_indices(prefix)
                    .find_map(|(start, matched)| {
                        let rest = &line[start + matched.len()..];
                        (!line[..start].ends_with(is_word) && !rest.starts_with(is_word))
                            .then_some(rest)
                    })
                    .is_some_and(|rest| {
                        rest.split(|c| !is_word(c))
                            .any(|word| matches!(word, "allowance" | "limit"))
                    })
            })
    });
    let sanitized = sanitized_limit(message);
    let upgrade =
        message.contains("upgrade your tier") && !message.contains("retry in") && wait.is_none();
    if sanitized == Some(true) || (!reached && (zero || upgrade)) {
        return PlanReason::Unavailable;
    }
    if reached || sanitized.is_some() || allowance.is_some() || countdown.is_some() {
        let resets_at_ms = countdown.and_then(|ms| {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
            u64::try_from(now.as_millis()).ok()?.checked_add(ms)
        });
        return PlanReason::Allowance { resets_at_ms };
    }
    PlanReason::Burst
}

// The executor supplies a bounded error body and the parsed Retry-After delay.
pub(crate) const MAX_PLAN_ERROR: usize = 64 * 1024;

pub(crate) fn http_failure(code: u16, body: &[u8], retry_after_ms: Option<u64>) -> Failure {
    if !matches!(code, 400 | 403 | 429) || body.len() > MAX_PLAN_ERROR {
        return Failure::Upstream(code);
    }
    let text = std::str::from_utf8(body).unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(text).unwrap_or_default();
    let envelope = parsed.get(0).unwrap_or(&parsed);
    let error = envelope.get("error").unwrap_or(envelope);
    let message = error
        .as_str()
        .or_else(|| error["message"].as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(text);
    let mut failure = classify(code, error, message, retry_after_ms);
    if let Failure::Plan { code, reason } = &mut failure {
        match reason {
            PlanReason::Unavailable => *code = 400,
            PlanReason::PermissionPropagating => *code = 503,
            _ => {}
        }
    }
    failure
}

// Stream events retain their original status even when the HTTP adapter remaps it.
fn classified(code: u16, error: &Value) -> Failure {
    classify(code, error, string(&error["message"]), None)
}

fn classify(code: u16, error: &Value, message: &str, retry_after_ms: Option<u64>) -> Failure {
    let message = message.to_ascii_lowercase();
    let details = error["details"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let has_reason = |name: &str| {
        message.contains(name)
            || string(&error["reason"]).eq_ignore_ascii_case(name)
            || details
                .iter()
                .any(|d| string(&d["reason"]).eq_ignore_ascii_case(name))
    };
    let reason = match code {
        429 => quota_reason(&message, details, retry_after_ms),
        403 if has_reason("access_token_scope_insufficient")
            || message.contains("insufficient authentication scopes") =>
        {
            PlanReason::InsufficientScope
        }
        403 if message.contains("propagation of the new permission may take a few minutes") => {
            PlanReason::PermissionPropagating
        }
        403 if has_reason("service_disabled")
            || message.contains("oauth client is not authorized") =>
        {
            PlanReason::Configuration
        }
        400 if message.contains("not supported for per-user quota")
            || message.contains("isn't supported for this request")
            || message.contains("aren't supported for this request") =>
        {
            PlanReason::Unavailable
        }
        400 if message.contains("location is not supported")
            || message.contains("not available in your current location") =>
        {
            PlanReason::UnsupportedLocation
        }
        _ => return Failure::Upstream(code),
    };
    Failure::Plan { code, reason }
}

fn upstream(error: &Value) -> Failure {
    let code = &error["code"];
    let numeric = code.as_f64().or_else(|| code.as_str()?.trim().parse().ok());
    if let Some(status) = numeric.filter(|n| n.fract() == 0.0 && (400.0..=599.0).contains(n)) {
        return classified(status as u16, error);
    }
    for key in [code, &error["status"]] {
        let status = match key.as_str().unwrap_or_default() {
            "INVALID_ARGUMENT" | "FAILED_PRECONDITION" => 400,
            "UNAUTHENTICATED" => 401,
            "PERMISSION_DENIED" => 403,
            "NOT_FOUND" => 404,
            "RESOURCE_EXHAUSTED" => 429,
            "INTERNAL" => 500,
            "UNAVAILABLE" => 503,
            "DEADLINE_EXCEEDED" => 504,
            _ => continue,
        };
        return classified(status, error);
    }
    Failure::Upstream(502)
}

enum Step {
    Text,
    Thought(String),
    Call {
        id: String,
        name: String,
        args: Option<String>,
        signature: String,
    },
}

#[derive(Default)]
struct Folder {
    open: BTreeMap<u64, Step>,
    thoughts: Vec<String>,
    parts: Vec<Value>,
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

impl Folder {
    fn close(&mut self, index: u64) {
        match self.open.remove(&index) {
            Some(Step::Thought(sig)) if !sig.is_empty() => self.thoughts.push(sig),
            Some(Step::Call {
                id,
                name,
                args,
                signature,
            }) => {
                let thoughts = std::mem::take(&mut self.thoughts);
                if name.trim().is_empty() {
                    return;
                }
                let args = match args.as_deref() {
                    Some("") => json!({}),
                    Some(raw) => match serde_json::from_str::<Value>(raw) {
                        Ok(object @ Value::Object(_)) => object,
                        _ => return,
                    },
                    None => return,
                };
                let mut call = json!({"name":name,"args":args});
                if !id.is_empty() {
                    call["id"] = id.into();
                }
                let packed = if thoughts.is_empty() && signature.is_empty() {
                    IMPORTED_HISTORY.to_owned()
                } else {
                    format!("{SIGNATURE_PREFIX}{}:{signature}", thoughts.join(","))
                };
                self.parts
                    .push(json!({"functionCall":call,"thoughtSignature":packed}));
            }
            _ => {}
        }
    }

    fn text(&mut self, text: &Value, thought: bool) {
        if string(text).is_empty() {
            return;
        }
        self.parts.push(if thought {
            json!({"thought":true,"text":text})
        } else {
            json!({"text":text})
        });
    }

    fn step(&mut self, event: &Value, index: u64) {
        let start = &event["step"];
        let delta = &event["delta"];
        let kind = string(&delta["type"]);
        let starting = match string(&event["event_type"]) {
            "step.stop" => return self.close(index),
            "step.start" if start.is_object() => true,
            "step.delta" => false,
            _ => return,
        };
        if let std::collections::btree_map::Entry::Vacant(slot) = self.open.entry(index) {
            let initial = if starting { start } else { &Value::Null };
            let signature = string(&initial["signature"]).to_owned();
            let ty = if starting {
                string(&start["type"])
            } else {
                match kind {
                    "text" => "model_output",
                    "arguments_delta" => "function_call",
                    "thought_summary" | "thought_signature" => "thought",
                    _ => return,
                }
            };
            slot.insert(match ty {
                "thought" => Step::Thought(signature),
                "model_output" => Step::Text,
                "function_call" => Step::Call {
                    id: string(&initial["id"]).to_owned(),
                    name: string(&initial["name"]).to_owned(),
                    args: match initial.get("arguments") {
                        None => Some(String::new()),
                        Some(Value::Object(map)) if map.is_empty() => Some(String::new()),
                        Some(object @ Value::Object(_)) => Some(object.to_string()),
                        Some(Value::String(raw)) => Some(raw.clone()),
                        _ => None,
                    },
                    signature,
                },
                _ => return,
            });
            if starting {
                let field = match ty {
                    "thought" => "summary",
                    "model_output" => "content",
                    _ => return,
                };
                for part in start[field].as_array().into_iter().flatten() {
                    self.text(&part["text"], ty == "thought");
                }
                return;
            }
        } else if starting {
            return;
        }
        match (kind, self.open.get_mut(&index)) {
            ("text", Some(Step::Text)) => self.text(&delta["text"], false),
            ("thought_summary", Some(Step::Thought(_))) => {
                self.text(&delta["content"]["text"], true)
            }
            ("arguments_delta", Some(Step::Call { args, .. })) => {
                if let Some(fragment) = delta["arguments"].as_str() {
                    if let Some(raw) = args {
                        raw.push_str(fragment);
                    }
                } else {
                    *args = None;
                }
            }
            ("thought_signature", Some(Step::Thought(sig) | Step::Call { signature: sig, .. }))
                if !string(&delta["signature"]).is_empty() =>
            {
                *sig = string(&delta["signature"]).to_owned()
            }
            _ => {}
        }
    }

    fn push(&mut self, event: Value) -> Result<Option<(&'static str, Value)>, Failure> {
        let interaction = &event["interaction"];
        let reason = match string(&event["event_type"]) {
            "error" => Err(upstream(&event["error"])),
            "interaction.completed" => match string(&interaction["status"]) {
                "completed" | "requires_action" => Ok("STOP"),
                "incomplete" => Ok("MAX_TOKENS"),
                _ if interaction["error"]["code"].is_null() => Err(Failure::Upstream(502)),
                _ => Err(upstream(&interaction["error"])),
            },
            _ => {
                if let Some(index) = event["index"].as_u64() {
                    self.step(&event, index);
                }
                return Ok(None);
            }
        };
        let reason = reason.inspect_err(|_| {
            // Text was emitted eagerly; discard unfinished calls and signatures on failure.
            self.open.clear();
            self.thoughts.clear();
        })?;
        if reason == "MAX_TOKENS" {
            self.open
                .retain(|_, step| !matches!(step, Step::Call { .. }));
            self.parts.retain(|part| part.get("functionCall").is_none());
        }
        while let Some(&index) = self.open.keys().next() {
            self.close(index);
        }
        for sig in self.thoughts.drain(..) {
            self.parts.push(json!({"thoughtSignature":sig}));
        }
        let count = |key: &str| interaction["usage"][key].as_u64().unwrap_or_default();
        Ok(Some((
            reason,
            json!({
                "promptTokenCount":count("total_input_tokens"),
                "cachedContentTokenCount":count("total_cached_tokens"),
                "candidatesTokenCount":count("total_output_tokens"),
                "thoughtsTokenCount":count("total_thought_tokens"),
                "totalTokenCount":count("total_tokens")
            }),
        )))
    }
}

fn merge(parts: &mut Vec<Value>, part: Value) {
    if let Some(last) = parts.last_mut() {
        if last["thought"] == part["thought"] {
            if let (Some(Value::String(text)), Some(fragment)) =
                (last.get_mut("text"), part["text"].as_str())
            {
                text.push_str(fragment);
                return;
            }
        }
    }
    parts.push(part);
}

fn convert<S, E>(
    source: S,
    model: String,
    cancel: CancellationToken,
    collect: bool,
) -> impl Stream<Item = Result<Value, Failure>> + Send
where
    S: Stream<Item = Result<Bytes, E>> + Send,
    E: Send,
{
    async_stream::stream! {
        let mut source = Box::pin(source);
        let mut decoder = Decoder::default();
        let mut folder = Folder::default();
        let mut merged = Vec::new();
        let mut budget = MAX_BUFFER;
        let id = format!("gaip-{}", uuid::Uuid::new_v4().simple());
        let chunk = |parts: Vec<Value>| json!({
            "candidates":[{"content":{"role":"model","parts":parts},"index":0}],
            "modelVersion":model,"responseId":id
        });
        let mut completion = None;
        'read: loop {
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(Failure::Cancelled),
                result = tokio::time::timeout(STREAM_STALL_TIMEOUT, source.next()) => match result {
                    Ok(Some(Ok(bytes))) => Ok(Some(bytes)),
                    Ok(None) => Ok(None),
                    Ok(Some(Err(_))) => Err(Failure::Upstream(502)),
                    Err(_) => Err(Failure::Upstream(504)),
                },
            };
            let bytes = match next {
                Ok(bytes) => bytes,
                Err(err) => { drop(source); yield Err(err); return; }
            };
            let eof = bytes.is_none();
            let bytes = bytes.unwrap_or_default();
            // Buffered decoding ignores [DONE]; only interaction.completed can finish this protocol.
            for line in bytes.split_inclusive(|&b| b == b'\n').chain(eof.then_some(&[][..])) {
                if cancel.is_cancelled() { drop(source); yield Err(Failure::Cancelled); return; }
                let Some(left) = budget.checked_sub(line.len()) else {
                    drop(source); yield Err(Failure::BufferLimit); return;
                };
                budget = left;
                let mut event = None;
                decoder.read(line, eof, true, |value| event = Some(value));
                let Some(event) = event else { continue };
                if completion.is_some() && event["event_type"] != "error" {
                    continue;
                }
                let finish = match folder.push(event) {
                    Ok(finish) => finish,
                    Err(err) => { drop(source); yield Err(err); return; }
                };
                // Keep calls and subsequent parts in order until the terminal status is known.
                if finish.is_none() && folder.parts.first().is_some_and(|p| p.get("functionCall").is_some()) {
                    continue;
                }
                for part in folder.parts.drain(..) {
                    if collect {
                        merge(&mut merged, part);
                    } else {
                        if cancel.is_cancelled() { drop(source); yield Err(Failure::Cancelled); return; }
                        yield Ok(chunk(vec![part]));
                    }
                }
                if finish.is_some() {
                    completion = finish;
                    // JSON must observe late errors through EOF; SSE ends at completion.
                    if !collect { break 'read; }
                }
            }
            if eof { break; }
            tokio::task::yield_now().await;
        }
        drop(source);
        if cancel.is_cancelled() { yield Err(Failure::Cancelled); return; }
        let Some((reason, usage)) = completion else {
            yield Err(Failure::PrematureEnd);
            return;
        };
        let mut value = chunk(merged);
        value["candidates"][0]["finishReason"] = reason.into();
        value["usageMetadata"] = usage;
        yield Ok(value);
    }
}

pub async fn to_gemini_json<S, E>(
    source: S,
    model: String,
    cancel: CancellationToken,
) -> Result<Value, Failure>
where
    S: Stream<Item = Result<Bytes, E>> + Send,
    E: Send,
{
    let mut values = Box::pin(convert(source, model, cancel, true));
    values.next().await.unwrap_or(Err(Failure::PrematureEnd))
}

// Early EOF fails the SSE body; explicit errors before commitment remain HTTP failures.
pub async fn to_gemini_sse<S, E>(
    source: S,
    model: String,
    cancel: CancellationToken,
) -> Result<impl Stream<Item = Result<Bytes, Failure>> + Send, Failure>
where
    S: Stream<Item = Result<Bytes, E>> + Send,
    E: Send,
{
    let mut values = Box::pin(convert(source, model, cancel.clone(), false));
    let head = match tokio::time::timeout(HEAD_WAIT, values.next()).await {
        Ok(Some(Err(Failure::PrematureEnd)) | None) => Some(Err(Failure::PrematureEnd)),
        Ok(Some(value)) => Some(Ok(value?)),
        Err(_) => None,
    };
    Ok(async_stream::stream! {
        let mut output = futures_util::stream::iter(head).chain(values);
        while let Some(item) = output.next().await {
            if cancel.is_cancelled() {
                drop(output);
                yield Err(Failure::Cancelled);
                return;
            }
            match item {
                Ok(chunk) => yield Ok(Bytes::from(format!("data: {chunk}\n\n"))),
                Err(err) => { yield Err(err); return; }
            }
        }
    })
}
