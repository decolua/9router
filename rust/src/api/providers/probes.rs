use crate::lib::oauth::RefreshError;
use super::super::models;
use super::{
    AWS_PROVIDERS, NOT_FOUND, OLLAMA_LOCAL, TEST_FAILED, TEST_TIMEOUT, bad, compatible, create, db,
    failure, response, text, valid_specific_data,
};
use crate::open_sse::{
    lib::{NetworkPolicy, client},
    providers,
};
use axum::{
    Extension,
    body::{Bytes, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::time::timeout;
const INVALID: &str = "Invalid API key";
const FAILED: &str = "Provider request failed";
const UNSUPPORTED: &str = "Provider validation not supported";
const TIMEOUT: &str = "Provider request timed out";
const LIMIT: usize = 8 * 1024 * 1024;
const PARALLEL: usize = 4;
const NO_AUTH: &[&str] = &[
    "edge-tts",
    "google-tts",
    "local-device",
    "opencode",
    "searxng",
];
type Verdict = Result<(), &'static str>;
fn verdict(r: Verdict) -> Response {
    let mut result = json!({"valid":r.is_ok(),"error":r.err()});
    if r == Err(UNSUPPORTED) {
        result["unverified"] = json!(true);
    }
    response(StatusCode::OK, result)
}
fn secret(v: &str) -> Result<HeaderValue, &'static str> {
    let mut h = HeaderValue::from_str(v).map_err(|_| INVALID)?;
    h.set_sensitive(true);
    Ok(h)
}
pub(super) async fn validate(State(pool): State<SqlitePool>, bytes: Bytes) -> Response {
    let Ok(Value::Object(fields)) = serde_json::from_slice(&bytes) else {
        return bad("Invalid request body");
    };
    let body = Value::Object(fields);
    let required = "Provider and API key required";
    let Some(input) = text(&body["provider"]) else {
        return bad(required);
    };
    let entry = create::registered(input);
    let id = entry.map_or(input, |p| p.id);
    let data = &body["providerSpecificData"];
    if !valid_specific_data(id, data) {
        return bad("Invalid provider data");
    }
    let raw = body["apiKey"].as_str().unwrap_or_default();
    let vertex = super::VERTEX_PROVIDERS.contains(&id) && entry.is_some();
    if vertex && !raw.trim().is_empty() {
        if !missing_partner_project(id, raw, data)
            && !super::valid_vertex_key(id, raw, &data["projectId"], &data["location"])
        {
            return verdict(Err(INVALID));
        }
        // JSON credentials are checked locally; only raw keys may reach the key probe.
        if raw.trim_start().starts_with('{') {
            return verdict(Ok(()));
        }
    }
    if raw.chars().any(char::is_control)
        || (!body["apiKey"].is_null() && !body["apiKey"].is_string())
    {
        return bad(required);
    }
    if id == "xiaomi-mimo" && !raw.is_empty() {
        if !crate::open_sse::executors::mimo_cloud_key(raw) {
            return verdict(Err(INVALID));
        }
    }
    let key = raw.trim();
    if entry.is_some() && NO_AUTH.contains(&id) {
        return verdict(Ok(()));
    }
    if AWS_PROVIDERS.contains(&id) && entry.is_some() {
        let result = bedrock_identity(&pool, id, &body).await;
        return response(StatusCode::OK, result);
    }
    if key.is_empty() && id != OLLAMA_LOCAL {
        return bad(required);
    }
    let failed = || failure(StatusCode::INTERNAL_SERVER_ERROR, "Validation failed");
    let changed = || {
        response(
            StatusCode::CONFLICT,
            json!({"error":"Provider node changed","code":db::NODE_CHANGED}),
        )
    };
    let load_node = || {
        sqlx::query_as::<_, (String, String)>(
            "SELECT data,updatedAt FROM providerNodes WHERE id=?",
        )
        .bind(id)
        .fetch_optional(&pool)
    };
    let mut snapshot = None;
    let mut node = Value::Null;
    if let Some((_, missing)) = create::NODE_TYPES
        .iter()
        .find(|(prefix, _)| id.starts_with(*prefix))
    {
        let expected = match body.get("nodeUpdatedAt") {
            None => None,
            Some(Value::String(stamp)) if !stamp.trim().is_empty() => Some(stamp.as_str()),
            Some(_) => return bad("Invalid nodeUpdatedAt"),
        };
        let row = match load_node().await {
            Ok(Some(row)) => row,
            Ok(None) => return failure(StatusCode::NOT_FOUND, missing),
            Err(_) => return failed(),
        };
        if expected.is_some_and(|stamp| stamp != row.1.as_str()) {
            return changed();
        }
        let Ok(value) = serde_json::from_str::<Value>(&row.0) else {
            return failed();
        };
        node = value;
        snapshot = Some((row, missing));
    } else if entry.is_none() {
        return bad(UNSUPPORTED);
    }
    let Ok(settings) = db::get_settings(&pool).await else {
        return failed();
    };
    let mut routing = body.clone();
    if routing["providerSpecificData"].is_null() {
        routing["providerSpecificData"] = json!({});
    }
    if !RefreshError::direct_probe(&settings, id, &routing) {
        return verdict(Err("Proxy unavailable for provider validation"));
    }
    if vertex {
        return verdict(vertex_probe(key, missing_partner_project(id, key, data)).await.map(|_| ()));
    }
    let r = timeout(TEST_TIMEOUT, probe(id, key, data, &node))
        .await
        .unwrap_or(Err(TIMEOUT));
    if r == Err(UNSUPPORTED) {
        return bad(UNSUPPORTED);
    }
    if let (Ok(()), Some((checked, missing))) = (r, snapshot) {
        match load_node().await {
            Ok(Some(current)) if current == checked => {}
            Ok(Some(_)) => return changed(),
            Ok(None) => return failure(StatusCode::NOT_FOUND, missing),
            Err(_) => return failed(),
        }
    }
    verdict(r)
}
async fn plan_proxy(pool: &SqlitePool, row: &Value) -> Result<Option<String>, &'static str> {
    RefreshError::saved_proxy(pool, row, crate::open_sse::executors::GOOGLE_AI_PLAN).await
}

fn token_due(row: &Value) -> bool {
    const DEFAULT_LEAD_MS: i64 = 5 * 60 * 1000;
    const CLAUDE_LEAD_MS: i64 = 4 * 60 * 60 * 1000;
    let lead = if row["provider"] == "claude" { CLAUDE_LEAD_MS } else { DEFAULT_LEAD_MS };
    let expiry = if row["expiresAt"].is_null() { &row["tokenExpiresAt"] } else { &row["expiresAt"] };
    let millis = expiry.as_i64().map(|n| {
        if n < 1_000_000_000_000 { n.saturating_mul(1000) } else { n }
    }).or_else(|| chrono::DateTime::parse_from_rfc3339(expiry.as_str()?).ok().map(|t| t.timestamp_millis()));
    millis.is_some_and(|t| t < chrono::Utc::now().timestamp_millis() + lead)
}

fn stable_account(row: &Value) -> Value {
    let mut copy = row.clone();
    if let Some(fields) = copy.as_object_mut() {
        for key in ["accessToken", "refreshToken", "idToken", "expiresAt", "expiresIn",
            "tokenExpiresAt", "lastRefreshAt", "updatedAt", "lastUsedAt", "consecutiveUseCount"] {
            fields.remove(key);
        }
        if let Some(extra) = fields.get_mut("providerSpecificData").and_then(Value::as_object_mut) {
            extra.remove("refreshExpiresAt");
            if extra.is_empty() {
                fields.remove("providerSpecificData");
            }
        }
    }
    copy
}

