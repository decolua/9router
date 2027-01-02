mod claude;
mod codex;
mod events;
mod gemini;
mod scope;

pub(crate) use scope::{ScopeInput, TrustedClient, TrustedSessions};
use crate::db::{lookup_thinking, write_thinking};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{cell::Cell, time::Duration};
use tokio::{runtime::Handle, sync::{Mutex, Semaphore}, task::spawn_blocking, time::{Instant, timeout_at}};

const MAX_READS: usize = 512;
const MAX_READ_BYTES: usize = 8 * 1024 * 1024;
const READ_WINDOW: Duration = Duration::from_secs(2);
static WORKERS: Semaphore = Semaphore::const_new(8);
static COMMIT: Mutex<()> = Mutex::const_new(());

// Only the synchronous adapter runs on a blocking worker; lookups remain asynchronous.
async fn checked<T: Send + 'static>(pool: &SqlitePool,
    work: impl FnOnce(&claude::Lookup<'_>) -> Option<T> + Send + 'static,
) -> Option<T> {
    let permit = WORKERS.try_acquire().ok()?;
    let pool = pool.clone();
    let runtime = Handle::current();
    let deadline = Instant::now() + READ_WINDOW;
    spawn_blocking(move || {
        let _permit = permit;
        let count = Cell::new(0usize);
        let bytes = Cell::new(0usize);
        let failed = Cell::new(false);
        let read = |kind: &str, id: &Value| {
            if failed.get() || count.get() >= MAX_READS || Instant::now() >= deadline {
                failed.set(true);
                return Some(Value::Null);
            }
            count.set(count.get() + 1);
            let result = runtime.block_on(async {
                timeout_at(deadline, lookup_thinking(&pool, kind, id)).await
            });
            match result {
                Ok(None) => return None,
                Ok(Some(row)) if !row.is_null() => {
                    bytes.set(bytes.get().saturating_add(row.to_string().len()));
                    if bytes.get() <= MAX_READ_BYTES { return Some(row); }
                }
                _ => {}
            }
            failed.set(true);
            Some(Value::Null)
        };
        let result = work(&read)?;
        (!failed.get()).then_some(result)
    }).await.ok().flatten()
}

#[derive(Clone)]
pub(crate) struct Request {
    pool: SqlitePool,
    binding: Value,
}

fn strip_private(value: &mut Value) {
    if let Some(obj) = value.as_object_mut() {
        for field in ["reasoning_signature", "reasoning_opaque", "encrypted_content", "encryptedContent", "thoughtSignature",
            "thought_signature", "signature", "reasoning_encrypted_content", "redactedContent",
            "reasoningOpaque", "reasoningEncryptedContent", "redactedData"] {
            obj.shift_remove(field);
        }
    }
}

fn clean_id(value: Option<&mut Value>) {
    if let Some(Value::String(id)) = value && let Some(i) = id.find("__thought__") {
        id.truncate(i);
    }
}

