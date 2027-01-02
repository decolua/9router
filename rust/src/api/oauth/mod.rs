use crate::api::auto_options;
use crate::lib::oauth::{chatgpt, imports};
use crate::lib::oauth::kiro as social;
use crate::lib::{
    auth::{AuthState, SESSION_COOKIE},
    oauth::{Authorization, Callback, DeviceProvider, Exchange, FlowError, Provider, Sessions},
};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{FromRequest, Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use ring::digest::{SHA256, digest};
use serde_json::json;
use std::sync::Arc;

pub(super) fn router() -> Router<AuthState> {
    let social = Arc::new(social::Social::default());
    let sessions = Arc::new(Sessions::default());
    Router::new()
        .route("/callback/claude", post(callback_deposit))
        .route("/callback/local", post(callback_deposit))
        .route("/api/oauth/{provider}/{action}", auto_options!(get(start).post(exchange)))
        .route("/api/oauth/commandcode/auto-import", auto_options!(get(auto_import)))
        .route("/api/oauth/cursor/auto-import", auto_options!(get(auto_import)))
        .route("/api/oauth/kiro/auto-import", auto_options!(get(auto_import)))
        .route("/api/oauth/xiaomi-mimo/auto-import", auto_options!(get(auto_import)))
        .route("/api/oauth/zed/auto-import", auto_options!(get(auto_import)))
        .route("/api/oauth/cursor/import", auto_options!(get(cursor_import_instructions).post(cursor)))
        .route("/api/oauth/zed/import", auto_options!(post(zed)))
        .route("/api/oauth/kiro/api-key", auto_options!(post(kiro)))
        .route("/api/oauth/kiro/import", auto_options!(post(kiro_import)))
        .route("/api/oauth/kiro/import-cli-proxy", auto_options!(post({
            async fn import_external(
                State(auth): State<AuthState>,
                peer: Option<Extension<crate::proxy::Peer>>,
                headers: HeaderMap,
                body: Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
            ) -> Result<Response, Response> {
                require_local_admin(&auth, &headers, peer.map(|Extension(p)| p))?;
                let Json(input) = body.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
                let data = social::import_external(&auth.pool, input).await.map_err(import_error)?;
                Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
            }
            import_external
        })))
        .route("/api/oauth/kiro/social-authorize", auto_options!(get(social_authorize)))
        .route("/api/oauth/kiro/social-exchange", auto_options!(post(social_exchange)))
        .layer(Extension(social.clone()))
        .route("/api/oauth/xiaomi-mimo/login/start",auto_options!(post(mimo_start)))
        .route("/api/oauth/xiaomi-mimo/login/status",auto_options!(get(mimo_status)))
        .route("/api/oauth/xiaomi-mimo/login/authorize",auto_options!(get(mimo_open)))
        .route("/api/oauth/xiaomi-mimo/api-key", auto_options!(post(mimo)))
        .route("/api/oauth/xai/manual-code", auto_options!(get(unknown_action).post(manual_code)))
        .route(
            "/api/oauth/grok-cli/bulk-import",
            auto_options!(post(grok_bulk)).layer::<_, std::convert::Infallible>(axum::extract::DefaultBodyLimit::max(BULK_IMPORT_BYTES)).layer(Extension(Arc::new(imports::GrokImports::default()))),
        )
        .layer(Extension(Arc::new(MimoFlows::default())))
        .layer(Extension(sessions.clone()))
        .layer(axum::middleware::from_fn(move |request: Request, next: axum::middleware::Next| {
            sessions.maintain(&social);
            async move { next.run(request).await }
        }))
}

async fn unknown_action(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    BoundSession::bind(&sessions, &auth, &headers)?;
    Err(error(StatusCode::BAD_REQUEST, "Unknown action"))
}

const IMPORT_PREFIX: &str = "router9-local-import:";
const IMPORT_LIMIT: usize = 256 * 1024;
#[derive(Clone, Default)]
pub(super) struct LocalImports(
    Arc<tokio::sync::Mutex<std::collections::HashMap<String, LocalGrant>>>,
);
struct LocalGrant {
    owner: [u8; 32],
    provider: String,
    expires: tokio::time::Instant,
    fingerprint: [u8; 32],
}
fn local_owner(
    auth: &AuthState,
    headers: &HeaderMap,
    peer: crate::proxy::Peer,
) -> Option<[u8; 32]> {
    if !peer.local
        || peer.via_proxy
        || !peer.socket?.is_loopback()
        || !same_origin(headers)
        || crate::proxy::header(headers, "sec-fetch-site") != Some("same-origin")
    {
        return None;
    }
    auth.session(headers)?;
    let token = crate::proxy::header(headers, "cookie")?
        .split(';')
        .filter_map(|v| v.trim().split_once('='))
        .find(|(k, _)| *k == SESSION_COOKIE)?
        .1;
    digest(&SHA256, token.as_bytes()).as_ref().try_into().ok()
}
fn import_field(provider: &str) -> Option<&'static str> {
    match provider {
        "cursor" | "zed" => Some("accessToken"),
        "commandcode" | "xiaomi-mimo" => Some("apiKey"),
        "kiro" => Some("refreshToken"),
        _ => None,
    }
}
async fn approved_input(provider: &str) -> Result<Option<(serde_json::Value, [u8; 32], String)>, ()> {
    if let Some((data, hash, source)) = approved_file(provider).await? {
        return Ok(Some((data, hash, source)));
    }
    // Without an operator export, read the locally signed-in app account.
    if provider == "cursor" {
        let Some(data) = crate::lib::oauth::cursor_local::read().await? else { return Ok(None) };
        let hash = digest(&SHA256, data.to_string().as_bytes());
        return Ok(Some((data, hash.as_ref().try_into().map_err(|_| ())?, "Cursor IDE".to_owned())));
    }
    let found = match provider {
        "commandcode" => crate::lib::oauth::local_accounts::commandcode().await,
        "xiaomi-mimo" => crate::lib::oauth::local_accounts::xiaomi_mimo().await,
        "kiro" => crate::lib::oauth::local_accounts::kiro().await,
        "zed" => crate::lib::oauth::local_accounts::zed().await,
        _ => None,
    };
    let Some((data, source)) = found else { return Ok(None) };
    let field = import_field(provider).ok_or(())?;
    let value = data[field].as_str().ok_or(())?;
    if value.trim().is_empty() || value.starts_with(IMPORT_PREFIX) || value.contains(char::is_control) {
        return Err(());
    }
    match provider {
        "commandcode" => {
            if !data["proxyPoolId"].is_null() && !data["proxyPoolId"].is_string() { return Err(()); }
        }
        "zed" => {
            if data["userId"].is_null() { return Err(()); }
            serde_json::from_value::<imports::Zed>(data.clone()).map_err(|_| ())?;
        }
        "kiro" => { serde_json::from_value::<imports::KiroImport>(data.clone()).map_err(|_| ())?; }
        "xiaomi-mimo" => { serde_json::from_value::<imports::Mimo>(data.clone()).map_err(|_| ())?; }
        _ => return Err(()),
    }
    let hash = digest(&SHA256, data.to_string().as_bytes());
    Ok(Some((data, hash.as_ref().try_into().map_err(|_| ())?, source)))
}

async fn approved_file(provider: &str) -> Result<Option<(serde_json::Value, [u8; 32], String)>, ()> {
    let field = import_field(provider).ok_or(())?;
    let Some(configured) = std::env::var_os("ROUTER9_IMPORT_DIR") else { return Ok(None); };
    let root = std::path::PathBuf::from(configured);
    let path = root.join(format!("{provider}.router9.json"));
    let provider = provider.to_owned();
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        if !root.is_absolute() { return Err(()); }
        let dir = root.symlink_metadata().map_err(|_| ())?;
        if !dir.is_dir() { return Err(()); }
        let before = match path.symlink_metadata() {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        };
        if !crate::open_sse::lib::canonical_local_path(&path) { return Err(()); }
        if !dir.is_dir() || !before.is_file() || before.len() > IMPORT_LIMIT as u64 {
            return Err(());
        }
        let f = std::fs::File::open(&path).map_err(|_| ())?;
        let meta = f.metadata().map_err(|_| ())?;
        if !meta.is_file() {
            return Err(());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            unsafe extern "C" {
                fn geteuid() -> u32;
            }
            let uid = unsafe { geteuid() };
            if dir.uid() != uid
                || dir.mode() & 0o077 != 0
                || meta.uid() != uid
                || meta.mode() & 0o077 != 0
                || meta.nlink() != 1
                || meta.ino() != before.ino()
                || meta.dev() != before.dev()
            {
                return Err(());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if (meta.file_attributes() | dir.file_attributes()) & 0x400 != 0
                || !crate::open_sse::lib::canonical_local_path(&path)
            {
                return Err(());
            }
        }
        let mut bytes = Vec::new();
        f.take(IMPORT_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ())?;
        if bytes.len() > IMPORT_LIMIT {
            return Err(());
        }
        let data: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        // Reject unusable local exports before issuing a browser ticket.
        match provider.as_str() {
            "cursor" => {
                if !data["machineId"].as_str().is_some_and(imports::valid_cursor_machine) { return Err(()); }
                serde_json::from_value::<imports::Cursor>(data.clone()).map_err(|_| ())?;
            }
            "zed" => {
                if data["userId"].is_null() { return Err(()); }
                serde_json::from_value::<imports::Zed>(data.clone()).map_err(|_| ())?;
            }
            "kiro" => { serde_json::from_value::<imports::KiroImport>(data.clone()).map_err(|_| ())?; }
            "xiaomi-mimo" => { serde_json::from_value::<imports::Mimo>(data.clone()).map_err(|_| ())?; }
            "commandcode" => {
                if !data["proxyPoolId"].is_null() && !data["proxyPoolId"].is_string() { return Err(()); }
            }
            _ => return Err(()),
        }
        let value = data[field].as_str().ok_or(())?;
        if value.trim().is_empty()
            || value.starts_with(IMPORT_PREFIX)
            || value.contains(char::is_control)
        {
            return Err(());
        }
        Ok(Some((data, digest(&SHA256, &bytes).as_ref().try_into().map_err(|_| ())?, format!("{provider}.router9.json"))))
    })
    .await
    .map_err(|_| ())?
}
fn missing_import_message(provider: &str) -> String {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(std::path::PathBuf::from)
        .unwrap_or_default();
    match provider {
        "cursor" => format!(
            "Cursor database not found. Checked locations:\n{}\n\nMake sure Cursor IDE is installed and opened at least once.",
            home.join("Library/Application Support/Cursor/User/globalStorage/state.vscdb").display()
        ),
        "kiro" => "Kiro token not found in AWS SSO cache. Please login to Kiro IDE first.".into(),
        "xiaomi-mimo" => format!(
            "Xiaomi MiMo Desktop auth file not found. Checked:\n{}\n\nMake sure Xiaomi MiMo Desktop is installed and you are signed in.",
            home.join(".local/share/mimocode/auth.json").display()
        ),
        "commandcode" => format!(
            "Command Code auth file not found. Checked:\n{}\n\nRun 'commandcode login' in your terminal first.",
            home.join(".commandcode/auth.json").display()
        ),
        "zed" => "Zed IDE session not found in the system keyring. Sign in to Zed, then retry.".into(),
        _ => "No approved local import available".into(),
    }
}

