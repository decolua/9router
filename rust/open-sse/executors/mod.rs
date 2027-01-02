use crate::sse::thinking;
use crate::open_sse::utils::claude_cloaking;
mod antigravity;
pub(crate) use antigravity::AntigravityRefusal;
mod aws_eventstream;
mod azure;
pub(crate) use azure::destination as azure_destination;
mod base;
mod bedrock;
mod bedrock_signing;
mod bedrock_stream;
mod codebuddy;
mod codex;
pub(crate) use codex::responses_json_idle;
pub(crate) mod chatgpt_web;
mod commandcode;
mod cursor;
pub(crate) mod cursor_catalog;
pub(crate) use cursor::translate_cursor;
mod cursor_frames;
mod cursor_payload;
mod cursor_request;
mod cursor_stream;
mod deepseek_web;
mod default;
mod gemini_cli;
mod gemini_web;
mod gemini_long_decode;
mod google_ai_plan;

#[derive(Clone, Copy, Debug)]
pub(crate) struct GoogleAiPlanReset {
    pub(crate) resets_at_ms: i64,
}

mod github;
mod grok_cli;
mod grok_web;
pub(crate) use grok_cli::GrokRequest;
mod kimi;
mod kiro;
mod minimax_code;
mod muse_web;
pub(crate) mod mimo_account;
mod ollama;
mod qoder;
pub(crate) use qoder::models as qoder_models;
mod vertex;
mod zed;

pub(crate) use default::{OPENCODE_UA, forget_opencode_session};
pub(crate) use gemini_cli::retry_delay as gemini_cli_retry_delay;
pub(crate) use kiro::create_mode as kiro_create_mode;

pub use crate::open_sse::lib::{NetworkPolicy, TransportError};
use crate::open_sse::{providers::lookup, translator::RequestFormat};
use reqwest::{Response, Url};
use serde_json::Value;

// Only legacy connections need the type inferred from the provider ID.
pub(crate) fn is_openai_compatible_chat(provider: &str, data: &Value) -> bool {
    provider.starts_with("openai-compatible-") && match data["apiType"].as_str() {
        Some("chat") => true,
        Some("responses") => false,
        _ => !provider.contains("responses"),
    }
}

#[path = "../services/provider_overrides.rs"]
pub(crate) mod provider_overrides;

pub(crate) const GOOGLE_AI_PLAN: &str = "google-ai-plan";

// Preview only: discovery and balance permissions do not authorize chat traffic.
pub(crate) fn google_ai_plan_preview(model: &str, gemini: &Value) -> Option<(String, Value)> {
    let entry = lookup(GOOGLE_AI_PLAN)?;
    if entry.category != "oauth" || entry.format != "gemini" || !entry.alternates.is_empty()
        || !entry.models?.iter().any(|m| m.id == model && m.kind == "llm")
    {
        return None;
    }
    // A preview has no verified signature history.
    let body = crate::open_sse::translator::gemini_to_interactions_body(
        model, gemini, |_, _, _, _| false,
    );
    if body["input"].as_array()?.is_empty() {
        return None;
    }
    Some((format!("{}/interactions:createPerUserQuota", entry.endpoint), body))
}

pub async fn execute(
    provider: &str,
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let source = RequestFormat::detect_source(&body).unwrap_or(RequestFormat::OpenAi);
    let mut body = body;
    if lookup(provider).is_some_and(|entry| entry.id == cursor::ID) {
        translate_cursor(&mut body)?;
    }
    execute_with_settings(
        provider,
        source,
        model,
        body,
        stream,
        credentials,
        policy,
        &Value::Null,
        &mut GrokRequest::default(),
        None,
        None,
    )
    .await
}