fn isolate(body: &mut Value, binding: &Value, read: &claude::Lookup<'_>) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    let native = binding["source"] == "claude" && binding["format"] == "claude"
        && binding["allowHistory"] == true && binding["policy"]["textOnly"] != true;
    messages.retain_mut(|msg| {
        strip_private(msg);
        if let Some(reasoning) = msg.get_mut("reasoning") { strip_private(reasoning); }
        let signed = msg["reasoning_details"].as_array().is_some_and(|items| items.iter().any(|d|
            d["type"] == "reasoning.encrypted" || !d["signature"].is_null()));
        if let Some(obj) = msg.as_object_mut() {
            obj.shift_remove("thinking_blocks");
            if signed { obj.shift_remove("reasoning_details"); }
        }
        clean_id(msg.get_mut("tool_call_id"));
        if let Some(calls) = msg.get_mut("tool_calls").and_then(Value::as_array_mut) {
            for call in calls {
                clean_id(call.get_mut("id"));
                for path in ["/extra_content/google", "/provider_specific_fields", "/function"] {
                    if let Some(meta) = call.pointer_mut(path) { strip_private(meta); }
                }
            }
        }
        if msg["role"] != "assistant" { return true; }
        let has_calls = msg["tool_calls"].as_array().is_some_and(|v| !v.is_empty());
        let Some(content) = msg.get_mut("content") else { return true };
        if content.is_object() { *content = Value::Array(vec![content.take()]); }
        let Some(parts) = content.as_array_mut() else { return true };
        let empty = parts.is_empty();
        let mut dropped = false;
        parts.retain(|part| {
            let sig = match part["type"].as_str() {
                Some("reasoning") => { dropped = true; return false; },
                Some("thinking") => &part["signature"],
                Some("redacted_thinking") => &part["data"],
                _ => return true,
            };
            let keep = if sig.is_null() {
                binding["policy"]["adapter"] != "responses" && part["type"] == "thinking"
                    && part["encrypted_content"].is_null() && part["thoughtSignature"].is_null()
            } else {
                native && sig.as_str().is_some_and(|s| !s.starts_with("gAAAA"))
                    && claude::claude_signature_match(sig, binding, read) == Some(true)
            };
            dropped |= !keep;
            keep
        });
        if dropped && binding["format"] == "claude" {
            parts.retain(|p| !matches!(p["type"].as_str(), Some("thinking" | "redacted_thinking")));
        }
        empty || !parts.is_empty() || has_calls
    });
}

fn gemini_scope(binding: &Value) -> gemini::Scope<'_> {
    gemini::Scope {
        owner: binding["owner"].as_str().unwrap_or_default(),
        capture: binding["capture"] == true,
        allow_history: binding["allowHistory"] == true,
    }
}

/// Call before translation, once per upstream attempt. Never reuse a scope across accounts.
pub(crate) async fn begin(pool: &SqlitePool, input: ScopeInput<'_>, body: &mut Value) -> Option<Request> {
    if !matches!(input.policy["adapter"].as_str()?, "claude" | "gemini" | "responses") { return None; }
    let mut binding = json!({"provider":input.provider,"model":input.model,"policy":input.policy,
        "source":input.source_format,"format":input.target_format});
    let s = scope::reasoning_scope(input, body)?;
    binding.as_object_mut()?.extend(json!({"owner":s.owner,"sessionKey":s.session_key,
        "connectionId":s.connection_id,"capture":s.capture,"trackIssuer":s.track_issuer,
        "replay":s.replay,"allowHistory":s.allow_history,"native":s.native,
        "translated":s.translated,"codex":s.codex}).as_object()?.clone());
    if body["messages"].is_array() {
        let mut draft = body.clone();
        let b = binding.clone();
        *body = checked(pool, move |read| { isolate(&mut draft, &b, read); Some(draft) }).await?;
    }
    Some(Request { pool: pool.clone(), binding })
}

#[derive(Clone)]
pub(crate) struct Prepared(Request);

pub(crate) fn without_history(body: &mut Value) {
    isolate(body, &Value::Null, &|_, _| None);
}

pub(crate) fn clean_parts(turns: &mut [Value]) {
    for turn in turns {
        if let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) {
            parts.iter_mut().for_each(strip_private);
        }
    }
}

pub(crate) fn clean_input(body: &mut Value) {
    if let Some(input) = body.get_mut("input").and_then(Value::as_array_mut) {
        for item in input {
            strip_private(item);
            for key in ["content", "summary"] {
                if let Some(parts) = item.get_mut(key).and_then(Value::as_array_mut) {
                    parts.iter_mut().for_each(strip_private);
                }
            }
        }
    }
}

