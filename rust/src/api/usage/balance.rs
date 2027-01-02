#[path = "quota_auto_ping.rs"]
pub(crate) mod quota_auto_ping;

use super::{Code, SqlitePool, State, Value, failure, iso, json, response, text};
use crate::{
    db,
    lib::oauth::{FlowError, RefreshError, check_and_refresh_token},
    open_sse::lib::{NetworkPolicy, client},
};
use axum::{
    extract::{Path, RawQuery},
    response::Response,
};
use chrono::{DateTime, Utc};
use reqwest::{Client, Url};
use std::{
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    sync::{Mutex, watch},
    time::Instant,
};

const GEMINI: &str = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
const ASSIST: &str = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const ULTRA: &str = "https://generativelanguage.googleapis.com/v1alpha/models";
const BUDDY_CN: &str = "https://copilot.tencent.com/v2/billing/meter/get-user-resource";
const BUDDY: &str = "https://www.codebuddy.ai/v2/billing/meter/get-user-resource";
const MIMO: &str = "https://aistudio.xiaomimimo.com/open-apis/v1/user/usage";
const QODER: &str = "https://openapi.qoder.sh/api/v2/quota/usage";
const QODER_CN: &str = "https://openapi.qoder.com.cn/api/v2/quota/usage";
const KIRO: &str = "https://codewhisperer.us-east-1.amazonaws.com";
const KIRO_Q: &str = "https://q.us-east-1.amazonaws.com";
const CLAUDE: &str = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
const CODEX: &str = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_CREDITS: &str = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const ZED: &str = "https://cloud.zed.dev/client/users/me";
const GITHUB: &str = "https://api.github.com/copilot_internal/user";
const REAUTH: &str = "Usage authentication failed. Re-authorize this connection.";
const DEEPSEEK: &str = "https://api.deepseek.com/user/balance";
const ROUTER_KEY: &str = "https://openrouter.ai/api/v1/key";
const ROUTER_CREDITS: &str = "https://openrouter.ai/api/v1/credits";
const DEEPRELAY: &str = "https://api.deeprelay.ai/v1/billing/balance";
const SPEND: &str = "https://api.deeprelay.ai/v1/usage?bucket=day";
const VERCEL: &str = "https://ai-gateway.vercel.sh/v1/credits";
const SYNTHETIC: &str = "https://api.synthetic.new/v2/quotas";
const GO: &str = "https://opencode.ai/inference/go/v1/usage";
const ZEN: &str = "https://opencode.ai/zen/v1/usage";
const GLM: &str = "https://api.z.ai/api/monitor/usage/quota/limit";
const GLM_CN: &str = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const CLINE: &str = "https://api.cline.bot/api/v1/users/me/plan/usage-limits";
const OLLAMA: &str = "https://ollama.com/api/usage";
const OLLAMA_ME: &str = "https://ollama.com/api/me";
const OLLAMA_BALANCE: &str = "https://ollama.com/api/balance";
const KIMI: &str = "https://api.kimi.com/coding/v1/usages";
const COMMAND: &str = "https://api.commandcode.ai/alpha/whoami?limits=1";
const CREDITS: &str = "https://api.commandcode.ai/alpha/billing/credits";
const SUBSCRIPTIONS: &str = "https://api.commandcode.ai/alpha/billing/subscriptions";
const GROQ: &str = "https://api.groq.com/openai/v1/models";
const DESIGN: &str = "https://amr-api.open-design.ai/api/v1/workspaces";
const DESIGN_PLAN: &str = "OpenDesign Go";
const MINIMAX: &str = "https://www.minimax.io/v1/token_plan/remains";
const MINIMAX_CN: &str = "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains";
const MINIMAX_ALT: &str = "https://api.minimax.io/v1/api/openplatform/coding_plan/remains";
const MINIMAX_CN_ALT: &str = "https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains";
const AG_MODELS: &str = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
const AG_SUMMARY: &str =
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const AG_AGENT: &str = "antigravity/hub/2.33.0 darwin/arm64";
const MM_CODE: &str = "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains";
const CURSOR: &str = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const CURSOR_PLAN: &str = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
const CURSOR_USAGE: &str = "https://api2.cursor.sh/auth/usage";
const GROK: &str = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_USER: &str = "https://cli-chat-proxy.grok.com/v1/user?include=subscription";
const EXTRA_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_BYTES: usize = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);
const CLAUDE_USAGE_TTL: Duration = Duration::from_secs(300);
const CLAUDE_429_COOLDOWN: Duration = Duration::from_secs(180);
const CLAUDE_CACHE_LIMIT: usize = 128;
const CLAUDE_UNAVAILABLE: &str = "Claude connected. Unable to fetch usage.";
const CLAUDE_ADMIN_PERMISSIONS: &str =
    "Claude connected. Usage API requires admin permissions.";
const CLAUDE_ADMIN_ACCESS: &str = "Claude connected. Usage details require admin access.";
const CODEX_UNAVAILABLE: &str = "Codex connected. Usage API temporarily unavailable";

#[derive(Clone, Copy, PartialEq)]
enum View<'a> {
    Usage,
    UsageAfterRefresh,
    ClaudeReset(&'a str),
    CodexReset,
    CodexCredits,
}

fn force_requested(raw: Option<&str>) -> bool {
    raw.is_some_and(|raw| {
        url::form_urlencoded::parse(raw.as_bytes())
            .find(|(name, _)| name == "force")
            .is_some_and(|(_, value)| value == "1")
    })
}

pub(super) async fn dashboard_quota(
    State(pool): State<SqlitePool>, Path(id): Path<String>, RawQuery(raw): RawQuery,
    auth: Option<axum::Extension<crate::lib::auth::AuthState>>,
    peer: Option<axum::Extension<crate::proxy::Peer>>, headers: axum::http::HeaderMap,
) -> Response {
    if !peer.is_some_and(|p| p.0.local && !p.0.via_proxy && p.0.socket.is_some_and(|ip|ip.is_loopback()))
        || !crate::api::keys::same_origin(&headers) || !auth.is_some_and(|a|a.0.session(&headers).is_some()) {
        return get(State(pool),Path(id),RawQuery(raw)).await;
    }
    let force = force_requested(raw.as_deref());
    load_for(pool,id,View::Usage,false,None,force,true).await
}

pub(super) async fn get(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    let force = force_requested(raw.as_deref());
    load_for(pool, id, View::Usage, false, None, force, false).await
}

