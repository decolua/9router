use super::super::{failure, response};
use super::*;
use axum::{
    body::{Body, Bytes, to_bytes},
    http::{HeaderValue, Request},
};
use std::time::Duration;
use tokio::time::{Instant, timeout_at};
use tower::ServiceExt;

use crate::sse::model;

const LIMIT: usize = 8 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);
const FAILED: &str = "Provider request failed";

pub(in crate::api::dashboard) async fn test(
    State(pool): State<SqlitePool>,
    raw: Bytes,
) -> Response {
    let fail = |msg: &str| {
        response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"ok":false,"error":msg}),
        )
    };
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return fail("Invalid JSON");
    };
    let Some(model) = text(&body["model"]).filter(|s| !s.chars().any(char::is_control)) else {
        return failure(StatusCode::BAD_REQUEST, "Model required");
    };
    let kind = text(&body["kind"]).unwrap_or("llm");
    // JS (chat.js) only needs/checks a key when settings.requireApiKey is on — with it off, an
    // anonymous local request (like this internal probe) never needs one.
    let requires_key = match crate::db::get_settings(&pool).await {
        Ok(cfg) => cfg["requireApiKey"] != false,
        Err(_) => return fail(FAILED),
    };
    let key = if requires_key {
        match authorization(&pool, model, kind).await {
            Ok(key) => key,
            Err(status @ (StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)) => {
                let code = status.as_u16();
                return response(
                    StatusCode::OK,
                    json!({"ok":false,"latencyMs":0,"error":format!("HTTP {code}"),"status":code}),
                );
            }
            Err(_) => return fail(FAILED),
        }
    } else {
        None
    };
    match probe(pool, model, kind, key).await {
        Ok(row) => response(StatusCode::OK, row),
        Err(message) => fail(message),
    }
}

async fn authorization(
    pool: &SqlitePool,
    model: &str,
    kind: &str,
) -> Result<Option<HeaderValue>, StatusCode> {
    let mut keys = crate::db::probe_keys(pool).await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if keys.is_empty() {
        return Ok(None);
    }
    // Expired active keys must not turn a signed probe into an anonymous one.
    let now = chrono::Utc::now();
    keys.retain(|(_, _, _, expires)| !crate::proxy::key_expired(expires.as_deref(), now));
    let Some((first, restricted, _, _)) = keys.first() else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    let key = if *restricted == 0 {
        first
    } else {
        let catalog = model::Catalog::load(pool)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let name = if kind == "llm" {
            model::strip_marker(model)
        } else {
            model
        };
        if matches!(kind, "embedding" | "stt" | "systemone") && catalog.combos.contains_key(name) {
            return Err(StatusCode::FORBIDDEN);
        }
        let mut selected = None;
        for (key, _, allow, _) in &keys {
            let Some(list) = allow
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
            else {
                continue;
            };
            if catalog
                .allowed(name, &list)
                .map_err(|_| StatusCode::FORBIDDEN)?
            {
                selected = Some(key);
                break;
            }
        }
        // Never retry anonymously or with an unrelated key after a scope denial.
        selected.ok_or(StatusCode::FORBIDDEN)?
    };
    let mut header = HeaderValue::from_str(&format!("Bearer {key}"))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    header.set_sensitive(true);
    Ok(Some(header))
}

fn transcription(model: &str) -> (String, Vec<u8>) {
    let boundary = uuid::Uuid::new_v4().simple().to_string();
    let mut data = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.wav\"\r\nContent-Type: audio/wav\r\n\r\n").into_bytes();
    const RATE: u32 = 16000;
    const SIZE: u32 = RATE * 2 / 4;
    data.extend(b"RIFF");
    data.extend((36 + SIZE).to_le_bytes());
    data.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    data.extend(RATE.to_le_bytes());
    data.extend((RATE * 2).to_le_bytes());
    data.extend(b"\x02\0\x10\0data");
    data.extend(SIZE.to_le_bytes());
    data.resize(data.len() + SIZE as usize, 0);
    data.extend(format!("\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n--{boundary}--\r\n").bytes());
    (format!("multipart/form-data; boundary={boundary}"), data)
}