impl Request {
    /// Use the final provider body, after translation and executor-specific normalization.
    pub(crate) async fn prepare(mut self, body: &mut Value) -> Option<Prepared> {
        let pool = self.pool.clone();
        let mut draft = body.clone();
        let (prepared, updated) = checked(&pool, move |read| {
            let b = &mut self.binding;
            match b["policy"]["adapter"].as_str()? {
                "claude" if draft["messages"].is_array() => claude::prepare_claude_turns(&mut draft, b, read),
                "gemini" => {
                    let prefix = gemini::prepare_signed_turns(&mut draft, &gemini_scope(b),
                        |kind, id| read(kind, &Value::from(id)));
                    b["prefix"] = Value::from(prefix);
                    gemini::complete_imported_tool_history(&mut draft, b["policy"]["importedToolFallback"] == true);
                }
                "responses" if draft["input"].is_array() => {
                    draft["input"] = codex::prepare_reasoning_input(&draft["input"], b, &draft, read);
                }
                _ => return None,
            }
            Some((Prepared(self), draft))
        }).await?;
        *body = updated;
        Some(prepared)
    }
}

pub(crate) struct Response {
    request: Request,
    events: events::Collector,
}

impl Prepared {
    pub(crate) fn attach(self, response: &mut reqwest::Response) {
        if response.status().is_success() {
            response.extensions_mut().insert(self);
        }
    }

    pub(crate) fn binding(&self) -> &Value { &self.0.binding }

    /// Observe the original provider bytes exactly once, before any response translation.
    pub(crate) fn response(self, status: u16, format: &str, content_type: &str) -> Option<Response> {
        let b = self.binding();
        if !(200..300).contains(&status) || b["format"] != format { return None; }
        let provider = match b["policy"]["adapter"].as_str()? {
            "claude" if b["prefix"].is_string() => events::Provider::Claude,
            "gemini" if b["prefix"].is_string() => events::Provider::Gemini,
            "responses" if b["trackIssuer"] == true => events::Provider::Codex,
            _ => return None,
        };
        Some(Response { request: self.0, events: events::Collector::new(provider, content_type)? })
    }

    /// Pass the original upstream error and final sent body only for a non-cancelled attempt.
    pub(crate) async fn reject_claude(&self, status: u16, error: &str, sent_body: &Value) -> bool {
        let binding = self.binding();
        if status != 400 || binding["provider"] != "claude" || binding["policy"]["adapter"] != "claude"
            || binding["policy"]["recovery"] != "retry" || binding["owner"].as_str().is_none()
        {
            return false;
        }
        let pool = &self.0.pool;
        let (binding, error, body) = (binding.clone(), error.to_owned(), sent_body.clone());
        let _guard = COMMIT.lock().await;
        let Some(changes) = checked(pool, move |read| {
            claude::rejected_turns(&error, &body, &binding, read)
        }).await else { return false };
        !changes.is_empty() && write_thinking(pool, &changes).await
    }

    /// Only for a verified upstream HTTP 400 or SSE rejection, before the single retry.
    pub(crate) async fn reject(&self, code: &str, sent_input: &Value) -> bool {
        if code != "invalid_encrypted_content" || self.binding()["policy"]["recovery"] != "retry" {
            return false;
        }
        let changes = codex::reject_reasoning_input(sent_input, self.binding());
        !changes.is_empty() && write_thinking(&self.0.pool, &changes).await
    }
}

impl Response {
    pub(crate) fn push(&mut self, chunk: &[u8]) { self.events.push(chunk); }

    /// Only call after clean EOF; drop on error, cancellation or retry.
    pub(crate) async fn finish(self) -> bool {
        let Request { pool, binding } = self.request;
        let events = self.events;
        let Some(turn) = spawn_blocking(move || events.finish()).await.ok().flatten() else { return false };
        // Serialize issuer validation with commit for concurrent responses in this process.
        let _guard = COMMIT.lock().await;
        let changes = checked(&pool, move |read| {
            let event = turn.into_capture_input();
            match binding["policy"]["adapter"].as_str()? {
                "claude" => claude::store_claude_thinking(&event, &binding, true, read),
                "gemini" => gemini::Capture::default().observe(&event, true, &gemini_scope(&binding),
                    binding["prefix"].as_str()?, |kind, id| read(kind, &Value::from(id))),
                "responses" => codex::CaptureReasoning::default().observe(&event, true, "", &binding, read),
                _ => None,
            }
        }).await;
        let Some(changes) = changes else { return false };
        !changes.is_empty() && write_thinking(&pool, &changes).await
    }
}
