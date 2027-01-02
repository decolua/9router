mod prompt;
mod proxy_test;
mod strategy;

use super::dashboard::{failure, response};
use crate::api::auto_options;
use axum::{
    Router,
    extract::State,
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;

pub fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/settings/proxy-test", auto_options!(post(proxy_test::test)))
        .route(
            "/api/settings/database",
            auto_options!(get(export_database).post(import_database)),
        )
        .route("/api/settings/require-login", auto_options!(get(require_login)))
}
async fn verify_database_password(
    password: String,
    stored: &Value,
    local: bool,
) -> Result<bool, ()> {
    use ring::hmac;
    match stored {
        Value::String(hash) if !hash.is_empty() => {
            if password.len() > BCRYPT_MAX_BYTES {
                return Ok(false);
            }
            if hash.encode_utf16().count() != 60 {
                return Ok(false);
            }
            let hash = hash.clone();
            tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash))
                .await
                .map_err(|_| ())?
                .map_err(|_| ())
        }
        Value::Null | Value::String(_) => {
            let expected = match crate::lib::auth::initial_password().map_err(|_| ())? {
                Some(value) => value,
                _ if local => crate::lib::auth::DEFAULT_PASSWORD.to_owned(),
                _ => return Ok(false),
            };
            let key = hmac::Key::new(hmac::HMAC_SHA256, expected.as_bytes());
            let tag = hmac::sign(&key, expected.as_bytes());
            Ok(hmac::verify(&key, password.as_bytes(), tag.as_ref()).is_ok())
        }
        _ => Err(()),
    }
}

async fn export_database(
    State(pool): State<SqlitePool>,
    axum::Extension(peer): axum::Extension<crate::proxy::Peer>,
    headers: axum::http::HeaderMap,
) -> Response {
    let denied = || failure(StatusCode::UNAUTHORIZED, "Invalid password");
    let internal = || {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to export database",
        )
    };
    // Database export still requires a password for verified CLI requests.
    let mut values = headers.get_all("x-9r-password").iter();
    let Some(password) = values.next().and_then(|v| v.to_str().ok()) else {
        return denied();
    };
    if password.is_empty() || values.next().is_some() {
        return denied();
    }
    let _guard = crate::lib::auth::PASSWORD_WRITE.lock().await;
    let Some(data) = load(&pool).await else {
        return internal();
    };
    match verify_database_password(password.to_owned(), &data["password"], peer.local).await {
        Ok(true) => (),
        Ok(false) => return denied(),
        Err(()) => return internal(),
    }
    match crate::db::export_db(&pool, &data["password"]).await {
        Ok(Some(mut payload)) => {
            // MCP connection data is local and may contain credentials or launch commands.
            let Some(snapshot) = payload.as_object_mut() else {
                return internal();
            };
            snapshot.remove("mcpServers");
            // Keep local credentials and host integrations out of exported settings.
            let Some(settings) = payload.get_mut("settings").and_then(Value::as_object_mut) else {
                return internal();
            };
            settings.retain(|key, value| match key.as_str() {
                "requireLogin" | "requireApiKey" => value.is_boolean(),
                name if PING_PROVIDERS.iter().any(|&(_, k)| k == name) => {
                    prepare_imported_setting(name, value)
                }
                "theme" | "quotaVisibility" | "fallbackStrategy" | "stickyRoundRobinLimit"
                | "providerStrategies" | "providerThinking" | "comboStrategy"
                | "comboStickyRoundRobinLimit" | "comboStrategies" | "capacityAdapter"
                | "ccFilterNaming" | "rtkEnabled" | "cavemanEnabled" | "cavemanLevel"
                | "ponytailEnabled" | "ponytailLevel" => prepare_imported_setting(key, value),
                _ => false,
            });
            // Account metadata is private even after credential filtering.
            let mut backup = response(StatusCode::OK, payload);
            backup.headers_mut().insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("private, no-store"),
            );
            backup
        }
        Ok(None) => denied(),
        Err(_) => internal(),
    }
}

const DATABASE_PAYLOAD_LIMIT: usize = 32 * 1024 * 1024;
const DATABASE_BODY_LIMIT: usize = DATABASE_PAYLOAD_LIMIT + PASSWORD_BODY_LIMIT * 6 + 32;

async fn import_database(
    State(pool): State<SqlitePool>,
    axum::Extension(peer): axum::Extension<crate::proxy::Peer>,
    request: axum::extract::Request,
) -> Response {
    let denied = || failure(StatusCode::UNAUTHORIZED, "Invalid password");
    let invalid = || failure(StatusCode::BAD_REQUEST, "Invalid database payload");
    let internal = || {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to import database",
        )
    };
    let restore_mode = crate::proxy::header(request.headers(), "x-9r-restore");
    let include_credentials = restore_mode == Some("node-credentials-into-empty-store");
    let private_restore = request.headers().contains_key("x-9r-restore");
    let local_admin = peer.local && !peer.via_proxy && peer.socket.is_some_and(|ip| ip.is_loopback())
        && crate::api::keys::same_origin(request.headers())
        && request.extensions().get::<crate::lib::auth::AuthState>()
            .and_then(|auth| auth.session(request.headers())).is_some();
    if private_restore && (request.headers().get_all("x-9r-restore").iter().count() != 1
        || !(include_credentials || restore_mode == Some("node-keys-into-empty-store"))
        || !local_admin) {
        return denied();
    }
    let body = match axum::body::to_bytes(request.into_body(), DATABASE_BODY_LIMIT).await {
        Ok(body) => body,
        Err(error) => {
            if std::error::Error::source(&error)
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
            {
                return failure(StatusCode::PAYLOAD_TOO_LARGE, "Invalid database body");
            }
            return invalid();
        }
    };
    let Ok(Value::Object(mut fields)) = serde_json::from_slice::<Value>(&body) else {
        return invalid();
    };
    let Some(Value::String(password)) = fields.remove("password") else {
        return denied();
    };
    if password.is_empty() || password.len() > PASSWORD_BODY_LIMIT {
        return denied();
    }
    let _guard = crate::lib::auth::PASSWORD_WRITE.lock().await;
    let Some(data) = load(&pool).await else {
        return internal();
    };
    let stored = &data["password"];
    match verify_database_password(password, stored, peer.local).await {
        Ok(true) => (),
        Ok(false) => return denied(),
        Err(()) => return internal(),
    }
    // An empty legacy list means no portable servers, never a request to clear local rows.
    if let Some(servers) = fields.remove("mcpServers") {
        if !servers.as_array().is_some_and(Vec::is_empty) {
            return invalid();
        }
    }
    if let Some(Value::Array(rows)) = fields.get_mut("providerConnections") {
        if rows.iter().any(|row| row["priority"].is_f64())
            && crate::db::normalize_priorities(&body, rows).is_none()
        {
            return invalid();
        }
    }
    let snapshot = Value::Object(fields);
    if snapshot["apiKeys"].as_array().is_some_and(|keys| keys.iter().any(|k| k.get("key").is_some()))
        && (!local_admin || !stored.as_str().is_some_and(|s| !s.is_empty()))
    {
        return denied();
    }
    let result = if private_restore {
        if !stored.as_str().is_some_and(|s| !s.is_empty()) { return denied(); }
        crate::db::restore_node_keys(&pool, snapshot, stored, prepare_imported_setting, include_credentials).await
    } else {
        crate::db::import_db(&pool, &snapshot, stored, prepare_imported_setting).await
    };
    match result {
        Ok(true) => {
            drop(_guard);
            crate::ModelOps::reset_all_combo_rotations();
            if private_restore {
                return response(StatusCode::OK, json!({"success":true,"keysDisabled":true,"connectionsDisabled":true,
                    "warning":"Review restored connections, expiry and quota before enabling them. Node JSON omits usage history."}));
            }
            response(StatusCode::OK, json!({"success": true}))
        }
        Ok(false) => denied(),
        Err(sqlx::Error::InvalidArgument(_)) => invalid(),
        Err(_) => internal(),
    }
}