#[derive(Clone, Copy)]
pub(in crate::api::dashboard) struct SystemOneProbe {
    fields: bool,
}

impl SystemOneProbe {
    pub(in crate::api::dashboard) fn new(model: &str) -> Self {
        let fields = model.split_once('/').is_some_and(|(prefix, id)| {
            let Some(p) = provider(prefix) else {
                return false;
            };
            let base = id
                .trim_end()
                .strip_suffix(')')
                .and_then(|s| s.rsplit_once('('))
                .filter(|(_, tag)| !tag.is_empty() && !tag.contains(')'))
                .map_or(id, |(base, _)| base)
                .trim();
            p.models
                .and_then(|models| models.iter().find(|m| m.id == id || m.id == base))
                .is_some_and(|m| p.systemone_fields(m.id))
        });
        Self { fields }
    }

    pub(in crate::api::dashboard) fn payload(self, model: &str) -> Value {
        let mut payload = json!({"model":model,"state":"Customer: I was charged twice for my order this morning."});
        if self.fields {
            payload["fields"] = json!({"probe":{"type":"text","instructions":"Extract the billing issue reported by the customer."}});
        } else {
            payload["questions"] = json!({"probe":{"type":"noul","instructions":"Is the customer reporting a billing problem?"}});
        }
        payload
    }

    pub(in crate::api::dashboard) fn check(self, body: &Value) -> Option<&'static str> {
        let answers = if self.fields {
            // JS selects the first truthy value before checking its shape.
            ["fields", "values", "answers", "result"]
                .into_iter()
                .map(|key| &body[key])
                .find(|v| match v {
                    Value::Null => false,
                    Value::Bool(b) => *b,
                    Value::Number(n) => n.as_f64() != Some(0.0),
                    Value::String(s) => !s.is_empty(),
                    Value::Array(_) | Value::Object(_) => true,
                })
        } else {
            body.get("answers")
        };
        let has_answers = match answers {
            Some(Value::Object(map)) => !map.is_empty(),
            Some(Value::Array(items)) => !items.is_empty(),
            _ => false,
        };
        (!has_answers).then_some(if self.fields {
            "Provider returned no extracted fields for this model"
        } else {
            "Provider returned no answers for this model"
        })
    }
}

// In-process probes have neither a trusted socket nor a verified CLI token.
pub(in crate::api::dashboard) fn probe_router(pool: SqlitePool) -> axum::Router {
    crate::sse::router()
        .layer(axum::middleware::from_fn_with_state(pool.clone(), probe_gate))
        .with_state(pool)
}

async fn probe_gate(
    State(pool): State<SqlitePool>,
    req: Request<Body>,
    next: axum::middleware::Next,
) -> Response {
    // JS (chat.js) only enforces an API key when settings.requireApiKey is on — same condition
    // the real /v1 handler uses (sse/services/auth.rs::authenticate).
    let Ok(cfg) = crate::db::get_settings(&pool).await else {
        return failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to load settings");
    };
    if cfg["requireApiKey"] != false {
        let key = crate::proxy::extract_api_key(req.headers(), req.uri()).unwrap_or_default();
        if !crate::proxy::validate_api_key(&pool, &key).await {
            return failure(StatusCode::UNAUTHORIZED, "API key required for remote API access");
        }
    }
    next.run(req).await
}