pub(super) async fn test_free_account(
    pool: &SqlitePool,
    row: &mut Value,
    refreshed: &mut bool,
    pending: &mut bool,
) -> Result<(), String> {
    const REVOKED: &str = "Token invalid or revoked";
    let provider = match row["provider"].as_str() {
        Some("claude") if row["authType"] == "oauth" => "claude",
        Some("kiro") if row["providerSpecificData"]["authMethod"] != "api_key" => "kiro",
        Some("gemini-cli") => "gemini-cli",
        Some("antigravity") => "antigravity",
        Some("google-ai-plan") => "google-ai-plan",
        Some("codex") => "codex",
        Some(provider @ ("kimi" | "kimi-coding" | "cursor" | "kilocode" | "cline"
            | "codebuddy-cn" | "codebuddy-intl" | "grok-cli" | "nous"
            | "opencode-go" | "opencode-zen")) => provider,
        _ => return free_connection(pool, row).await,
    };
    if row["authType"] != "oauth" || row["isActive"] != true || text(&row["accessToken"]).is_none() {
        return free_connection(pool, row).await;
    }
    if matches!(provider, "cursor" | "codebuddy-cn" | "codebuddy-intl") {
        return Ok(());
    }
    let has_refresh = text(&row["refreshToken"]).is_some();
    let due = token_due(row);
    let builder = provider == "kiro" && row["providerSpecificData"]["authMethod"] == "builder-id";
    if builder {
        let extra = &row["providerSpecificData"];
        if extra["region"] != "us-east-1" || text(&extra["kiroAccountBinding"]).is_none()
            || !matches!(extra.get("kiroRefreshPending"), None | Some(Value::Bool(false)))
        {
            return Err("Provider test not supported for this account".into());
        }
        if !due {
            RefreshError::saved_proxy(pool, row, provider).await?;
            return Ok(());
        }
    }
    let check_expiry = matches!(provider, "claude" | "kiro" | "kimi" | "kimi-coding");
    let refreshable = matches!(
        provider,
        "claude" | "codex" | "gemini-cli" | "antigravity" | "google-ai-plan" | "kiro"
            | "kimi" | "kimi-coding" | "cline" | "grok-cli" | "nous"
            | "opencode-go" | "opencode-zen"
    );
    if check_expiry && !due {
        return Ok(());
    }
    if !due || !has_refresh || !refreshable {
        if check_expiry && due {
            return Err("Token expired".into());
        }
        let result = free_connection(pool, row).await;
        if !refreshable || !has_refresh || !matches!(&result, Err(e) if e == REVOKED) {
            return result;
        }
    }
    // Resolve the route on the worker after it rechecks the saved account.
    let failure = if due { "Token expired and refresh failed" } else { REVOKED };
    *pending = true;
    let outcome = crate::lib::oauth::check_and_refresh_token(pool, row, true).await;
    *pending = false;
    if !matches!(outcome, Ok(true)) {
        return Err(failure.into());
    }
    let current = db::get_provider_connection_by_id(pool, row["id"].as_str().ok_or(FAILED)?)
        .await.map_err(|_| FAILED)?.ok_or(NOT_FOUND)?;
    let mut expected = stable_account(row);
    if builder {
        // The worker clears its reservation and may bind a previously absent profile.
        let extra = &mut expected["providerSpecificData"];
        extra["kiroRefreshPending"] = Value::Bool(false);
        let profile = &current["providerSpecificData"]["profileArn"];
        if (extra["profileArn"].is_null() || extra["profileArn"] == "") && text(profile).is_some() {
            extra["profileArn"] = profile.clone();
        }
    }
    if expected != stable_account(&current) || text(&current["accessToken"]).is_none()
        || current["lastRefreshAt"].is_null() || current["lastRefreshAt"] == row["lastRefreshAt"]
    {
        return Err("Connection changed".into());
    }
    let changed = row["accessToken"] != current["accessToken"];
    *row = current;
    *refreshed = true;
    if check_expiry {
        return Ok(());
    }
    if !due && !changed {
        return Err(REVOKED.into());
    }
    free_connection(pool, row).await
}

