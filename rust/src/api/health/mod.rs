use axum::{
    Json, Router,
    http::{HeaderName, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use serde_json::json;

const CORS_HEADERS: [(HeaderName, &str); 3] = [
    (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
    (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS"),
    (header::ACCESS_CONTROL_ALLOW_HEADERS, "*"),
];

pub fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new().route("/api/health", get(health).options(options))
}

async fn health() -> impl IntoResponse {
    (CORS_HEADERS, Json(json!({ "ok": true })))
}

async fn options() -> impl IntoResponse {
    (StatusCode::NO_CONTENT, CORS_HEADERS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::{Body, to_bytes}, http::{Method, Request}};
    use tower::ServiceExt;

    #[tokio::test]
    async fn public_health_and_preflight() {
        for (method, status, expected) in [
            (Method::GET, StatusCode::OK, r#"{"ok":true}"#),
            (Method::OPTIONS, StatusCode::NO_CONTENT, ""),
            (Method::HEAD, StatusCode::OK, ""),
        ] {
            let req = Request::builder().uri("/api/health").method(method).body(Body::empty()).unwrap();
            let res = router::<()>().oneshot(req).await.unwrap();
            assert_eq!(res.status(), status);
            for (key, value) in CORS_HEADERS {
                assert_eq!(res.headers()[key], value);
            }
            assert_eq!(to_bytes(res.into_body(), 128).await.unwrap().as_ref(), expected.as_bytes());
        }
    }
}
