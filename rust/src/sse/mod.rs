#[path = "services/auth.rs"]
mod auth;
pub(crate) use auth::same_account;

#[cfg(any(target_os="macos", target_os="linux"))]
pub(crate) async fn desktop_models(pool: &SqlitePool, key: Option<&str>, models: &[String]) -> Result<Vec<String>> {
    let Some(allowed) = auth::access(pool, key).await? else { return Ok(models.to_vec()) };
    let catalog = model::Catalog::load(pool).await?;
    Ok(models.iter().filter(|id| catalog.allowed(id, &allowed).unwrap_or(false)).cloned().collect())
}

#[cfg(any(target_os="macos", target_os="linux"))]
pub(crate) async fn desktop_chat(pool: &SqlitePool, headers: &axum::http::HeaderMap, body: serde_json::Value) -> Result<Response> {
    chat::handle(pool, axum::http::Uri::from_static("/v1/chat/completions"), headers, body).await
}

#[path = "handlers/chat.rs"]
mod chat;
#[path = "../../open-sse/handlers/chat_core.rs"]
mod chat_core;
#[path = "services/combo.rs"]
mod combo;
#[path = "../api/v1/chat/completions.rs"]
mod completions;
#[path = "../api/v1/messages/count_tokens.rs"]
mod count_tokens;
#[path = "../api/v1/embeddings/mod.rs"]
mod embeddings;
#[path = "../api/v1/fetch/mod.rs"]
mod fetch;
#[path = "../../open-sse/services/model.rs"]
pub(crate) mod model;
#[path = "../api/v1/ollama/mod.rs"]
mod ollama;
#[path = "handlers/public_models.rs"]
mod public_models;
#[path = "../api/v1/search/mod.rs"]
mod search;
#[path = "../api/v1/audio/speech.rs"]
mod speech;
#[path = "../api/v1/systemone/mod.rs"]
mod systemone;
#[path = "../../open-sse/handlers/thinking/mod.rs"]
pub(crate) mod thinking;
#[path = "../api/v1beta/mod.rs"]
mod v1beta;
#[path = "../api/v1/videos/mod.rs"]
mod videos;
#[path = "../api/v1/audio/voices.rs"]
mod voices;

use axum::{
    Json, Router,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::SqlitePool;

pub fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(completions::post).options(completions::options);
    let count = axum::routing::post(count_tokens::post).options(count_tokens::options);
    let dashboard_chat = axum::routing::post(completions::dashboard).options(completions::options);
    let ollama = axum::routing::post(ollama::post).options(completions::options);
    let aliases = route
        .clone()
        .layer(axum::middleware::from_fn(responses_alias));
    let routes = Router::new()
        .route("/v1/chat/completions", route.clone())
        .route("/api/v1/chat/completions", route.clone())
        .route("/v1/messages", route.clone())
        .route("/api/v1/messages", route.clone())
        .route("/v1/responses", route.clone())
        .route("/api/v1/responses", route.clone())
        .route("/v1/responses/compact", route.clone())
        .route("/api/v1/responses/compact", route)
        .route("/v1/messages/count_tokens", count.clone())
        .route("/api/v1/messages/count_tokens", count)
        .route("/api/dashboard/chat/completions", dashboard_chat)
        .route("/v1/api/chat", ollama.clone())
        .route("/api/v1/api/chat", ollama)
        .merge(speech::router())
        .merge(voices::router())
        .merge(videos::router())
        .merge(embeddings::router())
        .merge(search::router())
        .merge(fetch::router())
        .merge(
            public_models::router()
                .route("/v1/", axum::routing::any(canonical_path))
                .route("/api/v1/", axum::routing::any(canonical_path))
                .route("/v1/models/", axum::routing::any(canonical_path))
                .route("/api/v1/models/", axum::routing::any(canonical_path))
                .route_layer(axum::middleware::from_fn(check_slashes)),
        );

    // Nest strips one prefix before dispatch, including for model and video captures.
    // Nesting the full SystemOne router would register /v1/systemone twice.
    let repeated = routes
        .clone()
        .route(
            "/v1/systemone",
            axum::routing::any(
                |axum::extract::State(pool): axum::extract::State<SqlitePool>,
                 request: axum::extract::Request| async move {
                    use tower::ServiceExt;
                    systemone::router().with_state(pool).oneshot(request).await
                },
            ),
        )
        .layer(axum::middleware::from_fn(
            |request: axum::extract::Request, next: axum::middleware::Next| async move {
                let path = request.uri().path();
                if path != "/v1" && !path.starts_with("/v1/") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                next.run(request).await
            },
        ));
    let mut routes = routes
        .merge(voices::dashboard_router())
        .merge(systemone::router())
        .merge(v1beta::router())
        .nest("/v1", repeated)
        .route("/responses", aliases.clone())
        .route("/codex", aliases.clone())
        .route("/codex/", axum::routing::any(canonical_path))
        .route("/codex/{*path}", aliases.layer(axum::middleware::from_fn(check_slashes)));
    let redirect = axum::routing::any(canonical_path);
    let mut prefixes = std::collections::BTreeSet::new();
    for base in V1_BASES {
        prefixes.insert(base.to_owned());
        for suffix in REQUEST_PATHS {
            let mut prefix = base.to_owned();
            for segment in suffix.split('/') {
                prefix.push('/');
                prefix.push_str(segment);
                prefixes.insert(prefix.clone());
            }
        }
    }
    prefixes.insert("/responses".to_owned());
    for prefix in prefixes {
        if !V1_BASES.contains(&prefix.as_str()) {
            routes = routes.route(&format!("{prefix}/"), redirect.clone());
        }
        routes = routes
            .route(&format!("{prefix}//"), redirect.clone())
            .route(&format!("{prefix}//{{*path}}"), redirect.clone());
    }
    for base in V1_BASES {
        for suffix in MEDIA_AND_TOOL_PATHS {
            routes = routes.route(&format!("{base}/{suffix}/"), redirect.clone());
        }
        routes = routes.route(&format!("{base}/videos/{{id}}/"), video_redirect());
    }
    routes.route("/systemone/", redirect)
}