pub(super) async fn free_connection(pool: &SqlitePool, row: &Value) -> Result<(), String> {
    const CLAUDE_USAGE: &str = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
    const CODEX_USAGE: &str = "https://chatgpt.com/backend-api/wham/usage";
    const QODER_PROFILE: &str = "https://openapi.qoder.sh/api/v1/userinfo";
    const QODER_CN_PROFILE: &str = "https://openapi.qoder.com.cn/api/v1/userinfo";
    const KIMCHI_VALIDATION: &str = "https://api.cast.ai/v1/llm/openai/supported-providers";
    const DESIGN_MODELS: &str = "https://amr-link.open-design.ai/v1/models";
    const GITHUB_PROFILE: &str = "https://api.github.com/user";
    const LIMITS: &str = "https://codewhisperer.us-east-1.amazonaws.com/getUsageLimits?isEmailRequired=true&origin=AI_EDITOR&resourceType=AGENTIC_REQUEST";
    const MODELS: &str = "https://api.xiaomimimo.com/v1/models";
    const ASSIST: &str = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
    const KILO_PROFILE: &str = "https://api.kilo.ai/api/profile";
    const CLINE_ME: &str = "https://api.cline.bot/api/v1/users/me";
    const GROK_USER: &str = "https://cli-chat-proxy.grok.com/v1/user";
    const NOUS_CHAT: &str = "https://inference-api.nousresearch.com/v1/chat/completions";
    const OPENCODE_USER: &str = "https://opencode.ai/console/api/user";
    const ANTIGRAVITY_AGENT: &str = "antigravity/hub/2.33.0 darwin/arm64";
    const GEMINI_AGENT: &str = "google-api-nodejs-client/9.15.1 gemini-cli/0.34.0";
    let provider = row["provider"].as_str().ok_or(UNSUPPORTED)?;
    let auth = row["authType"].as_str().ok_or(UNSUPPORTED)?;
    if row["isActive"] != true {
        return Err("Provider test not supported for this account".into());
    }
    if matches!(provider, "cursor" | "codebuddy-cn" | "codebuddy-intl") {
        return text(&row["accessToken"]).map(|_| ()).ok_or_else(|| "No access token".into());
    }
    if matches!(provider, "kimi" | "kimi-coding") && auth == "oauth" {
        text(&row["accessToken"]).ok_or("No access token")?;
        return if token_due(row) { Err("Token expired".into()) } else { Ok(()) };
    }
    if super::is_plan_oauth(row) {
        return google_plan(pool, row).await;
    }
    if provider == "xiaomi-mimo" && matches!(auth,"oauth" | "api_key" | "apikey") {
        let proxy=RefreshError::saved_proxy(pool,row,provider).await?;
        let policy=NetworkPolicy {proxy:proxy.as_deref(),..Default::default()};
        if let Some(session) = crate::open_sse::executors::MimoSession::load(row, &policy).await
            .map_err(|_| "Invalid or expired Xiaomi service session")?
        {
        let id=row["id"].as_str().ok_or(FAILED)?;
        if db::get_provider_connection_by_id(pool,id).await.map_err(|_|FAILED)?.as_ref()!=Some(row) {
            return Err("Connection changed".into());
        }
        let mut res=session.usage(&policy).await.map_err(|_|FAILED)?;
        if matches!(res.status().as_u16(),401|403) {return Err("Xiaomi service session expired".into());}
        if !res.status().is_success() {return Err(FAILED.into());}
        let mut bytes=Vec::new();
        const MAX_USAGE:usize=1024*1024;
        while let Some(chunk)=res.chunk().await.map_err(|_|FAILED)? {
            if chunk.len()>MAX_USAGE-bytes.len() {return Err(FAILED.into());}
            bytes.extend_from_slice(&chunk);
        }
        let data:Value=serde_json::from_slice(&bytes).map_err(|_|FAILED)?;
        if data["code"]!=0 || !data["data"]["percent"].is_number() {return Err(FAILED.into());}
        return Ok(());
        }
    }
    let (endpoint, field) = match (provider, auth) {
        ("claude", "oauth") => (CLAUDE_USAGE, "accessToken"),
        ("codex", "oauth" | "access_token") => (CODEX_USAGE, "accessToken"),
        ("github", "oauth") => (GITHUB_PROFILE, "accessToken"),
        ("kimchi", "oauth") => (KIMCHI_VALIDATION, "accessToken"),
        ("kimchi", "apikey") => (KIMCHI_VALIDATION, "apiKey"),
        ("qoder", "oauth") => (QODER_PROFILE, "accessToken"),
        ("qoder-cn", "oauth") => (QODER_CN_PROFILE, "accessToken"),
        ("opendesign-go", "oauth") => (DESIGN_MODELS, "accessToken"),
        ("muse", "oauth") => ("https://api.meta.ai/v1/models", "accessToken"),
        ("gemini-cli", "oauth") => (ASSIST, "accessToken"),
        ("antigravity", "oauth") => (ASSIST, "accessToken"),
        ("kiro", "oauth" | "api_key") => (LIMITS, "accessToken"),
        ("kiro", "apikey") => (LIMITS, "apiKey"),
        ("xiaomi-mimo", "api_key" | "oauth") => (MODELS, "accessToken"),
        ("xiaomi-mimo", "apikey") => (MODELS, "apiKey"),
        ("kilocode", "oauth") => (KILO_PROFILE, "accessToken"),
        ("cline", "oauth") => (CLINE_ME, "accessToken"),
        ("grok-cli", "oauth") => (GROK_USER, "accessToken"),
        ("nous", "oauth") => (NOUS_CHAT, "accessToken"),
        ("opencode-go", "oauth" | "api_key") => (OPENCODE_USER, "accessToken"),
        ("opencode-zen", "oauth") => (OPENCODE_USER, "accessToken"),
        _ => return Err(UNSUPPORTED.into()),
    };
    let key = if provider == "nous" {
        text(&row["apiKey"]).or_else(|| text(&row["accessToken"]))
    } else {
        text(&row[field])
    }.ok_or(if matches!(provider, "claude" | "codex" | "github" | "cline" | "grok-cli"
        | "kilocode" | "nous" | "opencode-go" | "opencode-zen")
        || (provider, auth) == ("kimchi", "oauth")
    {
        "No access token"
    } else {
        "Missing credentials"
    })?;
    if provider == "opendesign-go"
        && (key.trim().starts_with("vela_ctrl_")
            || text(&row["providerSpecificData"]["opendesignControlKey"]).map(str::trim) == Some(key.trim()))
    {
        return Err(INVALID.into());
    }
    if provider == "xiaomi-mimo" && !crate::open_sse::executors::mimo_cloud_key(key) {
        return Err(INVALID.into());
    }
    let proxy = RefreshError::saved_proxy(pool, row, provider).await?;
    let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
    let url = reqwest::Url::parse(endpoint).map_err(|_| FAILED)?;
    let http = client(&url, &policy, true).await.map_err(|_| FAILED)?;
    let request = match provider {
        "claude" => http.get(url)
            .header("anthropic-beta", "oauth-2025-04-20")
            .header("anthropic-version", "2023-06-01")
            .header("user-agent", "claude-cli/2.1.337 (external, cli)"),
        "github" => http.get(url).header("user-agent", "9Router"),
        "kimchi" => {
            let status = http.get(url)
                .header("user-agent", "kimchi/0.1.40")
                .header("accept", "application/json")
                .bearer_auth(key)
                .send().await.map_err(|_| FAILED)?.status();
            return match status.as_u16() {
                200..=299 => Ok(()),
                401 | 403 if auth == "apikey" => Err(INVALID.into()),
                401 => Err("Token invalid or revoked".into()),
                403 => Err("Access denied".into()),
                code => Err(format!("API returned {code}")),
            };
        }
        "qoder" | "qoder-cn" | "opendesign-go" => http.get(url),
        "muse" => http.get(url).header("x-api-version", "1.0.0"),
        "codex" => {
            const MAX_WORKSPACE_LEN: usize = 128;
            let extra = &row["providerSpecificData"];
            let mut req = http.get(url);
            for field in ["workspaceId", "accountId", "chatgptAccountId"] {
                if extra[field].is_null() || extra[field] == "" {
                    continue;
                }
                let id = extra[field].as_str().ok_or(FAILED)?;
                if id.len() > MAX_WORKSPACE_LEN
                    || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                {
                    return Err(FAILED.into());
                }
                req = req.header("chatgpt-account-id", id);
                break;
            }
            req
        }
        "gemini-cli" | "antigravity" => http.post(url)
            .header(
                "user-agent",
                if provider == "antigravity" { ANTIGRAVITY_AGENT } else { GEMINI_AGENT },
            )
            .json(&json!({"metadata":{
                "ideType":"IDE_UNSPECIFIED", "platform":"PLATFORM_UNSPECIFIED", "pluginType":"GEMINI"
            }})),
        "kiro" => {
            let extra = &row["providerSpecificData"];
            let seed = text(&extra["clientId"]).or_else(|| text(&extra["profileArn"])).unwrap_or(key);
            let machine: String = ring::digest::digest(&ring::digest::SHA256, seed.as_bytes())
                .as_ref().iter().map(|b| format!("{b:02x}")).collect();
            let identity = format!("KiroIDE-1.4.154-{machine}");
            let req = http.get(url)
                .header("user-agent", format!("aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererruntime#1.0.0 m/N,E {identity}"))
                .header("x-amz-user-agent", format!("aws-sdk-js/1.0.0 {identity}"));
            if auth != "oauth" || extra["authMethod"] == "api_key" {
                req.header("tokentype", "API_KEY")
            } else if extra["authMethod"] == "external_idp" {
                req.header("tokentype", "EXTERNAL_IDP")
            } else {
                req
            }
        }
        "xiaomi-mimo" => http.get(url).header("x-mimo-source", "mimocode-cli"),
        "cline" => {
            let token = key.trim();
            let auth_token = if token.to_ascii_lowercase().starts_with("workos:") {
                token.to_owned()
            } else if token.starts_with("eyJ")
                && token.split_once('.').is_some_and(|(head, body)| {
                    let valid = |part: &str| !part.is_empty()
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
                    valid(&head[3..]) && valid(body.split('.').next().unwrap_or(""))
                })
            {
                format!("workos:{token}")
            } else {
                token.to_owned()
            };
            let platform = match std::env::consts::OS {
                "macos" => "darwin",
                "windows" => "win32",
                other => other,
            };
            let version = env!("CARGO_PKG_VERSION");
            http.get(url)
                .header("http-referer", "https://cline.bot")
                .header("x-title", "Cline")
                .header("user-agent", format!("9Router/{version}"))
                .header("x-platform", platform)
                .header("x-platform-version", "unknown")
                .header("x-client-type", "9router")
                .header("x-client-version", version)
                .header("x-core-version", version)
                .header("x-is-multiroot", "false")
                .header("authorization", secret(&format!("Bearer {auth_token}"))?)
        }
        "kilocode" => http.get(url),
        "grok-cli" => http.get(url)
            .header("user-agent", "grok-shell/1.0.44 (linux; x86_64)")
            .header("x-grok-client-identifier", "grok-shell")
            .header("x-grok-client-version", "1.0.44"),
        "nous" => http.post(url).header("content-type", "application/json").json(&json!({
            "model": "poolside/laguna-xs-2.1:free",
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
            "stream": false
        })),
        "opencode-go" | "opencode-zen" => http.get(url)
            .header("user-agent", "opencode/1.18.31"),
        _ => return Err(UNSUPPORTED.into()),
    };
    if provider == "muse" {
        ensure_current(pool, row).await?;
    }
    let request = if provider == "cline" { request } else { request.bearer_auth(key) };
    if matches!(provider, "cline" | "kilocode" | "grok-cli" | "nous" | "opencode-go" | "opencode-zen") {
        let status = request.send().await.map_err(|_| FAILED)?.status().as_u16();
        return match status {
            200..=299 => Ok(()),
            402 if provider == "grok-cli" => Ok(()),
            401 => Err("Token invalid or revoked".into()),
            403 => Err("Access denied".into()),
            code => Err(format!("API returned {code}")),
        };
    }
    verify_account_response(provider, request).await
}