fn valid_grant(id: &str) -> bool {
    (1..=40).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

pub(super) async fn claude_refresh(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if !crate::api::keys::same_origin(&headers) {
        return failure(Code::FORBIDDEN, "Same-origin request required");
    }
    let Ok(data) = serde_json::from_slice::<Value>(&body) else {
        return failure(Code::BAD_REQUEST, "Invalid reset grant id.");
    };
    let grant = text(&data, "grantId");
    if !valid_grant(grant) {
        return failure(Code::BAD_REQUEST, "Invalid reset grant id.");
    }
    load(pool, id, View::ClaudeReset(grant)).await
}

pub(super) async fn codex_refresh(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Response {
    if !crate::api::keys::same_origin(&headers) {
        return failure(Code::FORBIDDEN, "Same-origin request required");
    }
    load(pool, id, View::CodexReset).await
}

pub(super) async fn codex_credits(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
) -> Response {
    load(pool, id, View::CodexCredits).await
}

async fn load(pool: SqlitePool, id: String, view: View<'_>) -> Response {
    load_for(pool, id, view, false, None, false, false).await
}

#[derive(Clone, Copy)]
struct CodexUnlocked;

fn claim_codex_probe(pool: &SqlitePool, id: &str) -> bool {
    const TTL: Duration = Duration::from_secs(180);
    type Owner = std::sync::Weak<sqlx::sqlite::SqliteConnectOptions>;
    static PROBES: std::sync::Mutex<Vec<(Owner, String, Instant)>> = std::sync::Mutex::new(Vec::new());
    let Ok(mut probes) = PROBES.lock() else { return false };
    let owner = Arc::downgrade(&pool.connect_options());
    let now = Instant::now();
    probes.retain(|(pool, _, at)| pool.strong_count() > 0 && now.duration_since(*at) < TTL);
    if probes.iter().any(|(pool, key, _)| pool.ptr_eq(&owner) && key == id) {
        return false;
    }
    probes.push((owner, id.to_owned(), now));
    true
}

pub(crate) async fn probe_codex(pool: &SqlitePool, id: &str, model: &str, snapshot: &Value) -> bool {
    let read = load_for(pool.clone(), id.to_owned(), View::Usage, false, Some((model, snapshot)), false, false);
    tokio::time::timeout(TIMEOUT, read).await
        .is_ok_and(|result| result.extensions().get::<CodexUnlocked>().is_some())
}

async fn load_for(
    pool: SqlitePool,
    id: String,
    view: View<'_>,
    ag_only: bool,
    probe: Option<(&str, &Value)>,
    force_usage: bool,
    _dashboard_read: bool,
) -> Response {
    if id.trim().is_empty()
        || id.starts_with('.')
        || id.contains(['/', '\\'])
        || id.chars().any(char::is_control)
    {
        return failure(Code::BAD_REQUEST, "Invalid connectionId");
    }
    let account = match db::get_provider_connection_by_id(&pool, &id).await {
        Ok(Some(a)) => a,
        Ok(None) => return failure(Code::NOT_FOUND, "Connection not found"),
        Err(_) => return failure(Code::INTERNAL_SERVER_ERROR, "Failed to fetch usage"),
    };
    if account["id"] != id {
        return failure(Code::NOT_FOUND, "Connection not found");
    }
    let provider = text(&account, "provider");
    let auth = text(&account, "authType");
    let oauth = auth == "oauth";
    if let Some((model, snapshot)) = probe {
        if !matches!(auth, "oauth" | "access_token")
            || codex_lock(&account).is_none_or(|(locked, _)| locked != "__all" && locked != model)
            || account["lastError"] != snapshot["lastError"]
            || account["providerSpecificData"] != snapshot["providerSpecificData"]
            || account["accessToken"] != snapshot["accessToken"]
            || account["refreshToken"] != snapshot["refreshToken"]
            || account["modelLock___all"] != snapshot["modelLock___all"]
            || snapshot.as_object().is_none_or(|fields| fields.iter().any(|(k, v)| account[k] != *v))
            || !claim_codex_probe(&pool, &id)
        {
            return failure(Code::CONFLICT, "Quota probe unavailable");
        }
    }
    if ag_only && (provider != "antigravity" || !oauth) {
        return failure(Code::NOT_FOUND, "Connection not found");
    }
    match view {
        View::ClaudeReset(_) if provider != "claude" || !oauth => {
            return failure(
                Code::BAD_REQUEST,
                "Limit reset is only available for Claude OAuth connections.",
            );
        }
        View::CodexReset | View::CodexCredits if provider != "codex" => {
            return failure(
                Code::BAD_REQUEST,
                "Codex reset credits are only available for Codex connections.",
            );
        }
        View::CodexReset | View::CodexCredits if !oauth && auth != "access_token" => {
            return failure(
                Code::BAD_REQUEST,
                "Codex reset credits require an OAuth or access-token connection.",
            );
        }
        _ => {}
    }
    let inactive=account["isActive"]==false && view==View::Usage && !ag_only && probe.is_none();
    if auth == "mcode-lease" && matches!(provider, "minimax-code" | "minimax-code-global") {
        use crate::lib::oauth::minimax;
        let unavailable = || failure(Code::SERVICE_UNAVAILABLE, "MiniMax Desktop session unavailable");
        let Some(dir) = minimax::desktop_dir() else { return unavailable() };
        let extra = &account["providerSpecificData"];
        if view != View::Usage || (account["isActive"] != true && !inactive) || extra["mcodeDataDir"].as_str() != dir.to_str()
            || ["accessToken", "refreshToken", "apiKey"].iter().any(|k| !account[*k].is_null())
            || !matches!(proxy(&pool, &account).await, Some(None)) { return unavailable(); }
        let endpoint = if provider == "minimax-code" { MINIMAX_CN } else { MM_CODE };
        let policy = NetworkPolicy::default();
        let Ok(url) = Url::parse(endpoint) else { return unavailable() };
        let Ok(http) = client(&url, &policy, true).await else { return unavailable() };
        let mut rejected = None;
        for attempt in 0..2 {
            let token = if inactive {
                minimax::cached_lease(&dir).await
            } else {
                minimax::leased_token(&dir, rejected.as_deref()).await
            };
            let Some(token) = token else { return unavailable() };
            if db::get_provider_connection_by_id(&pool, &id).await.ok().flatten().as_ref() != Some(&account)
                || !matches!(proxy(&pool,&account).await, Some(None)) { return unavailable(); }
            match tokio::time::timeout(TIMEOUT, minimax_code(http.get(endpoint), endpoint, &token, extra, &policy)).await {
                Ok(Ok(data)) if !data.to_string().contains(token.as_str()) => return response(Code::OK, data),
                Ok(Err(Code::UNAUTHORIZED)) => {
                    if inactive { return failure(Code::UNAUTHORIZED, "MiniMax Desktop session expired"); }
                    minimax::invalidate_lease(&dir, &token).await;
                    if attempt == 0 { rejected = Some(token); continue; }
                    return failure(Code::UNAUTHORIZED, "MiniMax Desktop session expired");
                }
                _ => return unavailable(),
            }
        }
        return unavailable();
    }
    let (plan, endpoint) = match (provider, auth) {
        ("chatgpt", "oauth") => {
            return response(
                Code::OK,
                json!({"message":"OpenAI exposes no quota API for Sign in with ChatGPT. Check plan usage at https://chatgpt.com/settings/usage."}),
            );
        }
        ("claude", "oauth") => ("Claude Code", CLAUDE),
        ("codex", "oauth" | "access_token") if view == View::CodexCredits => {
            ("Codex", CODEX_CREDITS)
        }
        ("codex", "oauth" | "access_token") => ("Codex", CODEX),
        ("gemini-cli", "oauth") => ("Gemini CLI", GEMINI),
        ("google-ai-plan", "oauth") => ("Google AI Ultra", ULTRA),
        ("codebuddy-cn", "oauth" | "apikey" | "api_key") => ("CodeBuddy CN", BUDDY_CN),
        ("codebuddy-intl", "oauth" | "apikey" | "api_key") => ("CodeBuddy Intl", BUDDY),
        ("qoder", "oauth" | "apikey" | "api_key") => ("Qoder", QODER),
        ("qoder-cn", "oauth" | "apikey" | "api_key") => ("Qoder CN", QODER_CN),
        ("kiro", "oauth" | "apikey" | "api_key") => ("Kiro", KIRO),
        ("xiaomi-mimo", "oauth" | "apikey" | "api_key") => ("Xiaomi MiMo Desktop", MIMO),
        ("antigravity", "oauth") => ("Antigravity", AG_MODELS),
        ("minimax-code", "oauth") => ("MiniMax Code", MINIMAX_CN),
        ("minimax-code-global", "oauth") => ("MiniMax Code", MM_CODE),
        ("cursor", "oauth" | "access_token") => ("Cursor", CURSOR),
        ("grok-cli", "oauth" | "access_token") => ("Grok Build", GROK),
        ("zed", "oauth") => ("Zed", ZED),
        ("github", "oauth") => ("GitHub Copilot", GITHUB),
        ("deepseek", "apikey" | "api_key") => ("DeepSeek", DEEPSEEK),
        ("openrouter", "apikey" | "api_key" | "oauth") => ("OpenRouter", ROUTER_KEY),
        ("deeprelay", "apikey" | "api_key") => ("DeepRelay", DEEPRELAY),
        ("vercel-ai-gateway", "apikey" | "api_key") => ("Vercel AI Gateway", VERCEL),
        ("synthetic", "apikey" | "api_key") => ("Synthetic", SYNTHETIC),
        ("opencode-go", "apikey" | "api_key" | "oauth") => ("OpenCode Go", GO),
        ("opencode-zen", "apikey" | "api_key" | "oauth") => ("OpenCode Zen", ZEN),
        ("glm", "apikey" | "api_key" | "oauth") => ("GLM", GLM),
        ("glm-cn", "apikey" | "api_key" | "oauth") => ("GLM", GLM_CN),
        ("clinepass", "apikey" | "api_key" | "oauth") => ("ClinePass", CLINE),
        ("ollama", "apikey" | "api_key") => ("Ollama Cloud", OLLAMA),
        ("kimi", "apikey" | "api_key" | "oauth") => ("Kimi Coding", KIMI),
        ("commandcode", "apikey" | "api_key") => ("Command Code", COMMAND),
        ("opendesign-go", "apikey" | "api_key" | "oauth") => (DESIGN_PLAN, DESIGN),
        ("minimax", "apikey" | "api_key") => ("MiniMax", MINIMAX),
        ("minimax-cn", "apikey" | "api_key") => ("MiniMax", MINIMAX_CN),
        ("groq", "apikey" | "api_key") => ("Groq", GROQ),
        (_, "oauth") => {
            return response(
                Code::OK,
                json!({"message":format!("Usage API not implemented for {provider}")}),
            );
        }
        _ => {
            return response(
                Code::OK,
                json!({"message":"Usage not available for this connection"}),
            );
        }
    };
    if account["isActive"] != true && !inactive && view != View::Usage {
        return failure(Code::FORBIDDEN, "Connection is inactive");
    }
    // Dashboard quota reads may not refresh, unlock or reactivate a disabled connection.
    let view=if inactive {View::UsageAfterRefresh} else {view};
    if endpoint==MIMO {
        use crate::open_sse::executors::MimoSession;
        let Some(route)=proxy(&pool,&account).await else {return failure(Code::SERVICE_UNAVAILABLE,"MiMo proxy unavailable");};
        let policy=NetworkPolicy{proxy:route.as_deref(),..Default::default()};
        match MimoSession::for_quota(&account, &policy).await {
            Ok(Some(session))=>{
                if db::get_provider_connection_by_id(&pool,&id).await.ok().flatten().as_ref()!=Some(&account) {
                    return failure(Code::CONFLICT,"Connection changed");
                }
                let Ok(res)=session.usage(&policy).await else {return failure(Code::BAD_GATEWAY,"MiMo account service unavailable");};
                if matches!(res.status().as_u16(),401|403) {return response(Code::OK,json!({"plan":plan,"message":"Xiaomi account session expired. Renew the service session."}));}
                if !res.status().is_success() {return failure(Code::BAD_GATEWAY,"MiMo account usage unavailable");}
                let Ok(data)=read_json(res).await else {return failure(Code::BAD_GATEWAY,"Invalid MiMo usage response");};
                let row=&data["data"];
                let Some(pct)=row["percent"].as_f64().filter(|_|data["code"]==0) else {return failure(Code::BAD_GATEWAY,"Invalid MiMo weekly quota");};
                let at=number(row,&["resetAt"]).filter(|n|*n>0.0).and_then(|n|reset(&json!(n)))
                    .or_else(||row["resetDate"].as_str().and_then(|d|reset(&json!(format!("{d}T00:00:00Z")))));
                return response(Code::OK,json!({"plan":plan,"quotas":{"Weekly":percent(pct.round(),at)}}));
            }
            Err(_)=>return failure(Code::SERVICE_UNAVAILABLE,"Invalid or expired Xiaomi service session"),
            Ok(None)=>(),
        }
    }
    let api_key = if endpoint == DESIGN {
        let control = text(&account["providerSpecificData"], "opendesignControlKey").trim();
        if control.is_empty() || control.starts_with("sk-amr") {
            return response(
                Code::OK,
                json!({"plan":plan,"message":"OpenDesign Go: control key not configured. Add the Control Key (vela_ctrl_...) from the quota card, or reconnect the provider with OpenDesign Sign-in; the runtime key sk-amr cannot read quota."}),
            );
        }
        control
    } else {
        text(&account, "apiKey").trim()
    };
    let access = text(&account, "accessToken").trim();
    let api_key = if endpoint == MIMO && api_key.is_empty() {
        text(&account["providerSpecificData"], "apiKey").trim()
    } else {
        api_key
    };
    let use_token = matches!(
        endpoint,
        CODEX | CODEX_CREDITS | GEMINI | ULTRA | AG_MODELS | CURSOR | GROK | MM_CODE
    ) || (endpoint == MINIMAX_CN && oauth)
        || (matches!(endpoint, BUDDY | BUDDY_CN | MIMO | KIRO) && !access.is_empty())
        || (oauth && (matches!(endpoint, CLAUDE | GITHUB | ZED) || api_key.is_empty()));
    if !use_token && api_key.is_empty() {
        return response(
            Code::OK,
            json!({"message":format!("{plan} API key not available. Add a key to view usage.")}),
        );
    }
    if endpoint == ZED {
        if text(&account, "accessToken").trim().is_empty() {
            return response(
                Code::OK,
                json!({"message":"Zed access token not available. Re-connect Zed to view quota."}),
            );
        }
        if zed_id(&account["providerSpecificData"]["userId"]).is_none() {
            return response(
                Code::OK,
                json!({"message":"Zed credential is missing user id. Re-connect Zed to view quota."}),
            );
        }
    }
    if !use_token {
        return read_once_with(&pool, &account, plan, endpoint, false, api_key, view, force_usage).await;
    }
    let can_refresh = oauth
        && (endpoint == GITHUB || !text(&account, "refreshToken").trim().is_empty())
        && ((endpoint == KIRO && account["providerSpecificData"]["authMethod"] != "api_key")
            || matches!(endpoint,
                GROK | CLAUDE | MM_CODE | MINIMAX_CN | CODEX | CODEX_CREDITS | GITHUB
                    | GO | ZEN | CLINE | KIMI | GEMINI | ULTRA | AG_MODELS | BUDDY | BUDDY_CN | CURSOR));
    let mut current = account;
    let mut force = false;
    loop {
        let previous = text(&current, "accessToken").trim();
        let missing = previous.is_empty();
        let refresh_allowed = can_refresh
            && match proxy(&pool, &current).await {
                Some(None) => true,
                Some(Some(route)) => can_route_refresh(&current, endpoint, &route),
                None => false,
            };
        let mut attempted = false;
        let mut read_view = view;
        let usage_view = matches!(view, View::Usage | View::UsageAfterRefresh);
        if refresh_allowed {
            match check_and_refresh_token(&pool, &current, force || missing).await {
                Ok(true) => {
                    let Ok(Some(next)) = db::get_provider_connection_by_id(&pool, &id).await else {
                        return failure(Code::BAD_GATEWAY, "Failed to fetch provider usage");
                    };
                    if !same_connection(&current, &next) && !usage_view {
                        return failure(Code::UNAUTHORIZED, REAUTH);
                    }
                    attempted = true;
                    current = next;
                }
                Ok(false) if usage_view => {}
                Ok(false) if !force => {}
                Err(error) if usage_view && !previous.is_empty() => {
                    // Match the JS route: a transient refresh failure still tries the saved token.
                    let _ = error;
                    attempted = true;
                    // A fallback read with old credentials must not clear a quota lock.
                    if view == View::Usage {
                        read_view = View::UsageAfterRefresh;
                    }
                }
                Err(RefreshError::Flow(FlowError::Unavailable)) => {
                    return failure(Code::SERVICE_UNAVAILABLE, "OAuth unavailable");
                }
                Err(RefreshError::Flow(FlowError::Upstream)) if !force => {
                    if matches!(view, View::ClaudeReset(_) | View::CodexReset) {
                        return failure(Code::UNAUTHORIZED, REAUTH);
                    }
                    attempted = true;
                    // A fallback read with old credentials must not clear a quota lock.
                    if view == View::Usage {
                        read_view = View::UsageAfterRefresh;
                    }
                }
                _ => return failure(Code::UNAUTHORIZED, REAUTH),
            }
        }
        let key = text(&current, "accessToken").trim();
        if key.is_empty() {
            return failure(Code::UNAUTHORIZED, REAUTH);
        }
        if matches!(view, View::ClaudeReset(_) | View::CodexReset) {
            return redeem(&pool, &current, view, refresh_allowed).await;
        }
        let result = read_once_with(&pool, &current, plan, endpoint, true, key, read_view, force_usage).await;
        if result.status() != Code::UNAUTHORIZED
            || !refresh_allowed
            || force
            || attempted
            || text(&current, "refreshToken").trim().is_empty()
        {
            return result;
        }
        force = true;
    }
}

// Only credential fields may change between rotation and the subsequent read.
fn same_connection(before: &Value, after: &Value) -> bool {
    if RefreshError::device_rotation(before, after) == Some(true) { return true; }
    if RefreshError::committed_rotation(before, after) { return true; }
    let stable = |row: &Value| {
        let mut copy = row.clone();
        if let Some(fields) = copy.as_object_mut() {
            for key in [
                "accessToken",
                "refreshToken",
                "idToken",
                "apiKey",
                "expiresAt",
                "expiresIn",
                "tokenExpiresAt",
                "lastRefreshAt",
                "lastUsedAt",
                "consecutiveUseCount",
                "updatedAt",
                "lastError",
                "lastErrorAt",
                "testStatus",
                "errorCode",
                "lastCheckedAt",
                "rateLimitedUntil",
                "backoffLevel",
            ] {
                fields.remove(key);
            }
            fields.retain(|key, _| !key.starts_with("modelLock_"));
            if let Some(extra) = fields
                .get_mut("providerSpecificData")
                .and_then(Value::as_object_mut)
            {
                for key in [
                    "copilotToken", "copilotTokenExpiresAt", "refreshExpiresAt",
                    "deviceGrantBinding", "orgId", "earliestRefreshAt", "scopes",
                    "agentKeyId", "agentKeyExpiresAt", "inferenceBaseUrl",
                ] {
                    extra.remove(key);
                }
                if extra.is_empty() {
                    fields.remove("providerSpecificData");
                }
            } else if row["providerSpecificData"].is_null() {
                fields.remove("providerSpecificData");
            }
        }
        copy
    };
    stable(before) == stable(after)
}

fn auth_expired(data: &Value) -> bool {
    let message = text(data, "message").to_ascii_lowercase();
    [
        "expired",
        "authentication",
        "unauthorized",
        "401",
        "re-authorize",
    ]
    .iter()
    .any(|pattern| message.contains(*pattern))
}

fn codex_workspace(extra: &Value) -> Option<Option<&str>> {
    for field in ["workspaceId", "accountId", "chatgptAccountId"] {
        if extra[field].is_null() || extra[field] == "" {
            continue;
        }
        let id = extra[field].as_str()?;
        if id.len() > 128 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
            return None;
        }
        return Some(Some(id));
    }
    Some(None)
}

fn claude_headers(req: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    req.bearer_auth(key)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("anthropic-version", "2023-06-01")
        .header("user-agent", "claude-cli/2.1.337 (external, cli)")
}

async fn redeem_once(
    pool: &SqlitePool,
    account: &Value,
    view: View<'_>,
    request_id: &str,
) -> Result<(Code, Value), Code> {
    const PROFILE: &str = "https://api.anthropic.com/api/oauth/profile";
    let endpoint = match view {
        View::ClaudeReset(_) => PROFILE,
        View::CodexReset => CODEX_CREDITS,
        _ => return Err(Code::BAD_REQUEST),
    };
    let key = text(account, "accessToken").trim();
    if key.is_empty() {
        return Err(Code::UNAUTHORIZED);
    }
    let proxy_url = proxy(pool, account).await.ok_or(Code::SERVICE_UNAVAILABLE)?;
    let policy = NetworkPolicy { proxy: proxy_url.as_deref(), ..Default::default() };
    let url = Url::parse(endpoint).map_err(|_| Code::BAD_GATEWAY)?;
    let http = client(&url, &policy, true).await.map_err(|_| Code::BAD_GATEWAY)?;
    let unchanged = || async {
        let current = db::get_provider_connection_by_id(pool, text(account, "id")).await
            .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
        if current.as_ref() != Some(account) || proxy(pool, account).await.as_ref() != Some(&proxy_url) {
            return Err(Code::CONFLICT);
        }
        Ok::<(), Code>(())
    };
    let req = if let View::ClaudeReset(grant) = view {
        unchanged().await?;
        let profile = send(claude_headers(http.get(PROFILE), key)
            .header("content-type", "application/json"), PROFILE).await?;
        let org = uuid::Uuid::parse_str(text(&profile["organization"], "uuid"))
            .map_err(|_| Code::BAD_GATEWAY)?;
        let target = format!("https://api.anthropic.com/api/organizations/{org}/reset_rate_limits");
        claude_headers(http.post(target), key)
            .json(&json!({"program":"cedar_ember","grant_id":grant,"request_id":request_id}))
    } else {
        http.post(format!("{CODEX_CREDITS}/consume")).bearer_auth(key)
            .json(&json!({"redeem_request_id":request_id}))
    };
    unchanged().await?;
    let res = req.header("accept", "application/json").send().await.map_err(|_| Code::BAD_GATEWAY)?;
    let status = res.status();
    let data = read_json(res).await.unwrap_or(Value::Null);
    Ok((status, data))
}

fn reset_auth_expired(data: &Value) -> bool {
    ["message", "code", "detail", "error"].iter().any(|field| {
        let value = text(data, field).to_ascii_lowercase();
        ["expired", "authentication", "unauthorized", "401", "re-authorize"]
            .iter().any(|pattern| value.contains(*pattern))
    })
}

async fn redeem(pool: &SqlitePool, account: &Value, view: View<'_>, refresh_allowed: bool) -> Response {
    let id = text(account, "id");
    let request_id = uuid::Uuid::new_v4().to_string();
    let mut current = account.clone();
    let mut retried = false;
    let codex = view == View::CodexReset;
    loop {
        let attempt = redeem_once(pool, &current, view, &request_id);
        let (status, data) = match tokio::time::timeout(TIMEOUT, attempt).await {
            Ok(Ok(result)) => result,
            Ok(Err(code)) if code.is_client_error() || code.is_server_error() => {
                return failure(code, "Reset could not be confirmed. Check usage before retrying.");
            }
            _ => return failure(Code::BAD_GATEWAY, "Reset could not be confirmed. Check usage before retrying."),
        };
        if matches!(view, View::ClaudeReset(_)) {
            let token = text(&current, "accessToken").trim();
            if !token.is_empty() {
                claude_forget(token).await;
            }
        }
        let windows = number(&data, &["windows_reset"]).unwrap_or(0.0);
        let ok = status.is_success() && if codex {
            data["code"] == "reset" || windows > 0.0
        } else {
            data["result"] == "reset"
        };
        if ok {
            // Never clear a newer lock or turn a confirmed redemption into a retryable failure.
            let patch = json!({"testStatus":"active"});
            if !matches!(db::update_provider_connection_if_current(pool, id, &patch, Some(&current)).await, Ok(Some(_))) {
                tracing::warn!("Reset confirmed but local locks could not be cleared");
            }
        } else if codex && !retried && refresh_allowed && data["code"] != "no_credit"
            && (status == Code::UNAUTHORIZED || reset_auth_expired(&data))
            && matches!(check_and_refresh_token(pool, &current, true).await, Ok(true))
            && let Ok(Some(next)) = db::get_provider_connection_by_id(pool, id).await
            && same_connection(&current, &next) && next["accessToken"] != current["accessToken"]
        {
            current = next;
            retried = true;
            continue;
        }
        let mut code = if ok { Code::OK } else if status.is_client_error() { status }
            else if codex { Code::BAD_GATEWAY } else { Code::CONFLICT };
        let mut body = if codex {
            let mut result = json!({"reset":ok, "code":data["code"], "windows_reset":windows});
            if ok {
                result["redeemRequestId"] = json!(request_id);
                result["credit"] = data["credit"].clone();
            } else if status.is_success() && data["code"] == "no_credit" {
                code = Code::CONFLICT;
                result["message"] = json!("No Codex reset credits available.");
            } else {
                if text(&data, "code").is_empty() {
                    result["code"] = json!("unknown_response");
                }
                result["message"] = json!(data["message"].as_str().filter(|s| !s.is_empty())
                    .unwrap_or("Codex reset credit consume returned an unexpected response."));
            }
            result
        } else {
            let mut result = json!({"ok":ok, "status":status.as_u16(), "result":data["result"],
                "reason":data["reason"], "resetsLeft":data["resets_left"], "message":data["error"]["message"]});
            if !ok && text(&result, "message").is_empty() {
                let reason = ["reason", "result"].iter().map(|k| text(&data, k))
                    .find(|v| !v.is_empty()).unwrap_or("unknown");
                result["message"] = json!(format!("Reset not applied: {reason}"));
            }
            result
        };
        for field in ["credit", "message", "reason", "result", "code", "resetsLeft"] {
            let raw = body[field].to_string();
            if [account, &current].iter().any(|row| ["accessToken", "refreshToken", "apiKey", "idToken"].iter().any(|k| {
                let secret = text(row, k).trim();
                let encoded = json!(secret).to_string();
                !secret.is_empty() && raw.contains(&encoded[1..encoded.len() - 1])
            })) {
                body[field] = Value::Null;
            }
        }
        return response(code, body);
    }
}

async fn read_once(
    pool: &SqlitePool,
    account: &Value,
    plan: &'static str,
    endpoint: &'static str,
    use_token: bool,
    key: &str,
    view: View<'_>,
) -> Response {
    read_once_with(pool, account, plan, endpoint, use_token, key, view, false).await
}

async fn read_once_with(
    pool: &SqlitePool,
    account: &Value,
    plan: &'static str,
    endpoint: &'static str,
    use_token: bool,
    key: &str,
    view: View<'_>,
    force_usage: bool,
) -> Response {
    if endpoint != CLAUDE {
        return read_once_body(pool, account, plan, endpoint, use_token, key, view, force_usage).await;
    }
    claude_read(pool, account, plan, endpoint, use_token, key, view, force_usage).await
}

async fn claude_read(
    pool: &SqlitePool,
    account: &Value,
    plan: &'static str,
    endpoint: &'static str,
    use_token: bool,
    key: &str,
    view: View<'_>,
    force_usage: bool,
) -> Response {
    let force = force_usage
        || account["errorCode"] == 429
        || account["errorCode"] == "429";
    loop {
        let slot = claude_cache_slot(key).await;
        let mut join = None;
        let mut sender = None;
        {
            let mut state = slot.lock().await;
            // A cancelled leader closes its channel; never leave waiters stuck on it.
            if state.flight.as_ref().is_some_and(|rx| rx.has_changed().is_err()) {
                state.flight = None;
            }
            if !force
                && let Some(rx) = state.flight.as_ref()
            {
                join = Some(rx.clone());
            } else if !force
                && state.expires.is_some_and(|at| at > Instant::now())
                && let Some(data) = &state.result
            {
                return response(Code::OK, data.clone());
            } else {
                let (tx, rx) = watch::channel::<Option<(Code, Value)>>(None);
                state.flight = Some(rx.clone());
                sender = Some((tx, rx));
            }
        }
        if let Some(mut rx) = join {
            loop {
                if let Some(outcome) = rx.borrow().as_ref().cloned() {
                    return response(outcome.0, outcome.1);
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
            continue;
        }
        let Some((tx, own_rx)) = sender else { continue };
        let reply = read_once_body(pool, account, plan, endpoint, use_token, key, view, force_usage).await;
        let snapshot = {
            let (parts, body) = reply.into_parts();
            axum::body::to_bytes(body, MAX_BYTES)
                .await
                .ok()
                .map(|bytes| (parts.status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)))
        };
        {
            let mut state = slot.lock().await;
            if state
                .flight
                .as_ref()
                .is_some_and(|current| current.same_channel(&own_rx))
            {
                state.flight = None;
            }
        }
        let Some(snapshot) = snapshot else {
            return failure(Code::BAD_GATEWAY, "Failed to fetch provider usage");
        };
        let _ = tx.send(Some(snapshot.clone()));
        return response(snapshot.0, snapshot.1);
    }
}

async fn read_once_body(
    pool: &SqlitePool,
    account: &Value,
    plan: &'static str,
    endpoint: &'static str,
    use_token: bool,
    key: &str,
    view: View<'_>,
    force_usage: bool,
) -> Response {
    let id = text(account, "id");
    let oauth = account["authType"] == "oauth";
    let mut claude_patch = None;
    let is_claude = endpoint == CLAUDE;
    let force = force_usage
        || (is_claude && (account["errorCode"] == 429 || account["errorCode"] == "429"));
    let mut claude_slot = if is_claude {
        Some(claude_cache_slot(key).await.lock_owned().await)
    } else {
        None
    };
    if let Some(slot) = claude_slot.as_deref()
        && !force
        && slot.expires.is_some_and(|at| at > Instant::now())
        && let Some(data) = &slot.result
    {
        return response(Code::OK, data.clone());
    }
    if force && let Some(slot) = claude_slot.as_deref_mut() {
        // A forced read must not fall back to the previous quota snapshot.
        slot.result = None;
        slot.expires = None;
    }
    let claude_cooling = claude_slot
        .as_deref()
        .and_then(|slot| slot.cooldown)
        .is_some_and(|at| at > Instant::now());
    let mut claude_429 = false;
    let mut cached_quota = false;
    let mut minimax_evidence = None;
    let read = async {
        let Some(proxy) = proxy(pool, account).await else {
            return Some(Err(Code::SERVICE_UNAVAILABLE));
        };
        let policy = NetworkPolicy {
            proxy: proxy.as_deref(),
            ..Default::default()
        };
        let url = Url::parse(endpoint).ok()?;
        let relay = proxy.as_deref().is_some_and(crate::open_sse::lib::is_relay);
        let method = match endpoint {
            BUDDY | BUDDY_CN | GEMINI | AG_MODELS | CURSOR => reqwest::Method::POST,
            _ => reqwest::Method::GET,
        };
        let (http, mut req) = if relay {
            if !relay_quota(endpoint) { return Some(Err(Code::SERVICE_UNAVAILABLE)); }
            let request = match crate::open_sse::lib::provider_request(method, &url, &policy, true).await {
                Ok(request) => request,
                Err(_) => return Some(Err(Code::SERVICE_UNAVAILABLE)),
            };
            (None, request)
        } else {
            let http = client(&url, &policy, true).await.ok()?;
            let request = http.request(method, endpoint);
            (Some(http), request)
        };
        let mut ag = if endpoint == AG_MODELS {
            Some(ag_slot(account).await.lock_owned().await)
        } else {
            None
        };
        let current = db::get_provider_connection_by_id(pool, id).await.ok()??;
        if !same_connection(account, &current) || self::proxy(pool, &current).await? != proxy {
            return None;
        }
        let _ = &ag;
        let extra = &account["providerSpecificData"];

        let mut workspace = None;
        if matches!(endpoint, CODEX | CODEX_CREDITS) {
            workspace = codex_workspace(extra)?;
            if let Some(id) = workspace {
                req = req.header("chatgpt-account-id", id);
            }
        }
        let mut codex_status: Option<Code> = None;
        let mut kimi_error: Option<String> = None;
        let result = match endpoint {
            ZED => {
                let uid = zed_id(&extra["userId"])?;
                let mut auth =
                    reqwest::header::HeaderValue::from_str(&format!("{uid} {key}")).ok()?;
                auth.set_sensitive(true);
                req = req.header("authorization", auth);
                let system = text(extra, "systemId");
                if !system.is_empty() {
                    let mut header = reqwest::header::HeaderValue::from_str(system).ok()?;
                    header.set_sensitive(true);
                    req = req.header("x-zed-system-id", header);
                }
                send(req, endpoint).await
            }
            AG_MODELS => antigravity(http.as_ref(), req, key, &policy).await,
            CURSOR => cursor(http.as_ref(), &policy, req, key).await,
            GROK => grok(http.as_ref(), req, key, &policy).await,
            MM_CODE | MINIMAX_CN if oauth => minimax_code(req, endpoint, key, extra, &policy).await,
            GEMINI => gemini(http.as_ref(), &policy, req, key, account, plan).await,
            ULTRA => ultra(http.as_ref(), &policy, key, plan).await,
            QODER | QODER_CN => qoder(req, http.as_ref(), &policy, endpoint, key).await,
            KIRO => kiro(http.as_ref(), key, extra, &policy, !use_token).await,
            BUDDY | BUDDY_CN => {
                let ide = if endpoint == BUDDY_CN { "CLI" } else { "IDE" };
                let req = req.bearer_auth(key)
                    .header("user-agent", format!("{ide}/2.108.1 CodeBuddy/2.108.1"))
                    .header("x-product", "SaaS")
                    .header("x-ide-type", ide)
                    .header("x-ide-name", ide)
                    .header("x-requested-with", "XMLHttpRequest")
                    .header("x-codebuddy-request", "1")
                    .json(&json!({}));
                send(req, endpoint).await
            }
            MIMO => {
                let req = req.bearer_auth(key).header("x-mimo-source", "mimocode-cli");
                send(req, endpoint).await
            }
            DESIGN => design(http.as_ref(), &policy, req, key, extra).await,
            MINIMAX | MINIMAX_CN => match minimax(req, key, endpoint, &policy).await {
                Ok((body, evidence)) => {
                    minimax_evidence = Some(evidence);
                    Ok(body)
                }
                Err(code) => Err(code),
            },
            COMMAND => command_code(http.as_ref(), &policy, req, key).await,
            KIMI => {
                let req = req.header("content-type", "application/json");
                let req = if use_token {
                    let stored = text(extra, "deviceId").trim();
                    let fallback = format!("kimi-{}", Utc::now().timestamp_millis());
                    let device = if stored.is_empty()
                        || stored.len() > 128
                        || !stored.bytes().all(|b| b.is_ascii_graphic())
                    {
                        fallback.as_str()
                    } else {
                        stored
                    };
                    let os = match std::env::consts::OS {
                        "macos" => "macOS",
                        "windows" => "Windows",
                        "linux" => "Linux",
                        other => other,
                    };
                    let arch = match std::env::consts::ARCH {
                        "x86_64" => "x64",
                        "aarch64" => "arm64",
                        other => other,
                    };
                    req.bearer_auth(key)
                        .header("x-msh-platform", "9router")
                        .header("x-msh-version", env!("CARGO_PKG_VERSION"))
                        .header("x-msh-device-name", "unknown")
                        .header("x-msh-device-model", format!("{os} {arch}"))
                        .header("x-msh-device-id", device)
                } else {
                    let mut header = reqwest::header::HeaderValue::from_str(key).ok()?;
                    header.set_sensitive(true);
                    req.header("x-api-key", header)
                };
                match req.header("accept", "application/json").send().await {
                    Ok(res) if res.status().is_success() => read_json(res).await,
                    Ok(res) => {
                        let status = res.status();
                        let body = res.text().await.unwrap_or_default();
                        kimi_error = Some(format_kimi_usage_error(status.as_u16(), &body));
                        Err(status)
                    }
                    Err(_) => {
                        kimi_error = Some("Kimi Coding connected. Unable to fetch usage.".to_owned());
                        Err(Code::BAD_GATEWAY)
                    }
                }
            }
            CODEX => match req.bearer_auth(key).header("accept", "application/json").send().await {
                Ok(res) if !res.status().is_success() => {
                    let status = res.status();
                    if matches!(status, Code::UNAUTHORIZED | Code::FORBIDDEN) {
                        Err(status)
                    } else {
                        codex_status = Some(status);
                        Err(Code::BAD_GATEWAY)
                    }
                }
                Ok(res) => read_json(res).await,
                Err(_) => Err(Code::BAD_GATEWAY),
            },
            CODEX_CREDITS => {
                let req = req
                    .bearer_auth(key)
                    .header("openai-beta", "codex-1")
                    .header("originator", "codex_cli_rs");
                send(req, endpoint).await
            }
            CLAUDE => {
                if claude_cooling {
                    Err(Code::TOO_MANY_REQUESTS)
                } else {
                    let sent = send(claude_headers(req, key), endpoint).await;
                    if matches!(&sent, Err(Code::TOO_MANY_REQUESTS)) {
                        claude_429 = true;
                    }
                    sent
                }
            }
            GITHUB => {
                let mut token =
                    reqwest::header::HeaderValue::from_str(&format!("token {key}")).ok()?;
                token.set_sensitive(true);
                let req = req
                    .header("authorization", token)
                    .header("x-github-api-version", "2022-11-28")
                    .header("user-agent", "GitHubCopilotChat/0.26.7")
                    .header("editor-version", "vscode/1.100.0")
                    .header("editor-plugin-version", "copilot-chat/0.26.7");
                send(req, endpoint).await
            }
            CLINE if use_token => {
                let token = if key.starts_with("eyJ") && key.contains('.') {
                    format!("workos:{key}")
                } else {
                    key.to_owned()
                };
                let version = env!("CARGO_PKG_VERSION");
                let req = req
                    .bearer_auth(token)
                    .header("http-referer", "https://cline.bot")
                    .header("x-title", "Cline")
                    .header("user-agent", format!("9Router/{version}"))
                    .header("x-platform", std::env::consts::OS)
                    .header("x-client-type", "9router")
                    .header("x-client-version", version)
                    .header("x-core-version", version)
                    .header("x-is-multiroot", "false");
                send(req, endpoint).await
            }
            DEEPRELAY => match req.bearer_auth(key).header("accept", "application/json").send().await {
                Ok(res) if res.status() == Code::FORBIDDEN => {
                    let missing_scope = read_json(res).await.is_ok_and(|body| {
                        ["/error/code", "/error/type", "/code"].into_iter()
                            .filter_map(|path| body.pointer(path)?.as_str())
                            .find(|code| !code.is_empty()) == Some("insufficient_scope")
                    });
                    let message = if missing_scope {
                        "DeepRelay key is missing the billing:read scope needed to read the wallet."
                    } else {
                        "DeepRelay access forbidden for this API key."
                    };
                    if &db::get_provider_connection_by_id(pool, id).await.ok()?? != account {
                        return None;
                    }
                    return Some(Ok(json!({"plan":plan,"message":message})));
                }
                Ok(res) if res.status().is_success() => read_json(res).await,
                Ok(res) if res.status() == Code::UNAUTHORIZED => Err(res.status()),
                Ok(res) => {
                    let status = res.status();
                    let body = res.text().await.unwrap_or_default();
                    let trimmed: String = body.chars().take(120).collect();
                    let detail = if trimmed.is_empty() { String::new() } else { format!(": {trimmed}") };
                    let message = format!("DeepRelay balance API error ({}){detail}", status.as_u16());
                    if &db::get_provider_connection_by_id(pool, id).await.ok()?? != account {
                        return None;
                    }
                    return Some(Ok(json!({"plan":plan,"message":message})));
                }
                Err(_) => Err(Code::BAD_GATEWAY),
            },
            GO | ZEN if !oauth && !use_token => {
                let forbidden = |reason: &str| json!({"plan":plan,"message":format!("{plan} {reason} for this API key.")});
                let res = req.bearer_auth(key).header("accept", "application/json").send().await;
                match res {
                    Ok(res) if res.status() == Code::FORBIDDEN => {
                        let entitlement = read_json(res).await.is_ok_and(|body| {
                            body["error"]["type"] == "EntitlementError"
                        });
                        let reason = match (endpoint, entitlement) {
                            (GO, true) => "subscription required",
                            (ZEN, true) => "billing required",
                            _ => "access forbidden",
                        };
                        Ok(forbidden(reason))
                    }
                    Ok(res) if res.status().is_success() => read_json(res).await
                        .map(|body| windows(endpoint, plan, &body)),
                    Ok(res) => Err(res.status()),
                    Err(_) => Err(Code::BAD_GATEWAY),
                }
            }
            _ if relay => send_balance(req, endpoint, key).await,
            _ => fetch(http.as_ref()?, endpoint, key).await,
        };
        let claude_forbidden = endpoint == CLAUDE && matches!(&result, Err(Code::FORBIDDEN));
        let output = match result {
            Ok(ref data)
                if workspace.is_some_and(|id| {
                    !data["account_id"].is_null() && data["account_id"] != id
                }) =>
            {
                return None;
            }
            Ok(ref data) if use_token && auth_expired(data) => Err(Code::UNAUTHORIZED),
            Ok(ref data)
                if endpoint == CODEX
                    && (!data["error"].is_null()
                        || !data["message"].is_null()
                        || data["success"] == false
                        || data["ok"] == false) =>
            {
                Ok(codex_unavailable(None))
            }
            Ok(data) => match endpoint {
                CLAUDE => {
                    if view == View::Usage && oauth {
                        claude_patch = claude_recovery(account, &data);
                    }
                    Some(claude(&data))
                }
                CODEX => Some(codex(&data)),
                CODEX_CREDITS => credit_details(&data),
                GITHUB => Some(github(&data)),
                ZED => Some(zed(&data)),
                GEMINI | ULTRA | QODER | QODER_CN | AG_MODELS | CURSOR | GROK | MM_CODE => {
                    Some(data)
                }
                KIRO => kiro_rows(&data),
                BUDDY | BUDDY_CN => buddy(&data),
                MIMO => {
                    let row = &data["data"];
                    if data["code"] != 0 || !row.is_object() {
                        Some(json!({"plan":plan,"message":"Usage endpoint returned unexpected response."}))
                    } else if let Some(pct) = row["percent"].as_f64() {
                        let at = number(row, &["resetAt"])
                            .filter(|n| *n > 0.0)
                            .and_then(|n| reset(&json!(n)))
                            .or_else(|| reset(&row["resetDate"]));
                        Some(json!({"plan":plan,"quotas":{"Weekly":percent(pct.round(), at)}}))
                    } else {
                        Some(json!({"plan":plan,"message":"Usage data missing percent field."}))
                    }
                }
                DEEPSEEK => Some(deepseek(&data)),
                ROUTER_KEY => openrouter(http.as_ref(), &policy, key, &data["data"]).await,
                DEEPRELAY => deeprelay(http.as_ref(), &policy, key, &data).await,
                VERCEL => vercel(&data),
                OLLAMA => Some(ollama(http.as_ref(), &policy, key, &data).await),
                GROQ | COMMAND | DESIGN | MINIMAX | MINIMAX_CN => Some(data),
                KIMI => Some(kimi(&data)),
                GO | ZEN if !oauth && !use_token => Some(data),
                GO | ZEN | GLM | GLM_CN | CLINE | SYNTHETIC => Some(windows(endpoint, plan, &data)),
                _ => None,
            }
            .ok_or(Code::BAD_GATEWAY),
            Err(Code::UNAUTHORIZED | Code::FORBIDDEN) if endpoint == ZED => Ok(json!({
                "message":"Zed authentication failed. Sign in again from the dashboard or Zed editor."
            })),
            Err(Code::UNAUTHORIZED) if endpoint == MIMO => Ok(json!({
                "plan":plan,"message":"Weekly quota requires Xiaomi account session. API key alone is insufficient."
            })),
            Err(status) if endpoint == KIMI && status != Code::UNAUTHORIZED => {
                let message = kimi_error.clone()
                    .unwrap_or_else(|| format!("Kimi Coding connected. API Error {}", status.as_u16()));
                Ok(json!({"plan":plan,"message":message}))
            }
            Err(Code::FORBIDDEN) if endpoint == CODEX => Ok(codex_unavailable(Some(Code::FORBIDDEN))),
            Err(status) if matches!(endpoint, BUDDY | BUDDY_CN) => {
                let message = if matches!(status, Code::UNAUTHORIZED | Code::FORBIDDEN) {
                    "CodeBuddy CN credential invalid or expired.".to_owned()
                } else {
                    format!("CodeBuddy CN quota API error ({}).", status.as_u16())
                };
                Ok(json!({"message": message}))
            }
            Err(Code::UNAUTHORIZED | Code::FORBIDDEN) if oauth || use_token => {
                Err(Code::UNAUTHORIZED)
            }
            Err(Code::UNAUTHORIZED) if matches!(endpoint, GLM | GLM_CN | OLLAMA | VERCEL | KIMI | CLINE) => {
                let message = match endpoint {
                    KIMI => "Kimi authentication expired. Please re-authorize.".to_owned(),
                    CLINE => "ClinePass authentication expired. Please re-authorize.".to_owned(),
                    _ => format!("{plan} API key invalid or expired."),
                };
                Ok(json!({"plan":plan,"message":message}))
            }
            Err(Code::UNAUTHORIZED | Code::FORBIDDEN) => Ok(json!({
                "plan":plan,"message":format!("{plan} authentication failed. Check the API key.")
            })),
            Err(Code::BAD_GATEWAY) if endpoint == CODEX && codex_status.is_some() => {
                Ok(codex_unavailable(codex_status))
            }
            Err(Code::TOO_MANY_REQUESTS) => Err(Code::TOO_MANY_REQUESTS),
            Err(_) => Err(Code::BAD_GATEWAY),
        };
        let output = if endpoint == CLAUDE && !relay
            && matches!(&output, Err(status) if *status != Code::UNAUTHORIZED || claude_forbidden)
        {
            match claude_legacy(http.as_ref()?, key).await {
                ClaudeLegacy::Data(legacy) => Ok(legacy),
                ClaudeLegacy::Unauthorized => Err(Code::UNAUTHORIZED),
                ClaudeLegacy::Unavailable => Ok(json!({"message": CLAUDE_UNAVAILABLE})),
            }
        } else {
            output
        };
        let latest = db::get_provider_connection_by_id(pool, id).await.ok()??;
        if !same_connection(account, &latest) || self::proxy(pool, account).await? != proxy {
            return None;
        }
        if let (Some(state), Ok(data)) = (ag.as_mut(), &output)
            && data.get("message").is_none()
            && data["quotas"].as_object().is_some_and(|q| !q.is_empty())
        {
            let body = data.to_string();
            if ["accessToken", "refreshToken", "idToken", "apiKey"]
                .iter()
                .map(|field| text(account, field).trim())
                .all(|secret| {
                    let encoded = json!(secret).to_string();
                    secret.is_empty() || !body.contains(&encoded[1..encoded.len() - 1])
                })
            {
                state.data = Some(data.clone());
            }
        }
        Some(output)
    };
    let read_result = tokio::time::timeout(TIMEOUT, read).await;
    if claude_429 && let Some(slot) = claude_slot.as_deref_mut() {
        slot.cooldown = Some(Instant::now() + CLAUDE_429_COOLDOWN);
    }
    let keep_auth = matches!(&read_result, Ok(Some(Err(Code::UNAUTHORIZED))) | Ok(None));
    let stale = if is_claude && !force && !keep_auth {
        claude_slot.as_deref().and_then(|slot| slot.result.clone())
    } else {
        None
    };
    if let Some(old) = &stale {
        let fresh = matches!(&read_result, Ok(Some(Ok(data)))
            if !data.to_string().contains(key) && claude_cacheable(data));
        if !fresh {
            return response(Code::OK, old.clone());
        }
    }
    match read_result {
        Ok(Some(Ok(data))) if !data.to_string().contains(key) => {
            let cacheable = is_claude && claude_cacheable(&data);
            let patch = match endpoint {
                CLAUDE => claude_patch,
                CODEX if view == View::Usage => codex_recovery(account, &data),
                _ if view == View::Usage && !cached_quota => {
                    quota_recovery(account, &data, minimax_evidence.as_ref())
                }
                _ => None,
            };
            if let Some(patch) = patch
            {
                let expected = db::get_provider_connection_by_id(pool, id).await.ok().flatten()
                    .filter(|current| same_connection(account, current));
                let outcome = match expected.as_ref() {
                    Some(current) => db::update_provider_connection_if_current(pool, id, &patch, Some(current)).await,
                    None => Ok(None),
                };
                match outcome
                {
                    Ok(Some(updated)) => {
                        if cacheable {
                            store_claude_usage(claude_slot.as_deref_mut(), &data);
                        }
                        let mut result = response(Code::OK, data);
                        if endpoint == CODEX && patch.as_object().is_some_and(|fields| fields.keys().any(|key| {
                            key.starts_with("modelLock_") && updated[key].is_null()
                        }))
                        {
                            result.extensions_mut().insert(CodexUnlocked);
                        }
                        return result;
                    }
                    Ok(None) => return failure(Code::CONFLICT, "Connection changed"),
                    Err(_) => return failure(Code::INTERNAL_SERVER_ERROR, "Failed to update usage"),
                }
            }
            if cacheable {
                store_claude_usage(claude_slot.as_deref_mut(), &data);
            }
            response(Code::OK, data)
        }
        Ok(Some(Err(Code::UNAUTHORIZED))) if matches!(endpoint, KIRO | AG_MODELS | KIMI | CLINE | GROK) => {
            let message = match endpoint {
                KIRO => match text(&account["providerSpecificData"], "authMethod") {
                    "idc" => "Kiro quota API is unavailable for the current AWS IAM Identity Center session. Chat may still work. If this persists after renewing your session, reconnect Kiro.",
                    "google" | "github" => "Kiro quota API authentication expired. Chat may still work.",
                    _ => "Kiro quota API rejected the current token. Chat may still work.",
                },
                AG_MODELS => "Antigravity quota API authentication expired. Chat may still work.",
                KIMI => "Kimi authentication expired. Please re-authorize.",
                CLINE => "ClinePass authentication expired. Please re-authorize.",
                _ => "Grok CLI authentication expired. Please re-authorize.",
            };
            response(Code::UNAUTHORIZED, json!({"error":REAUTH,"message":message,"quotas":{}}))
        }
        Ok(Some(Err(Code::UNAUTHORIZED))) => failure(Code::UNAUTHORIZED, REAUTH),
        Ok(Some(Err(Code::SERVICE_UNAVAILABLE))) => {
            failure(Code::SERVICE_UNAVAILABLE, "Connection proxy unavailable")
        }
        Ok(Some(Err(Code::TOO_MANY_REQUESTS))) if endpoint == KIRO => response(
            Code::TOO_MANY_REQUESTS,
            json!({
                "error":"Provider usage rate limit reached",
                "message":"Unable to fetch Kiro usage right now. (429)",
                "quotas":{}
            }),
        ),
        Ok(Some(Err(Code::TOO_MANY_REQUESTS))) => {
            failure(Code::TOO_MANY_REQUESTS, "Provider usage rate limit reached")
        }
        Err(_) if is_claude => response(Code::OK, json!({"message": CLAUDE_UNAVAILABLE})),
        Err(_) => failure(Code::GATEWAY_TIMEOUT, "Provider usage request timed out"),
        _ => failure(Code::BAD_GATEWAY, "Failed to fetch provider usage"),
    }
}

fn can_route_refresh(row: &Value, endpoint: &str, route: &str) -> bool {
    if !RefreshError::supports_connection_refresh_proxy(row) { return false; }
    if !crate::open_sse::lib::is_relay(route) { return true; }
    let policy = NetworkPolicy { proxy: Some(route), ..Default::default() };
    if matches!(endpoint, MM_CODE | MINIMAX_CN) {
        let Ok((origin, _)) = minimax_site(endpoint) else { return false; };
        let Ok(url) = Url::parse(origin) else { return false; };
        if !crate::open_sse::lib::provider_route(&url, &policy, true).is_ok_and(|v| v.is_some()) { return false; }
    }
    relay_quota(endpoint) && Url::parse(endpoint).is_ok_and(|url| {
        crate::open_sse::lib::provider_route(&url, &policy, true).is_ok_and(|v| v.is_some())
    })
}

// Every secondary destination is checked independently before forwarding credentials.
fn relay_quota(endpoint: &str) -> bool {
    matches!(endpoint, QODER | QODER_CN | CLAUDE | CODEX | CODEX_CREDITS | GITHUB | ZED | KIMI | CLINE | GO | ZEN | MIMO
        | BUDDY | BUDDY_CN | DEEPSEEK | VERCEL | SYNTHETIC | GLM | GLM_CN | GROQ
        | ROUTER_KEY | DEEPRELAY | OLLAMA | GEMINI | AG_MODELS | CURSOR
        | DESIGN | COMMAND | GROK | KIRO | ULTRA | MINIMAX | MINIMAX_CN | MM_CODE)
}

// Never fall back to direct delivery for unresolved proxy or relay settings.
async fn proxy(pool: &SqlitePool, account: &Value) -> Option<Option<String>> {
    // Resolve both Node pool ID spellings and reject conflicts in one place.
    let url = RefreshError::saved_proxy(pool, account, account["provider"].as_str()?).await.ok()?;
    if url.as_deref().is_some_and(|url| url.trim().is_empty()) {
        return None;
    }
    Some(url)
}

async fn fetch(http: &Client, endpoint: &'static str, key: &str) -> Result<Value, Code> {
    let request = if endpoint == OLLAMA_ME {
        http.post(endpoint).header("content-length", "0")
    } else {
        http.get(endpoint)
    };
    send_balance(request, endpoint, key).await
}

async fn send_balance(request: reqwest::RequestBuilder, endpoint: &str, key: &str) -> Result<Value, Code> {
    let mut req = request.bearer_auth(key);
    if matches!(
        endpoint,
        DEEPSEEK | MINIMAX | MINIMAX_CN | MINIMAX_ALT | MINIMAX_CN_ALT
    ) {
        req = req.header("content-type", "application/json");
    }
    send(req, endpoint).await
}

// Like `send_balance`, but on a non-2xx response reads the body instead of
// discarding it — several upstreams (MiniMax, Kimi, Grok CLI, CodeBuddy,
// Command Code, OpenDesign Go, DeepRelay) embed the real error detail in the
// body rather than the status line, and JS inspects it before classifying
// the failure. Network-level failures still collapse to BAD_GATEWAY with an
// empty body, matching `send`'s prior behavior for that case.
async fn send_balance_capture(request: reqwest::RequestBuilder, endpoint: &str, key: &str) -> (Code, Value, String) {
    let mut req = request.bearer_auth(key);
    if matches!(
        endpoint,
        DEEPSEEK | MINIMAX | MINIMAX_CN | MINIMAX_ALT | MINIMAX_CN_ALT
    ) {
        req = req.header("content-type", "application/json");
    }
    send_capture(req, endpoint).await
}

async fn send_capture(req: reqwest::RequestBuilder, _endpoint: &str) -> (Code, Value, String) {
    let Ok(mut res) = req.header("accept", "application/json").send().await else {
        return (Code::BAD_GATEWAY, json!({}), String::new());
    };
    let status = res.status();
    let mut body = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(chunk)) => {
                if chunk.len() > MAX_BYTES.saturating_sub(body.len()) {
                    break;
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&body).into_owned();
    let json = serde_json::from_slice::<Value>(&body)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    (status, json, text)
}

async fn send(req: reqwest::RequestBuilder, endpoint: &str) -> Result<Value, Code> {
    let res = req
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|_| Code::BAD_GATEWAY)?;
    if !res.status().is_success() {
        return Err(res.status());
    }
    if endpoint == GROQ {
        return Ok(groq(res.headers()));
    }
    read_json(res).await
}

async fn read_json(mut res: reqwest::Response) -> Result<Value, Code> {
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| Code::BAD_GATEWAY)? {
        if chunk.len() > MAX_BYTES - body.len() {
            return Err(Code::BAD_GATEWAY);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<Value>(&body)
        .ok()
        .filter(Value::is_object)
        .ok_or(Code::BAD_GATEWAY)
}

fn number(data: &Value, names: &[&str]) -> Option<f64> {
    names
        .iter()
        .map(|&k| &data[k])
        .find(|v| !v.is_null())
        .and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()))
        .filter(|v| v.is_finite())
}

