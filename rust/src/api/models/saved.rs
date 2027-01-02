use super::super::{failure, response};
use super::*;
use axum::{
    Extension,
    extract::Path,
    http::{HeaderMap, Method},
};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared, WeakShared},
};
use ring::digest::{Context, SHA256};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[path = "discovery.rs"]
mod discovery;
use discovery::{custom, discover};

const SYNC_MS: i64 = 6 * 60 * 60 * 1000;
const LIVE: &[&str] = &[
    "api-airforce",
    "baidu",
    "bazaarlink",
    "deeprelay",
    "featherless",
    "kilo-gateway",
    "llm7",
    "morph",
    "opendesign-go",
    "poolside",
    "qwencloud",
    "routerplus",
    "sensenova",
    "sensenova-intl",
    "tencent",
    "tokenrouter",
    "venice",
    "xiaomi-mimo",
    "cursor",
    "cline",
    "clinepass",
    "zed",
    "claude",
    "commandcode",
    "codebuddy-cn",
    "codebuddy-intl",
    "antigravity",
    "codex",
    "gemini-cli",
    "github",
    "grok-cli",
    "kiro",
    "kimchi",
    "qoder",
    "qoder-cn",
    "agnes",
    "alicode",
    "alicode-intl",
    "alims-intl",
    "anthropic",
    "atria",
    "bai",
    "byteplus",
    "cerebras",
    "chutes",
    "cohere",
    "dahl",
    "deepseek",
    "fireworks",
    "gemini",
    "groq",
    "hyperbolic",
    "minimax",
    "mistral",
    "muse",
    "nebius",
    "nous",
    "nvidia",
    "ollama",
    "ollama-local",
    "openai",
    "openrouter",
    "perplexity",
    "perplexity-agent",
    "siliconflow",
    "synthetic",
    "together",
    "tokenharbor",
    "vercel-ai-gateway",
    "volcengine-ark",
    "xai",
    "blackbox",
    "xiaomi-tokenplan",
    "glm",
    "glm-cn",
    "kimi",
    "minimax-code",
    "minimax-code-global",
    "opencode-go",
    "opencode-zen",
    "kilocode",
    "alitp-intl",
];
const MODEL_FIELDS: &[&str] = &[
    "name",
    "isFree",
    "kind",
    "upstreamModelId",
    "quotaFamily",
    "contextLength",
    "maxOutputTokens",
    "rateMultiplier",
    "description",
    "isVL",
    "isReasoning",
    "provider",
    "contextLengthInMaxMode",
    "supportsTools",
    "supportsImages",
    "supportsThinking",
    "supportsDisablingThinking",
    "supportsFastMode",
    "supportsServerSideCompaction",
    "supportedEffortLevels",
    "supportsStreamingTools",
    "supportsParallelToolCalls",
    "thinking_levels",
];

const RETRY: Duration = Duration::from_secs(30 * 60);
const SCAN: Duration = Duration::from_secs(60);
const NO_ACCOUNT_RETRY: Duration = SCAN;
type Outcome = Result<Value, (StatusCode, &'static str)>;
type Work = BoxFuture<'static, Outcome>;

#[derive(Clone, Default)]
pub(in crate::api::dashboard) struct Refreshes {
    slots: Arc<Mutex<HashMap<String, Slot>>>,
    queued: Arc<Mutex<HashSet<String>>>,
    wake: Arc<tokio::sync::Notify>,
}

#[derive(Default)]
struct Slot {
    pending: Option<WeakShared<Work>>,
    cancel: tokio_util::sync::CancellationToken,
    retry_at: Option<Instant>,
    failed: Option<String>,
    invalidated: bool,
}

pub(super) fn refresh_scope(account: &Value, headers: &HeaderMap) -> String {
    if let Some(provider) = text(&account["provider"]) {
        return provider.to_owned();
    }
    let mut digest = Context::new(&SHA256);
    digest.update(account.to_string().as_bytes());
    for name in ["cookie", "authorization"] {
        digest.update(name.as_bytes());
        for value in headers.get_all(name).iter() {
            digest.update(&(value.as_bytes().len() as u64).to_be_bytes());
            digest.update(value.as_bytes());
        }
    }
    digest
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn retry_delay(result: &Outcome) -> Option<Duration> {
    match result {
        Ok(v) if v["syncedAt"].as_i64().is_some_and(|t| t > 0)
            && v["warning"].is_null()
            && v["unsaved"] != true => None,
        Err(e) if *e == discovery::NO_ACCOUNT || *e == discovery::CHANGED => Some(NO_ACCOUNT_RETRY),
        _ => Some(RETRY),
    }
}

fn has_saved_models(key: &str, entry: &Value) -> bool {
    LIVE.contains(&key)
        && entry["provider"] == key
        && entry["warning"].is_null()
        && entry["unsaved"] != true
        && entry["models"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| {
                text(&row["id"]).is_some_and(|id| !id.trim().is_empty() && !id.contains(char::is_control))
            })
        })
}