async fn verify_account_response(provider: &str, request: reqwest::RequestBuilder) -> Result<(), String> {
    let accept = if provider == "github" { "application/vnd.github+json" } else { "application/json" };
    let mut res = request.header("accept", accept).send().await.map_err(|_| FAILED)?;
    let status = res.status().as_u16();
    // Cloud Code probes accept any 2xx: loadCodeAssist succeeds even before a project is provisioned.
    if matches!(provider, "gemini-cli" | "antigravity") && (200..=299).contains(&status) {
        return Ok(());
    }
    match status {
        200 => {}
        201..=299 if provider == "muse" => {}
        401 if provider == "xiaomi-mimo" => return Err(INVALID.into()),
        401 => return Err("Token invalid or revoked".into()),
        403 => return Err("Access denied".into()),
        code => return Err(format!("API returned {code}")),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
        if chunk.len() > LIMIT - bytes.len() {
            return Err(FAILED.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
    let verified = match provider {
        "github" => data["id"].as_u64().is_some_and(|id| id > 0)
            && text(&data["login"]).is_some() && data["message"].is_null(),
        "codex" => data["message"].is_null() && data["ok"] != false
            && [&data["rate_limit"], &data["rate_limits"], &data["rate_limits_by_limit_id"]["codex"]]
                .into_iter().any(|entry| {
                    let limits = entry.get("rate_limit").unwrap_or(entry);
                    limits["limit_reached"].is_boolean()
                        || limits["primary_window"]["used_percent"].as_f64().is_some_and(|n| n >= 0.0)
                }),
        "claude" => data.as_object().is_some_and(|windows| {
            windows.iter().any(|(name, window)| {
                (matches!(name.as_str(), "five_hour" | "seven_day") || name.starts_with("seven_day_"))
                    && window["utilization"].as_f64().is_some_and(|used| used >= 0.0)
            })
        }),
        "kiro" => data["usageBreakdownList"].as_array().is_some_and(|rows| {
            rows.iter().any(|r| text(&r["resourceType"]).is_some())
        }) || text(&data["userInfo"]["userId"]).is_some(),
        "qoder" | "qoder-cn" => ["name", "username", "email", "user_id", "id"]
            .iter().any(|&field| text(&data[field]).is_some())
            || data["id"].as_u64().is_some_and(|id| id > 0),
        "muse" if data["ok"] == false || !data["errors"].is_null() && !data["errors"].as_array().is_some_and(Vec::is_empty) => false,
        "xiaomi-mimo" | "opendesign-go" | "muse" => data["data"].as_array().is_some_and(|rows| {
            rows.iter().any(|r| text(&r["id"]).is_some())
        }),
        _ => false,
    };
    if !verified || !data["error"].is_null() || data["success"] == false {
        return Err(FAILED.into());
    }
    Ok(())
}

pub(super) async fn google_plan(pool: &SqlitePool, row: &Value) -> Result<(), String> {
    use crate::lib::oauth::Provider;
    const URL: &str = "https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota";
    const AUTH: &str = "Google AI Plan authorization required";
    const ACCEPTED: [&str; 3] = [
        "not supported for per-user quota",
        "aren't supported for this request",
        "isn't supported for this request",
    ];
    if row["isActive"] != true || Provider::verified_plan_token(row).is_none() {
        return Err(AUTH.into());
    }
    let proxy = plan_proxy(pool, row).await?;
    let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
    let url = reqwest::Url::parse(URL).map_err(|_| FAILED)?;
    let http = client(&url, &policy, true).await.map_err(|_| FAILED)?;
    let token = Provider::verified_plan_token(row).ok_or(AUTH)?;
    let mut res = http.get(url).bearer_auth(token)
        .header("accept", "application/json")
        .header("user-agent", "opencode/2.5.1")
        .send().await.map_err(|_| FAILED)?;
    match res.status().as_u16() {
        200..=299 => {}
        401 => return Err("Token invalid or revoked".into()),
        403 => return Err("Access denied".into()),
        400 => {
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
                if chunk.len() > LIMIT - bytes.len() {
                    return Err(FAILED.into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let body = std::str::from_utf8(&bytes).map_err(|_| FAILED)?.to_ascii_lowercase();
            if !ACCEPTED.iter().any(|pattern| body.contains(*pattern)) {
                return Err("API returned 400".into());
            }
        }
        code => return Err(format!("API returned {code}")),
    }
    Provider::verified_plan_token(row).ok_or(AUTH)?;
    Ok(())
}

pub(super) fn bedrock_profile_or_sso(scope: &Value) -> bool {
    ["profile", "awsProfile", "ssoSession", "ssoStartUrl", "sso"]
        .into_iter()
        .any(|key| !scope[key].is_null() && scope[key] != "")
        || ["authMethod", "authType", "credentialSource"]
            .into_iter()
            .any(|key| {
                scope[key].as_str().map(str::trim).is_some_and(|mode| {
                    mode.eq_ignore_ascii_case("profile") || mode.eq_ignore_ascii_case("sso")
                })
            })
}

pub(super) async fn bedrock_identity(pool: &SqlitePool, provider: &str, body: &Value) -> Value {
    use crate::open_sse::lib::TransportError;
    let unverified = |message: &str| json!({
        "valid":false,"unverified":true,"error":message,
        "diagnosis":{"type":"aws_identity_unverified","source":"local","message":message}
    });
    let data = &body["providerSpecificData"];
    let profile = text(&data["profile"]).is_some();
    if bedrock_profile_or_sso(body) || (!profile && bedrock_profile_or_sso(data)) {
        return unverified("A named AWS profile is required for SSO");
    }
    const CONFIG: &str = "Missing or invalid AWS configuration";
    if !valid_specific_data(provider, data) || (!profile && (text(&body["apiKey"]).is_none()
        || text(&data["accessKeyId"]).is_none()))
    {
        return unverified(CONFIG);
    }
    let Ok(settings) = db::get_settings(pool).await else {
        return unverified("Provider settings unavailable");
    };
    const PROXY: &str = "Proxy unavailable for provider validation";
    if !RefreshError::direct_probe(&settings, provider, body) {
        return unverified(PROXY);
    }
    match NetworkPolicy::default().probe_bedrock_identity(body).await {
        Ok(true) => json!({"valid":true,"error":null,"diagnosis":{
            "type":"aws_identity","source":"provider",
            "message":"AWS identity confirmed; model access not tested"
        }}),
        Ok(false) => unverified("AWS did not confirm the credentials"),
        Err(TransportError::UnsupportedProvider) => unverified("AWS profile not enabled by the host administrator"),
        Err(TransportError::ProxyUnavailable) => unverified(PROXY),
        Err(TransportError::Timeout) => unverified("AWS credential probe timed out"),
        Err(TransportError::InvalidRequest | TransportError::InvalidDestination) => unverified(CONFIG),
        Err(_) => unverified(FAILED),
    }
}

pub(super) fn missing_partner_project(id: &str, key: &str, data: &Value) -> bool {
    // Partner endpoints always use locations/global, so any stored location is inert.
    id == "vertex-partner" && (data["projectId"].is_null() || data["projectId"] == "")
        && !key.trim_start().starts_with('{')
        && super::valid_vertex_key("vertex", key, &Value::Null, &Value::Null)
}

pub(super) async fn vertex_probe(key: &str, resolve: bool) -> Result<Option<String>, &'static str> {
    NetworkPolicy::default().probe_vertex_key(key, resolve).await
}

impl NetworkPolicy<'_> {
    pub(crate) async fn probe_vertex_key(&self, key: &str, resolve: bool) -> Result<Option<String>, &'static str> {
        const TARGET: &str = "https://aiplatform.googleapis.com/v1/publishers/google/models/__probe__:generateContent";
        const MISSING: &str = "Could not resolve Vertex project ID; enter it manually";
        const MAX_ERROR: usize = 64 * 1024;
        timeout(TEST_TIMEOUT, async {
            let url = reqwest::Url::parse(TARGET).map_err(|_| FAILED)?;
            let http = client(&url, self, true).await.map_err(|_| FAILED)?;
            let mut res = http.post(url).header("x-goog-api-key", secret(key)?)
                .json(&json!({})).send().await.map_err(|_| FAILED)?;
            match res.status().as_u16() {
                401 => return Err(INVALID),
                403 => return Err("Access denied"),
                404 if resolve => (),
                200..=299 | 404 if !resolve => return Ok(None),
                429 => return Err("API rate limit exceeded"),
                _ => return Err(FAILED),
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
                if bytes.len() + chunk.len() > MAX_ERROR { return Err(MISSING); }
                bytes.extend_from_slice(&chunk);
            }
            let body: Value = serde_json::from_slice(&bytes).map_err(|_| MISSING)?;
            let error = body.get(0).unwrap_or(&body);
            let (project, _) = error["error"]["message"].as_str()
                .and_then(|msg| msg.split_once("projects/"))
                .and_then(|(_, path)| path.split_once('/')).ok_or(MISSING)?;
            let value = json!(project);
            NetworkPolicy::vertex_project("vertex-partner", None, &value, &Value::Null, false)
                .map_err(|_| MISSING)?;
            Ok(Some(project.to_owned()))
        }).await.unwrap_or(Err(TIMEOUT))
    }
}

fn base(v: &Value) -> Result<&str, &'static str> {
    let root = text(v).ok_or("Missing base URL")?;
    if !root.starts_with("https://")
        || root.starts_with("https:///")
        || root.contains(['?', '#', '@', '\\'])
        || root.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(FAILED);
    }
    Ok(root.trim_end_matches('/'))
}
async fn send(
    target: &str,
    headers: &HeaderMap,
    payload: Option<Value>,
) -> Result<u16, &'static str> {
    let url = reqwest::Url::parse(target).map_err(|_| FAILED)?;
    let http = client(&url, &NetworkPolicy::default(), false)
        .await
        .map_err(|_| FAILED)?;
    let req = match payload {
        Some(body) => http.post(url).json(&body),
        None => http.get(url),
    };
    let status = req
        .headers(headers.clone())
        .send()
        .await
        .map_err(|_| FAILED)?
        .status();
    if status.is_server_error() {
        return Err("Provider service unavailable");
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err("API rate limit exceeded");
    }
    if status.is_redirection() {
        return Err(FAILED);
    }
    Ok(status.as_u16())
}
fn messages_url(root: &str) -> String {
    let root = root.trim_end_matches('/');
    let root = root.strip_suffix("/messages").unwrap_or(root);
    format!("{}/v1/messages", root.strip_suffix("/v1").unwrap_or(root))
}