// Only pass settings loaded by the router, never the client body or connection metadata.
pub(crate) async fn execute_with_settings(
    provider: &str,
    source: RequestFormat,
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    settings: &Value,
    grok: &mut GrokRequest,
    continued: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    reasoning: Option<thinking::Request>,
) -> Result<Response, TransportError> {
    const CHATGPT_PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
    let provider_entry = lookup(provider);
    if credentials["provider"].as_str().is_some_and(|id| matches!(id,"chatgpt-web"|"deepseek-web"|"gemini-web"|"grok-web"|"muse-web"))
        && !provider_entry.is_some_and(|entry| credentials["provider"] == entry.id)
    {
        return Err(TransportError::InvalidDestination);
    }
    if provider == "uc-web" && credentials["authType"] == "cookie" {
        return Err(TransportError::UnsupportedProvider);
    }
    if let Some(id @ (minimax_code::CN | minimax_code::GLOBAL)) = credentials["provider"].as_str()
        && !provider_entry.is_some_and(|entry| entry.id == id)
    {
        return Err(TransportError::InvalidDestination);
    }
    if credentials["provider"] == GOOGLE_AI_PLAN
        && !provider_entry.is_some_and(|entry| entry.id == GOOGLE_AI_PLAN)
    {
        return Err(TransportError::InvalidDestination);
    }
    if let Some(entry) = provider_entry {
        if matches!(entry.id, chatgpt_web::ID | gemini_web::ID | grok_web::ID | deepseek_web::ID | muse_web::ID)
            && (provider != entry.id || !crate::open_sse::providers::model_matches(entry.id, model, "llm"))
        {
            return Err(TransportError::InvalidRequest);
        }
        match entry.id {
            chatgpt_web::ID => {
                return chatgpt_web::execute(model, body, stream, credentials, policy).await;
            }
            gemini_web::ID => {
                return gemini_web::execute(model, body, stream, credentials, policy).await;
            }
            grok_web::ID => {
                return grok_web::execute(model, body, stream, credentials, policy).await;
            }
            deepseek_web::ID => {
                return deepseek_web::execute(model, body, stream, credentials, policy).await;
            }
            muse_web::ID => {
                return muse_web::execute(model, body, stream, credentials, policy).await;
            }
            "qoder" | "qoder-cn" => {
                return qoder::execute(entry.id, model, body, credentials, policy).await;
            }
            _ => (),
        }
    }
    let mut body = body;
    for path in ["/contents", "/request/contents"] {
        if let Some(turns) = body.pointer_mut(path).and_then(Value::as_array_mut) {
            thinking::clean_parts(turns);
        }
    }
    if provider_entry.is_some_and(|entry| entry.id == GOOGLE_AI_PLAN) {
        let prepared = prepare_history(reasoning, &mut body).await;
        let mut response = google_ai_plan::execute(model, &body, stream, credentials, policy).await?;
        if let Some(prepared) = prepared { prepared.attach(&mut response); }
        return Ok(response);
    }
    if provider_entry.is_some_and(|entry| entry.id == "chatgpt")
        && !credentials["providerSpecificData"]["scopes"]
            .as_array()
            .is_some_and(|scopes| scopes.iter().any(|scope| scope.as_str() == Some(CHATGPT_PLAN_SCOPE)))
    {
        let error = serde_json::json!({"error": {
            "message": "ChatGPT plan usage has not been authorized. Sign in again and allow plan usage.",
            "type": "permission_error",
            "code": "insufficient_quota"
        }});
        return http::Response::builder()
            .status(http::StatusCode::FORBIDDEN)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(error.to_string())
            .map(Response::from)
            .map_err(|_| TransportError::InvalidRequest);
    }
    if let Some(entry) = provider_entry
        && matches!(entry.id, ollama::CLOUD | ollama::LOCAL)
        && entry.format == "ollama"
    {
        return ollama::execute(entry, model, body, stream, credentials, policy, settings).await;
    }
    if lookup(provider).is_some_and(|entry| entry.id == commandcode::ID) {
        let cancel = tokio_util::sync::CancellationToken::new();
        let guard = cancel.clone().drop_guard();
        let result = commandcode::execute(model, body, credentials, policy, settings, cancel).await;
        // The converted body owns cancellation after the executor returns.
        let _ = guard.disarm();
        return result;
    }
    if lookup(provider).is_some_and(|entry| entry.id == cursor::ID) {
        return cursor::execute(model, body, stream, credentials, policy).await;
    }
    if lookup(provider).is_some_and(|entry| entry.id == zed::ID) {
        return zed::execute(model, body, stream, credentials, policy).await;
    }
    if lookup(provider).is_some_and(|entry| entry.id == kiro::ID) {
        return kiro::execute(model, body, credentials, policy).await;
    }
    if lookup(provider).is_some_and(|entry| entry.id == github::ID) {
        return github::execute(model, body, stream, credentials, policy, settings).await;
    }
    if lookup(provider).is_some_and(|entry| entry.id == antigravity::ID) {
        let prepared = prepare_history(reasoning, &mut body).await;
        let mut response = antigravity::execute(model, body, stream, credentials, policy, continued.cloned()).await?;
        if let Some(prepared) = prepared { prepared.attach(&mut response); }
        return Ok(response);
    }
    if let Some(entry) = provider_entry
        && matches!(entry.id, bedrock::ID | bedrock::XAI_ID)
    {
        let prepared = prepare_history(reasoning, &mut body).await;
        let mut response = bedrock::execute(entry.id, model, body, stream, credentials, policy).await?;
        if let Some(prepared) = prepared { prepared.attach(&mut response); }
        return Ok(response);
    }
    if let Some(entry) = provider_entry
        && matches!(entry.id, codebuddy::CN | codebuddy::INTL)
        && entry.format == "openai"
    {
        return codebuddy::execute(entry.id, source, model, body, credentials, policy, settings, grok).await;
    }
    let model = if provider == "gemini" {
        RequestFormat::direct_gemini_model(model)
    } else {
        model
    };
    let codex = provider_entry.is_some_and(|entry| entry.id == codex::ID);
    if codex && reasoning.is_some() {
        if !body.is_object() { return Err(TransportError::InvalidRequest); }
        let input = codex::filtered_input(&mut body)?;
        body["input"] = Value::Array(input);
    }
    let mut prepared = prepare_history(reasoning, &mut body).await;
    crate::open_sse::translator::add_default_thinking(&mut body, provider);
    if let Some(entry) = provider_entry
        && matches!(entry.id, vertex::ID | vertex::PARTNER_ID)
    {
        let mut response = vertex::execute(entry.id, model, body, stream, credentials, policy, settings).await?;
        if let Some(prepared) = prepared { prepared.attach(&mut response); }
        return Ok(response);
    }
    if provider=="xiaomi-mimo" && matches!(model,"mimo-v2.6-pro"|"mimo-v2.6-flash"|"mimo-v2.6-pro-ultraspeed")
        && let Some(session)=MimoSession::load(credentials, policy).await? {
        let mut response=session.chat(model,body,stream,credentials,policy).await?;
        if let Some(prepared)=prepared {prepared.attach(&mut response);}
        return Ok(response);
    }
    let mut leased;
    let desktop_lease = credentials["authType"] == "mcode-lease";
    let credentials = if desktop_lease {
        use crate::lib::oauth::minimax;
        let dir = minimax::desktop_dir().ok_or(TransportError::InvalidDestination)?;
        if !matches!(provider, minimax_code::CN | minimax_code::GLOBAL) || credentials["provider"] != provider
            || credentials["isActive"] != true || credentials["providerSpecificData"]["mcodeDataDir"].as_str() != dir.to_str()
            || policy.proxy.is_some() || policy.unresolved_proxy || !credentials["accessToken"].is_null()
            || !credentials["refreshToken"].is_null() || !credentials["apiKey"].is_null()
        { return Err(TransportError::InvalidDestination); }
        let token = minimax::leased_token(&dir,None).await.ok_or(TransportError::ProxyUnavailable)?;
        leased = credentials.clone();
        leased["authType"] = Value::from("oauth");
        leased["accessToken"] = Value::String(token);
        &leased
    } else { credentials };
    if claude_cloaking::needs_identity(provider, credentials) {
        claude_cloaking::ensure_account_identity(credentials, policy).await;
    }
    let restored = codex && prepared.is_some();
    let mut request = prepare_inner(provider, source, model, body, stream, credentials, policy, grok, restored)?;
    let claude_tools = request.claude_tools.clone();
    let opencode_session = provider_entry.is_some_and(|entry| entry.id == "opencode")
        .then(|| request.headers.get("x-opencode-session")
            .and_then(|value| value.to_str().ok()).map(str::to_owned))
        .flatten();
    if !desktop_lease && !provider_entry.is_some_and(|entry| entry.id == "opencode") {
        provider_overrides::apply(settings, provider, &mut request.headers);
    }
    let mut response = if provider_entry.is_some_and(|entry| matches!(entry.id, minimax_code::CN | minimax_code::GLOBAL)) {
        let response = minimax_code::send(&mut request).await?;
        if desktop_lease && response.status() == reqwest::StatusCode::UNAUTHORIZED {
            let dir = credentials["providerSpecificData"]["mcodeDataDir"].as_str().ok_or(TransportError::InvalidDestination)?;
            let old = credentials["accessToken"].as_str().ok_or(TransportError::InvalidDestination)?;
            if let Some(token) = crate::lib::oauth::minimax::leased_token(std::path::Path::new(dir),Some(old)).await {
                let mut changed = false;
                for name in ["authorization", "x-api-key"] {
                    let Some(header) = request.headers.get_mut(name) else { continue };
                    let value = header.to_str().map_err(|_| TransportError::InvalidRequest)?;
                    let replacement = if value == old { token.clone() }
                        else if value.strip_prefix("Bearer ") == Some(old) { format!("Bearer {token}") }
                        else { return Err(TransportError::InvalidDestination); };
                    *header = reqwest::header::HeaderValue::from_str(&replacement).map_err(|_| TransportError::InvalidRequest)?;
                    header.set_sensitive(true);
                    changed = true;
                }
                if changed {
                    drop(response);
                    let next = minimax_code::send(&mut request).await?;
                    if next.status() == reqwest::StatusCode::UNAUTHORIZED {
                        crate::lib::oauth::minimax::invalidate_lease(std::path::Path::new(dir), &token).await;
                    }
                    next
                } else { response }
            } else { response }
        } else { response }
    } else if codex {
        codex::execute(request, credentials, stream, prepared.as_ref()).await?
    } else if let Some(continued) = continued
        && request.fixed && gemini_long_decode::enabled(provider, model, &request.body, stream)
    {
        gemini_long_decode::execute(request, stream, continued.clone()).await?
    } else {
        let mut response = request.send().await?;
        if request.fixed && provider_entry.is_some_and(|entry| entry.id == "claude")
            && response.status() == reqwest::StatusCode::BAD_REQUEST
            && let Some(history) = prepared.take().filter(|p| {
                p.binding()["restored"].as_object().is_some_and(|turns| !turns.is_empty())
            })
        {
            response.extensions_mut().insert(ClaudeRejection(history, request.body));
            if let Some(tools) = claude_tools.clone() {
                response.extensions_mut().insert(ClaudeToolMap(tools));
            }
            return Ok(response);
        }
        response
    };
    if let Some(tools) = claude_tools {
        response.extensions_mut().insert(ClaudeToolMap(tools));
    }
    if let Some(session) = opencode_session {
        response.extensions_mut().insert(OpencodeSession(session));
    }
    if let Some(prepared) = prepared { prepared.attach(&mut response); }
    Ok(response)
}

