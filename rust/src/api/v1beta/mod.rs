mod convert;
mod native;

use super::{Result, chat};
use crate::open_sse::providers;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

const GEMINI: &str = "gemini";
const STREAM: &str = ":streamGenerateContent";
const GENERATE: &str = ":generateContent";
const TTS_KEYS: &[&str] = &[
    "openai-tts-models",
    "openai-tts-voices",
    "openrouter-tts-models",
    "openrouter-tts-voices",
    "elevenlabs-tts-models",
    "edge-tts",
    "local-device",
    "google-tts",
    "gemini-tts-models",
    "gemini-tts-voices",
    "xiaomi-mimo-tts-models",
    "ollama-local-tts-models",
    "ollama-local-tts-voices",
];

pub(super) fn router() -> Router<SqlitePool> {
    let list = axum::routing::get(models).options(|| async { options("GET, OPTIONS") });
    let generate = axum::routing::post(post).options(|| async { options("GET, POST, OPTIONS") });
    let mut routes = Router::new();
    for base in ["/v1beta/models", "/api/v1beta/models"] {
        routes = routes
            .route(base, list.clone())
            .route(&format!("{base}/"), list.clone())
            .route(&format!("{base}/{{*path}}"), generate.clone());
    }
    routes.route_layer(axum::middleware::from_fn(check_slashes))
}

async fn check_slashes(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let uri = request.uri();
    let path = uri.path();
    if !path.ends_with('/') && !path.contains("//") {
        return next.run(request).await;
    }
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\')
        || path.split('/').any(|part| {
            matches!(part.to_ascii_lowercase().as_str(), "." | ".." | "%2e" | "%2e." | ".%2e" | "%2e%2e")
        })
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    // Next collapses repeated separators before removing a trailing slash.
    let mut target = String::with_capacity(path.len());
    for ch in path.chars() {
        if ch != '/' || !target.ends_with('/') {
            target.push(ch);
        }
    }
    if target == path {
        target.pop();
    }
    if let Some(query) = uri.query() {
        target.push('?');
        target.push_str(query);
    }
    (
        StatusCode::PERMANENT_REDIRECT,
        [("location", target.clone()), ("refresh", format!("0;url={target}"))],
        target,
    )
        .into_response()
}

fn options(methods: &'static str) -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", methods),
        ("access-control-allow-headers", "*"),
    ]
}

fn error(code: u16, message: &str) -> Response {
    let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(json!({"error":{"message":message}}))).into_response()
}

async fn models() -> Json<Value> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    let aliases = providers::ALL
        .iter()
        .filter(|p| p.models.is_some())
        .map(|p| p.alias);
    for alias in aliases.chain(TTS_KEYS.iter().copied()) {
        for model in providers::models(alias).unwrap_or_default() {
            let display = if model.name.is_empty() {
                model.id
            } else {
                model.name
            };
            let mut add = |name: String, label: &str, methods: &[&str]| {
                if seen.insert(name.clone()) {
                    models.push(json!({
                        "name":name,"displayName":display,"description":format!("{label} model: {display}"),
                        "supportedGenerationMethods":methods,"inputTokenLimit":128000,"outputTokenLimit":8192
                    }));
                }
            };
            add(
                format!("models/{alias}/{}", model.id),
                alias,
                &["generateContent"],
            );
            if alias == GEMINI {
                add(
                    format!("models/{}", model.id),
                    "Gemini",
                    &["generateContent", "streamGenerateContent"],
                );
            }
        }
    }
    Json(json!({"models":models}))
}

async fn post(
    State(pool): State<SqlitePool>,
    Path(path): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    raw: std::result::Result<Bytes, BytesRejection>,
) -> Result<Response> {
    let bytes = match raw {
        Ok(bytes) => bytes,
        Err(err) => return Ok(err.into_response()),
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":{"message":"Invalid JSON body","code":500}})),
        )
            .into_response());
    };
    drop(bytes);
    // Axum decodes the wildcard before splitting; never reinterpret an encoded slash.
    if uri.path().to_ascii_lowercase().contains("%2f") {
        return Ok(error(400, "Invalid model"));
    }
    let mut segments = path.split('/');
    let first = segments.next().unwrap_or_default();
    let second = segments.next();
    let target = second.unwrap_or(first);
    let stream = target.contains(STREAM);
    let action = if stream { STREAM } else { GENERATE };
    let mut model = target.replacen(STREAM, "", 1).replacen(GENERATE, "", 1);
    if second.is_some() {
        model = format!("{first}/{model}");
    }
    if let Some(id) = native::target(&model, &body) {
        return native::forward(&pool, &headers, &uri, &model, id, action, &body).await;
    }
    let request = convert::request(&body, &model, stream);
    let response = chat::handle(&pool, uri, &headers, request).await?;
    Ok(convert::response(response, model, stream).await)
}