fn design_credits(value: &Value) -> Option<u128> {
    if let Some(n) = value.as_u64() {
        return (n < 1 << 53).then_some(n.into());
    }
    let raw = value.as_str()?.trim();
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

fn design_windows(data: &Value, quotas: &mut Value) {
    let plan = &data["codingPlan"];
    let Some(windows) = plan["windows"].as_array() else {
        return;
    };
    if plan["eligible"] == false {
        return;
    }
    for (duration, name) in [(18000.0, "Session (5h)"), (604800.0, "Weekly (7d)")] {
        let Some(w) = windows
            .iter()
            .find(|w| number(w, &["durationSeconds"]) == Some(duration))
        else {
            continue;
        };
        let (Some(used), Some(limit)) = (
            design_credits(&w["usedCredits"]),
            design_credits(&w["limitCredits"]),
        ) else {
            continue;
        };
        let Some(ratio) = limit
            .saturating_sub(used)
            .checked_mul(1_000_000_000)
            .and_then(|n| n.checked_div(limit))
        else {
            continue;
        };
        quotas[name] = json!({"used":used as f64,"total":limit as f64,
            "remainingPercentage":round2(ratio as f64 / 10_000_000.0),
            "resetAt":reset(&w["resetsAt"]),"unlimited":false});
    }
}

async fn design(http: Option<&Client>, policy: &NetworkPolicy<'_>, primary: reqwest::RequestBuilder, key: &str, extra: &Value) -> Result<Value, Code> {
    let pinned = text(extra, "opendesignWorkspaceId").trim();
    let list;
    let id = if pinned.is_empty() {
        list = send_balance(primary, DESIGN, key).await?;
        let mut ids = list["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| text(item, "workspaceId").trim())
            .filter(|id| !id.is_empty());
        let Some(id) = ids.next() else {
            return Ok(
                json!({"plan":DESIGN_PLAN,"message":"Unable to resolve the OpenDesign workspace: no workspace found for this Control Key. Check the Control Key (vela_ctrl_...) or set workspaceId manually."}),
            );
        };
        if ids.next().is_some() {
            return Ok(
                json!({"plan":DESIGN_PLAN,"message":"This Control Key sees multiple workspaces. Pick the account's workspace in the provider settings (providerSpecificData.opendesignWorkspaceId) so another workspace's quota is not shown here."}),
            );
        }
        id
    } else {
        pinned
    };
    if id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(Code::BAD_GATEWAY);
    }
    let read = |suffix: &'static str| async move {
        let target = format!("{DESIGN}/{id}/{suffix}");
        let req = quota_request(http, policy, reqwest::Method::GET, &target)
            .await
            .map_err(|code| (code, String::new()))?
            .bearer_auth(key)
            .header("x-vela-workspace-id", id)
            .timeout(Duration::from_secs(10));
        let (status, data, body) = send_capture(req, DESIGN).await;
        if status.is_success() { Ok(data) } else { Err((status, body)) }
    };
    let (plan, wallet) = tokio::join!(read("billing/preflight"), read("wallet/balance"));
    let mut quotas = json!({});
    let mut errors = Vec::new();
    for (label, result) in [("preflight", plan), ("wallet", wallet)] {
        let data = match result {
            Ok(data) if text(&data, "workspaceId").trim() == id => data,
            Ok(_) => {
                errors.push(format!("{label}: workspaceId mismatch"));
                continue;
            }
            Err((status, body)) => {
                let trimmed: String = body.chars().take(120).collect();
                let detail = if trimmed.is_empty() { String::new() } else { format!(": {trimmed}") };
                errors.push(format!("{label}: HTTP {}{detail}", status.as_u16()));
                continue;
            }
        };
        if label == "preflight" {
            design_windows(&data, &mut quotas);
        } else if data["balanceUsd"].is_string()
            && let Some(usd) = number(&data, &["balanceUsd"]).filter(|v| *v >= 0.0)
            && round2(usd).is_finite()
        {
            quotas["Balance ($)"] = json!({"used":0,"total":round2(usd),"remainingPercentage":100,
                "resetAt":null,"unlimited":false,"unit":"USD"});
        }
    }
    if quotas != json!({}) {
        return Ok(json!({"plan":DESIGN_PLAN,"quotas":quotas}));
    }
    if errors.len() == 2 {
        return Ok(
            json!({"plan":DESIGN_PLAN,"message":format!("Could not read OpenDesign Go quota — {}", errors.join("; "))}),
        );
    }
    let detail = errors
        .first()
        .map(|e| format!(" ({e})"))
        .unwrap_or_default();
    Ok(
        json!({"plan":DESIGN_PLAN,"quotas":{},"message":format!("OpenDesign Go is connected but this account reports no quota{detail}.")}),
    )
}