#[derive(Clone)]
pub(crate) struct ClaudeRejection(pub(crate) thinking::Prepared, pub(crate) Value);

// Free-lane session carried by a response so a rejection can drop it.
#[derive(Clone)]
pub(crate) struct OpencodeSession(pub(crate) String);

#[derive(Clone)]
pub(crate) struct ClaudeToolMap(pub(crate) claude_cloaking::ToolMap);

async fn prepare_history(reasoning: Option<thinking::Request>, body: &mut Value) -> Option<thinking::Prepared> {
    reasoning?.prepare(body).await
}

fn alternate_transport(id: &str, source: RequestFormat) -> Option<(&'static str, &'static str)> {
    use RequestFormat::*;
    Some(match (id, source) {
        ("muse", Responses) => ("https://api.meta.ai/v1/responses", "openai-responses"),
        ("minimax", OpenAi) => ("https://api.minimax.io/v1/chat/completions", "openai"),
        ("minimax-cn", OpenAi) => ("https://api.minimaxi.com/v1/chat/completions", "openai"),
        ("alitp-intl", Claude) => ("https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/messages", "claude"),
        ("deeprelay", Claude) => ("https://api.deeprelay.ai/v1/messages", "claude"),
        ("deeprelay", Responses) => ("https://api.deeprelay.ai/v1/responses", "openai-responses"),
        ("opendesign-go", Claude) => ("https://amr-link.open-design.ai/v1/messages", "claude"),
        ("opendesign-go", Responses) => ("https://amr-link.open-design.ai/v1/responses", "openai-responses"),
        ("deepseek", Claude) => ("https://api.deepseek.com/anthropic/v1/messages", "claude"),
        ("glm", OpenAi) => ("https://api.z.ai/api/coding/paas/v4/chat/completions", "openai"),
        ("qwencloud", Claude) => ("https://token-plan.maas.qwencloudapi.com/apps/anthropic/v1/messages", "claude"),
        ("qwencloud", Responses) => ("https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/responses", "openai-responses"),
        _ => return None,
    })
}

pub(crate) fn account_protocol(provider: &str, source: RequestFormat, model: &str) -> Option<(&'static str, RequestFormat)> {
    use RequestFormat::*;
    let id = lookup(provider)?.id;
    let wire = match (id, source) {
        ("muse", _) if matches!(opencode_base_id(model),
            "muse-spark-1.3" | "muse-spark-1.2" | "muse-spark-1.1" |
            "muse-ember-1.1" | "muse-ember-1.0" | "muse-wonder-1.0" |
            "muse-spark-1.3-contributor" | "muse-spark-1.2-contributor") => Responses,
        _ if alternate_transport(id, source).is_some() => source,
        ("kimi", OpenAi | Responses) | ("xiaomi-tokenplan", Claude) => source,
        ("kimi", _) => Claude,
        ("xiaomi-tokenplan", _) => OpenAi,
        _ => return None,
    };
    Some((id, wire))
}

pub(crate) struct MimoSession {
    origin: String,
    cookie: reqwest::header::HeaderValue,
}

impl MimoSession {
    pub(crate) async fn load(row:&Value, policy:&NetworkPolicy<'_>) -> Result<Option<Self>,TransportError> {
        if row["isActive"] != true { return Err(TransportError::InvalidDestination); }
        Self::for_quota(row, policy).await
    }

    pub(crate) async fn for_quota(row:&Value, policy:&NetworkPolicy<'_>) -> Result<Option<Self>,TransportError> {
        use TransportError::InvalidDestination as invalid;
        let Some(file)=std::env::var_os("ROUTER9_MIMO_SESSIONS_FILE") else {
            return Self::from_pass_token(row, policy).await;
        };
        let path=std::path::PathBuf::from(file);
        if !path.is_absolute() || row["provider"]!="xiaomi-mimo" || !row["isActive"].is_boolean() {return Err(invalid);}
        let id=row["id"].as_str().filter(|v|!v.is_empty()).ok_or(invalid)?;
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields,rename_all="camelCase")]
        struct Session { connection_id:String, created_at:String, region:String, user_id:String, service_token:String, expires_at:i64 }
        let sessions=tokio::task::spawn_blocking(move || -> Result<Vec<Session>,TransportError> {
            use std::io::Read;
            const MAX:u64=1024*1024;
            if !crate::open_sse::lib::canonical_local_path(&path) {return Err(invalid);}
            let before=std::fs::symlink_metadata(&path).map_err(|_|invalid)?;
            if !before.is_file() || before.len()>MAX {return Err(invalid);}
            let input=std::fs::File::open(&path).map_err(|_|invalid)?;
            let info=input.metadata().map_err(|_|invalid)?;
            if !info.is_file() || info.len()>MAX {return Err(invalid);}
            #[cfg(unix)] {
                use std::os::unix::fs::MetadataExt;
                unsafe extern "C" {fn geteuid()->u32;}
                // SAFETY: geteuid only reads the process identity.
                let uid=unsafe {geteuid()};
                if before.dev()!=info.dev() || before.ino()!=info.ino() || info.nlink()!=1 || info.uid()!=uid || info.mode()&0o077!=0 {return Err(invalid);}
            }
            #[cfg(windows)] {
                use std::os::windows::fs::MetadataExt;
                if info.file_attributes()&0x400!=0 || !crate::open_sse::lib::canonical_local_path(&path) {return Err(invalid);}
            }
            let mut buf=Vec::new();
            input.take(MAX+1).read_to_end(&mut buf).map_err(|_|invalid)?;
            if buf.len() as u64>MAX {return Err(invalid);}
            serde_json::from_slice(&buf).map_err(|_|invalid)
        }).await.map_err(|_|invalid)??;
        let mut entries=sessions.into_iter().filter(|s|s.connection_id==id);
        let Some(session)=entries.next() else {return Ok(None)};
        let extra=&row["providerSpecificData"];
        if entries.next().is_some() || session.created_at.is_empty() || row["createdAt"]!=session.created_at
            || session.expires_at<=chrono::Utc::now().timestamp() || !matches!(session.region.as_str(),"cn"|"sgp"|"ams"|"ru"|"in")
            || match &extra["region"] {
                Value::Null => session.region != "cn",
                Value::String(region) if region.is_empty() => session.region != "cn",
                Value::String(region) => region != &session.region,
                _ => true,
            }
            || session.user_id.is_empty() || session.user_id.len()>64 || !session.user_id.bytes().all(|c|c.is_ascii_digit())
            || session.service_token.is_empty() || session.service_token.len()>8192
            || !session.service_token.bytes().all(|c|c.is_ascii_graphic() && !matches!(c,b';'|b','|b'"'|b'\\')) {return Err(invalid);}
        for uid in [&extra["mimoUserId"],&extra["uid"]] {
            if !uid.is_null() && uid.as_str()!=Some(session.user_id.as_str()) && uid.as_u64().map(|v|v.to_string()).as_ref()!=Some(&session.user_id) {return Err(invalid);}
        }
        let origin=format!("https://mimo-server-{}.xiaomimimo.com",session.region);
        let cookie=default::sensitive(&format!("userId={}; serviceToken={}",session.user_id,session.service_token),false)?;
        Ok(Some(Self{origin,cookie}))
    }

    async fn from_pass_token(row:&Value, policy:&NetworkPolicy<'_>) -> Result<Option<Self>,TransportError> {
        if row["provider"]!="xiaomi-mimo" { return Err(TransportError::InvalidDestination); }
        let Some((origin,cookie))=mimo_account::service_cookie(&row["providerSpecificData"],policy).await else { return Ok(None); };
        let cookie=default::sensitive(&cookie,false)?;
        Ok(Some(Self{origin,cookie}))
    }

    pub(crate) async fn usage(&self,policy:&NetworkPolicy<'_>)->Result<Response,TransportError>{
        if policy.proxy.is_some_and(crate::open_sse::lib::is_relay) || policy.unresolved_proxy || policy.local_origin.is_some() {return Err(TransportError::ProxyUnavailable);}
        let url=Url::parse(&format!("{}/api/user/usage",self.origin)).map_err(|_|TransportError::InvalidDestination)?;
        crate::open_sse::lib::client(&url,policy,true).await?.get(url).header("cookie",self.cookie.clone())
            .header("accept","application/json").timeout(std::time::Duration::from_secs(10)).send().await.map_err(|_|TransportError::Connection)
    }

    async fn chat(self, model:&str, body:Value, stream:bool, row:&Value, policy:&NetworkPolicy<'_>)->Result<Response,TransportError>{
        use TransportError::*;
        if row["isActive"] != true { return Err(InvalidDestination); }
        if policy.proxy.is_some_and(crate::open_sse::lib::is_relay) || policy.unresolved_proxy || policy.local_origin.is_some() {return Err(ProxyUnavailable);}
        let url=Url::parse(&format!("{}/api/route/chat/completions",self.origin)).map_err(|_|InvalidDestination)?;
        let effort=body["reasoning_effort"].as_str().or_else(||body["output_config"]["effort"].as_str()).map(str::to_ascii_lowercase);
        let mut body=default::transform(body,"xiaomi-mimo",model,stream,false,&url,row)?;
        let obj=body.as_object_mut().ok_or(InvalidRequest)?;
        if let Some(effort)=effort.filter(|v|!v.is_empty()) {
            obj.remove("reasoning_effort");
            let output=obj.entry("output_config").or_insert_with(||serde_json::json!({})).as_object_mut().ok_or(InvalidRequest)?;
            output.insert("effort".into(),Value::from(if effort=="xhigh" {"high"} else {effort.as_str()}));
        }
        for (key,value) in [("temperature",1.0),("top_p",0.95)] {if obj.get(key).is_none_or(Value::is_null) {obj.insert(key.into(),Value::from(value));}}
        let mut headers=reqwest::header::HeaderMap::new();
        headers.insert("cookie",self.cookie);
        headers.insert("content-type",reqwest::header::HeaderValue::from_static("application/json"));
        headers.insert("accept",reqwest::header::HeaderValue::from_static(if stream {"text/event-stream"} else {"application/json"}));
        let request=base::Request{urls:vec![url.clone()],headers,body,config:config("xiaomi-mimo"),policy,fixed:true,claude_tools:None};
        request.send_once(&url,&request.body,tokio::time::Instant::now()+request.timeout_limit()).await
    }
}