// Revisit the original tokens because distinct decimals can round to the same f64.
async fn load(pool: &SqlitePool) -> Option<Value> {
    crate::db::get_settings(pool).await.ok()
}
fn display_url(value: &Value) -> Option<url::Url> {
    let url = url::Url::parse(value.as_str()?).ok()?;
    if !matches!(
        url.scheme(),
        "https" | "http" | "socks" | "socks5" | "socks5h"
    ) || url.host().is_none()
    {
        return None;
    }
    Some(url)
}

fn url(value: &Value) -> String {
    let Some(mut url) = display_url(value) else {
        return String::new();
    };
    let _ = url.set_password(None);
    let _ = url.set_username("");
    url.set_query(None);
    url.set_fragment(None);
    let clean = url.to_string();
    if url.path() == "/" && !value.as_str().unwrap_or_default().ends_with('/') {
        clean.trim_end_matches('/').to_owned()
    } else {
        clean
    }
}
fn project(data: &Value) -> Value {
    let mut out = json!({"fallbackStrategy": "fill-first"});
    for key in [
        "cloudEnabled",
        "tunnelEnabled",
        "tunnelProvider",
        "tailscaleEnabled",
        "stickyRoundRobinLimit",
        "comboStrategy",
        "comboStickyRoundRobinLimit",
        "requireLogin",
        "requireApiKey",
        "tunnelDashboardAccess",
        "authMode",
        "ssoType",
        "oidcClientId",
        "oidcScopes",
        "oidcLoginLabel",
        "samlIssuer",
        "samlIdpEntityId",
        "samlLoginLabel",
        "samlAttributeEmail",
        "samlAttributeName",
        "enableObservability",
        "observabilityMaxRecords",
        "observabilityBatchSize",
        "observabilityFlushIntervalMs",
        "observabilityMaxJsonSize",
        "outboundProxyEnabled",
        "outboundNoProxy",
        "rtkEnabled",
        "headroomEnabled",
        "headroomCompressUserMessages",
        "headroomTimeoutMs",
        "cavemanEnabled",
        "cavemanLevel",
        "ponytailEnabled",
        "ponytailLevel",
        "customPromptEnabled",
        "reaAllowEnabled",
        "pxpipeEnabled",
        "pxpipeAutoInstall",
        "pxpipeMinChars",
        "pxpipeTimeoutMs",
    ] {
        let v = &data[key];
        if v.is_boolean() || v.is_string() || v.is_number() {
            out[key] = v.clone();
        }
    }
    for key in ["ccFilterNaming", "headroomCodeAware", "headroomKompress"] {
        if let Some(enabled) = data[key].as_bool() {
            out[key] = json!(enabled);
        }
    }
    for k in [
        "tunnelUrl",
        "tailscaleUrl",
        "oidcIssuerUrl",
        "samlEntryPoint",
        "mitmRouterBaseUrl",
        "headroomUrl",
    ] {
        out[k] = json!(url(&data[k]))
    }
    let proxy = data["outboundProxyUrl"]
        .as_str()
        .and_then(|raw| url::Url::parse(raw).ok())
        .filter(|u| {
            u.host().is_some()
                && matches!(u.scheme(), "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h")
        })
        .map(|u| format!("{}://{}", u.scheme(), &u[url::Position::BeforeHost..url::Position::AfterPort]))
        .unwrap_or_default();
    out["outboundProxyUrl"] = json!(proxy);
    for key in ["theme", "fallbackStrategy"] {
        if valid_setting(key, &data[key]) {
            out[key] = data[key].clone();
        }
    }
    for key in ["providerStrategies", "providerThinking", "quotaVisibility", "capacityAdapter", "comboStrategies"] {
        let Some(entries) = data[key].as_object() else { continue };
        if key == "providerThinking" && entries.len() > MAX_THINKING_PROVIDERS {
            continue;
        }
        let mut visible = serde_json::Map::new();
        for (name, entry) in entries {
            let mut entry = entry.clone();
            if key == "comboStrategies" {
                strategy::normalize_legacy_models(&mut entry);
            } else if key == "capacityAdapter" {
                normalize_capacity(&mut entry);
            }
            if key == "providerStrategies" {
                if let Some(fields) = entry.as_object_mut() {
                    fields.retain(|field, _| matches!(field.as_str(), "fallbackStrategy" | "stickyRoundRobinLimit"));
                }
            }
            if valid_entry(key, name, &entry) {
                visible.insert(name.clone(), entry);
            }
        }
        out[key] = Value::Object(visible);
    }
    out["oidcConfigured"] = json!(oidc_configured(|key| &data[key]));
    out["hasPassword"] = json!(data["password"].as_str().is_some_and(|s| !s.is_empty()));
    for (key, env) in [
        ("enableTranslator", "ENABLE_TRANSLATOR"),
        ("enableRequestLogs", "ENABLE_REQUEST_LOGS"),
    ] {
        out[key] = json!(std::env::var(env).as_deref() == Ok("true"))
    }
    out
}
use crate::db::PING_PROVIDERS;
use std::sync::{Arc, Weak};
use tokio::sync::{Mutex, mpsc};

pub(super) struct PingWorker {
    owner: Weak<sqlx::sqlite::SqliteConnectOptions>,
    wake: mpsc::Sender<()>,
}

// Serialize schedule changes with the worker's settings snapshot, never with network calls.
pub(super) static PING_WORKER: Mutex<Option<PingWorker>> = Mutex::const_new(None);

pub(super) async fn register_ping_worker(pool: &SqlitePool) -> mpsc::Receiver<()> {
    let (wake, receiver) = mpsc::channel(1);
    *PING_WORKER.lock().await = Some(PingWorker {
        owner: Arc::downgrade(&pool.connect_options()),
        wake,
    });
    receiver
}

pub(super) fn provider_ping_enabled(settings: &Value, key: &str) -> bool {
    let config = &settings[key];
    ["connections", "schedules"].into_iter().any(|field| {
        config[field].as_object().is_some_and(|entries| entries.keys().any(|id| {
            (config["connections"][id] == true || config["schedules"][id]["enabled"] == true)
                && checked_ping_selection(settings, key, id).is_some()
        }))
    })
}

fn any_ping_enabled(settings: &Value) -> bool {
    PING_PROVIDERS.into_iter().any(|(_, key)| provider_ping_enabled(settings, key))
}

pub(super) fn checked_ping_selection<'a>(data: &'a Value, key: &str, id: &str) -> Option<&'a str> {
    let config = &data[key];
    if let Some(toggle) = config["connections"].get(id) {
        toggle.as_bool()?;
    } else if config["schedules"][id]["enabled"] != true {
        return None;
    }
    display_ping_selection(data, key, id)
}

fn display_ping_selection<'a>(data: &'a Value, key: &str, id: &str) -> Option<&'a str> {
    if !identifier(id) || id.starts_with('.') || id.contains(['/', '\\']) {
        return None;
    }
    let selection = crate::db::ping_selection(data, key, id)?;
    match data[key]["schedules"].get(id) {
        Some(schedule) if schedule["enabled"] == false => Some(selection),
        Some(schedule) => {
            let mut normalized = schedule.clone();
            super::usage::fill_ping_defaults(&mut normalized);
            valid_ping_schedule(&normalized).then_some(selection)
        }
        None if data[key]["connections"][id].is_boolean() => Some(selection),
        _ => None,
    }
}