fn minimax_name(model: &Value) -> String {
    let name = first(model, &["model_name", "modelName"])
        .as_str()
        .unwrap_or("")
        .trim();
    match name {
        "" => "MiniMax".into(),
        "MiniMax-M*" | "general" => "M-series".into(),
        _ => name
            .split(|c: char| c.is_whitespace() || matches!(c, '_' | '-'))
            .filter(|s| !s.is_empty())
            .map(|word| {
                let mut word = word.to_owned();
                if let Some(ch) = word.get_mut(..1) {
                    ch.make_ascii_uppercase();
                }
                match word.as_str() {
                    "To" => "to".to_owned(),
                    "Tts" | "Hd" => word.to_ascii_uppercase(),
                    _ => word,
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    }
}

#[derive(Clone, Copy, Default)]
struct MiniMaxEvidence {
    measured: usize,
    exhausted: bool,
}

async fn minimax(
    primary: reqwest::RequestBuilder,
    key: &str,
    endpoint: &'static str,
    policy: &NetworkPolicy<'_>,
) -> Result<(Value, MiniMaxEvidence), Code> {
    let invalid = || json!({"message":"MiniMax API key invalid or inactive. Use an active Token/Coding Plan key."});
    // JS inspects both the upstream base_resp status and the raw error body for
    // auth-like text, regardless of the HTTP status code.
    let auth_like = |status: Code, data: &Value, text: &str| -> bool {
        let base = first(data, &["base_resp", "baseResp"]);
        let code = number(base, &["status_code", "statusCode"]).unwrap_or_default();
        let message = first(base, &["status_msg", "statusMsg"]).as_str().unwrap_or("").to_owned();
        let combined = format!("{message} {text}").to_ascii_lowercase();
        status == Code::UNAUTHORIZED
            || status == Code::FORBIDDEN
            || code == 1004.0
            || [
                "token plan",
                "coding plan",
                "invalid api key",
                "invalid key",
                "unauthorized",
                "inactive",
            ]
            .iter()
            .any(|s| combined.contains(s))
    };

    let mut remaining_count = endpoint == MINIMAX_CN;
    let (status, mut data, mut text) = send_balance_capture(primary, endpoint, key).await;
    if auth_like(status, &data, &text) {
        return Ok((invalid(), MiniMaxEvidence::default()));
    }
    if !status.is_success() {
        if status.is_server_error() || status == Code::NOT_FOUND || status == Code::METHOD_NOT_ALLOWED {
            let alt = if remaining_count {
                MINIMAX_CN_ALT
            } else {
                MINIMAX_ALT
            };
            let fallback_sent = if let Ok(url) = Url::parse(alt) {
                crate::open_sse::lib::provider_request(reqwest::Method::GET, &url, policy, true)
                    .await
                    .ok()
            } else {
                None
            };
            let Some(fallback) = fallback_sent else {
                return Ok((minimax_error(status.as_u16()), MiniMaxEvidence::default()));
            };
            remaining_count = true;
            let (s2, d2, t2) = send_balance_capture(fallback, alt, key).await;
            if auth_like(s2, &d2, &t2) {
                return Ok((invalid(), MiniMaxEvidence::default()));
            }
            if !s2.is_success() {
                return Ok((minimax_error(s2.as_u16()), MiniMaxEvidence::default()));
            }
            data = d2;
            text = t2;
        } else {
            return Ok((minimax_error(status.as_u16()), MiniMaxEvidence::default()));
        }
    }
    let _ = &text;
    let base = first(&data, &["base_resp", "baseResp"]);
    let api_status = number(base, &["status_code", "statusCode"]).unwrap_or_default();
    if api_status != 0.0 {
        let detail = first(base, &["status_msg", "statusMsg"]).as_str().unwrap_or("").trim().to_owned();
        let detail = if detail.is_empty() { "Upstream quota API error".to_owned() } else { detail };
        return Ok((json!({"message":format!("MiniMax connected. {detail}")}), MiniMaxEvidence::default()));
    }
    let mut quotas = json!({});
    let mut evidence = MiniMaxEvidence::default();
    let now = Utc::now().timestamp_millis();
    for model in first(&data, &["model_remains", "modelRemains"])
        .as_array()
        .into_iter()
        .flatten()
    {
        let name = minimax_name(model);
        if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
            continue;
        }
        for (label, totals, counts, percents, durations, ends) in [
            (
                "5h",
                ["current_interval_total_count", "currentIntervalTotalCount"],
                ["current_interval_usage_count", "currentIntervalUsageCount"],
                [
                    "current_interval_remaining_percent",
                    "currentIntervalRemainingPercent",
                ],
                ["remains_time", "remainsTime"],
                ["end_time", "endTime"],
            ),
            (
                "7d",
                ["current_weekly_total_count", "currentWeeklyTotalCount"],
                ["current_weekly_usage_count", "currentWeeklyUsageCount"],
                [
                    "current_weekly_remaining_percent",
                    "currentWeeklyRemainingPercent",
                ],
                ["weekly_remains_time", "weeklyRemainsTime"],
                ["weekly_end_time", "weeklyEndTime"],
            ),
        ] {
            let pct = number(model, &percents).map(|v| v.clamp(0.0, 100.0));
            let total_raw = number(model, &totals).map(|n| n.max(0.0)).unwrap_or(0.0);
            if total_raw <= 0.0 && pct.is_none() {
                continue;
            }
            let count = number(model, &counts);
            let (total, used, measured) = if total_raw > 0.0 {
                let remaining = count.map(|n| n.max(0.0)).unwrap_or(0.0);
                let used = if remaining_count {
                    (total_raw - remaining).max(0.0)
                } else {
                    remaining.min(total_raw)
                };
                // A missing count is display-only; it is not evidence of a reset.
                (total_raw, used, pct.is_some() || count.is_some_and(|n| n >= 0.0))
            } else {
                let p = pct.unwrap_or(0.0);
                let used = if remaining_count {
                    100.0 - p.round()
                } else {
                    (100.0 * (1.0 - p / 100.0)).round()
                };
                (100.0, used, true)
            };
            let left = total - used;
            let remaining_pct = pct.unwrap_or(left / total * 100.0);
            if measured {
                evidence.measured += 1;
                if remaining_pct <= 0.0 {
                    evidence.exhausted = true;
                }
            }
            let at = if let Some(ms) = number(model, &durations).filter(|n| *n > 0.0) {
                now.checked_add(ms as i64)
                    .and_then(DateTime::from_timestamp_millis)
                    .map(iso)
            } else {
                reset(first(model, &ends))
            };
            quotas[format!("{name} ({label})")] = json!({"used":used,"total":total,"remaining":left,
                "remainingPercentage":remaining_pct,"resetAt":at,"unlimited":false});
        }
    }
    if quotas == json!({}) {
        return Ok((json!({"message":"MiniMax connected. No quota data was returned."}), MiniMaxEvidence::default()));
    }
    Ok((json!({"quotas":quotas}), evidence))
}

fn minimax_error(status: u16) -> Value {
    json!({"message":format!("MiniMax connected. MiniMax usage endpoint error ({status})")})
}

// Best-effort extract a human message from Kimi's Connect-RPC-ish error body.
fn format_kimi_usage_error(status: u16, body: &str) -> String {
    if status == 401 {
        return "Kimi authentication expired. Please re-authorize.".to_owned();
    }
    let parsed: Value = serde_json::from_str(body).ok().filter(Value::is_object).unwrap_or(json!({}));
    let detail0 = parsed["details"].as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null);
    let debug = if detail0["debug"].is_null() { &parsed["debug"] } else { &detail0["debug"] };
    let reason = first(debug, &["reason"]).as_str().filter(|s| !s.is_empty())
        .or_else(|| parsed["reason"].as_str())
        .unwrap_or("")
        .to_owned();
    let localized = debug["localizedMessage"]["message"].as_str()
        .or_else(|| detail0["localizedMessage"]["message"].as_str())
        .or_else(|| parsed["message"].as_str())
        .unwrap_or("")
        .to_owned();
    if status == 403 {
        let code = parsed["code"].as_str().unwrap_or("");
        let combined = format!("{code} {localized} {body}").to_ascii_lowercase();
        if reason == "REASON_FEATURE_NO_PERMISSION"
            || ["permission_denied", "do not have permission", "subscribe"].iter().any(|s| combined.contains(s))
        {
            return if localized.is_empty() {
                "Kimi connected, but this account has no permission to view usage. Subscribe to Kimi Code to access quota.".to_owned()
            } else {
                localized
            };
        }
    }
    let snippet: String = if !localized.is_empty() { localized } else { body.to_owned() };
    let snippet: String = snippet.chars().take(100).collect();
    if snippet.is_empty() {
        format!("Kimi Coding connected. API Error {status}")
    } else {
        format!("Kimi Coding connected. API Error {status}: {snippet}")
    }
}

fn kimi(data: &Value) -> Value {
    let plan = match text(&data["user"]["membership"], "level") {
        "LEVEL_BASIC" => "Moderato",
        "LEVEL_INTERMEDIATE" => "Allegretto",
        "LEVEL_ADVANCED" => "Allegro",
        "LEVEL_STANDARD" => "Vivace",
        _ => "Kimi Coding",
    };
    let mut quotas = json!({});
    let windows = std::iter::once(("Weekly", &data["usage"])).chain(
        data["limits"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| ("Ratelimit", &item["detail"])),
    );
    for (name, row) in windows {
        let Some(total) = number(row, &["limit", "Limit"]).filter(|n| *n > 0.0) else {
            continue;
        };
        let remaining = number(row, &["remaining", "Remaining"]).filter(|n| *n >= 0.0);
        let used = number(row, &["used", "Used"])
            .filter(|n| *n >= 0.0)
            .or_else(|| remaining.map(|left| (total - left).max(0.0)))
            .unwrap_or(0.0);
        let pct = remaining.unwrap_or(total - used).max(0.0) / total * 100.0;
        let at = reset(first(
            row,
            &["resetTime", "ResetTime", "reset_at", "resetAt"],
        ));
        if pct.is_finite() && used.is_finite() {
            quotas[name] = json!({"used":used,"total":total,"remainingPercentage":pct,"resetAt":at,"unlimited":false});
        }
    }
    if quotas == json!({}) {
        return json!({"plan":plan,"message":"Kimi Coding connected. Usage tracked per request."});
    }
    json!({"plan":plan,"quotas":quotas})
}

async fn command_code(http: Option<&Client>, policy: &NetworkPolicy<'_>, primary: reqwest::RequestBuilder, key: &str) -> Result<Value, Code> {
    let session = uuid::Uuid::new_v4().to_string();
    let request = |req: reqwest::RequestBuilder| {
        req.bearer_auth(key)
            .header("content-type", "application/json")
            .header("user-agent", "cli")
            .header("x-command-code-version", "1.96.1")
            .header("x-cli-environment", "production")
            .header("x-cli-surface", "cli")
            .header("x-taste-learning", "false")
            .header("x-project-slug", "9router")
            .header("x-session-id", session.as_str())
    };
    let who = match send(request(primary), COMMAND).await {
        Ok(v) => v,
        Err(status) if matches!(status, Code::UNAUTHORIZED | Code::FORBIDDEN) => return Err(status),
        Err(status) => {
            return Ok(json!({"plan":"Command Code","message":format!("Command Code usage API error ({})", status.as_u16())}));
        }
    };
    let org = &who["org"]["id"];
    let billing = |url: &'static str| {
        let mut target = Url::parse(url).map_err(|_| Code::BAD_GATEWAY)?;
        if !org.is_null() {
            let id = org
                .as_str()
                .filter(|id| {
                    !id.is_empty()
                        && id.len() <= 128
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                })
                .ok_or(Code::BAD_GATEWAY)?;
            target.query_pairs_mut().append_pair("orgId", id);
        }
        Ok::<_, Code>(target)
    };
    let credits = billing(CREDITS)?;
    let subs = billing(SUBSCRIPTIONS)?;
    let (credits_req, subs_req) = tokio::try_join!(
        quota_request(http, policy, reqwest::Method::GET, credits.as_str()),
        quota_request(http, policy, reqwest::Method::GET, subs.as_str()),
    )?;
    let credits_req = request(credits_req).timeout(EXTRA_TIMEOUT);
    let subs_req = request(subs_req).timeout(EXTRA_TIMEOUT);
    let (credits_result, subs_result) = tokio::join!(send(credits_req, CREDITS), send(subs_req, SUBSCRIPTIONS));
    if matches!(&credits_result, Err(Code::UNAUTHORIZED | Code::FORBIDDEN))
        || matches!(&subs_result, Err(Code::UNAUTHORIZED | Code::FORBIDDEN))
    {
        return Err(Code::UNAUTHORIZED);
    }
    let credits = match credits_result {
        Ok(v) => v,
        Err(status) => {
            return Ok(json!({"plan":"Command Code","message":format!("Command Code credits API error ({})", status.as_u16())}));
        }
    };
    let subs = match subs_result {
        Ok(v) => v,
        Err(status) => {
            return Ok(json!({"plan":"Command Code","message":format!("Command Code subscriptions API error ({})", status.as_u16())}));
        }
    };
    for body in [&credits, &subs, &subs["data"], &credits["credits"]] {
        if !body["orgId"].is_null() && &body["orgId"] != org {
            return Err(Code::BAD_GATEWAY);
        }
    }
    let sub = &subs["data"];
    let (plan, cap): (&str, f64) = match text(sub, "planId").trim().to_ascii_lowercase().as_str() {
        "individual-go" | "individual-go-v1" | "go" | "go-v1" => ("Go", 10.0),
        "individual-goat" | "goat" => ("GOAT", 70.0),
        "individual-pro" | "pro" => ("Pro", 30.0),
        "individual-pro-v1" => ("Pro", 80.0),
        "individual-provider" | "provider" => ("Provider", 15.0),
        "individual-max" | "max" => ("Max", 150.0),
        "individual-ultra" | "ultra" => ("Ultra", 300.0),
        "teams-pro" => ("Teams Pro", 40.0),
        _ => ("Command Code", 0.0),
    };
    let c = &credits["credits"];
    let mut remaining = None;
    for field in ["monthlyCredits", "purchasedCredits", "freeCredits"] {
        if !c[field].is_null() {
            remaining =
                Some(remaining.unwrap_or(0.0) + number(c, &[field]).ok_or(Code::BAD_GATEWAY)?);
        }
    }
    let remaining = remaining
        .filter(|v: &f64| v.is_finite())
        .ok_or(Code::BAD_GATEWAY)?;
    let used = if cap > 0.0 {
        (cap - remaining).max(0.0)
    } else {
        0.0
    };
    let mut quotas = json!({"Credits":{"name":"Monthly","used":used,"total":if cap>0.0 {cap} else {remaining},
        "percentage":if cap>0.0 {(used/cap*100.0).round()} else {0.0},"colorPercentage":if cap>0.0 {(remaining/cap*100.0).round()} else {100.0},
        "percentageIsUsed":true,"remaining":remaining,"unlimited":cap<=0.0,"resetAt":reset(&sub["currentPeriodEnd"])}});
    for (field, label, name) in [
        ("fiveHour", "Session (5h)", "5-hour limit"),
        ("weekly", "Weekly", "Weekly limit"),
    ] {
        let row = &credits["windowLimits"][field];
        let used = number(row, &["used"]).unwrap_or(0.0);
        let total = number(row, &["cap"]).unwrap_or(0.0);
        if total <= 0.0 && used <= 0.0 {
            continue;
        }
        quotas[label] = json!({"name":name,"used":used,"total":total,"percentage":if total>0.0 {(used/total*100.0).round()} else {0.0},
            "colorPercentage":if total>0.0 {((total-used)/total*100.0).round()} else {100.0},"percentageIsUsed":true,
            "remaining":(total-used).max(0.0),"unlimited":false,"resetAt":reset(&row["resetAt"]),
            "emptyMessage":if used==0.0 && row["resetAt"].is_null() {Some("No usage in this window")} else {None}});
    }
    Ok(json!({"plan":plan,"quotas":quotas}))
}

fn deepseek(data: &Value) -> Value {
    let mut quotas = json!({});
    for item in data["balance_infos"].as_array().into_iter().flatten() {
        let currency = text(item, "currency").to_ascii_uppercase();
        if currency.len() != 3 || !currency.bytes().all(|c| c.is_ascii_uppercase()) {
            continue;
        }
        let Some(amount) = number(item, &["total_balance", "totalBalance"]) else {
            continue;
        };
        let total = amount.max(0.0);
        quotas[format!("Balance ({currency})")] = json!({
            "used":0,"total":total,"remainingPercentage":if total > 0.0 {100} else {0},
            "resetAt":null,"unlimited":false,"isCreditBalance":true,"currency":currency
        });
    }
    if quotas == json!({}) {
        return json!({"plan":"DeepSeek","message":"DeepSeek connected. No balance data returned."});
    }
    let plan = if data["is_available"] == true || data["isAvailable"] == true {
        "DeepSeek"
    } else {
        "DeepSeek (Insufficient Balance)"
    };
    json!({"plan":plan,"quotas":quotas})
}

fn reset(value: &Value) -> Option<String> {
    if let Some(n) = value.as_f64() {
        if n == 0.0 {
            return None;
        }
        let ms = if n < 1e12 { n * 1000.0 } else { n };
        return DateTime::from_timestamp_millis(ms as i64).map(iso);
    }
    let raw = value.as_str()?;
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let n = raw.parse::<i64>().ok()?;
        let ms = if n < 1_000_000_000_000 {
            n.checked_mul(1000)?
        } else {
            n
        };
        return DateTime::from_timestamp_millis(ms).map(iso);
    }
    DateTime::parse_from_rfc3339(raw)
        .or_else(|_| DateTime::parse_from_rfc2822(raw))
        .ok()
        .map(|t| iso(t.to_utc()))
        .or_else(|| {
            let date = chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
            Some(iso(date.and_hms_opt(0, 0, 0)?.and_utc()))
        })
}

async fn openrouter(http: Option<&Client>, policy: &NetworkPolicy<'_>, key: &str, data: &Value) -> Option<Value> {
    if !data.is_object() {
        return None;
    }
    let mut quotas = json!({});
    if data["is_free_tier"] != true {
        if let Ok(raw) = quota_balance(http, policy, ROUTER_CREDITS, key).await {
            let c = raw.get("data").unwrap_or(&raw);
            if let (Some(total), Some(used)) = (
                number(c, &["total_credits", "balance", "credit_balance", "limit"]),
                number(c, &["total_usage", "used", "spent", "usage"]),
            ) {
                quotas["credits"] = json!({"name":"Credits","unit":"USD","resetAt":null,
                    "total":total,"used":used});
            }
        }
        let b = &data["effective_budget"];
        if let (Some(used), Some(total)) = (number(b, &["spend_usd"]), number(b, &["limit_usd"])) {
            quotas["budget"] = json!({"name":"Budget","unit":"USD","resetAt":reset(&b["resets_at"]),
                "used":used,"total":total});
        }
    }
    let free = &data["free_model_daily_requests"];
    if let (Some(used), Some(total)) = (number(free, &["used"]), number(free, &["limit"])) {
        let midnight = Utc::now()
            .date_naive()
            .succ_opt()?
            .and_hms_opt(0, 0, 0)?
            .and_utc();
        quotas["free_requests"] = json!({"name":"Free requests","unit":"requests",
            "resetAt":iso(midnight),"used":used,"total":total});
    }
    Some(json!({"plan":"OpenRouter","quotas":quotas}))
}

fn vercel(data: &Value) -> Option<Value> {
    // Node uses the free monthly credit only as the display denominator.
    const MONTHLY_CREDIT: f64 = 5.0;
    let balance = number(data, &["balance"])?;
    let used = number(data, &["total_used"])?;
    if balance <= 0.0 && used <= 0.0 {
        return Some(json!({"plan":"Pay-as-you-go","quotas":{},
            "message":"Vercel AI Gateway connected. No credit allocation found (BYOK or unfunded account)."}));
    }
    Some(json!({"plan":"Pay-as-you-go","quotas":{
        "Used (USD)":{"used":used,"total":0,"remaining":0,"remainingPercentage":100,"unlimited":true},
        "Remaining (USD)":{"used":balance,"total":MONTHLY_CREDIT,"remaining":balance,
            "remainingPercentage":balance / MONTHLY_CREDIT * 100.0,"unlimited":false}
    }}))
}

async fn quota_request(http: Option<&Client>, policy: &NetworkPolicy<'_>, method: reqwest::Method, endpoint: &str) -> Result<reqwest::RequestBuilder, Code> {
    if let Some(client) = http { return Ok(client.request(method, endpoint)); }
    if !policy.proxy.is_some_and(crate::open_sse::lib::is_relay) { return Err(Code::SERVICE_UNAVAILABLE); }
    let url = Url::parse(endpoint).map_err(|_| Code::BAD_GATEWAY)?;
    crate::open_sse::lib::provider_request(method, &url, policy, true).await.map_err(|_| Code::SERVICE_UNAVAILABLE)
}

async fn quota_balance(http: Option<&Client>, policy: &NetworkPolicy<'_>, endpoint: &'static str, key: &str) -> Result<Value, Code> {
    if let Some(client) = http { return fetch(client, endpoint, key).await; }
    let request = if endpoint == OLLAMA_ME {
        quota_request(None, policy, reqwest::Method::POST, endpoint).await?.header("content-length", "0")
    } else {
        quota_request(None, policy, reqwest::Method::GET, endpoint).await?
    };
    send_balance(request, endpoint, key).await
}