pub(in crate::api::dashboard) async fn probe(
    pool: SqlitePool,
    model: &str,
    kind: &str,
    key: Option<HeaderValue>,
) -> Result<Value, &'static str> {
    let systemone = SystemOneProbe::new(model);
    let (uri, body) = match kind {
        "embedding" => ("/api/v1/embeddings", json!({"model":model,"input":"test"})),
        "image" => (
            "/api/v1/images/generations",
            json!({"model":model,"prompt":"test"}),
        ),
        "stt" => ("/api/v1/audio/transcriptions", Value::Null),
        "systemone" => ("/api/v1/systemone", systemone.payload(model)),
        _ => (
            "/api/v1/chat/completions",
            json!({"model":model,"max_tokens":1024,"stream":false,"messages":[{"role":"user","content":"hi"}]}),
        ),
    };
    let (content, data) = if kind == "stt" {
        transcription(model)
    } else {
        ("application/json".to_owned(), body.to_string().into_bytes())
    };
    let mut req = Request::post(uri).header("content-type", content);
    if let Some(key) = key {
        req = req.header("authorization", key);
    }
    let req = req.body(Body::from(data)).map_err(|_| FAILED)?;
    let start = Instant::now();
    let deadline = start + TIMEOUT;
    let request = probe_router(pool).oneshot(req);
    let res = timeout_at(deadline, request)
        .await
        .map_err(|_| "The operation was aborted due to timeout")?
        .map_err(|_| FAILED)?;
    let latency = start.elapsed().as_millis();
    let status = res.status();
    let mut row = json!({"ok":false,"latencyMs":latency,"error":null,"status":status.as_u16()});
    if !status.is_success() {
        if status == StatusCode::SERVICE_UNAVAILABLE
            && crate::ModelOps::google_plan_unverified(&res)
        {
            row["unverified"] = json!(true);
        }
    }
    if status.is_success() && kind == "image" {
        finish_ping(&mut row, image_error(&res), true);
        return Ok(row);
    }
    let parsed = match timeout_at(deadline, to_bytes(res.into_body(), LIMIT)).await {
        Ok(Ok(raw)) => serde_json::from_slice::<Value>(&raw).unwrap_or_default(),
        Ok(Err(err))
            if status.is_success() && std::error::Error::source(&err)
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>()) =>
        {
            finish_ping(&mut row, Some("Provider response too large"), true);
            return Ok(row);
        }
        // After headers, a failed or timed-out read counts as an empty response.
        Ok(Err(_)) | Err(_) => Value::Null,
    };
    let body = if provider(model.split('/').next().unwrap_or_default())
        .is_some_and(|p| matches!(p.id, "cline" | "clinepass"))
        && parsed["success"] == true
        && parsed["data"].is_object()
    {
        &parsed["data"]
    } else {
        &parsed
    };
    let chat = !matches!(kind, "embedding" | "image" | "stt" | "systemone");
    let message = text(&body["msg"]).or_else(|| text(&body["message"]));
    let error = text(&body["error"]["message"]);
    if !status.is_success() {
        let detail = error
            .or(if kind == "embedding" { None } else { message })
            .or_else(|| text(&body["error"]))
            .filter(|s| safe_detail(s, status));
        let mut reason = format!("HTTP {}", status.as_u16());
        if let Some(detail) = detail {
            reason.push_str(": ");
            reason.extend(detail.chars().take(if chat { 500 } else { 240 }));
        }
        if detail.is_some() && chat && matches!(status.as_u16(), 429 | 503) {
            tracing::warn!(target: "MODEL_TEST", "{reason}");
        }
        finish_ping(&mut row, Some(&reason), false);
        return Ok(row);
    }
    if chat {
        let code = &body["status"];
        if !code.is_null() && code != 200 && code != 0 && code != "200" && code != "0"
            && let Some(message) = message
        {
            let code = code.as_u64().or_else(|| code.as_str()?.parse::<u64>().ok());
            let reason = match code {
                Some(n @ 100..=599) if safe_detail(message, status) => {
                    format!("Provider status {n}: {message}")
                }
                _ => "Provider returned an error".to_owned(),
            };
            finish_ping(&mut row, Some(&reason), true);
            return Ok(row);
        }
        if truthy(&body["error"]) {
            let reason = error.or_else(|| text(&body["error"]))
                .filter(|s| safe_detail(s, status))
                .unwrap_or("Provider returned an error");
            finish_ping(&mut row, Some(reason), true);
            return Ok(row);
        }
    }
    let silent = kind == "stt" && model.starts_with("selfhosted-stt/") && body == &json!({"text":""});
    let error = if silent { None } else { check(kind, body, systemone, &mut row) };
    finish_ping(&mut row, error, true);
    Ok(row)
}