fn auto_ping_view(data: &Value) -> Value {
    let mut out = project(data);
    for (_, key) in PING_PROVIDERS {
        let config = &data[key];
        let mut view = json!({});
        if let Some(enabled) = config["enabled"].as_bool() {
            view["enabled"] = json!(enabled);
        }
        let connections = config["connections"].as_object();
        let schedules = config["schedules"].as_object();
        if connections.is_some() {
            view["connections"] = json!({});
        }
        if schedules.is_some() {
            view["schedules"] = json!({});
        }
        if connections.is_some() || schedules.is_some() {
            let mut ids: Vec<&String> = connections.into_iter().flatten().map(|(id, _)| id).collect();
            for id in schedules.into_iter().flatten().map(|(id, _)| id) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            for id in ids {
                if display_ping_selection(data, key, id).is_none() {
                    continue;
                }
                if let Some(reactive) = connections.and_then(|map| map.get(id)) {
                    view["connections"][id] = reactive.clone();
                }
                if let Some(schedule) = schedules.and_then(|entries| entries.get(id)) {
                    view["schedules"][id] = if schedule["enabled"] == false {
                        json!({ "enabled": false })
                    } else {
                        let mut normalized = schedule.clone();
                        super::usage::fill_ping_defaults(&mut normalized);
                        normalized
                    };
                }
            }
        }
        if view.as_object().is_some_and(|fields| !fields.is_empty()) {
            out[key] = view;
        }
    }
    out
}

fn private_view(data: &Value) -> Value {
    let mut out = auto_ping_view(data);
    if let Some(entries) = data["providerStrategies"].as_object() {
        for (name, entry) in entries {
            if valid_entry("providerStrategies", name, entry) {
                out["providerStrategies"][name.as_str()] = entry.clone();
            }
        }
    }
    if data["requireLogin"] == true {
        add_prompt_presets(data, &mut out);
    }
    out
}

fn add_prompt_presets(data: &Value, out: &mut Value) {
    if let Ok(config) = prompt::clean(&data["customPromptConfig"]) {
        out["customPromptConfig"] = config;
        if data["customPrompt"].is_string() {
            out["customPrompt"] = data["customPrompt"].clone();
        }
    }
}

pub(super) async fn settings(
    State(state): State<crate::lib::auth::AuthState>,
    cli: Option<axum::Extension<crate::proxy::VerifiedCli>>,
    headers: axum::http::HeaderMap,
) -> Response {
    match load(&state.pool).await {
        Some(data) if data["requireLogin"] == true => {
            if cli.is_none() && state.session(&headers).is_none() {
                return failure(StatusCode::UNAUTHORIZED, "Unauthorized");
            }
            response(StatusCode::OK, private_view(&data))
        }
        Some(data) if data["requireLogin"] == false && state.session(&headers).is_some() => {
            response(StatusCode::OK, private_view(&data))
        }
        Some(data) => response(StatusCode::OK, project(&data)),
        None => failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch settings",
        ),
    }
}
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const SETTINGS_BODY_LIMIT: usize = prompt::MAX_CONFIG_BYTES;
// Reserve bounded JSON envelope space only for preset requests.
const PROMPT_BODY_LIMIT: usize = SETTINGS_BODY_LIMIT + 4096;
const COMBO_KEYS: [&str; 3] = [
    "comboStrategy",
    "comboStickyRoundRobinLimit",
    "comboStrategies",
];

fn positive(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|n| n > 0 && n <= MAX_SAFE_INTEGER)
}

fn identifier(name: &str) -> bool {
    !name.trim().is_empty()
        && !name.chars().any(char::is_control)
        && !matches!(name, "__proto__" | "constructor" | "prototype")
}

fn names(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|item| item.as_str().is_some_and(identifier))
    })
}

const MAX_THINKING_PROVIDERS: usize = 1024;
const MAX_PROVIDER_ID_BYTES: usize = 256;
const MAX_THINKING_MODE_BYTES: usize = 64;

fn thinking_token(text: &str, limit: usize) -> bool {
    text.len() <= limit
        && identifier(text)
        && text.bytes().any(|b| b.is_ascii_alphanumeric())
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn valid_map(key: &str, value: &Value) -> bool {
    let Some(entries) = value.as_object() else {
        return false;
    };
    if key == "providerThinking" && entries.len() > MAX_THINKING_PROVIDERS {
        return false;
    }
    entries.iter().all(|(name, entry)| valid_entry(key, name, entry))
}

fn valid_entry(key: &str, name: &str, entry: &Value) -> bool {
    let Some(fields) = entry.as_object() else {
        return false;
    };
    if !identifier(name) {
        return false;
    }
    match key {
        "quotaVisibility" => fields.len() == 1 && names(&entry["hidden"]),
        "capacityAdapter" => {
            matches!(
                name,
                "vision" | "pdf" | "audioInput" | "videoInput"
            ) && fields.len() == 3
                && entry["enabled"].is_boolean()
                && entry["roundRobin"].is_boolean()
                && names(&entry["models"])
        }
        "comboStrategies" => strategy::valid(entry),
        "providerThinking" => {
            fields.len() == 1
                && thinking_token(name, MAX_PROVIDER_ID_BYTES)
                && entry["mode"].as_str().is_some_and(|mode| {
                    thinking_token(mode, MAX_THINKING_MODE_BYTES)
                })
        }
        "providerStrategies" => {
            !fields.is_empty()
                && fields.iter().all(|(field, v)| match field.as_str() {
                    "fallbackStrategy" | "stickyRoundRobinLimit" => {
                        v.is_null() || valid_setting(field, v)
                    }
                    "rotateStrategy" => v.is_null()
                        || matches!(v.as_str(), Some("" | "none" | "random" | "round-robin")),
                    "proxyPoolId" => v.is_null() || v.as_str().is_some_and(|id| {
                        id.is_empty() || (identifier(id) && id.len() <= MAX_PROVIDER_ID_BYTES
                            && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
                    }),
                    _ => false,
                })
        }
        _ => false,
    }
}

// Legacy adapter arrays describe the whole pool, not individual enable switches.
fn normalize_capacity(entry: &mut Value) {
    if let Some(items) = entry.as_array() {
        let mut models = Vec::with_capacity(items.len());
        for item in items {
            let model = match item {
                Value::String(_) => item,
                Value::Object(fields) if fields.keys().all(|k| matches!(k.as_str(), "model" | "enabled"))
                    && fields.get("enabled").is_none_or(Value::is_boolean) => &item["model"],
                _ => return,
            };
            models.push(model.clone());
        }
        *entry = json!({"enabled": true, "roundRobin": false, "models": models});
    }
    if let Some(fields) = entry.as_object_mut() {
        let Some(models) = fields.get_mut("models").and_then(Value::as_array_mut) else {
            return;
        };
        for model in models {
            if *model == "oc/mimo-v2.5-free" {
                *model = json!("oc/mimo-v2.6-flash-free");
            }
        }
        fields.entry("enabled").or_insert(Value::Bool(true));
        fields.entry("roundRobin").or_insert(Value::Bool(false));
    }
}

fn valid_ping_schedule(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    if value["enabled"] == false {
        return fields.len() == 1;
    }
    let (Some(anchor), Some(zone), Some(hours), Some(slots)) = (
        value["anchor"].as_str(),
        value["timezone"].as_str(),
        value["windowHours"].as_f64(),
        value["slotsPerDay"].as_u64(),
    ) else {
        return false;
    };
    let Some((hour, minute)) = anchor.split_once(':') else {
        return false;
    };
    value["enabled"] == true
        && fields.len() == 5
        && (1..=2).contains(&hour.len())
        && minute.len() == 2
        && hour
            .bytes()
            .chain(minute.bytes())
            .all(|b| b.is_ascii_digit())
        && hour.parse::<u8>().is_ok_and(|n| n < 24)
        && minute.parse::<u8>().is_ok_and(|n| n < 60)
        && zone.split('/').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+'))
        })
        && (0.5..=24.0).contains(&hours)
        && (1..=(24.0 / hours).floor() as u64).contains(&slots)
}

fn prepare_auto_ping(value: &mut Value) -> bool {
    if let Some(schedules) = value.get_mut("schedules").and_then(Value::as_object_mut) {
        for schedule in schedules.values_mut() {
            if schedule["enabled"] == false {
                *schedule = json!({ "enabled": false });
            } else if schedule["enabled"] == true {
                super::usage::fill_ping_defaults(schedule);
            }
        }
    }
    let Some(fields) = value.as_object() else {
        return false;
    };
    !fields.is_empty()
        && fields.iter().all(|(key, value)| match key.as_str() {
            "enabled" => value.is_boolean(),
            "connections" | "schedules" => value.as_object().is_some_and(|entries| {
                entries.iter().all(|(id, entry)| {
                    identifier(id)
                        && if key == "connections" {
                            entry.is_boolean()
                        } else {
                            valid_ping_schedule(entry)
                        }
                })
            }),
            _ => false,
        })
}