impl crate::ModelOps {
    pub(crate) fn valid_catalog(key: &str, entry: &Value) -> bool {
        if !has_saved_models(key, entry) {
            return false;
        }
        match entry.get("syncedAt") {
            Some(stamp) => stamp
                .as_i64()
                .is_some_and(|t| t > 0 && t <= chrono::Utc::now().timestamp_millis()),
            // Kimchi also uses this check to select chat behavior, not just to list models.
            None => key != "kimchi" && entry["models"].as_array().is_some_and(|rows| {
                rows.iter().all(|row| {
                    text(&row["id"]).is_some_and(|id| !id.trim().is_empty() && !id.contains(char::is_control))
                })
            }),
        }
    }
}

async fn saved_entry(pool: &SqlitePool, key: &str) -> Result<Option<Value>, sqlx::Error> {
    let raw = sqlx::query_scalar::<_, String>(
        "SELECT value FROM kv WHERE scope='providerModels' AND key=?",
    )
    .bind(key)
    .fetch_optional(pool)
    .await?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| has_saved_models(key, v))
        .map(|mut v| {
            // Undated lists may be shown on failure, but must never defer a refresh.
            let stamp = v["syncedAt"].as_i64().filter(|&t| {
                t > 0 && t <= chrono::Utc::now().timestamp_millis()
            });
            json!({"syncedAt":stamp,"models":v["models"].take()})
        }))
}

impl Refreshes {
    pub(in crate::api::dashboard) fn enqueue(&self, saved: &Value) {
        // Active writes already notify the scheduler after commit, including OAuth.
        if saved["isActive"] != true {
            self.connection_changed(saved);
        }
    }

    fn connection_changed(&self, saved: &Value) {
        let Some(key) = text(&saved["provider"]) else {
            return;
        };
        if !LIVE.contains(&key) {
            return;
        }
        self.forget(key);
        if saved["isActive"] == true {
            self.queue(key);
        }
    }

