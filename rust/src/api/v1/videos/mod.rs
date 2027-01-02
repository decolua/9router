use super::{Failure, Result, auth, chat, chat_core::Cooldown, key_limit_response, model::Catalog};
use axum::{
    Router,
    body::{Bytes, to_bytes},
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::HashSet;

#[path = "../../../../open-sse/handlers/videos/mod.rs"]
mod core;

const MAX_BYTES: usize = 128 * 1024 * 1024;
const DEFAULT_PROVIDER: &str = "xai";
const AUTH_COOLDOWN: i64 = 120;
const TRANSIENT_COOLDOWN: i64 = 30;
const CONNECTION: &str = "x-connection-id";

pub(super) fn router() -> Router<SqlitePool> {
    let mut app = Router::new();
    for prefix in ["/v1/videos", "/api/v1/videos"] {
        for action in ["generations", "extensions", "edits"] {
            app = app.route(
                &format!("{prefix}/{action}"),
                post(create).options(|| async { options("POST, OPTIONS") }),
            );
        }
        app = app.route(
            &format!("{prefix}/{{id}}"),
            get(poll).options(|| async { options("GET, OPTIONS") }),
        );
    }
    app
}

fn options(methods: &'static str) -> Response {
    (
        StatusCode::OK,
        [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", methods),
            ("access-control-allow-headers", "*"),
        ],
    )
        .into_response()
}

struct Job {
    provider: String,
    model: String,
    target: String,
    poll: bool,
    account_stamp: Option<String>,
    body: Bytes,
}

fn supported(provider: &str) -> bool {
    matches!(provider, "xai" | "openrouter" | "vertex") || core::web::supports(provider)
}

async fn create(State(pool): State<SqlitePool>, request: Request) -> Result<Response> {
    let action = request
        .uri()
        .path()
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_owned();
    handle(pool, request, action, false).await
}

async fn poll(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Response> {
    handle(pool, request, id, true).await
}

const MAX_MODEL_BYTES: usize = 512;
const MAX_FORM_PARTS: usize = 128;
const MAX_PART_HEADERS: usize = 8192;
const MAX_BOUNDARY: usize = 70;

fn invalid_form() -> Failure {
    Failure(400, "Invalid video multipart form".into())
}

fn form_parameter(raw: &str) -> Result<(&str, &str)> {
    let (key, value) = raw.split_once('=').ok_or_else(invalid_form)?;
    let value = value.trim();
    let value = if let Some(rest) = value.strip_prefix('"') {
        rest.strip_suffix('"').ok_or_else(invalid_form)?
    } else {
        if value.contains(char::is_whitespace) {
            return Err(invalid_form());
        }
        value
    };
    if value.contains(['"', '\\']) || value.chars().any(char::is_control) {
        return Err(invalid_form());
    }
    Ok((key.trim(), value))
}

// Inspect only unambiguous form fields; the original bytes go to xAI unchanged.
fn multipart_model<'a>(content: &str, body: &'a [u8]) -> Result<&'a str> {
    let (_, params) = content.split_once(';').ok_or_else(invalid_form)?;
    let (key, boundary) = form_parameter(params)?;
    if !key.eq_ignore_ascii_case("boundary")
        || !(1..=MAX_BOUNDARY).contains(&boundary.len())
        || !boundary.bytes().all(|b| b.is_ascii_alphanumeric() || b"'()+_,-./:=?".contains(&b))
    {
        return Err(invalid_form());
    }
    let marker = format!("\r\n--{boundary}");
    let mut rest = body.strip_prefix(&marker.as_bytes()[2..]).ok_or_else(invalid_form)?;
    let mut model = None;
    for _ in 0..MAX_FORM_PARTS {
        rest = rest.strip_prefix(b"\r\n").ok_or_else(invalid_form)?;
        let end = rest.windows(4).take(MAX_PART_HEADERS + 1)
            .position(|w| w == b"\r\n\r\n").ok_or_else(invalid_form)?;
        let headers = std::str::from_utf8(&rest[..end]).map_err(|_| invalid_form())?;
        let mut disposition = None;
        for line in headers.split("\r\n") {
            let (key, value) = line.split_once(':').ok_or_else(invalid_form)?;
            if line.contains(['\r', '\n', '\0']) {
                return Err(invalid_form());
            }
            if key.eq_ignore_ascii_case("content-disposition") {
                if disposition.replace(value).is_some() {
                    return Err(invalid_form());
                }
            } else if !key.eq_ignore_ascii_case("content-type") {
                return Err(invalid_form());
            }
        }
        let mut params = disposition.ok_or_else(invalid_form)?.split(';');
        if !params.next().unwrap_or_default().trim().eq_ignore_ascii_case("form-data") {
            return Err(invalid_form());
        }
        let mut name = None;
        let mut file = false;
        for param in params {
            let (key, value) = form_parameter(param)?;
            if key.eq_ignore_ascii_case("name") && name.is_none() {
                name = Some(value);
            } else if key.eq_ignore_ascii_case("filename") && !file {
                file = true;
            } else {
                return Err(invalid_form());
            }
        }
        let name = name.ok_or_else(invalid_form)?;
        if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)) || name.is_empty() {
            return Err(invalid_form());
        }
        rest = &rest[end + 4..];
        let len = rest.windows(marker.len()).position(|w| w == marker.as_bytes())
            .ok_or_else(invalid_form)?;
        if name.eq_ignore_ascii_case("model") {
            if name != "model" || file || model.is_some() || len > MAX_MODEL_BYTES {
                return Err(invalid_form());
            }
            let value = std::str::from_utf8(&rest[..len]).map_err(|_| invalid_form())?;
            if !valid_model(value) || value.contains('/') {
                return Err(invalid_form());
            }
            model = Some(value);
        }
        rest = &rest[len + marker.len()..];
        if rest == b"--" || rest == b"--\r\n" {
            return Ok(model.unwrap_or_default());
        }
    }
    Err(invalid_form())
}