async fn auto_import(
    State(auth): State<AuthState>,
    Extension(local): Extension<LocalImports>,
    peer: Option<Extension<crate::proxy::Peer>>,
    uri: axum::http::Uri,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let provider = uri
        .path()
        .split('/')
        .nth(3)
        .ok_or_else(|| failure(FlowError::Invalid))?;
    // kiro/auto-import is always-local (LX, gated upstream by the dashboard proxy guard);
    // the other auto-import providers only need a signed-in session plus the usual
    // same-origin/local-peer checks, same as the rest of the OAuth import routes.
    let owner = if provider == "kiro" {
        peer.and_then(|p| local_owner(&auth, &headers, p.0))
            .ok_or_else(|| error(StatusCode::FORBIDDEN, "Local sign-in required"))?
    } else {
        auth.session(&headers)
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Unauthorized"))?;
        peer.and_then(|p| local_owner(&auth, &headers, p.0))
            .ok_or_else(|| error(StatusCode::FORBIDDEN, "Local administrator session required"))?
    };
    let field = import_field(provider).ok_or_else(|| failure(FlowError::Invalid))?;
    let (input, fingerprint, source) = match approved_input(provider).await {
        Ok(Some(entry)) => entry,
        Ok(None) => return Ok(([(CACHE_CONTROL, "no-store")], Json(json!({"found":false,"error":missing_import_message(provider)}))).into_response()),
        Err(()) => return Err((StatusCode::SERVICE_UNAVAILABLE, [(CACHE_CONTROL, "no-store")],
            Json(json!({"found":false,"error":"Cannot read or validate the approved local import"}))).into_response()),
    };
    let mut entries = local.0.lock().await;
    let now = tokio::time::Instant::now();
    entries.retain(|_, v| v.expires > now);
    if entries.len() >= 64 {
        return Err(failure(FlowError::Unavailable));
    }
    let ticket = format!("{IMPORT_PREFIX}{}", uuid::Uuid::new_v4());
    let mut reply = json!({"found":true, "source": source});
    reply[field] = json!(ticket);
    let label = match provider {
        "cursor" => "machineId",
        "zed" | "commandcode" => "userId",
        "xiaomi-mimo" => "uid",
        _ => "",
    };
    if !label.is_empty() && !input[label].is_null() {
        let id = &input[label];
        if !id.is_u64()
            && !id.as_str().is_some_and(|v| {
                v.len() <= 128
                    && !v.is_empty()
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    && id != &input[field]
            })
        {
            return Err(failure(FlowError::Invalid));
        }
        reply[label] = id.clone();
    }
    let extra: &[&str] = match provider {
        "zed" => &["systemId"],
        "commandcode" => &["userName", "keyName", "authenticatedAt"],
        "xiaomi-mimo" => &["baseUrl", "mimoUserId", "mimoCUserId"],
        "kiro" => &["clientId", "region", "authMethod", "profileArn"],
        _ => &[],
    };
    for key in extra {
        if !input[*key].is_null() {
            reply[*key] = input[*key].clone();
        }
    }
    entries.insert(
        ticket,
        LocalGrant {
            owner,
            provider: provider.to_owned(),
            expires: now + DESKTOP_TTL,
            fingerprint,
        },
    );
    Ok(([(CACHE_CONTROL, "no-store")], Json(reply)).into_response())
}
pub(super) async fn resolve_import(
    State(auth): State<AuthState>,
    Extension(local): Extension<LocalImports>,
    request: Request,
    next: axum::middleware::Next,
) -> Response {
    if request.method() != axum::http::Method::POST {
        return next.run(request).await;
    }
    let path = request.uri().path();
    let provider = match path {
        "/api/oauth/cursor/import" => "cursor",
        "/api/oauth/zed/import" => "zed",
        "/api/oauth/kiro/import" => "kiro",
        "/api/oauth/xiaomi-mimo/api-key" => "xiaomi-mimo",
        "/api/providers" | "/api/providers/validate" => "commandcode",
        _ => return next.run(request).await,
    };
    let validate = path == "/api/providers/validate";
    let (mut parts, body) = request.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 2 * 1024 * 1024).await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    };
    let mut data = serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default();
    let Some(field) = import_field(provider) else {
        return failure(FlowError::Invalid);
    };
    let Some(ticket) = data[field]
        .as_str()
        .filter(|t| t.starts_with(IMPORT_PREFIX))
    else {
        return next.run(Request::from_parts(parts, bytes.into())).await;
    };
    let denied = || error(StatusCode::FORBIDDEN, "Import authorization expired");
    let Some(owner) = parts
        .extensions
        .get::<crate::proxy::Peer>()
        .and_then(|p| local_owner(&auth, &parts.headers, *p))
    else {
        return denied();
    };
    if provider == "commandcode"
        && (data["provider"] != provider
            || !data["id"].is_null()
            || data["providerSpecificData"]
                .as_object()
                .is_some_and(|d| !d.is_empty()))
    {
        return denied();
    }
    let fingerprint = {
        let mut entries = local.0.lock().await;
        let Some(g) = entries.get(ticket).filter(|g| {
            g.owner == owner && g.provider == provider && g.expires > tokio::time::Instant::now()
        }) else {
            return denied();
        };
        let hash = g.fingerprint;
        if !validate {
            entries.remove(ticket);
        }
        hash
    };
    let Ok(Some((approved, hash, _source))) = approved_input(provider).await else {
        return denied();
    };
    if hash != fingerprint {
        return denied();
    }
    // Decrypt only once the user actually saves, so the keychain prompts once.
    let approved = if provider == "cursor" {
        let Ok(revealed) = crate::lib::oauth::cursor_local::reveal(approved).await else {
            return denied();
        };
        revealed
    } else {
        approved
    };
    if provider == "commandcode" {
        let Some(key) = approved[field].as_str().filter(|s| !s.is_empty()) else {
            return denied();
        };
        let name = data["name"]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("CommandCode CLI");
        let mut resolved = json!({"provider":"commandcode","apiKey":key,"name":name});
        if !validate {
            if let Some(priority) = data.get("priority") {
                if !priority.is_number() && !priority.is_null() { return failure(FlowError::Invalid); }
                resolved["priority"] = priority.clone();
            }
            // A browser ticket cannot authorize routing an imported credential through a new proxy.
            if !data["proxyPoolId"].is_null() && data["proxyPoolId"] != "__none__" && data["proxyPoolId"] != "" {
                if approved["proxyPoolId"] != data["proxyPoolId"] || !data["proxyPoolId"].is_string() {
                    return denied();
                }
                resolved["proxyPoolId"] = data["proxyPoolId"].clone();
            } else if approved["proxyPoolId"].as_str().is_some_and(|id| !matches!(id, "" | "__none__")) {
                return denied();
            }
        } else if approved["proxyPoolId"].as_str().is_some_and(|id| !matches!(id, "" | "__none__")) {
            return ([(CACHE_CONTROL, "no-store")], Json(json!({
                "valid":false, "unverified":true, "error":"Provider validation not supported"
            }))).into_response();
        }
        data = resolved;
    } else {
        data = approved;
    }
    let Ok(encoded) = serde_json::to_vec(&data) else {
        return failure(FlowError::Invalid);
    };
    parts.headers.remove("content-length");
    next.run(Request::from_parts(parts, encoded.into())).await
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ManualCode {
    code: Option<String>,
    state: Option<String>,
}

const INVALID_BODY: &str = "Invalid or empty request body";

async fn action_body(request: Request) -> Result<Bytes, ()> {
    let bytes = Bytes::from_request(request, &()).await.map_err(|_| ())?;
    // Check syntax before dispatch without collapsing duplicate fields in typed inputs.
    serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|_| ())?;
    Ok(bytes)
}

async fn manual_code(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
    request: Request,
) -> Result<Response, Response> {
    let session = BoundSession::bind(&sessions, &auth, &headers)?;
    let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
    let input: ManualCode = serde_json::from_slice(&body)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
    let expired = || error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "xAI OAuth session not found; restart the login flow and paste the code again",
    );
    let state = input.state.as_deref().unwrap_or_default().trim();
    if state.is_empty() || !sessions.pending(session.owner, Provider::Xai, state).map_err(failure)? {
        return Err(expired());
    }
    let code = input.code.as_deref().unwrap_or_default().trim();
    if code.is_empty() {
        return Err(error(StatusCode::INTERNAL_SERVER_ERROR, "Missing xAI authorization code"));
    }
    if !code.bytes().all(|b| b.is_ascii_graphic() && b != b'#') {
        return Err(failure(FlowError::Invalid));
    }
    let callback = serde_json::from_value(json!({"code":code,"state":state}))
        .map_err(|_| failure(FlowError::Invalid))?;
    // Consume the same server-held verifier and redirect as the loopback callback.
    let attempt = session.callback(Provider::Xai, callback).map_err(|response| {
        if response.status() == StatusCode::BAD_REQUEST { expired() } else { response }
    })?;
    let connection = attempt.complete(&auth.pool).await.map_err(failure)?;
    Ok((
        [(CACHE_CONTROL, "no-store")],
        Json(json!({"success":true,"connection":connection})),
    ).into_response())
}