    pub(in crate::api::dashboard) async fn forget_if_unused(&self, pool: &SqlitePool, key: &str) {
        if !LIVE.contains(&key) {
            return;
        }
        // Inactive connections also retain the shared catalog.
        match sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM providerConnections WHERE provider=?)",
        )
        .bind(key)
        .fetch_one(pool)
        .await
        {
            Ok(false) => {
                let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
                self.queued.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
                if let Some(slot) = slots.remove(key) {
                    slot.cancel.cancel();
                }
            }
            Ok(true) => (),
            Err(_) => eprintln!("Provider catalog usage check failed"),
        }
    }

    fn forget(&self, key: &str) {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = slots.get_mut(key) {
            // Keep the shared work until it finishes, but discard its retry state.
            if slot
                .pending
                .as_ref()
                .and_then(WeakShared::upgrade)
                .is_some()
            {
                slot.invalidated = true;
                slot.retry_at = None;
                slot.failed = None;
            } else {
                slots.remove(key);
            }
        }
    }

    fn queue(&self, key: &str) {
        let mut queued = self.queued.lock().unwrap_or_else(|e| e.into_inner());
        if queued.insert(key.to_owned()) {
            self.wake.notify_one();
        }
    }

    fn load_failed(&self, key: &str, force: bool) -> Option<Shared<Work>> {
        let failed = async { Err(LOAD_FAILED) }.boxed();
        self.join(key.to_owned(), force, false, failed)
    }

    fn request(
        &self,
        pool: &SqlitePool,
        key: &str,
        force: bool,
        previous: Option<&Value>,
    ) -> Option<Shared<Work>> {
        let cached =
            previous.is_some_and(|v| fresh(v, chrono::Utc::now().timestamp_millis(), force));
        let work = {
            let (pool, key, state) = (pool.clone(), key.to_owned(), self.clone());
            async move {
                let _permit = discovery::SLOTS
                    .acquire()
                    .await
                    .map_err(|_| discovery::UNAVAILABLE)?;
                // A concurrent sync may have committed between the initial read and joining.
                if !force {
                    let latest = saved_entry(&pool, &key)
                        .await
                        .map_err(|_| LOAD_FAILED)?;
                    if let Some(entry) = latest.filter(|v| {
                        fresh(v, chrono::Utc::now().timestamp_millis(), false)
                    }) {
                        return Ok(entry);
                    }
                }
                let mut accounts =
                    crate::db::get_provider_connections(&pool, Some(&key), Some(true))
                        .await
                        .map_err(|_| discovery::UNAVAILABLE)?;
                let now = chrono::Utc::now().timestamp_millis();
                accounts.retain(|a| {
                    (key == "ollama-local"
                        || text(&a["apiKey"]).is_some()
                        || text(&a["accessToken"]).is_some())
                        && discovery::eligible(a, now)
                });
                accounts
                    .sort_by_key(|a| !matches!(text(&a["testStatus"]), Some("active" | "success")));
                let source = {
                    let mut slots = state.slots.lock().unwrap_or_else(|e| e.into_inner());
                    let slot = slots.get_mut(&key).ok_or(discovery::UNAVAILABLE)?;
                    let next = accounts
                        .iter()
                        .position(|a| text(&a["id"]) == slot.failed.as_deref())
                        .map_or(0, |i| i + 1);
                    let source = accounts
                        .get(next)
                        .or_else(|| accounts.first())
                        .ok_or(discovery::NO_ACCOUNT)?;
                    if slot.invalidated {
                        return Err(discovery::CHANGED);
                    }
                    slot.failed = text(&source["id"]).map(str::to_owned);
                    source
                };
                let id = text(&source["id"]).ok_or(discovery::CHANGED)?;
                let current = crate::db::get_provider_connection_by_id(&pool, id)
                    .await
                    .map_err(|_| discovery::UNAVAILABLE)?;
                if current.as_ref() != Some(source) {
                    return Err(discovery::CHANGED);
                }
                discover(&pool, &key, source, true)
                    .await
                    .unwrap_or(Err(discovery::UNAVAILABLE))
            }
            .boxed()
        };
        self.join(key.to_owned(), force, cached, work)
    }

    pub(in crate::api::dashboard) async fn schedule(
        self,
        pool: SqlitePool,
        stop: tokio_util::sync::CancellationToken,
    ) {
        use futures_util::{StreamExt, stream::FuturesUnordered};
        let state = self.clone();
        let _subscription = crate::db::subscribe_catalog(
            &pool,
            Arc::new(move |saved| state.connection_changed(saved)),
        );
        let mut ticks = tokio::time::interval(SCAN);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut pending = FuturesUnordered::new();
        loop {
            tokio::select! {
                biased;
                _ = stop.cancelled() => break,
                _ = pending.next(), if !pending.is_empty() => (),
                _ = ticks.tick() => {
                    let scan = self.scan(&pool, &mut pending);
                    if stop.run_until_cancelled(scan).await.is_none() {
                        break;
                    }
                }
                _ = self.wake.notified() => {
                    let keys = std::mem::take(&mut *self.queued.lock().unwrap_or_else(|e| e.into_inner()));
                    for key in keys {
                        if stop.run_until_cancelled(self.queue_if_due(&pool, &key, &mut pending)).await.is_none() {
                            return;
                        }
                    }
                }
            }
        }
    }

    async fn scan(
        &self,
        pool: &SqlitePool,
        pending: &mut futures_util::stream::FuturesUnordered<Shared<Work>>,
    ) {
        let Ok(keys) = sqlx::query_scalar::<_, String>(
            "SELECT DISTINCT provider FROM providerConnections WHERE isActive=1",
        )
        .fetch_all(pool)
        .await
        else {
            eprintln!("Provider catalog scan failed");
            return;
        };
        let active: HashSet<_> = keys.into_iter().collect();
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|key, slot| {
                active.contains(key)
                    || slot
                        .pending
                        .as_ref()
                        .and_then(WeakShared::upgrade)
                        .is_some()
            });
        for &key in LIVE {
            if active.contains(key) {
                self.queue_if_due(pool, key, pending).await;
            }
        }
    }

    async fn queue_if_due(
        &self,
        pool: &SqlitePool,
        key: &str,
        pending: &mut futures_util::stream::FuturesUnordered<Shared<Work>>,
    ) {
        if !providers::lookup(key).is_some_and(|p| p.id == key && !p.hidden) {
            return;
        }
        let running = self
            .slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .and_then(|slot| slot.pending.as_ref())
            .and_then(WeakShared::upgrade)
            .is_some();
        if running {
            return;
        }
        let work = match saved_entry(pool, key).await {
            Ok(previous) => self.request(pool, key, false, previous.as_ref()),
            Err(_) => self.load_failed(key, false),
        };
        if let Some(work) = work {
            pending.push(work);
        }
    }

    fn join(&self, scope: String, force: bool, fresh: bool, work: Work) -> Option<Shared<Work>> {
        let now = Instant::now();
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        slots.retain(|_, slot| {
            slot.failed.is_some()
                || slot.retry_at.is_some_and(|t| t > now)
                || slot
                    .pending
                    .as_ref()
                    .and_then(WeakShared::upgrade)
                    .is_some()
        });
        if let Some(slot) = slots.get(&scope) {
            if let Some(pending) = slot.pending.as_ref().and_then(WeakShared::upgrade) {
                return Some(pending);
            }
            if !force && slot.retry_at.is_some_and(|t| t > now) {
                return None;
            }
        }
        if fresh && !force {
            return None;
        }
        let state = self.clone();
        let key = scope.clone();
        let cancel = slots.entry(scope.clone()).or_default().cancel.clone();
        let pending = async move {
            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(discovery::CHANGED),
                result = work => result,
            };
            let mut slots = state.slots.lock().unwrap_or_else(|e| e.into_inner());
            // A replacement provider may already own a new slot under the same key.
            if cancel.is_cancelled() {
                return Err(discovery::CHANGED);
            }
            if slots.get(&key).is_some_and(|slot| slot.invalidated) {
                slots.remove(&key);
                state.queue(&key);
            } else if let Some(delay) = retry_delay(&result) {
                let failed = slots.get(&key).and_then(|slot| slot.failed.clone());
                slots.insert(
                    key,
                    Slot {
                        failed,
                        retry_at: Some(Instant::now() + delay),
                        ..Slot::default()
                    },
                );
            } else {
                slots.remove(&key);
            }
            result
        }
        .boxed()
        .shared();
        // Only callers own the future; dropping the last waiter cancels the fetch.
        slots.entry(scope).or_default().pending = pending.downgrade();
        Some(pending)
    }
}