fn plan(
    catalog: &Catalog,
    allow: Option<&[String]>,
    headers: &HeaderMap,
    target: String,
    mut body: Bytes,
) -> Result<Job> {
    if headers.get_all(header::CONTENT_TYPE).iter().count() > 1
        || headers.contains_key(header::CONTENT_ENCODING)
    {
        return Err(Failure(400, "Invalid video content headers".into()));
    }
    let content = headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    let kind = content.split(';').next().unwrap_or_default().trim();
    let json = kind.eq_ignore_ascii_case("application/json");
    let multipart = kind.eq_ignore_ascii_case("multipart/form-data");
    let mut parsed: Value = if json {
        serde_json::from_slice(&body).map_err(|_| Failure(400, "Invalid JSON body".into()))?
    } else {
        Value::Null
    };
    let name = match &parsed["model"] {
        Value::Null if multipart => multipart_model(content, &body)?,
        Value::Null => "",
        Value::String(s) => s.as_str(),
        _ => return Err(Failure(400, "Invalid video model".into())),
    };
    if catalog.combos.contains_key(name) {
        return Err(Failure(
            400,
            "Combos are not supported for video generation".into(),
        ));
    }
    let (provider, model) = if name.is_empty() {
        (DEFAULT_PROVIDER.to_owned(), String::new())
    } else {
        let (provider, model) = catalog.resolve(name)?;
        if supported(&provider) {
            (provider, model)
        } else if !name.contains('/') && model == name {
            (DEFAULT_PROVIDER.to_owned(), name.to_owned())
        } else {
            let message = match crate::open_sse::providers::lookup(&provider) {
                Some(p) if !p.hidden && p.id == provider.as_str() => {
                    format!("Provider '{}' does not support video generation", p.id)
                }
                _ => "Provider does not support video generation".into(),
            };
            return Err(Failure(400, message));
        }
    };
    if multipart && (provider != DEFAULT_PROVIDER || model != name) {
        return Err(invalid_form());
    }
    if let Some(list) = allow
        && (model.is_empty() || !catalog.allowed(&format!("{provider}/{model}"), list)?)
    {
        return Err(Failure(
            403,
            "This API key is not allowed to use this video model".into(),
        ));
    }
    if core::web::supports(&provider) {
        if !core::web::accepts_action(&provider, &target) {
            return Err(Failure(
                400,
                format!("[{provider}] video supports 'generations' and 'edits' only (got '{target}')"),
            ));
        }
        core::web::validate_model(&provider, &model)
            .map_err(|error| Failure(error.http_status(), error.message().to_owned()))?;
    } else if provider != DEFAULT_PROVIDER && target != "generations" {
        let label = if provider == "vertex" {
            "Vertex"
        } else {
            "OpenRouter"
        };
        return Err(Failure(
            400,
            format!("[{provider}] {label} video supports 'generations' only (got '{target}')"),
        ));
    }
    // Preserve native video fields byte-for-byte unless the model needs rewriting.
    if json && !model.is_empty() && name == model && provider != "vertex" {
        // A raw duplicate model could route differently from the authorized value.
        #[derive(Deserialize)]
        struct ModelOnly {
            model: String,
        }
        let checked = serde_json::from_slice::<ModelOnly>(&body)
            .map_err(|_| Failure(400, "Invalid video model".into()))?;
        if checked.model != model {
            return Err(Failure(400, "Invalid video model".into()));
        }
    } else if json && !model.is_empty() {
        parsed["model"] = Value::String(model.clone());
        body = serde_json::to_vec(&parsed)?.into();
        if body.len() > crate::api::media_upload_limit() {
            return Err(Failure(413, "Video body too large".into()));
        }
    }
    let use_upstream_default = json && provider == DEFAULT_PROVIDER && allow.is_none()
        && parsed.is_object() && parsed.get("model").is_none();
    if (json || multipart) && !use_upstream_default && !valid_model(&model) {
        return Err(Failure(400, "Invalid video model".into()));
    }
    Ok(Job {
        provider,
        model,
        target,
        poll: false,
        account_stamp: None,
        body,
    })
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Connection {
    #[serde(rename = "connection")]
    id: String,
    #[serde(rename = "accountStamp", default, skip_serializing_if = "Option::is_none")]
    stamp: Option<String>,
}

impl From<&str> for Connection {
    fn from(id: &str) -> Self {
        Self { id: id.to_owned(), stamp: None }
    }
}

// Bind to the grant, not a short-lived bearer, when OAuth can refresh it.
fn account_stamp(row: &Value) -> String {
    let extra = &row["providerSpecificData"];
    let grant = if row["authType"] == "oauth"
        && row["refreshToken"].as_str().is_some_and(|s| !s.trim().is_empty())
    {
        &row["refreshToken"]
    } else {
        &row["accessToken"]
    };
    let identity = serde_json::json!([
        row["id"], row["provider"], row["authType"], row["createdAt"], row["email"],
        row["apiKey"], grant, extra["sub"], extra["userId"], extra["accountUuid"],
        row["projectId"], extra["projectId"], extra["location"]
    ]);
    ring::digest::digest(&ring::digest::SHA256, identity.to_string().as_bytes())
        .as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

// Only a verified refresh may advance a grant-bound stamp, never a replacement connection.
async fn refresh_job_account(
    pool: &SqlitePool, job: &mut Job, owner: &str, row: &Value, force: bool,
) -> Result<Option<Value>> {
    let Some(new) = chat::refresh_account(pool, row, force).await? else {
        return Ok(None);
    };
    if !job.poll || account_stamp(row) == account_stamp(&new) {
        return Ok(Some(new));
    }
    let mut saved = binding(pool, &job.target).await?;
    if saved.owner != owner || saved.provider != job.provider || saved.model != job.model
        || row["id"] != saved.connection.id.as_str() || !auth::same_account(row, &new)
        || job.account_stamp.as_ref() != Some(&account_stamp(row))
    {
        return Err(denied());
    }
    let next = Some(account_stamp(&new));
    if saved.connection.stamp != next {
        if saved.connection.stamp != job.account_stamp {
            return Err(denied());
        }
        let original = serde_json::to_string(&saved)?;
        saved.connection.stamp = next.clone();
        let changed = sqlx::query("UPDATE kv SET value=? WHERE scope='videoJobs' AND key=? AND value=?")
            .bind(serde_json::to_string(&saved)?)
            .bind(&job.target)
            .bind(original)
            .execute(pool)
            .await?;
        if changed.rows_affected() != 1 && binding(pool, &job.target).await? != saved {
            return Err(denied());
        }
    }
    job.account_stamp = next;
    Ok(Some(new))
}

async fn current_account(pool: &SqlitePool, job: &Job, id: &str, selected: &Value) -> Result<Value> {
    let row = crate::db::get_provider_connection_by_id(pool, id)
        .await?
        .filter(|v| {
            v["id"] == id && v["provider"] == job.provider.as_str() && v["isActive"] == true
                && auth::same_account(selected, v)
        })
        .ok_or_else(|| Failure(503, "Video connection unavailable".into()))?;
    if job.poll && job.account_stamp.as_ref() != Some(&account_stamp(&row)) {
        return Err(denied());
    }
    Ok(row)
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Binding {
    owner: String,
    provider: String,
    #[serde(flatten)]
    connection: Connection,
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<Terminal>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
enum Terminal {
    Plain(ClosedState),
    WithCode { status: ClosedState, code: Value },
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ClosedState {
    Expired,
    #[serde(alias = "canceled")]
    Cancelled,
}

fn terminal_response(provider: &str, id: &str, terminal: Terminal) -> Response {
    let mut error = serde_json::json!({"message":"Video generation failed"});
    let status = match terminal {
        Terminal::Plain(status) => status,
        Terminal::WithCode { status, code } => {
            if core::allowed_error_code(&code) {
                error["code"] = code;
            }
            status
        }
    };
    let mut data = serde_json::json!({"status": status, "error": error});
    if provider != "openrouter" {
        data["request_id"] = id.into();
    }
    if provider != "xai" {
        data["id"] = id.into();
    }
    (
        [
            ("access-control-allow-origin", "*"),
            ("x-content-type-options", "nosniff"),
            ("cache-control", "no-store"),
        ],
        axum::Json(data),
    )
        .into_response()
}

async fn save_created(
    pool: &SqlitePool,
    id: &str,
    mut record: Binding,
    response: &mut Response,
) -> Result<()> {
    record.status = terminal_status(response).await?;
    remember(pool, id, record).await
}

async fn save_terminal(
    pool: &SqlitePool,
    id: &str,
    mut expected: Binding,
    response: &mut Response,
) -> Result<()> {
    let status = terminal_status(response).await?;
    if status.is_some() {
        let original = serde_json::to_string(&expected)?;
        expected.status = status.clone();
        let changed = sqlx::query(
            "UPDATE kv SET value=? WHERE scope='videoJobs' AND key=? AND value=?",
        )
        .bind(serde_json::to_string(&expected)?)
        .bind(id)
        .bind(original)
        .execute(pool)
        .await?;
        if changed.rows_affected() == 1 {
            return Ok(());
        }
    }
    // A concurrent poll may have closed the job while this response was in flight.
    let saved = binding(pool, id).await?;
    expected.status = saved.status.clone();
    if saved != expected {
        return Err(denied());
    }
    if let Some(winner) = saved.status {
        *response = terminal_response(&saved.provider, id, winner);
    } else if status.is_some() {
        return Err(denied());
    }
    Ok(())
}

async fn terminal_status(response: &mut Response) -> Result<Option<Terminal>> {
    if response.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        != Some("application/json")
    {
        return Ok(None);
    }
    // The core allowlists error codes before normalization; never retain result URLs.
    #[derive(Deserialize)]
    struct StateOnly {
        status: Option<Value>,
        error: Option<Value>,
    }
    let bytes = to_bytes(std::mem::take(response.body_mut()), MAX_BYTES)
        .await
        .map_err(|_| Failure(502, "Invalid video response".into()))?;
    let state = serde_json::from_slice::<StateOnly>(&bytes)
        .map_err(|_| Failure(502, "Invalid video response".into()))?;
    *response.body_mut() = bytes.into();
    let status = match state.status.as_ref().and_then(Value::as_str) {
        Some("expired") => ClosedState::Expired,
        Some("cancelled" | "canceled") => ClosedState::Cancelled,
        _ => return Ok(None),
    };
    let code = state.error.and_then(|mut e| e.get_mut("code").map(Value::take));
    Ok(Some(match code.filter(core::allowed_error_code) {
        Some(code) => Terminal::WithCode { status, code },
        None => Terminal::Plain(status),
    }))
}

fn denied() -> Failure {
    Failure(403, "Video job access cannot be verified".into())
}

fn unavailable_response(
    provider: &str,
    model: &str,
    status: u16,
    message: String,
    until: chrono::DateTime<chrono::Utc>,
) -> Response {
    let ms = (until - chrono::Utc::now()).num_milliseconds().max(0);
    let seconds = (ms + 999) / 1000;
    let mut parts = Vec::new();
    for (n, unit) in [
        (seconds / 3600, "h"),
        (seconds / 60 % 60, "m"),
        (seconds % 60, "s"),
    ] {
        if n > 0 || (unit == "s" && parts.is_empty()) {
            parts.push(format!("{n}{unit}"));
        }
    }
    let scope = if model.is_empty() { "video" } else { model };
    let message = format!("[{provider}/{scope}] {message} (reset after {})", parts.join(" "));
    let mut response = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
        [("access-control-allow-origin", "*")],
        axum::Json(serde_json::json!({"error":{"message":message}})),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, seconds.max(1).into());
    response
}

fn valid_id(id: &str) -> bool {
    !matches!(id, "" | "." | ".." | "generations" | "extensions" | "edits")
        && id.len() <= 1024
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-~".contains(&b))
}

fn valid_model(model: &str) -> bool {
    model.len() <= MAX_MODEL_BYTES
        && model.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-:@".contains(&b))
        })
}

async fn binding(pool: &SqlitePool, id: &str) -> Result<Binding> {
    let value: String =
        sqlx::query_scalar("SELECT value FROM kv WHERE scope='videoJobs' AND key=?")
            .bind(id)
            .fetch_optional(pool)
            .await?
            .ok_or_else(denied)?;
    serde_json::from_str(&value).map_err(|_| denied())
}

// Legacy JS jobs have no persisted owner. Only an operator can attest the original binding.
async fn poll_binding(pool: &SqlitePool, id: &str, owner: &str) -> Result<(Binding, bool)> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE scope='videoJobs' AND key=?")
        .bind(id).fetch_optional(pool).await?;
    if let Some(value) = raw { return Ok((serde_json::from_str(&value).map_err(|_| denied())?, false)); }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all="camelCase")]
    struct LegacyJob { id:String, key_id:String, provider:String, model:String, connection_id:String,
        connection_updated_at:String, expires_at:i64 }
    if owner.starts_with("dashboard:") { return Err(denied()); }
    let value = std::env::var("ROUTER9_LEGACY_VIDEO_JOBS").map_err(|_|denied())?;
    let entries: Vec<LegacyJob> = serde_json::from_str(&value).map_err(|_|denied())?;
    let mut matching=entries.into_iter().filter(|job|job.id==id);
    let job=matching.next().ok_or_else(denied)?;
    if matching.next().is_some() || job.key_id!=owner || !supported(&job.provider) || !valid_model(&job.model)
        || job.connection_id.trim().is_empty() || job.connection_updated_at.is_empty()
        || job.expires_at<=chrono::Utc::now().timestamp() {return Err(denied());}
    let row=crate::db::get_provider_connection_by_id(pool,&job.connection_id).await?.ok_or_else(denied)?;
    if row["provider"]!=job.provider || row["isActive"]!=true || row["updatedAt"]!=job.connection_updated_at {return Err(denied());}
    let record=Binding {owner:job.key_id,provider:job.provider,model:job.model,status:None,
        connection:Connection{id:job.connection_id,stamp:Some(account_stamp(&row))}};
    Ok((record, true))
}