async fn extra(http: Option<&Client>, policy: &NetworkPolicy<'_>, endpoint: &'static str, key: &str) -> Option<Value> {
    tokio::time::timeout(EXTRA_TIMEOUT, quota_balance(http, policy, endpoint, key))
        .await
        .ok()?
        .ok()
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

async fn deeprelay(http: Option<&Client>, policy: &NetworkPolicy<'_>, key: &str, data: &Value) -> Option<Value> {
    let dollars = number(data, &["balance_dollars"])
        .or_else(|| number(data, &["balance_cents"]).map(|n| n / 100.0))?;
    let total = round2(dollars.max(0.0));
    if !total.is_finite() {
        return None;
    }
    let mut quotas = json!({"Balance ($)":{"used":0,"total":total,"unit":"USD","resetAt":null,
        "remainingPercentage":if dollars > 0.0 {100} else {0},"unlimited":false}});
    let spend = |used: f64| json!({"used":used,"total":0,"remainingPercentage":100,"resetAt":null,"unlimited":true,"unit":"USD"});
    if let Some(rate) = number(data, &["burn_cents_per_hour"]).filter(|n| n.round() > 0.0) {
        quotas["Burn rate ($/h)"] = spend(rate.round() / 100.0);
    }
    if let Some(history) = extra(http, policy, SPEND, key).await
        && let Some(rows) = history["data"].as_array().filter(|r| !r.is_empty())
    {
        let cents = rows.iter().filter_map(|r| number(r, &["cost_cents"])).sum::<f64>();
        if cents.is_finite() {
            let mut row = spend(cents.round() / 100.0);
            row["windowStart"] = json!(rows.iter().filter_map(|r| reset(&r["bucket_start"])).min());
            quotas["Spend (30d)"] = row;
        }
    }
    Some(json!({"plan":"DeepRelay","quotas":quotas}))
}

fn percent(remaining: f64, at: Option<String>) -> Value {
    let remaining = remaining.clamp(0.0, 100.0);
    json!({"used":round2(100.0 - remaining),"total":100,"remainingPercentage":remaining,
        "resetAt":at,"unlimited":false})
}

fn windows(endpoint: &str, plan: &str, data: &Value) -> Value {
    let mut quotas = json!({});
    let mut glm_plan: Option<String> = None;
    match endpoint {
        GO | ZEN => {
            if !data["usage"].is_object() {
                return json!({"plan":plan,"message":format!("{plan} usage response did not contain quota data.")});
            }
            for (key, label) in [
                ("rolling", "Rolling"),
                ("weekly", "Weekly"),
                ("monthly", "Monthly"),
            ] {
                let item = &data["usage"][key];
                if let Some(raw) = number(item, &["percent"]) {
                    quotas[label] = percent_window(raw, &item["resetsAt"]);
                }
            }
        }
        SYNTHETIC => {
            for (label, item) in [
                ("Subscription", &data["subscription"]),
                ("Search (hourly)", &data["search"]["hourly"]),
            ] {
                if let Some(total) = number(item, &["limit"]).filter(|n| *n > 0.0)
                    && let Some(raw) = number(item, &["requests"])
                {
                    let used = raw.clamp(0.0, total);
                    quotas[label] = json!({"used":used,"total":total,"resetAt":reset(&item["renewsAt"]),
                        "remainingPercentage":((total-used)/total*100.0).round(),"unlimited":false});
                }
            }
            let weekly = &data["planWeeklyLimit"];
            if let Some(left) = number(weekly, &["percentRemaining"]) {
                quotas["Weekly"] = percent(left, reset(&weekly["nextRegenAt"]));
            }
        }
        CLINE => {
            for item in data["data"]["limits"].as_array().into_iter().flatten() {
                let label = match text(item, "type") {
                    "five_hour" => "Session (5h)",
                    "weekly" => "Weekly (7d)",
                    "monthly" => "Monthly",
                    _ => continue,
                };
                if let Some(raw) = number(item, &["percentUsed"]) {
                    let used = raw.clamp(0.0, 100.0);
                    quotas[label] = json!({"used":used,"total":100,"remainingPercentage":100.0-used,
                        "resetAt":reset(&item["resetsAt"])});
                }
            }
        }
        GLM | GLM_CN => {
            let data = &data["data"];
            let level = text(data, "level");
            glm_plan = Some(if level.is_empty() {
                "Unknown".to_owned()
            } else {
                let mut chars = level.chars();
                let first = chars.next().unwrap().to_uppercase().to_string();
                format!("{first}{}", chars.as_str().to_lowercase())
            });
            for item in data["limits"].as_array().into_iter().flatten() {
                let kind = text(item, "type");
                if !matches!(kind, "TOKENS_LIMIT" | "CREDIT_LIMIT") {
                    continue;
                }
                let Some(used) = number(item, &["percentage"]).filter(|n| *n >= 0.0) else {
                    continue;
                };
                let label = match (item["unit"].as_u64(), item["number"].as_u64()) {
                    (Some(3), Some(n)) => format!("Session ({n}h)"),
                    (Some(6), _) => "Weekly (7d)".to_owned(),
                    _ if kind == "TOKENS_LIMIT" => "Tokens".to_owned(),
                    (_, Some(n)) => format!("Limit ({n})"),
                    _ => continue,
                };
                let left = (100.0 - used).max(0.0);
                let at = number(item, &["nextResetTime"])
                    .filter(|n| *n > 0.0)
                    .and_then(|n| DateTime::from_timestamp_millis(n as i64))
                    .map(iso);
                quotas[label] = json!({"used":used,"total":100,"remaining":left,
                    "remainingPercentage":left,"resetAt":at,"unlimited":false});
            }
        }
        _ => unreachable!(),
    }
    let plan = glm_plan.as_deref().unwrap_or(plan);
    if quotas == json!({}) {
        match endpoint {
            GO | ZEN => {
                return json!({"plan":plan,"message":format!("{plan} usage response did not contain valid quota data.")});
            }
            SYNTHETIC => {
                return json!({"plan":plan,"quotas":{},"message":"Synthetic connected. No quota data reported for this key."});
            }
            CLINE => {
                return json!({"plan":plan,"quotas":{},"message":"ClinePass connected. No usage limits reported for this plan."});
            }
            _ => return quota_result(plan, quotas),
        }
    }
    json!({"plan":plan,"quotas":quotas})
}

fn monthly_reset(created: &Value) -> Option<String> {
    use chrono::{Datelike, Months, Timelike};
    let anchor = DateTime::parse_from_rfc3339(created.as_str()?)
        .ok()?
        .to_utc()
        .with_nanosecond(0)?;
    let now = Utc::now();
    let months = (now.year() - anchor.year()) * 12 + now.month() as i32 - anchor.month() as i32;
    (months.max(0)..=months + 1).find_map(|n| {
        let date = anchor.checked_add_months(Months::new(n as u32))?;
        (date > now).then(|| iso(date))
    })
}

async fn ollama(http: Option<&Client>, policy: &NetworkPolicy<'_>, key: &str, data: &Value) -> Value {
    let me = extra(http, policy, OLLAMA_ME, key).await.unwrap_or_default();
    let raw_plan = text(&me, "Plan");
    let plan = if raw_plan.is_empty() {
        "Ollama Cloud".to_owned()
    } else {
        let mut chars = raw_plan.chars();
        let first = chars.next().expect("non-empty").to_uppercase().to_string();
        first + &chars.as_str().to_ascii_lowercase()
    };
    let plan = plan.as_str();
    let mut quotas = json!({});
    let windows = [
        ("session", "Session (5h)"),
        ("weekly", "Weekly (7d)"),
        ("monthly", "Monthly"),
    ];
    for (name, label) in windows {
        if let Some(ratio) = number(&data["limits"][name], &["usage"]) {
            let at = if name == "monthly" && plan == "Free" {
                monthly_reset(&me["CreatedAt"])
            } else {
                None
            };
            quotas[label] = percent(100.0 - (ratio.clamp(0.0, 1.0) * 100.0).round(), at);
        }
    }
    if quotas == json!({})
        && let Some(wallet) = extra(http, policy, OLLAMA_BALANCE, key).await
    {
        let inc = &wallet["included"];
        for (name, label) in &windows[..2] {
            if let Some(left) = number(&inc[*name], &["remaining_percent"]) {
                quotas[*label] = percent(left, reset(&inc[*name]["resets_at"]));
            }
        }
        if let (Some(total), Some(left)) = (
            number(inc, &["allowance_usd"]),
            number(inc, &["balance_usd"]),
        ) {
            let used = round2(total - left).max(0.0);
            let pct = if total > 0.0 {
                round2(left / total * 100.0)
            } else {
                0.0
            };
            quotas["Allowance ($)"] = json!({"used":used,"total":total,"remainingPercentage":pct,
                "resetAt":reset(&inc["period"]["until"]),"unlimited":false,"unit":"USD"});
        }
        if let Some(total) = number(&wallet["purchased"], &["balance_usd"]).filter(|n| *n > 0.0) {
            quotas["Purchased Credits"] = json!({"used":0,"total":total,"remainingPercentage":100,
                "isCreditBalance":true,"currency":"$"});
        }
    }
    if quotas == json!({}) {
        return json!({"plan":plan,"quotas":{},"message":"Ollama Cloud did not report quota data for this connection."});
    }
    json!({"plan":plan,"quotas":quotas})
}

fn groq_reset(mut raw: &str) -> Option<String> {
    let mut millis = 0.0;
    if raw.is_empty() {
        return None;
    }
    while !raw.is_empty() {
        let (amount, rest) = raw.split_at(raw.find(|c: char| !c.is_ascii_digit() && c != '.')?);
        let amount = amount.parse::<f64>().ok()?;
        let (unit, suffix) = [("ms", 1.0), ("s", 1000.0), ("m", 60000.0), ("h", 3600000.0)]
            .into_iter()
            .find_map(|(unit, factor)| Some((factor, rest.strip_prefix(unit)?)))?;
        millis += amount * unit;
        raw = suffix;
    }
    DateTime::from_timestamp_millis(Utc::now().timestamp_millis().checked_add(millis as i64)?)
        .map(iso)
}

fn groq(headers: &reqwest::header::HeaderMap) -> Value {
    let mut quotas = json!({});
    for (key, label) in [("requests", "Requests"), ("tokens", "Tokens")] {
        let field = |name: &str| {
            headers
                .get(format!("x-ratelimit-{name}-{key}"))?
                .to_str()
                .ok()
        };
        let count = |name| field(name)?.parse::<u64>().ok();
        if let (Some(total), Some(left)) = (count("limit"), count("remaining")) {
            quotas[label] = json!({"used":total.saturating_sub(left),"total":total,
                "resetAt":field("reset").and_then(groq_reset),"unlimited":false});
        }
    }
    if quotas == json!({}) {
        return json!({"plan":"Groq","quotas":{},"message":"Groq connected. No rate-limit data reported for this key yet."});
    }
    json!({"plan":"Groq","quotas":quotas})
}

fn percent_window(raw: f64, at: &Value) -> Value {
    usage_window(raw.clamp(0.0, 100.0), at)
}

fn usage_window(used: f64, at: &Value) -> Value {
    let remaining = (100.0 - used).max(0.0);
    json!({"used":used,"total":100,"remaining":remaining,"remainingPercentage":remaining,
        "resetAt":reset(at),"unlimited":false})
}

enum ClaudeLegacy {
    Data(Value),
    Unauthorized,
    Unavailable,
}

async fn claude_legacy(http: &Client, key: &str) -> ClaudeLegacy {
    const SETTINGS: &str = "https://api.anthropic.com/v1/settings";
    const ORGANIZATIONS: &str = "https://api.anthropic.com/v1/organizations";
    let get = |url: &str| {
        http.get(url)
            .bearer_auth(key)
            .header("anthropic-version", "2023-06-01")
            .header("accept", "application/json")
            .timeout(EXTRA_TIMEOUT)
    };
    let settings_res = match get(SETTINGS).send().await {
        Ok(res) => res,
        Err(_) => return ClaudeLegacy::Unavailable,
    };
    if !settings_res.status().is_success() {
        return if settings_res.status() == Code::UNAUTHORIZED {
            ClaudeLegacy::Unauthorized
        } else {
            ClaudeLegacy::Data(json!({"message": CLAUDE_ADMIN_PERMISSIONS}))
        };
    }
    let settings = match read_json(settings_res).await {
        Ok(settings) => settings,
        Err(_) => return ClaudeLegacy::Unavailable,
    };
    if !settings["error"].is_null() {
        return ClaudeLegacy::Unavailable;
    }
    let plan = text(&settings, "plan").trim();
    let mut data = json!({"plan": if plan.is_empty() { "Unknown" } else { plan }});
    if let Some(name) = settings["organization_name"].as_str() {
        data["organization"] = json!(name);
    }
    let id = text(&settings, "organization_id");
    if !id.is_empty() {
        if id.len() > 128 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
            return ClaudeLegacy::Unavailable;
        }
        let url = format!("{ORGANIZATIONS}/{id}/usage");
        let usage_res = match get(&url).send().await {
            Ok(res) => res,
            Err(_) => return ClaudeLegacy::Unavailable,
        };
        if usage_res.status() == Code::UNAUTHORIZED {
            return ClaudeLegacy::Unauthorized;
        }
        if usage_res.status().is_success() {
            match read_json(usage_res).await {
                Ok(usage) if usage["error"].is_null() && usage["message"].is_null()
                    && usage.as_object().is_some_and(|q| !q.is_empty()) => {
                    data["quotas"] = usage;
                    return ClaudeLegacy::Data(data);
                }
                Ok(_) => (),
                Err(_) => return ClaudeLegacy::Unavailable,
            }
        }
    }
    data["message"] = json!(CLAUDE_ADMIN_ACCESS);
    ClaudeLegacy::Data(data)
}

#[derive(Default)]
struct ClaudeQuota {
    result: Option<Value>,
    expires: Option<Instant>,
    cooldown: Option<Instant>,
    flight: Option<watch::Receiver<Option<(Code, Value)>>>,
}

type ClaudeSlots = HashMap<[u64; 2], Arc<Mutex<ClaudeQuota>>>;
static CLAUDE_SLOTS: LazyLock<Mutex<ClaudeSlots>> = LazyLock::new(Default::default);

fn claude_key(key: &str) -> [u64; 2] {
    static SALTS: LazyLock<[RandomState; 2]> = LazyLock::new(Default::default);
    [SALTS[0].hash_one(key), SALTS[1].hash_one(key)]
}

async fn claude_cache_slot(key: &str) -> Arc<Mutex<ClaudeQuota>> {
    let id = claude_key(key);
    let mut cache = CLAUDE_SLOTS.lock().await;
    if let Some(slot) = cache.get(&id) {
        return Arc::clone(slot);
    }
    if cache.len() >= CLAUDE_CACHE_LIMIT {
        let now = Instant::now();
        cache.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot.try_lock().is_ok_and(|state| {
                    state.expires.is_some_and(|at| at > now)
                        || state.cooldown.is_some_and(|at| at > now)
                })
        });
    }
    let slot = Arc::new(Mutex::new(ClaudeQuota::default()));
    if cache.len() < CLAUDE_CACHE_LIMIT {
        cache.insert(id, Arc::clone(&slot));
    }
    slot
}

async fn claude_forget(key: &str) {
    CLAUDE_SLOTS.lock().await.remove(&claude_key(key));
}

fn claude_cacheable(data: &Value) -> bool {
    data.get("quotas").is_some_and(Value::is_object)
}

fn store_claude_usage(slot: Option<&mut ClaudeQuota>, data: &Value) {
    if let Some(slot) = slot && claude_cacheable(data) {
        slot.result = Some(data.clone());
        slot.expires = Some(Instant::now() + CLAUDE_USAGE_TTL);
    }
}

fn claude_recovery(account: &Value, data: &Value) -> Option<Value> {
    if account["isActive"] != true
        || (account["errorCode"] != 429 && account["errorCode"] != "429")
        || !data["error"].is_null() || !data["message"].is_null()
        || data["success"] == false || data["ok"] == false
    {
        return None;
    }
    // Inspect raw windows before duplicate family labels can mask exhaustion.
    let mut windows = Vec::new();
    for (key, row) in data.as_object()? {
        if row.is_null() { continue; }
        let family = match key.as_str() {
            "five_hour" | "seven_day" => "",
            _ => match key.strip_prefix("seven_day_") {
                Some(name) if !name.trim().is_empty() => name.trim(),
                _ => continue,
            },
        };
        if let Some(used) = row["utilization"].as_f64() {
            windows.push((family.to_lowercase(), used));
        }
    }
    if let Some(limits) = data["limits"].as_array() {
        for row in limits {
            if row["kind"] != "weekly_scoped" { continue; }
            let Some(family) = quota_label(text(&row["scope"]["model"], "display_name")) else {
                continue;
            };
            if let Some(used) = row["percent"].as_f64() {
                windows.push((family.to_lowercase(), used));
            }
        }
    }
    let available = |model: &str| {
        let mut measured = false;
        for (family, used) in &windows {
            if model.is_empty() || model.contains(family.as_str()) {
                if !(0.0..100.0).contains(used) { return false; }
                measured = true;
            }
        }
        measured
    };
    let now = Utc::now();
    let mut patch = json!({});
    let mut pending = false;
    let mut released = false;
    for (key, value) in account.as_object()? {
        let Some(model) = key.strip_prefix("modelLock_") else { continue };
        if value.is_null() { continue; }
        let deadline = DateTime::parse_from_rfc3339(value.as_str()?).ok()?;
        if model.is_empty() { return None; }
        let model = if model == "__all" { String::new() } else { model.to_lowercase() };
        if deadline <= now {
            patch[key] = Value::Null;
        } else if available(&model) {
            patch[key] = Value::Null;
            released = true;
        } else {
            pending = true;
        }
    }
    if !pending && (released || available("")) {
        patch["testStatus"] = json!("active");
        patch["lastError"] = Value::Null;
        patch["lastErrorAt"] = Value::Null;
        patch["errorCode"] = Value::Null;
        patch["rateLimitedUntil"] = Value::Null;
        patch["backoffLevel"] = json!(0);
    } else if !released {
        return None;
    }
    Some(patch)
}

fn claude(data: &Value) -> Value {
    let mut quotas = json!({});
    for (field, label) in [("five_hour", "session (5h)"), ("seven_day", "weekly (7d)")] {
        if let Some(used) = data[field]["utilization"].as_f64() {
            quotas[label] = usage_window(used, &data[field]["resets_at"]);
        }
    }
    for (key, window) in data.as_object().into_iter().flatten() {
        if let Some(model) = key.strip_prefix("seven_day_")
            && !model.trim().is_empty()
            && let Some(used) = window["utilization"].as_f64()
        {
            quotas[format!("weekly {model} (7d)")] = usage_window(used, &window["resets_at"]);
        }
    }
    for item in data["limits"].as_array().into_iter().flatten() {
        if item["kind"] != "weekly_scoped" {
            continue;
        }
        let model = text(&item["scope"]["model"], "display_name").trim().to_lowercase();
        if !model.is_empty() && let Some(used) = item["percent"].as_f64() {
            quotas[format!("weekly {model} (7d)")] = percent_window(used, &item["resets_at"]);
        }
    }
    let extra = &data["extra_usage"];
    let mut usage = json!({});
    if let Some(enabled) = extra["is_enabled"].as_bool() {
        usage["is_enabled"] = json!(enabled);
    }
    for field in ["monthly_limit", "used_credits", "utilization"] {
        if extra[field].is_number() || extra.get(field).is_some_and(Value::is_null) {
            usage[field] = extra[field].clone();
        }
    }
    json!({"plan":"Claude Code","quotas":quotas,
        "extraUsage":if usage == json!({}) { Value::Null } else { usage },
        "resetCredits":claude_credits(&data["cedar_ember"])})
}

fn credit_count(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn claude_credits(block: &Value) -> Option<Value> {
    if block["eligible"] != true {
        return None;
    }
    let mut available = 0u64;
    let mut grants = Vec::new();
    let mut next = None;
    for grant in block["grants"].as_array()? {
        let id = text(grant, "id").trim();
        if !valid_grant(id) {
            continue;
        }
        let left = credit_count(&grant["resets_left"])?;
        let paused = match &grant["paused"] {
            Value::Null => false,
            value => value.as_bool()?,
        };
        let ends = reset(&grant["ends_at"]);
        if !paused && left > 0 {
            available = available.checked_add(left)?;
            if next.is_none() || id == text(block, "next_grant_id") {
                next = Some((id, ends.clone(), &grant["clears"]));
            }
        }
        grants.push(json!({
            "id": id, "label": text(grant, "label"), "clears": grant["clears"].as_array().cloned().unwrap_or_default(),
            "resetsLeft": left, "resetsTotal": credit_count(&grant["resets_total"]),
            "startsAt": reset(&grant["starts_at"]), "endsAt": ends,
            "paused": paused, "usableNow": grant["usable_now"] == true,
            "useRequiresLimit": grant["use_requires_limit"] != false
        }));
    }
    Some(json!({
        "availableCount": available, "grants": grants,
        "nextGrantId": next.as_ref().map(|g| g.0), "expiresAt": next.as_ref().and_then(|g| g.1.as_ref()),
        "clears": next.and_then(|g| g.2.as_array()).cloned().unwrap_or_default(),
        "cooldownUntil": reset(&block["cooldown_until"]),
        "weeklyResetsAt": reset(&block["weekly_resets_at"])
    }))
}

fn first<'a>(data: &'a Value, names: &[&str]) -> &'a Value {
    names
        .iter()
        .find_map(|k| data.get(*k).filter(|v| !v.is_null()))
        .unwrap_or(&Value::Null)
}

fn credit_details(data: &Value) -> Option<Value> {
    let count = credit_count(first(data, &["available_count", "availableCount"]))?;
    let mut credits = Vec::new();
    if !data["credits"].is_null() {
        for credit in data["credits"].as_array()? {
            credit.as_object()?;
            let status = text(credit, "status").trim();
            let status = if status.is_empty() { "unknown" } else { status };
            credits.push(json!({
                "status": status,
                "grantedAt": reset(first(credit, &["granted_at", "grantedAt"])),
                "expiresAt": reset(first(credit, &["expires_at", "expiresAt"]))
            }));
        }
    }
    Some(json!({"availableCount": count, "credits": credits}))
}

fn codex_lock(account: &Value) -> Option<(&str, &'static str)> {
    if account["provider"] != "codex" || account["isActive"] != true
        || account["testStatus"] != "unavailable"
        || (account["errorCode"] != 429 && account["errorCode"] != "429")
    {
        return None;
    }
    let reason = account["lastError"].as_str()?;
    let now = Utc::now();
    let (model, deadline) = if let Some(marker) = reason.strip_prefix("[429]: Codex ") {
        marker.split_once(" until ")?
    } else {
        // JS records the upstream reason, not the model. Require an unambiguous lock.
        if reason.trim().is_empty() || reason.starts_with("[429]:")
            || DateTime::parse_from_rfc3339(account["lastErrorAt"].as_str()?).ok()? > now
        {
            return None;
        }
        let mut active = account.as_object()?.iter().filter_map(|(key, value)| {
            let scope = key.strip_prefix("modelLock_")?;
            let until = value.as_str()?;
            (DateTime::parse_from_rfc3339(until).ok()? > now).then_some((scope, until))
        });
        let lock = active.next()?;
        if active.next().is_some() { return None; }
        lock
    };
    let key = format!("modelLock_{model}");
    if account[&key] != deadline || DateTime::parse_from_rfc3339(deadline).ok()? <= now {
        return None;
    }
    if model == "__all" {
        return Some((model, "limitReached"));
    }
    let family = if model == "gpt-5.3-codex-spark" {
        Some("spark")
    } else {
        crate::open_sse::providers::models("codex")?.iter()
            .find(|m| m.kind == "llm" && m.id == model)?.options.quota_family
    };
    let flag = match family {
        Some("review") => "reviewLimitReached",
        Some("spark") => "sparkLimitReached",
        None if !model.contains("review") && !model.contains("spark") => "limitReached",
        _ => return None,
    };
    Some((model, flag))
}

