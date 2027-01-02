use axum::{
    Json,
    body::Bytes,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{Duration, Utc};
use serde_json::{Value, json};

const COOKIE_LIFETIME: Duration = Duration::days(365);
const LOCALES: &[&str] = &[
    "en", "vi", "zh-CN", "zh-TW", "ja", "pt-BR", "pt-PT", "ko", "es", "de", "fr", "he", "ar", "ru",
    "pl", "cs", "nl", "tr", "uk", "tl", "id", "km", "th", "hi", "bn", "ur", "ro", "sv", "it", "el",
    "hu", "fi", "da", "no", "fa",
];

pub(super) async fn set(body: Bytes) -> Response {
    let payload = match serde_json::from_slice::<Value>(&body) {
        Ok(value) if !value.is_null() => value,
        _ => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Failed to set locale" })),
            )
                .into_response();
        }
    };
    let Some(locale) = payload
        .get("locale")
        .and_then(Value::as_str)
        .filter(|code| LOCALES.contains(code))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid locale" })),
        )
            .into_response();
    };

    let expires = Utc::now() + COOKIE_LIFETIME;
    let cookie = format!(
        "locale={locale}; Path=/; Expires={}; Max-Age={}",
        expires.format("%a, %d %b %Y %H:%M:%S GMT"),
        COOKIE_LIFETIME.num_seconds()
    );
    (
        [(header::SET_COOKIE, cookie)],
        Json(json!({ "success": true, "locale": locale })),
    )
        .into_response()
}