async fn remember(pool: &SqlitePool, id: &str, record: Binding) -> Result<()> {
    // A replay must never transfer an existing job to another key or account.
    let inserted = sqlx::query(
        "INSERT INTO kv(scope,key,value) VALUES('videoJobs',?,?) ON CONFLICT(scope,key) DO NOTHING",
    )
    .bind(id)
    .bind(serde_json::to_string(&record)?)
    .execute(pool)
    .await?;
    if inserted.rows_affected() == 0 && binding(pool, id).await? != record {
        return Err(denied());
    }
    Ok(())
}

async fn handle(
    pool: SqlitePool,
    request: Request,
    target: String,
    poll: bool,
) -> Result<Response> {
    let (parts, body) = request.into_parts();
    let mut headers = parts.headers;
    let cfg = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &parts.uri, &cfg).await?;
    let allow = match auth::key_access(&pool, key.as_deref()).await? {
        auth::KeyAccess::Allowed(list) => list,
        auth::KeyAccess::Expired(message) => {
            return Ok(key_limit_response(
                StatusCode::UNAUTHORIZED,
                "authentication_error",
                "key_expired",
                message,
                None,
            ));
        }
        auth::KeyAccess::Quota {
            message,
            retry_after,
        } => {
            return Ok(key_limit_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "quota_exceeded",
                message,
                retry_after,
            ));
        }
    };
    let owner = if key.is_none() && cfg["requireApiKey"] == false {
        let peer = parts.extensions.get::<crate::proxy::Peer>().ok_or_else(denied)?;
        let state = parts.extensions.get::<crate::lib::auth::AuthState>().ok_or_else(denied)?;
        if !peer.local || peer.via_proxy || state.session(&headers).is_none() { return Err(denied()); }
        let host = crate::proxy::header(&headers, "host").ok_or_else(denied)?;
        let scheme = if peer.secure { "https" } else { "http" };
        let expected = format!("{scheme}://{host}");
        let url = url::Url::parse(&expected).map_err(|_| denied())?;
        if url.origin().ascii_serialization() != expected
            || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            || ((!poll || headers.contains_key("origin")) && crate::proxy::header(&headers, "origin") != Some(expected.as_str()))
            || (poll && !headers.contains_key("origin") && crate::proxy::header(&headers, "sec-fetch-site") != Some("same-origin"))
        { return Err(denied()); }
        let cookie = headers.get_all("cookie").iter().filter_map(|v| v.to_str().ok())
            .flat_map(|line| line.split(';')).filter_map(|pair| pair.trim().split_once('='))
            .find(|(name, _)| *name == crate::lib::auth::SESSION_COOKIE).ok_or_else(denied)?.1;
        let digest = ring::digest::digest(&ring::digest::SHA256, cookie.as_bytes());
        let stamp: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        format!("dashboard:{stamp}")
    } else {
        let key = key.filter(|k| !k.trim().is_empty()).ok_or_else(denied)?;
        let owner_row = sqlx::query(
            "SELECT * FROM apiKeys WHERE key=? AND isActive=1",
        )
        .bind(&key)
        .fetch_optional(&pool)
        .await?
        .ok_or_else(denied)?;
        let owner: String = sqlx::Row::try_get(&owner_row, "id")?;
        let expires = crate::db::key_text(&owner_row, "expiresAt")?;
        let (flag, allow) = crate::db::key_scope(&owner_row)?;
        if flag != 0 && allow.is_none() { return Err(denied()); }
        if crate::proxy::key_expired(expires.as_deref(), chrono::Utc::now())
            || owner.trim().is_empty()
            || owner.contains(key.as_str())
            || owner.chars().any(char::is_control)
        {
            return Err(denied());
        }
        if owner.starts_with("dashboard:") { return Err(denied()); }
        owner
    };
    if headers.get_all(CONNECTION).iter().count() > 1 {
        return Err(denied());
    }
    if !poll && let Some(token) = headers.get("idempotency-key") {
        // A shared upstream account must not replay another owner's submission.
        let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
        digest.update(owner.as_bytes());
        digest.update(&[0]);
        digest.update(token.as_bytes());
        let scoped: String = digest
            .finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        headers.insert(
            "idempotency-key",
            HeaderValue::from_str(&scoped).map_err(|_| denied())?,
        );
    }
    let mut pinned = headers
        .get(CONNECTION)
        .map(|v| v.to_str())
        .transpose()
        .map_err(|_| Failure(400, "Invalid video connection".into()))?
        .filter(|s| !s.is_empty());
    let saved;
    let mut job = if poll {
        if !valid_id(&target) {
            return Err(Failure(400, "Invalid video request id".into()));
        }
        let (record, legacy) = poll_binding(&pool, &target, &owner).await?;
        saved = record;
        if saved.owner != owner
            || !supported(&saved.provider)
            || !valid_model(&saved.model)
            || saved.connection.id.trim().is_empty()
            || pinned.is_some_and(|id| id != saved.connection.id)
            || url::form_urlencoded::parse(parts.uri.query().unwrap_or_default().as_bytes())
                .any(|(k, v)| k == "provider" && v != saved.provider.as_str())
        {
            return Err(denied());
        }
        pinned = Some(saved.connection.id.as_str());
        let Binding {
            provider, model, ..
        } = saved;
        if let Some(list) = &allow {
            let catalog = Catalog::load(&pool).await?;
            if model.is_empty() || !catalog.allowed(&format!("{provider}/{model}"), list)? {
                return Err(Failure(403, "Video model not allowed".into()));
            }
        }
        let row = crate::db::get_provider_connection_by_id(&pool, &saved.connection.id)
            .await?
            .filter(|v| v["provider"] == provider.as_str() && v["isActive"] == true)
            .ok_or_else(|| Failure(400, format!("No credentials for provider: {provider}")))?;
        // Legacy terminal records can be served locally, never sent to an unverified account.
        match &saved.connection.stamp {
            Some(stamp) if *stamp != account_stamp(&row) => return Err(denied()),
            None if saved.status.is_none() => return Err(denied()),
            _ => (),
        }
        if legacy {
            // Consume the migration grant only after owner, model, connection and stamp checks.
            remember(&pool, &target, Binding {
                owner: owner.clone(), provider: provider.clone(), model: model.clone(), status: None,
                connection: Connection { id: saved.connection.id.clone(), stamp: saved.connection.stamp.clone() },
            }).await?;
        }
        if let Some(status) = saved.status {
            let connection = HeaderValue::from_str(&saved.connection.id)
                .map_err(|_| Failure(500, "Invalid video connection".into()))?;
            let mut response = terminal_response(&provider, &target, status);
            response.headers_mut().insert("x-9router-connection-id", connection);
            return Ok(response);
        }
        Job {
            provider,
            model,
            target,
            poll,
            account_stamp: saved.connection.stamp,
            body: Bytes::new(),
        }
    } else {
        let bytes = to_bytes(body, crate::api::media_upload_limit()).await.map_err(|e| {
            if std::error::Error::source(&e)
                .is_some_and(|s| s.is::<http_body_util::LengthLimitError>())
            {
                Failure(413, "Video body too large".into())
            } else {
                Failure(400, "Invalid video body".into())
            }
        })?;
        plan(
            &Catalog::load(&pool).await?,
            allow.as_deref(),
            &headers,
            target,
            bytes,
        )?
    };
    execute(&pool, &headers, pinned, &cfg, &mut job, &owner).await
}