fn prepare_imported_setting(key: &str, value: &mut Value) -> bool {
    if PING_PROVIDERS.iter().any(|&(_, k)| k == key) {
        // Node honors either trigger independently, without a local selection token.
        let Some(fields) = value.as_object_mut() else { return false };
        for (field, entry) in fields.iter_mut() {
            match field.as_str() {
                "enabled" if entry.is_boolean() => *entry = Value::Bool(false),
                "connections" | "schedules" => {
                    let Some(entries) = entry.as_object_mut() else { return false };
                    for (id, item) in entries {
                        if !identifier(id) || id.starts_with('.') || id.contains(['/', '\\']) {
                            return false;
                        }
                        if field == "connections" {
                            if !item.is_boolean() { return false; }
                            *item = Value::Bool(false);
                        } else {
                            if item["enabled"] == false {
                                let mut candidate = item.clone();
                                candidate["enabled"] = Value::Bool(true);
                                if !valid_ping_schedule(&candidate) {
                                    *item = json!({"enabled": false});
                                }
                            } else if !valid_ping_schedule(item) {
                                return false;
                            }
                            item["enabled"] = Value::Bool(false);
                        }
                    }
                }
                _ => return false,
            }
        }
        return !fields.is_empty();
    }
    // Proxy selections are local network settings, not portable routing preferences.
    if key == "providerStrategies" {
        if let Some(entries) = value.as_object_mut() {
            for entry in entries.values_mut() {
                if let Some(fields) = entry.as_object_mut() {
                    fields.remove("proxyPoolId");
                    fields.remove("rotateStrategy");
                }
            }
            entries.retain(|_, entry| !entry.as_object().is_some_and(|fields| fields.is_empty()));
        }
    }
    if key == "comboStrategies" {
        if let Some(entries) = value.as_object_mut() {
            for entry in entries.values_mut() {
                strategy::normalize_legacy_models(entry);
            }
        }
    }
    prepare_setting(key, value)
}

fn prepare_setting(key: &str, value: &mut Value) -> bool {
    if key == "capacityAdapter" {
        if let Some(entries) = value.as_object_mut() {
            for entry in entries.values_mut() {
                normalize_capacity(entry);
            }
        }
    }
    if !valid_setting(key, value) {
        return false;
    }
    if key == "providerThinking" {
        if let Some(entries) = value.as_object_mut() {
            entries.retain(|_, entry| entry["mode"] != "auto");
        }
    }
    true
}

fn valid_headroom_url(text: &str) -> bool {
    text.is_empty() || crate::db::headroom_url(text).is_some()
}

fn valid_setting(key: &str, v: &Value) -> bool {
    match key {
        "theme" => matches!(v.as_str(), Some("dark" | "light" | "system")),
        "fallbackStrategy" => matches!(v.as_str(), Some("fill-first" | "round-robin")),
        "comboStrategy" => strategy::kind(v),
        "stickyRoundRobinLimit" | "comboStickyRoundRobinLimit" => {
            v.as_u64().is_some_and(|n| n <= MAX_SAFE_INTEGER)
        }
        "providerStrategies" | "providerThinking" | "comboStrategies" | "quotaVisibility"
        | "capacityAdapter" => valid_map(key, v),
        "enableObservability"
        | "headroomCompressUserMessages"
        | "headroomCodeAware"
        | "headroomKompress"
        | "rtkEnabled"
        | "cavemanEnabled"
        | "ponytailEnabled"
        | "ccFilterNaming"
        | "reaAllowEnabled" => v.is_boolean(),
        "observabilityMaxRecords" | "observabilityBatchSize" => positive(v),
        "observabilityMaxJsonSize" => v
            .as_u64()
            .is_some_and(|kb| (1..=MAX_SAFE_INTEGER / 1024).contains(&kb)),
        "observabilityFlushIntervalMs" | "pxpipeTimeoutMs" | "headroomTimeoutMs" => v
            .as_u64()
            .is_some_and(|ms| (1..=i32::MAX as u64).contains(&ms)),
        "pxpipeMinChars" => v.as_u64().is_some_and(|n| n <= MAX_SAFE_INTEGER),
        "cavemanLevel" | "ponytailLevel" => {
            matches!(v.as_str(), Some("lite" | "full" | "ultra"))
                || (key == "cavemanLevel"
                    && matches!(v.as_str(), Some("wenyan-lite" | "wenyan" | "wenyan-ultra")))
        }
        _ => false,
    }
}

pub(super) fn oidc_configured<'a>(get: impl Fn(&str) -> &'a Value) -> bool {
    ["oidcIssuerUrl", "oidcClientId", "oidcClientSecret"].into_iter().all(|key| {
        get(key).as_str().map(str::trim).is_some_and(|text| {
            !text.is_empty() && !text.chars().any(char::is_control)
                && (key != "oidcIssuerUrl" || valid_oidc_issuer(text))
                && (key != "oidcClientSecret" || !saml_cert_placeholder(text))
        })
    })
}

// Mirrors auth::saml::configured so SSO-only modes never lock out dashboard sign-in.
// A legacy deployment may supply the exact IdP entity ID from trusted metadata.
pub(super) fn saml_idp(value: &Value) -> Option<&str> {
    static LEGACY_IDP: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    match value {
        Value::Null => LEGACY_IDP.get_or_init(|| std::env::var("SAML_IDP_ENTITY_ID").ok()).as_deref(),
        Value::String(id) if id.is_empty() => LEGACY_IDP.get_or_init(|| std::env::var("SAML_IDP_ENTITY_ID").ok()).as_deref(),
        Value::String(id) => Some(id.as_str()),
        _ => None,
    }.filter(|id| valid_saml_issuer(id) && id.chars().count() <= samael::ns::MAX_ENTITY_ID_CHARS)
}

fn saml_configured<'a>(get: impl Fn(&str) -> &'a Value) -> bool {
    let Some(mode) = get("authMode").as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if !crate::api::auth::saml_selected(mode, get("ssoType")) {
        return false;
    }
    let Some(entry) = get("samlEntryPoint").as_str() else {
        return false;
    };
    let issuer = match get("samlIssuer") {
        Value::Null => "urn:9router:sp",
        value => match value.as_str() {
            Some("") => "urn:9router:sp",
            Some(issuer) => issuer,
            None => return false,
        },
    };
    let Some(cert) = get("samlCert").as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    // Trust is cert-based (like JS's @node-saml/node-saml) — no separate IdP entity ID or cert
    // expiry pre-check is required to consider SAML "configured"; just entryPoint + cert.
    !entry.is_empty() && valid_saml_issuer(issuer)
        && issuer.chars().count() <= samael::ns::MAX_ENTITY_ID_CHARS
        && valid_saml_field("samlEntryPoint", entry)
        && valid_saml_field("samlCert", cert)
}

fn valid_oidc_scope_list(scopes: &str) -> bool {
    scopes.split(' ').any(|scope| scope == "openid")
        && scopes.split(' ').all(|scope| {
            !scope.is_empty()
                && scope
                    .bytes()
                    .all(|b| matches!(b, 0x21 | 0x23..=0x5b | 0x5d..=0x7e))
        })
}

fn valid_oidc_issuer(value: &str) -> bool {
    value.is_empty()
        || (value == value.trim()
            && !value.chars().any(char::is_control)
            && url::Url::parse(value).is_ok_and(|issuer| {
                (issuer.scheme() == "https" || super::auth::oidc::trusted(&issuer))
                    && issuer.host().is_some()
                    && issuer.username().is_empty()
                    && issuer.password().is_none()
                    && issuer.query().is_none()
                    && issuer.fragment().is_none()
            }))
}