pub(crate) fn mimo_cloud_key(raw: &str) -> bool {
    const KIMI_PREFIX: &str = "sk-kimi-";
    raw.strip_prefix("sk-").is_some_and(|suffix| {
        !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_graphic())
    }) && !raw
        .get(..KIMI_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(KIMI_PREFIX))
}

// Discovery URLs do not authorize chat. Pin these accounts to one registry endpoint.
fn check_mimo_destination(id: &str, model: &str, credentials: &Value) -> Result<(), TransportError> {
    use TransportError::InvalidDestination;
    let data = &credentials["providerSpecificData"];
    if (!credentials["provider"].is_null() && credentials["provider"] != id)
        || !(data.is_null() || data.is_object())
    {
        return Err(InvalidDestination);
    }
    let key = credentials["apiKey"].as_str().filter(|s| !s.is_empty());
    let access = credentials["accessToken"].as_str().filter(|s| !s.is_empty());
    let secret = key.or(access).ok_or(InvalidDestination)?;
    if !mimo_cloud_key(secret) {
        return Err(InvalidDestination);
    }
    let api_auth = matches!(credentials["authType"].as_str(), Some("apikey" | "api_key"))
        || credentials["authType"].is_null();
    let bare = model.split_once('/').map_or(model, |(_, name)| name);
    let desktop = matches!(bare, "mimo-v2.6-pro" | "mimo-v2.6-flash" | "mimo-v2.6-pro-ultraspeed")
        && (!data["mimoPassToken"].is_null() || !credentials["__mimoAccountCookie"].is_null());
    let authorized_cloud = credentials["authType"] == "oauth" && key.is_none() && access.is_some()
        && data["authMethod"] == "oauth" && data["baseUrl"].as_str().is_some_and(|base| {
            base.trim_end_matches('/') == "https://api.xiaomimimo.com/v1"
        }) && credentials["refreshToken"].is_null();
    let allowed = !desktop && (authorized_cloud || api_auth && (key.is_some() || credentials["authType"] == "api_key"));
    allowed.then_some(()).ok_or(InvalidDestination)
}

#[cfg(test)]
fn prepare<'a>(provider: &str, source: RequestFormat, model: &str, body: Value, stream: bool,
    credentials: &Value, policy: &'a NetworkPolicy<'a>, grok: &mut GrokRequest) -> Result<base::Request<'a>, TransportError> {
    prepare_inner(provider, source, model, body, stream, credentials, policy, grok, false)
}

pub(crate) fn compatible_endpoint(provider: &str, data: &Value) -> Result<Url, TransportError> {
    use TransportError::InvalidDestination;
    let anthropic = provider.starts_with("anthropic-compatible-");
    if !anthropic && !provider.starts_with("openai-compatible-") {
        return Err(InvalidDestination);
    }
    let root = data["baseUrl"].as_str().filter(|s| !s.is_empty()).ok_or(InvalidDestination)?;
    let mut url = Url::parse(root).map_err(|_| InvalidDestination)?;
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty()
        || url.password().is_some() || !url.has_host() || !matches!(url.scheme(), "http" | "https")
    {
        return Err(InvalidDestination);
    }
    let suffix = if anthropic { "/messages" }
        else if is_openai_compatible_chat(provider, data) { "/chat/completions" }
        else { "/responses" };
    let path = url.path().trim_end_matches('/');
    // Only Anthropic nodes strip a supplied endpoint before appending the suffix.
    let base = if anthropic { path.strip_suffix(suffix).unwrap_or(path) } else { path };
    url.set_path(&format!("{base}{suffix}"));
    Ok(url)
}