async fn anthropic_probe(http: reqwest::Client, url: reqwest::Url, key: &str, model: Option<&str>, custom: bool) -> Verdict {
    let mut request = http.post(url).header("x-api-key", secret(key)?)
        .header("anthropic-version", "2023-06-01")
        .json(&chat(model.unwrap_or("claude-3-haiku-20240307")));
    if custom { request = request.bearer_auth(key); }
    // JS only rejects on 401 (plain "anthropic") or 401+403 (anthropic-compatible-*);
    // any other status (400/404/429/5xx) still proves the key was accepted.
    match request.send().await.map_err(|_| FAILED)?.status().as_u16() {
        401 => Err(INVALID),
        403 if custom => Err("Access denied"),
        _ => Ok(()),
    }
}

pub(super) async fn check_messages(root: &str, key: &str, model: Option<&str>) -> Verdict {
    let url = reqwest::Url::parse(&messages_url(root)).map_err(|_| FAILED)?;
    let http = client(&url, &NetworkPolicy::default(), false).await.map_err(|_| FAILED)?;
    anthropic_probe(http, url, key, model, true).await
}

fn accepted(status: u16) -> Verdict {
    match status {
        401 => Err(INVALID),
        403 => Err("Access denied"),
        404 => Err("API returned 404: endpoint not found"),
        _ => Ok(()),
    }
}
fn chat(model: &str) -> Value {
    json!({"model":model,"max_tokens":1,"messages":[{"role":"user","content":"test"}]})
}
pub(super) fn strict_key(id: &str) -> bool {
    matches!(id, "siliconflow" | "hyperbolic" | "assemblyai" | "nanobanana" | "chutes" | "deepgram")
}

async fn ensure_current(pool: &SqlitePool, row: &Value) -> Result<(), String> {
    let id = text(&row["id"]).ok_or("Connection changed")?;
    let mut current = db::get_provider_connection_by_id(pool, id).await
        .map_err(|_| FAILED)?.ok_or("Connection changed")?;
    for field in ["lastUsedAt", "consecutiveUseCount"] {
        if let Some(value) = row.get(field) {
            current[field] = value.clone();
        } else if let Some(fields) = current.as_object_mut() {
            fields.remove(field);
        }
    }
    if current["isActive"] != true || &current != row {
        return Err("Connection changed".into());
    }
    Ok(())
}