fn codex_recovery(account: &Value, usage: &Value) -> Option<Value> {
    if account["provider"] != "codex"
        || account["isActive"] != true
        || account["testStatus"] != "unavailable"
        || (account["errorCode"] != 429 && account["errorCode"] != "429")
        || !usage["quotas"].is_object()
        || !usage["message"].is_null()
    {
        return None;
    }
    if usage["limitReached"] != false
        || DateTime::parse_from_rfc3339(account["lastErrorAt"].as_str().unwrap_or_default())
            .is_ok_and(|at| at > Utc::now())
    {
        return None;
    }
    let mut patch = json!({"testStatus":"active", "lastError":null, "errorCode":null,
        "lastErrorAt":null, "backoffLevel":0});
    for (key, value) in account.as_object()? {
        if key.starts_with("modelLock_") && !value.is_null() {
            patch[key] = Value::Null;
        }
    }
    Some(patch)
}

fn quota_recovery(account: &Value, data: &Value, evidence: Option<&MiniMaxEvidence>) -> Option<Value> {
    if account["isActive"] != true
        || (account["errorCode"] != 429 && account["errorCode"] != "429")
        || !data["error"].is_null()
        || !data["message"].is_null()
    {
        return None;
    }
    let quotas = data["quotas"].as_object().filter(|rows| !rows.is_empty())?;
    if let Some(evidence) = evidence {
        if evidence.measured == 0 || evidence.exhausted {
            return None;
        }
    } else {
        let mut measured = 0;
        for row in quotas.values() {
            // A credit balance or an unmeasured placeholder does not prove the rate window reset.
            if row["unlimited"] == true || row["isCreditBalance"] == true {
                continue;
            }
            let left = row["remainingPercentage"].as_f64().or_else(|| {
                let total = number(row, &["total"])?;
                let used = number(row, &["used"])?;
                (total > 0.0).then_some((total - used) / total * 100.0)
            });
            // Any exhausted measured window keeps the lock.
            let Some(left) = left else { continue };
            if left <= 0.0 {
                return None;
            }
            measured += 1;
        }
        if measured == 0 {
            return None;
        }
    }
    let mut patch = json!({});
    for (key, value) in account.as_object()? {
        if key.starts_with("modelLock_") && !value.is_null() {
            patch[key] = Value::Null;
        }
    }
    patch["testStatus"] = json!("active");
    patch["backoffLevel"] = json!(0);
    for key in ["lastError", "lastErrorAt", "errorCode"] {
        patch[key] = Value::Null;
    }
    Some(patch)
}

fn codex_unavailable(status: Option<Code>) -> Value {
    let message = match status {
        Some(status) => format!("{CODEX_UNAVAILABLE} ({}).", status.as_u16()),
        None => format!("{CODEX_UNAVAILABLE}."),
    };
    json!({"message": message})
}

fn codex(data: &Value) -> Value {
    let plan = [text(data, "plan_type"), text(&data["summary"], "plan")]
        .into_iter()
        .map(str::trim)
        .find(|name| !name.is_empty())
        .unwrap_or("unknown");
    let mut out = json!({"plan":plan,"quotas":{}});
    for (group, flag, direct, aliases) in [
        (
            "",
            "limitReached",
            ["rate_limit", "rate_limits"],
            &["codex"][..],
        ),
        (
            "review",
            "reviewLimitReached",
            ["code_review_rate_limit", "review_rate_limit"],
            &["code_review", "codex_review", "review"][..],
        ),
        (
            "spark",
            "sparkLimitReached",
            ["spark_rate_limit", "gpt_5_3_codex_spark_rate_limit"],
            &["gpt-5.3-codex-spark", "gpt_5_3_codex_spark", "spark"][..],
        ),
    ] {
        let mut snap = first(data, &direct);
        if snap.is_null() {
            snap = first(&data["rate_limits_by_limit_id"], aliases);
        }
        if snap.is_null() && !group.is_empty() && !data["rate_limits_by_limit_id"].is_object() {
            snap = data["additional_rate_limits"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| {
                    let mut labels = ["limit_name", "metered_feature", "id"]
                        .into_iter()
                        .map(|key| text(entry, key).trim())
                        .filter(|id| !id.is_empty())
                        .map(|id| {
                            let id = id.to_ascii_lowercase();
                            (id.replace("preview", "").contains("review"), id.contains("spark"))
                        });
                    // Only the first label selects the family; later labels can veto it.
                    let Some(family) = labels.next() else {
                        return false;
                    };
                    matches!((group, family), ("review", (true, false)) | ("spark", (false, true)))
                        && labels.all(|other| other == (false, false) || other == family)
                })
                .unwrap_or(&Value::Null);
        }
        let body = snap
            .get("rate_limit")
            .filter(|v| v.is_object())
            .unwrap_or(snap);
        if let Some(reached) = body["limit_reached"].as_bool() {
            out[flag] = json!(reached);
        }
        for (label, fields) in [
            ("session", ["primary_window", "primary"]),
            ("weekly", ["secondary_window", "secondary"]),
        ] {
            let Some(w) = [body, snap].into_iter().find_map(|source| {
                fields.iter().find_map(|key| source.get(*key).filter(|v| v.is_object()))
            }) else {
                continue;
            };
            let name = if group.is_empty() {
                label.to_owned()
            } else {
                format!("{group}_{label}")
            };
            let used = number(w, &["used_percent", "percent_used"]).unwrap_or(0.0).clamp(0.0, 100.0);
            let at = reset(first(w, &["reset_at", "resets_at", "resetAt"]));
            out["quotas"][name] = json!({
                "used": used, "total": 100, "remaining": (100.0 - used).max(0.0),
                "resetAt": at, "unlimited": false
            });
        }
    }
    let credits = credit_count(first(
        &data["rate_limit_reset_credits"],
        &["available_count", "availableCount"],
    )).unwrap_or(0);
    out["resetCredits"] = json!({"availableCount":credits});
    out
}

fn zed_id(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|id| *id > 0)
}

fn zed(data: &Value) -> Value {
    let plan = &data["plan"];
    let id = [
        &plan["plan_v3"],
        &plan["plan_v2"],
        &plan["plan"],
        &data["plan_v3"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|s| !s.is_empty());
    let mut label = id
        .unwrap_or_default()
        .split(|c: char| c == '_' || c.is_whitespace())
        .filter_map(|word| {
            let mut chars = word.chars();
            Some(format!(
                "{}{}",
                chars.next()?.to_uppercase(),
                chars.as_str().to_lowercase()
            ))
        })
        .collect::<Vec<_>>()
        .join(" ");
    if label.is_empty() {
        label = "Zed".into();
    }
    let trial = ["trial_started_at", "trialStartedAt"].iter().any(|&k| {
        let v = &plan[k];
        !v.is_null() && v != false && v != "" && v != 0
    });
    if trial && !label.to_ascii_lowercase().contains("trial") {
        label.push_str(" (Trial active)");
    }
    let overdue = plan["has_overdue_invoices"] == true || plan["hasOverdueInvoices"] == true;
    let at = [
        &plan["subscription_period"]["ended_at"],
        &plan["subscriptionPeriod"]["endedAt"],
    ]
    .into_iter()
    .filter(|v| v.as_f64() != Some(0.0))
    .find_map(reset);
    let mut quotas = json!({});
    let mut message = Value::Null;
    for (name, keys, hosted) in [
        (
            "Edit Predictions",
            ["edit_predictions", "editPredictions"],
            false,
        ),
        (
            "Hosted Model Requests",
            ["model_requests", "modelRequests"],
            true,
        ),
    ] {
        let bucket = first(&plan["usage"], &keys);
        if !bucket.is_object() {
            continue;
        }
        let limit = &bucket["limit"];
        let unlimited =
            limit.as_str().map(str::trim) == Some("unlimited") || limit["unlimited"] == true;
        let total = if unlimited {
            0.0
        } else {
            number(bucket, &["limit"])
                .or_else(|| first(limit, &["limited", "Limited"]).as_f64())
                .unwrap_or_default()
                .max(0.0)
        };
        if hosted && !unlimited && total == 0.0 {
            message = json!(
                "Hosted AI models are billed per token (not request count). Edit Predictions are tracked below. Token spend is on dashboard.zed.dev."
            );
            continue;
        }
        let mut used = number(bucket, &["used"]).unwrap_or_default().max(0.0);
        let remaining = if unlimited {
            100.0
        } else if total > 0.0 {
            used = used.min(total);
            (total - used) / total * 100.0
        } else {
            0.0
        };
        quotas[name] = json!({"used":used,"total":total,"remainingPercentage":remaining,
            "resetAt":at,"unlimited":unlimited});
    }
    if overdue {
        message = json!(
            "This Zed account has overdue invoices. Usage may be blocked until billing is resolved."
        );
    }
    json!({"plan":label,"quotas":quotas,"message":message,"hasOverdueInvoices":overdue,
        "trialStarted":trial,"planId":id,"resetAt":at})
}

fn github(data: &Value) -> Value {
    let paid = data["quota_snapshots"].is_object();
    let mut plan = text(data, "copilot_plan");
    if !paid && plan.is_empty() {
        plan = text(data, "access_type_sku");
    }
    let plan = match plan {
        "free" | "individual" | "business" | "enterprise" | "pro" | "pro_plus"
        | "individual_pro" | "free_limited_copilot" => plan,
        _ => "GitHub Copilot",
    };
    let date = data.get(if paid {
        "quota_reset_date"
    } else {
        "limited_user_reset_date"
    });
    let at = date.and_then(reset);
    let mut quotas = json!({});
    if paid {
        for name in ["chat", "completions", "premium_interactions"] {
            let q = &data["quota_snapshots"][name];
            if q.is_null() {
                quotas[name] = json!({"used":0,"total":0,"unlimited":true,"resetAt":at});
                continue;
            }
            if !q.is_object() {
                continue;
            }
            let total = q["entitlement"].as_i64();
            let remaining = q["remaining"].as_i64();
            let mut quota = json!({
                "used": total.zip(remaining).and_then(|(n, left)| n.checked_sub(left)),
                "unlimited": q["unlimited"] == true,
                "resetAt": at,
            });
            if let Some(n) = total {
                quota["total"] = json!(n);
            }
            if let Some(left) = remaining {
                quota["remaining"] = json!(left);
            }
            quotas[name] = quota;
        }
    } else if data["monthly_quotas"].is_object() || data["limited_user_quotas"].is_object() {
        for name in ["chat", "completions"] {
            quotas[name] = json!({
                "used": data["limited_user_quotas"][name].as_u64().unwrap_or_default(),
                "total": data["monthly_quotas"][name].as_u64().unwrap_or_default(),
                "unlimited": false,
                "resetAt": at,
            });
        }
    }
    if quotas == json!({}) {
        return json!({"message":"GitHub Copilot connected. Unable to parse quota data."});
    }
    let mut result = json!({"plan":plan,"quotas":quotas});
    if let Some(date) = date {
        result["resetDate"] = if at.is_some() && github_reset_value(date) {
            date.clone()
        } else {
            Value::Null
        };
    }
    result
}

fn github_reset_value(date: &Value) -> bool {
    let Some(raw) = date.as_str() else {
        return date.is_number();
    };
    // RFC 2822 may carry arbitrary comments; never echo those to the dashboard.
    const MAX_TIMESTAMP_LEN: usize = "9999-12-31T23:59:59.999999999+00:00".len();
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        return raw.len() <= 16;
    }
    if raw.len() == 10 {
        return raw.as_bytes()[4] == b'-' && raw.as_bytes()[7] == b'-';
    }
    raw.len() <= MAX_TIMESTAMP_LEN && DateTime::parse_from_rfc3339(raw).is_ok()
}

async fn gemini(http: Option<&Client>, policy: &NetworkPolicy<'_>, primary: reqwest::RequestBuilder, key: &str, account: &Value, plan: &str) -> Result<Value, Code> {
    fn project(v: &Value) -> Option<&str> {
        let id = v.as_str().unwrap_or_else(|| text(v, "id")).trim();
        (!id.is_empty()).then_some(id)
    }
    let mut tier = plan;
    let info;
    let id = project(&account["projectId"])
        .or_else(|| project(&account["providerSpecificData"]["projectId"]));
    let id = if let Some(id) = id {
        id
    } else {
        let metadata = google_metadata();
        let req = quota_request(http, policy, reqwest::Method::POST, ASSIST).await?
            .bearer_auth(key)
            .json(&json!({"metadata":metadata}));
        info = send(req, ASSIST).await?;
        let name = text(&info["currentTier"], "name");
        if !name.is_empty() {
            tier = name;
        }
        let Some(id) = project(&info["cloudaicompanionProject"]) else {
            return Ok(
                json!({"plan":tier,"message":"Gemini CLI project ID not available. Reconnect Gemini CLI, or configure a Google Cloud project with Gemini Code Assist access before checking quota."}),
            );
        };
        id
    };
    let req = primary
        .bearer_auth(key)
        .json(&json!({"project":id}));
    let data = send(req, GEMINI).await?;
    let mut quotas = json!({});
    const TOTAL: f64 = 1000.0;
    for item in data["buckets"].as_array().into_iter().flatten() {
        let Some(model) = quota_label(text(item, "modelId")) else {
            continue;
        };
        let left = match &item["remainingFraction"] {
            Value::Null => continue,
            Value::Bool(true) => 1.0,
            _ => number(item, &["remainingFraction"]).unwrap_or_default(),
        };
        // The last reported fraction replaces the entire model row, including its reset time.
        let scaled = TOTAL * left;
        let remaining = if scaled.fract() == -0.5 { scaled.ceil() } else { scaled.round() };
        let used = (TOTAL - remaining).max(0.0);
        quotas[model] = json!({"used":used,"total":TOTAL,
            "resetAt":reset(&item["resetTime"]),"remainingPercentage":left*100.0,"unlimited":false});
    }
    Ok(json!({"plan":tier,"quotas":quotas}))
}

async fn ultra(http: Option<&Client>, policy: &NetworkPolicy<'_>, key: &str, plan: &str) -> Result<Value, Code> {
    use futures_util::{StreamExt, stream};
    let models = crate::open_sse::providers::models("google-ai-plan").ok_or(Code::BAD_GATEWAY)?;
    let mut requests = Vec::with_capacity(models.len());
    for model in models {
        requests.push(async move {
            let url = format!("{ULTRA}/{}:getUsagePerUserQuota", model.id);
            let req = match quota_request(http, policy, reqwest::Method::GET, &url).await {
                Ok(req) => req,
                Err(status) => return (model, Err(status)),
            };
            let req = req.bearer_auth(key)
                .header("user-agent", "opencode/2.5.1")
                .timeout(Duration::from_secs(10));
            (model, send(req, &url).await)
        });
    }
    let mut results = stream::iter(requests).buffered(5);
    let mut quotas = json!({});
    let mut error = None;
    while let Some((model, result)) = results.next().await {
        let data = match result {
            Ok(data) => data,
            Err(status) => {
                if error.is_none() || status == Code::UNAUTHORIZED {
                    error = Some(status);
                }
                continue;
            }
        };
        for item in data["quotaItems"].as_array().into_iter().flatten() {
            if !item.is_object() {
                continue;
            }
            // Proto3 can omit a spent allowance; keep its reset time for display only.
            let left = number(item, &["remainingPercentage"]).unwrap_or(0.0);
            let kind = text(item, "type").to_ascii_lowercase();
            let (id, name) = if kind.is_empty() || kind == "tokens" {
                (model.id.to_owned(), model.name.to_owned())
            } else {
                (
                    format!("{}:{kind}", model.id),
                    format!("{} ({kind})", model.name),
                )
            };
            let mut row = percent(left, reset(&item["resetTime"]));
            row["used"] = json!(100.0 - left.clamp(0.0, 100.0));
            row["name"] = json!(name);
            row["remaining"] = json!(left.clamp(0.0, 100.0));
            quotas[id] = row;
        }
    }
    if quotas != json!({}) {
        return Ok(json!({"plan":plan,"quotas":quotas}));
    }
    match error {
        Some(Code::FORBIDDEN) => Ok(
            json!({"plan":plan,"message":"This Google account doesn't have an eligible Google AI Ultra plan."}),
        ),
        Some(status) => Err(status),
        None => Ok(json!({"plan":plan,"message":"Google AI Ultra returned no quota data."})),
    }
}

fn buddy(data: &Value) -> Option<Value> {
    if data["code"] != 0 {
        let msg = text(data, "msg");
        let msg = if msg.is_empty() { "unknown" } else { msg };
        return Some(json!({"message":format!("CodeBuddy CN quota error: {msg}")}));
    }
    let accounts = data["data"]["Response"]["Data"]["Accounts"].as_array()?;
    let Some(first) = accounts.first() else {
        return Some(json!({"message":"CodeBuddy CN connected. No credit package found."}));
    };
    let millis = |v: &Value| {
        DateTime::parse_from_rfc3339(&reset(v)?)
            .ok()
            .map(|t| t.timestamp_millis())
    };
    const DAY: i64 = 86_400_000;
    let mut rows = Vec::new();
    for acc in accounts {
        let end = millis(&acc["CycleEndTime"]);
        let refill = end
            .zip(number(acc, &["DeductionEndTime"]))
            .is_some_and(|(end, expiry)| expiry - end as f64 > (2 * DAY) as f64);
        rows.push((!refill, end.unwrap_or(i64::MAX), acc));
    }
    rows.sort_by_key(|&(bonus, end, _)| (bonus, end));
    let base = if rows[0].0 { first } else { rows[0].2 };
    let plan = ["PackageName", "SubProductName"]
        .into_iter()
        .map(|k| text(base, k))
        .find(|s| !s.is_empty())
        .unwrap_or("CodeBuddy");
    let mut counts = std::collections::HashMap::new();
    let mut quotas = json!({});
    for (bonus, end, acc) in rows {
        let (label, used, total) = if bonus {
            (
                "Bonus Pack",
                ["CapacityUsedPrecise", "CapacityUsed"],
                ["CapacitySizePrecise", "CapacitySize"],
            )
        } else {
            let label = match millis(&acc["CycleStartTime"]).map(|start| end.saturating_sub(start))
            {
                Some(ms) if ms <= DAY * 3 / 2 => "Daily",
                Some(ms) if ms <= DAY * 10 => "Weekly",
                _ => "Monthly",
            };
            (
                label,
                ["CycleCapacityUsedPrecise", "CycleCapacityUsed"],
                ["CycleCapacitySizePrecise", "CycleCapacitySize"],
            )
        };
        let (Some(used), Some(total)) = (number(acc, &used), number(acc, &total)) else {
            continue;
        };
        let count = counts.entry(label).or_insert(0usize);
        *count += 1;
        let name = if bonus || *count > 1 {
            format!("{label} {count}")
        } else {
            label.to_owned()
        };
        quotas[name] = json!({"used":used,"total":total,
            "resetAt":reset(&acc["CycleEndTime"]),"unlimited":false,"recurring":!bonus});
    }
    Some(quota_result(plan, quotas))
}

async fn qoder(
    usage: reqwest::RequestBuilder, http: Option<&Client>, policy: &NetworkPolicy<'_>,
    endpoint: &'static str, key: &str,
) -> Result<Value, Code> {
    let grant;
    let token = if key.starts_with("pt-") {
        let url = Url::parse(endpoint)
            .and_then(|url| url.join("/api/v1/jobToken/exchange"))
            .map_err(|_| Code::BAD_GATEWAY)?;
        let exchange = match http {
            Some(client) => client.post(url.clone()),
            None => crate::open_sse::lib::refresh_request(policy.proxy.ok_or(Code::SERVICE_UNAVAILABLE)?, &url)
                .await.map_err(|_| Code::SERVICE_UNAVAILABLE)?,
        };
        let req = exchange.header("user-agent", "qodercli/1.0.0")
            .header("cosy-version", "1.0.0")
            .header("cosy-clienttype", "5")
            .json(&json!({"personal_token":key}));
        grant = send(req, url.as_str()).await?;
        let job = text(&grant, "token").trim();
        if job.is_empty() || job.starts_with("pt-") {
            return Err(Code::UNAUTHORIZED);
        }
        job
    } else {
        key
    };
    let data = send_balance(usage, endpoint, token).await?;
    const NEVER: i64 = 253_402_214_400_000;
    let expiry = number(&data, &["expiresAt"])
        .filter(|v| *v > 0.0)
        .map(|v| v as i64);
    let never = expiry == Some(NEVER);
    let at = expiry
        .filter(|_| !never)
        .and_then(DateTime::from_timestamp_millis)
        .map(iso);
    let mut quotas = json!({});
    for (name, field) in [
        ("user", "userQuota"),
        ("organization", "orgResourcePackage"),
        ("addOn", "addOnQuota"),
    ] {
        let row = &data[field];
        let addon = name == "addOn";
        let total = number(row, &["total"]).filter(|n| *n >= 0.0);
        let used = number(row, &["used"]).filter(|n| *n >= 0.0);
        let left = number(row, &["remaining"]).filter(|n| *n >= 0.0);
        if (addon && !total.is_some_and(|n| n > 0.0))
            || (total.is_none() && used.is_none() && left.is_none())
        {
            continue;
        }
        let unit = text(row, "unit");
        quotas[name] = json!({"total":total,"used":used,"remaining":left,
            "unit":if unit.is_empty(){"credits"}else{unit},
            "resetAt":at.as_ref().filter(|_| !addon),"neverExpires":!addon && never});
        if addon {
            let domain = if endpoint == QODER_CN { "qoder.com.cn" } else { "qoder.com" };
            let detail = Url::parse(text(row, "detailUrl")).ok().filter(|url| {
                url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
                    && url.port().is_none() && url.query().is_none() && url.fragment().is_none()
                    && url.host_str().is_some_and(|host| host == domain || host == format!("www.{domain}"))
                    && !url.as_str().contains(key) && !url.as_str().contains(token)
            });
            quotas[name]["detailUrl"] = json!(detail.as_ref().map(Url::as_str));
        }
    }
    let mut output = json!({"quotas":quotas,"totalUsagePercentage":number(&data,&["totalUsagePercentage"]),
        "isQuotaExceeded":data["isQuotaExceeded"].as_bool(),"expiresAt":expiry});
    if quotas == json!({}) {
        output["message"] = json!("Qoder connected. No quota data returned for this plan.");
    }
    let serialized = output.to_string();
    if serialized.contains(token) || serialized.contains(key) {
        return Err(Code::BAD_GATEWAY);
    }
    Ok(output)
}