pub(in crate::api::dashboard) async fn connection(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    method: Method,
    Extension(refreshes): Extension<Refreshes>,
    headers: HeaderMap,
) -> Response {
    read(&pool, &id, method == Method::POST, &refreshes, &headers)
        .await
        .unwrap_or_else(|_| {
            failure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to fetch provider models",
            )
        })
}

async fn read(
    pool: &SqlitePool,
    id: &str,
    force: bool,
    refreshes: &Refreshes,
    headers: &HeaderMap,
) -> Result<Response, sqlx::Error> {
    let Some(account) = crate::db::get_provider_connection_by_id(pool, id).await? else {
        return Ok(failure(StatusCode::NOT_FOUND, "Connection not found"));
    };
    let key = account["provider"].as_str().unwrap_or_default().to_owned();
    let active = account["isActive"] == true;
    let inactive = || {
        failure(
            StatusCode::BAD_REQUEST,
            "No active catalog for this account",
        )
    };
    let shared = LIVE.contains(&key.as_str());
    if !active || (force && !shared) {
        return Ok(inactive());
    }
    let compatible = custom(&key);
    let owner = providers::lookup(&key).filter(|p| p.id == key);
    if !compatible
        && !LIVE.contains(&key.as_str())
        && !matches!(key.as_str(), "assemblyai" | "nanobanana")
    {
        return Ok(failure(
            StatusCode::BAD_REQUEST,
            "Model listing unavailable for this connection",
        ));
    }
    if owner.is_some_and(|p| p.hidden) || (!compatible && owner.is_none()) {
        return Ok(inactive());
    }
    let result = if shared {
        let scope = refresh_scope(&account, headers);
        let (previous, work) = match saved_entry(pool, &key).await {
            Ok(previous) => {
                let work = refreshes.request(pool, &scope, force, previous.as_ref());
                (previous, work)
            }
            Err(_) => (None, refreshes.load_failed(&scope, force)),
        };
        match work {
            None => Ok(previous.unwrap_or_else(|| {
                retry_catalog(&key, None, chrono::Utc::now().timestamp_millis())
            })),
            Some(pending) => {
                let outcome = pending.await;
                // A source change can invalidate the snapshot even when discovery fails upstream.
                match &outcome {
                    Err(e) if previous.is_some()
                        || *e == discovery::CHANGED
                        || *e == discovery::NO_ACCOUNT => match saved_entry(pool, &key).await {
                            Ok(latest) => resolve_shared(&key, outcome, latest),
                            Err(_) => resolve_shared(&key, Err(LOAD_FAILED), None),
                        },
                    _ => resolve_shared(&key, outcome, previous),
                }
            }
        }
    } else {
        resolve(discover(pool, &key, &account, false).await?, None, false)
    };
    let prefs = preferences(pool).await?;
    let current = crate::db::get_provider_connection_by_id(pool, id).await?;
    if current.as_ref().is_none_or(|c| {
        c["isActive"] != true
            || c["provider"] != key
            || c["createdAt"] != account["createdAt"]
            || (!shared && c != &account)
    }) {
        return Ok(inactive());
    }
    let mut entry = match result {
        Ok(entry) => entry,
        Err(response) => return Ok(response),
    };
    let models = project(
        &key,
        owner,
        &prefs,
        entry["models"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default(),
        true,
    );
    let mut result = json!({"provider":key,"connectionId":id,"models":models});
    for field in ["syncedAt", "warning", "unsaved"] {
        if !entry[field].is_null() {
            result[field] = entry[field].take();
        }
    }
    Ok(response(StatusCode::OK, result))
}

const LOAD_FAILED: (StatusCode, &str) = (StatusCode::OK, "Could not load models.");
const PREVIOUS_FAILURE: &str = "Previous sync failed. Use Refresh to retry.";

fn retry_catalog<'a>(key: &str, source: impl Into<Option<&'a Value>>, now: i64) -> Value {
    let Some(account) = source.into() else {
        return json!({"models":[],"warning":PREVIOUS_FAILURE});
    };
    if !discovery::eligible(account, now) {
        return json!({"models":[],"warning":discovery::NO_ACCOUNT.1});
    }
    discovery::static_fallback(key)
        .unwrap_or_else(|| json!({"models":[],"warning":PREVIOUS_FAILURE}))
}