pub(super) fn saved_key_url(id: &str) -> Option<&'static str> {
    Some(match id {
        "anthropic" => "https://api.anthropic.com/v1/messages",
        "vercel-ai-gateway" => "https://ai-gateway.vercel.sh/v1/models",
        "openai" => "https://api.openai.com/v1/models",
        "ollama" => "https://ollama.com/api/tags",
        "deepseek" => "https://api.deepseek.com/models",
        "groq" => "https://api.groq.com/openai/v1/models",
        "mistral" => "https://api.mistral.ai/v1/models",
        "xai" => "https://api.x.ai/v1/models",
        "nvidia" => "https://integrate.api.nvidia.com/v1/models",
        "perplexity" => "https://api.perplexity.ai/models",
        "together" => "https://api.together.xyz/v1/models",
        "fireworks" => "https://api.fireworks.ai/inference/v1/models",
        "cerebras" => "https://api.cerebras.ai/v1/models",
        "cohere" => "https://api.cohere.ai/v1/models",
        "nebius" => "https://api.studio.nebius.ai/v1/models",
        "openrouter" => "https://openrouter.ai/api/v1/auth/key",
        "gemini" => "https://generativelanguage.googleapis.com/v1/models",
        "siliconflow" => "https://api.siliconflow.com/v1/models",
        "hyperbolic" => "https://api.hyperbolic.xyz/v1/models",
        "assemblyai" => "https://api.assemblyai.com/v1/account",
        "nanobanana" => "https://api.nanobananaapi.ai/v1/models",
        "chutes" => "https://llm.chutes.ai/v1/models",
        "deepgram" => "https://api.deepgram.com/v1/projects",
        "muse" => "https://api.meta.ai/v1/models",
        "xiaomi-tokenplan" => "https://token-plan-sgp.xiaomimimo.com/v1/models",
        _ => return None,
    })
}

pub(super) struct SavedKeyError {
    pub(super) internal: String,
    public: Option<&'static str>,
}

impl SavedKeyError {
    pub(super) fn public_message(&self) -> &str {
        match self.public { Some(message) => message, None => &self.internal }
    }
}

impl From<&'static str> for SavedKeyError {
    fn from(message: &'static str) -> Self {
        Self { internal: message.into(), public: None }
    }
}

async fn ollama_probe(data: &Value) -> Verdict {
    const LOCAL: &str = "http://localhost:11434";
    let raw = match &data["baseUrl"] {
        Value::Null => "",
        Value::String(value) => value.trim().trim_end_matches('/'),
        _ => return Err(FAILED),
    };
    let origin = match raw {
        "" | LOCAL => LOCAL,
        "http://127.0.0.1:11434" | "http://[::1]:11434" => raw,
        _ => base(&data["baseUrl"])?,
    };
    let url = reqwest::Url::parse(&format!("{origin}/api/tags")).map_err(|_| FAILED)?;
    let policy = NetworkPolicy {
        local_origin: origin.starts_with("http://").then_some(origin),
        ..Default::default()
    };
    let http = client(&url, &policy, false).await.map_err(|_| FAILED)?;
    let status = http.get(url).send().await.map_err(|_| FAILED)?.status();
    if status.is_success() { Ok(()) } else { Err("Ollama not reachable") }
}

async fn azure_probe(key: &str, data: &Value, policy: &NetworkPolicy<'_>, saved: bool) -> Verdict {
    const INVALID_AZURE: &str = "Invalid API key or Azure configuration";
    let deployment = match &data["deploymentMode"] {
        mode if mode == "pool" => data["enabledModels"].as_array()
            .and_then(|names| names.iter().find_map(text)).ok_or(INVALID_AZURE)?,
        mode if mode.is_null() || mode == "fixed" => "",
        _ => return Err(INVALID_AZURE),
    };
    if key.is_empty() { return Err(INVALID_AZURE); }
    let url = crate::open_sse::executors::azure_destination(data, deployment)
        .map_err(|_| INVALID_AZURE)?;
    let http = client(&url, policy, false).await.map_err(|_| FAILED)?;
    let mut req = http.post(url).header("api-key", secret(key)?);
    if let Some(org) = text(&data["organization"]) {
        req = req.header("openai-organization", secret(org)?);
    }
    let mut body = json!({"messages":[{"role":"user","content":"test"}]});
    body[if saved { "max_completion_tokens" } else { "max_tokens" }] = 1.into();
    // JS only rejects on 401/403 — 404/429/5xx still prove the key was accepted.
    match req.json(&body).send().await.map_err(|_| FAILED)?.status().as_u16() {
        401 | 403 => Err(INVALID_AZURE),
        300..=399 => Err(FAILED),
        _ => Ok(()),
    }
}

pub(super) async fn saved_key(pool: &SqlitePool, row: &Value, id: &str) -> Result<(), SavedKeyError> {
    if row["isActive"] != true {
        return Err("Provider test not supported for this account".into());
    }
    if id == OLLAMA_LOCAL {
        let settings = db::get_settings(pool).await.map_err(|_| FAILED)?;
        if !RefreshError::direct_probe(&settings, id, row) { return Err("Proxy unavailable for provider validation".into()); }
        ensure_current(pool, row).await.map_err(|internal| SavedKeyError { internal, public: None })?;
        return ollama_probe(&row["providerSpecificData"]).await.map_err(SavedKeyError::from);
    }
    let key = text(&row["apiKey"]).ok_or(INVALID)?;
    let mut account = row.clone();
    if account["providerSpecificData"].is_null() {
        account["providerSpecificData"] = json!({});
    }
    let proxy = RefreshError::saved_proxy(pool, &account, id).await?;
    let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
    if id == "azure" {
        ensure_current(pool, row).await.map_err(|internal| SavedKeyError { internal, public: None })?;
        return azure_probe(key, &account["providerSpecificData"], &policy, true).await.map_err(SavedKeyError::from);
    }
    let url = reqwest::Url::parse(saved_key_url(id).ok_or(UNSUPPORTED)?).map_err(|_| FAILED)?;
    let http = client(&url, &policy, true).await.map_err(|_| FAILED)?;
    if id == "anthropic" {
        return anthropic_probe(http, url, key, None, false).await.map_err(SavedKeyError::from);
    }
    let request = match id {
        "gemini" => http.get(url).header("x-goog-api-key", secret(key)?),
        "deepgram" => http.get(url).header("authorization", secret(&format!("Token {key}"))?),
        _ => http.get(url).bearer_auth(key),
    };
    if strict_key(id) {
        ensure_current(pool, row).await.map_err(|internal| SavedKeyError { internal, public: None })?;
    }
    match request.send().await.map_err(|_| FAILED)?.status().as_u16() {
        200..=299 => Ok(()),
        403 if strict_key(id) => Err(INVALID.into()),
        401 => Err(INVALID.into()),
        403 => Err("Access denied".into()),
        code => Err(SavedKeyError {
            internal: format!("API returned {code}"),
            public: (strict_key(id) && matches!(code, 429 | 500..=599)).then_some(INVALID),
        }),
    }
}

