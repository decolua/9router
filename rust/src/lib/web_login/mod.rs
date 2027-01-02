// Browser login for web-cookie providers (port of /api/providers/web-login).

pub mod browser;
pub mod capture;
pub mod config;
pub mod cookies;
pub mod identity;
pub mod js;
pub mod save;
pub mod session;

pub use browser::{
    LoginContext, format_bytes, list_web_login_profiles, profile_dir,
    prune_profile_caches, resolve_system_chrome_executable, run_login, run_login_loop,
    sanitize_profile_name, writable_data_dir,
};
pub use capture::{Cookie, Harvest, PageStorage, extract_credential, harvest};
pub use config::{
    CredentialFrom, TokenKind, TokenSource, WebLoginConfig, get_web_login_config,
    list_web_login_providers, provider_display_name,
};
pub use cookies::{
    cookie_jar, extract_cookie_value, normalize_cookie_header_input, normalize_gemini_cookie_input,
    normalize_gemini_validation_cookie, normalize_session_cookie_header,
    parse_json_cookies_to_header, strip_cookie_input_prefix,
};
pub use identity::{
    Identity, IdentityStatus, decode_jwt_payload, fetch_web_identity, has_web_identity_probe,
};
pub use save::{SaveError, save_web_login_connection};
pub use session::{
    LoginStatus, OwnerKey, SessionData, SessionSnapshot, SharedSession, cancel_web_login,
    get_web_login_status, start_web_login,
};

use serde_json::{Value, json};
use sqlx::SqlitePool;

pub async fn handle_get(owner: &session::OwnerKey, pool: &SqlitePool, provider: Option<&str>) -> (u16, Value) {
    let Some(provider) = provider.filter(|provider| !provider.is_empty()) else {
        return (
            200,
            json!({
                "providers": list_web_login_providers(),
                "profiles": list_web_login_profiles(),
            }),
        );
    };
    let Some(initial) = session::current(owner, provider) else {
        return (404, json!({"error": "No login session for this provider"}));
    };
    let should_save = needs_save(&session::lock_session(&initial));
    if !should_save {
        return (200, session_response(provider, &initial));
    }
    let _guard = save::SAVE_LOCK.lock().await;
    let shared = session::current(owner, provider).unwrap_or(initial);
    let still_needs_save = needs_save(&session::lock_session(&shared));
    if still_needs_save {
        if let Some(error) = save_success(pool, provider, &shared).await {
            let profile = {
                let data = session::lock_session(&shared);
                data.profile.clone()
            };
            let profile = if profile.is_empty() {
                Value::Null
            } else {
                json!(profile)
            };
            return (
                200,
                json!({
                    "provider": provider,
                    "status": "error",
                    "profile": profile,
                    "error": error,
                }),
            );
        }
    }
    (200, session_response(provider, &shared))
}

pub fn handle_post(owner: &session::OwnerKey, body: &Value) -> (u16, Value) {
    let provider_text = body_text(body, "provider");
    let profile_text = body_text(body, "profile");
    let provider = js::trim(&provider_text).to_owned();
    let profile = {
        let trimmed = js::trim(&profile_text);
        if trimmed.is_empty() {
            "default".to_owned()
        } else {
            trimmed.to_owned()
        }
    };
    if get_web_login_config(&provider).is_none() {
        return (
            400,
            json!({"error": format!("Web login not supported for \"{provider}\"")}),
        );
    }
    match start_web_login(owner, &provider, &profile) {
        Ok(session) => (
            202,
            json!({
                "provider": provider,
                "profile": session.profile,
                "status": session.status,
            }),
        ),
        Err(error) => {
            let error = if error.is_empty() {
                "Failed to start login".to_owned()
            } else {
                error
            };
            (500, json!({"error": error}))
        }
    }
}

pub fn handle_post_raw(owner: &session::OwnerKey, body: &[u8]) -> (u16, Value) {
    match serde_json::from_slice::<Value>(body) {
        Ok(body) => handle_post(owner, &body),
        Err(_) => (500, json!({"error": "Failed to start login"})),
    }
}

pub fn handle_delete(owner: &session::OwnerKey, provider: Option<&str>) -> (u16, Value) {
    let Some(provider) = provider.filter(|provider| !provider.is_empty()) else {
        return (400, json!({"error": "provider is required"}));
    };
    (200, json!({"cancelled": cancel_web_login(owner, provider)}))
}

fn body_text(body: &Value, key: &str) -> String {
    body.get(key).map(js::string_or_empty).unwrap_or_default()
}

fn needs_save(data: &SessionData) -> bool {
    data.status == LoginStatus::Success
        && data
            .saved_connection_id
            .as_deref()
            .is_none_or(str::is_empty)
}

async fn save_success(pool: &SqlitePool, provider: &str, shared: &SharedSession) -> Option<String> {
    let credential = {
        let data = session::lock_session(shared);
        data.credential.clone().unwrap_or_default()
    };
    let config = get_web_login_config(provider);
    let identity = fetch_web_identity(provider, &credential).await;
    if identity.status == IdentityStatus::Invalid {
        let error = identity
            .error
            .clone()
            .filter(|error| !error.is_empty())
            .unwrap_or_else(|| "The captured session was rejected".to_owned());
        let mut data = session::lock_session(shared);
        data.status = LoginStatus::Error;
        data.error = Some(error.clone());
        return Some(error);
    }
    let email = identity.email;
    {
        let mut data = session::lock_session(shared);
        data.account_email = Some(email.clone());
    }
    match save::save_web_login_connection_unlocked(pool, provider, &credential, &email, config)
        .await
    {
        Ok(connection_id) => {
            let mut data = session::lock_session(shared);
            data.saved_connection_id = Some(connection_id);
            data.credential = None;
        }
        Err(error) => {
            let message = error.message();
            let mut data = session::lock_session(shared);
            data.status = LoginStatus::Error;
            data.error = Some(message);
        }
    }
    None
}

fn session_response(provider: &str, shared: &SharedSession) -> Value {
    let data = session::lock_session(shared);
    let profile = if data.profile.is_empty() {
        Value::Null
    } else {
        json!(data.profile)
    };
    let error = data.error.clone().filter(|error| !error.is_empty());
    let connection_id = data
        .saved_connection_id
        .clone()
        .filter(|connection_id| !connection_id.is_empty());
    let email = data.account_email.clone().filter(|email| !email.is_empty());
    let credential_preview = data
        .credential
        .as_deref()
        .filter(|credential| !credential.is_empty())
        .map(|credential| format!("{}…", credential.chars().take(10).collect::<String>()));
    json!({
        "provider": provider,
        "status": data.status,
        "profile": profile,
        "error": error,
        "connectionId": connection_id,
        "email": email,
        "credentialPreview": credential_preview,
    })
}
