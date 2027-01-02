// Per-provider browser login capture configs (port of webLoginConfig.js).

use super::js;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenKind {
    Cookie,
    LocalStorage,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialFrom {
    CookieHeader,
    LocalStorageValue,
}

#[derive(Clone, Copy)]
pub struct TokenSource {
    pub kind: TokenKind,
    pub name: &'static str,
    pub optional: bool,
    /// Mirrors source.validateCookie / source.validateToken.
    pub validate: Option<fn(&str) -> bool>,
}

#[derive(Clone, Copy)]
pub struct WebLoginConfig {
    pub login_url: &'static str,
    pub cookie_domain: &'static str,
    pub token_sources: &'static [TokenSource],
    pub credential_from: CredentialFrom,
    /// Mirrors config.validateToken.
    pub validate_token: Option<fn(&str) -> bool>,
}

const fn required_cookie(name: &'static str) -> TokenSource {
    TokenSource {
        kind: TokenKind::Cookie,
        name,
        optional: false,
        validate: None,
    }
}

const fn optional_cookie(name: &'static str) -> TokenSource {
    TokenSource {
        kind: TokenKind::Cookie,
        name,
        optional: true,
        validate: None,
    }
}

const fn validated_cookie(name: &'static str, validate: fn(&str) -> bool) -> TokenSource {
    TokenSource {
        kind: TokenKind::Cookie,
        name,
        optional: false,
        validate: Some(validate),
    }
}

pub fn validate_deepseek_token(value: &str) -> bool {
    if js::trim(value).is_empty() {
        return false;
    }
    let parsed = serde_json::from_str::<Value>(value).ok();
    let token = parsed
        .as_ref()
        .and_then(|parsed| parsed.get("value"))
        .and_then(Value::as_str)
        .unwrap_or(value);
    js::utf16_len(token) >= 20
}

pub fn validate_client_uat(value: &str) -> bool {
    js::number_from_str(value) > 0.0
}

static GROK_SOURCES: [TokenSource; 1] = [required_cookie("sso")];
static CHATGPT_SOURCES: [TokenSource; 1] = [required_cookie("__Secure-next-auth.session-token")];
static GEMINI_SOURCES: [TokenSource; 2] = [
    required_cookie("__Secure-1PSID"),
    optional_cookie("__Secure-1PSIDTS"),
];
static MUSE_SOURCES: [TokenSource; 4] = [
    required_cookie("hatch_sess"),
    optional_cookie("hatch_gw"),
    optional_cookie("hatch_vml"),
    optional_cookie("hatch_native_auth_device"),
];
static DEEPSEEK_SOURCES: [TokenSource; 1] = [TokenSource {
    kind: TokenKind::LocalStorage,
    name: "userToken",
    optional: false,
    validate: None,
}];
static UC_SOURCES: [TokenSource; 2] = [
    required_cookie("__client"),
    validated_cookie("__client_uat", validate_client_uat as fn(&str) -> bool),
];

static CONFIGS: [(&str, WebLoginConfig); 6] = [
    (
        "grok-web",
        WebLoginConfig {
            login_url: "https://grok.com/",
            cookie_domain: ".grok.com",
            token_sources: &GROK_SOURCES,
            credential_from: CredentialFrom::CookieHeader,
            validate_token: None,
        },
    ),
    (
        "chatgpt-web",
        WebLoginConfig {
            login_url: "https://chatgpt.com/",
            cookie_domain: ".chatgpt.com",
            token_sources: &CHATGPT_SOURCES,
            credential_from: CredentialFrom::CookieHeader,
            validate_token: None,
        },
    ),
    (
        "gemini-web",
        WebLoginConfig {
            login_url: "https://gemini.google.com/",
            cookie_domain: ".google.com",
            token_sources: &GEMINI_SOURCES,
            credential_from: CredentialFrom::CookieHeader,
            validate_token: None,
        },
    ),
    (
        "muse-web",
        WebLoginConfig {
            login_url: "https://muse.ai/",
            cookie_domain: ".muse.ai",
            token_sources: &MUSE_SOURCES,
            credential_from: CredentialFrom::CookieHeader,
            validate_token: None,
        },
    ),
    (
        "deepseek-web",
        WebLoginConfig {
            login_url: "https://chat.deepseek.com/sign_in",
            cookie_domain: ".deepseek.com",
            token_sources: &DEEPSEEK_SOURCES,
            credential_from: CredentialFrom::LocalStorageValue,
            validate_token: Some(validate_deepseek_token as fn(&str) -> bool),
        },
    ),
    (
        "uc-web",
        WebLoginConfig {
            login_url: "https://uncensored.com/",
            cookie_domain: ".uncensored.com",
            token_sources: &UC_SOURCES,
            credential_from: CredentialFrom::CookieHeader,
            validate_token: None,
        },
    ),
];

pub fn get_web_login_config(provider: &str) -> Option<&'static WebLoginConfig> {
    CONFIGS
        .iter()
        .find(|(id, _)| *id == provider)
        .map(|(_, config)| config)
}

pub fn list_web_login_providers() -> Vec<&'static str> {
    CONFIGS.iter().map(|(id, _)| *id).collect()
}

pub fn provider_display_name(provider: &str) -> String {
    crate::open_sse::providers::ALL
        .iter()
        .find(|entry| entry.id == provider)
        .map(|entry| entry.name.to_owned())
        .unwrap_or_else(|| provider.to_owned())
}
