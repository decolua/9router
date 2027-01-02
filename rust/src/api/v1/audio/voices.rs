use crate::open_sse::providers;
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;

#[path = "../../media_providers/mod.rs"]
mod media_providers;

const PROVIDERS: &[&str] = &[
    "elevenlabs",
    "deepgram",
    "inworld",
    "edge-tts",
    "local-device",
];

// Mount outside the repeated public /v1 prefix, under the dashboard guard.
pub(super) fn dashboard_router() -> Router<SqlitePool> {
    media_providers::router()
}

pub(super) fn router() -> Router<SqlitePool> {
    let route = get(voices).options(options);
    Router::new()
        .route("/v1/audio/voices", route.clone())
        .route("/api/v1/audio/voices", route)
}

async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "GET, OPTIONS"),
    ]
}

fn reply(status: StatusCode, data: Value) -> Response {
    (status, [("access-control-allow-origin", "*")], Json(data)).into_response()
}

async fn voices(State(pool): State<SqlitePool>, uri: Uri) -> Response {
    let query = |name: &str| {
        url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
            .filter(|s| !s.is_empty())
    };
    let provider = query("provider").unwrap_or_default();
    if !PROVIDERS.contains(&provider.as_str()) {
        let message = format!("provider must be one of: {}", PROVIDERS.join(", "));
        return reply(
            StatusCode::BAD_REQUEST,
            json!({"error":{"message":message,"type":"invalid_request_error"}}),
        );
    }
    let lang = query("lang");
    let mut data = match media_providers::list(&pool, &provider, lang.as_deref()).await {
        Ok(data) => data,
        Err((status, message)) => {
            return reply(
                status,
                json!({"error":{"message":message,"type":"server_error"}}),
            );
        }
    };
    let alias = providers::lookup(&provider)
        .map(|p| p.ui_alias)
        .filter(|s| !s.is_empty())
        .unwrap_or(provider.as_str());
    for row in &mut data {
        let id = row["id"].as_str().unwrap_or_default();
        *row = json!({"id":id,"name":row["name"],"lang":row["lang"],"gender":row["gender"],"model":format!("{alias}/{id}")});
    }
    reply(StatusCode::OK, json!({"object":"list","data":data}))
}
