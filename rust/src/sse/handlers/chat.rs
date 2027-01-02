use super::{
    Failure, Result, auth, chat_core, combo,
    model::{self, Catalog},
};
use crate::lib::oauth::{FlowError, Provider, RefreshError, check_and_refresh_token};
use crate::open_sse::{executors::GOOGLE_AI_PLAN, translator::RequestFormat};
use axum::{
    http::{HeaderMap, Uri},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sqlx::SqlitePool;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU16, Ordering},
    },
};

const OAUTH_REFRESH_UNAVAILABLE: &str = "OAuth refresh unavailable";

#[path = "../services/fusion/mod.rs"]
mod fusion;

#[derive(Default)]
struct Rotation {
    index: usize,
    count: u64,
}

static ROTATION: LazyLock<Mutex<HashMap<String, Rotation>>> = LazyLock::new(Default::default);

#[derive(Clone, Copy)]
struct UnverifiedGooglePlan;

impl crate::ModelOps {
    pub(crate) fn google_plan_unverified(response: &Response) -> bool {
        response.extensions().get::<UnverifiedGooglePlan>().is_some()
    }

    pub(crate) fn reset_combo_rotation(name: &str) {
        ROTATION
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(name);
        Self::reset_combo_sessions(Some(name));
    }

    pub(crate) fn reset_all_combo_rotations() {
        ROTATION.lock().unwrap_or_else(|err| err.into_inner()).clear();
        Self::reset_combo_sessions(None);
    }

    pub(crate) fn rotate_combo<T>(name: &str, members: &mut [T], limit: &Value) {
        if members.len() < 2 {
            return;
        }
        let sticky = limit
            .as_u64()
            .or_else(|| limit.as_str()?.trim().parse().ok())
            .unwrap_or(1)
            .max(1);
        let mut state = ROTATION.lock().unwrap_or_else(|err| err.into_inner());
        let turn = state.entry(name.to_owned()).or_default();
        turn.index %= members.len();
        members.rotate_left(turn.index);
        turn.count = turn.count.saturating_add(1);
        if turn.count >= sticky {
            turn.index = (turn.index + 1) % members.len();
            turn.count = 0;
        }
    }

    pub(crate) async fn kimchi_anthropic(pool: &SqlitePool, model: &str) -> bool {
        let raw = sqlx::query_scalar::<_, String>(
            "SELECT value FROM kv WHERE scope='providerModels' AND key='kimchi'",
        )
        .fetch_optional(pool)
        .await;
        let raw = match raw {
            Ok(Some(raw)) => raw,
            Ok(None) => return false,
            Err(_) => {
                tracing::warn!("Kimchi catalog unavailable");
                return false;
            }
        };
        let Ok(entry) = serde_json::from_str::<Value>(&raw) else { return false };
        if !Self::valid_catalog("kimchi", &entry) {
            return false;
        }
        let Some(rows) = entry["models"].as_array() else { return false };
        let id = model.rsplit('/').next().unwrap_or(model);
        rows.iter().rev().find(|row| row["id"] == id)
            .or_else(|| rows.iter().rev().find(|row| {
                row["id"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(id))
            }))
            .is_some_and(|row| {
                row["provider"] == "anthropic" || row["upstreamProvider"] == "anthropic"
                    || row["capabilities"]["upstreamProvider"] == "anthropic"
            })
    }
}

async fn current_account(pool: &SqlitePool, id: &str, provider: &str) -> Result<Option<Value>> {
    Ok(crate::db::get_provider_connection_by_id(pool, id)
        .await?
        .filter(|row| row["provider"] == provider && row["isActive"] == true))
}

pub(super) async fn refresh_account(
    pool: &SqlitePool,
    row: &Value,
    force: bool,
) -> Result<Option<Value>> {
    let (Some(id), Some(provider)) = (row["id"].as_str(), row["provider"].as_str()) else {
        return Ok(None);
    };
    match check_and_refresh_token(pool, row, force).await {
        Ok(false) => return Ok(None),
        Ok(true) => (),
        Err(RefreshError::Conflict | RefreshError::Flow(FlowError::NotFound | FlowError::Identity)) => {
            return Err(Failure(503, "OAuth connection changed".into()));
        }
        Err(_) => {
            tracing::warn!("OAuth refresh unavailable");
            return Ok(None);
        }
    }
    let latest = current_account(pool, id, provider)
        .await?
        .filter(|v| v["id"] == id && v["authType"] == "oauth" && auth::same_account(row, v))
        .ok_or_else(|| Failure(503, "OAuth connection unavailable".into()))?;
    if force
        && latest["accessToken"] == row["accessToken"]
        && latest["providerSpecificData"]["copilotToken"]
            == row["providerSpecificData"]["copilotToken"]
    {
        return Ok(None);
    }
    Ok(Some(latest))
}

fn model_locked(row: &Value, model: &str) -> bool {
    auth::model_lock_until(row, model).is_some_and(|until| until > chrono::Utc::now())
}

