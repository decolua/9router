use crate::api::console;
mod files;
mod translate;

use super::response;
use crate::api::auto_options;
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{FromRequest, State, rejection::JsonRejection},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::{db, lib::oauth::check_and_refresh_token, open_sse::executors, sse::model};

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/translator/load", auto_options!(get(files::load)))
        .route("/api/translator/save", auto_options!(post(files::save)))
        .route("/api/translator/translate", auto_options!(post(translate::run)))
        .route("/api/translator/send", auto_options!(post(send)))
        .route(
            "/api/translator/console-logs",
            auto_options!(get(console::list).delete(console::clear)),
        )
        .route("/api/translator/console-logs/stream", auto_options!(get(console::stream)))
}

struct TranslatorJson(Json<Value>);

type Input = std::result::Result<TranslatorJson, JsonRejection>;

impl<S: Send + Sync> axum::extract::FromRequest<S> for TranslatorJson {
    type Rejection = JsonRejection;

    async fn from_request(req: axum::extract::Request, state: &S) -> Input {
        // Let Axum validate the media type before reading the original, size-limited body.
        let mut probe = axum::extract::Request::new(Body::from("null"));
        if let Some(content_type) = req.headers().get(header::CONTENT_TYPE) {
            probe.headers_mut().insert(header::CONTENT_TYPE, content_type.clone());
        }
        Json::<Value>::from_request(probe, state).await?;

        let bytes = bytes::Bytes::from_request(req, state).await?;
        let payload = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
        Json::from_bytes(payload).map(Self)
    }
}
type Result<T> = std::result::Result<T, Failure>;

struct Failure(u16, String);

impl From<crate::sse::Failure> for Failure {
    fn from(error: crate::sse::Failure) -> Self {
        Self(error.0, error.1)
    }
}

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
        Self(500, "Storage unavailable".into())
    }
}

impl From<serde_json::Error> for Failure {
    fn from(_: serde_json::Error) -> Self {
        Self(500, "Invalid stored data".into())
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        response(
            StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            json!({"success":false,"error":self.1}),
        )
    }
}

fn bad(message: &str) -> Failure {
    Failure(400, message.into())
}

fn parse(input: Input) -> Result<Value> {
    input
        .map(|TranslatorJson(Json(value))| value)
        .map_err(|e| Failure(e.status().as_u16(), "Invalid JSON request".into()))
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|s| !s.trim().is_empty())
}

fn canonical_plan(provider: &str) -> &str {
    crate::open_sse::providers::lookup(provider)
        .filter(|p| p.id == executors::GOOGLE_AI_PLAN)
        .map_or(provider, |p| p.id)
}

fn missing_connection(provider: &str) -> Failure {
    let mut message = "No active connection for provider".to_owned();
    if provider.len() <= 128 && crate::api::usage::public_label(provider, false)
        && provider.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
    {
        message.push_str(": ");
        message.push_str(provider);
    }
    Failure(400, message)
}

async fn active(pool: &SqlitePool, provider: &str) -> Result<Value> {
    let account = db::get_provider_connections(pool, Some(provider), Some(true))
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| missing_connection(provider))?;
    if provider != executors::GOOGLE_AI_PLAN {
        return Ok(account);
    }
    let denied = || Failure(403, "Google AI Plan authorization required".into());
    if account["authType"] != "oauth" {
        return Err(denied());
    }
    // Renew before dispatch so an expired grant never requires replaying an interaction.
    let account = match check_and_refresh_token(pool, &account, false).await {
        Ok(true) => refreshed_account(pool, &account).await?,
        Ok(false) => account,
        Err(crate::lib::oauth::RefreshError::Reauthorize) => return Err(denied()),
        Err(_) => return Err(Failure(503, "OAuth refresh unavailable".into())),
    };
    if crate::lib::oauth::Provider::verified_plan_token(&account).is_none() {
        return Err(denied());
    }
    Ok(account)
}

