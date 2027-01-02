mod events;
mod font;
mod factsheet;
mod pin;
mod profile;
mod slab;
mod install;
mod messages;
mod png;
mod render;
mod runtime;

use crate::proxy::Peer;

use crate::api::auto_options;
use axum::{
    Extension, Json, Router,
    extract::{Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqlitePool;

pub fn router() -> Router<SqlitePool> {
    let manager = std::sync::Arc::new(std::sync::OnceLock::<runtime::Runtime>::new());
    Router::new()
        .route("/api/pxpipe/health", auto_options!(get(health).post(health)))
        .route("/api/pxpipe/start", auto_options!(post(start)))
        .route("/api/pxpipe/stop", auto_options!(post(stop)))
        .route("/api/pxpipe/restart", auto_options!(post(restart)))
        .route("/api/pxpipe/install", auto_options!(post(install::post)))
        .route_layer(middleware::from_fn(direct))
        .route("/api/pxpipe/status", auto_options!(get(status)))
        .route("/api/pxpipe/stats", auto_options!(get(events::stats)))
        .route("/api/pxpipe/logs", auto_options!(get(events::logs)))
        .layer(Extension(manager))
}

async fn direct(req: Request, next: Next) -> Response {
    if !req
        .extensions()
        .get::<Peer>()
        .is_some_and(|peer| peer.local)
    {
        return reply(StatusCode::FORBIDDEN, json!({"error":"Local only"}));
    }
    next.run(req).await
}

#[derive(Clone, Copy)]
struct RollbackFailed;

#[derive(Clone, Copy)]
struct NotInstalled;

fn reply(status: StatusCode, data: Value) -> Response {
    let headers = [(header::CACHE_CONTROL, "private, no-store")];
    let not_installed = data["code"] == "NOT_INSTALLED" && status == StatusCode::CONFLICT;
    let rollback_failed = data["code"] == "ROLLBACK_FAILED";
    let mut response = (status, headers, Json(data)).into_response();
    if not_installed {
        response.extensions_mut().insert(NotInstalled);
    }
    if rollback_failed {
        response.extensions_mut().insert(RollbackFailed);
    }
    response
}

type Owner = Extension<std::sync::Arc<std::sync::OnceLock<runtime::Runtime>>>;

fn manager(pool: &SqlitePool, Extension(owner): Owner) -> runtime::Runtime {
    owner.get_or_init(|| runtime::Runtime::shared(pool, true)).clone()
}

async fn health(State(pool): State<SqlitePool>, owner: Owner) -> Response {
    manager(&pool, owner).handle(&pool, runtime::Action::Health).await
}

async fn start(
    State(pool): State<SqlitePool>,
    owner: Owner,
    peer: Extension<Peer>,
    bound: Option<Extension<crate::api::BoundPort>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let manager = manager(&pool, owner.clone());
    let response = manager.handle(&pool, runtime::Action::Start).await;
    if response.extensions().get::<NotInstalled>().is_none() {
        return response;
    }
    let Ok(settings) = crate::db::get_settings(&pool).await else {
        return reply(StatusCode::INTERNAL_SERVER_ERROR, json!({"error":"Failed to read PXPIPE settings"}));
    };
    if settings["pxpipeAutoInstall"] != true {
        return response;
    }
    // Auto-install must pass the same direct-session checks as explicit installation.
    let installed = install::post(State(pool.clone()), owner, peer, bound, headers).await;
    if !installed.status().is_success() {
        return installed;
    }
    match manager.status(&pool).await {
        Ok(view) => reply(StatusCode::OK, view),
        Err(err) => err,
    }
}

async fn stop(State(pool): State<SqlitePool>, owner: Owner) -> Response {
    manager(&pool, owner).handle(&pool, runtime::Action::Stop).await
}

async fn restart(State(pool): State<SqlitePool>, owner: Owner) -> Response {
    manager(&pool, owner).handle(&pool, runtime::Action::Restart).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    pxpipe_enabled: bool,
    pxpipe_auto_install: bool,
    pxpipe_min_chars: u64,
    #[serde(deserialize_with = "deserialize_timeout_ms")]
    pxpipe_timeout_ms: u64,
}

fn timeout_ms(value: &Value) -> Option<u64> {
    let ms = match value {
        Value::String(text) => text.trim().parse::<u64>().ok()?,
        _ => value.as_u64()?,
    };
    (1..=i32::MAX as u64).contains(&ms).then_some(ms)
}

fn deserialize_timeout_ms<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    timeout_ms(&Value::deserialize(deserializer)?)
        .ok_or_else(|| serde::de::Error::custom("Invalid PXPIPE timeout"))
}

async fn status(State(pool): State<SqlitePool>, owner: Owner) -> Response {
    let settings = crate::db::get_settings(&pool)
        .await
        .ok()
        .and_then(|value| serde_json::from_value::<Settings>(value).ok());
    let Some(settings) = settings else {
        return reply(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": "Failed to read PXPIPE settings"}),
        );
    };

    let mut view = match manager(&pool, owner).status(&pool).await {
        Ok(view) => view,
        Err(err) => return err,
    };
    view["enabled"] = json!(settings.pxpipe_enabled);
    view["autoInstall"] = json!(settings.pxpipe_auto_install);
    view["minChars"] = json!(settings.pxpipe_min_chars);
    view["timeoutMs"] = json!(settings.pxpipe_timeout_ms);
    reply(StatusCode::OK, view)
}