pub(super) fn valid_saml_issuer(issuer: &str) -> bool {
    issuer == issuer.trim()
        && !issuer.contains(['\u{fffe}', '\u{ffff}'])
        && !issuer.chars().any(char::is_control)
        && url::Url::parse(issuer).is_ok_and(|uri| {
            uri.username().is_empty() && uri.password().is_none()
                && uri.query().is_none() && uri.fragment().is_none()
        })
}

pub(super) fn valid_saml_field(key: &str, value: &str) -> bool {
    match key {
        "samlEntryPoint" => {
            let Some((scheme, rest)) = value.split_once("://") else {
                return false;
            };
            let authority = rest.split('/').next().unwrap_or_default();
            scheme.eq_ignore_ascii_case("https")
                && !authority.is_empty()
                && !authority.ends_with(':')
                && !authority.contains('@')
                && !value.contains('\\')
                && !value.chars().any(char::is_whitespace)
                && value.split('%').skip(1).all(|part| {
                    part.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
                })
                && valid_oidc_issuer(value)
                && url::Url::parse(value).is_ok_and(|url| url.port() != Some(0))
        }
        "samlIssuer" | "samlIdpEntityId" => valid_saml_issuer(value),
        "samlAttributeEmail" | "samlAttributeName" => identifier(value) && value == value.trim(),
        "samlLoginLabel" => !value.trim().is_empty() && !value.chars().any(char::is_control),
        "samlCert" => {
            let encoded = saml_cert_content(value);
            let content = encoded.trim_end_matches('=');
            !content.is_empty() && encoded.len() % 4 == 0 && encoded.len() - content.len() <= 2
                && content.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        }
        _ => false,
    }
}

fn saml_cert_content(value: &str) -> String {
    let value = value.trim();
    value.strip_prefix("-----BEGIN CERTIFICATE-----")
        .and_then(|inner| inner.strip_suffix("-----END CERTIFICATE-----"))
        .unwrap_or(value)
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect()
}

pub(super) fn saml_cert_placeholder(text: &str) -> bool {
    text.is_empty() || (text.chars().count() >= 3 && text.chars().all(|ch| matches!(ch, '*' | '•')))
}

pub(super) fn can_reuse_saml_cert(current: &Value, next: &Value) -> bool {
    next == &current["samlEntryPoint"]
        || (current["samlEntryPoint"].as_str().is_some_and(valid_oidc_issuer)
            && url(next) == url(&current["samlEntryPoint"]))
}

fn proxy_endpoint(raw: &str) -> Option<url::Url> {
    use crate::open_sse::lib::{NetworkPolicy, proxy_for};
    if raw.chars().any(char::is_control) {
        return None;
    }
    let proxy = raw.trim();
    let endpoint = if proxy.contains("://") {
        url::Url::parse(proxy)
    } else {
        url::Url::parse(&format!("http://{proxy}"))
    }.ok()?;
    let policy = NetworkPolicy { proxy: Some(proxy), ..Default::default() };
    proxy_for(&endpoint, &policy).ok().flatten()
}