async fn kiro(
    http: Option<&Client>,
    key: &str,
    extra: &Value,
    policy: &NetworkPolicy<'_>,
    api_key: bool,
) -> Result<Value, Code> {
    use ring::digest::{SHA256, digest};
    use std::fmt::Write;
    let method = text(extra, "authMethod");
    let api_key = api_key || method == "api_key";
    let seed = [text(extra, "clientId"), text(extra, "profileArn")]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or(key);
    let mut identity = String::from("KiroIDE-1.4.154-");
    for byte in digest(&SHA256, seed.as_bytes()).as_ref() {
        write!(identity, "{byte:02x}").map_err(|_| Code::BAD_GATEWAY)?;
    }
    let configured = text(extra, "profileArn");
    let profile = if !configured.is_empty() || api_key {
        configured
    } else if matches!(method, "google" | "github") {
        "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK"
    } else {
        "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX"
    };
    let mut auth_error = false;
    for (host, post) in [(KIRO, false), (KIRO, true), (KIRO_Q, false)] {
        let http = if host == KIRO_Q { None } else { http };
        let mut req = if post {
            let mut body = json!({"origin":"AI_EDITOR","resourceType":"AGENTIC_REQUEST"});
            if !profile.is_empty() {
                body["profileArn"] = json!(profile);
            }
            quota_request(http, policy, reqwest::Method::POST, host).await?
                .header("content-type", "application/x-amz-json-1.0")
                .header("x-amz-target", "AmazonCodeWhispererService.GetUsageLimits")
                .body(body.to_string())
        } else {
            let mut url = Url::parse(host)
                .and_then(|u| u.join("/getUsageLimits"))
                .map_err(|_| Code::BAD_GATEWAY)?;
            if host == KIRO {
                url.query_pairs_mut().append_pair("isEmailRequired", "true");
            }
            url.query_pairs_mut().append_pair("origin", "AI_EDITOR");
            if host == KIRO_Q && !profile.is_empty() {
                url.query_pairs_mut().append_pair("profileArn", profile);
            }
            url.query_pairs_mut()
                .append_pair("resourceType", "AGENTIC_REQUEST");
            if host == KIRO_Q {
                crate::open_sse::lib::provider_request(reqwest::Method::GET, &url, policy, true)
                    .await.map_err(|_| Code::BAD_GATEWAY)?
            } else {
                quota_request(http, policy, reqwest::Method::GET, url.as_str()).await?
            }
        };
        if api_key {
            req = req.header("tokentype", "API_KEY");
        } else if method == "external_idp" {
            req = req.header("tokentype", "EXTERNAL_IDP");
        }
        let req = req.bearer_auth(key).timeout(EXTRA_TIMEOUT)
            .header("user-agent", format!("aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererruntime#1.0.0 m/N,E {identity}"))
            .header("x-amz-user-agent", format!("aws-sdk-js/1.0.0 {identity}"));
        match send(req, host).await {
            Ok(data) => return Ok(data),
            Err(Code::TOO_MANY_REQUESTS) => return Err(Code::TOO_MANY_REQUESTS),
            Err(Code::UNAUTHORIZED | Code::FORBIDDEN) => auth_error = true,
            Err(_) => continue,
        }
    }
    Err(if auth_error {
        Code::UNAUTHORIZED
    } else {
        Code::BAD_GATEWAY
    })
}

fn kiro_reset(value: &Value) -> Option<String> {
    if let Some(n) = value.as_f64() {
        let ms = if n < 1e12 { n * 1000.0 } else { n };
        if ms < 1.0 || !ms.is_finite() {
            return None;
        }
        return DateTime::from_timestamp_millis(ms as i64).map(iso);
    }
    let raw = value.as_str()?;
    if raw.parse::<i64>().is_ok_and(|n| n <= 0) {
        return None;
    }
    reset(value)
}

fn kiro_rows(data: &Value) -> Option<Value> {
    let at = kiro_reset(&data["nextDateReset"]).or_else(|| kiro_reset(&data["resetDate"]));
    let plan = text(&data["subscriptionInfo"], "subscriptionTitle");
    let mut quotas = json!({});
    for row in data["usageBreakdownList"].as_array().into_iter().flatten() {
        let kind = text(row, "resourceType").to_ascii_lowercase();
        let kind = if kind.is_empty() { "unknown" } else { &kind };
        for (suffix, item) in [("", row), ("_freetrial", &row["freeTrialInfo"])] {
            if !item.is_object() {
                continue;
            }
            let used = number(item, &["currentUsageWithPrecision"]).unwrap_or(0.0);
            let total = number(item, &["usageLimitWithPrecision"]).unwrap_or(0.0);
            let trial = if suffix.is_empty() {
                None
            } else {
                kiro_reset(&item["freeTrialExpiry"])
            };
            quotas[format!("{kind}{suffix}")] = json!({"used":used,"total":total,"remaining":total-used,
                "resetAt":trial.as_ref().or(at.as_ref()),"unlimited":false});
        }
    }
    Some(quota_result(if plan.is_empty() { "Kiro" } else { plan }, quotas))
}

fn google_metadata() -> Value {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => 2,
        ("macos", _) => 1,
        ("linux", "aarch64") => 4,
        ("linux", _) => 3,
        ("windows", _) => 5,
        _ => 0,
    };
    json!({"ideType":9,"platform":platform,"pluginType":2})
}

fn quota_result(plan: &str, quotas: Value) -> Value {
    if quotas.as_object().is_none_or(|rows| rows.is_empty()) {
        return json!({"plan":plan,"message":"No quota data returned for this plan."});
    }
    json!({"plan":plan,"quotas":quotas})
}

fn quota_label(raw: &str) -> Option<&str> {
    let name = raw.trim();
    (!name.is_empty()
        && name.len() <= 128
        && !name.chars().any(char::is_control)
        && !matches!(name, "__proto__" | "constructor" | "prototype"))
    .then_some(name)
}

struct MiniMaxAccount<'a> {
    http: Option<Client>,
    policy: &'a NetworkPolicy<'a>,
    origin: &'static str,
    lang: &'static str,
    token: &'a str,
    signing_key: String,
}

impl MiniMaxAccount<'_> {
    async fn call(&self, path: &str, user: &str, body: Option<Value>) -> Result<Value, Code> {
        use md5::{Digest, Md5};
        use std::fmt::Write;
        let now = chrono::Local::now();
        let ms = now.timestamp_millis().to_string();
        let ts = now.timestamp().to_string();
        let zone = now.offset().local_minus_utc().to_string();
        let os = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        let mut url = Url::parse(&format!("{}{path}", self.origin)).map_err(|_| Code::BAD_GATEWAY)?;
        url.query_pairs_mut().extend_pairs([
            ("device_platform", "mcode"), ("biz_id", "3"), ("app_id", "3001"),
            ("version_code", "22201"), ("unix", ms.as_str()), ("timezone_offset", &zone),
            ("sys_language", self.lang), ("lang", self.lang), ("device_id", "0"),
            ("os_name", os), ("browser_name", "mcode"), ("user_id", user), ("client", "mcode"),
        ]);
        let mut encoded = String::new();
        for byte in url.as_str()[self.origin.len()..].bytes() {
            if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
                encoded.push(char::from(byte));
            } else {
                write!(encoded, "%{byte:02X}").map_err(|_| Code::BAD_GATEWAY)?;
            }
        }
        let payload = body.map(|v| v.to_string());
        let yy = format!("{encoded}_{}{:x}ooui", payload.as_deref().unwrap_or("{}"), Md5::digest(ms));
        let signature = Md5::new().chain_update(&ts).chain_update(&self.signing_key)
            .chain_update(payload.as_deref().unwrap_or_default()).finalize();
        let method = if payload.is_some() { reqwest::Method::POST } else { reqwest::Method::GET };
        let req = quota_request(self.http.as_ref(), self.policy, method, url.as_str()).await?;
        let req = if let Some(body) = payload { req.body(body) } else { req };
        let req = req.bearer_auth(self.token).timeout(TIMEOUT / 5)
            .header("content-type", "application/json").header("user-agent", "MiniMaxCode")
            .header("yy", format!("{:x}", Md5::digest(yy))).header("x-timestamp", ts)
            .header("x-signature", format!("{signature:x}"));
        let data = send(req, self.origin).await.map_err(|status| {
            if status == Code::FORBIDDEN { Code::UNAUTHORIZED } else { status }
        })?;
        if data["statusInfo"]["code"] == 1000048 { return Err(Code::UNAUTHORIZED); }
        if !data.is_object() || !data["error"].is_null()
            || [&data["statusInfo"]["code"], &data["base_resp"]["status_code"]]
                .iter().any(|v| !v.is_null() && v.as_i64() != Some(0))
        {
            return Err(Code::BAD_GATEWAY);
        }
        Ok(data)
    }
}

#[derive(Default)]
struct MiniMaxPlan {
    paid: Option<bool>,
    group: Option<String>,
    balance: Option<f64>,
    tier: Option<String>,
    expires: Option<String>,
}

impl MiniMaxPlan {
    fn merge(&mut self, row: &Value) {
        let field = |key: &str| if row[key].is_null() { &row["data"][key] } else { &row[key] };
        let label = |key: &str| field(key).as_str().and_then(quota_label).map(str::to_owned);
        if self.paid != Some(true) {
            self.paid = field("has_token_plan").as_bool().or(self.paid);
        }
        if self.group.is_none() { self.group = label("op_group_id"); }
        if let Some(tier) = label("token_plan_tier") { self.tier = Some(tier); }
        let expires = field("token_plan_expires_at");
        if expires.as_f64().is_some_and(|n| n > 0.0) {
            self.expires = reset(expires).or(self.expires.take());
        }
        self.balance = number(field("op_credit_summary"), &["total_remaining_amount"])
            .or_else(|| number(row, &["opcredit_balance"]))
            .or_else(|| number(&row["data"], &["opcredit_balance"]))
            .or(self.balance);
    }
}

fn minimax_site(endpoint: &str) -> Result<(&'static str, &'static str), Code> {
    Ok(match endpoint {
        MINIMAX_CN => ("https://agent.minimaxi.com", "zh"),
        MM_CODE => ("https://agent.minimax.io", "en"),
        _ => return Err(Code::BAD_GATEWAY),
    })
}

async fn minimax_membership(
    endpoint: &str, key: &str, extra: &Value, policy: &NetworkPolicy<'_>,
) -> Result<MiniMaxPlan, Code> {
    const INFO: &str = "/v1/api/user/info";
    const WORKSPACES: &str = "/matrix/api/v1/user/get_user_extra_info";
    const MEMBERSHIP: &str = "/matrix/api/v1/commerce/get_membership_info";
    // Same request-signing constant MiniMax Code's own JS account client ships as a literal.
    let signing_key = "I*7Cf%WZ#S&%1RlZJ&C2".to_owned();
    let (origin, lang) = minimax_site(endpoint)?;
    let http = if policy.proxy.is_some_and(crate::open_sse::lib::is_relay) {
        None
    } else {
        let url = Url::parse(origin).map_err(|_| Code::BAD_GATEWAY)?;
        Some(client(&url, policy, true).await.map_err(|_| Code::SERVICE_UNAVAILABLE)?)
    };
    let api = MiniMaxAccount { http, policy, origin, lang, token: key, signing_key };
    let info = api.call(INFO, "0", None).await?;
    let user = [&info["data"], &info].into_iter().find_map(|root| {
        let u = first(root, &["userInfo", "user_info"]);
        first(u, &["realUserID", "real_user_id"]).as_str().and_then(quota_label)
    }).ok_or(Code::BAD_GATEWAY)?;
    let expected = text(extra, "realUserID").trim();
    if !expected.is_empty() && expected != user { return Err(Code::CONFLICT); }
    let mut plan = MiniMaxPlan::default();
    let mut body = json!({});
    let mut has_workspace = false;
    match api.call(WORKSPACES, user, Some(json!({}))).await {
        Ok(env) => {
            let list = env["workspaces"].as_array().or_else(|| env["data"]["workspaces"].as_array());
            let Some(ws) = list.into_iter().flatten().find(|w| {
                let id = &w["workspace_id"];
                w["workspace_type"] == 0 && (id.is_u64() || id.as_str().and_then(quota_label).is_some())
            }) else { return Ok(plan) };
            plan.merge(ws);
            body["workspace_id"] = ws["workspace_id"].clone();
            has_workspace = true;
        }
        Err(Code::UNAUTHORIZED) => return Err(Code::UNAUTHORIZED),
        Err(_) => (),
    }
    match api.call(MEMBERSHIP, user, Some(body)).await {
        Ok(row) => plan.merge(&row),
        Err(Code::UNAUTHORIZED) => return Err(Code::UNAUTHORIZED),
        Err(status) if !has_workspace => return Err(status),
        Err(_) => (),
    }
    Ok(plan)
}

async fn minimax_code(
    req: reqwest::RequestBuilder,
    endpoint: &str,
    key: &str,
    extra: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Value, Code> {
    let membership = tokio::time::timeout(TIMEOUT - EXTRA_TIMEOUT,
        minimax_membership(endpoint, key, extra, policy)).await;
    let plan = match membership {
        Ok(Ok(plan)) => plan,
        Ok(Err(status @ (Code::UNAUTHORIZED | Code::CONFLICT))) => return Err(status),
        Ok(Err(status)) => return Ok(json!({
            "message": format!("MiniMax Code usage unavailable ({}).", status.as_u16())
        })),
        Err(_) => return Ok(json!({"message": "MiniMax Code usage request timed out."})),
    };
    let mut quotas = json!({});
    if let Some(balance) = plan.balance {
        quotas["Credits"] = json!({"used":0,"total":balance,"isCreditBalance":true,"currency":"credits"});
    }
    if plan.paid == Some(true) && plan.group.is_some() {
        match tokio::time::timeout(EXTRA_TIMEOUT / 2,
            minimax_windows(req, endpoint, key, plan.group.as_deref())).await {
            Ok(Ok(rows)) => {
                for (name, row) in rows.as_object().into_iter().flatten() {
                    quotas[name] = row.clone();
                }
            }
            _ => quotas["M Plan windows"] = json!({"name":"M Plan windows","used":0,
                "total":0,"resetAt":null,"message":"M Plan windows unavailable"}),
        }
    }
    if quotas == json!({}) {
        let message = if plan.paid == Some(false) { "Free account (no M Plan)" } else { "No usage data returned" };
        quotas["Plan"] = json!({"name":"Plan","used":0,"total":0,"resetAt":null,"message":message});
    }
    let name = match (plan.paid, plan.tier) {
        (Some(true), Some(tier)) => format!("M Plan {tier}"),
        (Some(true), None) => "M Plan".into(),
        _ => "Free".into(),
    };
    let mut result = quota_result(&name, quotas);
    if let Some(at) = plan.expires { result["planExpiresAt"] = json!(at); }
    Ok(result)
}

async fn minimax_windows(
    req: reqwest::RequestBuilder, endpoint: &str, key: &str, group: Option<&str>,
) -> Result<Value, Code> {
    let mut req = req.bearer_auth(key).header("accept", "application/json");
    if let Some(id) = group {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(Code::BAD_GATEWAY);
        }
        req = req.header("x-group-id", id);
    }
    let data = send(req, endpoint).await?;
    if data["statusInfo"]["code"].as_i64() == Some(1000048) {
        return Err(Code::UNAUTHORIZED);
    }
    let status = &data["base_resp"]["status_code"];
    if !status.is_null() && status.as_i64() != Some(0) {
        return Err(Code::BAD_GATEWAY);
    }
    let mut quotas = json!({});
    let models = match &data["model_remains"] {
        Value::Array(models) => models.as_slice(),
        Value::Null if status.as_i64() == Some(0) => &[],
        _ => return Err(Code::BAD_GATEWAY),
    };
    for model in models {
        let Some(name) = quota_label(text(model, "model_name")) else {
            continue;
        };
        for (prefix, start, end) in [
            ("interval", "start_time", "end_time"),
            ("weekly", "weekly_start_time", "weekly_end_time"),
        ] {
            let status = number(model, &[&format!("current_{prefix}_status")]);
            let left = match status {
                Some(3.0) => continue,
                Some(2.0) => 0.0,
                _ => match number(model, &[&format!("current_{prefix}_remaining_percent")]) {
                    Some(n) => n.clamp(0.0, 100.0),
                    None => continue,
                },
            };
            let at = |field: &str| {
                number(model, &[field])
                    .filter(|n| *n > 0.0)
                    .and_then(|n| reset(&json!(n)))
            };
            let until = at(end);
            let span = at(start)
                .zip(until.as_ref())
                .and_then(|(a, b)| {
                    Some(
                        (DateTime::parse_from_rfc3339(b).ok()?
                            - DateTime::parse_from_rfc3339(&a).ok()?)
                        .num_seconds(),
                    )
                })
                .unwrap_or_default();
            let label = match span {
                _ if prefix == "weekly" => "7 days".to_owned(),
                n if n > 86400 && n % 86400 == 0 => format!("{} days", n / 86400),
                n if n >= 3600 && n % 3600 == 0 => format!("{} hours", n / 3600),
                n if n > 0 => format!("{} minutes", n / 60),
                _ => "Allowance".to_owned(),
            };
            let label = if name.eq_ignore_ascii_case("general") {
                label
            } else {
                let mut chars = name.chars();
                let Some(initial) = chars.next() else { continue };
                format!("{}{} · {label}", initial.to_uppercase(), chars.as_str())
            };
            let mut row = percent(left, until);
            row["name"] = json!(label);
            row["remaining"] = json!(left);
            quotas[&label] = row;
        }
    }
    Ok(quotas)
}

fn counted(total: f64, used: f64, remaining: Option<f64>, at: &Option<String>) -> Value {
    let left = remaining.unwrap_or(total - used).clamp(0.0, total);
    json!({"used":used.max(0.0),"total":total,"remainingPercentage":left/total*100.0,"resetAt":at,"unlimited":false})
}

async fn cursor(http: Option<&Client>, policy: &NetworkPolicy<'_>, primary: reqwest::RequestBuilder, key: &str) -> Result<Value, Code> {
    let token = key.split_once("::").map_or(key, |(_, t)| t).trim();
    if token.is_empty() || token.contains("::") {
        return Err(Code::UNAUTHORIZED);
    }
    let post = |request: reqwest::RequestBuilder| {
        request.bearer_auth(token)
            .header("connect-protocol-version", "1")
            .json(&json!({}))
    };
    let data = match send(post(primary), CURSOR).await {
        Ok(data) => data,
        Err(Code::NOT_FOUND | Code::METHOD_NOT_ALLOWED) => Value::Null,
        Err(code) => return Err(code),
    };
    let mut quotas = json!({});
    let at = reset(&data["billingCycleEnd"]);
    let plan = &data["planUsage"];
    let spend = &data["spendLimitUsage"];
    for (label, block, limit, used, remaining) in [
        ("Plan (USD)", plan, "limit", "includedSpend", "remaining"),
        (
            "On-demand (USD)",
            spend,
            "individualLimit",
            "individualUsed",
            "individualRemaining",
        ),
        (
            "Team on-demand (USD)",
            spend,
            "pooledLimit",
            "pooledUsed",
            "pooledRemaining",
        ),
    ] {
        let Some(total) = number(block, &[limit]).filter(|n| *n > 0.0) else {
            continue;
        };
        let left = number(block, &[remaining]);
        let Some(value) = number(block, &[used])
            .or_else(|| {
                (limit == "limit")
                    .then(|| number(plan, &["totalSpend"]))
                    .flatten()
            })
            .or_else(|| left.map(|n| total - n))
        else {
            continue;
        };
        let mut row = counted(total / 100.0, value / 100.0, left.map(|n| n / 100.0), &at);
        if limit == "limit" {
            if let Some(n) = number(plan, &["totalPercentUsed"]) {
                row["remainingPercentage"] = json!((100.0 - n).clamp(0.0, 100.0));
            }
        }
        quotas[label] = row;
        if limit != "limit" {
            break;
        }
    }
    for (field, label) in [
        ("totalPercentUsed", "Included usage"),
        ("autoPercentUsed", "Auto models (%)"),
        ("apiPercentUsed", "Named models (%)"),
    ] {
        if field == "totalPercentUsed" && !quotas["Plan (USD)"].is_null() {
            continue;
        }
        if let Some(used) = number(plan, &[field]) {
            quotas[label] = percent(100.0 - used, at.clone());
        }
    }
    if quotas == json!({}) {
        let auth = send(quota_request(http, policy, reqwest::Method::GET, CURSOR_USAGE).await?.bearer_auth(token), CURSOR_USAGE).await?;
        let at = reset(&auth["startOfMonth"]);
        for (key, bucket) in auth.as_object().ok_or(Code::BAD_GATEWAY)? {
            if let (Some(name), Some(total), Some(used)) = (
                quota_label(key),
                number(bucket, &["maxRequestUsage"]).filter(|n| *n > 0.0),
                number(bucket, &["numRequests"]),
            ) {
                quotas[format!("{name} requests")] = counted(total, used, None, &at);
            }
        }
    }
    let mut title = "Cursor".to_owned();
    if quotas != json!({}) {
        if let Ok(plan) = quota_request(http, policy, reqwest::Method::POST, CURSOR_PLAN).await
            && let Ok(info) = send(post(plan).timeout(EXTRA_TIMEOUT), CURSOR_PLAN).await {
            if let Some(name) = quota_label(text(&info["planInfo"], "planName")) {
                title = format!("Cursor {name}");
            }
        }
    }
    let result = quota_result(&title, quotas);
    if result.to_string().contains(token) {
        return Err(Code::BAD_GATEWAY);
    }
    Ok(result)
}

fn grok_reset(data: &Value, fallback: &str) -> Option<String> {
    let value = ["resetAt", "resetsAt", fallback]
        .into_iter()
        .map(|key| &data[key])
        .find(|v| !v.is_null() && **v != false && **v != "" && v.as_f64() != Some(0.0))?;
    reset(value)
}

fn grok_num(data: &Value, keys: &[&str]) -> Option<f64> {
    number(first(data, keys), &["val"]).or_else(|| number(data, keys))
}

// JWT claims only label the plan; the billing service determines access.
fn grok_plan(key: &str) -> Option<&'static str> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let body = key.split('.').nth(1).filter(|s| s.len() <= MAX_BYTES)?;
    let payload: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).ok()?).ok()?;
    let tier = payload["tier"].as_u64().or_else(|| payload["tier"].as_str()?.parse().ok())?;
    match tier {
        0 => Some("Free"),
        1 => Some("SuperGrok"),
        2 => Some("X Basic"),
        3 => Some("X Premium"),
        4 => Some("X Premium Plus"),
        5 => Some("SuperGrok Heavy"),
        6 => Some("SuperGrok Lite"),
        _ => None,
    }
}

async fn grok_weekly(key: &str, policy: &NetworkPolicy<'_>) -> Option<Value> {
    const CREDITS_URL: &str = "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";
    const PROTO: &str = "application/grpc-web+proto";
    let url = Url::parse(CREDITS_URL).ok()?;
    let mut res = crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, policy, true).await.ok()?
        .bearer_auth(key)
        .header("content-type", PROTO)
        .header("accept", PROTO)
        .header("x-grpc-web", "1")
        .body(vec![0_u8; 5])
        .send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - body.len() {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    grok_frame(&body)
}