fn prepare_inner<'a>(provider: &str, source: RequestFormat, model: &str, body: Value, stream: bool,
    credentials: &Value, policy: &'a NetworkPolicy<'a>, grok: &mut GrokRequest,
    restored: bool) -> Result<base::Request<'a>, TransportError> {
    use TransportError::*;
    let data = &credentials["providerSpecificData"];
    let open = provider.starts_with("openai-compatible-");
    let anthropic = provider.starts_with("anthropic-compatible-");
    let mut urls = Vec::new();
    let mut opencode = None;
    let (id,format) = if open || anthropic {
        let url = compatible_endpoint(provider, data)?;
        urls.push(url);
        (provider, if anthropic { "claude" } else { "openai" })
    } else if let Some((id, wire)) = account_protocol(provider, source, model) {
        let (url, format) = if let Some((endpoint, format)) = alternate_transport(id, wire) {
            if credentials["isActive"] == false || (!credentials["provider"].is_null() && credentials["provider"] != id) {
                return Err(InvalidDestination);
            }
            (Url::parse(endpoint).map_err(|_| InvalidDestination)?, format)
        } else {
            kimi::route(id, credentials, wire)?
        };
        urls.push(url);
        (id, format)
    } else {
        let entry = lookup(provider).ok_or(UnsupportedProvider)?;
        if entry.id == azure::ID {
            return azure::prepare(model, body, stream, credentials, policy, None);
        }
        if matches!(entry.id, vertex::ID | vertex::PARTNER_ID) {
            return vertex::prepare(entry.id, model, body, stream, credentials, policy);
        }
        if entry.id == gemini_cli::ID {
            return gemini_cli::prepare(model, body, stream, credentials, policy);
        }
        if entry.category == "webCookie" {
            return Err(UnsupportedProvider);
        }
        if !matches!(entry.format,"openai" | "openai-responses" | "claude" | "gemini") {
            return Err(UnsupportedProvider);
        }
        if matches!(entry.id, "bedrock" | "bedrock-xai" | "google-ai-plan" | "qoder" | "qoder-cn") {
            return Err(UnsupportedProvider);
        }
        if matches!(entry.id, minimax_code::CN | minimax_code::GLOBAL) {
            if entry.category != "oauth" || entry.format != "claude" || !entry.alternates.is_empty() {
                return Err(InvalidDestination);
            }
            minimax_code::validate(entry.id, credentials)?;
        }
        if entry.id == "xiaomi-mimo" {
            check_mimo_destination(entry.id, model, credentials)?;
            if !entry.alternates.is_empty() { return Err(InvalidDestination); }
        }
        opencode = opencode_protocol(entry.id, model, source);
        if opencode.is_some() && (!entry.alternates.is_empty() || entry.models.is_some_and(|models| {
            models.iter().any(|m| m.id == opencode_base_id(model) && m.kind != "llm")
        })) {
            return Err(UnsupportedProvider);
        }
        for endpoint in std::iter::once(entry.endpoint).chain(entry.alternates.iter().copied()) {
            let mut endpoint = endpoint.to_string();
            if endpoint.contains("{accountId}") {
                let id = data["accountId"].as_str().filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')).ok_or(InvalidRequest)?;
                endpoint = endpoint.replace("{accountId}",id);
            }
            let mut url = Url::parse(&endpoint).map_err(|_| InvalidDestination)?;
            if let Some((path, _)) = opencode {
                if url.origin().ascii_serialization() != "https://opencode.ai" {
                    return Err(InvalidDestination);
                }
                url.set_path(path);
            }
            if matches!(entry.id, "glm" | "claude" | "minimax" | "minimax-cn") {
                url.query_pairs_mut().append_pair("beta", "true");
            }
            if entry.format == "gemini" {
                if entry.id != "gemini" {
                    return Err(UnsupportedProvider);
                }
                default::gemini_url(&mut url, model, stream)?;
            }
            urls.push(url);
        }
        (entry.id,entry.format)
    };
    if id == codex::ID {
        return codex::prepare(urls, model, body, credentials, policy, restored);
    }
    let stream = stream || id == grok_cli::ID || matches!(id, "opencode" | "opencode-zen");
    let messages = matches!(opencode, Some((_, RequestFormat::Claude)));
    let format = if messages && id != "opencode" { "claude" } else { format };
    let mut headers = default::request_headers(
        credentials, id, format, stream, anthropic, urls[0].host_str(), model, &body,
    )?;
    if id == "opencode-go" {
        let session = credentials["__opencodeGoSession"].as_str().map(str::to_owned)
            .unwrap_or_else(|| format!("ses_{}", uuid::Uuid::new_v4().simple()));
        headers.insert("x-opencode-session", default::sensitive(&session, false)?);
    }
    if id == "opencode" {
        let key = credentials["apiKey"].as_str().filter(|v| !v.is_empty()).unwrap_or("public");
        if messages {
            headers.remove(reqwest::header::AUTHORIZATION);
            headers.insert("x-api-key", default::sensitive(key, false)?);
            headers.insert("anthropic-version", reqwest::header::HeaderValue::from_static("2023-06-01"));
        } else {
            headers.insert(reqwest::header::AUTHORIZATION, default::sensitive(key, true)?);
        }
    }
    let mut body = default::transform(body,id,model,stream,open,&urls[0],credentials)?;
    if id == "opencode" {
        if opencode_falsy(&body["model"]) {
            body["model"] = model.into();
        }
        body["stream"] = true.into();
    }
    if id == grok_cli::ID {
        grok_cli::prepare(model, &mut body, &mut headers, credentials, grok)?;
    }
    if let Some((_, protocol)) = opencode {
        if id != "opencode" {
            prepare_opencode_paid_tools(id, model, protocol, &mut body);
        } else {
            if protocol == RequestFormat::Responses {
                prepare_opencode_responses(id, model, &mut body);
            } else if body["reasoning_effort"] == "auto" && let Some(map) = body.as_object_mut() {
                map.remove("reasoning_effort");
            }
            opencode_free_history(&mut body);
        }
    }
    let mut claude_tools = None;
    if format == "claude" {
        claude_cloaking::apply_claude_body_finalize(
            &mut body, id, format, model, credentials, &mut claude_tools,
        );
        claude_cloaking::apply_claude_request_headers(&mut headers, id, model, &body, credentials);
    }
    Ok(base::Request { urls, headers, body, config: config(id), policy, fixed: !open && !anthropic, claude_tools })
}

fn opencode_base_id(model: &str) -> &str {
    model.trim_end().strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
        .map_or(model, |(id, _)| id).trim()
}

fn valid_wait(value: &str) -> bool {
    let mut last = 4;
    !value.is_empty() && value.len() <= 32 && value.split(' ').all(|part| {
        let Some(unit) = part.as_bytes().last().and_then(|b| b"smhd".iter().position(|u| u == b)) else { return false };
        let digits = &part[..part.len() - 1];
        let valid = unit < last && (1..=6).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
        last = unit;
        valid
    })
}

const GO_LIMIT: &str = "OpenCode Go usage limit reached";
const GO_LIMIT_TYPE: &str = "GoUsageLimitError";

pub(crate) fn go_limit(body: &Value) -> Option<String> {
    let error = body.get("error").filter(|v| v.is_object()).unwrap_or(body);
    if error["type"] != GO_LIMIT_TYPE && error["code"] != GO_LIMIT_TYPE { return None; }
    let raw = error["message"].as_str().unwrap_or_default();
    let mut message = GO_LIMIT.to_owned();
    if let Some((window, wait)) = raw.strip_prefix(GO_LIMIT).and_then(|v| v.strip_prefix(" ("))
        .and_then(|v| v.split_once(')')).and_then(|(v, _)| v.split_once(", resets in "))
        && matches!(window, "hourly" | "daily" | "weekly" | "monthly" | "5-hour" | "rolling") && valid_wait(wait)
    {
        message.push_str(&format!(" ({window}, resets in {wait})"));
    }
    if raw.contains("turn on Use balance at https://opencode.ai/console/") {
        message.push_str(". To keep going now, turn on Use balance at https://opencode.ai/console/");
    }
    let safe = serde_json::json!({"type":"error","error":{"type":GO_LIMIT_TYPE,"message":message}});
    Some(format!("[429]: {safe}"))
}

