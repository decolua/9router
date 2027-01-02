use super::*;
use crate::{
    db,
    open_sse::lib::{NetworkPolicy, client},
};
use reqwest::Url;
use std::time::Duration;
use tokio::sync::Semaphore;

#[path = "hosted.rs"]
mod hosted;

const LIMIT: usize = 4 * 1024 * 1024;
const OLLAMA_ORIGIN: &str = "http://localhost:11434";
const TIMEOUT: Duration = Duration::from_secs(15);
pub(super) static SLOTS: Semaphore = Semaphore::const_new(4);
type Problem = (StatusCode, &'static str);
const INVALID: Problem = (
    StatusCode::BAD_REQUEST,
    "Missing or invalid models endpoint",
);
pub(super) const HTTP_ERROR: &str = "Failed to fetch models";
pub(super) const UNAVAILABLE: Problem = (StatusCode::BAD_GATEWAY, "Provider unavailable.");
pub(super) const NO_ACCOUNT: Problem = (StatusCode::OK, "No available account for model sync.");
pub(super) const CHANGED: Problem = (StatusCode::BAD_REQUEST, "Connection changed.");
const UNSUPPORTED: Problem = (
    StatusCode::BAD_REQUEST,
    "Model listing unavailable for this connection",
);

pub(super) fn custom(key: &str) -> bool {
    ["openai-compatible-", "anthropic-compatible-"]
        .iter()
        .any(|prefix| key.strip_prefix(*prefix).is_some_and(|id| !id.is_empty()))
}

const IDE_VERSION: &str = "2.33.0";
const GROK_VERSION: &str = "1.0.44";
const KIRO_TIMEOUT: Duration = Duration::from_secs(30);
const KIRO_IDE: &str = "1.4.154";
const KIRO_SDK: &str = "1.0.0";
const KIRO_EMPTY: Problem = (
    StatusCode::OK,
    "Kiro returned no models; falling back to static catalog.",
);
pub(super) const STRICT_PROXY: Problem = (
    StatusCode::OK,
    "Model discovery does not support this strict proxy.",
);
const KIMCHI_TIMEOUT: Duration = Duration::from_secs(20);
const MINIMAX_TIMEOUT: Duration = Duration::from_secs(5);
use crate::open_sse::executors::cursor_catalog;
const CLINE_TIMEOUT: Duration = Duration::from_secs(5);
const CLINE_FREE: &str = "https://api.cline.bot/api/v1/ai/cline/recommended-models";
const MAX_MODELS: usize = 10000;
const BAD_LIST: Problem = (StatusCode::BAD_GATEWAY, "Invalid models response");

fn kimi_platform(api_key: Option<&str>) -> bool {
    api_key.is_some_and(|key| !key.starts_with("sk-kimi-"))
}

fn destination(key: &str, extra: &Value) -> Result<(Url, bool), Problem> {
    endpoint(key, extra, None)
}

fn endpoint(key: &str, extra: &Value, api_key: Option<&str>) -> Result<(Url, bool), Problem> {
    if custom(key) || key == "llm7" && !extra["baseUrl"].is_null() {
        return custom_endpoint(key, text(&extra["baseUrl"]).ok_or(INVALID)?);
    }
    if key == "ollama-local" {
        let root = match &extra["baseUrl"] {
            Value::Null => "",
            Value::String(raw) => raw.trim().trim_end_matches('/'),
            _ => return Err(INVALID),
        };
        if root.is_empty() || root == OLLAMA_ORIGIN {
            return Ok((
                Url::parse(&format!("{OLLAMA_ORIGIN}/api/tags")).map_err(|_| INVALID)?,
                true,
            ));
        }
        return custom_endpoint(key, root);
    }
    if key == "kiro" {
        let profile = text(&extra["profileArn"]);
        let region = profile
            .and_then(|v| v.split(':').nth(3))
            .filter(|v| !v.is_empty())
            .unwrap_or("us-east-1");
        if region.len() > 63
            || !region
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(INVALID);
        }
        let mut url = Url::parse(&format!(
            "https://q.{region}.amazonaws.com/ListAvailableModels?origin=AI_EDITOR"
        ))
        .map_err(|_| INVALID)?;
        if let Some(arn) = profile.filter(|_| extra["authMethod"] != "api_key") {
            url.query_pairs_mut().append_pair("profileArn", arn);
        }
        return Ok((url, true));
    }
    let endpoint = match key {
        "github" => "https://api.githubcopilot.com/models",
        "zed" => "https://cloud.zed.dev/models",
        "codebuddy-cn" => "https://copilot.tencent.com/v3/config",
        "codebuddy-intl" => "https://www.codebuddy.ai/v3/config",
        "commandcode" => "https://api.commandcode.ai/provider/v1/models?view=client",
        "cursor" => cursor_catalog::URL,
        "grok-cli" => "https://cli-chat-proxy.grok.com/v1/models",
        "kimchi" => {
            let root = extra["kimchiEndpoint"].as_str().unwrap_or_default().trim();
            if !root.is_empty() && root.trim_end_matches('/') != "https://llm.kimchi.dev" {
                return custom_endpoint(key, root);
            }
            "https://llm.kimchi.dev/v1/models/metadata?include_in_cli=true"
        }
        "minimax" => "https://api.minimax.io/v1/models",
        "antigravity" => {
            "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels"
        }
        "api-airforce" => "https://api.airforce/v1/models",
        "cline" | "clinepass" => "https://api.cline.bot/api/v1/models",
        "kimi" if kimi_platform(api_key) => "https://api.moonshot.ai/v1/models",
        "kimi" => "https://api.kimi.com/coding/v1/models",
        "minimax-code" => "https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod",
        "minimax-code-global" => {
            "https://agent.minimax.io/mavis/api/v1/models?region=en&buildEnv=prod"
        }
        "xiaomi-tokenplan" => match text(&extra["region"]) {
            Some("cn") => "https://token-plan-cn.xiaomimimo.com/v1/models",
            Some("ams") => "https://token-plan-ams.xiaomimimo.com/v1/models",
            _ => "https://token-plan-sgp.xiaomimimo.com/v1/models",
        },
        "agnes" => "https://apihub.agnes-ai.com/v1/models",
        "alicode" => "https://coding.dashscope.aliyuncs.com/v1/models",
        "alicode-intl" => "https://coding-intl.dashscope.aliyuncs.com/v1/models",
        "alims-intl" => "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        "alitp-intl" => {
            "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models"
        }
        "anthropic" => "https://api.anthropic.com/v1/models?limit=1000",
        "assemblyai" => "https://api.assemblyai.com/v1/models",
        "atria" => "https://api.atria-asi.ai/v1/models",
        "bai" => "https://api.b.ai/v1/models",
        "baidu" => "https://qianfan.baidubce.com/v2/models",
        "bazaarlink" => "https://bazaarlink.ai/api/v1/models",
        "blackbox" => "https://api.blackbox.ai/v1/models",
        "byteplus" => "https://ark.ap-southeast.bytepluses.com/api/coding/v3/models",
        "cerebras" => "https://api.cerebras.ai/v1/models",
        "chutes" => "https://llm.chutes.ai/v1/models",
        "claude" => "https://api.anthropic.com/v1/models?limit=1000",
        "codex" => "https://chatgpt.com/backend-api/codex/models?client_version=0.177.1",
        "cohere" => "https://api.cohere.ai/v1/models",
        "dahl" => "https://inference.dahl.global/v1/models",
        "deeprelay" => "https://api.deeprelay.ai/v1/models",
        "deepseek" => "https://api.deepseek.com/models",
        "featherless" => "https://api.featherless.ai/v1/models",
        "fireworks" => "https://api.fireworks.ai/inference/v1/models",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
        "gemini-cli" => "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
        "glm" => "https://api.z.ai/api/paas/v4/models",
        "glm-cn" => "https://open.bigmodel.cn/api/coding/paas/v4/models",
        "groq" => "https://api.groq.com/openai/v1/models",
        "hyperbolic" => "https://api.hyperbolic.xyz/v1/models",
        "kilo-gateway" => "https://api.kilo.ai/api/gateway/models",
        "kilocode" => "https://api.kilo.ai/api/gateway/models",
        "llm7" => "https://api.llm7.io/v1/models",
        "mistral" => "https://api.mistral.ai/v1/models",
        "morph" => "https://api.morphllm.com/v1/models",
        "muse" => "https://api.meta.ai/v1/models",
        "nanobanana" => "https://api.nanobananaapi.ai/v1/models",
        "nebius" => "https://api.studio.nebius.ai/v1/models",
        "nous" => "https://inference-api.nousresearch.com/v1/models",
        "nvidia" => "https://integrate.api.nvidia.com/v1/models",
        "ollama" => "https://ollama.com/api/tags",
        "openai" => "https://api.openai.com/v1/models",
        "opencode-go" => "https://opencode.ai/inference/go/v1/models",
        "opencode-zen" => "https://opencode.ai/zen/v1/models",
        "opendesign-go" => "https://amr-link.open-design.ai/v1/models",
        "openrouter" => "https://openrouter.ai/api/v1/models",
        "perplexity" => "https://api.perplexity.ai/models",
        "perplexity-agent" => "https://api.perplexity.ai/v1/models",
        "poolside" => "https://inference.poolside.ai/v1/models",
        "qwencloud" => "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/models",
        "routerplus" => "https://api.routerplus.com/v1/models",
        "sensenova" => "https://token.sensenova.cn/v1/models",
        "sensenova-intl" => "https://token.sensenova.ai/v1/models",
        "siliconflow" => "https://api.siliconflow.com/v1/models",
        "synthetic" => "https://api.synthetic.new/openai/v1/models",
        "tencent" => "https://api.hunyuan.cloud.tencent.com/v1/models",
        "together" => "https://api.together.xyz/v1/models",
        "tokenharbor" => "https://tokenharbor.ai/v1/models",
        "tokenrouter" => "https://api.tokenrouter.com/v1/models",
        "venice" => "https://api.venice.ai/api/v1/models",
        "vercel-ai-gateway" => "https://ai-gateway.vercel.sh/v1/models",
        "volcengine-ark" => "https://ark.cn-beijing.volces.com/api/coding/v3/models",
        "xai" => "https://api.x.ai/v1/models",
        "xiaomi-mimo" => "https://api.xiaomimimo.com/v1/models",
        _ => return Err(UNSUPPORTED),
    };
    Ok((Url::parse(endpoint).map_err(|_| INVALID)?, true))
}