const MEDIA_AND_TOOL_PATHS: [&str; 10] = [
    "audio/speech",
    "audio/transcriptions",
    "audio/voices",
    "images/generations",
    "search",
    "web/fetch",
    "systemone",
    "videos/generations",
    "videos/extensions",
    "videos/edits",
];

fn video_redirect() -> axum::routing::MethodRouter<SqlitePool> {
    axum::routing::any(
        |original: axum::extract::OriginalUri, axum::extract::Path(id): axum::extract::Path<String>| async move {
            if id.is_empty() || matches!(id.as_str(), "." | "..")
                || id.contains(['/', '\\']) || id.chars().any(char::is_control)
            {
                return StatusCode::NOT_FOUND.into_response();
            }
            canonical_path(original).await
        },
    )
}

const V1_BASES: [&str; 3] = ["/v1", "/api/v1", "/v1/v1"];
const REQUEST_PATHS: [&str; 7] = [
    "chat/completions",
    "api/chat",
    "messages",
    "messages/count_tokens",
    "responses",
    "responses/compact",
    "embeddings",
];

async fn check_slashes(
    original: axum::extract::OriginalUri,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = original.0.path();
    if path.ends_with('/') || path.contains("//") {
        return canonical_path(original).await;
    }
    next.run(request).await
}