fn valid_no_proxy(raw: &str) -> bool {
    !raw.chars().any(char::is_control) && raw.split(',').map(str::trim).all(|item| {
        if matches!(item, "" | "*") { return true; }
        let host = item.strip_prefix('.').unwrap_or(item);
        if host.starts_with('[') && host.ends_with(']') {
            return host[1..host.len() - 1].parse::<std::net::Ipv6Addr>().is_ok();
        }
        host.len() <= 253 && host.split('.').all(|part| {
            (1..=63).contains(&part.len()) && !part.starts_with('-') && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    })
}

async fn patch_preferences(pool: &SqlitePool, mut patch: Value, local: bool) -> Response {
    let invalid = || failure(StatusCode::BAD_REQUEST, "Invalid settings");
    let internal = || {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to update settings",
        )
    };
    let Some(fields) = patch.as_object_mut() else {
        return invalid();
    };
    fields.remove("password");
    fields.remove("currentPassword");
    fields.remove("mitmSudoEncrypted");
    for (_, key) in PING_PROVIDERS {
        if !fields.contains_key(key) { continue; }
        if fields.len() != 2 { return invalid(); }
        let Some(guard) = fields.remove("autoPingConnection") else { return invalid() };
        let (Some(id), Some(version)) = (guard["id"].as_str(), guard["updatedAt"].as_str()) else { return invalid() };
        let Some(config) = fields.get_mut(key) else { return invalid() };
        if !prepare_auto_ping(config) || config.get("enabled").is_some()
            || !["connections", "schedules"].iter().all(|&field| config.get(field).is_none_or(|map|
                map.as_object().is_some_and(|entries| entries.len() == 1 && entries.contains_key(id)))) {
            return invalid();
        }
        let worker = PING_WORKER.lock().await;
        let listener = worker.as_ref().filter(|worker| {
            !worker.wake.is_closed() && worker.owner.ptr_eq(&Arc::downgrade(&pool.connect_options()))
        });
        let starting = if listener.is_some()
            && (config["connections"][id] == true || config["schedules"][id]["enabled"] == true)
        {
            let Some(before) = load(pool).await else { return internal() };
            !any_ping_enabled(&before)
        } else {
            false
        };
        return match crate::db::save_ping(pool, key, id, version, config).await {
            Ok(Some(saved)) => {
                if let Some(worker) = listener.filter(|_| starting || !any_ping_enabled(&saved)) {
                    // A full channel already has an immediate check pending.
                    let _ = worker.wake.try_send(());
                }
                drop(worker);
                response(StatusCode::OK, private_view(&saved))
            }
            Ok(None) => failure(StatusCode::CONFLICT, "Connection changed; reload before saving"),
            Err(_) => internal(),
        };
    }
    let masked_secret = fields
        .get("oidcClientSecret")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|text| {
            text.chars().count() >= 3 && text.chars().all(|ch| matches!(ch, '*' | '•'))
        });
    if let Some(secret) = fields.get("oidcClientSecret") {
        let text = match secret {
            Value::Null => "",
            Value::String(value) => value.trim(),
            _ => return invalid(),
        };
        if text.is_empty() || masked_secret {
            fields.remove("oidcClientSecret");
            if fields.is_empty() {
                return match load(pool).await {
                    Some(current) => response(StatusCode::OK, private_view(&current)),
                    None => internal(),
                };
            }
        }
    }
    if fields.is_empty() {
        return invalid();
    }
    // Only a standalone PATCH explicitly replaces the certificate with a blank or mask.
    let cert_only = fields.len() == 1;
    let mut keep_cert = false;
    if let Some(cert) = fields.get_mut("samlCert") {
        let Some(text) = cert.as_str().map(str::trim) else {
            return invalid();
        };
        if saml_cert_placeholder(text) {
            keep_cert = !cert_only;
        } else if !valid_saml_field("samlCert", text) {
            return invalid();
        }
        *cert = json!(text);
    }
    for (key, value) in fields.iter_mut() {
        match key.as_str() {
            "requireLogin" | "requireApiKey" | "tunnelDashboardAccess" | "outboundProxyEnabled"
                if value.is_boolean() => (),
            "headroomEnabled" if value.is_boolean() => (),
            "headroomUrl" if value.as_str().is_some_and(valid_headroom_url) => (),
            "outboundNoProxy" if value.as_str().is_some_and(valid_no_proxy) => (),
            "outboundProxyUrl" if value.is_string() => (),
            "customPromptConfig" | "customPromptEnabled" | "customPrompt" => (),
            "authMode" if matches!(value.as_str(), Some("password" | "both" | "oidc" | "sso" | "saml")) => (),
            "ssoType" if matches!(value.as_str(), Some("oidc" | "saml")) => (),
            "oidcScopes" if value.as_str().is_some_and(valid_oidc_scope_list) => (),
            "oidcIssuerUrl" if value.as_str().is_some_and(valid_oidc_issuer) => (),
            "oidcClientId" | "oidcClientSecret" | "samlCert" if value.is_string() => (),
            name if name.starts_with("saml")
                && value.as_str().is_some_and(|s| valid_saml_field(name, s)) => (),
            "oidcLoginLabel"
                if value.as_str().is_some_and(|label| {
                    !label.trim().is_empty() && !label.chars().any(char::is_control)
                }) => {}
            _ => {
                if !prepare_setting(key, value) {
                    return invalid();
                }
            }
        }
    }
    let identity = ["oidcIssuerUrl", "oidcClientId"];
    let access = ["requireLogin", "requireApiKey", "tunnelDashboardAccess"]
        .iter().any(|key| fields.contains_key(*key));
    let proxy = ["outboundProxyEnabled", "outboundProxyUrl", "outboundNoProxy"]
        .iter().any(|key| fields.contains_key(*key));
    let identity_change = fields.keys().any(|key| key.starts_with("saml"))
        || ["authMode", "ssoType", "oidcScopes", "oidcClientSecret"]
            .iter()
            .chain(identity.iter())
            .any(|key| fields.contains_key(*key));
    let _guard = if access || proxy || identity_change {
        let guard = crate::lib::auth::PASSWORD_WRITE.lock().await;
        let Some(current) = load(pool).await else {
            return internal();
        };
        if access {
            let exposing = fields.get("requireLogin") == Some(&Value::Bool(false))
                || fields.get("requireApiKey") == Some(&Value::Bool(false))
                || fields.get("tunnelDashboardAccess") == Some(&Value::Bool(true));
            if !local && (exposing || fields.contains_key("tunnelDashboardAccess")) {
                return failure(StatusCode::FORBIDDEN, "Change access from the local dashboard");
            }
            if exposing && (current["tunnelEnabled"] == true || current["tailscaleEnabled"] == true) {
                return failure(StatusCode::CONFLICT, "Disable the tunnel before changing access");
            }
            let password = current["password"].as_str().is_some_and(|s| !s.is_empty());
            let login = fields.get("requireLogin").unwrap_or(&current["requireLogin"]) == true;
            if (fields.get("tunnelDashboardAccess") == Some(&Value::Bool(true)) && (!login || !password))
                || (!local && login && current["requireLogin"] == false && !password)
            {
                return failure(StatusCode::BAD_REQUEST, "Set a dashboard password and require login first");
            }
        }
        if proxy {
            let raw = fields.get("outboundProxyUrl").unwrap_or(&current["outboundProxyUrl"]);
            if fields.contains_key("outboundProxyUrl") || fields.get("outboundProxyEnabled") == Some(&Value::Bool(true)) {
                let Some(raw) = raw.as_str() else { return invalid() };
                // The UI enables the form before submitting a URL; blank inherits the environment.
                if raw.chars().any(char::is_control) { return invalid(); }
                if !raw.trim().is_empty() {
                    let Some(endpoint) = proxy_endpoint(raw) else {
                        return failure(StatusCode::BAD_REQUEST, "Invalid or unsupported proxy URL");
                    };
                    // A round trip of the displayed origin must not erase stored proxy credentials.
                    if fields.contains_key("outboundProxyUrl") {
                        let masked = endpoint.username().is_empty() && endpoint.password().is_none()
                            && current["outboundProxyUrl"].as_str().and_then(proxy_endpoint)
                                .is_some_and(|old| old.origin() == endpoint.origin()
                                    && (!old.username().is_empty() || old.password().is_some()));
                        if masked {
                            fields.remove("outboundProxyUrl");
                            if fields.is_empty() { return invalid(); }
                        } else {
                            fields.insert("outboundProxyUrl".into(), json!(endpoint.as_str().trim_end_matches('/')));
                        }
                    }
                } else if fields.contains_key("outboundProxyUrl") {
                    fields.insert("outboundProxyUrl".into(), json!(""));
                }
            }
        }
        let mode = fields.get("authMode").unwrap_or(&current["authMode"]);
        if !identity_change && (access || proxy) && !mode.is_null()
            && !matches!(mode.as_str(), Some("password" | "both"))
        {
            return failure(StatusCode::BAD_REQUEST, "Enable password login first");
        }
        if identity_change {
            // A partial update must not activate a dormant SSO-only configuration.
            let mode_text = match mode.as_str() {
                Some(text) if matches!(text, "password" | "both" | "oidc" | "sso" | "saml") => {
                    text.to_owned()
                }
                None if mode.is_null() => "password".to_owned(),
                _ => return invalid(),
            };
            let both = mode_text == "both";
            let sso_only = matches!(mode_text.as_str(), "oidc" | "sso" | "saml");
            // SSO identity edits must restate the mode so a dormant SSO-only config never activates silently.
            if sso_only && !fields.contains_key("authMode") {
                return invalid();
            }
            if keep_cert {
                fields.remove("samlCert");
            }
            const DEFAULT_SAML_ISSUER: &str = "urn:9router:sp";
            let effective = |key: &str| fields.get(key).unwrap_or(&current[key]);
            let idp = effective("samlIdpEntityId");
            let entry = effective("samlEntryPoint");
            let issuer = match effective("samlIssuer") {
                Value::Null => Some(DEFAULT_SAML_ISSUER),
                value => value.as_str().map(|s| if s.is_empty() { DEFAULT_SAML_ISSUER } else { s }),
            };
            let entry_changed = !can_reuse_saml_cert(&current, entry);
            let idp_changed = idp != &current["samlIdpEntityId"];
            let established = |key: &str| current[key].as_str().is_some_and(|s| !s.is_empty());
            let rotate = (entry_changed && established("samlEntryPoint"))
                || (idp_changed && established("samlIdpEntityId"))
                || ((entry_changed || idp_changed) && established("samlCert"));
            if (rotate || fields.contains_key("samlIdpEntityId") || fields.contains_key("samlIssuer"))
                && idp.is_string() && idp.as_str() == issuer
            {
                return invalid();
            }
            if rotate {
                // Never bind a replacement certificate to an incomplete legacy identity.
                if !idp.as_str().is_some_and(valid_saml_issuer)
                    || !issuer.is_some_and(valid_saml_issuer)
                    || !entry.as_str().is_some_and(|s| !s.is_empty() && valid_saml_field("samlEntryPoint", s))
                {
                    return invalid();
                }
                let Some(cert) = fields.get("samlCert").and_then(Value::as_str) else {
                    return invalid();
                };
                if current["samlCert"].as_str().is_some_and(|old| {
                    saml_cert_content(old) == saml_cert_content(cert)
                }) {
                    return invalid();
                }
            }
            if !fields.contains_key("oidcClientSecret") {
                let changed = identity.into_iter().any(|key| {
                    let Some(next) = fields.get(key).and_then(Value::as_str) else {
                        return false;
                    };
                    let old = current[key].as_str().unwrap_or_default().trim();
                    if key == "oidcIssuerUrl" {
                        next.trim_end_matches('/') != old.trim_end_matches('/')
                    } else {
                        next.trim() != old
                    }
                });
                if changed && masked_secret {
                    return invalid();
                }
                if changed {
                    fields.insert("oidcClientSecret".into(), json!(""));
                }
            }
            if both || sso_only {
                let next = |key: &str| fields.get(key).unwrap_or(&current[key]);
                let provider = if mode_text == "saml" {
                    "saml"
                } else {
                    match next("ssoType") {
                        Value::Null => "oidc",
                        value => value.as_str().unwrap_or(""),
                    }
                };
                if provider == "oidc" {
                    if !matches!(next("ssoType"), Value::Null) && next("ssoType") != "oidc" {
                        return invalid();
                    }
                    if !oidc_configured(next) {
                        return failure(
                            StatusCode::BAD_REQUEST,
                            "Issuer URL, client ID, and client secret are required to enable OIDC.",
                        );
                    }
                    if sso_only {
                        // Disabling password login demands the exact sign-in path the OIDC runtime accepts.
                        let candidate = json!({
                            "authMode": next("authMode"),
                            "ssoType": next("ssoType"),
                            "oidcIssuerUrl": next("oidcIssuerUrl"),
                            "oidcClientId": next("oidcClientId"),
                            "oidcClientSecret": next("oidcClientSecret"),
                            "oidcScopes": next("oidcScopes"),
                            "outboundProxyEnabled": next("outboundProxyEnabled"),
                        });
                        if !crate::api::auth::oidc_sign_in_ready(&candidate) {
                            return failure(
                                StatusCode::BAD_REQUEST,
                                "OIDC sign-in is not reachable; keep password login enabled.",
                            );
                        }
                    }
                } else if provider == "saml" {
                    // Switching modes must not activate an inherited SAML IdP as OIDC.
                    if mode_text == "oidc" && current["authMode"] != "oidc" && !fields.contains_key("ssoType") {
                        return invalid();
                    }
                    if !saml_configured(next) {
                        return failure(
                            StatusCode::BAD_REQUEST,
                            "SAML sign-in is unavailable; keep password login enabled.",
                        );
                    }
                } else {
                    return invalid();
                }
            }
        }
        Some(guard)
    } else {
        None
    };
    if let Some(raw) = fields.get("headroomUrl").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        let Some(url) = crate::db::headroom_url(raw) else { return invalid() };
        if !local && !super::dashboard::headroom::approved(pool, &url).await {
            return failure(StatusCode::FORBIDDEN, "Approve the Headroom URL on the host before use");
        }
        fields.insert("headroomUrl".into(), json!(url.as_str().trim_end_matches('/')));
    }
    let reset_combos = COMBO_KEYS.iter().any(|key| fields.contains_key(*key));
    let Ok(saved) = crate::db::update_preferences(pool, &patch, local).await else {
        return internal();
    };
    drop(_guard);
    if reset_combos {
        crate::ModelOps::reset_all_combo_rotations();
    }
    response(StatusCode::OK, private_view(&saved))
}