fn route_policy(proxy: Option<&str>) -> crate::open_sse::lib::NetworkPolicy<'_> {
    crate::open_sse::lib::NetworkPolicy { proxy, ..Default::default() }
}

async fn video_proxy(pool: &SqlitePool, cfg: &Value, row: &Value, provider: &str) -> Result<Option<String>> {
    let extra = &row["providerSpecificData"];
    let selected = |v: &Value| !v.is_null() && v != "" && v != "__none__";
    let id = if selected(&extra["proxyPoolId"]) { &extra["proxyPoolId"] } else { &extra["connectionProxyPoolId"] };
    let blocked = || Failure(503, "Video proxy unavailable".into());
    if !selected(id) {
        let required = core::policy(cfg, row)?.proxy.is_some();
        let route = crate::lib::oauth::RefreshError::saved_proxy(pool, row, provider)
            .await.map_err(|_| blocked())?;
        if required && route.is_none() {
            return Err(blocked());
        }
        return Ok(route);
    }
    if row["provider"] != provider || !id.as_str().is_some_and(|s| !s.trim().is_empty())
        || (selected(&extra["connectionProxyPoolId"]) && extra["connectionProxyPoolId"] != *id)
    {
        return Err(blocked());
    }
    let url = crate::lib::oauth::RefreshError::saved_proxy(pool, row, provider)
        .await.map_err(|_| blocked())?.ok_or_else(blocked)?;
    Ok(Some(url))
}