pub(super) async fn refresh_chat(
    pool: &SqlitePool,
    row: &Value,
    force: bool,
) -> Result<Option<Value>> {
    let changed = || Failure(503, "OAuth connection changed".into());
    let id = row["id"].as_str().ok_or_else(changed)?;
    let provider = row["provider"].as_str().ok_or_else(changed)?;
    let mut delays = [1, 2].into_iter();
    loop {
        let mut conflict = false;
        let mut login_required = false;
        let retryable = match RefreshError::chat_retry_needed(pool, row, force).await {
            Ok(retryable) => retryable,
            Err(RefreshError::Reauthorize) => {
                login_required = true;
                false
            }
            Err(RefreshError::Flow(FlowError::Unavailable)) if provider == GOOGLE_AI_PLAN => {
                if force {
                    let _ = FORCED_PLAN_REFRESH.try_with(|error| error.set(Some(500)));
                }
                return Err(plan_refresh_failure(500));
            }
            Err(RefreshError::Flow(FlowError::Upstream)) if provider == GOOGLE_AI_PLAN => {
                if force {
                    let _ = FORCED_PLAN_REFRESH.try_with(|error| error.set(Some(502)));
                }
                return Err(plan_refresh_failure(502));
            }
            Err(RefreshError::Conflict) => {
                conflict = true;
                false
            }
            Err(RefreshError::Flow(FlowError::NotFound | FlowError::Identity)) => {
                return Err(changed());
            }
            Err(_) => {
                tracing::warn!("OAuth refresh unavailable");
                false
            }
        };
        // Even a skipped or failed refresh can have waited behind a different writer.
        let latest = current_account(pool, id, provider)
            .await?
            .filter(|v| v["id"] == id && v["authType"] == "oauth" && auth::same_account(row, v))
            .ok_or_else(changed)?;
        let renewed = auth::chat_token(&latest).is_some_and(|token| Some(token) != auth::chat_token(row));
        // A competing refresh may have won the grant while this turn waited.
        if conflict && !renewed {
            return if force { Err(changed()) } else { Ok(None) };
        }
        if !force && RefreshError::chat_access_expired(&latest) {
            if retryable && latest["refreshToken"] == row["refreshToken"]
                && let Some(seconds) = delays.next()
            {
                tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
                continue;
            }
            return Err(if login_required {
                Failure(401, "OAuth login required".into())
            } else {
                Failure(502, OAUTH_REFRESH_UNAVAILABLE.into())
            });
        }
        // A forced refresh on a locked or disabled model must fail over, not abort the request.
        let model_unusable = force && renewed && REFRESH_MODELS.try_with(|(requested, model)| {
            !auth::model_enabled(provider, requested, &latest) || model_locked(&latest, model)
        }).unwrap_or(false);
        if model_unusable {
            return Ok(None);
        }
        if !force || renewed {
            return Ok(Some(latest));
        }
        if !retryable || latest["refreshToken"] != row["refreshToken"] {
            return Ok(None);
        }
        let Some(seconds) = delays.next() else { return Ok(None) };
        tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
    }
}

const COMPACT_HEADER: &str = "x-9router-compact-model";
const MAX_COMPACT_MODEL_LENGTH: usize = 512;

fn native_passthrough(headers: &HeaderMap, body: &Value, provider: &str) -> bool {
    if body["userAgent"] == "antigravity" {
        return provider == "antigravity";
    }
    let header = |key: &str| headers.get(key).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let ua = header("user-agent").to_ascii_lowercase();
    if ua.contains("githubcopilotchat")
        || header("openai-intent").eq_ignore_ascii_case("conversation-panel")
        || header("x-initiator").eq_ignore_ascii_case("user")
    {
        return false;
    }
    if ua.contains("claude-cli") || ua.contains("claude-code") || header("x-app").eq_ignore_ascii_case("cli") {
        return matches!(provider, "claude" | "anthropic") || provider.starts_with("anthropic-compatible");
    }
    if ua.contains("gemini-cli") {
        return provider == "gemini-cli";
    }
    provider == "codex" && (["codex-tui", "codex-cli", "codex_cli_rs", "codex desktop"]
        .iter().any(|hint| ua.contains(*hint))
        || header("originator").to_ascii_lowercase().starts_with("codex_"))
}

// Combo error priority follows the raw provider prefix, not a resolved model alias.
fn claude_member(name: &str) -> bool {
    name.split_once('/').is_some_and(|(prefix, _)| {
        crate::open_sse::providers::model_provider_id(prefix) == Some("claude")
    })
}

fn claude_compact_model<'a>(headers: &'a HeaderMap, body: &Value) -> Option<&'a str> {
    // Duplicate hints are ambiguous, just like comma-joined header values.
    let single = |key: &str| {
        let mut values = headers.get_all(key).into_iter();
        let Some(value) = values.next() else { return Some("") };
        let value = value.to_str().ok()?;
        values.next().is_none().then_some(value)
    };
    let target = single(COMPACT_HEADER)?;
    if target.len() > MAX_COMPACT_MODEL_LENGTH
        || !target.bytes().all(|b| (0x20..=0x7e).contains(&b))
        || target.contains(',')
        || model::strip_marker(target).trim().is_empty()
        || !matches!(single("x-claude-code-compaction")?, "auto" | "manual" | "reactive")
        || !matches!(single("x-claude-code-request-class")?, "" | "compaction")
    {
        return None;
    }
    let ua = single("user-agent")?.to_ascii_lowercase();
    if body["userAgent"] == "antigravity"
        || ua.contains("githubcopilotchat")
        || single("openai-intent")?.eq_ignore_ascii_case("conversation-panel")
        || single("x-initiator")?.eq_ignore_ascii_case("user")
    {
        return None;
    }
    (ua.contains("claude-cli")
        || ua.contains("claude-code")
        || single("x-app")?.eq_ignore_ascii_case("cli"))
        .then(|| target.trim())
}