async fn social_authorize(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(social): Extension<Arc<social::Social>>,
    headers: HeaderMap,
    query: Result<Query<social::Authorize>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, Response> {
    let session = BoundSession::bind(&sessions, &auth, &headers)?;
    let Query(input) = query.map_err(|_| {
        error(
            StatusCode::BAD_REQUEST,
            "Invalid provider. Use 'google' or 'github'",
        )
    })?;
    let data = social.authorize(session.owner, input).map_err(failure)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SocialInput {
    code: Option<String>,
    code_verifier: Option<String>,
    provider: Option<serde_json::Value>,
    state: Option<String>,
}

async fn social_exchange(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(social): Extension<Arc<social::Social>>,
    headers: HeaderMap,
    body: Result<Json<SocialInput>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, Response> {
    let session = BoundSession::bind(&sessions, &auth, &headers)?;
    let Json(input) = body.map_err(|_| failure(FlowError::Invalid))?;
    if input.code.as_deref().is_none_or(str::is_empty)
        || input.code_verifier.as_deref().is_none_or(str::is_empty)
    {
        return Err(error(StatusCode::BAD_REQUEST, "Missing required fields"));
    }
    if !matches!(
        input.provider.as_ref().and_then(serde_json::Value::as_str),
        Some("google" | "github")
    ) {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid provider"));
    }
    let input = serde_json::from_value(json!({
        "code": input.code,
        "codeVerifier": input.code_verifier,
        "provider": input.provider,
        "state": input.state,
    }))
    .map_err(|_| failure(FlowError::Invalid))?;
    let data = social
        .exchange(&auth.pool, session.owner, input)
        .await
        .map_err(failure)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

async fn cursor_import_instructions(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    BoundSession::bind(&sessions, &auth, &headers)?;
    let data = json!({
        "provider": "cursor",
        "method": "import_token",
        "instructions": {
            "title": "Manual Cursor token import",
            "steps": [
                "Use only your own Cursor account and a trusted dashboard that supports manual import.",
                "Enter your access token and matching machine ID in the fields below.",
                "This endpoint provides instructions only. Do not send credentials to it."
            ],
            "alternativeMethod": []
        },
        "requiredFields": [
            {
                "name": "accessToken",
                "label": "Access Token",
                "description": "Your Cursor access token",
                "type": "textarea"
            },
            {
                "name": "machineId",
                "label": "Machine ID",
                "description": "The machine ID associated with your Cursor token",
                "type": "text"
            }
        ]
    });
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

macro_rules! import_handler {
    ($handler:ident, $input:ty) => {
        async fn $handler(
            State(auth): State<AuthState>,
            Extension(sessions): Extension<Arc<Sessions>>,
            headers: HeaderMap,
            body: Result<Json<$input>, axum::extract::rejection::JsonRejection>,
        ) -> Result<Response, Response> {
            BoundSession::bind(&sessions, &auth, &headers)?;
            let Json(input) =
                body.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
            let data = imports::$handler(&auth.pool, input)
                .await
                .map_err(import_error)?;
            Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
        }
    };
}

pub(super) const BULK_IMPORT_BYTES: usize = 32 * 1024 * 1024;

pub(super) async fn bulk_payload(request: Request) -> Result<serde_json::Value, Response> {
    match Json::<serde_json::Value>::from_request(request, &()).await {
        Ok(Json(input)) => Ok(input),
        Err(err) if err.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(error(StatusCode::PAYLOAD_TOO_LARGE, "Request too large"))
        }
        Err(_) => Err(error(StatusCode::BAD_REQUEST, "Invalid request body")),
    }
}

async fn grok_bulk(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(imports): Extension<Arc<imports::GrokImports>>,
    request: Request,
) -> Result<Response, Response> {
    BoundSession::bind(&sessions, &auth, request.headers())?;
    let input = bulk_payload(request).await?;
    let data = imports::grok_bulk(&auth.pool, input, &imports).await.map_err(import_error)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

import_handler!(cursor, imports::Cursor);
import_handler!(zed, imports::Zed);

// Kiro's refresh-token imports hand us a live, reusable credential (unlike the
// other M-tier imports), so unlike import_handler! they require a bound LOCAL
// admin session, not just any signed-in session reachable cross-network.
fn require_local_admin(
    auth: &AuthState,
    headers: &HeaderMap,
    peer: Option<crate::proxy::Peer>,
) -> Result<(), Response> {
    auth.session(headers)
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Unauthorized"))?;
    let denied = || error(StatusCode::FORBIDDEN, "Local administrator session required");
    let peer = peer.ok_or_else(denied)?;
    if !peer.local || peer.via_proxy {
        return Err(denied());
    }
    if let Some(origin) = headers.get("origin") {
        let host = crate::proxy::header(headers, "host");
        if host.is_none()
            || origin.to_str().ok().and_then(|s| s.split_once("://")).map(|(_, a)| a) != host
        {
            return Err(denied());
        }
    }
    Ok(())
}

async fn kiro(
    State(auth): State<AuthState>,
    peer: Option<Extension<crate::proxy::Peer>>,
    headers: HeaderMap,
    body: Result<Json<imports::Kiro>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, Response> {
    require_local_admin(&auth, &headers, peer.map(|Extension(p)| p))?;
    let Json(input) = body.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
    let data = imports::kiro(&auth.pool, input).await.map_err(import_error)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

async fn kiro_import(
    State(auth): State<AuthState>,
    peer: Option<Extension<crate::proxy::Peer>>,
    headers: HeaderMap,
    body: Result<Json<imports::KiroImport>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, Response> {
    require_local_admin(&auth, &headers, peer.map(|Extension(p)| p))?;
    let Json(input) = body.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
    let data = imports::kiro_import(&auth.pool, input).await.map_err(import_error)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}
fn mimo_owner(
    auth: &AuthState,
    sessions: &Sessions,
    headers: &HeaderMap,
    peer: crate::proxy::Peer,
) -> Result<[u8; 32], Response> {
    if !peer.local
        || peer.via_proxy
        || !peer.socket.is_some_and(|ip| ip.is_loopback())
        || crate::proxy::header(headers, "sec-fetch-site") != Some("same-origin")
    {
        return Err(error(StatusCode::FORBIDDEN, "Direct local access required"));
    }
    Ok(BoundSession::bind(sessions, auth, headers)?.owner)
}
async fn mimo_start(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(flows): Extension<Arc<MimoFlows>>,
    Extension(peer): Extension<crate::proxy::Peer>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Response, Response> {
    let owner = mimo_owner(&auth, &sessions, &headers, peer)?;
    let region = body["region"].as_str().unwrap_or("cn");
    if !matches!(region, "cn" | "sgp" | "ams" | "ru" | "in") {
        return Err(failure(FlowError::Invalid));
    }
    let data = flows.begin(owner, None, false, Some(region)).await.map_err(failure)?;
    let state = data["state"].as_str().ok_or_else(|| failure(FlowError::Invalid))?;
    Ok(([(CACHE_CONTROL,"no-store")],Json(json!({"state":state,"pageUrl":format!("/api/oauth/xiaomi-mimo/login/authorize?state={state}")}))).into_response())
}
async fn mimo_open(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(flows): Extension<Arc<MimoFlows>>,
    Extension(peer): Extension<crate::proxy::Peer>,
    headers: HeaderMap,
    Query(q): Query<MimoState>,
) -> Result<Response, Response> {
    let owner = mimo_owner(&auth, &sessions, &headers, peer)?;
    let active = flows.0.lock().await;
    let (_, url, _) = active
        .get(&owner)
        .filter(|a| {
            a.expires > tokio::time::Instant::now()
                && Some(&a.state) == q.state.as_ref()
                && a.result.is_none()
        })
        .and_then(|a| a.browser.as_ref())
        .ok_or_else(|| failure(FlowError::Invalid))?;
    Ok((
        [
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("cross-origin-opener-policy", "same-origin"),
        ],
        axum::response::Redirect::to(url),
    )
        .into_response())
}
async fn mimo_status(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(flows): Extension<Arc<MimoFlows>>,
    Extension(peer): Extension<crate::proxy::Peer>,
    headers: HeaderMap,
    Query(q): Query<MimoState>,
) -> Result<Response, Response> {
    let owner = mimo_owner(&auth, &sessions, &headers, peer)?;
    let mut active = flows.0.lock().await;
    let attempt = active
        .get(&owner)
        .filter(|a| a.expires > tokio::time::Instant::now() && Some(&a.state) == q.state.as_ref())
        .ok_or_else(|| failure(FlowError::Invalid))?;
    let (region, _, ticket) = attempt
        .browser
        .as_ref()
        .ok_or_else(|| failure(FlowError::Invalid))?;
    let data = match attempt.result.as_ref() {
        None => json!({"status":"pending"}),
        Some(Ok(_)) => {
            json!({"status":"done","region":region,"passToken":format!("local:{ticket}")})
        }
        Some(Err(_)) => {
            active.remove(&owner);
            json!({"status":"error"})
        }
    };
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}
async fn mimo(
    State(auth): State<AuthState>,
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(flows): Extension<Arc<MimoFlows>>,
    peer: Option<Extension<crate::proxy::Peer>>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Response, Response> {
    require_local_admin(&auth, &headers, peer.as_ref().map(|Extension(p)| *p))?;
    let data = if let Some(ticket) = body["mimoPassToken"]
        .as_str()
        .and_then(|v| v.strip_prefix("local:"))
    {
        let owner = mimo_owner(
            &auth,
            &sessions,
            &headers,
            peer.ok_or_else(|| failure(FlowError::Invalid))?.0,
        )?;
        let mut active = flows.0.lock().await;
        let a = active
            .get_mut(&owner)
            .filter(|a| {
                a.expires > tokio::time::Instant::now()
                    && a.browser.as_ref().is_some_and(|(region, _, nonce)| {
                        body["region"] == region.as_str() && ticket == nonce
                    })
                    && matches!(a.result.as_ref(), Some(Ok(_)))
            })
            .ok_or_else(|| failure(FlowError::Invalid))?;
        let credentials = a
            .result
            .take()
            .and_then(Result::ok)
            .ok_or_else(|| failure(FlowError::Invalid))?;
        active.remove(&owner);
        drop(active);
        imports::mimo_authorized(
            &auth.pool,
            credentials.with_region(
                body["region"]
                    .as_str()
                    .ok_or_else(|| failure(FlowError::Invalid))?,
            ),
        )
        .await
        .map_err(import_error)?
    } else {
        let input = serde_json::from_value(body)
            .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request body"))?;
        imports::mimo(&auth.pool, input)
            .await
            .map_err(import_error)?
    };
    Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

fn import_error(err: imports::Error) -> Response {
    match err {
        imports::Error::Bad(message) => error(StatusCode::BAD_REQUEST, message),
        imports::Error::Rejected(message) => error(StatusCode::UNAUTHORIZED, message),
        imports::Error::Rotation(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(CACHE_CONTROL, "no-store")],
            Json(json!({"success":false,"retryable":false,"error":message})),
        ).into_response(),
        imports::Error::Flow(err) => failure(err),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ListenQuery {
    app_port: Option<std::num::NonZeroU16>,
    state: Option<String>,
    redirect_uri: Option<String>,
}

#[derive(serde::Deserialize)]
struct ReturnQuery {
    state: String,
    client_id: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

fn callback_cookie(headers: &HeaderMap) -> Result<HeaderMap, Response> {
    let mut cookie = HeaderMap::new();
    let pair = headers.get_all("cookie").iter().filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';')).map(str::trim)
        .find(|s| s.split_once('=').is_some_and(|(k, _)| k == SESSION_COOKIE))
        .ok_or_else(|| failure(FlowError::Invalid))?;
    let mut value = axum::http::HeaderValue::from_str(pair).map_err(|_| failure(FlowError::Invalid))?;
    value.set_sensitive(true);
    cookie.insert("cookie", value);
    Ok(cookie)
}

fn serve_callback(
    listener: crate::lib::oauth::Loopback,
    sessions: Arc<Sessions>,
    auth: AuthState,
    cookie: HeaderMap,
    provider: Option<Provider>,
    state: String,
    owner: [u8; 32],
) {
    let crate::lib::oauth::Loopback { socket, host, path, expires, stop } = listener;
    let alternate = match provider {
        Some(Provider::Codex | Provider::Plan) => "/callback",
        Some(Provider::Xai) => "/auth/callback",
        _ => path,
    };
    let fixed = provider.filter(|p| matches!(p, Provider::Codex | Provider::Xai));
    let cleanup = fixed.map(|p| (sessions.clone(), state.clone(), p));
    let active = stop.clone();
    let handler = get(move |method: axum::http::Method,
        uri: axum::http::Uri, headers: HeaderMap| async move {
        let security = [
            ("cache-control", "no-store"), ("referrer-policy", "no-referrer"),
            ("content-security-policy", "default-src 'none'; frame-ancestors 'none'"),
            ("connection", "close"),
        ];
        let invalid = (StatusCode::BAD_REQUEST, security, "Invalid callback");
        if method != axum::http::Method::GET || uri.authority().is_some()
            || (uri.path() != path && uri.path() != alternate)
            || active.is_cancelled()
            || (matches!(provider, None | Some(Provider::Plan)) && headers.contains_key("origin")
                && (headers.get_all("origin").iter().count() != 1
                    || headers.get("origin").and_then(|v| v.to_str().ok())
                        != Some(format!("http://{host}").as_str())))
            || headers.get_all("host").iter().count() != 1
            || headers.get("host").and_then(|v| v.to_str().ok()) != Some(host.as_str())
        {
            return invalid.into_response();
        }
        let Ok(Query(input)) = Query::<ReturnQuery>::try_from_uri(&uri) else {
            return invalid.into_response();
        };
        if input.state != state || input.code.is_some() == input.error.is_some()
            || input.error.as_deref().is_some_and(str::is_empty)
            || input.code.as_deref().is_some_and(|s| !s.bytes().all(|b| b.is_ascii_graphic()))
        {
            return invalid.into_response();
        }
        if auth.session(&cookie).is_none() {
            let stopped = match provider {
                None => sessions.chatgpt_stop(owner, Some(&state)),
                Some(Provider::Plan) => sessions.stop_plan(owner, Some(&state)),
                Some(p) => sessions.stop_listener(owner, p, &state),
            };
            if stopped.is_err() { active.cancel(); }
            return invalid.into_response();
        }
        if let Some(provider) = provider {
            if sessions.receive(owner, provider, &state, input.code, input.error.is_some(), auth.pool.clone()).is_err() {
                return invalid.into_response();
            }
        } else {
            let outcome = sessions.chatgpt_finish(&auth.pool, owner, &state, input.code.as_deref(),
                input.client_id.as_deref(), None, || auth.session(&cookie).is_some()).await;
            if matches!(outcome, Err(FlowError::Invalid | FlowError::Redirect)) { return invalid.into_response(); }
            if let Ok(data) = outcome && let Some(url) = data["retryAuthUrl"].as_str() {
                if !url.starts_with("https://auth.openai.com/") { return invalid.into_response(); }
                let Ok(location) = axum::http::HeaderValue::from_str(url) else { return invalid.into_response() };
                return (StatusCode::FOUND, security, [(axum::http::header::LOCATION, location)]).into_response();
            }
        }
        let message = if input.error.is_some() {
            "Authorization was not completed. Return to the dashboard."
        } else {
            "Return to the dashboard to see the sign-in result."
        };
        (StatusCode::OK, security, message).into_response()
    });
    let mut app = Router::new().route(path, handler.clone());
    if alternate != path { app = app.route(alternate, handler); }
    tokio::spawn(async move {
        let shutdown = stop.clone();
        let server = axum::serve(socket, app).with_graceful_shutdown(async move {
            tokio::select! {
                _ = shutdown.cancelled() => {},
                _ = tokio::time::sleep_until(expires.into()) => {
                    shutdown.cancel();
                    if let Some((sessions, state, provider)) = cleanup {
                        if sessions.stop_listener(owner, provider, &state).is_err() {
                            tracing::warn!("Failed to clear expired OAuth callback");
                        }
                    }
                }
            }
        });
        if server.await.is_err() {
            stop.cancel();
            tracing::warn!("OAuth callback listener stopped unexpectedly");
        }
    });
}

fn validate_device_poll(device: Option<DeviceProvider>, body: &[u8]) -> Result<(), Response> {
    let needs_verifier = matches!(
        device,
        Some(DeviceProvider::Qoder(_) | DeviceProvider::GrokCli | DeviceProvider::Muse)
    );
    let input: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| poll_error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
    let missing = |name: &str| input[name].as_str().is_none_or(str::is_empty);
    if missing("deviceCode") {
        return Err(poll_error(StatusCode::BAD_REQUEST, "Missing device code"));
    }
    if needs_verifier && missing("codeVerifier") {
        return Err(poll_error(StatusCode::BAD_REQUEST, "Missing code verifier"));
    }
    Ok(())
}

fn supports_lease(provider: &str) -> bool {
    matches!(provider, "minimax-code" | "minimax-code-global")
}

const NO_DEVICE_FLOW: &str = "Provider does not support device code flow";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ChatGptListen {
    state: String,
    redirect_uri: String,
    #[serde(alias = "reconnectConnectionId")]
    reconnect_connection_id: Option<String>,
    code_verifier: Option<String>,
    nonce: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ChatGptState {
    state: Option<String>,
}

const DESKTOP_TTL: std::time::Duration = std::time::Duration::from_secs(300);
#[derive(Default)]
struct MimoFlows(tokio::sync::Mutex<std::collections::HashMap<[u8; 32], MimoAttempt>>);
struct MimoAttempt {
    prepared: Option<serde_json::Value>,
    state: String,
    expires: tokio::time::Instant,
    stop: tokio_util::sync::CancellationToken,
    result: Option<Result<imports::Mimo, ()>>,
    browser:Option<(String,String,String)>,
}
impl Drop for MimoAttempt { fn drop(&mut self) { self.stop.cancel(); } }

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MimoState { state: Option<String> }

impl MimoFlows {
    async fn authorize(self: &Arc<Self>, owner: [u8;32], state: Option<String>) -> Result<serde_json::Value, FlowError> {
        self.begin(owner, state, false, None).await
    }

    async fn begin(self: &Arc<Self>, owner: [u8;32], state: Option<String>, prepare: bool, browser_region: Option<&str>) -> Result<serde_json::Value, FlowError> {
        use base64::Engine;
        use ring::{agreement, rand::SystemRandom};
        const TTL: std::time::Duration = std::time::Duration::from_secs(300);
        const SPKI: &[u8] = &[0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x6e,0x03,0x21,0];
        let state = state.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if !(16..=128).contains(&state.len()) || !state.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b)) {
            return Err(FlowError::Invalid);
        }
        let started = |data: &serde_json::Value| json!({"success":true,"port":data["port"],"callbackUrl":data["redirectUri"]});
        let mut active = self.0.lock().await;
        active.retain(|_, a| a.expires > tokio::time::Instant::now());
        if let Some(attempt) = active.get_mut(&owner) {
            if let Some(region) = browser_region {
                if attempt.browser.as_ref().is_some_and(|(prior, _, _)| prior == region)
                    && attempt.result.is_none() && !attempt.stop.is_cancelled()
                {
                    return Ok(json!({"state":attempt.state}));
                }
                return Err(FlowError::Unavailable);
            }
            let pending = attempt.prepared.as_ref().ok_or(FlowError::Unavailable)?;
            if prepare { return Ok(started(pending)); }
            let mut data = attempt.prepared.take().ok_or(FlowError::Unavailable)?;
            attempt.state = state.clone();
            data["state"] = json!(state);
            return Ok(data);
        }
        if active.len() >= 16 { return Err(FlowError::Unavailable); }
        let secret = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &SystemRandom::new()).map_err(|_| FlowError::Unavailable)?;
        let public = secret.compute_public_key().map_err(|_| FlowError::Unavailable)?;
        let pk = base64::engine::general_purpose::STANDARD.encode([SPKI, public.as_ref()].concat());
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST,0)).await.map_err(|_| FlowError::Unavailable)?;
        let addr = listener.local_addr().map_err(|_| FlowError::Unavailable)?;
        let host = addr.to_string();
        let path = format!("/{}", uuid::Uuid::new_v4().simple());
        let redirect = format!("http://{host}{path}");
        let mut url = reqwest::Url::parse("https://platform.xiaomimimo.com/authorize").map_err(|_| FlowError::Invalid)?;
        let os = match std::env::consts::OS { "macos" => "darwin", "windows" => "win32", other => other };
        let machine = std::env::var("COMPUTERNAME").or_else(|_|std::env::var("HOSTNAME")).unwrap_or_else(|_|"unknown".into());
        let label: String = digest(&SHA256, format!("{os}-{machine}").as_bytes()).as_ref()[..4].iter().map(|b|format!("{b:02x}")).collect();
        url.query_pairs_mut().append_pair("pk", &pk).append_pair("redirect_uri", &redirect).append_pair("kn", "mimocode")
            .append_pair("key_name", &format!("9router-xmd-{label}"));
        let expires = tokio::time::Instant::now() + TTL;
        let stop = tokio_util::sync::CancellationToken::new();
        let data = json!({"state":state,"authorizeUrl":url.as_str(),"redirectUri":redirect,"port":addr.port()});
        let browser = browser_region.map(|region| (region.to_owned(), url.to_string(), uuid::Uuid::new_v4().to_string()));
        active.insert(owner, MimoAttempt { prepared:prepare.then(||data.clone()), state:state.clone(), expires, stop:stop.clone(), result:None,browser });
        drop(active);
        let weak = Arc::downgrade(self);
        let private = Arc::new(tokio::sync::Mutex::new(Some(secret)));
        let app = Router::new().route(&path, get(move |method:axum::http::Method, headers:HeaderMap, uri:axum::http::Uri| {
            let (host, weak, private) = (host.clone(), weak.clone(), private.clone());
            async move {
            #[derive(serde::Deserialize)]
            struct Reply { u:String }
            let security = [("cache-control","no-store"),("referrer-policy","no-referrer"),("content-security-policy","default-src 'none'; frame-ancestors 'none'"),("connection","close")];
            let invalid = (StatusCode::BAD_REQUEST,security,"Invalid authorization response");
            if method!=axum::http::Method::GET || uri.authority().is_some() || headers.contains_key("origin")
                || crate::proxy::header(&headers,"host")!=Some(host.as_str()) || tokio::time::Instant::now()>=expires { return invalid; }
            let Ok(Query(reply))=Query::<Reply>::try_from_uri(&uri) else {return invalid};
            let Some(flows)=weak.upgrade() else {return invalid};
            let mut active=flows.0.lock().await;
            let Some(a)=active.get_mut(&owner).filter(|a|a.expires==expires && a.prepared.is_none() && a.result.is_none() && !a.stop.is_cancelled()) else {return invalid};
            let Some(secret)=private.lock().await.take() else {return invalid};
            let result=imports::mimo_callback(secret,&reply.u);
            let ok=result.is_ok();
            a.result=Some(result);
            a.stop.cancel();
            if !ok {return invalid;}
            (StatusCode::OK,security,"Authorization received. Return to the dashboard.")
            }
        }));
        let weak=Arc::downgrade(self);
        tokio::spawn(async move {
            let shutdown=async move { tokio::select! { _=stop.cancelled()=>(), _=tokio::time::sleep_until(expires)=>() } };
            if axum::serve(listener,app).with_graceful_shutdown(shutdown).await.is_err() { tracing::warn!("MiMo callback listener failed"); }
        });
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(flows)=weak.upgrade() { flows.0.lock().await.retain(|_,a|a.expires>tokio::time::Instant::now()); }
        });
        Ok(if prepare { started(&data) } else { data })
    }
}

async fn start(
    State(auth): State<AuthState>,
    mimo_flows: Option<Extension<Arc<MimoFlows>>>,
    peer: Option<Extension<crate::proxy::Peer>>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
    Path((provider, action)): Path<(String, String)>,
    method: axum::http::Method,
    uri: axum::http::Uri,
    query: Result<Query<AuthorizeQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, Response> {
    let session = BoundSession::bind(&sessions, &auth, &headers)?;
    if provider == "xiaomi-mimo" && matches!(action.as_str(), "start-proxy" | "authorize" | "poll-status" | "stop-proxy") {
        if method != axum::http::Method::GET || !peer.as_ref().is_some_and(|Extension(p)|p.local && !p.via_proxy && p.socket.is_some_and(|ip|ip.is_loopback())) {
            return Err(error(StatusCode::FORBIDDEN,"Direct local access required"));
        }
        let Extension(flows)=mimo_flows.ok_or_else(||failure(FlowError::Unavailable))?;
        let Query(q)=Query::<MimoState>::try_from_uri(&uri).map_err(|_|failure(FlowError::Invalid))?;
        let data=if action=="start-proxy" {
            if q.state.is_some() { return Err(failure(FlowError::Invalid)); }
            flows.begin(session.owner,None,true,None).await.map_err(failure)?
        } else if action=="authorize" { flows.authorize(session.owner,q.state).await.map_err(failure)? } else {
            let mut active=flows.0.lock().await;
            let a=active.get(&session.owner).filter(|a|a.expires>tokio::time::Instant::now() &&
                (q.state.as_ref()==Some(&a.state) || (action=="stop-proxy" && q.state.is_none() && a.browser.is_none())));
            if action=="stop-proxy" {
                if a.is_none() { return Err(failure(FlowError::Invalid)); }
                active.remove(&session.owner); json!({"success":true})
            } else { match a.map(|a|a.result.as_ref()) {
                None=>json!({"status":"unknown"}),Some(None)=>json!({"status":"pending"}),
                Some(Some(Ok(_)))=>json!({"status":"done"}),Some(Some(Err(_)))=>{active.remove(&session.owner);json!({"status":"error"})}
            }}
        };
        return Ok(([(CACHE_CONTROL,"no-store")],Json(data)).into_response());
    }
    if provider == "zed" && matches!(action.as_str(), "authorize" | "start-proxy" | "poll-status" | "stop-proxy") {
        if method != axum::http::Method::GET {
            return Err(error(StatusCode::METHOD_NOT_ALLOWED, "GET required"));
        }
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct ZedQuery {
            native_app_port: Option<u16>,
            redirect_uri: Option<String>,
            state: Option<String>,
        }
        let Query(q) = Query::<ZedQuery>::try_from_uri(&uri).map_err(|_| failure(FlowError::Invalid))?;
        let owner = session.owner;
        let zed = sessions.zed();
        let data = match (action.as_str(), q.native_app_port, q.redirect_uri, q.state.as_deref()) {
            ("start-proxy", port, None, None) if port.is_none_or(|n| n >= 1024 || n == 0) => zed.start(owner, port),
            ("authorize", None, Some(uri), None) => zed.authorize(owner, &uri).await,
            ("poll-status", None, None, Some(state)) if !state.is_empty() => zed.poll(owner, state),
            ("stop-proxy", None, None, state) if state != Some("") => zed.stop(owner, state).map(|_| json!({"success":true})),
            _ => Err(FlowError::Invalid),
        }.map_err(failure)?;
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    if provider == chatgpt::PROVIDER && matches!(action.as_str(), "authorize" | "start-proxy" | "poll-status" | "stop-proxy") {
        if method != axum::http::Method::GET {
            return Err(error(StatusCode::METHOD_NOT_ALLOWED, "GET required"));
        }
        let owner = session.owner;
        let data = match action.as_str() {
            "authorize" => {
                let Query(input) = query.map_err(|_| failure(FlowError::Invalid))?;
                if input.client_secret.is_some() || input.client_id.is_some() || input.base_url.is_some() {
                    return Err(failure(FlowError::Invalid));
                }
                sessions.chatgpt_authorize(&auth.pool, owner, input.redirect_uri.as_deref(),
                    input.reconnect_connection_id).await.map_err(failure)?
            }
            "start-proxy" => {
                let Query(input) = Query::<ChatGptListen>::try_from_uri(&uri).map_err(|_| failure(FlowError::Invalid))?;
                // Legacy clients stringify missing fields; secrets stay server-side.
                if !matches!(input.code_verifier.as_deref(), None | Some("" | "undefined"))
                    || !matches!(input.nonce.as_deref(), None | Some("")) {
                    return Err(failure(FlowError::Invalid));
                }
                let cookie = callback_cookie(&headers)?;
                let (data, listener) = sessions.chatgpt_listen(&auth.pool, owner, &input.state,
                    &input.redirect_uri, input.reconnect_connection_id).await.map_err(failure)?;
                if data["success"] == false {
                    sessions.chatgpt_stop(owner, Some(&input.state)).map_err(failure)?;
                } else if let Some(listener) = listener {
                    serve_callback(listener, sessions.clone(), auth, cookie, None, input.state, owner);
                }
                data
            }
            _ => {
                let Query(input) = Query::<ChatGptState>::try_from_uri(&uri).map_err(|_| failure(FlowError::Invalid))?;
                if input.state.as_deref() == Some("") { return Err(failure(FlowError::Invalid)); }
                if action == "stop-proxy" {
                    sessions.chatgpt_stop(owner, input.state.as_deref()).map_err(failure)?;
                    json!({"success":true})
                } else {
                    let state = input.state.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
                    sessions.chatgpt_status(owner, &state).map_err(failure)?
                }
            }
        };
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    if matches!(provider.as_str(), "codex" | "xai" | "google-ai-plan")
        && matches!(action.as_str(), "start-proxy" | "poll-status" | "stop-proxy")
    {
        if method != axum::http::Method::GET {
            return Err(error(StatusCode::METHOD_NOT_ALLOWED, "GET required"));
        }
        let owner = session.owner;
        let provider = supported(&provider)?;
        let Query(input) = Query::<ListenQuery>::try_from_uri(&uri)
            .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid query"))?;
        if provider == Provider::Plan && input.state.as_deref() == Some("") {
            return Err(failure(FlowError::Invalid));
        }
        let state = input.state.filter(|s| !s.is_empty());
        let data = match action.as_str() {
            "start-proxy" if provider == Provider::Plan => {
                if state.is_some() || input.redirect_uri.is_some() { return Err(failure(FlowError::Invalid)); }
                sessions.reserve_plan_port(owner).map_err(failure)?
            }
            "start-proxy" => {
                input.app_port.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing app_port"))?;
                let state = state.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
                let redirect = input.redirect_uri.ok_or_else(|| failure(FlowError::Redirect))?;
                let cookie = callback_cookie(&headers)?;
                let (data, listener) = sessions.listen(owner, provider, &state, &redirect).map_err(failure)?;
                if data["success"] == false {
                    sessions.stop_listener(owner, provider, &state).map_err(failure)?;
                } else if let Some(listener) = listener {
                    serve_callback(listener, sessions.clone(), auth, cookie, Some(provider), state, owner);
                }
                data
            }
            _ if input.app_port.is_some() || input.redirect_uri.is_some() => return Err(failure(FlowError::Invalid)),
            "poll-status" => {
                let state = state.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
                if provider == Provider::Plan {
                    sessions.plan_status(owner, &state).map_err(failure)?
                } else {
                    sessions.listener_status(owner, provider, &state).map_err(failure)?
                }
            }
            "stop-proxy" if provider == Provider::Plan => {
                sessions.stop_plan(owner, state.as_deref()).map_err(failure)?;
                json!({"success":true})
            }
            "stop-proxy" => {
                let state = state.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
                sessions.stop_listener(owner, provider, &state).map_err(failure)?;
                json!({"success":true})
            }
            _ => return Err(failure(FlowError::Invalid)),
        };
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    if provider == "kiro" && action == "device-code" {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct KiroQuery {
            start_url: Option<String>,
            region: Option<String>,
            auth_method: Option<String>,
            #[serde(alias = "reconnectConnectionId")]
            reconnect_connection_id: Option<String>,
        }
        let Query(input) = Query::<KiroQuery>::try_from_uri(&uri).map_err(|_| failure(FlowError::Invalid))?;
        let data = sessions.kiro_start(&auth.pool, session.owner, input.reconnect_connection_id,
            input.region.as_deref().unwrap_or_default(), input.start_url.as_deref().unwrap_or_default(),
            input.auth_method.as_deref().unwrap_or("builder-id")).await.map_err(failure)?;
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    if let (Some(kind), "device-code") = (DeviceProvider::parse(&provider), action.as_str()) {
        let Query(query) = query.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid query"))?;
        if query.local_callback || query.redirect_uri.is_some() || query.client_secret.is_some()
            || query.client_id.is_some() || query.base_url.is_some() {
            return Err(failure(FlowError::Invalid));
        }
        let data = sessions
            .device_start(
                &auth.pool,
                session.owner,
                kind,
                query.reconnect_connection_id,
            )
            .await
            .map_err(failure)?;
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    match action.as_str() {
        "authorize" => {}
        "start-proxy" => return Err(error(StatusCode::BAD_REQUEST, "Proxy only supported for codex/xai/chatgpt/zed/xiaomi-mimo/google-ai-plan")),
        "poll-status" => return Err(error(StatusCode::BAD_REQUEST, "Poll only supported for codex/xai/zed/xiaomi-mimo/google-ai-plan")),
        "stop-proxy" => return Err(error(StatusCode::BAD_REQUEST, "Proxy only supported for codex/xai/chatgpt/zed/xiaomi-mimo/google-ai-plan")),
        "device-code" => return Err(error(StatusCode::BAD_REQUEST, NO_DEVICE_FLOW)),
        "lease-status" if supports_lease(&provider) => {
            use crate::lib::oauth::minimax;
            if !peer.is_some_and(|Extension(p)| p.local && !p.via_proxy && p.socket.is_some_and(|ip| ip.is_loopback())) {
                return Err(error(StatusCode::FORBIDDEN,"Local access required"));
            }
            let dir = minimax::desktop_dir().ok_or_else(|| failure(FlowError::Unavailable))?;
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Desktop { data_dir: Option<String> }
            let Query(input) = Query::<Desktop>::try_from_uri(&uri).map_err(|_| failure(FlowError::Invalid))?;
            if input.data_dir.as_deref().is_some_and(|s| !s.is_empty() && Some(s) != dir.to_str()) { return Err(failure(FlowError::Invalid)); }
            let status = minimax::desktop(&dir,false).await.unwrap_or_else(|| json!({"found":false,"dataDir":dir,"error":"BROKER_UNAVAILABLE"}));
            return Ok(([(CACHE_CONTROL,"no-store")],Json(status)).into_response());
        }
        "lease-status" => return Err(error(StatusCode::BAD_REQUEST, "lease-status only supported for minimax-code/minimax-code-global")),
        _ => return Err(error(StatusCode::BAD_REQUEST, "Unknown action")),
    }
    let provider = supported(&provider)?;
    let Query(query) = query.map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid query"))?;
    Ok(session.authorize(provider, query))
}

fn supported(name: &str) -> Result<Provider, Response> {
    match name {
        "kimchi" => Ok(Provider::Kimchi),
        "cline" => Ok(Provider::Cline),
        "clinepass" => Ok(Provider::ClinePass),
        "antigravity" => Ok(Provider::Antigravity),
        "gemini-cli" => Ok(Provider::Gemini),
        "google-ai-plan" => Ok(Provider::Plan),
        "xai" => Ok(Provider::Xai),
        "codex" => Ok(Provider::Codex),
        "claude" => Ok(Provider::Claude),
        _ => Err(error(
            StatusCode::NOT_IMPLEMENTED,
            "OAuth flow not implemented",
        )),
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum OAuthBody {
    Callback(Callback),
    Poll(crate::lib::oauth::Poll),
}

const CALLBACK_RECEIPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CallbackDeposit {
    state: String,
    code: Option<String>,
    denied: bool,
}

async fn callback_deposit(
    Extension(sessions): Extension<Arc<Sessions>>,
    Extension(peer): Extension<crate::proxy::Peer>,
    headers: HeaderMap,
    request: Request,
) -> Result<Response, Response> {
    let origin = crate::proxy::header(&headers, "origin").unwrap_or_default();
    let local_origin = ["http://localhost", "http://127.0.0.1"]
        .iter().any(|host| origin == *host || origin.starts_with(&format!("{host}:")));
    if !peer.local || !same_origin(&headers) || request.uri().query().is_some() || !local_origin {
        return Err(error(StatusCode::FORBIDDEN, "Forbidden"));
    }
    let claude = request.uri().path() == "/callback/claude";
    let Json(input) = Json::<CallbackDeposit>::from_request(request, &()).await
        .map_err(|_| failure(FlowError::Invalid))?;
    if input.denied == input.code.is_some() { return Err(failure(FlowError::Invalid)); }
    let receipt = sessions.deposit_callback(claude, &input.state, &format!("{origin}/callback"), input.code)
        .map_err(failure)?;
    let outcome = match tokio::time::timeout(CALLBACK_RECEIPT_TIMEOUT, receipt).await {
        Ok(Ok(true)) => "saved", Ok(Ok(false)) => "not saved", Ok(Err(_)) => "channel closed", Err(_) => "timeout",
    };
    let success = outcome == "saved";
    if !success { tracing::warn!(target: "CONNECT", "Callback confirmation failed: {outcome}"); }
    Ok(([(CACHE_CONTROL, "no-store")], Json(json!({"success":success}))).into_response())
}

async fn exchange(
    State(auth): State<AuthState>,
    mimo_flows: Option<Extension<Arc<MimoFlows>>>,
    Extension(sessions): Extension<Arc<Sessions>>,
    headers: HeaderMap,
    Path((provider, action)): Path<(String, String)>,
    request: Request,
) -> Result<Response, Response> {
    let request_is_local = request.extensions().get::<crate::proxy::Peer>().is_some_and(|peer| peer.local);
    let has_query = request.uri().query().is_some();
    let device = DeviceProvider::parse(&provider);
    if action == "poll" && (device.is_some() || provider == "kiro") {
        let session = BoundSession::bind(&sessions, &auth, &headers)
            .map_err(|response| match response.status() {
                StatusCode::FORBIDDEN => poll_error(StatusCode::FORBIDDEN, "Forbidden"),
                _ => poll_error(StatusCode::UNAUTHORIZED, "Unauthorized"),
            })?;
        let body = action_body(request)
            .await
            .map_err(|_| poll_error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
        validate_device_poll(device, &body)?;
        let Ok(OAuthBody::Poll(input)) = serde_json::from_slice(&body) else {
            return Err(poll_failure(FlowError::Invalid));
        };
        let data = match device {
            Some(kind) => sessions.device_poll(&auth.pool, session.owner, kind, input).await,
            None => sessions.kiro_poll(&auth.pool, session.owner, input).await,
        }.map_err(poll_failure)?;
        if data["pending"] != true {
            if data["success"] == true { tracing::info!(target: "CONNECT", "Device authorization completed"); }
            else { tracing::warn!(target: "CONNECT", "Device authorization ended without confirmation"); }
        }
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    let session = BoundSession::bind(&sessions, &auth, &headers)?;
    if provider == "zed" && matches!(action.as_str(), "register-session" | "exchange") {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Registration {
            state: Option<String>,
            code_verifier: String,
            reconnect_connection_id: Option<String>,
            redirect_uri: Option<String>,
            system_id: String,
        }
        let cookie = callback_cookie(&headers)?;
        let zed = sessions.zed();
        let data = if action == "register-session" {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct StateQuery { state: Option<String> }
            let Query(q) = Query::<StateQuery>::try_from_uri(request.uri()).map_err(|_| failure(FlowError::Invalid))?;
            let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
            let input: Registration = serde_json::from_slice(&body).map_err(|_| failure(FlowError::Invalid))?;
            let state = q.state.filter(|s| !s.is_empty()).or(input.state).filter(|s| !s.is_empty())
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
            let success = zed.register(auth, cookie, session.owner, &state, &input.code_verifier,
                &input.system_id, input.redirect_uri.as_deref(), input.reconnect_connection_id.as_deref()).await.map_err(failure)?;
            json!({"success":success})
        } else {
            if request.uri().query().is_some() { return Err(failure(FlowError::Invalid)); }
            let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
            let input = serde_json::from_slice(&body).map_err(|_| failure(FlowError::Invalid))?;
            zed.manual(auth, cookie, session.owner, input).await.map_err(failure)?
        };
        return Ok(([(CACHE_CONTROL, "no-store")], Json(data)).into_response());
    }
    if provider == "google-ai-plan" && action == "register-session" {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Registration {
            state: Option<String>,
            code_verifier: Option<String>,
            redirect_uri: Option<String>,
            reconnect_connection_id: Option<String>,
        }
        let Query(query) = Query::<Registration>::try_from_uri(request.uri())
            .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid query"))?;
        let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
        let input: Registration = serde_json::from_slice(&body)
            .map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
        let state = query.state.filter(|s| !s.is_empty()).or(input.state).filter(|s| !s.is_empty())
            .ok_or_else(|| error(StatusCode::BAD_REQUEST, "Missing state"))?;
        let cookie = callback_cookie(&headers)?;
        let listener = sessions.register_plan(session.owner, &state,
            input.code_verifier.as_deref().unwrap_or_default(),
            input.redirect_uri.as_deref().unwrap_or_default(), input.reconnect_connection_id,
        ).map_err(failure)?;
        let success = listener.is_some();
        if let Some(listener) = listener {
            serve_callback(listener, sessions.clone(), auth, cookie, Some(Provider::Plan), state, session.owner);
        }
        return Ok(([(CACHE_CONTROL, "no-store")], Json(json!({"success":success}))).into_response());
    }
    if provider=="xiaomi-mimo" && action=="exchange" {
        if has_query || !request.extensions().get::<crate::proxy::Peer>().is_some_and(|p|p.local && !p.via_proxy && p.socket.is_some_and(|ip|ip.is_loopback())) {
            return Err(error(StatusCode::FORBIDDEN,"Direct local access required"));
        }
        let Extension(flows)=mimo_flows.ok_or_else(||failure(FlowError::Unavailable))?;
        let body=action_body(request).await.map_err(|_|failure(FlowError::Invalid))?;
        let input:MimoState=serde_json::from_slice(&body).map_err(|_|failure(FlowError::Invalid))?;
        let mut active=flows.0.lock().await;
        let attempt=active.get_mut(&session.owner).filter(|a|a.browser.is_none() && a.expires>tokio::time::Instant::now() && input.state.as_ref()==Some(&a.state)
            && matches!(a.result.as_ref(),Some(Ok(_)))).ok_or_else(||failure(FlowError::Invalid))?;
        let credentials=attempt.result.take().and_then(Result::ok).ok_or_else(||failure(FlowError::Invalid))?;
        active.remove(&session.owner);
        drop(active);
        let result=imports::mimo_authorized(&auth.pool,credentials).await.map_err(import_error)?;
        return Ok(([(CACHE_CONTROL,"no-store")],Json(result)).into_response());
    }
    if action == "exchange" && provider != chatgpt::PROVIDER {
        let provider = supported(&provider)?;
        let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
        let Ok(OAuthBody::Callback(input)) = serde_json::from_slice(&body) else {
            return Err(failure(FlowError::Invalid));
        };
        let connection = if provider == Provider::Plan {
            sessions.plan_exchange(session.owner, input, auth.pool.clone()).await.map_err(failure)?
        } else {
            session.exchange(provider, input)?.complete(&auth.pool).await.map_err(failure)?
        };
        return Ok((
            [(CACHE_CONTROL, "no-store")],
            Json(json!({"success":true,"connection":connection})),
        )
            .into_response());
    }
    let body = action_body(request).await.map_err(|_| error(StatusCode::BAD_REQUEST, INVALID_BODY))?;
    if matches!(action.as_str(), "poll-callback" | "cancel-callback") {
        let provider = supported(&provider)?;
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Poll { state: String, code_verifier: String, redirect_uri: String }
        if !request_is_local || has_query { return Err(error(StatusCode::FORBIDDEN, "Forbidden")); }
        let input: Poll = serde_json::from_slice(&body).map_err(|_| failure(FlowError::Invalid))?;
        let result = sessions.poll_callback(provider, session.owner, input.state, input.code_verifier,
            input.redirect_uri, action == "cancel-callback", &auth.pool).await.map_err(failure)?;
        return Ok(([(CACHE_CONTROL, "no-store")], Json(result)).into_response());
    }
    match action.as_str() {
        "exchange" => {}
        "manual-code" => return Err(error(StatusCode::BAD_REQUEST, "Manual code only supported for xai")),
        "lease-connect" if supports_lease(&provider) => {
            use crate::lib::oauth::minimax;
            #[derive(serde::Deserialize)]
            #[serde(rename_all="camelCase",deny_unknown_fields)]
            struct Connect { data_dir: Option<String> }
            if !request_is_local || has_query { return Err(error(StatusCode::FORBIDDEN,"Local access required")); }
            let input: Connect = serde_json::from_slice(&body).map_err(|_| failure(FlowError::Invalid))?;
            let dir = minimax::desktop_dir().ok_or_else(|| failure(FlowError::Unavailable))?;
            if input.data_dir.as_deref().is_some_and(|s| !s.is_empty() && Some(s) != dir.to_str()) { return Err(failure(FlowError::Invalid)); }
            if !minimax::reconnect_desktop(&dir).await {
                return Err(error(StatusCode::CONFLICT,"MiniMax Desktop authorization unavailable"));
            }
            static CONNECT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
            let _guard = CONNECT.lock().await;
            let rows = crate::db::get_provider_connections(&auth.pool,Some(&provider),None).await.map_err(|_| failure(FlowError::Unavailable))?;
            let existing = rows.into_iter().find(|r| r["authType"] == "mcode-lease" && r["providerSpecificData"]["mcodeDataDir"].as_str() == dir.to_str());
            let reused = existing.is_some();
            let row = if let Some(row) = existing { row } else {
                let name = if provider == "minimax-code-global" { "MiniMax Desktop (Lease, Global)" } else { "MiniMax Desktop (Lease)" };
                crate::db::create_provider_connection(&auth.pool,&json!({"provider":provider,"authType":"mcode-lease","name":name,
                    "providerSpecificData":{"mcodeDataDir":dir},"testStatus":"active","isActive":true})).await.map_err(|_| failure(FlowError::Unavailable))?
            };
            let mut result = json!({"success":true,"connection":{"id":row["id"],"provider":provider}});
            if reused { result["reused"] = json!(true); }
            return Ok(([(CACHE_CONTROL,"no-store")],Json(result)).into_response());
        }
        "lease-connect" => return Err(error(StatusCode::BAD_REQUEST, "lease-connect only supported for minimax-code/minimax-code-global")),
        "register-session" => return Err(error(StatusCode::BAD_REQUEST, "register-session only supported for zed/google-ai-plan")),
        "poll" => return Err(poll_error(StatusCode::BAD_REQUEST, NO_DEVICE_FLOW)),
        _ => return Err(error(StatusCode::BAD_REQUEST, "Unknown action")),
    }
    let input = serde_json::from_slice::<chatgpt::Manual>(&body).map_err(|_| failure(FlowError::Invalid))?;
    let connection = sessions.chatgpt_manual(&auth.pool, session.owner, input,
        || auth.session(&headers).is_some()).await.map_err(failure)?;
    Ok(([(CACHE_CONTROL, "no-store")], Json(json!({"success":true,"connection":connection}))).into_response())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorizeQuery {
    #[serde(default)]
    local_callback: bool,
    #[serde(rename = "clientSecret")]
    client_secret: Option<serde::de::IgnoredAny>,
    #[serde(rename = "clientId")]
    client_id: Option<String>,
    #[serde(rename = "baseUrl")]
    base_url: Option<String>,
    redirect_uri: Option<String>,
    #[serde(alias = "reconnectConnectionId")]
    reconnect_connection_id: Option<String>,
}

pub struct BoundSession<'a> {
    sessions: &'a Sessions,
    owner: [u8; 32],
}

fn error(status: StatusCode, message: &str) -> Response {
    (
        status,
        [(CACHE_CONTROL, "no-store")],
        Json(json!({"error":message})),
    )
        .into_response()
}

// The device modal stops on fatal, not on HTTP status alone.
fn poll_error(status: StatusCode, message: &str) -> Response {
    (
        status,
        [(CACHE_CONTROL, "no-store")],
        Json(json!({"success":false,"pending":false,"fatal":true,"error":message})),
    )
        .into_response()
}

fn poll_failure(err: FlowError) -> Response {
    tracing::warn!(target: "CONNECT", "OAuth: {err}");
    poll_error(failure_status(&err), &err.to_string())
}

fn failure_status(err: &FlowError) -> StatusCode {
    match err {
        FlowError::NotFound => StatusCode::NOT_FOUND,
        FlowError::Identity => StatusCode::CONFLICT,
        FlowError::Upstream => StatusCode::BAD_GATEWAY,
        FlowError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    }
}
fn failure(err: FlowError) -> Response {
    tracing::warn!(target: "CONNECT", "OAuth: {err}");
    error(failure_status(&err), &err.to_string())
}

fn same_origin(headers: &HeaderMap) -> bool {
    let mut sites = headers.get_all("sec-fetch-site").iter();
    let site = sites.next();
    if sites.next().is_some() || site.is_some_and(|s| s != "same-origin") {
        return false;
    }
    let mut origins = headers.get_all("origin").iter();
    let Some(origin) = origins.next() else {
        return site.is_some() || !headers.contains_key("referer");
    };
    let mut hosts = headers.get_all("host").iter();
    let Some(host) = hosts.next().and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if hosts.next().is_some() || origins.next().is_some() || host.is_empty() {
        return false;
    }
    let Ok(origin) = origin.to_str() else { return false };
    // Only browser fetch metadata can attest to HTTPS behind a TLS proxy.
    origin.strip_prefix("http://").is_some_and(|h| h.eq_ignore_ascii_case(host))
        || (site.is_some() && origin.strip_prefix("https://").is_some_and(|h| h.eq_ignore_ascii_case(host)))
}

impl<'a> BoundSession<'a> {
    pub fn bind(
        sessions: &'a Sessions,
        auth: &AuthState,
        headers: &HeaderMap,
    ) -> Result<Self, Response> {
        let unauthorized = || error(StatusCode::UNAUTHORIZED, "Unauthorized");
        auth.session(headers).ok_or_else(unauthorized)?;
        if headers.get_all("cookie").iter().any(|v| v.to_str().is_err()) {
            return Err(unauthorized());
        }
        if !same_origin(headers) {
            return Err(error(StatusCode::FORBIDDEN, "Forbidden"));
        }
        let mut cookies = headers
            .get_all("cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(';'))
            .filter_map(|s| s.trim().split_once('='))
            .filter_map(|(key, value)| (key == SESSION_COOKIE).then_some(value));
        let token = cookies.next().ok_or_else(unauthorized)?;
        if cookies.next().is_some() {
            return Err(unauthorized());
        }
        let mut owner = [0; 32];
        owner.copy_from_slice(digest(&SHA256, token.as_bytes()).as_ref());
        Ok(Self { sessions, owner })
    }

    pub fn authorize(self, provider: Provider, query: AuthorizeQuery) -> Response {
        if query.client_secret.is_some() || query.client_id.is_some() || query.base_url.is_some() {
            return failure(FlowError::Invalid);
        }
        let result = if query.local_callback {
            self.sessions.authorize_app(
                self.owner,
                provider,
                query.redirect_uri.as_deref(),
                query.reconnect_connection_id,
                None,
                None,
                true,
            )
        } else {
            self.sessions.authorize(
                self.owner,
                provider,
                query.redirect_uri.as_deref(),
                query.reconnect_connection_id,
            )
        };
        match result {
            Ok(data) => {
                ([(CACHE_CONTROL, "no-store")], Json::<Authorization>(data)).into_response()
            }
            Err(err) => failure(err),
        }
    }

    // Callback and manual exchange are alternative terminal paths for the same attempt.
    pub fn callback(self, provider: Provider, input: Callback) -> Result<Exchange, Response> {
        self.sessions
            .consume(self.owner, provider, input, false)
            .map_err(failure)
    }

    pub fn exchange(self, provider: Provider, input: Callback) -> Result<Exchange, Response> {
        self.sessions
            .consume(self.owner, provider, input, true)
            .map_err(failure)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn cursor_import_get_requires_same_origin_session_and_returns_only_instructions() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let auth = AuthState::new(pool, dir.path()).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        let app = router().with_state(auth);
        let origin = "http://dashboard.test";
        let instructions = json!({
            "provider": "cursor",
            "method": "import_token",
            "instructions": {
                "title": "Manual Cursor token import",
                "steps": [
                    "Use only your own Cursor account and a trusted dashboard that supports manual import.",
                    "Enter your access token and matching machine ID in the fields below.",
                    "This endpoint provides instructions only. Do not send credentials to it."
                ],
                "alternativeMethod": []
            },
            "requiredFields": [
                {
                    "name": "accessToken", "label": "Access Token", "type": "textarea",
                    "description": "Your Cursor access token"
                },
                {
                    "name": "machineId", "label": "Machine ID", "type": "text",
                    "description": "The machine ID associated with your Cursor token"
                }
            ]
        });
        for (session, source, status, expected) in [
            (None, origin, StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"})),
            (Some(&cookie), "http://other.test", StatusCode::FORBIDDEN, json!({"error":"Forbidden"})),
            (Some(&cookie), origin, StatusCode::OK, instructions),
        ] {
            let mut request = Request::get("/api/oauth/cursor/import")
                .header("host", "dashboard.test")
                .header("origin", source);
            if let Some(value) = session {
                request = request.header("cookie", value);
            }
            let res = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(res.status(), status);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            assert!(!res.headers().contains_key("set-cookie"));
            let body = to_bytes(res.into_body(), 4096).await.unwrap();
            assert!(serde_json::from_slice::<serde_json::Value>(&body).unwrap() == expected);
        }
    }

    #[tokio::test]
    async fn github_poll_stops_on_invalid_session_or_body() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let auth = AuthState::new(pool, dir.path()).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        let app = router().with_state(auth);
        let poll =
            json!({"deviceCode":"synthetic-key","extraData":null,"reconnectConnectionId":"demo"});
        assert!(matches!(
            serde_json::from_value::<OAuthBody>(poll.clone()),
            Ok(OAuthBody::Poll(_))
        ));
        for (cookies, body, status) in [
            (String::new(), poll.clone(), StatusCode::UNAUTHORIZED),
            (
                format!("{cookie}; {cookie}"),
                poll.clone(),
                StatusCode::UNAUTHORIZED,
            ),
            (
                cookie.clone(),
                json!({"extraData":null}),
                StatusCode::BAD_REQUEST,
            ),
            (cookie, poll, StatusCode::BAD_REQUEST),
        ] {
            let res = app
                .clone()
                .oneshot(
                    Request::post("/api/oauth/github/poll")
                        .header("cookie", cookies)
                        .header("content-type", "application/json")
                        .body(Body::from(body.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), status);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            let data: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), 1024).await.unwrap()).unwrap();
            assert_eq!(data["fatal"], true);
            assert_eq!(data["pending"], false);
            assert_eq!(data["success"], false);
            assert!(!data.to_string().contains("synthetic-key"));
        }
    }

    #[tokio::test]
    async fn callback_actions_reject_invalid_starts_before_listening() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let auth = AuthState::new(pool, dir.path()).unwrap();
        let sessions = Arc::new(Sessions::default());
        let mut headers = HeaderMap::new();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        headers.insert("cookie", cookie.parse().unwrap());
        let owner = BoundSession::bind(&sessions, &auth, &headers).unwrap().owner;
        let mut other = owner;
        other[0] ^= 1;
        let app = Router::new()
            .route("/callback/claude", post(callback_deposit))
        .route("/api/oauth/{provider}/{action}", get(start))
            .layer(Extension(sessions.clone()))
            .with_state(auth);

        for (name, provider, redirect) in [
            ("codex", Provider::Codex, "http://localhost:1455/auth/callback"),
            ("xai", Provider::Xai, "http://127.0.0.1:56121/callback"),
        ] {
            let authorize = |id| {
                let pending = sessions.authorize(id, provider, Some(redirect), None).unwrap();
                serde_json::to_value(pending).unwrap()["state"].as_str().unwrap().to_owned()
            };
            let state = authorize(owner);
            let foreign = authorize(other);
            let get_action = |action: &str| {
                app.clone().oneshot(
                    Request::get(format!("/api/oauth/{name}/{action}"))
                        .header("cookie", &cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
            };
            let invalid = FlowError::Invalid.to_string();
            for (port, attempt, message) in [
                ("0", state.as_str(), "Invalid query"),
                ("65536", state.as_str(), "Invalid query"),
                ("invalid", state.as_str(), "Invalid query"),
                ("20128", "unknown-state", invalid.as_str()),
                ("20128", foreign.as_str(), invalid.as_str()),
            ] {
                let res = get_action(&format!(
                    "start-proxy?app_port={port}&state={attempt}&redirect_uri={redirect}"
                )).await.unwrap();
                assert_eq!(res.status(), StatusCode::BAD_REQUEST);
                assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
                let body = to_bytes(res.into_body(), 1024).await.unwrap();
                assert!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()
                    == json!({"error": message}));
            }
            for attempt in [state.as_str(), foreign.as_str(), "unknown-state"] {
                let res = get_action(&format!("poll-status?state={attempt}")).await.unwrap();
                assert_eq!(res.status(), StatusCode::OK);
                assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
                let body = to_bytes(res.into_body(), 1024).await.unwrap();
                assert!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()
                    == json!({"status":"unknown"}));
            }
            assert_eq!(sessions.listener_status(other, provider, &foreign).unwrap(),
                json!({"status":"unknown"}));
            for action in ["stop-proxy", "stop-proxy?state=", "stop-proxy?state=a&state=b"] {
                let res = get_action(action).await.unwrap();
                assert_eq!(res.status(), StatusCode::BAD_REQUEST);
                assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            }
            let res = get_action(&format!("stop-proxy?state={state}")).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            let body = to_bytes(res.into_body(), 1024).await.unwrap();
            assert!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()
                == json!({"success":true}));
        }
    }

    #[tokio::test]
    async fn guarded_authorization_and_exchange() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        crate::db::update_settings(&pool, &json!({"requireLogin":true}))
            .await
            .unwrap();
        let auth = AuthState::new(pool, dir.path()).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        let app = crate::api::router(auth);
        let send = |method: &str, path: &str, value: &str| {
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(format!("/api/oauth/{path}"))
                    .header("cookie", value)
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        for (method, path) in [
            ("GET", "github/device-code"),
            ("POST", "github/poll"),
            ("GET", "kimi/device-code"),
            ("POST", "kimi/poll"),
            ("GET", "kimi-coding/device-code"),
            ("POST", "kimi-coding/poll"),
            ("GET", "codex/authorize"),
            ("POST", "claude/exchange"),
        ] {
            assert_eq!(send(method, path, "").await.unwrap().status(), 401);
        }
        assert_eq!(
            send("GET", "codex/authorize", &format!("{cookie}; {cookie}"))
                .await
                .unwrap()
                .status(),
            401
        );
        for path in [
            "github/device-code?reconnectConnectionId=",
            "kimi/device-code?reconnectConnectionId=",
            "kimi-coding/device-code?redirect_uri=https://example.org",
            "claude/authorize?redirect_uri=https://example.org/callback",
            "codex/authorize?redirect_uri=a&redirect_uri=b",
            "codex/authorize?reconnect_connection_id=",
            "claude/authorize?reconnect_connection_id=a&reconnectConnectionId=b",
        ] {
            assert_eq!(send("GET", path, &cookie).await.unwrap().status(), 400);
        }
        assert_eq!(
            send("POST", "codex/exchange", &cookie)
                .await
                .unwrap()
                .status(),
            400
        );
        let res = app.clone().oneshot(Request::builder().method("POST").uri("/api/oauth/codex/exchange")
            .header("cookie", &cookie).header("content-type", "application/json")
            .body(Body::from(r#"{"code":"private-sample","state":"unknown","codeVerifier":"sample","redirectUri":"http://localhost:8080/callback"}"#)).unwrap()).await.unwrap();
        assert_eq!(res.status(), 400);
        assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
        let public = to_bytes(res.into_body(), 1024).await.unwrap();
        assert!(
            !std::str::from_utf8(&public)
                .unwrap()
                .contains("private-sample")
        );
        for (method, path, status) in [
            ("POST", "other/exchange", 501),
            ("GET", "codex/start-proxy", 400),
            ("GET", "other/authorize", 501),
        ] {
            let res = send(method, path, &cookie).await.unwrap();
            assert_eq!(res.status(), status);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
        }
        for (provider, redirect, endpoint) in [
            (
                "codex",
                "http://localhost:1455/auth/callback",
                "https://auth.openai.com/oauth/authorize",
            ),
            (
                "claude",
                "http://localhost:20128/callback",
                "https://claude.ai/oauth/authorize",
            ),
        ] {
            let path = format!(
                "{provider}/authorize?redirect_uri={redirect}&reconnect_connection_id=sample-id"
            );
            let res = send("GET", &path, &cookie).await.unwrap();
            assert_eq!(res.status(), 200);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            let data: serde_json::Value =
                serde_json::from_slice(&to_bytes(res.into_body(), 8192).await.unwrap()).unwrap();
            assert_eq!(data["redirectUri"], redirect);
            assert_eq!(data["flowType"], "authorization_code_pkce");
            let url = url::Url::parse(data["authUrl"].as_str().unwrap()).unwrap();
            assert_eq!(&url[..url::Position::AfterPath], endpoint);
            let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(params["redirect_uri"], redirect);
            assert_eq!(params["state"], data["state"].as_str().unwrap());
            assert_eq!(
                params["code_challenge"],
                data["codeChallenge"].as_str().unwrap()
            );
            assert_eq!(params["code_challenge_method"], "S256");
            assert!(!params.contains_key("code_verifier"));
            assert!(!data.to_string().contains("sample-id"));
            let body = json!({"code":"sample","state":data["state"],"codeVerifier":data["codeVerifier"],"redirectUri":redirect});
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/api/oauth/{provider}/exchange"))
                        .header("cookie", &cookie)
                        .header("content-type", "application/json")
                        .body(Body::from(body.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), 404);
            assert_eq!(res.headers()[CACHE_CONTROL], "no-store");
            if provider == "codex" {
                assert_eq!(data["fixedPort"], 1455);
                assert_eq!(data["callbackPath"], "/auth/callback");
                assert_eq!(params["originator"], "codex_cli_rs");
            } else {
                assert!(data.get("fixedPort").is_none());
                assert_eq!(data["callbackPath"], "/callback");
                assert_eq!(params["code"], "true");
            }
        }
    }
}