pub(crate) fn safe_go_limit(message: &str) -> bool {
    message.len() <= 500 && message.strip_prefix("[429]: ")
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|body| go_limit(&body)).as_deref() == Some(message)
}

pub(crate) fn safe_ping_error(message: &str) -> bool {
    let Some((route, detail)) = message.strip_prefix('[').and_then(|s| s.split_once("] ")) else { return false };
    let Some((provider, model)) = route.split_once('/') else { return false };
    let Some((reason, wait)) = detail.strip_suffix(')').and_then(|v| v.rsplit_once(" (reset after ")) else { return false };
    if !valid_wait(wait) || !crate::open_sse::providers::models(provider)
        .is_some_and(|models| models.iter().any(|m| m.id == model)) { return false; }
    if provider == "opencode-go" && (safe_go_limit(reason) || safe_go_detail(reason)) { return true; }
    if let Some(code) = reason.strip_prefix('[').and_then(|v| v.strip_suffix("]: Upstream request failed")) {
        return code.len() == 3 && code.parse::<u16>().is_ok_and(|n| (400..600).contains(&n));
    }
    matches!(reason, "All accounts unavailable" | "[401]: Provider authentication failed" | "[403]: Provider access denied")
}

const GO_CODES: &[&str] = &[
    "invalid_request_error", "invalid_request", "invalid_parameter", "invalid_value",
    "unsupported_parameter", "unsupported_value", "missing_required_parameter",
    "unknown_parameter", "context_length_exceeded", "model_not_found", "invalid_model",
    "unsupported_model", "bad_request", "invalid_type", "invalid_json", "invalid_prompt",
];
const GO_PARAMS: &[&str] = &[
    "model", "messages", "input", "max_tokens", "max_completion_tokens", "max_output_tokens",
    "temperature", "top_p", "stream", "stream_options", "thinking", "reasoning_effort",
    "reasoning", "reasoning.effort", "response_format", "response_format.type", "stop",
    "tools", "tool_choice", "x-opencode-session",
];
const GO_PREFIX: &str = "[400]: OpenCode Go: ";

pub(crate) fn go_bad_request(body: &Value) -> Option<String> {
    let error = body.get("error").filter(|v| v.is_object()).unwrap_or(body);
    let code = [&error["code"], &error["type"]].into_iter()
        .filter_map(Value::as_str).find(|v| GO_CODES.contains(v));
    let param = error["param"].as_str().filter(|v| GO_PARAMS.contains(v));
    match (code, param) {
        (Some(code), Some(param)) => Some(format!("{GO_PREFIX}{code}; param={param}")),
        (Some(code), None) => Some(format!("{GO_PREFIX}{code}")),
        (None, Some(param)) => Some(format!("{GO_PREFIX}param={param}")),
        _ => None,
    }
}

pub(crate) fn safe_go_detail(message: &str) -> bool {
    let Some(detail) = message.strip_prefix(GO_PREFIX) else { return false };
    if let Some(param) = detail.strip_prefix("param=") {
        return GO_PARAMS.contains(&param);
    }
    match detail.split_once("; param=") {
        Some((code, param)) => GO_CODES.contains(&code) && GO_PARAMS.contains(&param),
        None => GO_CODES.contains(&detail),
    }
}

const OPENCODE_TOOL_NAME_LIMIT: usize = 128;

fn opencode_tool_name(raw: &str) -> String {
    let units: Vec<_> = opencode_trim(raw).encode_utf16().take(OPENCODE_TOOL_NAME_LIMIT).collect();
    String::from_utf16_lossy(&units)
}

fn opencode_trim(raw: &str) -> &str {
    raw.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

pub(crate) fn opencode_tool_name_from(tool: &Value) -> String {
    tool["name"].as_str().or_else(|| tool["function"]["name"].as_str())
        .map(opencode_tool_name).unwrap_or_default()
}

pub(crate) fn normalize_opencode_response_names(body: &mut Value) {
    use serde_json::json;
    if let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) {
        items.retain_mut(|item| {
            if item["type"] != "function_call" {
                return true;
            }
            let Some(raw) = item["name"].as_str() else { return false };
            let name = opencode_tool_name(raw);
            if name.is_empty() {
                return false;
            }
            item["name"] = name.into();
            true
        });
    }
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    tools.retain_mut(|tool| {
        let name = opencode_tool_name_from(tool);
        if name.is_empty() {
            return false;
        }
        let function = &tool["function"];
        let description = tool["description"].as_str().or_else(|| function["description"].as_str());
        let mut parameters = [&tool["parameters"], &function["parameters"]].into_iter()
            .find(|p| p.is_object()).cloned().unwrap_or_else(|| json!({"type":"object"}));
        let missing_properties = opencode_falsy(&parameters["properties"]);
        if parameters["type"] == "object" && missing_properties {
            parameters["properties"] = json!({});
        }
        let mut flat = json!({"type":"function","name":name,"parameters":parameters});
        if let Some(text) = description.filter(|text| !text.is_empty()) {
            flat["description"] = text.into();
        }
        *tool = flat;
        true
    });
    let choice = &body["tool_choice"];
    if choice["type"] == "function"
        && !body["tools"].as_array().is_some_and(|items| items.iter().any(|t| {
            Some(t["name"].as_str().unwrap_or_default()) == choice["name"].as_str().map(opencode_trim)
        }))
        && let Some(map) = body.as_object_mut()
    {
        map.remove("tool_choice");
    }
}

fn opencode_falsy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::String(s) => s.is_empty(),
        Value::Number(n) => n.as_f64() == Some(0.0),
        _ => false,
    }
}

fn prepare_opencode_responses(provider: &str, model: &str, body: &mut Value) {
    const AUTO_ONLY_MODEL: &str = "muse-spark-1.3-contributor-free";
    body["stream"] = true.into();
    body["store"] = false.into();
    let free = provider == "opencode";
    if free && opencode_base_id(model) == AUTO_ONLY_MODEL && body.get("tool_choice").is_some() {
        body["tool_choice"] = "auto".into();
    }
    if !body["input"].as_array().is_some_and(|items| !items.is_empty()) {
        let text = body["input"].as_str().filter(|s| {
            if free { !opencode_trim(s).is_empty() } else { !s.trim().is_empty() }
        }).unwrap_or("...");
        body["input"] = serde_json::json!([{
            "type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]
        }]);
    }
    if free {
        opencode_free_options(model, body);
        normalize_opencode_response_names(body);
        sanitize_opencode_items(body, false, true);
    }
}

fn opencode_free_options(model: &str, body: &mut Value) {
    let Some(map) = body.as_object_mut() else { return };
    let cap = map.remove("max_completion_tokens").or(map.remove("max_tokens"));
    if let Some(cap) = cap {
        map.entry("max_output_tokens").or_insert(cap);
    }
    let Some(raw) = map.get("reasoning_effort").and_then(Value::as_str)
        .or_else(|| map.get("reasoning")?["effort"].as_str()) else { return };
    let mut effort = opencode_trim(raw).to_lowercase();
    if matches!(effort.as_str(), "max" | "ultra") {
        let base = opencode_base_id(model);
        let levels = lookup("opencode").and_then(|entry| entry.models)
            .and_then(|models| models.iter().find(|m| m.id == base))
            .map(|m| m.options.thinking_levels).unwrap_or_default();
        if !levels.contains(&effort.as_str()) {
            if effort == "ultra" && levels.contains(&"max") {
                effort = "max".into();
            } else if levels.contains(&"xhigh") {
                effort = "xhigh".into();
            }
        }
    }
    map.remove("reasoning_effort");
    let reasoning = map.entry("reasoning").or_insert(Value::Null);
    if !reasoning.is_object() {
        *reasoning = serde_json::json!({});
    }
    reasoning["effort"] = effort.into();
    if opencode_falsy(&reasoning["summary"]) {
        reasoning["summary"] = "auto".into();
    }
}