pub(super) async fn handle(
    pool: &SqlitePool,
    uri: Uri,
    headers: &HeaderMap,
    body: Value,
) -> Result<Response> {
    handle_with_endpoint(pool, &uri, headers, body, uri.path()).await
}

pub(super) async fn handle_with_endpoint(
    pool: &SqlitePool,
    uri: &Uri,
    headers: &HeaderMap,
    body: Value,
    endpoint: &str,
) -> Result<Response> {
    dispatch(pool, uri, headers, body, endpoint, false).await
}

pub(super) async fn handle_dashboard(
    pool: &SqlitePool,
    headers: &HeaderMap,
    body: Value,
) -> Result<Response> {
    let uri: Uri = "/api/v1/chat/completions".parse().expect("static chat endpoint");
    dispatch(pool, &uri, headers, body, uri.path(), true).await
}

async fn dispatch(
    pool: &SqlitePool,
    uri: &Uri,
    headers: &HeaderMap,
    mut body: Value,
    endpoint: &str,
    dashboard: bool,
) -> Result<Response> {
    let path = uri.path().strip_prefix("/api").unwrap_or(uri.path());
    let source = match path {
        "/v1/messages" => RequestFormat::Claude,
        "/v1/responses" | "/v1/responses/compact" => RequestFormat::Responses,
        "/v1/chat/completions" if !body["input"].is_array() => {
            match RequestFormat::detect_source(&body) {
                Some(RequestFormat::Responses) => RequestFormat::Responses,
                // JS detects after qualifying the model, so multimodal blocks alone do not imply Claude.
                Some(RequestFormat::Claude) if body.get("system").is_some()
                    || body["anthropic_version"].as_str().is_some_and(|v| !v.is_empty()) => RequestFormat::Claude,
                Some(RequestFormat::Gemini) if body["contents"].is_array()
                    && body.get("messages").is_none_or(Value::is_array)
                    && !(body["userAgent"] == "antigravity" && body.get("request").is_some()) => RequestFormat::Gemini,
                _ => RequestFormat::OpenAi,
            }
        }
        _ => RequestFormat::OpenAi,
    };
    let cfg = auth::settings(pool).await?;
    let key = if dashboard {
        None
    } else {
        auth::authenticate(pool, headers, uri, &cfg).await?
    };
    if let Some(fields) = body.as_object_mut() {
        fields.remove("_compact");
        if path == "/v1/responses/compact" {
            fields.insert("_compact".into(), true.into());
        }
    }
    let original_raw = body["model"].as_str().unwrap_or_default();
    let original = model::strip_marker(original_raw);
    if original.is_empty() {
        tracing::warn!(target: "CHAT", "Missing model");
        return Err(Failure(400, "Missing model".into()));
    }
    let allow = if dashboard {
        None
    } else {
        match auth::key_access(pool, key.as_deref()).await? {
            auth::KeyAccess::Allowed(list) => list,
            auth::KeyAccess::Expired(message) => {
                return Ok(super::key_limit_response(
                    axum::http::StatusCode::UNAUTHORIZED,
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
                return Ok(super::key_limit_response(
                    axum::http::StatusCode::TOO_MANY_REQUESTS,
                    "rate_limit_error",
                    "quota_exceeded",
                    message,
                    retry_after,
                ));
            }
        }
    };
    let catalog = Catalog::load(pool).await?;
    let authorize = |name: &str| -> Result<()> {
        let Some(list) = &allow else { return Ok(()) };
        let allowed = if catalog.combos.contains_key(name) {
            Ok(list.iter().any(|entry| name.eq_ignore_ascii_case(entry.trim())))
        } else {
            catalog.allowed(name, list)
        };
        match allowed {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(Failure(400, _)) if name != original => {}
            Err(error) => return Err(error),
        }
        Err(Failure(
            403,
            format!(r#"This API key is not allowed to use model "{name}""#),
        ))
    };
    authorize(original)?;
    let (name, marked) = if path == "/v1/messages"
        && headers.contains_key(COMPACT_HEADER)
        && let Some(raw) = claude_compact_model(headers, &body)
    {
        let target = model::strip_marker(raw);
        if target != original {
            authorize(target)?;
        }
        body["model"] = target.into();
        (target, raw != target)
    } else {
        (original, original_raw != original)
    };
    let mut filtered;
    let headers = if headers.contains_key(COMPACT_HEADER) {
        filtered = headers.clone();
        filtered.remove(COMPACT_HEADER);
        &filtered
    } else {
        headers
    };
    // Local CLI replies follow the body format after both model access checks.
    if matches!(path, "/v1/chat/completions" | "/v1/messages")
        && let Some(response) = chat_core::naming(headers, &cfg, &body, name)
    {
        return Ok(response);
    }
    let buddy = tokio::sync::OnceCell::new();
    let chat = Chat {
        pool,
        endpoint,
        headers,
        source,
        catalog: &catalog,
        buddy: &buddy,
        cfg: &cfg,
        key: &key,
        allow: allow.as_deref(),
        panel_member: None,
        depth: 0,
        panel: false,
        panel_deadline: None,
        outer_fallback: false,
        plan_refresh_error: &AtomicU16::new(u16::MAX),
        plan_unverified: &AtomicBool::new(false),
        partial_limit: &AtomicBool::new(false),
        gemini_continued: &Arc::default(),
    };
    let routes = combo::Routes::new(name, &catalog, &cfg, &body, allow.as_deref())
        .with_session(headers, &body);
    let requested_model = (marked && !routes.is_combo()).then(|| {
        let id = name.split_once('/').map_or(name, |(_, id)| id);
        format!("{id}[1m]")
    });
    match chat.route(routes, &body, requested_model.as_deref()).await {
        Err(error @ Failure(503, _))
            if path == "/v1/chat/completions" && chat.plan_unverified.load(Ordering::Relaxed) =>
        {
            let mut response = error.into_response();
            response.extensions_mut().insert(UnverifiedGooglePlan);
            Ok(response)
        }
        result => result,
    }
}

#[derive(Clone, Copy)]
struct Chat<'a> {
    pool: &'a SqlitePool,
    endpoint: &'a str,
    headers: &'a HeaderMap,
    source: RequestFormat,
    catalog: &'a Catalog,
    buddy: &'a tokio::sync::OnceCell<Box<dyn Fn(&str, &str) -> Option<Value> + Send + Sync>>,
    cfg: &'a Value,
    key: &'a Option<String>,
    allow: Option<&'a [String]>,
    panel_member: Option<&'a str>,
    depth: usize,
    panel: bool,
    panel_deadline: Option<tokio::time::Instant>,
    outer_fallback: bool,
    plan_refresh_error: &'a AtomicU16,
    plan_unverified: &'a AtomicBool,
    partial_limit: &'a AtomicBool,
    gemini_continued: &'a Arc<AtomicBool>,
}

// Propagate even when a panel deadline cancels this child before it returns.
struct ChildScope<'a> {
    parent: &'a AtomicBool,
    continued: Arc<AtomicBool>,
}

impl Drop for ChildScope<'_> {
    fn drop(&mut self) {
        if self.continued.load(Ordering::Relaxed) {
            self.parent.store(true, Ordering::Relaxed);
        }
    }
}