fn grok_frame(mut bytes: &[u8]) -> Option<Value> {
    fn varint(input: &mut &[u8]) -> Option<u64> {
        let mut result = 0_u64;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = input.split_first()?;
            *input = rest;
            if shift == 63 && byte > 1 {
                return None;
            }
            result |= u64::from(byte & 127) << shift;
            if byte < 128 {
                return Some(result);
            }
        }
        None
    }

    // Keep only the requested field and validate the entire protobuf message.
    fn field(mut input: &[u8], number: u64) -> Option<Option<(u64, &[u8])>> {
        let mut found = None;
        while !input.is_empty() {
            let tag = varint(&mut input)?;
            if tag < 8 || tag > u64::from(u32::MAX) {
                return None;
            }
            let wire = tag & 7;
            let size = match wire {
                0 => {
                    let mut rest = input;
                    varint(&mut rest)?;
                    input.len() - rest.len()
                }
                1 => 8,
                2 => usize::try_from(varint(&mut input)?).ok()?,
                5 => 4,
                _ => return None,
            };
            let (data, rest) = input.split_at_checked(size)?;
            if tag >> 3 == number {
                found = Some((wire, data));
            }
            input = rest;
        }
        Some(found)
    }

    fn timestamp(input: &[u8]) -> Option<String> {
        let part = |index| match field(input, index)? {
            Some((0, mut value)) => varint(&mut value),
            _ => Some(0),
        };
        let seconds = i64::try_from(part(1)?).ok()?;
        let nanos = part(2)?;
        if nanos >= 1_000_000_000 {
            return None;
        }
        let ms = seconds.checked_mul(1000)?.checked_add(((nanos + 500_000) / 1_000_000) as i64)?;
        DateTime::from_timestamp_millis(ms).map(iso)
    }

    if matches!(bytes.first(), Some(0 | 1 | 128 | 129)) {
        loop {
            let (header, rest) = bytes.split_at_checked(5)?;
            let len = u32::from_be_bytes(header[1..].try_into().ok()?) as usize;
            let (payload, next) = rest.split_at_checked(len)?;
            match header[0] {
                0 => {
                    bytes = payload;
                    break;
                }
                128 | 129 => bytes = next,
                _ => return None,
            }
        }
    }
    let (2, info) = field(bytes, 1)?? else { return None };
    let ratio = match field(info, 1)? {
        None => 0.0,
        Some((5, value)) => f64::from(f32::from_le_bytes(value.try_into().ok()?)),
        Some((1, value)) => f64::from_le_bytes(value.try_into().ok()?),
        _ => return None,
    };
    if !ratio.is_finite() || ratio < 0.0 {
        return None;
    }
    let at = match field(info, 5)? {
        Some((2, time)) => timestamp(time),
        _ => None,
    };
    Some(percent(100.0 - (ratio.min(1.0) * 100.0).round(), at))
}

async fn grok(http: Option<&Client>, primary: reqwest::RequestBuilder, key: &str, policy: &NetworkPolicy<'_>) -> Result<Value, Code> {
    let get = |req: reqwest::RequestBuilder| {
        req.bearer_auth(key)
            .header("user-agent", "grok-shell/1.0.44 (linux; x86_64)")
            .header("x-xai-token-auth", "xai-grok-cli")
            .header("x-grok-client-identifier", "grok-shell")
            .header("x-grok-client-version", "1.0.44")
            .header("x-grok-client-mode", "headless")
    };
    let ((status, _, body), profile) = tokio::join!(
        send_capture(get(primary), GROK),
        async {
            let req = quota_request(http, policy, reqwest::Method::GET, GROK_USER).await?;
            send(get(req).timeout(EXTRA_TIMEOUT), GROK_USER).await
        },
    );
    if matches!(status, Code::UNAUTHORIZED | Code::FORBIDDEN) {
        return Err(status);
    }
    if !status.is_success() {
        let trimmed: String = body.chars().take(200).collect();
        let message = if trimmed.is_empty() {
            format!("Grok CLI billing API error ({})", status.as_u16())
        } else {
            format!("Grok CLI billing API error ({}): {trimmed}", status.as_u16())
        };
        return Ok(json!({"message": message}));
    }
    let Some(root) = serde_json::from_str::<Value>(&body).ok().filter(Value::is_object) else {
        return Ok(json!({"message": "Grok CLI billing response was not JSON."}));
    };
    let user = profile.as_ref().ok().unwrap_or(&Value::Null);
    let config = &root["config"];
    let value = |keys: &[&str]| grok_num(config, keys).or_else(|| grok_num(&root, keys));
    let period = if config.is_object() { config } else { &root };
    let billing_end =
        |v: &Value| reset(&v["billingPeriodEnd"]).or_else(|| reset(&v["billing_period_end"]));
    let at = billing_end(period)
        .or_else(|| reset(&period["currentPeriod"]["end"]))
        .or_else(|| grok_reset(period, "periodEnd"))
        .or_else(|| billing_end(&root))
        .or_else(|| grok_reset(&root, "periodEnd"));
    let tier = [user, period]
        .into_iter()
        .find_map(|v| {
            first(v, &["subscriptionTier", "subscription_tier"])
                .as_str()
                .or_else(|| v["subscription"]["tier"].as_str())
                .and_then(quota_label)
        });
    let subscribed = tier.is_some_and(|name| {
        !matches!(name.to_ascii_lowercase().as_str(), "free" | "none" | "null")
    });
    let mut quotas = json!({});
    for (name, total, used) in [
        (
            "Monthly included",
            value(&["monthlyLimit", "monthly_limit"]),
            value(&["includedUsed", "included_used"])
                .or_else(|| value(&["totalUsed", "total_used"])),
        ),
        (
            "On-demand",
            value(&["onDemandCap"]),
            value(&["onDemandUsed"]),
        ),
    ] {
        if let Some(total) = total.filter(|n| *n > 0.0) {
            quotas[name] = counted(total, used.unwrap_or_default(), None, &at);
        } else if name == "On-demand" && !subscribed && total == Some(0.0) && used.is_some() {
            // A zero total is rendered as unlimited, not exhausted.
            quotas[name] = counted(1.0, 1.0, None, &at);
        }
    }
    if let Some(n) = value(&["creditUsagePercent", "credit_usage_percent"]).filter(|n| *n >= 0.0) {
        quotas["Weekly SuperGrok"] = percent(100.0 - n, at.clone());
    }
    if let Some(n) = value(&["prepaidBalance"]).filter(|n| *n > 0.0) {
        quotas["Prepaid"] = counted(n, 0.0, None, &None);
    }
    for bag in [
        &root["credits"],
        &root["creditBalance"],
        &root["usage"],
        &config["credits"],
        &config["includedCredits"],
        &config["subscriptionCredits"],
    ] {
        let left = grok_num(bag, &["remaining", "balance", "left"]);
        if let Some(total) =
            grok_num(bag, &["total", "limit", "cap", "allocation", "amount"]).filter(|n| *n > 0.0)
        {
            let used = grok_num(bag, &["used", "spent", "consumed"])
                .or_else(|| left.map(|n| total - n))
                .unwrap_or_default();
            let end = grok_reset(bag, "end").or_else(|| at.clone());
            quotas["Credits"] = counted(total, used, None, &end);
            break;
        } else if let Some(n) = left.filter(|n| *n >= 0.0) {
            quotas["Credits"] = counted(if n > 0.0 { n } else { 1.0 }, 0.0, Some(n), &at);
            break;
        }
    }
    let title = grok_plan(key).map(str::to_owned).unwrap_or_else(|| {
        let Some(name) = tier else {
            return if user["hasGrokCodeAccess"] == true { "Grok Code" } else { "Grok Build" }.to_owned();
        };
        let mut start = true;
        let mut label = String::new();
        for c in name.chars() {
            if matches!(c, '_' | '-') {
                if !label.ends_with(' ') {
                    label.push(' ');
                }
            } else {
                label.push(if start { c.to_ascii_uppercase() } else { c });
            }
            start = !c.is_ascii_alphanumeric();
        }
        label
    });
    if quotas == json!({}) {
        if let Ok(Some(row)) = tokio::time::timeout(EXTRA_TIMEOUT, grok_weekly(key, policy)).await {
            quotas["Weekly SuperGrok"] = row;
        } else {
            let message = if subscribed {
                "Subscription access is active; Grok does not expose a numeric included quota."
            } else {
                "Grok Build connected, but no credit allotment was returned. Free promo may be exhausted."
            };
            return Ok(json!({"plan":title,"quotas":quotas,"message":message}));
        }
    }
    Ok(quota_result(&title, quotas))
}

fn ag_model(id: &str) -> bool {
    if matches!(
        id,
        "gemini-pro-agent"
            | "gemini-3.1-flash-image"
            | "claude-sonnet-4-6"
            | "claude-opus-4-6-thinking"
            | "gpt-oss-120b-medium"
            | "claude-sonnet-5-5"
            | "claude-opus-5-5"
    ) {
        return true;
    }
    let Some((model, level)) = id.rsplit_once('-') else {
        return false;
    };
    match model {
        "gemini-helium" | "gemini-4-hydrogen" | "gemini-4-neon" => {
            matches!(level, "low" | "medium" | "high" | "xhigh")
        }
        "gemini-4-carbon" | "gemini-4-argon" | "gemini-3.8-flash" | "gemini-3.7-flash"
        | "gemini-3.6-flash" => matches!(level, "low" | "medium" | "high"),
        "gemini-3.1-pro" => matches!(level, "low" | "high"),
        "claude-sonnet-5-5" | "claude-opus-5-5" => {
            matches!(level, "low" | "medium" | "high" | "max")
        }
        _ => false,
    }
}

fn ag_row(data: &Value, label: &str) -> Option<Value> {
    let left = if data["disabled"] == true {
        0.0
    } else {
        number(data, &["remainingFraction"]).filter(|n| (0.0..=1.0).contains(n))?
    };
    Some(
        json!({"used":1000.0-(1000.0*left).round(),"total":1000,"remainingPercentage":100.0*left,"resetAt":reset(&data["resetTime"]),"displayName":label,"unlimited":false}),
    )
}

fn ag_groups(quotas: &mut Value, summary: &Value) {
    let Some(groups) = summary["groups"]
        .as_array()
        .or_else(|| summary["quotaSummary"]["groups"].as_array())
    else {
        return;
    };
    for group in groups {
        let name = text(group, "displayName").to_ascii_lowercase();
        let (family, title) = if name.contains("argon") {
            ("gemini_argon", "Gemini 4 Argon")
        } else if name.contains("gemini") {
            ("gemini", "Gemini")
        } else if name.contains("claude") || name.contains("gpt") {
            ("claude_gpt", "Claude & GPT")
        } else {
            continue;
        };
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets {
            let desc = format!(
                "{} {} {}",
                text(bucket, "window"),
                text(bucket, "bucketId"),
                text(bucket, "displayName")
            )
            .to_ascii_lowercase();
            let (kind, label) = if desc.contains("weekly") {
                if bucket["disabled"] == true {
                    continue;
                }
                ("weekly", "Weekly")
            } else if ["5h", "five hour", "daily"]
                .iter()
                .any(|s| desc.contains(*s))
            {
                ("session", "5h")
            } else {
                continue;
            };
            let id = format!("{family}_{kind}");
            if !quotas[&id].is_null() {
                continue;
            }
            let Some(mut row) = ag_row(bucket, &format!("{title} ({label})")) else {
                continue;
            };
            if kind == "session" && row["remainingPercentage"].as_f64().is_some_and(|n| n > 0.0) {
                let models: Vec<_> = quotas
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(k, _)| match family {
                        "gemini_argon" => k.starts_with("gemini-4-argon-"),
                        "gemini" => {
                            k.starts_with("gemini-") && !k.contains("argon") && !k.contains("image")
                        }
                        _ => k.starts_with("claude-"),
                    })
                    .collect();
                if !models.is_empty()
                    && models
                        .iter()
                        .all(|(_, q)| q["remainingPercentage"].as_f64() == Some(0.0))
                {
                    if let Some(at) = models
                        .into_iter()
                        .filter_map(|(_, q)| {
                            DateTime::parse_from_rfc3339(q["resetAt"].as_str()?).ok()
                        })
                        .max()
                        .filter(|at| *at > Utc::now())
                    {
                        row["used"] = json!(1000);
                        row["remainingPercentage"] = json!(0);
                        row["resetAt"] = json!(iso(at.to_utc()));
                    }
                }
            }
            quotas[&id] = row;
        }
    }
}

const AG_INTERVAL: Duration = Duration::from_secs(30);
const AG_CACHE_LIMIT: usize = 128;

const AG_STRIKE_WINDOW: Duration = Duration::from_secs(60);
const AG_STRIKE_THRESHOLD: u8 = 3;
const AG_STRIKE_PAUSE: chrono::Duration = chrono::Duration::minutes(15);

type AgTime = DateTime<Utc>;

#[derive(Default)]
struct AgRouting {
    gate: Arc<Mutex<Option<Instant>>>,
    // Only retain model keys and deadlines, never the response or OAuth credentials.
    quotas: HashMap<String, Option<AgTime>>,
    strikes: HashMap<String, (Instant, u8)>,
    blocks: HashMap<String, AgTime>,
}

static AG_ROUTING: LazyLock<std::sync::Mutex<HashMap<String, AgRouting>>> =
    LazyLock::new(Default::default);

fn ag_routes() -> std::sync::MutexGuard<'static, HashMap<String, AgRouting>> {
    AG_ROUTING.lock().unwrap_or_else(|e| e.into_inner())
}

fn ag_clean(model: &str) -> &str {
    let name = model.split_once('/').map_or(model, |(_, name)| name).trim();
    if let Some((base, suffix)) = name.strip_suffix(')').and_then(|s| s.rsplit_once('('))
        && !suffix.is_empty() && !suffix.contains(')')
    {
        return base.trim();
    }
    name
}

impl AgRouting {
    fn prune(&mut self, now: AgTime) -> bool {
        self.strikes.retain(|_, (start, _)| start.elapsed() <= AG_STRIKE_WINDOW);
        self.blocks.retain(|_, until| *until > now);
        !self.blocks.is_empty() || !self.strikes.is_empty()
            || self.quotas.values().flatten().any(|t| *t > now)
            || Arc::strong_count(&self.gate) > 1
            || self.gate.try_lock().map_or(true, |t| t.is_some_and(|at| at.elapsed() < AG_INTERVAL))
    }

    fn deadline(&self, model: &str, now: AgTime) -> Option<AgTime> {
        let key = ag_clean(model);
        let lower = key.to_ascii_lowercase();
        let name = lower.as_str();
        let argon = name == "gemini_argon" || (name.starts_with("gemini-") && name.contains("argon"));
        let group = if name == "claude" || name.starts_with("claude-") || name.starts_with("gpt-") {
            Some("claude_gpt")
        } else if argon && (self.quotas.contains_key("gemini_argon_session")
            || self.quotas.contains_key("gemini_argon_weekly")) {
            Some("gemini_argon")
        } else if argon || name == "gemini" || (name.starts_with("gemini-") && !name.contains("image")) {
            Some("gemini")
        } else {
            None
        };
        let alias = match key {
            "gemini-helium" | "gemini-4-carbon" | "gemini-4-argon" | "gemini-4-neon"
            | "gemini-4-hydrogen" => Some(format!("{key}-high")),
            "claude-sonnet-5-5" | "claude-opus-5-5" => {
                let medium = format!("{key}-medium");
                Some(if self.quotas.contains_key(&medium) { medium } else { format!("{key}-high") })
            }
            "gemini-3.8-flash" | "gemini-3.7-flash" | "gemini-3.6-flash" => Some(format!("{key}-medium")),
            _ => None,
        };
        let deadline = |id: &str| self.quotas.get(id).copied().flatten();
        [
            self.blocks.get(model).copied().filter(|t| *t > now),
            deadline(key),
            alias.as_deref().and_then(deadline),
            group.and_then(|g| deadline(&format!("{g}_session"))),
            group.and_then(|g| deadline(&format!("{g}_weekly"))),
        ].into_iter().flatten().max()
    }
}

pub(crate) fn ag_retry(id: &str, model: &str, now: AgTime) -> Option<AgTime> {
    ag_routes().get(id)?.deadline(model, now).filter(|t| *t > now)
}

pub(crate) fn ag_success(id: &str, model: &str) {
    if let Some(state) = ag_routes().get_mut(id) {
        state.strikes.remove(model);
        state.blocks.remove(model);
    }
}

async fn ag_snapshot(pool: &SqlitePool, id: &str) -> Option<HashMap<String, Option<AgTime>>> {
    let result = load_for(pool.clone(), id.to_owned(), View::Usage, true, None, false, false).await;
    if result.status() != Code::OK {
        return None;
    }
    const MAX_QUOTA_BYTES: usize = 1024 * 1024;
    let bytes = axum::body::to_bytes(result.into_body(), MAX_QUOTA_BYTES).await.ok()?;
    let data: Value = serde_json::from_slice(&bytes).ok()?;
    let quotas = data["quotas"].as_object()?;
    if data.get("message").is_some() || quotas.is_empty() {
        return None;
    }
    Some(quotas.iter().map(|(key, row)| {
        // Keep undated exhaustion distinct from available quota without delaying retries.
        let until = row["remainingPercentage"].as_f64().filter(|n| *n <= 0.0).map(|_| {
            row["resetAt"].as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|t| t.to_utc())
                .unwrap_or(AgTime::MIN_UTC)
        });
        (key.clone(), until)
    }).collect())
}

pub(crate) async fn ag_error(pool: &SqlitePool, id: &str, model: &str) -> bool {
    // Serialize quota reads per connection without blocking selection on network I/O.
    let gate = {
        let mut routes = ag_routes();
        let now = Utc::now();
        routes.retain(|_, state| state.prune(now));
        Arc::clone(&routes.entry(id.to_owned()).or_default().gate)
    };
    let mut last = gate.lock().await;
    let refresh = last.is_none_or(|at| at.elapsed() >= AG_INTERVAL);
    let snapshot = if refresh {
        *last = Some(Instant::now());
        ag_snapshot(pool, id).await
    } else {
        None
    };
    let mut routes = ag_routes();
    let Some(state) = routes.get_mut(id) else { return false };
    let now = Utc::now();
    if let Some(quotas) = snapshot {
        state.quotas = quotas;
    } else if refresh {
        // Preserve bucket keys and active locks, not stale exhaustion after a failed read.
        for until in state.quotas.values_mut() {
            if until.is_some_and(|t| t != AgTime::MIN_UTC && t <= now) {
                *until = None;
            }
        }
    }
    if let Some(until) = state.deadline(model, now) {
        state.strikes.remove(model);
        return until > now;
    }
    let strike = state.strikes.entry(model.to_owned()).or_insert((Instant::now(), 0));
    if strike.0.elapsed() > AG_STRIKE_WINDOW {
        *strike = (Instant::now(), 0);
    }
    strike.1 += 1;
    if strike.1 < AG_STRIKE_THRESHOLD {
        return false;
    }
    state.strikes.remove(model);
    state.blocks.insert(model.to_owned(), now + AG_STRIKE_PAUSE);
    true
}


#[derive(Default)]
struct AgQuota {
    started: Option<Instant>,
    data: Option<Value>,
}

async fn ag_slot(account: &Value) -> Arc<Mutex<AgQuota>> {
    // Bind reads to the post-refresh snapshot without retaining credentials.
    static SALTS: LazyLock<[RandomState; 2]> = LazyLock::new(Default::default);
    type Slots = HashMap<[u64; 2], Arc<Mutex<AgQuota>>>;
    static CACHE: LazyLock<Mutex<Slots>> = LazyLock::new(Default::default);
    let snapshot = account.to_string();
    let id = [SALTS[0].hash_one(&snapshot), SALTS[1].hash_one(&snapshot)];
    let mut cache = CACHE.lock().await;
    if let Some(slot) = cache.get(&id) {
        return Arc::clone(slot);
    }
    if cache.len() >= AG_CACHE_LIMIT {
        cache.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot
                    .try_lock()
                    .is_ok_and(|state| state.started.is_some_and(|t| t.elapsed() < AG_INTERVAL))
        });
    }
    let slot = Arc::new(Mutex::new(AgQuota::default()));
    if cache.len() < AG_CACHE_LIMIT {
        cache.insert(id, Arc::clone(&slot));
    }
    slot
}

async fn antigravity(http: Option<&Client>, primary: reqwest::RequestBuilder, key: &str, policy: &NetworkPolicy<'_>) -> Result<Value, Code> {
    let url = Url::parse(ASSIST).map_err(|_| Code::BAD_GATEWAY)?;
    let req = crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, policy, true)
        .await.map_err(|_| Code::BAD_GATEWAY)?
        .bearer_auth(key)
        .header("user-agent", AG_AGENT)
        .json(&json!({"metadata":google_metadata(),"mode":1}));
    let info = send(req, ASSIST).await?;
    let mut body = json!({});
    let project = &info["cloudaicompanionProject"];
    if let Some(id) = project
        .as_str()
        .or_else(|| project["id"].as_str())
        .and_then(quota_label)
    {
        body["project"] = json!(id);
    }
    let post = |request: reqwest::RequestBuilder| {
        request.bearer_auth(key)
            .header("user-agent", AG_AGENT)
            .header("x-client-name", "antigravity")
            .header("x-client-version", "2.33.0")
            .json(&body)
    };
    let data = match send(post(primary), AG_MODELS).await {
        Err(Code::FORBIDDEN) => {
            return Ok(json!({
                "message":"Antigravity quota API access forbidden. Chat may still work.",
                "quotas":{}
            }));
        }
        result => result?,
    };
    let mut quotas = json!({});
    let paid = text(&info["paidTier"], "id");
    if !paid.is_empty() && paid != "free-tier" {
        if let Some(models) = data["models"].as_object() {
            for (id, model) in models {
                if !ag_model(id) || model["isInternal"] == true {
                    continue;
                }
                let label = quota_label(text(model, "displayName")).unwrap_or(id);
                let quota = &model["quotaInfo"];
                let normalized;
                let quota = if quota.is_object() && quota["remainingFraction"].is_null() {
                    normalized = json!({"remainingFraction": 0, "resetTime": quota["resetTime"]});
                    &normalized
                } else {
                    quota
                };
                if let Some(row) = ag_row(quota, label) {
                    quotas[id] = row;
                }
            }
        }
    }
    let summary = async {
        let req = quota_request(http, policy, reqwest::Method::POST, AG_SUMMARY).await?;
        send(post(req).timeout(EXTRA_TIMEOUT), AG_SUMMARY).await
    };
    match summary.await {
        Ok(summary) => ag_groups(&mut quotas, &summary),
        Err(code @ (Code::UNAUTHORIZED | Code::FORBIDDEN | Code::PROXY_AUTHENTICATION_REQUIRED)) => {
            return Err(code);
        }
        Err(_) => (),
    }
    let plan = quota_label(text(&info["currentTier"], "name")).unwrap_or("Unknown");
    Ok(json!({"plan":plan,"quotas":quotas}))
}
