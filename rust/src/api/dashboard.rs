#[path = "aliases/mod.rs"]
mod aliases;
#[path = "combos/mod.rs"]
mod combos;
#[path = "headroom/mod.rs"]
pub(super) mod headroom;
#[path = "hidden_models/mod.rs"]
mod hidden_models;
#[path = "locale/mod.rs"]
mod locale;
#[path = "mcp/mod.rs"]
mod mcp;
#[path = "models/mod.rs"]
mod models;
#[path = "provider_nodes/mod.rs"]
mod provider_nodes;
#[path = "providers/mod.rs"]
mod providers;
#[path = "pxpipe/mod.rs"]
mod pxpipe;
#[path = "tags/mod.rs"]
mod tags;
#[path = "translator/mod.rs"]
mod translator;

use axum::{
    Router,
    routing::{get, post},
};
use sqlx::SqlitePool;

pub(super) use super::assets::{failure, response};

impl crate::lib::auth::AuthState {
    pub fn server_router(
        &self,
        stop: tokio_util::sync::CancellationToken,
        port: u16,
    ) -> (Router, Vec<tokio::task::JoinHandle<()>>) {
        let (app, tasks) = self.server_router_with_tasks(stop, port);
        (app, tasks.into_handles())
    }

    pub(super) fn server_router_with_tasks(
        &self,
        stop: tokio_util::sync::CancellationToken,
        port: u16,
    ) -> (Router, super::ServerTasks) {
        let catalog = models::sync::SyncState::new(stop.clone());
        let refreshes = models::Refreshes::default();
        let app = super::routes(self.clone())
            .layer(axum::Extension(catalog.clone()))
            .layer(axum::Extension(refreshes.clone()));
        let mut tasks = super::ServerTasks {
            oauth: self.start_oauth_worker(stop.clone()),
            auto_ping: None,
            other: Vec::new(),
        };
        if provider_schedule_enabled(port) {
            tasks.auto_ping = Some(tokio::spawn(super::usage::run_auto_ping(
                self.pool.clone(),
                stop.clone(),
            )));
            tasks.other.push(tokio::spawn(refreshes.schedule(self.pool.clone(), stop)));
            tasks.other.extend(catalog.start(self.pool.clone(), port));
        }
        (app, tasks)
    }
}

fn provider_schedule_enabled(port: u16) -> bool {
    use std::env::{var, var_os};
    // The isolated startup contract clears the environment and binds port zero.
    !cfg!(test)
        && port != 0
        && !var("NODE_ENV").is_ok_and(|v| v.eq_ignore_ascii_case("test"))
        && var_os("RUST_TEST_THREADS").is_none()
        && !matches!(
            var("NEXT_PHASE").as_deref(),
            Ok("phase-production-build" | "phase-export" | "phase-test" | "phase-static")
        )
        && !["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"]
            .iter()
            .any(|key| {
                var(key)
                    .is_ok_and(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "1" | "on"))
            })
}

// Mount before applying the shared session and tunnel guard.
pub(super) fn router() -> Router<SqlitePool> {
    let refreshes = models::Refreshes::default();
    let fallback = models::sync::SyncState::default();
    super::assets::router()
        .route("/api/locale", crate::api::auto_options!(post(locale::set)))
        .route("/api/tags", get(tags::list).options(tags::options))
        .route("/api/combos", crate::api::auto_options!(get(combos::list).post(combos::create)))
        .route(
            "/api/combos/presets",
            crate::api::auto_options!(get(combos::presets::preview).post(combos::presets::create)),
        )
        .route(
            "/api/combos/{id}",
            crate::api::auto_options!(
                get(combos::detail)
                    .put(combos::update)
                    .delete(combos::delete)
            ),
        )
        .merge(provider_nodes::router())
        .merge(providers::router())
        .merge(translator::router())
        .merge(mcp::router())
        .merge(headroom::router())
        .merge(pxpipe::router())
        .route("/api/models", crate::api::auto_options!(get(models::list).put(models::update)))
        .route("/api/models/test", crate::api::auto_options!(post(models::ping::test)))
        .route(
            "/api/models/catalog-sync",
            crate::api::auto_options!(get(models::sync::status).post(models::sync::run))
                .layer(axum::middleware::map_request(
                    move |mut req: axum::extract::Request| {
                        req.extensions_mut().get_or_insert_with(|| fallback.clone());
                        std::future::ready(req)
                    },
                )),
        )
        .route(
            "/api/models/availability",
            crate::api::auto_options!(get(models::availability).post(models::clear_cooldown)),
        )
        .route(
            "/api/models/disabled",
            crate::api::auto_options!(
                get(hidden_models::disabled)
                    .post(hidden_models::disable)
                    .delete(hidden_models::enable)
            ),
        )
        .route(
            "/api/models/custom",
            crate::api::auto_options!(
                get(hidden_models::custom)
                    .post(hidden_models::save)
                    .delete(hidden_models::remove)
            ),
        )
        .route(
            "/api/models/alias",
            crate::api::auto_options!(
                get(aliases::list)
                    .put(aliases::update)
                    .delete(aliases::delete)
            ),
        )
        .route(
            "/api/providers/{connectionId}/models",
            crate::api::auto_options!(get(models::connection).post(models::connection))
                .layer(axum::middleware::map_request(
                    move |mut req: axum::extract::Request| {
                        req.extensions_mut()
                            .get_or_insert_with(|| refreshes.clone());
                        std::future::ready(req)
                    },
                )),
        )
}