async fn execute(
    pool: &SqlitePool,
    headers: &HeaderMap,
    pinned: Option<&str>,
    cfg: &Value,
    job: &mut Job,
    owner: &str,
) -> Result<Response> {
    if !job.poll && core::web::is_no_auth(&job.provider) {
        let cancel = tokio_util::sync::CancellationToken::new();
        let guard = cancel.clone().drop_guard();
        let outcome = core::web::execute(core::web::WebRequest {
            provider: &job.provider,
            action: &job.target,
            raw_body: &job.body,
            content_type: None,
            credentials: None,
            proxy: None,
            relay: None,
            no_proxy: None,
            cancel: Some(&cancel),
            browser: Some(core::web::browser_driver()),
        }).await;
        let _ = guard.disarm();
        return Ok(outcome?.response);
    }
    let mut skip = HashSet::new();
    let mut last = None;
    // Hard ceiling for the whole request, including every rotation after a pre-job rejection.
    let web_provider = core::web::supports(&job.provider);
    let total = if web_provider { core::web_deadline() } else { core::total_deadline() };
    let provider = &job.provider.clone();
    let model = &job.model.clone();
    loop {
        let mut excluded = skip.clone();
        if let Some(id) = pinned.filter(|_| skip.is_empty()) {
            let ids: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM providerConnections WHERE provider=? AND id<>? AND isActive=1",
            )
            .bind(provider)
            .bind(id)
            .fetch_all(pool)
            .await?;
            excluded.extend(ids);
        }
        let selection = auth::Selection::Chat {
            requested_model: model.as_str(),
            not_found_if_filtered: false,
        };
        let mut retry = None;
        let mut lock_status = None;
        let mut selected = auth::select_with_status(
            pool,
            provider,
            model,
            &excluded,
            cfg,
            &mut retry,
            selection,
            &mut lock_status,
        )
        .await;
        if !job.poll
            && !excluded.is_empty()
            && skip.is_empty()
            && matches!(selected, Err(Failure(503, _)))
        {
            selected = auth::select_with_status(
                pool,
                provider,
                model,
                &skip,
                cfg,
                &mut retry,
                selection,
                &mut lock_status,
            )
            .await;
        }
        let account = match selected {
            Ok(a) => a,
            Err(e) if matches!(e.0, 404 | 503) => {
                if job.poll || e.0 == 404 {
                    return Err(last.unwrap_or_else(|| {
                        Failure(400, format!("No credentials for provider: {provider}"))
                    }));
                }
                if let Some(until) = retry {
                    let (status, message) = match last {
                        Some(failure) => (failure.0, failure.1),
                        None => (lock_status.unwrap_or(e.0), e.1),
                    };
                    return Ok(unavailable_response(provider, model, status, message, until));
                }
                return Err(last.unwrap_or(e));
            }
            Err(e) => return Err(e),
        };
        if account.id.trim().is_empty() || (job.poll && pinned != Some(account.id.as_str())) {
            return Err(Failure(400, "Invalid video connection".into()));
        }
        let connection = HeaderValue::from_str(&account.id)
            .map_err(|_| Failure(500, "Invalid video connection".into()))?;
        let mut row = current_account(pool, job, &account.id, &account.data).await?;
        let mut proxy = video_proxy(pool, cfg, &row, provider).await?;
        let refresh = row["authType"] == "oauth" && (proxy.is_none()
            || crate::lib::oauth::RefreshError::saved_proxy(pool, &row, provider).await
                .is_ok_and(|route| route == proxy));
        if refresh {
            if let Some(new) = refresh_job_account(pool, job, owner, &row, false).await? {
                row = new;
            }
            row = current_account(pool, job, &account.id, &row).await?;
            proxy = video_proxy(pool, cfg, &row, provider).await?;
        }
        // Each account gets its own fetch window, while the request-wide ceiling still holds.
        let deadline = if web_provider { total } else { core::fetch_deadline().min(total) };
        let mut result = core::send(
            job, headers, &route_policy(proxy.as_deref()), &row, deadline, core::Attempt::Initial,
            current_account(pool, job, &account.id, &row),
        ).await;
        if refresh
            && matches!(result, Err(Failure(401 | 403, _)))
            && (proxy.is_none() || crate::lib::oauth::RefreshError::saved_proxy(pool, &row, provider).await
                .is_ok_and(|route| route == proxy))
            && tokio::time::Instant::now() < deadline
            && let Some(new) = refresh_job_account(pool, job, owner, &row, true).await?
        {
            row = current_account(pool, job, &account.id, &new).await?;
            proxy = video_proxy(pool, cfg, &row, provider).await?;
            result = core::send(
                job, headers, &route_policy(proxy.as_deref()), &row, deadline, core::Attempt::AfterRefresh,
                current_account(pool, job, &account.id, &row),
            ).await;
        }
        if let Ok((response, _)) = &mut result
            && let Some(rotated) = response
                .extensions_mut()
                .remove::<core::web::RotatedApiKey>()
                .map(|rotated| rotated.0)
            && row["apiKey"].as_str() != Some(rotated.as_str())
        {
            let patch = serde_json::json!({"apiKey": rotated});
            crate::db::update_provider_connection(pool, &account.id, &patch).await.ok();
            row["apiKey"] = serde_json::json!(rotated);
        }
        let account = auth::Account { data: row, ..account };
        match result {
            Ok((mut response, created)) => {
                let record = |model: String| Binding {
                    owner: owner.to_owned(),
                    provider: provider.clone(),
                    model,
                    connection: Connection {
                        id: account.id.clone(),
                        stamp: Some(account_stamp(&account.data)),
                    },
                    status: None,
                };
                if let Some((id, actual_model)) = created {
                    let binding = record(actual_model);
                    save_created(pool, &id, binding, &mut response).await?;
                }
                if auth::update_state(pool, &account, model, None)
                    .await
                    .is_err()
                {
                    tracing::warn!("Video account cleanup failed");
                }
                if job.poll {
                    current_account(pool, job, &account.id, &account.data).await?;
                    save_terminal(pool, &job.target, record(model.clone()), &mut response).await?;
                }
                response
                    .headers_mut()
                    .insert("x-9router-connection-id", connection);
                return Ok(response);
            }
            Err(e) if matches!(e.0, 401 | 403 | 429) => {
                let cooldown = if e.0 == 429 {
                    Cooldown::Backoff
                } else {
                    Cooldown::Fixed(AUTH_COOLDOWN)
                };
                auth::update_state(pool, &account, model, Some((cooldown, Some(e.0)))).await?;
                // The failed account's window may be spent; only the request-wide ceiling stops rotation.
                if job.poll || tokio::time::Instant::now() >= total {
                    return Err(e);
                }
                skip.insert(account.id);
                last = Some(e);
            }
            // A 5xx may have created a job: record the cooldown but never replay the POST.
            Err(e) if (500..=599).contains(&e.0) => {
                auth::update_state(
                    pool,
                    &account,
                    model,
                    Some((Cooldown::Fixed(TRANSIENT_COOLDOWN), Some(e.0))),
                )
                .await?;
                return Err(e);
            }
            Err(e) => return Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    #[tokio::test]
    async fn late_poll_respects_first_terminal_status_and_owner() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let record = || Binding {
            owner: "owner-a".into(),
            provider: DEFAULT_PROVIDER.into(),
            connection: "account-a".into(),
            model: "video-model".into(),
            status: None,
        };
        for (id, other) in [("expired", "cancelled"), ("cancelled", "expired")] {
            assert!(remember(&pool, id, record()).await.is_ok());
            let mut first = axum::Json(serde_json::json!({"status":id})).into_response();
            assert!(save_terminal(&pool, id, record(), &mut first).await.is_ok());
            for late in ["pending", "completed", other] {
                let mut response = axum::Json(serde_json::json!({
                    "status":late, "video":{"url":"https://example.invalid/stale"}
                })).into_response();
                response.headers_mut().insert(header::LOCATION, HeaderValue::from_static("/stale"));
                assert!(save_terminal(&pool, id, record(), &mut response).await.is_ok());
                assert!(!response.headers().contains_key(header::LOCATION));
                let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), serde_json::json!({
                    "request_id":id, "status":id, "error":{"message":"Video generation failed"}
                }));
            }
            let mut foreign = record();
            foreign.owner = "owner-b".into();
            let mut response = Body::from("stale bytes").into_response();
            assert!(matches!(save_terminal(&pool, id, foreign, &mut response).await, Err(Failure(403, _))));
            assert!(save_terminal(&pool, id, record(), &mut response).await.is_ok());
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["status"], id);
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn reopened_terminal_and_disabled_jobs_stop_before_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        sqlx::query("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('owner-a','synthetic-a',1,datetime('now'))")
            .execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES
             ('account-a','xai','apikey',1,'{}','',''),
             ('account-b','xai','apikey',1,'{}','','')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let record = || Binding {
            owner: "owner-a".into(),
            provider: DEFAULT_PROVIDER.into(),
            connection: "account-a".into(),
            model: "video-model".into(),
            status: None,
        };
        let cases = [
            ("expired", Some(Value::from("not_found"))),
            ("canceled", Some(Value::from(409))),
            ("cancelled", None),
        ];
        for (id, code) in cases.iter().map(|(id, code)| (*id, code.as_ref())).chain([("pending", None)]) {
            let mut data = serde_json::json!({
                "status":id, "video":{"url":"http://127.0.0.1/private"}
            });
            if let Some(code) = code {
                data["error"] = serde_json::json!({"code":code, "message":"discarded detail"});
            }
            let mut response = axum::Json(data).into_response();
            if id == "expired" {
                assert!(save_created(&pool, id, record(), &mut response).await.is_ok());
            } else {
                assert!(remember(&pool, id, record()).await.is_ok());
                assert!(save_terminal(&pool, id, record(), &mut response).await.is_ok());
            }
        }
        pool.close().await;
        let pool = crate::db::open(dir.path()).await.unwrap();
        let request = |id: &str| axum::http::Request::get(format!("/v1/videos/{id}"))
            .header(header::AUTHORIZATION, "Bearer synthetic-a")
            .body(Body::empty()).unwrap();
        for (id, code) in cases {
            let status = if id == "expired" { id } else { "cancelled" };
            let mut expected = serde_json::to_value(record()).unwrap();
            let mut error = serde_json::json!({"message":"Video generation failed"});
            expected["status"] = if let Some(code) = code {
                error["code"] = code.clone();
                serde_json::json!({"status":status, "code":code})
            } else {
                Value::from(status)
            };
            let stored: String = sqlx::query_scalar("SELECT value FROM kv WHERE scope='videoJobs' AND key=?")
                .bind(id).fetch_one(&pool).await.unwrap();
            assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), expected);
            for _ in 0..2 {
                let result = poll(State(pool.clone()), Path(id.into()), request(id)).await;
                let Ok(response) = result else { panic!("expected local terminal response") };
                assert_eq!(response.status(), StatusCode::OK);
                assert!(!response.headers().contains_key(header::LOCATION));
                let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), serde_json::json!({
                    "request_id":id, "status":status, "error":error
                }));
            }
        }
        sqlx::query("UPDATE providerConnections SET isActive=0 WHERE id='account-a'")
            .execute(&pool).await.unwrap();
        pool.close().await;
        let pool = crate::db::open(dir.path()).await.unwrap();
        for id in ["pending", "expired", "cancelled"] {
            let result = poll(State(pool.clone()), Path(id.into()), request(id)).await;
            assert!(matches!(result, Err(Failure(400, msg)) if msg == "No credentials for provider: xai"));
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn reopened_job_rejects_other_owner_before_account_selection() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        sqlx::query(
            "INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES
             ('owner-a','synthetic-a',1,datetime('now')),
             ('owner-b','synthetic-b',1,datetime('now'))",
        )
        .execute(&pool)
        .await
        .unwrap();
        let record = |owner: &str| Binding {
            owner: owner.into(),
            provider: DEFAULT_PROVIDER.into(),
            connection: "account-a".into(),
            model: "video-model".into(),
            status: None,
        };
        let id = "job-1";
        assert!(remember(&pool, id, record("owner-a")).await.is_ok());
        pool.close().await;

        let pool = crate::db::open(dir.path()).await.unwrap();
        assert!(matches!(
            remember(&pool, id, record("owner-b")).await,
            Err(Failure(403, _))
        ));
        assert!(matches!(binding(&pool, id).await, Ok(saved) if saved == record("owner-a")));

        // No provider accounts: only the owner should reach the missing-credentials error.
        for (key, expected) in [("synthetic-b", denied()), ("synthetic-a", Failure(
            400,
            format!("No credentials for provider: {DEFAULT_PROVIDER}"),
        ))] {
            let request = axum::http::Request::get(format!("/v1/videos/{id}"))
                .header(header::AUTHORIZATION, format!("Bearer {key}"))
                .header(CONNECTION, "account-a")
                .body(Body::empty())
                .unwrap();
            let result = poll(State(pool.clone()), Path(id.into()), request).await;
            assert!(matches!(result, Err(Failure(code, msg)) if code == expected.0 && msg == expected.1));
        }
        pool.close().await;
    }
}