const BCRYPT_COST: u32 = 10;
const BCRYPT_MAX_BYTES: usize = 72;
const PASSWORD_BODY_LIMIT: usize = 4096;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasswordChange {
    #[serde(default)]
    current_password: Option<String>,
    new_password: String,
}

pub(super) async fn change_password(
    State(state): State<crate::lib::auth::AuthState>,
    request: axum::extract::Request,
) -> Response {
    use crate::lib::auth::{DEFAULT_PASSWORD, PASSWORD_WRITE};
    if state.session(request.headers()).is_none() {
        if request.extensions().get::<crate::proxy::VerifiedCli>().is_none() {
            return failure(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct CliRtkPatch {
            rtk_enabled: bool,
        }
        let invalid = || failure(StatusCode::BAD_REQUEST, "Invalid settings");
        let Ok(body) = axum::body::to_bytes(request.into_body(), SETTINGS_BODY_LIMIT).await else {
            return invalid();
        };
        if !body.trim_ascii_start().starts_with(b"{") {
            return invalid();
        }
        let Ok(input) = serde_json::from_slice::<CliRtkPatch>(&body) else {
            return invalid();
        };
        let patch = json!({"rtkEnabled": input.rtk_enabled});
        return match crate::db::update_settings(&state.pool, &patch).await {
            Ok(saved) => response(StatusCode::OK, json!({"rtkEnabled": saved["rtkEnabled"]})),
            Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to update settings"),
        };
    }
    let renew = state.session(request.headers()).is_some_and(|s| s["oidc"] != true && s["saml"] != true)
        && request.extensions().get::<crate::api::auth::TunnelOrigin>().is_none();
    let secure = request.extensions().get::<crate::proxy::Peer>().is_some_and(|p| p.secure);
    let invalid = || failure(StatusCode::BAD_REQUEST, "Invalid password input");
    let internal = || {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to update settings",
        )
    };
    let denied = || failure(StatusCode::UNAUTHORIZED, "Invalid current password");
    let local = request.extensions().get::<crate::proxy::Peer>().is_some_and(|peer| peer.local);
    let trusted_host = request.extensions().get::<crate::proxy::Peer>()
        .is_some_and(|peer| super::cli_tools::cowork_origin(peer, request.headers(), true))
        && super::keys::same_origin(request.headers());
    let Ok(body) = axum::body::to_bytes(request.into_body(), PROMPT_BODY_LIMIT).await else {
        return invalid();
    };
    let Ok(mut payload) = serde_json::from_slice::<Value>(&body) else {
        return invalid();
    };
    if body.len() > SETTINGS_BODY_LIMIT && payload.get("customPromptConfig").is_none() {
        return invalid();
    }
    if let Some(config) = payload.get_mut("customPromptConfig") {
        match prompt::clean(config) {
            Ok(clean) => *config = clean,
            Err(message) => return failure(StatusCode::BAD_REQUEST, message),
        }
    }
    if payload.get("customPromptEnabled").is_some_and(|v| !v.is_boolean())
        || payload.get("customPrompt").is_some_and(|v| !v.is_string())
    {
        return failure(StatusCode::BAD_REQUEST, "Invalid custom prompt settings");
    }
    if payload.get("newPassword").is_none() {
        let host_access = if payload.get("headroomUrl").is_some() { trusted_host } else { local };
        return patch_preferences(&state.pool, payload, host_access).await;
    }
    if body.len() > PASSWORD_BODY_LIMIT {
        return invalid();
    }
    let Ok(input) = serde_json::from_slice::<PasswordChange>(&body) else {
        return invalid();
    };
    if !body.trim_ascii_start().starts_with(b"{")
        || input.new_password.trim().is_empty()
        || input.new_password.len() > BCRYPT_MAX_BYTES
    {
        return invalid();
    }
    let _guard = PASSWORD_WRITE.lock().await;
    let Some(data) = load(&state.pool).await else {
        return internal();
    };
    let current = input.current_password.unwrap_or_default();
    let stored = match &data["password"] {
        Value::Null => "",
        Value::String(hash) => hash.as_str(),
        _ => return internal(),
    };
    if stored.is_empty() {
        let Ok(initial) = crate::lib::auth::initial_password() else { return internal() };
        if (initial.is_some() || !current.is_empty()) && current != initial.as_deref().unwrap_or(DEFAULT_PASSWORD) {
            return denied();
        }
    } else {
        if current.is_empty() {
            return failure(StatusCode::BAD_REQUEST, "Current password required");
        }
        // bcryptjs treats a non-60-character digest as a mismatch.
        if stored.encode_utf16().count() != 60 {
            return denied();
        }
        let hash = stored.to_owned();
        match tokio::task::spawn_blocking(move || bcrypt::verify(current, &hash)).await {
            Ok(Ok(true)) => (),
            Ok(Ok(false)) => return denied(),
            _ => return internal(),
        }
    }
    let Ok(Ok(hash)) =
        tokio::task::spawn_blocking(move || bcrypt::hash(input.new_password, BCRYPT_COST)).await
    else {
        return internal();
    };
    let changed = || failure(StatusCode::CONFLICT, crate::lib::auth::PASSWORD_CHANGED);
    match crate::db::compare_and_set_password(&state.pool, stored, &hash).await {
        Ok(true) => {
            let mut updated = project(&data);
            updated["hasPassword"] = json!(true);
            let mut result = response(StatusCode::OK, updated);
            if renew {
                let cookie = match state.issue_password_cookie(secure, &hash).await {
                    Ok(cookie) => cookie,
                    Err(crate::lib::auth::PasswordSessionError::Changed) => return changed(),
                    Err(_) => return internal(),
                };
                result.headers_mut().insert(axum::http::header::SET_COOKIE, cookie);
            }
            result
        }
        Ok(false) => changed(),
        Err(_) => internal(),
    }
}

async fn require_login(State(pool): State<SqlitePool>) -> Response {
    let Some(data) = load(&pool).await else {
        return response(StatusCode::OK, json!({"requireLogin":true}));
    };
    let origin = |k: &str| {
        url::Url::parse(&url(&data[k]))
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https"))
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_default()
    };
    response(
        StatusCode::OK,
        json!({"requireLogin":data["requireLogin"]!=false,"tunnelDashboardAccess":data["tunnelDashboardAccess"]!=false,"tunnelUrl":origin("tunnelUrl"),"tailscaleUrl":origin("tailscaleUrl")}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn saml_preferences_persist_without_exposing_cert_or_enabling_sso() {
        use crate::lib::auth::AuthState;
        use axum::{body::{Body, to_bytes}, http::{Request, header}};
        use tower::ServiceExt;

        const CERT: &str = "U0FNTC1jZXJ0LWZpeHR1cmU=";
        const PASSWORD: &str = "settings-export-fixture";
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let hash = bcrypt::hash(PASSWORD, BCRYPT_COST).unwrap();
        crate::db::update_settings(&pool, &json!({"password": hash, "requireLogin": true}))
            .await
            .unwrap();
        let state = AuthState::new(pool.clone(), dir.path()).unwrap();
        let session = state.issue_password_cookie(false, &hash).await.unwrap();
        let cookie = session.to_str().unwrap().split(';').next().unwrap().to_owned();
        let app = crate::api::router(state);
        let patch = |body: Value| {
            app.clone().oneshot(
                Request::patch("/api/settings")
                    .header(header::COOKIE, &cookie)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
        };
        let read = |request: axum::http::request::Builder| {
            app.clone().oneshot(
                request
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [127, 0, 0, 1], 1234,
                    ))))
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let preferences = json!({
            "authMode": "password",
            "ssoType": "saml",
            "samlEntryPoint": "https://idp.example.test/login",
            "samlIssuer": "urn:example:dashboard",
            "samlCert": CERT,
            "samlLoginLabel": "Team login",
            "samlAttributeEmail": "workMail",
            "samlAttributeName": "displayName"
        });
        let updated = patch(preferences.clone()).await.unwrap();
        assert_eq!(updated.status(), StatusCode::OK);
        let saved = crate::db::get_settings(&pool).await.unwrap();
        for (key, value) in preferences.as_object().unwrap() {
            assert!(&saved[key.as_str()] == value, "not persisted: {key}");
        }
        for result in [updated, read(Request::get("/api/settings")).await.unwrap()] {
            assert_eq!(result.status(), StatusCode::OK);
            let bytes = to_bytes(result.into_body(), DATABASE_BODY_LIMIT).await.unwrap();
            let view: Value = serde_json::from_slice(&bytes).unwrap();
            assert!(view.get("samlCert").is_none());
            assert!(!view.to_string().contains(CERT));
            for (key, value) in preferences.as_object().unwrap() {
                if key != "samlCert" {
                    assert_eq!(&view[key.as_str()], value, "{key}");
                }
            }
        }
        let export = read(Request::get("/api/settings/database").header("x-9r-password", PASSWORD))
            .await
            .unwrap();
        assert_eq!(export.status(), StatusCode::OK);
        let bytes = to_bytes(export.into_body(), DATABASE_BODY_LIMIT).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(payload["settings"].is_object());
        assert!(payload["settings"].get("samlCert").is_none());
        assert!(!payload.to_string().contains(CERT));

        for value in ["", CERT, "******", CERT, "••••••", CERT] {
            let updated = patch(json!({"samlCert": value})).await.unwrap();
            for result in [updated, read(Request::get("/api/settings")).await.unwrap()] {
                assert_eq!(result.status(), StatusCode::OK);
                let bytes = to_bytes(result.into_body(), DATABASE_BODY_LIMIT).await.unwrap();
                let view: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(view.get("samlCert").is_none() && !view.to_string().contains(CERT));
                assert_eq!(view["authMode"], "password");
                assert_eq!(view["ssoType"], "saml");
            }
            let mut expected = saved.clone();
            expected["samlCert"] = json!(value);
            assert!(crate::db::get_settings(&pool).await.unwrap() == expected);
            let changed = patch(json!({
                "samlEntryPoint": "https://second.invalid/login", "samlCert": ""
            })).await.unwrap();
            assert_eq!(changed.status(), StatusCode::BAD_REQUEST);
            assert!(crate::db::get_settings(&pool).await.unwrap() == expected);
        }
        // SAML is already configured (entryPoint + issuer + cert, no samlIdpEntityId) — like JS
        // (@node-saml/node-saml trusts the IdP by cert alone), so ssoType "saml" switches succeed.
        for mode in ["sso", "saml", "both"] {
            let result = patch(json!({"authMode": mode, "samlLoginLabel": "Accepted"}))
                .await
                .unwrap();
            assert_eq!(result.status(), StatusCode::OK, "{mode}");
            let after = crate::db::get_settings(&pool).await.unwrap();
            assert_eq!(after["authMode"], mode, "{mode}");
            assert_eq!(after["samlLoginLabel"], "Accepted", "{mode}");
            let restore = patch(json!({"authMode": "password", "samlLoginLabel": saved["samlLoginLabel"]}))
                .await
                .unwrap();
            assert_eq!(restore.status(), StatusCode::OK, "{mode}");
            assert!(crate::db::get_settings(&pool).await.unwrap() == saved, "{mode}");
        }
        // OIDC is not configured at all, so switching to it is still rejected.
        let result = patch(json!({"authMode": "oidc", "samlLoginLabel": "Rejected"}))
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::BAD_REQUEST);
        assert!(crate::db::get_settings(&pool).await.unwrap() == saved);
        for (mode, provider) in [("sso", "oidc"), ("oidc", "oidc"), ("saml", "saml"), ("sso", "saml")] {
            crate::db::update_settings(&pool, &json!({
                "authMode": mode, "ssoType": provider,
                "oidcIssuerUrl": "https://idp.example.test", "oidcClientId": "dashboard",
                "oidcClientSecret": "settings-fixture", "samlIdpEntityId": "urn:example:idp",
                "outboundProxyUrl": "https://proxy.example.test/private-proxy-route",
                "rtkEnabled": false
            })).await.unwrap();
            let mut expected = crate::db::get_settings(&pool).await.unwrap();
            assert_eq!(expected["outboundProxyUrl"], "https://proxy.example.test/private-proxy-route");
            let updated = patch(json!({"rtkEnabled": true})).await.unwrap();
            for result in [updated, read(Request::get("/api/settings")).await.unwrap()] {
                assert_eq!(result.status(), StatusCode::OK);
                let bytes = to_bytes(result.into_body(), DATABASE_BODY_LIMIT).await.unwrap();
                let view: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(!view.to_string().contains("private-proxy-route"));
            }
            expected["rtkEnabled"] = json!(true);
            assert!(crate::db::get_settings(&pool).await.unwrap() == expected);

            for partial in [
                json!({"oidcClientId": "replacement", "rtkEnabled": false}),
                json!({"samlCert": ""}),
                json!({"ssoType": provider, "authMode": null}),
            ] {
                assert_eq!(patch(partial).await.unwrap().status(), StatusCode::BAD_REQUEST);
                assert!(crate::db::get_settings(&pool).await.unwrap() == expected);
            }
            let switch = json!({"authMode": "password"});
            let anonymous = app.clone().oneshot(
                Request::patch("/api/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(switch.to_string()))
                    .unwrap(),
            ).await.unwrap();
            assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
            assert!(crate::db::get_settings(&pool).await.unwrap() == expected);
            assert_eq!(patch(switch).await.unwrap().status(), StatusCode::OK);
            expected["authMode"] = json!("password");
            assert!(crate::db::get_settings(&pool).await.unwrap() == expected);
        }
        pool.close().await;
    }

    #[test]
    fn private_fields_are_omitted() {
        let v = project(
            &json!({"password":"PRIVATE","oidcClientSecret":"PRIVATE","mitmSudoEncrypted":"PRIVATE","providerOverrides":{"headers":"PRIVATE"},"outboundProxyUrl":"http://a:PRIVATE@example.test/?q=PRIVATE"}),
        );
        assert_eq!(v["hasPassword"], true);
        assert!(!v.to_string().contains("PRIVATE"));
    }
}