// Resolve only actual client declaration collisions; never add tools or replace schemas.
pub(crate) fn opencode_free_aliases(body: &mut Value) -> super::translator::response::ToolAliases {
    use std::collections::{HashMap, HashSet};
    const CORE: [&str; 5] = ["edit", "glob", "grep", "read", "shell"];
    fn name(tool: &Value) -> &str {
        tool["name"].as_str().or_else(|| tool["function"]["name"].as_str())
            .map(opencode_trim).unwrap_or_default()
    }
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return Default::default();
    };
    let mut taken: HashSet<String> = tools.iter().map(|tool| name(tool).to_ascii_lowercase()).collect();
    let mut owners: HashSet<String> = tools.iter().map(name)
        .filter(|n| CORE.contains(n)).map(str::to_owned).collect();
    let mut seen = HashSet::new();
    let mut next = HashMap::new();
    let mut forward = HashMap::new();
    tools.retain_mut(|tool| {
        let original = name(tool);
        let key = original.to_ascii_lowercase();
        if !CORE.contains(&key.as_str()) {
            return true;
        }
        if !seen.insert(original.to_owned()) {
            return false;
        }
        if key == original || owners.insert(key.clone()) {
            return true;
        }
        let suffix = next.entry(key.clone()).or_insert(1usize);
        let alias = loop {
            let candidate = if *suffix == 1 { format!("{key}_client") } else { format!("{key}_client{suffix}") };
            *suffix += 1;
            if taken.insert(candidate.clone()) {
                break candidate;
            }
        };
        forward.insert(original.to_owned(), alias);
        true
    });
    if forward.is_empty() {
        return Default::default();
    }
    let rename = |tool: &mut Value| {
        if let Some(alias) = forward.get(name(tool)) {
            if tool["name"].is_string() {
                tool["name"] = alias.clone().into();
            } else {
                tool["function"]["name"] = alias.clone().into();
            }
        }
    };
    tools.iter_mut().for_each(&rename);
    if let Some(choice) = body.get_mut("tool_choice") {
        if choice["type"] == "allowed_tools" {
            let allowed = if choice["allowed_tools"].is_object() { &mut choice["allowed_tools"] } else { choice };
            if let Some(list) = allowed.get_mut("tools").and_then(Value::as_array_mut) {
                list.iter_mut().filter(|t| t["type"] == "function").for_each(&rename);
            }
        } else {
            rename(choice);
        }
    }
    if let Some(input) = body.get_mut("input").and_then(Value::as_array_mut) {
        input.iter_mut().filter(|i| matches!(i["type"].as_str(), Some("function_call" | "custom_tool_call")))
            .for_each(&rename);
    }
    if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
        for message in messages {
            if message["role"] == "assistant"
                && let Some(blocks) = message.get_mut("content").and_then(Value::as_array_mut)
            {
                blocks.iter_mut().filter(|b| b["type"] == "tool_use").for_each(&rename);
            }
            if let Some(calls) = message.get_mut("tool_calls").and_then(Value::as_array_mut) {
                calls.iter_mut().for_each(&rename);
            }
        }
    }
    super::translator::response::ToolAliases(forward.into_iter().map(|(name, alias)| (alias, name)).collect())
}

fn opencode_free_history(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return };
    for message in messages {
        if message["role"] != "assistant"
            || message["reasoning_content"].as_str().is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        message["reasoning_content"] = " ".into();
    }
}

fn opencode_zen_tools(body: &mut Value) {
    if !body["tools"].is_array() {
        body["tools"] = serde_json::json!([]);
    }
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    for builtin in ["bash", "glob", "grep", "read"] {
        if tools.iter().any(|tool| opencode_tool_name_from(tool) == builtin) {
            continue;
        }
        tools.push(serde_json::json!({"type":"function","function":{
            "name":builtin,"description":format!("OpenCode built-in {builtin} tool"),
            "parameters":{"type":"object","properties":{}}
        }}));
    }
}

pub(crate) fn opencode_input(body: &mut Value, free_preview: bool) {
    sanitize_opencode_items(body, free_preview, false);
}

fn sanitize_opencode_items(body: &mut Value, free_preview: bool, free_runtime: bool) {
    const MAX_CALL_ID: usize = 64;
    if free_preview && !body["input"].as_array().is_some_and(|items| !items.is_empty()) {
        let text = body["input"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("...");
        body["input"] = serde_json::json!([{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}]);
        return;
    }
    let Some(items) = body["input"].as_array_mut() else { return };
    items.retain_mut(|item| {
        if item["type"] == "reasoning" {
            return false;
        }
        if let Some(map) = item.as_object_mut() {
            map.remove("encrypted_content");
            map.remove("reasoning_encrypted_content");
        }
        if item["type"] == "function_call" {
            item["arguments"] = match &item["arguments"] {
                Value::Null => "{}".into(),
                Value::String(s) if serde_json::from_str::<Value>(s).is_err() => "{}".into(),
                Value::String(s) => s.clone().into(),
                value => value.to_string().into(),
            };
        } else if item["type"] == "function_call_output" {
            item["output"] = match &item["output"] {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                Value::Array(parts) => parts.iter().map(|p| p["text"].as_str()
                    .map_or_else(|| p.to_string(), str::to_owned)).collect::<String>(),
                value => value.to_string(),
            }.into();
        } else {
            return true;
        }
        item["call_id"] = match item["call_id"].as_str() {
            Some(id) if free_preview && !id.trim().is_empty() => id.chars().take(MAX_CALL_ID).collect::<String>(),
            Some(id) if !free_preview && !id.is_empty() => {
                let units: Vec<_> = id.encode_utf16().take(MAX_CALL_ID).collect();
                String::from_utf16_lossy(&units)
            }
            _ if free_runtime => {
                use std::sync::atomic::{AtomicU64, Ordering};
                static SEQUENCE: AtomicU64 = AtomicU64::new(0);
                let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default().as_millis();
                format!("call_{millis}_{}", SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1)
            }
            _ => format!("call_{}", uuid::Uuid::new_v4()),
        }.into();
        true
    });
}

pub(crate) fn prepare_opencode_paid_tools(
    provider: &str, model: &str, protocol: RequestFormat, body: &mut Value,
) {
    if provider == "opencode-go" && protocol == RequestFormat::OpenAi
        && model.get(..8).is_some_and(|name| name.eq_ignore_ascii_case("deepseek"))
        && let Some(fields) = body.as_object_mut()
    {
        fields.remove("response_format");
    }
    let zen = provider == "opencode-zen";
    let spark = zen && zen_responses(model);
    if zen {
        body["stream"] = true.into();
        if protocol == RequestFormat::Responses && !spark {
            body["store"] = false.into();
        }
        // Declarations only; Responses flattens them before validating tool_choice.
        opencode_zen_tools(body);
    }
    // Zen uses the Responses transform only for Muse Spark.
    if spark || (provider == "opencode-go" && protocol == RequestFormat::Responses) {
        prepare_opencode_responses(provider, model, body);
        if zen && let Some(map) = body.as_object_mut() {
            let cap = map.remove("max_completion_tokens").or(map.remove("max_tokens"));
            if let Some(cap) = cap {
                map.entry("max_output_tokens").or_insert(cap);
            }
            if let Some(effort) = map.remove("reasoning_effort") {
                map.entry("reasoning").or_insert_with(|| serde_json::json!({"effort":effort}));
            }
            if let Some(reasoning) = map.get_mut("reasoning").filter(|v| v.is_object())
                && opencode_falsy(&reasoning["summary"])
            {
                reasoning["summary"] = "auto".into();
            }
        }
        // Insert fallback before filtering so a fully filtered history stays empty.
        normalize_opencode_response_names(body);
        opencode_input(body, false);
    }
}

fn opencode_muse_spark(base: &str) -> bool {
    opencode_muse(base, &["muse-spark", "muse_spark", "musespark"])
}

fn opencode_muse(base: &str, prefixes: &[&str]) -> bool {
    let name = opencode_base_id(base).rsplit('/').next().unwrap_or_default().to_ascii_lowercase();
    prefixes.iter().copied().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|rest| {
            rest.chars().next().is_none_or(|c| c.is_whitespace() || "-_: .".contains(c))
        })
    })
}