async fn canonical_path(axum::extract::OriginalUri(uri): axum::extract::OriginalUri) -> Response {
    let raw = uri.path();
    // Next collapses repeated separators before a separate trailing-slash redirect.
    let mut target = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch != '/' || !target.ends_with('/') {
            target.push(ch);
        }
    }
    if target == raw && target.ends_with('/') {
        target.pop();
    }
    let path = target.strip_suffix('/').unwrap_or(&target);
    let trailing_only = raw.strip_suffix('/') == Some(path);
    let allowed = (trailing_only && (path == "/systemone" || V1_BASES.into_iter().any(|base| {
        path.strip_prefix(base)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|suffix| {
                MEDIA_AND_TOOL_PATHS.contains(&suffix)
                    || suffix.strip_prefix("videos/").is_some_and(|id| !id.is_empty() && !id.contains('/'))
            })
    }))) || matches!(path, "/responses" | "/codex")
        || path.starts_with("/codex/")
        || V1_BASES.into_iter().any(|base| {
            path.strip_prefix(base).is_some_and(|rest| {
                matches!(rest, "" | "/models")
                    || rest.starts_with("/models/")
                    || rest.strip_prefix('/').is_some_and(|suffix| REQUEST_PATHS.contains(&suffix))
            })
        });
    if !allowed || target == raw || path.contains('\\') || path.split('/').any(|part| {
        matches!(part.to_ascii_lowercase().as_str(), "." | ".." | "%2e" | "%2e." | ".%2e" | "%2e%2e")
    }) {
        return StatusCode::NOT_FOUND.into_response();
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

async fn responses_alias(
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let mut target = String::from("/api/v1/responses");
    let uri = request.uri();
    if let Some(path) = uri.path().strip_prefix("/codex/") {
        let mut groups = std::collections::HashMap::new();
        let mut keys = Vec::new();
        for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()) {
            let values = groups.entry(key.clone()).or_insert_with(Vec::new);
            if values.is_empty() {
                keys.push(key);
            }
            values.push(value);
        }
        if !groups.contains_key("path") {
            keys.push("path".into());
        }
        // JS enumerates array indices first, then other keys in first-seen order.
        keys.sort_by_key(|key| {
            key.parse::<u32>()
                .ok()
                .filter(|index| index.to_string() == key.as_ref())
                .unwrap_or(u32::MAX)
        });
        target.push('?');
        let query_start = target.len();
        let mut query = url::form_urlencoded::Serializer::for_suffix(target, query_start);
        for key in keys {
            if key == "path" {
                for segment in path.split('/') {
                    query.append_pair("path", segment);
                }
            } else {
                for value in &groups[&key] {
                    query.append_pair(&key, value);
                }
            }
        }
        target = query.finish();
    } else if let Some(query) = uri.query() {
        target.push('?');
        target.push_str(query);
    }
    let Ok(uri) = target.parse() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    *request.uri_mut() = uri;
    next.run(request).await
}

async fn unavailable_response(
    pool: &SqlitePool,
    provider: &str,
    lock: &str,
    label: &str,
    last: Option<Failure>,
    until: chrono::DateTime<chrono::Utc>,
) -> Result<Response> {
    let status = if let Some(error) = last {
        error.0
    } else {
        // Default and Image selection expose deadlines but not the first locked account's code.
        let rows = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT field.value, CAST(json_extract(c.data, '$.errorCode') AS TEXT)
             FROM providerConnections c, json_each(c.data) field
             WHERE c.provider=? AND c.isActive=1 AND field.type='text'
               AND field.key IN (?, 'modelLock___all')
             ORDER BY COALESCE(c.priority,999),c.rowid",
        )
        .bind(provider)
        .bind(format!("modelLock_{lock}"))
        .fetch_all(pool)
        .await?;
        let now = chrono::Utc::now();
        rows.into_iter()
            .find(|(stamp, _)| {
                chrono::DateTime::parse_from_rfc3339(stamp).is_ok_and(|time| time > now)
            })
            .and_then(|(_, code)| code?.trim().parse::<u16>().ok())
            .unwrap_or(503)
    };
    let status = StatusCode::from_u16(status)
        .ok()
        .filter(|s| s.is_client_error() || s.is_server_error())
        .unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    let ms = (until.timestamp_millis() - chrono::Utc::now().timestamp_millis()).max(0);
    let seconds = (ms + 999) / 1000;
    let mut parts = Vec::new();
    for (n, unit) in [(seconds / 3600, "h"), (seconds / 60 % 60, "m"), (seconds % 60, "s")] {
        if n > 0 || (unit == "s" && parts.is_empty()) {
            parts.push(format!("{n}{unit}"));
        }
    }
    const MAX_LABEL_BYTES: usize = 256;
    let label = if label.len() <= MAX_LABEL_BYTES
        && !label.contains("://")
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-/:@".contains(&b))
    {
        label
    } else {
        "provider"
    };
    let message = format!("[{label}] Unavailable (reset after {})", parts.join(" "));
    let mut response = (status, Json(json!({"error":{"message":message}}))).into_response();
    response.headers_mut().insert(axum::http::header::RETRY_AFTER, seconds.max(1).into());
    Ok(response)
}

fn key_limit_response(
    status: StatusCode,
    kind: &str,
    code: &str,
    message: String,
    retry_after: Option<i64>,
) -> Response {
    let mut response = (
        status,
        [
            ("access-control-allow-origin", "*"),
            ("x-should-retry", "false"),
        ],
        Json(json!({"type":"error","error":{"type":kind,"code":code,"message":message}})),
    )
        .into_response();
    if let Some(seconds) = retry_after {
        response
            .headers_mut()
            .insert(axum::http::header::RETRY_AFTER, seconds.into());
    }
    response
}