pub(super) async fn probe(id: &str, key: &str, data: &Value, node: &Value) -> Verdict {
    let mut h = HeaderMap::new();
    if !key.is_empty() {
        h.insert("authorization", secret(&format!("Bearer {key}"))?);
    }
    let default = providers::models(id)
        .and_then(|m| m.first())
        .map_or("test", |m| m.id);
    let mut fallback = None;
    let target: String = match id {
        "anthropic" => {
            let url = reqwest::Url::parse(saved_key_url(id).ok_or(UNSUPPORTED)?).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), true).await.map_err(|_| FAILED)?;
            return anthropic_probe(http, url, key, None, false).await;
        }
        _ if id.starts_with("anthropic-compatible-") => {
            return check_messages(base(&node["baseUrl"])?, key, text(&node["defaultModel"])).await;
        }
        _ if compatible(id) || id.starts_with("custom-embedding-") => {
            format!("{}/models", base(&node["baseUrl"])?)
        }
        "cloudflare-ai" => {
            let account = text(&data["accountId"]).ok_or("Missing Account ID")?;
            let error = "Invalid API token or Account ID";
            if !account.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(error);
            }
            let target = format!(
                "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions"
            );
            let url = reqwest::Url::parse(&target).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), false).await.map_err(|_| FAILED)?;
            // Raw status, not the shared send(): JS only rejects 401/403/404 here,
            // so a 429/5xx (which send() would otherwise hard-fail) still proves the key.
            let status = http.post(url).headers(h.clone()).json(&chat(default))
                .send().await.map_err(|_| FAILED)?.status().as_u16();
            return match status {
                401 | 403 | 404 => Err(error),
                _ => Ok(()),
            };
        }
        "azure" => return azure_probe(key, data, &NetworkPolicy::default(), false).await,
        "glm" | "minimax" | "minimax-cn" => {
            let (endpoint, model) = match id {
                "glm" => ("https://api.z.ai/api/anthropic/v1/messages", "glm-4.7"),
                "minimax" => ("https://api.minimax.io/anthropic/v1/messages", "minimax-m2"),
                _ => ("https://api.minimaxi.com/anthropic/v1/messages", "minimax-m2"),
            };
            let url = reqwest::Url::parse(endpoint).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), false).await.map_err(|_| FAILED)?;
            return anthropic_probe(http, url, key, Some(model), true).await;
        }
        "kimi" => {
            const PLATFORM_MODELS: &str = "https://api.moonshot.ai/v1/models";
            const PLATFORM_MESSAGES: &str = "https://api.kimi.com/coding/v1/messages";
            const PREFIX: &str = "sk-kimi-";
            if !key.starts_with(PREFIX) {
                h.clear();
                h.insert("authorization", secret(&format!("Bearer {key}"))?);
                let url = reqwest::Url::parse(PLATFORM_MODELS).map_err(|_| FAILED)?;
                let http = client(&url, &NetworkPolicy::default(), true).await.map_err(|_| FAILED)?;
                let status = http.get(url).headers(h.clone()).send().await
                    .map_err(|_| FAILED)?.status().as_u16();
                // isKimiApiKeyAccepted: only 401/403 are invalid, everything else accepted.
                return match status { 401 | 403 => Err(INVALID), _ => Ok(()) };
            }
            let url = reqwest::Url::parse(PLATFORM_MESSAGES).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), false).await.map_err(|_| FAILED)?;
            return anthropic_probe(http, url, key, Some("kimi-latest"), true).await;
        }
        "nous" => {
            const NOUS: &str = "https://inference-api.nousresearch.com/v1/chat/completions";
            let url = reqwest::Url::parse(NOUS).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), false).await.map_err(|_| FAILED)?;
            let body = json!({"model":"poolside/laguna-xs-2.1:free",
                "messages":[{"role":"user","content":"ping"}],"max_tokens":1,"stream":false});
            let status = http.post(url).headers(h.clone()).json(&body)
                .send().await.map_err(|_| FAILED)?.status().as_u16();
            return if (200..300).contains(&status) { Ok(()) } else { Err(INVALID) };
        }
        "commandcode" => {
            const WHOAMI: &str = "https://api.commandcode.ai/alpha/whoami?limits=1";
            let url = reqwest::Url::parse(WHOAMI).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), true).await.map_err(|_| FAILED)?;
            let status = http.get(url).headers(h.clone()).header("accept", "application/json")
                .send().await.map_err(|_| FAILED)?.status().as_u16();
            return if (200..300).contains(&status) { Ok(()) } else { Err(INVALID) };
        }
        "qoder" | "qoder-cn" => {
            let exchange = if id == "qoder-cn" {
                "https://openapi.qoder.com.cn/api/v1/jobToken/exchange"
            } else {
                "https://openapi.qoder.sh/api/v1/jobToken/exchange"
            };
            let pat = if key.starts_with("pt-") { key.to_owned() } else { format!("pt-{key}") };
            let url = reqwest::Url::parse(exchange).map_err(|_| FAILED)?;
            let http = client(&url, &NetworkPolicy::default(), true).await.map_err(|_| FAILED)?;
            let status = http.post(url)
                .header("content-type", "application/json")
                .header("accept", "application/json")
                .header("cosy-version", "1.0.1")
                .header("cosy-clienttype", "5")
                .json(&json!({"personal_token": pat}))
                .send().await.map_err(|_| FAILED)?.status().as_u16();
            return if (200..300).contains(&status) { Ok(()) } else { Err(INVALID) };
        }
        "gemini" => {
            h.clear();
            h.insert("x-goog-api-key", secret(key)?);
            saved_key_url(id).ok_or(UNSUPPORTED)?.into()
        }
        "fal-ai" => {
            h.insert("authorization", secret(&format!("Key {key}"))?);
            "https://api.fal.ai/v1/models?limit=1".into()
        }
        "deepgram" => {
            h.insert("authorization", secret(&format!("Token {key}"))?);
            saved_key_url(id).ok_or(UNSUPPORTED)?.into()
        }
        OLLAMA_LOCAL => return ollama_probe(data).await,
        _ if saved_key_url(id).is_some() => saved_key_url(id).ok_or(UNSUPPORTED)?.into(),
        "runcrate" => "https://www.runcrate.ai/api/v1/billing/balance".into(),
        "synthetic" => "https://api.synthetic.new/v2/quotas".into(),
        "xiaomi-mimo" => "https://api.xiaomimimo.com/v1/models".into(),
        _ => {
            let p = create::registered(id).ok_or(UNSUPPORTED)?;
            if p.format != "openai"
                || !matches!(p.category, "apikey" | "freeTier")
                || matches!(
                    id,
                    "nous" | "kimi" | "commandcode" | "qoder" | "qoder-cn" | "xiaomi-tokenplan"
                )
            {
                return Err(UNSUPPORTED);
            }
            let root = p
                .endpoint
                .strip_suffix("/chat/completions")
                .or_else(|| p.endpoint.strip_suffix("/chatbot"))
                .ok_or(UNSUPPORTED)?;
            fallback = Some(p.endpoint);
            format!("{root}/models")
        }
    };
    let status = send(&target, &h, None).await?;
    if strict_key(id) {
        return if (200..300).contains(&status) { Ok(()) } else { Err(INVALID) };
    }
    if status != 404 || (fallback.is_none() && !id.starts_with("custom-embedding-")) {
        accepted(status)?;
    }
    if (200..300).contains(&status) {
        return Ok(());
    }
    if id.starts_with("custom-embedding-") {
        let url = format!("{}/embeddings", base(&node["baseUrl"])?);
        return accepted(send(&url, &h, Some(json!({"model":"test","input":"ping"}))).await?);
    }
    if let Some(url) = fallback {
        return accepted(send(url, &h, Some(chat(default))).await?);
    }
    Err(INVALID)
}