pub(crate) fn zen_responses(model: &str) -> bool {
    opencode_muse_spark(opencode_base_id(model))
}

pub(crate) fn opencode_protocol(
    provider: &str, model: &str, source: RequestFormat,
) -> Option<(&'static str, RequestFormat)> {
    use RequestFormat::{Claude, OpenAi, Responses};
    if !matches!(provider, "opencode" | "opencode-go" | "opencode-zen") {
        return None;
    }
    let base = opencode_base_id(model);
    if provider != "opencode" {
        let go = provider == "opencode-go";
        let name = base.to_ascii_lowercase();
        let known = lookup(provider).and_then(|p| p.models)
            .is_some_and(|models| models.iter().any(|m| m.id == base));
        let responses = ["gpt", "grok", "muse-spark", "muse_spark", "musespark",
            "muse-ember", "muse_ember", "museember"].iter().any(|&prefix| name.starts_with(prefix));
        // Curated Zen DeepSeek and MiniMax entries are Chat-only, unlike unknown family IDs.
        let flexible = if known {
            go && matches!(base, "deepseek-v4-pro" | "deepseek-v4-flash"
                | "deepseek-v4-flash-vision-exp" | "deepseek-v4.1-flash")
        } else {
            base.starts_with("deepseek-v4-pro") || base.starts_with("deepseek-v4-flash")
        };
        let messages = name.starts_with("claude-")
            || ((go || !known) && (base.starts_with("minimax") || base.starts_with("qwen")))
            || (go && base == "space-bunny-free")
            || (!go && matches!(base, "qwen3.6-plus" | "qwen3.5-plus" | "union-alpha"));
        return Some(if responses || (!go && opencode_muse_spark(base)) || (flexible && source == Responses) {
            (if go { "/inference/go/openai/v1/responses" } else { "/zen/v1/responses" }, Responses)
        } else if (go && matches!(base, "qwen4-max" | "claude-haiku-5-5"))
            || (source == Claude && (flexible || messages))
        {
            (if go { "/inference/go/anthropic/v1/messages" } else { "/zen/v1/messages" }, Claude)
        } else {
            (if go { "/inference/go/openai/v1/chat/completions" } else { "/zen/v1/chat/completions" }, OpenAi)
        });
    }
    if matches!(base, "union-alpha" | "minimax-m2.1-free" | "minimax-m2.5-free" | "minimax-m3-free"
        | "qwen3.6-plus-free" | "qwen4-max-free") {
        return Some(("/inference/anthropic/v1/messages", RequestFormat::Claude));
    }
    if opencode_muse_spark(base) || opencode_muse(base, &["muse-ember", "muse_ember", "museember"])
        || matches!(base, "crouton-alpha-free" | "muse-ember-1.1-free" | "tinsel-alpha-free") {
        Some(("/inference/openai/v1/responses", RequestFormat::Responses))
    } else {
        Some(("/inference/openai/v1/chat/completions", RequestFormat::OpenAi))
    }
}

// Only transport overrides; endpoint and model selection belong to the catalog.
fn config(id: &str) -> Value {
    use serde_json::json;
    match id {
        "tokenharbor" | "vercel-ai-gateway" => json!({"retry":{"429":2}}),
        "claude" => json!({"retry":{"502":{"attempts":1,"delayMs":0}}}),
        "opendesign-go" => json!({"timeoutMs":180000,"retry":{"502":1}}),
        "nvidia" => json!({"timeoutMs":90000}),
        "grok-cli" => json!({"retry":{"429":2,"502":{"attempts":2,"delayMs":1500},"503":{"attempts":2,"delayMs":1500}}}),
        "qoder" | "qoder-cn" => json!({"timeoutMs":120000}),
        _ => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::{NetworkPolicy, RequestFormat, is_openai_compatible_chat, prepare};
    use serde_json::json;

    #[test]
    fn stored_api_type_overrides_legacy_id() {
        let chat = "openai-compatible-chat-1";
        let responses = "openai-compatible-responses-1";
        for (data, expected_chat) in [
            (json!({}), false),
            (json!({"apiType":"responses"}), false),
            (json!({"apiType":"chat"}), true),
        ] {
            assert_eq!(is_openai_compatible_chat(responses, &data), expected_chat, "{data}");
        }
        assert!(!is_openai_compatible_chat(chat, &json!({"apiType":"responses"})));
        assert!(is_openai_compatible_chat(chat, &json!({})));
        for data in [json!({"apiType":"unknown"}), json!({"apiType":false})] {
            assert!(is_openai_compatible_chat(chat, &data));
            assert!(!is_openai_compatible_chat(responses, &data));
        }
        assert!(!is_openai_compatible_chat("anthropic-compatible-1", &json!({"apiType":"chat"})));
    }

    #[test]
    fn compatible_transport_uses_connection_not_body() {
        let policy = NetworkPolicy::default();
        for (provider, api_type, path) in [
            ("openai-compatible-responses-1", "chat", "chat/completions"),
            ("openai-compatible-chat-1", "responses", "responses"),
        ] {
            let credentials = json!({"apiKey":"dummy", "providerSpecificData":{
                "apiType":api_type, "baseUrl":"https://selected.invalid/v1/"
            }});
            let body = json!({"baseUrl":"https://other.invalid", "providerSpecificData":{
                "baseUrl":"https://other.invalid", "apiType":"unknown"
            }});
            let request = prepare(provider, RequestFormat::OpenAi, "model", body, false, &credentials, &policy, &mut Default::default()).unwrap();
            assert!(!request.fixed);
            assert_eq!(request.urls.len(), 1);
            assert_eq!(request.urls[0].as_str(), format!("https://selected.invalid/v1/{path}"));
            assert!(request.headers[reqwest::header::AUTHORIZATION].is_sensitive());
        }
    }

    #[test]
    fn fixed_key_never_targets_a_connection_override() {
        let policy = NetworkPolicy::default();
        let credentials = json!({"apiKey":"dummy", "providerSpecificData":{
            "baseUrl":"https://other.invalid", "baseUrls":["https://fallback.invalid"]
        }});
        let request = prepare("openai", RequestFormat::OpenAi, "model", json!({}), true, &credentials, &policy, &mut Default::default()).unwrap();
        assert!(request.fixed);
        assert_eq!(request.urls.len(), 1);
        assert_eq!(request.urls[0].as_str(), "https://api.openai.com/v1/chat/completions");
        assert_eq!(request.headers[reqwest::header::AUTHORIZATION], "Bearer dummy");
    }
}