#[derive(Clone)]
pub(crate) struct Failure(pub(crate) u16, pub(crate) String);
type Result<T> = std::result::Result<T, Failure>;
impl From<model::LoadError> for Failure {
    fn from(error: model::LoadError) -> Self {
        match error {
            model::LoadError::Database(e) => e.into(),
            model::LoadError::Configuration(e) => e.into(),
        }
    }
}

impl From<sqlx::Error> for Failure {
    fn from(_: sqlx::Error) -> Self {
        Self(500, "Database unavailable".into())
    }
}
impl From<serde_json::Error> for Failure {
    fn from(_: serde_json::Error) -> Self {
        Self(500, "Invalid stored configuration".into())
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let (kind, code) = match self.0 {
            400 => ("invalid_request_error", "bad_request"),
            401 => ("authentication_error", "invalid_api_key"),
            402 => ("billing_error", "payment_required"),
            403 => ("permission_error", "insufficient_quota"),
            404 => ("invalid_request_error", "model_not_found"),
            406 => ("invalid_request_error", "model_not_supported"),
            429 => ("rate_limit_error", "rate_limit_exceeded"),
            502 => ("server_error", "bad_gateway"),
            503 => ("server_error", "service_unavailable"),
            504 => ("server_error", "gateway_timeout"),
            500.. => ("server_error", "internal_server_error"),
            _ => ("invalid_request_error", ""),
        };
        (
            StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            [("access-control-allow-origin", "*")],
            Json(json!({"error":{"message":self.1,"type":kind,"code":code}})),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn inference_routes_enforce_remote_key_and_model_access() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        crate::db::update_settings(&pool, &json!({"requireApiKey":false}))
            .await
            .unwrap();
        sqlx::query("INSERT INTO apiKeys(id,key,createdAt,accessRestricted,accessAllow) VALUES('limited','limited',datetime('now'),1,'[]')")
            .execute(&pool).await.unwrap();
        let state = crate::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
        let app = crate::api::router(state);
        for path in [
            "/v1/embeddings",
            "/api/v1/embeddings",
            "/v1/chat/completions",
            "/api/v1/chat/completions",
            "/v1/messages",
            "/api/v1/messages",
            "/v1/responses",
            "/api/v1/responses",
            "/v1/responses/compact",
            "/api/v1/responses/compact",
            "/v1/audio/speech",
            "/api/v1/audio/speech",
        ] {
            for (query, status) in [
                ("", StatusCode::UNAUTHORIZED),
                ("?key=limited", StatusCode::FORBIDDEN),
            ] {
                let request = Request::post(format!("{path}{query}"))
                    .body(Body::from(
                        r#"{"model":"openai/text-embedding-3-small","input":"sample"}"#,
                    ))
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), status, "{path}");
            }
        }
        let original = "openai/gpt-4o";
        let compact = "openai/gpt-4o-mini";
        sqlx::query(
            "INSERT INTO apiKeys(id,key,createdAt,isActive,accessRestricted,accessAllow)
             VALUES ('original-only','original-only',CURRENT_TIMESTAMP,1,1,?)",
        )
        .bind(json!([original]).to_string())
        .execute(&pool)
        .await
        .unwrap();
        // With no accounts, reaching account selection would return 404 instead of 403.
        let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(accounts, 0);
        for path in ["/v1/messages", "/api/v1/messages"] {
            let request = Request::post(path)
                .header("content-type", "application/json")
                .header("x-api-key", "original-only")
                .header("user-agent", "claude-cli/2.1.0 (external, cli)")
                .header("x-claude-code-compaction", "auto")
                .header("x-claude-code-request-class", "compaction")
                .header("x-9router-compact-model", compact)
                .body(Body::from(
                    json!({
                        "model": original,
                        "max_tokens": 64,
                        "messages": [{"role": "user", "content": "Summarize the conversation."}]
                    })
                    .to_string(),
                ))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
            let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["error"]["type"], "permission_error", "{path}");
            assert_eq!(
                body["error"]["message"],
                format!(r#"This API key is not allowed to use model "{compact}""#),
                "{path}"
            );
            let usage: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(usage, 0, "{path}");
        }
        pool.close().await;
    }
}