fn custom_endpoint(key: &str, root: &str) -> Result<(Url, bool), Problem> {
    if root.contains(['?', '#', '@', '\\'])
        || root.chars().any(char::is_whitespace)
        || !root.starts_with("https://")
    {
        return Err(INVALID);
    }
    let parsed = Url::parse(root).map_err(|_| INVALID)?;
    if parsed.host_str().is_none()
        || root.starts_with("https:///")
        || root.chars().any(char::is_control)
    {
        return Err(INVALID);
    }
    let mut base = root.trim_end_matches('/');
    if key.starts_with("anthropic-compatible-") {
        base = base.strip_suffix("/messages").unwrap_or(base);
    }
    let suffix = if key == "ollama-local" {
        "/api/tags"
    } else if key == "kimchi" {
        "/v1/models/metadata?include_in_cli=true"
    } else {
        "/models"
    };
    let url = Url::parse(&format!("{base}{suffix}")).map_err(|_| INVALID)?;
    if url.host_str().is_none() || !url.as_str().ends_with(suffix) {
        return Err(INVALID);
    }
    Ok((url, false))
}

fn token(a: &Value) -> Option<&str> {
    if a["provider"] == "kimchi" {
        return text(&a["accessToken"])
            .or_else(|| text(&a["apiKey"]))
            .or_else(|| text(&a["providerSpecificData"]["apiKey"]))
            .filter(|s| !s.trim().is_empty());
    }
    text(&a["apiKey"])
        .or_else(|| text(&a["accessToken"]))
        .filter(|s| !s.trim().is_empty())
}
fn time(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        chrono::DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|t| t.timestamp_millis())
    })
}
fn public_catalog(key: &str) -> bool {
    matches!(
        key,
        "opencode-go" | "opencode-zen" | "kilocode" | "minimax-code" | "minimax-code-global"
    )
}

pub(super) fn eligible(a: &Value, now: i64) -> bool {
    if a["isActive"] != true
        || (a["provider"] != "ollama-local"
            && !text(&a["provider"]).is_some_and(public_catalog)
            && token(a).is_none())
        || matches!(
            text(&a["testStatus"]),
            Some("error" | "expired" | "failed" | "invalid")
        )
    {
        return false;
    }
    if text(&a["apiKey"]).is_none()
        && text(&a["refreshToken"]).is_none()
        && ["expiresAt", "tokenExpiresAt"]
            .iter()
            .map(|k| &a[*k])
            .find(|v| !v.is_null() && *v != "")
            .is_some_and(|v| time(v).is_none_or(|t| t <= now))
    {
        return false;
    }
    !a.as_object().into_iter().flatten().any(|(k, v)| {
        (k == "rateLimitedUntil" || k.starts_with("modelLock_"))
            && !v.is_null()
            && time(v).is_none_or(|t| t > now)
    })
}

async fn proxy(pool: &SqlitePool, extra: &Value, direct: bool) -> Result<Option<String>, Problem> {
    fn plain_url(value: &Value) -> Result<Option<String>, Problem> {
        text(value).filter(|url| !url.contains(char::is_control))
            .map(|url| Some(url.to_owned())).ok_or(UNAVAILABLE)
    }
    if !extra.is_null() && !extra.is_object()
        || direct && extra["strictProxy"] == true
        || text(&extra["vercelRelayUrl"]).is_some()
        || (!extra["proxyPoolIds"].is_null()
            && !extra["proxyPoolIds"].as_array().is_some_and(Vec::is_empty))
    {
        return Err(UNAVAILABLE);
    }
    let mut pool_id = None;
    for field in ["proxyPoolId", "connectionProxyPoolId"] {
        if extra[field].is_null() { continue; }
        let id = extra[field].as_str().ok_or(UNAVAILABLE)?.trim();
        if matches!(id, "" | "__none__") { continue; }
        if pool_id.is_some_and(|previous| previous != id) { return Err(UNAVAILABLE); }
        pool_id = Some(id);
    }
    if let Some(id) = pool_id {
        let raw: String =
            sqlx::query_scalar("SELECT data FROM proxyPools WHERE id=? AND isActive=1")
                .bind(id)
                .fetch_one(pool)
                .await
                .map_err(|_| UNAVAILABLE)?;
        let p: Value = serde_json::from_str(&raw).map_err(|_| UNAVAILABLE)?;
        if direct && p["strictProxy"] == true {
            return Err(STRICT_PROXY);
        }
        if let Some(kind @ ("vercel" | "cloudflare" | "deno" | "netlify")) = text(&p["type"]) {
            if direct || !matches!(extra["connectionProxyEnabled"], Value::Null | Value::Bool(false)) {
                return Err(UNAVAILABLE);
            }
            return crate::open_sse::lib::relay_route(kind, text(&p["proxyUrl"]).ok_or(UNAVAILABLE)?)
                .map(Some).map_err(|_| UNAVAILABLE);
        }
        return plain_url(&p["proxyUrl"]);
    }
    if !matches!(
        extra["connectionProxyEnabled"],
        Value::Null | Value::Bool(false)
    ) {
        return plain_url(&extra["connectionProxyUrl"]);
    }
    if extra["strictProxy"] == true {
        return Err(UNAVAILABLE);
    }
    let cfg = db::get_settings(pool).await.map_err(|_| UNAVAILABLE)?;
    if !matches!(
        cfg["outboundProxyEnabled"],
        Value::Null | Value::Bool(false)
    ) {
        return plain_url(&cfg["outboundProxyUrl"]);
    }
    Ok(None)
}

fn cline_auth(
    req: reqwest::RequestBuilder,
    secret: &str,
    api_key: bool,
) -> reqwest::RequestBuilder {
    let req = req
        .timeout(CLINE_TIMEOUT)
        .header("accept", "application/json");
    if api_key {
        return req.bearer_auth(secret);
    }
    let token = secret.trim();
    let base64url = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    let jwt = token
        .strip_prefix("eyJ")
        .and_then(|s| s.split_once('.'))
        .is_some_and(|(h, body)| {
            !h.is_empty() && h.bytes().all(base64url) && body.bytes().next().is_some_and(base64url)
        });
    let req = if jwt {
        req.bearer_auth(format!("workos:{token}"))
    } else {
        req.bearer_auth(token)
    };
    let version = env!("CARGO_PKG_VERSION");
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    req.header("http-referer", "https://cline.bot")
        .header("x-title", "Cline")
        .header("user-agent", format!("9Router/{version}"))
        .header("x-platform", platform)
        .header("x-platform-version", "unknown")
        .header("x-client-type", "9router")
        .header("x-client-version", version)
        .header("x-core-version", version)
        .header("x-is-multiroot", "false")
}

fn catalog_method(key: &str) -> reqwest::Method {
    match key {
        "antigravity" | "gemini-cli" => reqwest::Method::POST,
        _ => reqwest::Method::GET,
    }
}

fn request(
    http: &reqwest::Client,
    key: &str,
    a: &Value,
    url: Url,
    secret: &str,
) -> reqwest::RequestBuilder {
    catalog_request(http.request(catalog_method(key), url), key, a, secret)
}

fn catalog_request(
    req: reqwest::RequestBuilder,
    key: &str,
    a: &Value,
    secret: &str,
) -> reqwest::RequestBuilder {
    let extra = &a["providerSpecificData"];
    let api_key = text(&a["apiKey"]);
    if key == "commandcode" {
        return req
            .header("user-agent", "cli")
            .header("x-command-code-version", "1.96.1")
            .header("x-cli-environment", "production")
            .header("x-cli-surface", "cli")
            .header("x-taste-learning", "false");
    }
    if key == "grok-cli" {
        let mut req = req
            .bearer_auth(secret)
            .header("accept", "application/json")
            .header(
                "user-agent",
                format!("grok-shell/{GROK_VERSION} (linux; x86_64)"),
            )
            .header("x-xai-token-auth", "xai-grok-cli")
            .header("x-grok-client-version", GROK_VERSION)
            .header("x-grok-client-identifier", "grok-shell")
            .header("x-grok-client-mode", "headless");
        if let Some(email) = text(&extra["email"]) {
            req = req.header("x-email", email);
        }
        if let Some(id) = text(&extra["userId"]).or_else(|| text(&extra["principalId"])) {
            req = req.header("x-userid", id);
        }
        return req;
    }
    if key == "kimchi" {
        return req
            .bearer_auth(secret)
            .header("accept", "application/json")
            .header("user-agent", "kimchi/0.1.40");
    }
    if matches!(key, "cline" | "clinepass") {
        return cline_auth(req, secret, api_key.is_some());
    }
    if key == "kimi" && api_key.is_none() {
        let device = text(&extra["deviceId"])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("kimi-{}", chrono::Utc::now().timestamp_millis()));
        let os = match std::env::consts::OS {
            "macos" => "macOS",
            "linux" => "Linux",
            "windows" => "Windows",
            os => os,
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            arch => arch,
        };
        return req
            .bearer_auth(secret)
            .header("x-msh-platform", "9router")
            .header("x-msh-version", env!("CARGO_PKG_VERSION"))
            .header("x-msh-device-name", "unknown")
            .header("x-msh-device-model", format!("{os} {arch}"))
            .header("x-msh-device-id", device);
    }
    let mut req = if key == "antigravity" {
        req
            .json(&json!({}))
            .header(
                "user-agent",
                format!("antigravity/hub/{IDE_VERSION} darwin/arm64"),
            )
            .header("x-client-name", "antigravity")
            .header("x-client-version", IDE_VERSION)
    } else if key == "gemini-cli" {
        let mut body = json!({});
        if let Some(project) = text(&a["projectId"]).or_else(|| text(&extra["projectId"])) {
            body["project"] = json!(project);
        }
        req
            .json(&body)
            .header("user-agent", "google-api-nodejs-client/9.15.1")
            .header(
                "x-goog-api-client",
                "google-cloud-sdk vscode_cloudshelleditor/0.1",
            )
    } else {
        req.header("content-type", "application/json")
    };
    if key.starts_with("anthropic-compatible-") || matches!(key, "claude" | "anthropic") {
        req = req.header("anthropic-version", "2023-06-01");
    }
    if key == "anthropic" || key.starts_with("anthropic-compatible-") {
        req = req.header("x-api-key", secret);
    }
    match key {
        "anthropic" => req,
        key if public_catalog(key) => req,
        "kimi" if !kimi_platform(api_key) => req.header("x-api-key", secret),
        "gemini" => req.header("x-goog-api-key", secret),
        "claude" => req
            .bearer_auth(secret)
            .header("anthropic-beta", "oauth-2025-04-20"),
        "muse" => req.bearer_auth(secret).header("x-api-version", "1.0.0"),
        "codex" => {
            let req = req
                .bearer_auth(secret)
                .header("originator", "codex_cli_rs")
                .header("accept", "application/json");
            if let Some(id) = text(&extra["chatgptAccountId"]) {
                req.header("chatgpt-account-id", id)
            } else {
                req
            }
        }
        _ => req.bearer_auth(secret),
    }
}