// Match JS truthiness so falsy upstream error payloads do not fail a valid response.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

// Only relay known diagnostics, never arbitrary upstream text or credential-bearing URLs.
fn safe_detail(message: &str, status: StatusCode) -> bool {
    matches!(message,
        "Invalid model format" | "Invalid model ID" | "Invalid model" | "Model disabled"
        | "Model not found" | "Unknown model" | "Model does not exist" | "model_not_found"
        | "API key required for remote API access" | "Invalid API key" | "API key required"
        | "All accounts unavailable" | "All combo models unavailable" | "Rate limit exceeded"
        | "Provider request failed" | "Provider request timed out" | "Request timed out"
        | "OAuth login required" | "OAuth refresh unavailable"
        | "[401]: Provider authentication failed" | "[403]: Provider access denied"
        | "Google AI Plan subscription not verified" | "Google AI Plan refresh unavailable"
    ) || (status == StatusCode::SERVICE_UNAVAILABLE && message == "Unsupported provider")
        || message == format!("[{}]: Upstream request failed", status.as_u16())
        || (status == StatusCode::BAD_REQUEST && crate::open_sse::executors::safe_go_detail(message))
        || (status == StatusCode::TOO_MANY_REQUESTS && crate::open_sse::executors::safe_go_limit(message))
        || (status == StatusCode::SERVICE_UNAVAILABLE && crate::open_sse::executors::safe_ping_error(message))
        || ["No active credentials for provider: ", "No credentials for provider: "]
            .iter()
            .any(|prefix| message.strip_prefix(*prefix).is_some_and(|id| {
                providers::ALL.iter().any(|p| p.id == id)
            }))
}

const NO_IMAGE: &str = "Provider returned no image data for this model";

pub(in crate::api::dashboard) fn image_error(response: &Response) -> Option<&'static str> {
    match response.extensions().get::<(&'static str, bool)>() {
        Some(("images.has_image", true)) if response.status().is_success() => None,
        _ => Some(NO_IMAGE),
    }
}

pub(in crate::api::dashboard) fn finish_ping(
    row: &mut Value,
    error: Option<&str>,
    http_success: bool,
) {
    row["ok"] = json!(error.is_none());
    // Only validation failures place error after status.
    if http_success && error.is_some() {
        if let Some(fields) = row.as_object_mut() {
            fields.shift_remove("error");
        }
    }
    row["error"] = json!(error);
}

fn check(
    kind: &str,
    body: &Value,
    systemone: SystemOneProbe,
    row: &mut Value,
) -> Option<&'static str> {
    match kind {
        "embedding" => (!body["data"][0]["embedding"].is_array())
            .then_some("Provider returned no embedding data"),
        "stt" => text(&body["text"])
            .is_none_or(|s| s.trim().is_empty())
            .then_some("Provider returned no transcription text for this model"),
        "systemone" => systemone.check(body),
        _ => {
            let Some(first) = body["choices"].as_array().and_then(|a| a.first()) else {
                return Some("Provider returned no completion choices for this model");
            };
            let msg = &first["message"];
            if first["finish_reason"] == "length"
                && text(&msg["content"]).is_none_or(|s| s.trim().is_empty())
                && [
                    "reasoning",
                    "reasoning_content",
                    "thinking",
                    "thinking_content",
                ]
                .iter()
                .any(|k| text(&msg[*k]).is_some())
            {
                row["note"] = json!("reasoning-only response (length-limited)");
            }
            None
        }
    }
}