// The core wraps forced refresh failures in Stop, just like transport failures.
tokio::task_local! {
    static REFRESH_MODELS: (String, String);
    static FORCED_PLAN_REFRESH: std::cell::Cell<Option<u16>>;
    pub(super) static ACCOUNT_CHANGED: bool;
}

fn plan_refresh_failure(status: u16) -> Failure {
    Failure(status, "Google AI Plan refresh unavailable".into())
}

fn partial_limit_failure() -> Failure {
    Failure(429, "[429]: Upstream request failed".into())
}

impl Chat<'_> {
    fn block_plan_refresh(&self, status: u16) -> Failure {
        // Keep internal failures ahead of temporary failures from concurrent panel members.
        self.plan_refresh_error.fetch_min(status, Ordering::Relaxed);
        plan_refresh_failure(status)
    }

    fn block_unverified_plan(&self) -> Failure {
        self.plan_unverified.store(true, Ordering::Relaxed);
        Failure(503, "Google AI Plan subscription not verified".into())
    }

    fn check_partial_limit(&self) -> Result<()> {
        // Fusion can replace a child failure with a successful vote or an aggregate error.
        let status = self.plan_refresh_error.load(Ordering::Relaxed);
        if status != u16::MAX {
            return Err(plan_refresh_failure(status));
        }
        if self.plan_unverified.load(Ordering::Relaxed) {
            return Err(self.block_unverified_plan());
        }
        if self.partial_limit.load(Ordering::Relaxed) {
            return Err(partial_limit_failure());
        }
        Ok(())
    }

    fn check_replay(&self) -> Result<()> {
        self.check_partial_limit()?;
        if self.panel_deadline.is_some_and(|until| tokio::time::Instant::now() >= until) {
            return Err(Failure(504, "Gateway timeout".into()));
        }
        if self.gemini_continued.load(Ordering::Relaxed) {
            return Err(Failure(502, "Upstream continuation interrupted".into()));
        }
        Ok(())
    }

    fn panel_grant(&self, seat: &combo::Seat<'_>, name: &str) -> Result<bool> {
        let Some(list) = self.allow else { return Ok(false) };
        if !seat.panel.contains(&name) || (!seat.inherited && !self.catalog.allowed(seat.name, list)?) {
            return Ok(false);
        }
        Ok(self.catalog.combos.get(seat.name).and_then(Value::as_array)
            .is_some_and(|members| members.iter().any(|item| item.as_str() == Some(name))))
    }

    fn check(&self, name: &str) -> Result<()> {
        if let Some(list) = self.allow
            && !self.catalog.allowed(name, list)?
        {
            return Err(Failure(403, "Fusion model not allowed".into()));
        }
        Ok(())
    }

    fn child<'a>(
        &'a self,
        parent: &'a combo::Seat<'a>,
        name: &'a str,
        body: &'a Value,
        panel: bool,
    ) -> futures_util::future::BoxFuture<'a, Result<(Response, bool)>> {
        Box::pin(async move {
            self.check_partial_limit()?;
            let scope = ChildScope {
                parent: self.gemini_continued,
                continued: Arc::default(),
            };
            let granted = self.panel_grant(parent, name)?;
            let child = Chat {
                panel_member: granted.then_some(name),
                gemini_continued: &scope.continued,
                depth: self.depth + 1,
                panel: self.panel || panel,
                ..*self
            };
            let routes = combo::Routes::new(name, self.catalog, self.cfg, body, self.allow)
                .inside_fusion(parent, granted);
            let response = child.route(routes, body, None).await?;
            Ok((response, scope.continued.load(Ordering::Relaxed)))
        })
    }

    async fn route(
        &self,
        mut routes: combo::Routes<'_>,
        body: &Value,
        requested_model: Option<&str>,
    ) -> Result<Response> {
        let Self {
            pool,
            endpoint,
            headers,
            source,
            catalog,
            ..
        } = *self;
        let mut errors = combo::ChatErrors::default();
        let mut earliest_unlock = combo::RetryAfter::default();
        while let Some(route) = routes.next_chat(pool, &mut errors).await {
            let current = &mut errors.current;
            let seat = match route {
                Ok(seat) => seat,
                Err(e) if e.0 == 400 => {
                    current.request(e, None);
                    continue;
                }
                Err(e) => return Err(e),
            };
            let name = seat.name;
            if !seat.panel.is_empty() {
                let mut delay = None;
                let branch = Chat {
                    outer_fallback: self.outer_fallback || routes.has_next(),
                    ..*self
                };
                let outcome = fusion::run(&branch, &seat, body).await;
                // Fusion may discard a panel error or replace it with an aggregate 503.
                if let Err(e) = self.check_partial_limit() {
                    routes.failed(&seat, true);
                    return Err(e);
                }
                let mut exhausted = false;
                let failure = match outcome {
                    Ok(response) if response.status().is_success() => return Ok(response),
                    Ok(mut response) => {
                        if let Some(Exhausted(error, retry)) = response.extensions_mut().remove() {
                            if let Some(until) = retry { earliest_unlock.record_until(until); }
                            delay = response.headers().get(axum::http::header::RETRY_AFTER).cloned();
                            exhausted = true;
                            error
                        } else if let Some(RequestFailure(status, message, retry)) =
                            response.extensions_mut().remove()
                        {
                            delay = Some(retry);
                            Failure(status, message)
                        } else {
                            let status = response.status();
                            Failure(status.as_u16(), status.to_string())
                        }
                    }
                    Err(e) => e,
                };
                if self.gemini_continued.load(Ordering::Relaxed) {
                    routes.failed(&seat, true);
                    return Err(failure);
                }
                let request_scoped = !exhausted && matches!(failure.0, 400..=499)
                    && !matches!(failure.0, 401..=404 | 429);
                if !exhausted && !request_scoped && !matches!(failure.0, 404 | 429 | 503) {
                    routes.failed(&seat, true);
                    return match delay {
                        Some(delay) => Ok(request_failure(failure, delay, self.depth)),
                        None => Err(failure),
                    };
                }
                routes.failed(&seat, false);
                if request_scoped {
                    current.request(failure, delay);
                } else {
                    if let Some(value) = delay { earliest_unlock.record(&value); }
                    current.fallback(failure);
                }
                continue;
            }
            if self.depth > 0 && !seat.inherited && self.panel_member != Some(name) {
                self.check(name)?;
            }
            let request = seat.request(body);
            let single = self.depth == 0 && !routes.is_combo();
            let mut account_error: Option<(Failure, Option<axum::http::HeaderValue>)> = None;
            let mut combo_wait = None;
            let (provider, model) = match catalog.resolve(name) {
                Ok(target) => target,
                Err(e) if e.0 == 400 => {
                    routes.failed(&seat, false);
                    current.request(e, None);
                    continue;
                }
                Err(e) => {
                    routes.failed(&seat, true);
                    return Err(e);
                }
            };
            if matches!(provider.as_str(), "chatgpt-web" | "deepseek-web" | "gemini-web" | "grok-web" | "muse-web")
                && !crate::open_sse::providers::model_matches(&provider, &model, "llm")
            {
                let e = Failure(400, format!("Unknown model \"{model}\" for provider \"{provider}\""));
                routes.failed(&seat, false);
                current.request(e, None);
                continue;
            }
            // Acquire only at a leaf so nested panels cannot deadlock each other.
            let _slot = if self.panel && let Some(slots) = fusion::SLOTS.as_ref() {
                Some(
                    slots.acquire()
                        .await
                        .map_err(|_| Failure(503, "Fusion unavailable".into()))?,
                )
            } else {
                None
            };
            let input_caps = if native_passthrough(headers, &request, &provider) {
                None
            } else {
                Some(
                    crate::ModelOps::with_buddy_input(
                        pool,
                        &provider,
                        &model,
                        self.buddy,
                        catalog.input_caps(pool, &provider, &model),
                    )
                    .await,
                )
            };
            let kimchi_backed = provider == "kimchi"
                && crate::ModelOps::kimchi_anthropic(pool, &model).await;
            let requested_model = requested_model.unwrap_or(&model);
            let plan = provider == GOOGLE_AI_PLAN;
            let mut excluded = HashSet::new();
            let mut deadlines = Vec::new();
            loop {
                let settings = auth::settings(pool).await?;
                let selection = auth::select_with_deadlines(
                    pool,
                    &provider,
                    &model,
                    &excluded,
                    &settings,
                    &mut deadlines,
                    auth::Selection::Chat {
                        requested_model,
                        // For Plan, reserve 404 for an empty active pool; filtered grants yield 503.
                        not_found_if_filtered: !plan && (self.depth == 0 || routes.is_combo()),
                    },
                )
                .await;
                let mut account = match selection {
                    Ok(account) => {
                        combo_wait = None;
                        account
                    }
                    Err(e) if matches!(e.0, 401 | 403 | 404 | 429 | 503) => {
                        let cause = account_error.as_ref().map_or(e.0, |(failure, _)| failure.0);
                        tracing::warn!(target: "AUTH", "No more accounts available ({})", cause);
                        // A lock or a failed verified attempt is not evidence of a missing grant.
                        if plan && e.0 == 503 && excluded.is_empty() && deadlines.is_empty() {
                            routes.failed(&seat, true);
                            return Err(self.block_unverified_plan());
                        }
                        let now = chrono::Utc::now();
                        let retry = deadlines.iter().copied().filter(|t| *t > now).min();
                        let failure = if let Some(until) = retry {
                            // The account keeps its original errorCode; a locked pool is unavailable.
                            let message = account_error
                                .map(|(failure, _)| failure.1)
                                .filter(|message| !message.is_empty())
                                .unwrap_or(e.1);
                            let message = format!("[{provider}/{model}] {message}");
                            if single {
                                let (message, seconds) = unavailable_message(message, until - now);
                                return Ok(unavailable(503, message, seconds));
                            }
                            if self.depth > 0 {
                                earliest_unlock.record_until(until);
                                Failure(503, message)
                            } else {
                                // A plain combo keeps the last member message, not its Retry-After header.
                                Failure(503, unavailable_message(message, until - now).0)
                            }
                        } else {
                            let (failure, delay) = account_error.unwrap_or((e, None));
                            if single && let Some(delay) = delay {
                                routes.failed(&seat, false);
                                return Ok(with_retry_after(failure, delay));
                            }
                            failure
                        };
                        current.fallback(failure);
                        break;
                    }
                    Err(e) => {
                        routes.failed(&seat, true);
                        return Err(e);
                    }
                };
                if plan && account.id == "noauth" {
                    routes.failed(&seat, true);
                    return Err(self.block_unverified_plan());
                }
                if account.id == "noauth" && (self.depth > 0 || provider != "opencode") {
                    current.fallback(Failure(503, "Fusion requires a configured account".into()));
                    break;
                }
                let mut credentials = if account.id == "noauth" {
                    account.data.clone()
                } else if let Some(row) = current_account(pool, &account.id, &provider).await?
                    && auth::same_account(&account.data, &row)
                {
                    row
                } else {
                    excluded.insert(account.id);
                    continue;
                };
                if credentials["authType"] == "oauth"
                    && (settings["outboundProxyEnabled"] != true
                        || matches!(provider.as_str(), "claude" | "antigravity" | "codex" | "github" | "gemini-cli" | "kiro" | "cline" | "clinepass" | "cursor" | "grok-cli" | "gcli" | "qoder" | "qoder-cn" | "muse" | "glm" | "kilocode"))
                {
                    match refresh_chat(pool, &credentials, false).await {
                        Ok(Some(latest)) => credentials = latest,
                        Ok(None) => {
                            excluded.insert(account.id);
                            continue;
                        }
                        Err(e @ Failure(401 | 502, _)) if !plan => {
                            excluded.insert(account.id);
                            account_error = Some((e, None));
                            continue;
                        }
                        Err(Failure(status @ (500 | 502), _)) if plan => {
                            routes.failed(&seat, true);
                            return Err(self.block_plan_refresh(status));
                        }
                        Err(Failure(503, _)) if plan && Provider::verified_plan_token(&credentials).is_none() => {
                            routes.failed(&seat, true);
                            return Err(self.block_unverified_plan());
                        }
                        // Reselect only before dispatch, never replay an in-flight turn here.
                        Err(Failure(503, _))
                            if current_account(pool, &account.id, &provider).await?
                                .is_none_or(|v| !auth::same_account(&credentials, &v))
                                && excluded.insert(account.id.clone()) => continue,
                        Err(e) => return Err(e),
                    }
                }
                if plan && Provider::verified_plan_token(&credentials).is_none() {
                    routes.failed(&seat, true);
                    return Err(self.block_unverified_plan());
                }
                if !auth::model_enabled(&provider, requested_model, &credentials)
                    || model_locked(&credentials, &model)
                {
                    excluded.insert(account.id);
                    continue;
                }
                if let Some((failure, _)) = &account_error {
                    tracing::warn!(target: "FALLBACK", "⇄ ACCOUNT UNAVAILABLE ({}) → NEXT ACCOUNT", failure.0);
                }
                if matches!(provider.as_str(), "gemini-cli" | "antigravity") {
                    match Provider::ensure_chat_project(pool, &credentials).await {
                        Ok(latest) => credentials = latest,
                        Err(_) => {
                            excluded.insert(account.id);
                            account_error = Some((Failure(503, "Google project unavailable".into()), None));
                            continue;
                        }
                    }
                }
                account.data = credentials;
                let attempt = chat_core::Attempt {
                    input_caps: input_caps.as_ref(),
                    reasoning: catalog.declared_reasoning(&provider, &model),
                    gemini_continued: Some(self.gemini_continued),
                    gemini_thinking: Some(crate::ModelOps::gemini_thinking),
                    source,
                    provider: &provider,
                    model: &model,
                    account: &account.data,
                    settings: &settings,
                    body: &request,
                    has_fallback: routes.has_next() || self.outer_fallback,
                    headers,
                };
                let usage = chat_core::Usage {
                    pool: pool.clone(),
                    provider: provider.clone(),
                    model: model.clone(),
                    connection: account.id.clone(),
                    endpoint: endpoint.into(),
                    key: self.key.clone(),
                };
                self.check_replay()?;
                struct PendingTurn<'a> {
                    blocked: Option<&'a AtomicBool>,
                    live: Option<crate::api::usage::PendingRequest>,
                }
                impl Drop for PendingTurn<'_> {
                    fn drop(&mut self) {
                        // A cancelled panel cannot tell whether the provider accepted the turn.
                        if let Some(blocked) = self.blocked {
                            blocked.store(true, Ordering::Relaxed);
                        }
                        if let Some(request) = self.live.take() {
                            request.finish(true);
                        }
                    }
                }
                let mut turn = PendingTurn {
                    blocked: (provider == "commandcode")
                        .then_some(self.gemini_continued.as_ref()),
                    live: None,
                };
                let mut retried_account = None;
                let dispatch = ACCOUNT_CHANGED.scope(
                    !excluded.is_empty(),
                    REFRESH_MODELS.scope(
                        (requested_model.to_owned(), model.to_owned()),
                        chat_core::run(attempt, usage, &mut turn.live, kimchi_backed, &mut retried_account),
                    ),
                );
                let (result, refresh_failure) = if plan {
                    FORCED_PLAN_REFRESH.scope(std::cell::Cell::new(None), async move {
                        let result = dispatch.await;
                        (result, FORCED_PLAN_REFRESH.with(std::cell::Cell::get))
                    }).await
                } else {
                    (dispatch.await, None)
                };
                if !matches!(&result, Err(chat_core::Error::Stop(_))) {
                    turn.blocked = None;
                }
                // A committed stream owns its guard until completion or disconnect.
                if let Some(request) = turn.live.take() {
                    request.finish(result.is_err());
                }
                drop(turn);
                if let Some(latest) = retried_account {
                    account.data = latest;
                }
                if let Some(status) = refresh_failure {
                    routes.failed(&seat, true);
                    return Err(self.block_plan_refresh(status));
                }
                // A refresh or expiry may invalidate the grant while dispatch is in flight.
                if plan && result.is_err() && Provider::verified_plan_token(&account.data).is_none() {
                    // A successful forced refresh replaces the original binding.
                    let renewed = current_account(pool, &account.id, &provider).await?
                        .is_some_and(|row| auth::same_account(&account.data, &row)
                            && Provider::verified_plan_token(&row).is_some());
                    if !renewed {
                        routes.failed(&seat, true);
                        return Err(self.block_unverified_plan());
                    }
                }
                let ag = provider == "antigravity" && account.id != "noauth"
                    && !matches!(&result, Err(chat_core::Error::Stop(_)))
                    && match current_account(pool, &account.id, &provider).await {
                        Ok(Some(row)) => auth::same_account(&account.data, &row),
                        Ok(None) => false,
                        Err(_) => {
                            tracing::warn!("Account state check failed");
                            false
                        }
                    };
                match result {
                    Ok(response) => {
                        if ag {
                            crate::api::usage::ag_success(&account.id, &model);
                        }
                        if account.id != "noauth" && auth::update_state(pool, &account, &model, None)
                            .await
                            .is_err()
                        {
                            tracing::warn!("Account state cleanup failed");
                        }
                        return Ok(response);
                    }
                    Err(chat_core::Error::PartialRateLimit) => {
                        self.partial_limit.store(true, Ordering::Relaxed);
                        routes.failed(&seat, true);
                        return Err(partial_limit_failure());
                    }
                    Err(chat_core::Error::Stop(e)) => {
                        // A panel leaf must not block the other members or the judge.
                        if self.depth > 0 && !self.panel && (e.0 != 504 || e.1 != "Gateway timeout") {
                            self.gemini_continued.store(true, Ordering::Relaxed);
                        }
                        routes.failed(&seat, true);
                        return Err(e);
                    }
                    Err(chat_core::Error::Empty(e)
                        | chat_core::Error::Request(e, _)
                        | chat_core::Error::Retry(e, _, _))
                        if self.gemini_continued.load(Ordering::Relaxed) =>
                    {
                        routes.failed(&seat, true);
                        return Err(e);
                    }
                    Err(chat_core::Error::Empty(e)) => {
                        current.fallback(e);
                        break;
                    }
                    Err(chat_core::Error::Request(e, delay) | chat_core::Error::Retry(e, _, delay))
                        if ag && matches!(e.0, 409 | 429)
                            && crate::api::usage::ag_error(pool, &account.id, &model).await =>
                    {
                        excluded.insert(account.id);
                        account_error = Some((e, delay));
                    }
                    Err(chat_core::Error::Request(e, delay)) => {
                        if single && let Some(delay) = delay {
                            routes.failed(&seat, false);
                            return Ok(with_retry_after(e, delay));
                        }
                        // A Claude model-level 429 is request-scoped, not an account quota failure.
                        let fallback_status = matches!(e.0, 429 | 503)
                            && !(claude_member(name) && e.0 == 429);
                        if fallback_status {
                            current.fallback(e);
                        } else {
                            current.request(e, delay);
                        }
                        break;
                    }
                    Err(chat_core::Error::Retry(e, policy, delay)) => {
                        if matches!(e.0, 502..=504) {
                            combo_wait = policy.combo_wait();
                        }
                        if account.id == "noauth" {
                            if single && let Some(delay) = delay {
                                routes.failed(&seat, false);
                                return Ok(with_retry_after(e, delay));
                            }
                            current.fallback(e);
                            break;
                        }
                        auth::record_rejection(pool, &account, &model, policy, &e)
                            .await?;
                        excluded.insert(account.id);
                        account_error = Some((e, delay));
                    }
                }
            }
            routes.failed(&seat, false);
            if routes.has_next() {
                if let Some(wait) = combo_wait {
                    tokio::time::sleep(wait).await;
                }
                tracing::warn!(target: "FALLBACK", "⇄ MODEL UNAVAILABLE → NEXT MODEL");
            }
        }
        let errors = errors.finish();
        if let Some(error) = errors.first_request_error {
            if let Some(delay) = errors.first_request_delay {
                return Ok(request_failure(error, delay, self.depth));
            }
            return Err(error);
        }
        if routes.is_combo() {
            let Failure(status, message) = errors.exhausted();
            // Keep exhausted upstream results distinct from local errors and ambiguous delivery.
            if self.depth > 0 {
                let mut response = axum::http::StatusCode::from_u16(status)
                    .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR)
                    .into_response();
                response.extensions_mut().insert(Exhausted(Failure(status, message), earliest_unlock.deadline()));
                return Ok(response);
            }
            if let Some(until) = earliest_unlock.deadline() {
                let remaining = until - chrono::Utc::now();
                if remaining > chrono::Duration::zero() {
                    let (message, seconds) = unavailable_message(message, remaining);
                    return Ok(unavailable(status, message, seconds));
                }
            }
            return Ok((
                axum::http::StatusCode::from_u16(status)
                    .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
                [("access-control-allow-origin", "*")],
                axum::Json(serde_json::json!({"error":{"message":message}})),
            )
                .into_response());
        }
        Err(errors.last.unwrap_or_else(|| Failure(503, "All accounts unavailable".into())))
    }
}