fn fallback_allowed(e: (StatusCode, &'static str)) -> bool {
    e != discovery::CHANGED
        && e != discovery::NO_ACCOUNT
        && e != discovery::STRICT_PROXY
        && e != LOAD_FAILED
}

// Keep failures visible to the retry scheduler and never persist a static fallback.
fn resolve_shared(key: &str, result: Outcome, old: Option<Value>) -> Result<Value, Response> {
    if old.is_none() && matches!(key, "cline" | "clinepass") && result == Err(discovery::CHANGED) {
        return Err(failure(discovery::CHANGED.0, discovery::CHANGED.1));
    }
    if old.is_none() && result.as_ref().is_err_and(|e| fallback_allowed(*e)) {
        if let Some(entry) = discovery::static_fallback(key) {
            return Ok(entry);
        }
    }
    resolve(result, old, true)
}

fn resolve(
    result: Result<Value, (StatusCode, &'static str)>,
    old: Option<Value>,
    shared: bool,
) -> Result<Value, Response> {
    Ok(match (result, old) {
        (Ok(v), _) => v,
        (Err(e), None) if shared && e == discovery::CHANGED => {
            json!({"models":[],"warning":e.1})
        }
        (Err(e), _) if e == discovery::CHANGED && !shared => {
            return Err(failure(e.0, e.1));
        }
        (Err(_), Some(mut v)) => {
            v["warning"] = json!("Could not sync models. Showing the last saved list.");
            v
        }
        (Err((status, message)), None)
            if status == StatusCode::OK
                || (shared && (status, message) == discovery::UNAVAILABLE) =>
        {
            json!({"models":[],"warning":message})
        }
        (Err((status, discovery::HTTP_ERROR)), None) => {
            return Err(failure(
                status,
                &format!("Failed to fetch models: {}", status.as_u16()),
            ));
        }
        (Err((status, message)), None) => return Err(failure(status, message)),
    })
}

fn fresh(entry: &Value, now: i64, force: bool) -> bool {
    !force
        && entry["syncedAt"]
            .as_i64()
            .is_some_and(|t| t > 0 && t <= now && now - t < SYNC_MS)
}

fn project(
    key: &str,
    owner: Option<&Provider>,
    prefs: &Preferences,
    rows: &[Value],
    publish: bool,
) -> Vec<Value> {
    let known = providers::models(key).unwrap_or_default();
    let mut models = Vec::new();
    for row in rows {
        let Some(raw_id) =
            text(&row["id"]).filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
        else {
            continue;
        };
        let kind = text(&row["kind"])
            .or_else(|| text(&row["type"]))
            .unwrap_or("llm");
        let public_id = if publish && matches!(key, "nous" | "qoder" | "qoder-cn") {
            format!("{key}/{raw_id}")
        } else {
            raw_id.to_owned()
        };
        if owner.is_some_and(|p| !visible(p, kind))
            || row["visibility"] == "hide"
            || row["isInternal"] == true
            || ["hidden", "disabled", "isDisabled"]
                .iter()
                .any(|k| !matches!(row[*k], Value::Null | Value::Bool(false)))
            || [raw_id, public_id.as_str()].iter().any(|m| {
                prefs.disabled(key, key, m)
                    || owner.is_some_and(|p| {
                        prefs.disabled(p.ui_alias, p.alias, m)
                            || known.iter().any(|v| v.id == *m && !visible(p, v.kind))
                    })
            })
        {
            continue;
        }
        let mut model = json!({"id":public_id});
        for &field in MODEL_FIELDS {
            let value = &row[field];
            if value.is_string()
                || value.is_number()
                || value.is_boolean()
                || (matches!(field, "thinking_levels" | "supportedEffortLevels")
                    && value
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string)))
            {
                model[field] = value.clone();
            }
        }
        if matches!(key, "kiro" | "kimchi" | "zed") {
            if let Some(flags) = row["capabilities"].as_object() {
                model["capabilities"] = Value::Object(
                    flags
                        .iter()
                        .filter(|(name, v)| {
                            v.is_boolean()
                                || key == "kimchi"
                                    && match name.as_str() {
                                        "contextWindow" | "maxOutput" => {
                                            v.as_u64().is_some_and(|n| n > 0)
                                        }
                                        "upstreamProvider" => text(v).is_some(),
                                        _ => false,
                                    }
                        })
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                );
            } else if let Some(tags) = row["capabilities"].as_array() {
                model["capabilities"] =
                    Value::Array(tags.iter().filter(|v| v.is_string()).cloned().collect());
            }
        }
        models.push(model);
    }
    models
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cline_retry_does_not_expose_fallback_after_expiry() {
        let account = json!({"isActive":true,"accessToken":"test","expiresAt":100});
        assert!(
            !retry_catalog("cline", &account, 99)["models"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let expired = retry_catalog("cline", &account, 100);
        assert_eq!(expired["models"], json!([]));
        assert_eq!(expired["warning"], discovery::NO_ACCOUNT.1);
    }

    #[test]
    fn cline_fallback_never_replaces_saved_live_or_changed_accounts() {
        let err = Err(discovery::UNAVAILABLE);
        let entry = resolve_shared("cline", err.clone(), None).unwrap();
        assert!(!entry["models"].as_array().unwrap().is_empty());
        assert_eq!(retry_delay(&err), Some(RETRY));
        let saved = json!({"models":[{"id":"saved"}]});
        let prior = resolve_shared("cline", err, Some(saved.clone())).unwrap();
        assert_eq!(prior["models"], saved["models"]);
        assert_eq!(
            resolve_shared("cline", Ok(saved.clone()), None).unwrap(),
            saved
        );
        assert!(resolve_shared("cline", Err(discovery::CHANGED), None).is_err());
        let missing = resolve_shared("cline", Err(discovery::NO_ACCOUNT), None).unwrap();
        assert_eq!(missing["models"], json!([]));
    }

    #[test]
    fn expiry_and_forced_refresh_respect_the_six_hour_boundary() {
        let cached = json!({"syncedAt":100});
        assert!(fresh(&cached, SYNC_MS + 99, false));
        assert!(!fresh(&cached, SYNC_MS + 100, false));
        assert!(!fresh(&cached, 100, true));
        assert!(!fresh(&cached, 99, false));
    }

    #[tokio::test]
    async fn upstream_failures_preserve_old_catalog_or_report_status_without_body() {
        let old = json!({"syncedAt":100,"models":[{"id":"one"}]});
        let failed = Err((StatusCode::TOO_MANY_REQUESTS, discovery::HTTP_ERROR));
        let fallback = resolve(failed.clone(), Some(old.clone()), true).unwrap();
        assert_eq!(fallback["models"], old["models"]);
        assert_eq!(fallback["syncedAt"], 100);
        assert!(fallback["warning"].is_string());
        let response = resolve(failed, None, true).unwrap_err();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error":"Failed to fetch models: 429"})
        );
        let warning = resolve(Err(discovery::UNAVAILABLE), None, true).unwrap();
        assert_eq!(
            warning,
            json!({"models":[],"warning":"Provider unavailable."})
        );
        assert_eq!(
            resolve(Err(discovery::UNAVAILABLE), None, false)
                .unwrap_err()
                .status(),
            StatusCode::BAD_GATEWAY
        );
        let new =
            json!({"models":[{"id":"two"}],"unsaved":true,"warning":"Could not save models."});
        assert_eq!(resolve(Ok(new.clone()), Some(old), true).unwrap(), new);
    }

    #[test]
    fn scope_changes_with_account_credentials_and_session() {
        let mut headers = HeaderMap::new();
        let a = json!({"id":"a","apiKey":"first"});
        let scope = refresh_scope(&a, &headers);
        assert_ne!(
            scope,
            refresh_scope(&json!({"id":"b","apiKey":"first"}), &headers)
        );
        assert_ne!(
            scope,
            refresh_scope(&json!({"id":"a","apiKey":"second"}), &headers)
        );
        headers.insert("cookie", "auth_token=other".parse().unwrap());
        assert_ne!(scope, refresh_scope(&a, &headers));
    }

    #[tokio::test]
    async fn refresh_joins_before_cache_checks_and_force_bypasses_retry() {
        let state = Refreshes::default();
        let fail = || async { Err(discovery::NO_ACCOUNT) }.boxed();
        let success = || async { Ok(json!({"syncedAt":42})) }.boxed();
        let first = state.join("a".into(), true, false, fail()).unwrap();
        let second = state.join("a".into(), false, true, success()).unwrap();
        drop(first);
        assert_eq!(second.await, Err(discovery::NO_ACCOUNT));
        assert!(state.join("a".into(), false, false, success()).is_none());
        assert!(state.join("b".into(), false, false, success()).is_some());
        assert!(
            state
                .join("a".into(), true, false, success())
                .unwrap()
                .await
                .is_ok()
        );
        assert!(state.join("a".into(), false, false, fail()).is_some());
        assert_eq!(
            retry_delay(&Err(discovery::NO_ACCOUNT)),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            retry_delay(&Err(discovery::UNAVAILABLE)),
            Some(Duration::from_secs(1800))
        );
        assert_eq!(retry_delay(&Ok(json!({"unsaved":true}))), Some(RETRY));
    }

    #[tokio::test]
    async fn only_last_connection_removal_cancels_queued_and_running_refresh() {
        let temp = tempfile::tempdir().unwrap();
        let pool = crate::db::open(temp.path()).await.unwrap();
        let key = "openai";
        let account = crate::db::create_provider_connection(
            &pool,
            &json!({"provider":key,"authType":"apikey","name":"inactive","isActive":false}),
        )
        .await
        .unwrap();
        assert_eq!(account["isActive"], false);
        let state = Refreshes::default();
        state.queue(key);
        let (tx, rx) = tokio::sync::oneshot::channel::<Outcome>();
        let work = async move { rx.await.unwrap() }.boxed();
        let mut running = state.join(key.into(), false, false, work).unwrap();
        assert!(futures_util::poll!(&mut running).is_pending());
        state.forget_if_unused(&pool, key).await;
        assert!(state.queued.lock().unwrap().contains(key));
        assert!(futures_util::poll!(&mut running).is_pending());

        let id = account["id"].as_str().unwrap();
        assert!(crate::db::delete_provider_connection(&pool, id).await.unwrap());
        state.forget_if_unused(&pool, key).await;
        assert!(!state.queued.lock().unwrap().contains(key));
        assert!(!state.slots.lock().unwrap().contains_key(key));
        assert_eq!(running.now_or_never(), Some(Err(discovery::CHANGED)));
        assert!(tx.is_closed());
    }

    #[tokio::test]
    async fn late_success_cannot_remove_replacement_refresh() {
        let temp = tempfile::tempdir().unwrap();
        let pool = crate::db::open(temp.path()).await.unwrap();
        let state = Refreshes::default();
        let key = "openai";
        let (tx, rx) = tokio::sync::oneshot::channel();
        let owner = state.clone();
        // Replace the slot during the final poll, after select checked cancellation.
        let work = async move {
            owner.forget_if_unused(&pool, key).await;
            let next = async { Err(discovery::NO_ACCOUNT) }.boxed();
            let replacement = owner.join(key.into(), false, false, next).unwrap();
            assert!(tx.send(replacement).is_ok());
            Ok(json!({"syncedAt":42}))
        }
        .boxed();
        let old = state.join(key.into(), false, false, work).unwrap();
        assert_eq!(old.await, Err(discovery::CHANGED));
        let replacement = rx.await.unwrap();
        let joined = state
            .join(key.into(), false, true, std::future::pending().boxed())
            .unwrap();
        assert!(joined.ptr_eq(&replacement));
        assert_eq!(joined.await, Err(discovery::NO_ACCOUNT));
    }

    #[tokio::test]
    async fn last_waiter_cancels_without_starting_cooldown() {
        let state = Refreshes::default();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let work = async move {
            let _ = rx.await;
            Err(discovery::UNAVAILABLE)
        }
        .boxed();
        let mut pending = state.join("a".into(), false, false, work).unwrap();
        assert!(futures_util::poll!(&mut pending).is_pending());
        drop(pending);
        assert!(tx.is_closed());
        assert!(
            state
                .join(
                    "a".into(),
                    false,
                    false,
                    async { Err(discovery::NO_ACCOUNT) }.boxed()
                )
                .is_some()
        );
    }
}