#[cfg(test)]
#[test]
fn only_periodic_key_limits_send_retry_after() {
    for (status, kind, code, retry) in [
        (
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "key_expired",
            None,
        ),
        (
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limit_error",
            "quota_exceeded",
            None,
        ),
        (
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limit_error",
            "quota_exceeded",
            Some(60),
        ),
    ] {
        let response = key_limit_response(status, kind, code, String::new(), retry);
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()["x-should-retry"], "false");
        assert_eq!(
            response
                .headers()
                .get("retry-after")
                .map(|v| v.to_str().unwrap()),
            retry.map(|_| "60")
        );
    }
}

#[cfg(test)]
pub(crate) mod replay {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use std::cell::Cell;
    use tower::ServiceExt;

    // Numeric HTTPS passes the real address policy without DNS. No socket is opened.
    const ORIGIN: &str = "https://1.1.1.1/v1";
    const PROVIDER: &str = "openai-compatible-replay";
    const PATH: &str = "/v1/chat/completions";
    const SSE: &str = "text/event-stream";
    const JSON: &str = "application/json";

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Case {
        Denied,
        Rejected,
        Json,
        Stream,
        Cancel,
    }

    tokio::task_local! {
        static TURN: Cell<Option<Case>>;
    }

    pub(crate) fn active() -> bool {
        TURN.try_with(|_| ()).is_ok()
    }

    pub(crate) fn check_target(
        url: &reqwest::Url,
        policy: &crate::open_sse::executors::NetworkPolicy<'_>,
    ) {
        if active() {
            assert_eq!(url.as_str(), format!("{ORIGIN}/chat/completions"));
            assert!(policy.proxy.is_none() && policy.local_origin.is_none());
        }
    }

