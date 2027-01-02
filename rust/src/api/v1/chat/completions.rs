use super::{Failure, chat};
use axum::{
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, Uri},
    response::{IntoResponse, Response},
};
use sqlx::SqlitePool;

pub(super) async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "GET, POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}

pub(super) async fn post(
    State(pool): State<SqlitePool>,
    axum::extract::OriginalUri(original): axum::extract::OriginalUri,
    uri: Uri,
    headers: HeaderMap,
    raw: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match raw {
        Ok(b) => b,
        Err(e) => return e.into_response(),
    };
    // Fetch Request.json() consumes a leading UTF-8 BOM.
    let json = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let Ok(body) = serde_json::from_slice(json) else {
        return Failure(400, "Invalid JSON body".into()).into_response();
    };
    // The router already strips the first /v1 for doubled prefixes.
    let uri = if uri.path().starts_with("/v1/") {
        let mut parts = uri.into_parts();
        let Some(path) = parts.path_and_query.take() else {
            return axum::http::StatusCode::BAD_REQUEST.into_response();
        };
        let Ok(target) = format!("/api{path}").parse() else {
            return axum::http::StatusCode::BAD_REQUEST.into_response();
        };
        parts.path_and_query = Some(target);
        let Ok(uri) = Uri::from_parts(parts) else {
            return axum::http::StatusCode::BAD_REQUEST.into_response();
        };
        uri
    } else {
        uri
    };
    chat::handle_with_endpoint(&pool, &uri, &headers, body, original.path())
        .await
        .into_response()
}

pub(super) async fn dashboard(
    State(pool): State<SqlitePool>,
    headers: HeaderMap,
    raw: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match raw {
        Ok(b) => b,
        Err(e) => return e.into_response(),
    };
    let json = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let Ok(body) = serde_json::from_slice(json) else {
        return Failure(400, "Invalid JSON body".into()).into_response();
    };
    chat::handle_dashboard(&pool, &headers, body).await.into_response()
}
