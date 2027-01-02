use crate::api::auto_options;
use axum::{Router, http::header};

pub fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new().route(
        "/api/init",
        auto_options!(get(|| async {
            (
                [(header::CONTENT_TYPE, "text/plain;charset=UTF-8")],
                "Initialized",
            )
        })),
    )
}