    pub(crate) fn respond(request: reqwest::Request) -> reqwest::Response {
        let case = TURN.with(Cell::take).expect("unexpected extra dispatch");
        assert!(case != Case::Denied, "unauthorized dispatch");
        let stream = matches!(case, Case::Stream | Case::Cancel);
        assert_eq!(request.method(), http::Method::POST);
        assert_eq!(request.url().as_str(), format!("{ORIGIN}/chat/completions"));
        assert_eq!(request.headers()["content-type"], JSON);
        assert_eq!(
            request.headers()["authorization"],
            "Bearer synthetic-upstream"
        );
        assert!(request.headers()["authorization"].is_sensitive());
        assert_eq!(
            request.headers().get("accept").map(|v| v.to_str().unwrap()),
            stream.then_some(SSE)
        );
        let sent: Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            sent,
            json!({"model":"demo","stream":stream,"messages":[{"role":"user","content":"ping"}]})
        );
        let mut response =
            http::Response::builder().header("content-type", if stream { SSE } else { JSON });
        let body = if stream {
            let chunks = [
                "data: {\"choices\":[{\"delta\":{\"content\":\"po",
                "ng\"},\"finish_reason\":null}]}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":5}}\n\n",
                "data: [DONE]\n\n",
            ];
            reqwest::Body::wrap_stream(futures_util::stream::iter(
                chunks.map(Ok::<_, std::io::Error>),
            ))
        } else if case == Case::Rejected {
            response = response.status(400);
            reqwest::Body::from(r#"{"error":{"message":"invalid request"}}"#)
        } else {
            reqwest::Body::from(
                r#"{"choices":[{"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":5}}"#,
            )
        };
        response.body(body).unwrap().into()
    }

    fn assert_message_stream(bytes: &[u8]) {
        let mut frames = std::str::from_utf8(bytes).unwrap().split_terminator("\n\n");
        for kind in [
            "message_start",
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
            "message_delta",
            "message_stop",
        ] {
            let frame = frames.next().unwrap();
            let (event, data) = frame.split_once('\n').unwrap();
            assert_eq!(event, format!("event: {kind}"));
            let value: Value = serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
            assert_eq!(value["type"], kind);
            match kind {
                "message_start" => assert_eq!(value["message"]["role"], "assistant"),
                "content_block_start" => assert_eq!(value["content_block"]["type"], "text"),
                "content_block_delta" => {
                    assert_eq!(value["delta"], json!({"type":"text_delta","text":"pong"}));
                }
                "message_delta" => {
                    assert_eq!(value["delta"]["stop_reason"], "end_turn");
                    assert_eq!(value["usage"]["output_tokens"], 5);
                }
                _ => {}
            }
        }
        assert_eq!(frames.next(), None);
    }

    fn assert_response(result: &Value) {
        assert_eq!(result["object"], "response");
        assert_eq!(result["status"], "completed");
        assert!(result.get("choices").is_none());
        let output = result["output"].as_array().unwrap();
        assert_eq!(output.len(), 1);
        assert_eq!(output[0]["type"], "message");
        assert_eq!(output[0]["role"], "assistant");
        assert_eq!(output[0]["content"][0]["type"], "output_text");
        assert_eq!(output[0]["content"][0]["text"], "pong");
        assert_eq!(result["usage"]["input_tokens"], 11);
        assert_eq!(result["usage"]["output_tokens"], 5);
        assert_eq!(result["usage"]["total_tokens"], 16);
    }

    fn assert_response_stream(bytes: &[u8]) {
        let mut frames = std::str::from_utf8(bytes).unwrap().split_terminator("\n\n");
        let mut id = Value::Null;
        let mut item = Value::Null;
        for (index, kind) in [
            "response.created",
            "response.in_progress",
            "response.output_item.added",
            "response.content_part.added",
            "response.output_text.delta",
            "response.output_text.done",
            "response.content_part.done",
            "response.output_item.done",
            "response.completed",
        ]
        .into_iter()
        .enumerate()
        {
            let frame = frames.next().unwrap();
            let (event, data) = frame.split_once('\n').unwrap();
            assert_eq!(event, format!("event: {kind}"));
            let value: Value = serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
            assert_eq!(value["type"], kind);
            assert_eq!(value["sequence_number"], index + 1);
            match kind {
                "response.created" => {
                    id = value["response"]["id"].clone();
                    assert!(id.is_string());
                }
                "response.in_progress" => assert_eq!(value["response"]["id"], id),
                "response.output_text.delta" => assert_eq!(value["delta"], "pong"),
                "response.output_text.done" => assert_eq!(value["text"], "pong"),
                "response.output_item.done" => item = value["item"].clone(),
                "response.completed" => {
                    let result = &value["response"];
                    assert_response(result);
                    assert_eq!(result["id"], id);
                    assert_eq!(result["output"][0], item);
                }
                _ => {}
            }
        }
        assert_eq!(frames.next(), None);
    }

    async fn run(case: Case) {
        run_at(PATH, case).await;
    }

    async fn run_at(path: &str, case: Case) {
        let messages = matches!(path, "/v1/messages" | "/api/v1/messages");
        let responses = matches!(path, "/v1/responses" | "/api/v1/responses");
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let usage_session = crate::db::start_usage_writes().unwrap();
        crate::db::update_settings(&pool, &json!({"requireApiKey":true}))
            .await
            .unwrap();
        sqlx::query("INSERT INTO apiKeys(id,key,createdAt) VALUES('client','synthetic-client',datetime('now'))")
            .execute(&pool).await.unwrap();
        let data = json!({"apiKey":"synthetic-upstream","providerSpecificData":{"apiType":"chat","baseUrl":ORIGIN}});
        sqlx::query("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES('account',?,'apikey',1,?,datetime('now'),datetime('now'))")
            .bind(PROVIDER).bind(data.to_string()).execute(&pool).await.unwrap();
        let state = crate::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
        let stream = matches!(case, Case::Stream | Case::Cancel);
        let mut req = Request::post(path)
            .header("content-type", JSON)
            .header("accept", if stream { SSE } else { JSON });
        if case != Case::Denied {
            req = if messages {
                req.header("x-api-key", "synthetic-client")
            } else {
                req.header("authorization", "Bearer synthetic-client")
            };
        }
        let content = if messages {
            json!([{"type":"text","text":"ping"}])
        } else {
            json!("ping")
        };
        let mut input = json!({"model":format!("{PROVIDER}/demo"),"stream":stream});
        if responses {
            input["input"] = json!([{"type":"message","role":"user","content":content}]);
        } else {
            input["messages"] = json!([{"role":"user","content":content}]);
        }
        let request = req.body(Body::from(input.to_string())).unwrap();
        TURN.scope(Cell::new(Some(case)), async {
            let response = crate::api::router(state).oneshot(request).await.unwrap();
            assert_eq!(TURN.with(Cell::get).is_some(), case == Case::Denied);
            let status = match case {
                Case::Denied => StatusCode::UNAUTHORIZED,
                Case::Rejected => StatusCode::BAD_REQUEST,
                _ => StatusCode::OK,
            };
            assert_eq!(response.status(), status);
            if !status.is_success() {
                return;
            }
            assert_eq!(
                response.headers()["content-type"],
                if stream { SSE } else { JSON }
            );
            let mut body = response.into_body();
            if responses && stream {
                assert_response_stream(&body.collect().await.unwrap().to_bytes());
            } else if messages && stream {
                assert_message_stream(&body.collect().await.unwrap().to_bytes());
            } else if stream {
                let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
                let event = std::str::from_utf8(&first)
                    .unwrap()
                    .trim()
                    .strip_prefix("data: ")
                    .unwrap();
                let chunk: Value = serde_json::from_str(event).unwrap();
                assert_eq!(chunk["choices"][0]["delta"]["content"], "pong");
                if case == Case::Cancel {
                    return;
                }
                let rest = body.collect().await.unwrap().to_bytes();
                let mut events = std::str::from_utf8(&rest)
                    .unwrap()
                    .lines()
                    .filter(|s| !s.is_empty());
                let end: Value =
                    serde_json::from_str(events.next().unwrap().strip_prefix("data: ").unwrap())
                        .unwrap();
                assert_eq!(end["choices"][0]["finish_reason"], "stop");
                assert_eq!(end["usage"]["completion_tokens"], 5);
                assert_eq!(events.next(), Some("data: [DONE]"));
                assert_eq!(events.next(), None);
            } else {
                let bytes = body.collect().await.unwrap().to_bytes();
                let result: Value = serde_json::from_slice(&bytes).unwrap();
                if responses {
                    assert_response(&result);
                } else if messages {
                    assert_eq!(result["type"], "message");
                    assert_eq!(result["role"], "assistant");
                    assert_eq!(result["content"], json!([{"type":"text","text":"pong"}]));
                    assert_eq!(result["stop_reason"], "end_turn");
                    assert_eq!(result["usage"]["output_tokens"], 5);
                    assert!(result.get("choices").is_none());
                } else {
                    assert_eq!(result["choices"][0]["message"]["content"], "pong");
                    assert_eq!(result["usage"]["completion_tokens"], 5);
                }
            }
        })
        .await;
        usage_session.flush_pending();
        crate::db::drain_usage_writes().await;
        drop(usage_session);
        pool.close().await;
        let pool = crate::db::open(dir.path()).await.unwrap();
        let rows: Vec<(String,String,String,String,String,i64,i64)> = sqlx::query_as(
            "SELECT provider,model,connectionId,apiKey,endpoint,promptTokens,completionTokens FROM usageHistory"
        ).fetch_all(&pool).await.unwrap();
        if matches!(case, Case::Json | Case::Stream) {
            assert_eq!(
                rows,
                [(
                    PROVIDER.to_owned(),
                    "demo".to_owned(),
                    "account".to_owned(),
                    "synthetic-client".to_owned(),
                    path.to_owned(),
                    11,
                    5
                )]
            );
        } else {
            assert!(rows.is_empty());
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn responses_replay_both_prefixes() {
        for path in ["/v1/responses", "/api/v1/responses"] {
            for case in [Case::Denied, Case::Rejected, Case::Json, Case::Stream] {
                run_at(path, case).await;
            }
        }
    }

    #[tokio::test]
    async fn messages_replay_both_prefixes() {
        for path in ["/v1/messages", "/api/v1/messages"] {
            for case in [Case::Denied, Case::Json, Case::Stream] {
                run_at(path, case).await;
            }
        }
    }

    #[tokio::test]
    async fn json_usage() {
        run(Case::Json).await;
    }
    #[tokio::test]
    async fn fragmented_sse_usage() {
        run(Case::Stream).await;
    }
    #[tokio::test]
    async fn denied_no_dispatch() {
        run(Case::Denied).await;
    }
    #[tokio::test]
    async fn rejected_no_usage() {
        run(Case::Rejected).await;
    }
    #[tokio::test]
    async fn cancelled_no_usage() {
        run(Case::Cancel).await;
    }
}