async fn response_json(req: reqwest::RequestBuilder) -> Result<Value, Problem> {
    serde_json::from_slice(&response_bytes(req).await?).map_err(|_| UNAVAILABLE)
}

async fn response_bytes(req: reqwest::RequestBuilder) -> Result<Vec<u8>, Problem> {
    bounded(req.send().await.map_err(|_| UNAVAILABLE)?).await
}
async fn bounded(mut res: reqwest::Response) -> Result<Vec<u8>, Problem> {
    let status = res.status();
    if status.is_client_error() || status.is_server_error() {
        return Err((status, HTTP_ERROR));
    }
    if !status.is_success() || res.content_length().is_some_and(|n| n > LIMIT as u64) {
        return Err(UNAVAILABLE);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| UNAVAILABLE)? {
        if chunk.len() > LIMIT - bytes.len() {
            return Err(UNAVAILABLE);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn fetch(pool: &SqlitePool, key: &str, a: &mut Value) -> Result<Value, Problem> {
    if a["provider"] != key {
        return Err(CHANGED);
    }
    let extra = &a["providerSpecificData"];
    let secret = match key {
        "ollama-local" => Some(""),
        key if public_catalog(key) => Some(""),
        "cursor" => text(&a["accessToken"])
            .filter(|s| !s.starts_with("cursor-safe-storage:v1:"))
            .map(|s| s.split("::").nth(1).unwrap_or(s))
            .filter(|s| !s.trim().is_empty() && !s.starts_with("cursor-safe-storage:v1:")),
        "kiro" => Some(text(&a["accessToken"]).ok_or(KIRO_EMPTY)?),
        "grok-cli" => text(&a["accessToken"]),
        "minimax" => text(&a["apiKey"]),
        _ => token(a),
    }
    .ok_or(UNAVAILABLE)?;
    if key == "kimi" && secret.trim() != secret {
        return Err(INVALID);
    }
    if key == "cursor" && text(&extra["machineId"]).is_none() {
        return Err(UNAVAILABLE);
    }
    if matches!(key, "qoder" | "qoder-cn") {
        let proxy = proxy(pool, extra, false).await?;
        let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
        check_current(pool, a).await?;
        let response = crate::open_sse::executors::qoder_models(key, a, &policy).await.map_err(|_| UNAVAILABLE)?;
        let bytes = bounded(response).await?;
        let list: Vec<Value> = serde_json::from_slice(&bytes).map_err(|_| BAD_LIST)?;
        if list.len() > MAX_MODELS { return Err(BAD_LIST); }
        let items = list.iter().filter_map(|item| {
            let id = text(&item["key"])?;
            Some(json!({
                "id":id, "name":text(&item["display_name"]).unwrap_or(id),
                "contextLength":catalog_number(item, &["/max_input_tokens"]).unwrap_or(131_072),
                "maxOutputTokens":catalog_number(item, &["/max_output_tokens"]),
                "isVL":item["is_vl"] == true, "isReasoning":item["is_reasoning"] == true,
                "description":item["description"].as_str().unwrap_or_default()
            }))
        }).collect();
        let rows = normalize(key, Value::Array(items))?;
        if rows.is_empty() { return Err((StatusCode::OK, "Qoder returned no models; falling back to static catalog.")); }
        let seen: HashSet<_> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
        let routable: Vec<_> = ["smodel", "cmodel"].into_iter().filter(|id| !seen.contains(id))
            .chain(rows.iter().filter_map(|r| r["id"].as_str())).collect();
        let entry = json!({"models":rows, "routable":routable});
        if hosted::reflected(&entry, a) { return Err(UNAVAILABLE); }
        check_current(pool, a).await?;
        if self::proxy(pool, extra, false).await? != proxy { return Err(CHANGED); }
        return Ok(entry);
    }
    let (url, fixed) = endpoint(key, extra, text(&a["apiKey"]))?;
    let direct = matches!(
        key,
        "cline" | "clinepass" | "cursor" | "kiro" | "github" | "zed"
    );
    if direct && extra["strictProxy"] == true {
        return Err(STRICT_PROXY);
    }
    let proxy = proxy(pool, extra, direct).await?;
    let policy = NetworkPolicy {
        local_origin: (key == "ollama-local" && fixed).then_some(OLLAMA_ORIGIN),
        proxy: proxy.as_deref(),
        ..Default::default()
    };
    let relay = proxy.as_deref().is_some_and(crate::open_sse::lib::is_relay);
    let http = if relay {
        if !fixed || direct || key == "ollama-local" {
            return Err(UNAVAILABLE);
        }
        None
    } else {
        Some(client(&url, &policy, fixed).await.map_err(|_| UNAVAILABLE)?)
    };
    check_current(pool, a).await?;
    if matches!(key, "github" | "zed" | "codebuddy-cn" | "codebuddy-intl") {
        return hosted::resolve(pool, key, a, http.as_ref(), url, &policy).await;
    }
    let mut cursor_snapshot = None;
    let mut data = if key == "minimax" {
        minimax_models(pool, a, http.as_ref(), &policy, url, secret).await?
    } else if let Some(http) = http.as_ref() {
        match key {
            "ollama-local" => {
                response_json(http.get(url).header("content-type", "application/json")).await?
            }
            "kiro" => kiro_models(http, url, secret, a).await?,
            "cursor" => {
                let started = std::time::Instant::now();
                let req = cursor_catalog::request(http, secret, extra).ok_or(UNAVAILABLE)?;
                let bytes = response_bytes(req).await?;
                let machine = text(&extra["machineId"]).ok_or(UNAVAILABLE)?;
                let catalog = cursor_catalog::parse(&bytes, machine, secret).map_err(|_| BAD_LIST)?;
                cursor_snapshot = Some(cursor_catalog::Catalog::new(machine, secret, started, &catalog));
                Value::Array(catalog.into_iter().map(|m| json!({"id":m.id,"name":m.name})).collect())
            }
            _ => response_json(request(http, key, a, url, secret)).await?,
        }
    } else {
        let req = crate::open_sse::lib::provider_request(catalog_method(key), &url, &policy, fixed)
            .await.map_err(|_| UNAVAILABLE)?;
        check_current(pool, a).await?;
        if crate::lib::oauth::RefreshError::saved_proxy(pool, a, key).await.map_err(|_| UNAVAILABLE)? != proxy {
            return Err(CHANGED);
        }
        response_json(catalog_request(req, key, a, secret)).await?
    };
    if key == "cline" {
        let list = if data.is_array() {
            &mut data
        } else {
            data.get_mut("data").ok_or(BAD_LIST)?
        };
        let list = list.as_array_mut().ok_or(BAD_LIST)?;
        merge_cline_catalog(list)?;
        // The optional feed is public and never receives account headers.
        let feed = http.as_ref().ok_or(UNAVAILABLE)?
            .get(CLINE_FREE)
            .timeout(CLINE_TIMEOUT)
            .header("accept", "application/json");
        if let Ok(free) = response_json(feed).await {
            if let Some(items) = free["free"]
                .as_array()
                .filter(|v| v.len() + list.len() <= MAX_MODELS)
            {
                list.extend_from_slice(items);
            }
        }
    }
    if matches!(key, "kimchi" | "grok-cli" | "commandcode") {
        data = live_rows(key, &data)?;
    }
    let rows = normalize(key, data)?;
    let protected = [
        (!secret.is_empty()).then_some(secret),
        text(&a["apiKey"]),
        text(&a["accessToken"]),
        text(&a["refreshToken"]),
    ];
    if rows
        .iter()
        .any(|row| protected.iter().flatten().any(|s| reflects_secret(row, s)))
    {
        return Err(UNAVAILABLE);
    }
    check_current(pool, a).await?;
    if self::proxy(pool, extra, direct).await? != proxy { return Err(CHANGED); }
    if let Some(snapshot) = cursor_snapshot {
        snapshot.publish();
    }
    Ok(json!({"models":rows}))
}

async fn kiro_models(
    http: &reqwest::Client,
    url: Url,
    secret: &str,
    account: &Value,
) -> Result<Value, Problem> {
    const VARIANTS: [(&str, &str, bool, bool); 4] = [
        ("", "", false, false),
        ("-thinking", " (Thinking)", true, false),
        ("-agentic", " (Agentic)", false, true),
        ("-thinking-agentic", " (Thinking + Agentic)", true, true),
    ];
    let extra = &account["providerSpecificData"];
    if extra["authMethod"] == "builder-id" || extra["provider"] == "Builder ID" {
        crate::lib::oauth::Sessions::verify_kiro_builder(account).map_err(|_| KIRO_EMPTY)?;
    }
    let seed = text(&extra["clientId"])
        .or_else(|| text(&account["refreshToken"]))
        .or_else(|| text(&extra["profileArn"]))
        .unwrap_or(secret);
    let machine: String = ring::digest::digest(&SHA256, seed.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let identity = format!("KiroIDE-{KIRO_IDE}-{machine}");
    let agent = format!(
        "aws-sdk-js/{KIRO_SDK} ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererruntime#{KIRO_SDK} m/N,E {identity}"
    );
    let req = http
        .get(url)
        .timeout(KIRO_TIMEOUT)
        .bearer_auth(secret)
        .header("user-agent", agent)
        .header(
            "x-amz-user-agent",
            format!("aws-sdk-js/{KIRO_SDK} {identity}"),
        )
        .header("x-amzn-kiro-agent-mode", "vibe")
        .header("x-amzn-codewhisperer-optout", "true")
        .header("amz-sdk-request", "attempt=1; max=1")
        .header("amz-sdk-invocation-id", uuid::Uuid::new_v4().to_string())
        .header("accept", "application/json");
    let req = match text(&extra["authMethod"]) {
        Some("api_key") => req.header("TokenType", "API_KEY"),
        Some("external_idp") => req.header("TokenType", "EXTERNAL_IDP"),
        _ => req,
    };
    let data = response_json(req).await?;
    let mut rows = Vec::new();
    for model in data["models"].as_array().ok_or(KIRO_EMPTY)? {
        let Some(upstream) = text(&model["modelId"]).or_else(|| text(&model["id"])) else {
            continue;
        };
        if excluded(model) || upstream.chars().any(char::is_control) {
            continue;
        }
        let id = upstream.strip_suffix("-agentic").unwrap_or(upstream);
        let id = id.strip_suffix("-thinking").unwrap_or(id);
        if id.trim().is_empty() {
            continue;
        }
        let rate = model["rateMultiplier"]
            .as_f64()
            .or_else(|| text(&model["rateMultiplier"])?.trim().parse().ok())
            .filter(|n| n.is_finite())
            .unwrap_or(1.0);
        let name = text(&model["modelName"]).unwrap_or(upstream).trim();
        let mut display = format!("Kiro {name}");
        if rate > 0.0 && (rate - 1.0).abs() >= 1e-9 {
            display.push_str(&format!(" ({rate:.1}x credit)"));
        }
        let context = catalog_number(model, &["/tokenLimits/maxInputTokens"]).unwrap_or(200_000);
        for (suffix, label, thinking, agentic) in VARIANTS {
            if agentic && id == "auto" {
                continue;
            }
            if rows.len() >= MAX_MODELS {
                return Err(BAD_LIST);
            }
            rows.push(json!({
                "id":format!("{id}{suffix}"), "name":format!("{display}{label}"),
                "contextLength":context, "rateMultiplier":rate, "upstreamModelId":upstream,
                "description":text(&model["description"]).unwrap_or_default(),
                "capabilities":{"thinking":thinking,"agentic":agentic}
            }));
        }
    }
    Ok(Value::Array(rows))
}

async fn catalog_get(http: Option<&reqwest::Client>, policy: &NetworkPolicy<'_>, url: &Url) -> Result<reqwest::RequestBuilder, Problem> {
    if let Some(client) = http { return Ok(client.get(url.clone())); }
    if !policy.proxy.is_some_and(crate::open_sse::lib::is_relay) { return Err(UNAVAILABLE); }
    crate::open_sse::lib::provider_request(reqwest::Method::GET, url, policy, true).await.map_err(|_| UNAVAILABLE)
}

async fn check_catalog_route(pool: &SqlitePool, a: &Value, key: &str, policy: &NetworkPolicy<'_>) -> Result<(), Problem> {
    check_current(pool, a).await?;
    if policy.proxy.is_some_and(crate::open_sse::lib::is_relay)
        && crate::lib::oauth::RefreshError::saved_proxy(pool, a, key).await.map_err(|_| UNAVAILABLE)?.as_deref() != policy.proxy {
        return Err(CHANGED);
    }
    Ok(())
}

async fn minimax_models(pool: &SqlitePool, a: &Value, http: Option<&reqwest::Client>, policy: &NetworkPolicy<'_>, url: Url, secret: &str) -> Result<Value, Problem> {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    type Names = Vec<(String, String)>;
    type Cache = Mutex<Vec<(Vec<u8>, [Names; 2])>>;
    static CACHE: LazyLock<Cache> = LazyLock::new(|| Mutex::new(Vec::new()));
    const MAX_ACCOUNTS: usize = 128;
    let mut alternate = url.clone();
    alternate.set_path("/anthropic/v1/models");
    let (primary, secondary) = tokio::try_join!(catalog_get(http, policy, &url), catalog_get(http, policy, &alternate))?;
    check_catalog_route(pool, a, "minimax", policy).await?;
    let (openai, anthropic) = tokio::join!(
        response_json(primary.bearer_auth(secret).timeout(MINIMAX_TIMEOUT)),
        response_json(
            secondary
                .header("x-api-key", secret)
                .header("anthropic-version", "2023-06-01")
                .timeout(MINIMAX_TIMEOUT)
        )
    );
    let read = |response: Result<Value, Problem>| -> Option<Names> {
        let data = response.ok()?;
        let rows = data["data"].as_array().filter(|r| r.len() <= MAX_MODELS)?;
        let names: Names = rows
            .iter()
            .filter_map(|m| {
                let id = text(&m["id"])?.trim();
                let name = text(&m["display_name"]).unwrap_or_default();
                (!id.is_empty() && !excluded(m) && !id.contains(secret) && !name.contains(secret))
                    .then(|| (id.to_owned(), name.to_owned()))
            })
            .collect();
        (!names.is_empty()).then_some(names)
    };
    check_catalog_route(pool, a, "minimax", policy).await?;
    let live = [read(openai), read(anthropic)];
    if live.iter().all(Option::is_none) {
        return Err(UNAVAILABLE);
    }
    let fingerprint = ring::digest::digest(&ring::digest::SHA256, secret.as_bytes());
    let mut cache = CACHE.lock().map_err(|_| UNAVAILABLE)?;
    let index = cache
        .iter()
        .position(|(k, _)| k.as_slice() == fingerprint.as_ref());
    let mut lists = index.map(|i| cache.remove(i).1).unwrap_or_default();
    for (list, update) in lists.iter_mut().zip(live) {
        if let Some(new) = update {
            *list = new;
        }
    }
    let mut names = HashMap::<String, String>::new();
    let mut ids = Vec::new();
    for model in providers::models("minimax").unwrap_or_default() {
        ids.push(model.id.to_owned());
        names.insert(model.id.to_owned(), model.name.to_owned());
    }
    for (id, name) in lists.iter().flatten() {
        let display = names.entry(id.clone()).or_insert_with(|| {
            ids.push(id.clone());
            id.clone()
        });
        if !name.is_empty() && name != id {
            display.clone_from(name);
        }
    }
    if ids.len() > MAX_MODELS {
        return Err(BAD_LIST);
    }
    if cache.len() >= MAX_ACCOUNTS {
        cache.remove(0);
    }
    cache.push((fingerprint.as_ref().to_vec(), lists));
    drop(cache);
    Ok(Value::Array(
        ids.into_iter()
            .map(|id| json!({"id":id,"name":names[&id]}))
            .collect(),
    ))
}

fn merge_cline_catalog(rows: &mut Vec<Value>) -> Result<(), Problem> {
    if rows.len() > MAX_MODELS {
        return Err(UNAVAILABLE);
    }
    // The last primary entry wins without changing order; free entries only fill gaps.
    let mut positions = std::collections::HashMap::<String, usize>::new();
    let mut primary = Vec::new();
    for row in rows.drain(..) {
        let Some(id) = text(&row["id"]).filter(|id| !id.trim().is_empty()) else {
            continue;
        };
        if let Some(&index) = positions.get(id) {
            primary[index] = row;
        } else {
            positions.insert(id.to_owned(), primary.len());
            primary.push(row);
        }
    }
    *rows = primary;
    Ok(())
}

fn reflects_secret(value: &Value, secret: &str) -> bool {
    match value {
        Value::String(s) => s.contains(secret),
        Value::Array(items) => items.iter().any(|v| reflects_secret(v, secret)),
        Value::Object(fields) => fields.values().any(|v| reflects_secret(v, secret)),
        _ => false,
    }
}

fn non_chat_kind(id: &str) -> Option<&'static str> {
    if id.contains("embed") {
        return Some("embedding");
    }
    if id.starts_with("whisper") || id.starts_with("gpt-") && id.contains("-transcribe") {
        return Some("stt");
    }
    if id.starts_with("tts-") || id.starts_with("gpt-") && id.contains("-tts") {
        return Some("tts");
    }
    if ["gpt-image", "dall-e", "imagen-", "flux-"]
        .iter()
        .any(|s| id.starts_with(*s))
        || id.ends_with("-image")
        || id.ends_with("-image-preview")
    {
        return Some("image");
    }
    None
}

fn excluded(row: &Value) -> bool {
    row["visibility"] == "hide"
        || match &row["isInternal"] {
            Value::Null | Value::Bool(false) => false,
            Value::Number(n) => n.as_f64() != Some(0.0),
            Value::String(s) => !s.is_empty(),
            _ => true,
        }
        || ["hidden", "disabled", "isDisabled"]
            .iter()
            .any(|k| !matches!(row[*k], Value::Null | Value::Bool(false)))
}

pub(super) fn static_fallback(key: &str) -> Option<Value> {
    let label = match key {
        "cline" => "Cline",
        "clinepass" => "ClinePass",
        "commandcode" => "CommandCode",
        "minimax" => "MiniMax",
        "kimchi" => "Kimchi",
        "cursor" => "Cursor",
        "grok-cli" => "Grok CLI",
        "qoder" | "qoder-cn" => "Qoder",
        _ => return None,
    };
    let warning = if key == "grok-cli" {
        format!("{label} returned no live models.")
    } else {
        format!("{label} returned no live models; falling back to static catalog.")
    };
    let rows = providers::models(key)?
        .iter()
        .map(|m| json!({"id":m.id,"name":m.name}))
        .collect();
    let models = normalize(key, Value::Array(rows)).ok()?;
    (!models.is_empty()).then(|| json!({"models":models,"warning":warning}))
}

fn catalog_number(row: &Value, fields: &[&str]) -> Option<u64> {
    fields.iter().find_map(|field| {
        let v = row.pointer(field)?;
        v.as_u64()
            .or_else(|| v.as_str()?.trim().parse().ok())
            .filter(|n| *n > 0)
    })
}

fn live_rows(key: &str, data: &Value) -> Result<Value, Problem> {
    let list = match key {
        "commandcode" => &data["data"],
        "kimchi" => &data["models"],
        _ if data.is_array() => data,
        _ => [&data["data"], &data["models"], &data["results"]]
            .into_iter()
            .find(|v| !v.is_null())
            .ok_or(BAD_LIST)?,
    };
    let entries: Vec<_> = match list {
        Value::Array(rows) if rows.len() <= MAX_MODELS => rows.iter().map(|v| (None, v)).collect(),
        Value::Object(map) if key == "grok-cli" && map.len() <= MAX_MODELS => {
            map.iter().map(|(k, v)| (Some(k.as_str()), v)).collect()
        }
        _ => return Err(BAD_LIST),
    };
    let mut out = Vec::new();
    for (fallback, row) in entries {
        if excluded(row) {
            continue;
        }
        if key == "commandcode" {
            let Some(id) = text(&row["id"]) else { continue };
            let display = &row["display"];
            out.push(json!({
                "id":id,"name":text(&display["label"]).or_else(|| text(&row["name"])).unwrap_or(id),
                "description":display["description"],"contextLength":row["context_length"],
                "maxOutputTokens":row["maxOutputTokens"],
                "isVL":row["inputModalities"].as_array().is_some_and(|v| v.iter().any(|m| m == "image")),
                "isReasoning":row["reasoningEfforts"].as_array().is_some_and(|v| !v.is_empty())
            }));
            continue;
        }
        let kimchi = key == "kimchi";
        let id = if kimchi {
            text(&row["slug"])
                .or_else(|| text(&row["id"]))
                .or_else(|| text(&row["model"]))
        } else if row.is_object() {
            ["id", "model_id", "modelId", "model", "slug"]
                .iter()
                .find_map(|k| text(&row[*k]))
                .or(fallback)
        } else {
            text(row)
        };
        let Some(id) = id
            .or_else(|| text(&row["name"]))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let mut model = if row.is_object() {
            row.clone()
        } else {
            json!({})
        };
        model["id"] = json!(id);
        let (context, output) = if kimchi {
            let vision = row["input_modalities"]
                .as_array()
                .is_some_and(|v| v.iter().any(|m| m == "image"));
            let reasoning = row["reasoning"] == true;
            let provider = text(&row["provider"]).unwrap_or_default();
            let ctx = catalog_number(
                row,
                &[
                    "/limits/context_window",
                    "/contextLength",
                    "/context_length",
                ],
            );
            let max = catalog_number(
                row,
                &[
                    "/limits/max_output_tokens",
                    "/maxOutputTokens",
                    "/max_output_tokens",
                ],
            );
            let mut caps = json!({"vision":vision,"reasoning":reasoning});
            if let Some(n) = ctx {
                caps["contextWindow"] = json!(n);
            }
            if let Some(n) = max {
                caps["maxOutput"] = json!(n);
            }
            if !provider.is_empty() {
                caps["upstreamProvider"] = json!(provider);
            }
            model["provider"] = json!(provider);
            model["capabilities"] = caps;
            model["kind"] = json!(if vision { "imageToText" } else { "llm" });
            model["isVL"] = json!(vision);
            model["isReasoning"] = json!(reasoning);
            (ctx, max)
        } else {
            let build = id == "grok-build";
            (
                catalog_number(
                    row,
                    &[
                        "/context_length",
                        "/contextLength",
                        "/context_window",
                        "/contextWindow",
                    ],
                )
                .or(build.then_some(500_000)),
                catalog_number(row, &["/max_output_tokens", "/maxOutputTokens"])
                    .or(build.then_some(64_000)),
            )
        };
        model["contextLength"] = json!(context);
        model["maxOutputTokens"] = json!(output);
        out.push(model);
    }
    Ok(Value::Array(out))
}

fn normalize(key: &str, mut data: Value) -> Result<Vec<Value>, Problem> {
    if matches!(key, "minimax-code" | "minimax-code-global") {
        let env = [&data["data"], &data["models"], &data]
            .into_iter()
            .find(|v| !v.is_null())
            .ok_or(BAD_LIST)?;
        let env = if env.is_array() { &env[0] } else { env };
        let provider = env["providers"]
            .as_array()
            .ok_or(BAD_LIST)?
            .iter()
            .find(|p| p["providerId"] == "minimax")
            .ok_or(BAD_LIST)?;
        let models = provider["config"]["models"].as_object().ok_or(BAD_LIST)?;
        if models.len() > MAX_MODELS {
            return Err(UNAVAILABLE);
        }
        let mut list = Vec::new();
        for (id, m) in models {
            if !m.is_object() || excluded(m) {
                continue;
            }
            let limit = &m["limit"]["context"];
            let context = limit.as_u64().or_else(|| text(limit)?.parse::<u64>().ok());
            list.push(
                json!({"id":id,"name":text(&m["name"]).unwrap_or(id),"contextLength":context}),
            );
        }
        list.sort_by_key(|m| std::cmp::Reverse(m["contextLength"].as_u64().unwrap_or(0)));
        data = Value::Array(list);
    }
    if key == "gemini-cli" && !data["models"].is_object() {
        let Some(rows) = data["models"].as_array() else {
            return Ok(Vec::new());
        };
        if rows.len() > MAX_MODELS {
            return Err(UNAVAILABLE);
        }
        data = Value::Array(rows.iter().filter_map(|row| {
            let id = text(&row["id"]).or_else(|| text(&row["model"]))
                .or_else(|| text(&row["name"]))?;
            if excluded(row) || id.contains("-disabled") || id.starts_with("tab_") {
                return None;
            }
            let name = text(&row["displayName"]).or_else(|| text(&row["name"])).unwrap_or(id);
            Some(json!({"id":id,"name":name}))
        }).collect());
    }
    if key == "antigravity" && !data["models"].is_object() {
        return Err(BAD_LIST);
    }
    if matches!(key, "gemini-cli" | "antigravity") && data["models"].is_object() {
        let mut list = Vec::new();
        for (id, m) in data["models"].as_object().unwrap() {
            if !excluded(m) && !id.contains("-disabled") && !id.starts_with("tab_") {
                if key == "antigravity" {
                    list.push(json!({"id":id,"name":text(&m["displayName"]).unwrap_or(id),
                        "contextLength":m["maxTokens"],"maxOutputTokens":m["maxOutputTokens"],
                        "isVL":m["supportsImages"] == true,"isReasoning":m["supportsThinking"] == true}));
                } else {
                    list.push(json!({"id":id,"name":text(&m["displayName"]).or_else(||text(&m["name"])).unwrap_or(id)}));
                }
            }
        }
        data = Value::Array(list);
    }
    if matches!(key, "api-airforce" | "clinepass" | "cline") {
        let raw = data
            .as_array()
            .or_else(|| data["data"].as_array())
            .or_else(|| {
                if key != "api-airforce" {
                    return None;
                }
                data["models"]
                    .as_array()
                    .or_else(|| data["results"].as_array())
            })
            .ok_or(BAD_LIST)?;
        if raw.len() > MAX_MODELS {
            return Err(UNAVAILABLE);
        }
        let mut list = Vec::new();
        for m in raw {
            let Some(id) = text(&m["id"]) else {
                continue;
            };
            if excluded(m) || (key == "clinepass" && !id.starts_with("cline-pass/")) {
                continue;
            }
            let mut item = json!({"id":id, "name":text(&m["name"]).unwrap_or(id)});
            if key == "api-airforce" {
                if (m["tier"] != "free" && !id.ends_with(":free"))
                    || m["supports_chat"] != true
                    || !m["media_type"].is_null()
                        && !matches!(m["media_type"].as_str(), Some("" | "chat" | "text"))
                {
                    continue;
                }
                item["contextLength"] = m["context_length"].clone();
            }
            list.push(item);
        }
        if key == "api-airforce" {
            list.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        }
        data = Value::Array(list);
    }
    let rows = data
        .as_array()
        .or_else(|| data["data"].as_array())
        .or_else(|| data["models"].as_array())
        .or_else(|| data["results"].as_array())
        .ok_or((StatusCode::BAD_GATEWAY, "Invalid models response"))?;
    let owner = providers::lookup(key);
    let known = providers::models(key).unwrap_or_default();
    let mut seen = HashSet::new();
    let prefs = Preferences::default();
    let mut out = Vec::new();
    if rows.len() > MAX_MODELS {
        return Err(UNAVAILABLE);
    }
    for row in rows {
        let Some(raw) = row.as_str().or_else(|| {
            ["id", "slug", "model", "name"]
                .iter()
                .map(|k| &row[*k])
                .find(|value| !value.is_null())?.as_str()
        }) else {
            continue;
        };
        let mut id = raw.trim();
        if excluded(row) {
            continue;
        }
        if key == "gemini" {
            if row["supportedGenerationMethods"]
                .as_array()
                .is_some_and(|a| !a.iter().any(|v| v == "generateContent"))
            {
                continue;
            }
            id = id.strip_prefix("models/").unwrap_or(id);
        }
        if id.is_empty() || id.chars().any(char::is_control) || seen.contains(id) {
            continue;
        }
        let original = known.iter().find(|m| m.id == id);
        let lower = id.to_ascii_lowercase();
        let declared = text(&row["kind"]).or_else(|| text(&row["type"]))
            .filter(|kind| matches!(*kind, "image" | "embedding" | "stt" | "tts" | "video" | "systemone" | "imageToText"));
        let kind = original.map(|m| m.kind).filter(|k| !k.is_empty() && *k != "llm")
            .or(declared).or_else(|| non_chat_kind(&lower)).unwrap_or("llm");
        if original.is_none() && (["omni-moderation", "text-moderation", "sora-"]
            .iter().any(|s| lower.starts_with(*s)) || lower.starts_with("gpt-") && lower.contains("-realtime")) {
            continue;
        }
        if kind == "llm" && (matches!(row["type"].as_str(), Some("rerank" | "moderation" | "audio" | "realtime" | "fine-tuning"))
            || row["architecture"]["output_modalities"].as_array().is_some_and(|a| !a.iter().any(|v| v == "text"))) {
            continue;
        }
        let mut m = if row.is_object() {
            row.clone()
        } else {
            json!({})
        };
        m["id"] = json!(id);
        m["name"] = json!(
            ["display_name", "displayName", "name"]
                .iter()
                .find_map(|k| text(&row[*k]).filter(|name| !name.trim().is_empty()))
                .or_else(|| original.map(|v| v.name))
                .unwrap_or(id)
        );
        if kind != "llm" {
            m["kind"] = json!(kind);
        } else if let Some(fields) = m.as_object_mut() {
            fields.remove("kind");
            fields.remove("type");
        }
        if key == "nous" {
            m["upstreamModelId"] = json!(id);
        }
        let options = original.map(|v| &v.options);
        if text(&m["upstreamModelId"]).is_none() {
            if let Some(id) = original.map(|v| v.upstream).filter(|id| !id.is_empty()) {
                m["upstreamModelId"] = json!(id);
            }
        }
        if text(&m["quotaFamily"]).is_none() {
            if let Some(family) = options.and_then(|o| o.quota_family) {
                m["quotaFamily"] = json!(family);
            }
        }
        // CodeBuddy resolves missing capabilities by region, not shared registry aliases.
        let registry = original.filter(|_| !matches!(key, "codebuddy-cn" | "codebuddy-intl"));
        let caps = registry.and_then(|v| v.caps);
        let inferred = caps::infer(key, id);
        m["isVL"] = json!(
            row["isVL"]
                .as_bool()
                .or_else(|| row["supportsImages"].as_bool())
                .or_else(|| caps.map(|c| c.vision))
                .or_else(|| inferred["vision"].as_bool())
        );
        m["isReasoning"] = json!(
            ["isReasoning", "supportsThinking", "supportsReasoning"]
                .iter()
                .find_map(|k| row[*k].as_bool())
                .or_else(|| caps.map(|c| c.reasoning))
                .or_else(|| inferred["reasoning"].as_bool())
        );
        let number = |fields: &[&str]| {
            fields
                .iter()
                .find_map(|k| row.pointer(k)?.as_u64().filter(|n| *n > 0))
        };
        m["contextLength"] = json!(
            number(&[
                "/contextLength",
                "/context_length",
                "/context_window",
                "/maxInputTokens",
                "/limit/context",
                "/inputTokenLimit",
                "/top_provider/context_length"
            ])
            .or_else(|| registry
                .and_then(|v| v.options.context_length)
                .filter(|n| *n > 0)
                .map(u64::from))
            .or_else(|| caps.map(|c| u64::from(c.context_window)))
            .or_else(|| inferred["contextWindow"].as_u64())
        );
        m["maxOutputTokens"] = json!(
            number(&[
                "/maxOutputTokens",
                "/max_output_tokens",
                "/top_provider/max_completion_tokens",
                "/limit/output",
                "/outputTokenLimit"
            ])
            .or_else(|| options
                .and_then(|o| o.max_output_tokens)
                .filter(|n| *n > 0)
                .map(u64::from))
            .or_else(|| if key == "minimax" {
                caps.map(|c| u64::from(c.max_output))
                    .or_else(|| inferred["maxOutput"].as_u64())
            } else {
                None
            })
        );
        if matches!(key, "codebuddy-cn" | "codebuddy-intl") {
            m["thinking_levels"] = Value::Null;
            if m["isReasoning"] == true {
                let mut levels = row["thinking_levels"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(text)
                    .collect::<Vec<_>>();
                if levels.is_empty() {
                    levels = crate::ModelOps::declared_thinking_levels(
                        key,
                        id,
                        &json!({"reasoning": true}),
                    );
                }
                if row["thinkingCanDisable"] == false {
                    levels.retain(|level| *level != "none");
                }
                if !levels.is_empty() {
                    m["thinking_levels"] = json!(levels);
                }
            }
        } else if key == "commandcode" {
            let levels = crate::ModelOps::declared_thinking_levels(key, id, &Value::Null);
            if !levels.is_empty() {
                m["thinking_levels"] = json!(levels);
            }
        } else if let Some(levels) = original
            .map(|v| v.options.thinking_levels)
            .filter(|l| !l.is_empty())
        {
            m["thinking_levels"] = json!(levels);
        }
        if let Some(public) = project(key, owner, &prefs, &[m], false).pop() {
            seen.insert(id.to_owned());
            let review = key == "codex"
                && kind == "llm"
                && !id.ends_with("-review")
                && non_chat_kind(&lower).is_none();
            if review && seen.insert(format!("{id}-review")) {
                let mut variant = public.clone();
                variant["id"] = json!(format!("{id}-review"));
                variant["name"] = json!(format!("{} Review", text(&public["name"]).unwrap_or(id)));
                variant["upstreamModelId"] = json!(id);
                variant["quotaFamily"] = json!("review");
                out.push(public);
                out.push(variant);
            } else {
                out.push(public);
            }
        }
    }
    Ok(out)
}

// Round-robin updates these top-level counters without changing the account revision.
fn without_usage(mut row: Value) -> Value {
    if let Some(fields) = row.as_object_mut() {
        fields.remove("lastUsedAt");
        fields.remove("consecutiveUseCount");
    }
    row
}

// Only OAuth refresh may also change credential fields across the reload.
fn same_account(before: &Value, after: &Value) -> bool {
    if before["provider"] == "kiro" && crate::lib::oauth::RefreshError::committed_rotation(before, after) {
        return true;
    }
    let stable = |row: &Value| {
        let mut copy = without_usage(row.clone());
        if let Some(fields) = copy.as_object_mut() {
            for field in [
                "accessToken",
                "refreshToken",
                "idToken",
                "expiresIn",
                "expiresAt",
                "tokenExpiresAt",
                "lastRefreshAt",
                "updatedAt",
            ] {
                fields.remove(field);
            }
            if before["provider"] == "antigravity" {
                fields.remove("scope");
            }
            if matches!(
                before["provider"].as_str(),
                Some("antigravity" | "gemini-cli")
            ) && let Some(extra) = fields
                .get_mut("providerSpecificData")
                .and_then(Value::as_object_mut)
            {
                extra.remove("refreshExpiresAt");
                if before["provider"] == "antigravity" {
                    extra.remove("aicodeScopeGranted");
                }
            }
        }
        copy
    };
    stable(before) == stable(after)
}

async fn check_current(pool: &SqlitePool, a: &Value) -> Result<(), Problem> {
    let id = text(&a["id"]).ok_or(CHANGED)?;
    let current = db::get_provider_connection_by_id(pool, id)
        .await
        .map_err(|_| UNAVAILABLE)?
        .ok_or(CHANGED)?;
    if without_usage(current) != without_usage(a.clone())
        || !eligible(a, chrono::Utc::now().timestamp_millis())
    {
        return Err(CHANGED);
    }
    Ok(())
}

const CATALOG_QUERY: &str = "SELECT value FROM kv WHERE scope='providerModels' AND key=?";

// SQLite keeps fractional priorities as REAL; bind the original numeric storage class.
#[derive(Clone, Copy)]
enum PriorityArg {
    Integer(i64),
    Real(f64),
    Null,
}

impl PriorityArg {
    fn from_value(value: &Value) -> Self {
        if let Some(priority) = value.as_i64() {
            Self::Integer(priority)
        } else if let Some(priority) = value.as_f64() {
            Self::Real(priority)
        } else {
            Self::Null
        }
    }
}

impl sqlx::Type<sqlx::sqlite::Sqlite> for PriorityArg {
    fn type_info() -> sqlx::sqlite::SqliteTypeInfo {
        <i64 as sqlx::Type<sqlx::sqlite::Sqlite>>::type_info()
    }

    fn compatible(_: &sqlx::sqlite::SqliteTypeInfo) -> bool {
        true
    }
}

impl<'q> sqlx::Encode<'q, sqlx::sqlite::Sqlite> for PriorityArg {
    fn encode_by_ref(
        &self,
        args: &mut <sqlx::sqlite::Sqlite as sqlx::Database>::ArgumentBuffer<'q>,
    ) -> std::result::Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
        match self {
            Self::Integer(priority) => {
                args.push(sqlx::sqlite::SqliteArgumentValue::Int64(*priority));
                Ok(sqlx::encode::IsNull::No)
            }
            Self::Real(priority) => {
                args.push(sqlx::sqlite::SqliteArgumentValue::Double(*priority));
                Ok(sqlx::encode::IsNull::No)
            }
            Self::Null => Ok(sqlx::encode::IsNull::Yes),
        }
    }
}

async fn save_current(
    pool: &SqlitePool,
    key: &str,
    previous: Option<&str>,
    a: &Value,
    entry: &Value,
) -> Result<bool, sqlx::Error> {
    let id = text(&a["id"]).ok_or(sqlx::Error::RowNotFound)?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let data = sqlx::query_scalar::<_, String>("SELECT data FROM providerConnections WHERE provider=? AND id=? AND isActive=1 AND updatedAt=? AND authType=? AND createdAt=? AND name IS ? AND email IS ? AND priority IS ?")
        .bind(key).bind(id).bind(a["updatedAt"].as_str()).bind(a["authType"].as_str()).bind(a["createdAt"].as_str()).bind(a["name"].as_str()).bind(a["email"].as_str()).bind(PriorityArg::from_value(&a["priority"])).fetch_optional(&mut *tx).await?;
    let Some(fields) = data.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
        return Ok(false);
    };
    let mut expected = without_usage(a.clone());
    let Some(columns) = expected.as_object_mut() else {
        return Ok(false);
    };
    for key in [
        "id",
        "provider",
        "authType",
        "createdAt",
        "updatedAt",
        "name",
        "email",
        "priority",
        "isActive",
    ] {
        columns.remove(key);
    }
    if expected != without_usage(fields) || !eligible(a, chrono::Utc::now().timestamp_millis()) {
        return Ok(false);
    }
    // Compare the full snapshot under the write lock, even for same-millisecond refreshes.
    let current = sqlx::query_scalar::<_, String>(CATALOG_QUERY)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?;
    if current.as_deref() != previous {
        return Ok(false);
    }
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('providerModels',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .bind(key).bind(entry.to_string()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(true)
}

pub(super) async fn discover(
    pool: &SqlitePool,
    key: &str,
    a: &Value,
    shared: bool,
) -> Result<Result<Value, Problem>, sqlx::Error> {
    if !eligible(a, chrono::Utc::now().timestamp_millis())
        || (custom(key) && !text(&a["apiKey"]).is_some_and(|k| !k.trim().is_empty()))
    {
        return Ok(Err(if shared {
            NO_ACCOUNT
        } else {
            (StatusCode::UNAUTHORIZED, "No valid token found")
        }));
    }
    if super::sync::offline() {
        return Ok(Err(UNAVAILABLE));
    }
    if shared && !matches!(key, "qoder" | "qoder-cn") && destination(key, &Value::Null).is_err() {
        return Ok(Err(UNSUPPORTED));
    }
    let previous = if shared {
        sqlx::query_scalar::<_, String>(CATALOG_QUERY)
            .bind(key)
            .fetch_optional(pool)
            .await?
    } else {
        None
    };
    let mut updated = a.clone();
    let timeout = match key {
        "github" | "codebuddy-cn" | "codebuddy-intl" => Duration::from_secs(30),
        "kiro" => KIRO_TIMEOUT,
        "kimchi" => KIMCHI_TIMEOUT,
        _ => TIMEOUT,
    };
    let mut result = tokio::time::timeout(timeout, fetch(pool, key, &mut updated))
        .await
        .unwrap_or(Err(UNAVAILABLE));
    let unauthorized = result == Err((StatusCode::UNAUTHORIZED, HTTP_ERROR));
    let retry = match key {
        "kiro" => unauthorized && a["providerSpecificData"]["authMethod"] != "api_key",
        "grok-cli" => unauthorized || result == Err((StatusCode::FORBIDDEN, HTTP_ERROR)),
        "claude" | "codex" | "antigravity" | "gemini-cli" | "kimi" | "xai" => unauthorized,
        _ => false,
    };
    if retry
        && a["authType"] == "oauth"
        && text(&a["apiKey"]).is_none()
        && text(&a["refreshToken"]).is_some()
        && match proxy(pool, &a["providerSpecificData"], key == "kiro").await {
            Ok(None) => true,
            Ok(Some(_)) => crate::lib::oauth::RefreshError::supports_connection_refresh_proxy(a),
            Err(_) => false,
        }
    {
        use crate::lib::oauth::{RefreshError, check_and_refresh_token};
        if let Err(problem) = check_current(pool, a).await {
            return Ok(Err(problem));
        }
        match check_and_refresh_token(pool, a, true).await {
            Ok(true) => {
                let id = text(&a["id"]).ok_or(sqlx::Error::RowNotFound)?;
                let Some(next) = db::get_provider_connection_by_id(pool, id)
                    .await?
                    .filter(|v| {
                        same_account(a, v)
                            && time(&v["lastRefreshAt"]).is_some_and(|stamp| {
                                time(&a["lastRefreshAt"]).is_none_or(|old| stamp > old)
                            })
                            && eligible(v, chrono::Utc::now().timestamp_millis())
                    })
                else {
                    return Ok(Err(CHANGED));
                };
                if next["accessToken"] != a["accessToken"] {
                    updated = next;
                    result = tokio::time::timeout(timeout, fetch(pool, key, &mut updated))
                        .await
                        .unwrap_or(Err(UNAVAILABLE));
                }
            }
            Err(RefreshError::Conflict) => return Ok(Err(CHANGED)),
            Ok(false) | Err(_) => {}
        }
    }
    if let Ok(entry) = &result
        && updated != *a
    {
        if let Err(problem) = check_current(pool, &updated).await {
            return Ok(Err(problem));
        }
        if hosted::reflected(entry, a) {
            return Ok(Err(UNAVAILABLE));
        }
    }
    let a = &updated;
    let mut entry = match result {
        Err(e) if e == CHANGED || e == STRICT_PROXY => return Ok(Err(e)),
        Ok(v) if !shared => v,
        Ok(v) if !v["warning"].is_null() || v["unsaved"] == true => return Ok(Err(UNAVAILABLE)),
        Ok(v) if v["models"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| {
                !excluded(row) && text(&row["id"]).is_some_and(|id| {
                    !id.trim().is_empty() && !id.chars().any(char::is_control)
                })
            })
        }) => v,
        outcome => {
            return Ok(Err(match key {
                // The Kiro resolver treats rejected requests and empty catalogs alike.
                "kiro" if matches!(outcome, Err((_, HTTP_ERROR)))
                    || outcome == Err(UNAVAILABLE) || outcome == Err(KIRO_EMPTY) => KIRO_EMPTY,
                "kiro" if outcome.is_err() => (StatusCode::OK, "Failed to fetch Kiro models."),
                "kiro" => KIRO_EMPTY,
                "codebuddy-cn" | "codebuddy-intl" if outcome.is_err() => {
                    (StatusCode::OK, "Failed to fetch CodeBuddy models.")
                }
                "github" => (StatusCode::OK, "Copilot returned no models."),
                "zed" if outcome.is_err() => (StatusCode::OK, "Failed to fetch Zed models."),
                "zed" => (StatusCode::OK, "Zed returned no live models."),
                "codebuddy-cn" | "codebuddy-intl" => (
                    StatusCode::OK,
                    "CodeBuddy returned no models; falling back to static catalog.",
                ),
                _ => outcome
                    .err()
                    .unwrap_or((StatusCode::OK, "Provider returned no models.")),
            }));
        }
    };
    if !shared {
        return Ok(Ok(entry));
    }
    entry["provider"] = json!(key);
    entry["syncedAt"] = json!(chrono::Utc::now().timestamp_millis());
    if !crate::ModelOps::valid_catalog(key, &entry) {
        return Ok(Err(UNAVAILABLE));
    }
    let saved = save_current(pool, key, previous.as_deref(), a, &entry).await;
    match saved {
        Ok(false) => return Ok(Err(CHANGED)),
        Err(_) => {
            entry = json!({
                "models": entry["models"].take(),
                "unsaved": true,
                "warning": "Could not save models."
            });
        }
        _ => {}
    }
    Ok(Ok(entry))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rotation_with_same_timestamp_and_deletion_reject_pending_catalog() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        sqlx::query("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES('demo','openai','apikey',1,?,'same','same')").bind(json!({"apiKey":"first"}).to_string()).execute(&pool).await.unwrap();
        let old = db::get_provider_connection_by_id(&pool, "demo")
            .await
            .unwrap()
            .unwrap();
        let entry = json!({"models":[{"id":"original"}]});
        assert!(
            save_current(&pool, "openai", None, &old, &entry)
                .await
                .unwrap()
        );
        let previous = entry.to_string();
        for query in [
            "UPDATE providerConnections SET data=json_object('apiKey','second')",
            "DELETE FROM providerConnections",
        ] {
            sqlx::query(query).execute(&pool).await.unwrap();
            assert_eq!(check_current(&pool, &old).await, Err(CHANGED));
            assert!(
                !save_current(&pool, "openai", Some(&previous), &old, &json!({}))
                    .await
                    .unwrap()
            );
            let saved: String = sqlx::query_scalar(
                "SELECT value FROM kv WHERE scope='providerModels' AND key='openai'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(saved, entry.to_string());
        }
    }

    #[tokio::test]
    async fn direct_catalog_rejects_strict_or_unresolved_proxy_before_lookup() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .connect_lazy("sqlite::memory:")
            .unwrap();
        for extra in [
            json!({"strictProxy":true,"connectionProxyEnabled":true,"connectionProxyUrl":"https://proxy.invalid"}),
            json!({"proxyPoolIds":["unknown"]}),
            json!({"proxyPoolIds":"invalid"}),
            json!({"connectionProxyEnabled":true}),
        ] {
            assert_eq!(proxy(&pool, &extra, true).await, Err(UNAVAILABLE));
        }
    }

    #[test]
    fn fixed_catalog_requests_keep_credentials_on_the_correct_endpoint() {
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let build = |key: &str, api: Option<&str>, region: &str| {
            let a = json!({"apiKey":api,"accessToken":"eyJx.test.sig","providerSpecificData":{
                "region":region,"baseUrl":"https://wrong.invalid","deviceId":"device","projectId":"omit"}});
            let (url, fixed) = endpoint(key, &a["providerSpecificData"], api).unwrap();
            assert!(fixed);
            request(&http, key, &a, url, token(&a).unwrap())
                .build()
                .unwrap()
        };
        for key in ["minimax-code", "minimax-code-global"] {
            let req = build(key, Some("private"), "cn");
            assert!(!req.headers().contains_key("authorization"));
            assert!(!req.headers().contains_key("x-api-key"));
        }
        for (region, expected) in [("cn", "cn"), ("ams", "ams"), ("other", "sgp")] {
            let req = build("xiaomi-tokenplan", Some("key"), region);
            assert_eq!(
                req.url().as_str(),
                format!("https://token-plan-{expected}.xiaomimimo.com/v1/models")
            );
        }
        let req = build("kimi", Some("sk-kimi-test"), "");
        assert_eq!(req.url().host_str(), Some("api.kimi.com"));
        assert_eq!(req.headers()["x-api-key"], "sk-kimi-test");
        assert!(!req.headers().contains_key("authorization"));
        let req = build("kimi", Some("platform"), "");
        assert_eq!(req.url().host_str(), Some("api.moonshot.ai"));
        assert_eq!(req.headers()["authorization"], "Bearer platform");
        let req = build("kimi", None, "");
        assert_eq!(req.url().host_str(), Some("api.kimi.com"));
        assert_eq!(req.headers()["x-msh-device-id"], "device");
        assert_eq!(
            build("cline", None, "").headers()["authorization"],
            "Bearer workos:eyJx.test.sig"
        );
        assert_eq!(
            build("clinepass", Some("eyJx.test.sig"), "").headers()["authorization"],
            "Bearer eyJx.test.sig"
        );
        let req = build("antigravity", None, "");
        assert_eq!(req.method(), reqwest::Method::POST);
        assert_eq!(req.body().unwrap().as_bytes().unwrap(), b"{}");
    }

    #[test]
    fn static_cline_catalog_uses_registry_and_preserves_pass_boundary() {
        for key in ["cline", "clinepass"] {
            let entry = static_fallback(key).unwrap();
            let rows = entry["models"].as_array().unwrap();
            let configured = providers::models(key).unwrap();
            assert_eq!(rows.len(), configured.len());
            for (row, model) in rows.iter().zip(configured) {
                assert_eq!(row["id"], model.id);
                assert_eq!(row["name"], model.name);
                assert!(key != "clinepass" || model.id.starts_with("cline-pass/"));
                if !model.options.thinking_levels.is_empty() {
                    assert_eq!(row["thinking_levels"], json!(model.options.thinking_levels));
                }
            }
            assert!(
                entry["warning"]
                    .as_str()
                    .unwrap()
                    .contains("static catalog")
            );
            assert!(entry.get("syncedAt").is_none());
        }
        assert!(static_fallback("openai").is_none());
    }

    #[test]
    fn minimax_output_limit_prefers_live_metadata() {
        let rows = normalize(
            "minimax",
            json!([{"id":"a"},{"id":"b","max_output_tokens":17}]),
        )
        .unwrap();
        assert_eq!(
            rows[0]["maxOutputTokens"],
            caps::infer("minimax", "a")["maxOutput"]
        );
        assert_eq!(rows[1]["maxOutputTokens"], 17);
    }

    #[test]
    fn primary_cline_duplicates_and_public_feed_keep_node_precedence() {
        let mut rows = vec![
            json!({"id":"a","name":"old"}),
            json!({"id":"b"}),
            json!({"id":"a","name":"new"}),
        ];
        merge_cline_catalog(&mut rows).unwrap();
        rows.push(json!({"id":"a","name":"free"}));
        rows.push(json!({"id":"cline-free/c"}));
        let models = normalize("cline", Value::Array(rows)).unwrap();
        assert_eq!(models.len(), 3);
        assert_eq!(models[0]["name"], "new");
        assert_eq!(models[1]["id"], "b");
        assert_eq!(models[2]["id"], "cline-free/c");
    }

    #[test]
    fn generic_catalog_skips_disabled_rows_and_blank_display_names() {
        let rows = json!([{"id":"a","disabled":true},{"id":"b","hidden":true},
            {"id":"c","isDisabled":true},{"id":"d","display_name":"  ","name":"Shown"}]);
        for key in ["kimi", "xiaomi-tokenplan"] {
            let models = normalize(key, rows.clone()).unwrap();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0]["name"], "Shown");
        }
    }

    #[test]
    fn specialized_catalog_filters_and_limits() {
        let data = json!({"data":[{"providers":[{"providerId":"minimax","config":{"models":{
            "small":{"limit":{"context":1024}},"big":{"limit":{"context":"8192"}},"hidden":{"disabled":true}
        }}}]}]});
        for key in ["minimax-code", "minimax-code-global"] {
            let list = normalize(key, data.clone()).unwrap();
            assert_eq!(list.len(), 2);
            assert_eq!(list[0]["id"], "big");
            assert_eq!(list[0]["contextLength"], 8192);
        }
        let rows = normalize("api-airforce", json!([{"id":"paid","supports_chat":true},
            {"id":"img:free","supports_chat":true,"media_type":"image"}, {"id":"a:free","supports_chat":true},
            {"id":"b","tier":"free","supports_chat":false}])).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "a:free");
        let rows = normalize(
            "clinepass",
            json!([{"id":"x"},{"id":"cline-pass/y"},{"name":"cline-pass/z"}]),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "cline-pass/y");
        let rows = normalize(
            "antigravity",
            json!({"models":{"tab_a":{},"b-disabled":{},"c":{"isInternal":true},
            "d":{"maxTokens":4096,"maxOutputTokens":128,"supportsThinking":true}}}),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["contextLength"], 4096);
        assert_eq!(rows[0]["isReasoning"], true);
        assert_eq!(rows[0]["isVL"], false);
    }

    #[test]
    fn destination_is_bound_to_provider() {
        let extra = json!({"baseUrl":"https://other.invalid/v1/messages/"});
        let (fixed, trusted) = destination("openai", &extra).unwrap();
        assert!(trusted);
        assert_eq!(fixed.as_str(), "https://api.openai.com/v1/models");
        let (custom, trusted) = destination("anthropic-compatible-1", &extra).unwrap();
        assert!(!trusted);
        assert_eq!(custom.as_str(), "https://other.invalid/v1/models");
        for root in [
            "http://localhost",
            "https://user@other.invalid",
            "https://other.invalid/?next=",
            "https://other.invalid/#fragment",
        ] {
            assert!(destination("openai-compatible-1", &json!({"baseUrl":root})).is_err());
        }
        assert!(destination("unknown", &extra).is_err());
    }

    #[test]
    fn discovery_filters_private_fields_and_prefixes_only_on_read() {
        let rows=normalize("nous",json!({"data":[{"id":"one","context_length":1000,"token":"private"},{"id":"one"},{"id":"hidden","disabled":true}]})).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "one");
        assert_eq!(rows[0]["contextLength"], 1000);
        assert!(rows[0].get("token").is_none());
        let public = project(
            "nous",
            providers::lookup("nous"),
            &Preferences::default(),
            &rows,
            true,
        );
        assert_eq!(public[0]["id"], "nous/one");
        assert!(normalize("openai", json!({"data":{}})).is_err());
    }

    #[test]
    fn upstream_fields_cannot_echo_credentials() {
        let rows = normalize(
            "openai-compatible-demo",
            json!({"data":[{"id":"one","supportedEffortLevels":["Bearer test-secret"]}]}),
        )
        .unwrap();
        assert!(reflects_secret(&rows[0], "test-secret"));
        assert!(!reflects_secret(&rows[0], "different-secret"));
    }

    #[test]
    fn codex_review_is_unique_and_gemini_internal_rows_are_omitted() {
        let models = normalize("codex", json!({"models":[{"slug":"chat"},{"slug":"chat-review"},{"slug":"off","visibility":"hide"}]})).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[1]["id"], "chat-review");
        assert_eq!(models[1]["upstreamModelId"], "chat");
        assert_eq!(models[1]["quotaFamily"], "review");
        let rows = normalize("gemini-cli", json!({"models":{"tab_test":{},"other-disabled":{},"one":{"hidden":true},"two":{"isInternal":true}}})).unwrap();
        assert!(rows.is_empty());
    }

    #[test]
    fn account_must_be_usable() {
        let a = json!({"isActive":true,"accessToken":"private"});
        assert!(eligible(&a, 10));
        for (field, value) in [
            ("testStatus", json!("error")),
            ("modelLock_one", json!(11)),
            ("rateLimitedUntil", json!(12)),
            ("expiresAt", json!(10)),
            ("isActive", json!(false)),
        ] {
            let mut blocked = a.clone();
            blocked[field] = value;
            assert!(!eligible(&blocked, 10));
        }
    }
}