struct Model {
    id: String,
    name: String,
    kind: String,
}
async fn parse(res: Response) -> Option<Value> {
    let bytes = to_bytes(res.into_body(), LIMIT).await.ok()?;
    serde_json::from_slice(&bytes).ok()
}
async fn catalog(pool: &SqlitePool, id: &str, provider: &str) -> Vec<Model> {
    let known = providers::models(provider).unwrap_or_default();
    if !known.is_empty() || !compatible(provider) {
        return known
            .iter()
            .map(|m| Model {
                id: m.id.into(),
                name: m.name.into(),
                kind: m.kind.into(),
            })
            .collect();
    }
    let res = models::connection(
        State(pool.clone()),
        Path(id.to_owned()),
        Method::GET,
        Extension(models::Refreshes::default()),
        HeaderMap::new(),
    )
    .await;
    if !res.status().is_success() {
        return Vec::new();
    }
    let body = parse(res).await.unwrap_or_default();
    body["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = text(&m["id"]).or_else(|| text(&m["name"]))?;
            Some(Model {
                id: id.into(),
                name: text(&m["name"]).unwrap_or(id).into(),
                kind: "llm".into(),
            })
        })
        .collect()
}
pub(super) async fn test_models(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
) -> Response {
    let failed = || failure(StatusCode::INTERNAL_SERVER_ERROR, TEST_FAILED);
    let row = match db::get_provider_connection_by_id(&pool, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => return failure(StatusCode::NOT_FOUND, NOT_FOUND),
        Err(_) => return failed(),
    };
    let Some(provider) = text(&row["provider"]) else {
        return failed();
    };
    let canonical = create::registered(provider).map_or(provider, |p| p.id);
    if AWS_PROVIDERS.contains(&canonical)
        && (bedrock_profile_or_sso(&row) || bedrock_profile_or_sso(&row["providerSpecificData"]))
    {
        if row["isActive"] != true || row["authType"] != "apikey" {
            return bad("Inactive or invalid AWS connection");
        }
        let identity = bedrock_identity(&pool, canonical, &row).await;

        if !matches!(db::get_provider_connection_by_id(&pool, &id).await, Ok(Some(current)) if current == row) {
            return failure(StatusCode::CONFLICT, "Connection changed");
        }
        if identity["valid"] != true {
            let items = catalog(&pool, &id, provider).await;
            if items.is_empty() { return bad("No models configured for this provider"); }
            let message = identity["error"].as_str().unwrap_or("AWS identity not verified");
            let results: Vec<_> = items.iter().map(|item| {
                let mut result = model_result(item);
                result["error"] = json!(message);
                result["unverified"] = json!(true);
                result
            }).collect();
            let mut reply = identity;
            reply["provider"] = json!(provider);
            reply["connectionId"] = json!(id);
            reply["results"] = Value::Array(results);
            return response(StatusCode::OK, reply);
        }
    }
    let alias = providers::lookup(provider).map_or(provider, |p| p.alias);
    let Ok(mut keys) = crate::db::probe_keys(&pool).await
    else {
        return failed();
    };
    let has_active = !keys.is_empty();
    let now = chrono::Utc::now();
    keys.retain(|(_, _, _, expires)| !crate::proxy::key_expired(expires.as_deref(), now));
    let access = match keys.first() {
        None if has_active => ProbeAccess::Expired,
        None => ProbeAccess::Anonymous,
        Some((key, 0, _, _)) => ProbeAccess::Unrestricted(key),
        Some(_) => {
            let Ok(catalog) = crate::sse::model::Catalog::load(&pool).await else {
                return failed();
            };
            let scopes = keys.iter().filter_map(|(key, _, allow, _)| {
                let list = serde_json::from_str::<Vec<String>>(allow.as_deref()?).ok()?;
                Some((key.as_str(), list))
            }).collect();
            ProbeAccess::Restricted(catalog, scopes)
        }
    };
    // Dynamic discovery would contact the provider before model selection.
    if matches!(access, ProbeAccess::Expired)
        && compatible(provider)
        && providers::models(provider).unwrap_or_default().is_empty()
    {
        return failure(StatusCode::UNAUTHORIZED, INVALID);
    }
    let items = catalog(&pool, &id, provider).await;
    let Some((first, rest)) = items.split_first() else {
        return bad("No models configured for this provider");
    };
    let Ok(first_result) = ping(&pool, &access, alias, first).await else {
        return failed();
    };
    let mut results = vec![first_result];
    for chunk in rest.chunks(PARALLEL) {
        let pending = chunk
            .iter()
            .map(|m| ping(&pool, &access, alias, m))
            .collect::<Vec<_>>();
        for result in join_all(pending).await {
            let Ok(row) = result else {
                return failed();
            };
            results.push(row);
        }
    }
    response(
        StatusCode::OK,
        json!({"provider":provider,"connectionId":id,"results":results}),
    )
}

enum ProbeAccess<'a> {
    Anonymous,
    Expired,
    Unrestricted(&'a str),
    Restricted(crate::sse::model::Catalog, Vec<(&'a str, Vec<String>)>),
}

impl<'a> ProbeAccess<'a> {
    fn select(&self, model: &str, kind: &str) -> Result<Option<&'a str>, StatusCode> {
        let (catalog, scopes) = match self {
            Self::Anonymous => return Ok(None),
            Self::Expired => return Err(StatusCode::UNAUTHORIZED),
            Self::Unrestricted(key) => return Ok(Some(*key)),
            Self::Restricted(catalog, scopes) => (catalog, scopes),
        };
        let name = if kind == "llm" {
            crate::sse::model::strip_marker(model)
        } else {
            model
        };
        if matches!(kind, "embedding" | "stt" | "systemone") && catalog.combos.contains_key(name) {
            return Err(StatusCode::FORBIDDEN);
        }
        for (key, list) in scopes {
            if catalog.allowed(name, list).map_err(|_| StatusCode::FORBIDDEN)? {
                return Ok(Some(*key));
            }
        }
        Err(StatusCode::FORBIDDEN)
    }
}

fn model_result(item: &Model) -> Value {
    let name = if item.name.is_empty() {
        &item.id
    } else {
        &item.name
    };
    json!({"modelId":item.id,"name":name,"ok":false,"latencyMs":0,"error":null,"status":null})
}

async fn ping(
    pool: &SqlitePool,
    access: &ProbeAccess<'_>,
    alias: &str,
    item: &Model,
) -> Result<Value, &'static str> {
    let model = format!("{alias}/{}", item.id);
    let mut row = model_result(item);
    let key = match access.select(&model, &item.kind) {
        Err(status) => {
            row["status"] = json!(status.as_u16());
            row["error"] = json!(format!("HTTP {}", status.as_u16()));
            return Ok(row);
        }
        Ok(key) => key.map(|key| secret(&format!("Bearer {key}"))).transpose()?,
    };
    match models::ping::probe(pool.clone(), &model, &item.kind, key).await {
        Ok(result) => row.as_object_mut().ok_or(FAILED)?.extend(result.as_object().ok_or(FAILED)?.clone()),
        Err(message) => row["error"] = json!(message),
    }
    Ok(row)
}