async fn refreshed_account(pool: &SqlitePool, before: &Value) -> Result<Value> {
    let id = field(before, "id").ok_or_else(|| bad("Invalid connection"))?;
    db::get_provider_connection_by_id(pool, id)
        .await?
        .filter(|row| {
            row["id"] == id && row["isActive"] == true && row["authType"] == "oauth"
                && row["provider"] == before["provider"] && crate::sse::same_account(before, row)
        })
        .ok_or_else(|| Failure(503, "Connection changed".into()))
}

async fn dispatch(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    body: Value,
    account: &Value,
) -> Result<reqwest::Response> {
    let proxy = crate::lib::oauth::RefreshError::saved_proxy(pool, account, provider)
        .await.map_err(|_| Failure(503, "Proxy unavailable".into()))?;
    let id = field(account, "id").ok_or_else(|| bad("Invalid connection"))?;
    let current = db::get_provider_connection_by_id(pool, id).await?
        .filter(|row| row["isActive"] == true && row["provider"] == provider
            && crate::sse::same_account(account, row)
            && row["accessToken"] == account["accessToken"]
            && row["apiKey"] == account["apiKey"]
            && row["providerSpecificData"] == account["providerSpecificData"])
        .ok_or_else(|| Failure(503, "Connection changed".into()))?;
    let policy = executors::NetworkPolicy {
        proxy: proxy.as_deref(),
        ..Default::default()
    };
    let stream = body["stream"] != false;
    executors::execute(provider, model, body, stream, &current, &policy)
        .await
        .map_err(|error| {
            use executors::TransportError::*;
            match error {
                UnsupportedProvider => Failure(501, "Unsupported provider".into()),
                InvalidRequest => bad("Invalid provider request"),
                InvalidDestination => bad("Invalid provider destination"),
                ProxyUnavailable => Failure(503, "Proxy unavailable".into()),
                Timeout => Failure(504, "Provider request timed out".into()),
                _ => Failure(502, "Provider request failed".into()),
            }
        })
}

async fn send(
    State(pool): State<SqlitePool>,
    Extension(logs): Extension<console::Logs>,
    input: Input,
) -> Result<Response> {
    let mut request = parse(input)?;
    let invalid = || bad("provider, model, and body required");
    if !request["body"].is_object() {
        return Err(invalid());
    }
    let body = request["body"].take();
    let provider = canonical_plan(field(&request, "provider").ok_or_else(invalid)?);
    let model = field(&request, "model").ok_or_else(invalid)?;
    let account = active(&pool, provider).await?;
    // Plan interactions may consume quota even on failure.
    let retry = (provider != executors::GOOGLE_AI_PLAN && account["authType"] == "oauth")
        .then(|| body.clone());
    let mut secrets = Vec::new();
    files::collect(&account, &mut secrets);
    let mut upstream = dispatch(&pool, provider, model, body, &account).await?;
    if matches!(upstream.status().as_u16(), 401 | 403)
        && let Some(body) = retry
        && check_and_refresh_token(&pool, &account, true)
            .await
            .map_err(|_| Failure(503, "OAuth refresh unavailable".into()))?
    {
        let latest = refreshed_account(&pool, &account).await?;
        let renewed = field(&latest, "accessToken").is_some_and(|token| {
            !token.trim().is_empty() && Some(token) != field(&account, "accessToken")
        }) || (provider == "github" && field(&latest["providerSpecificData"], "copilotToken")
            .is_some_and(|token| !token.trim().is_empty()
                && Some(token) != field(&account["providerSpecificData"], "copilotToken")));
        if renewed {
            files::collect(&latest, &mut secrets);
            upstream = dispatch(&pool, provider, model, body, &latest).await?;
        }
    }
    let status = upstream.status();
    logs.record("send", status);
    if !status.is_success() {
        let code = if status.is_redirection() {
            502
        } else {
            status.as_u16()
        };
        let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
        // Never echo raw upstream errors: they can include credentials.
        return Ok(response(
            status,
            json!({
                "success": false,
                "error": format!("Provider error: {code}"),
                "details": status.canonical_reason().unwrap_or("Provider request failed")
            }),
        ));
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store, no-transform"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        files::masked_stream(upstream, secrets),
    )
        .into_response())
}