fn retry_seconds(remaining: chrono::Duration) -> i64 {
    ((remaining.num_milliseconds() + 999) / 1000).max(1)
}

fn unavailable_message(message: String, remaining: chrono::Duration) -> (String, i64) {
    let seconds = retry_seconds(remaining);
    let mut parts = Vec::new();
    for (n, unit) in [
        (seconds / 3600, "h"),
        (seconds / 60 % 60, "m"),
        (seconds % 60, "s"),
    ] {
        if n > 0 {
            parts.push(format!("{n}{unit}"));
        }
    }
    (format!("{message} (reset after {})", parts.join(" ")), seconds)
}

#[derive(Clone)]
struct Exhausted(Failure, Option<chrono::DateTime<chrono::Utc>>);

#[derive(Clone)]
struct RequestFailure(u16, String, axum::http::HeaderValue);

fn request_failure(error: Failure, delay: axum::http::HeaderValue, depth: usize) -> Response {
    if depth == 0 {
        return with_retry_after(error, delay);
    }
    // Carry only the selected local failure and validated delay through Fusion.
    let mut response = axum::http::StatusCode::from_u16(error.0)
        .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR)
        .into_response();
    response
        .extensions_mut()
        .insert(RequestFailure(error.0, error.1, delay));
    response
}

fn with_retry_after(failure: Failure, delay: axum::http::HeaderValue) -> Response {
    let mut response = failure.into_response();
    response.headers_mut().insert(axum::http::header::RETRY_AFTER, delay);
    response
}

fn unavailable(status: u16, message: String, seconds: i64) -> Response {
    let mut response = (
        axum::http::StatusCode::from_u16(status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
        [("access-control-allow-origin", "*")],
        axum::Json(serde_json::json!({"error":{"message":message}})),
    )
        .into_response();
    response
        .headers_mut()
        .insert(axum::http::header::RETRY_AFTER, seconds.into());
    response
}
