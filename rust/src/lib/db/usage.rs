use super::*;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, atomic::{AtomicBool, Ordering}},
};
use tokio::{runtime::{Handle, Id}, sync::mpsc, time::Instant};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

const MAX_PENDING_WRITES: usize = 4096;
const DETAIL_CAPACITY: usize = 1024;

#[derive(Default)]
struct Writes {
    producers: TaskTracker,
    consumers: TaskTracker,
    flush: CancellationToken,
    failed: Arc<AtomicBool>,
    queues: HashMap<usize, mpsc::Sender<QueuedDetail>>,
}

// One server per runtime; a drained generation must not poison the next one.
static WRITES: LazyLock<Mutex<HashMap<Id, Writes>>> = LazyLock::new(Mutex::default);

tokio::task_local! {
    static PRODUCER: Arc<AtomicBool>;
}

#[must_use]
pub struct UsageSession(Id);

pub fn start_usage_writes() -> Result<UsageSession> {
    let runtime = Handle::current().id();
    let mut registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let std::collections::hash_map::Entry::Vacant(slot) = registry.entry(runtime) else {
        return Err(invalid("Usage session already active"));
    };
    slot.insert(Writes::default());
    Ok(UsageSession(runtime))
}

impl UsageSession {
    // Expedite current and future batches without closing admission for in-flight requests.
    pub fn flush_pending(&self) {
        let registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(writes) = registry.get(&self.0) {
            writes.flush.cancel();
        }
    }
}

impl Drop for UsageSession {
    fn drop(&mut self) {
        let mut registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        registry.remove(&self.0);
    }
}

struct WriteCompletion {
    failed: Arc<AtomicBool>,
    completed: bool,
}

impl Drop for WriteCompletion {
    fn drop(&mut self) {
        if !self.completed {
            self.failed.store(true, Ordering::Release);
            tracing::error!("Usage write did not complete");
        }
    }
}

pub(crate) fn spawn_usage_write(
    write: impl Future<Output = bool> + Send + 'static,
) -> Option<tokio::task::JoinHandle<()>> {
    let registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let Some(writes) = registry.get(&Handle::current().id()) else {
        tracing::error!("Usage write rejected: no active session");
        return None;
    };
    let pending = writes.producers.len();
    if writes.producers.is_closed() || pending >= MAX_PENDING_WRITES {
        writes.failed.store(true, Ordering::Release);
        tracing::error!("Usage write rejected: stopping or overloaded");
        return None;
    }
    let mut completion = WriteCompletion { failed: writes.failed.clone(), completed: false };
    Some(writes.producers.spawn(async move {
        completion.completed = PRODUCER.scope(completion.failed.clone(), write).await;
        drop(completion);
    }))
}

pub async fn drain_usage_writes() -> bool {
    let runtime = Handle::current().id();
    let (producers, consumers, failed) = {
        let registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        let Some(writes) = registry.get(&runtime) else { return false };
        writes.producers.close();
        // Flush partial batches even if an accepted producer still awaits its terminal event.
        writes.flush.cancel();
        (writes.producers.clone(), writes.consumers.clone(), writes.failed.clone())
    };
    producers.wait().await;
    {
        let mut registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        let Some(writes) = registry.get_mut(&runtime)
            .filter(|writes| Arc::ptr_eq(&writes.failed, &failed))
        else {
            return false;
        };
        consumers.close();
        writes.queues.clear();
    }
    consumers.wait().await;
    !failed.load(Ordering::Acquire)
}

fn tokens(v: &Value, key: &str, alt: &str) -> Result<i64> {
    for field in [key, alt] {
        if !v[field].is_null() {
            let n = v[field]
                .as_i64()
                .filter(|n| *n >= 0)
                .ok_or_else(|| invalid("Invalid token count"))?;
            if n != 0 {
                return Ok(n);
            }
        }
    }
    Ok(0)
}
fn add(v: &mut Value, counts: &[(&str, i64)], cost: f64) -> Result<()> {
    if v.is_null() {
        *v = json!({});
    }
    if !v.is_object() {
        return Err(invalid("Invalid daily counter"));
    }
    for &(k, n) in counts {
        let prev = if v[k].is_null() {
            0
        } else {
            v[k].as_i64()
                .ok_or_else(|| invalid("Invalid usage total"))?
        };
        v[k] = json!(
            prev.checked_add(n)
                .ok_or_else(|| invalid("Usage overflow"))?
        );
    }
    let prev = if v["cost"].is_null() {
        0.0
    } else {
        v["cost"]
            .as_f64()
            .ok_or_else(|| invalid("Invalid stored cost"))?
    };
    v["cost"] = Value::Number(
        serde_json::Number::from_f64(prev + cost).ok_or_else(|| invalid("Cost overflow"))?,
    );
    Ok(())
}
fn normalize_cache(t: &mut Value) -> Result<()> {
    if tokens(t, "cached_tokens", "cache_read_input_tokens")? == 0 {
        for group in ["prompt_tokens_details", "input_tokens_details"] {
            let read = tokens(&t[group], "cached_tokens", "cache_read_input_tokens")?;
            if read > 0 {
                t["cached_tokens"] = json!(read);
                break;
            }
        }
    }
    for (flat, nested) in [
        ("cache_creation_5m_input_tokens", "ephemeral_5m_input_tokens"),
        ("cache_creation_1h_input_tokens", "ephemeral_1h_input_tokens"),
    ] {
        if t[flat].is_null() && t["cache_creation"][nested].is_u64() {
            t[flat] = t["cache_creation"][nested].clone();
        }
    }
    // A provider total already includes both TTLs.
    if t["cache_creation_input_tokens"].is_null() {
        let short = tokens(t, "cache_creation_5m_input_tokens", "cache_creation_5m_input_tokens")?;
        let hour = tokens(t, "cache_creation_1h_input_tokens", "cache_creation_1h_input_tokens")?;
        let total = short.checked_add(hour).ok_or_else(|| invalid("Usage overflow"))?;
        if total > 0 {
            t["cache_creation_input_tokens"] = json!(total);
        }
    }
    Ok(())
}

pub(super) async fn history(
    c: &mut SqliteConnection,
    e: &Value,
    stamp: &str,
    live: bool,
) -> Result<bool> {
    if !e.is_object() {
        return Err(invalid("Invalid usage record"));
    }
    // Deduplicate on the original timestamp; normalize only for local day grouping.
    let canonical = iso_date(stamp, live)?;
    let mut t = if e["tokens"].is_null() {
        json!({})
    } else {
        e["tokens"].clone()
    };
    if !t.is_object() {
        return Err(invalid("Invalid usage tokens"));
    }
    if live {
        normalize_cache(&mut t)?;
    } else {
        for (primary, alt, legacy) in [
            ("prompt_tokens", "input_tokens", "promptTokens"),
            ("completion_tokens", "output_tokens", "completionTokens"),
            ("cached_tokens", "cache_read_input_tokens", "cachedTokens"),
        ] {
            if tokens(&t, primary, alt)? == 0 && e[legacy].as_i64().is_some_and(|n| n > 0) {
                t[primary] = e[legacy].clone();
            }
        }
    }
    let input = tokens(&t, "prompt_tokens", "input_tokens")?;
    let output = tokens(&t, "completion_tokens", "output_tokens")?;
    let provider = text(e, "provider");
    let model = text(e, "model");
    let account = text(e, "connectionId");
    let key = text(e, "apiKey");
    let endpoint = text(e, "endpoint");
    let cached = tokens(&t, "cached_tokens", "cache_read_input_tokens")?;
    let search_rate = match (live, endpoint, provider, model) {
        (true, Some("/v1/search" | "/api/v1/search"), Some(p), Some(m))
            if p == m && input == 0 && output == 0 =>
        {
            crate::ModelOps::search_cost_per_query(p)
        }
        _ => None,
    };
    let cost = if let Some(rate) = search_rate {
        rate
    } else if live {
        match (provider, model) {
            (Some(p), Some(m)) => {
                let (custom, file): (Option<String>, String) = sqlx::query_as(
                    "SELECT (SELECT value FROM kv WHERE scope='pricing' AND key=?), file \
                     FROM pragma_database_list WHERE name='main'",
                )
                .bind(p)
                .fetch_one(&mut *c)
                .await?;
                let prices = custom.as_deref().map(parse).transpose()?;
                let custom = prices
                    .as_ref()
                    .and_then(|v| v.get(m))
                    // Even an empty array overrides catalog pricing in Node.
                    .filter(|v| v.is_object() || v.is_array());
                // The active database is DATA_DIR/db/data.sqlite, including isolated imports.
                let synced;
                let rate = if custom.is_some() {
                    custom
                } else if let Some(dir) = Path::new(&file).parent().and_then(Path::parent) {
                    synced = crate::open_sse::config::usage_pricing(dir, p, m).await;
                    synced.as_ref()
                } else {
                    crate::open_sse::config::pricing(p, m)
                };
                match rate {
                    Some(rate) => calculate_cost(&t, rate, input, output, cached)?,
                    None => 0.0,
                }
            }
            _ => 0.0,
        }
    } else if e["cost"].is_null() {
        0.0
    } else {
        e["cost"]
            .as_f64()
            .ok_or_else(|| invalid("Invalid usage cost"))?
    };
    if live
        && !matches!(
            endpoint,
            Some(
                "/v1/images/generations"
                    | "/v1/images/generations/"
                    | "/api/v1/images/generations"
                    | "/api/v1/images/generations/"
            )
        )
    {
        let duplicate:Option<(i64,Option<String>)>=sqlx::query_as("SELECT id,endpoint FROM usageHistory WHERE timestamp=? AND COALESCE(provider,'')=COALESCE(?,'') AND COALESCE(model,'')=COALESCE(?,'') AND COALESCE(connectionId,'')=COALESCE(?,'') AND COALESCE(apiKey,'')=COALESCE(?,'') AND promptTokens=? AND completionTokens=? ORDER BY id DESC LIMIT 1")
            .bind(stamp).bind(provider).bind(model).bind(account).bind(key).bind(input).bind(output).fetch_optional(&mut *c).await?;
        if let Some((id, previous)) = duplicate {
            if previous.as_deref().unwrap_or("").is_empty() && endpoint.is_some() {
                sqlx::query("UPDATE usageHistory SET endpoint=? WHERE id=?")
                    .bind(endpoint)
                    .bind(id)
                    .execute(&mut *c)
                    .await?;
            }
            return Ok(false);
        }
    }
    sqlx::query("INSERT INTO usageHistory(timestamp,provider,model,connectionId,apiKey,endpoint,promptTokens,completionTokens,cost,status,tokens,meta) VALUES(?,?,?,?,?,?,?,?,?,?,?,'{}')")
        .bind(stamp).bind(provider).bind(model).bind(account).bind(key).bind(endpoint).bind(input).bind(output).bind(cost).bind(text(e,"status").unwrap_or("ok")).bind(t.to_string()).execute(&mut *c).await?;
    if !live {
        return Ok(true);
    }
    // Only newly inserted live rows advance the lifetime counter, in the same transaction.
    if let Some(key) = key {
        let delta = input.checked_add(output).ok_or_else(|| invalid("Token count overflow"))?;
        if delta > 0 && super::repos::has_v2_keys(c).await? {
            let counter: Option<(Option<i64>, Option<i64>)> = sqlx::query_as(
                "SELECT usedTokens, tokenLimit FROM apiKeys WHERE key=?",
            ).bind(key).fetch_optional(&mut *c).await?;
            // Do not turn an invalid counter into a usable key.
            if let Some((Some(used), limit)) = counter.filter(|(n, _)| n.is_some_and(|v| v >= 0)) {
                let mut total = used.checked_add(delta)
                    .ok_or_else(|| invalid("Lifetime token count overflow"))?;
                if limit.is_some_and(|n| n > 0) || used == 0 {
                    // JS may have recorded history without maintaining the counter.
                    let history: i64 = sqlx::query_scalar(
                        "SELECT COALESCE(SUM(promptTokens + completionTokens),0) FROM usageHistory WHERE apiKey=?",
                    ).bind(key).fetch_one(&mut *c).await?;
                    total = total.max(history);
                }
                sqlx::query("UPDATE apiKeys SET usedTokens=? WHERE key=?")
                    .bind(total).bind(key).execute(&mut *c).await?;
            }
        }
    }
    let date = chrono::DateTime::parse_from_rfc3339(&canonical)
        .map_err(|_| invalid("Invalid usage timestamp"))?
        .with_timezone(&chrono::Local)
        .date_naive()
        .to_string();
    let raw: Option<String> = sqlx::query_scalar("SELECT data FROM usageDaily WHERE dateKey=?")
        .bind(&date)
        .fetch_optional(&mut *c)
        .await?;
    let mut day = parse(raw.as_deref().unwrap_or("{}"))?;
    let counts = [
        ("requests", 1),
        ("promptTokens", input),
        ("completionTokens", output),
        ("cachedTokens", cached),
    ];
    add(&mut day, &counts, cost)?;
    let m = match e.get("model") {
        Some(Value::Null) => "null",
        Some(Value::String(name)) => name.as_str(),
        _ => "undefined",
    };
    let p = provider.unwrap_or("unknown");
    let ep = endpoint.unwrap_or("Unknown");
    for (group, id) in [
        ("byProvider", provider.map(str::to_owned)),
        (
            "byModel",
            Some(if provider.is_some() {
                format!("{m}|{p}")
            } else {
                m.to_owned()
            }),
        ),
        ("byAccount", account.map(str::to_owned)),
        (
            "byApiKey",
            Some(format!("{}|{m}|{p}", key.unwrap_or("local-no-key"))),
        ),
        ("byEndpoint", Some(format!("{ep}|{m}|{p}"))),
    ] {
        if day[group].is_null() {
            day[group] = json!({});
        }
        if !day[group].is_object() {
            return Err(invalid("Invalid usage grouping"));
        }
        let Some(id) = id else { continue };
        let item = &mut day[group][&id];
        add(item, &counts, cost)?;
        if group != "byProvider" {
            // Missing fields clear the previous entry's metadata when the group is reused.
            let fields = item.as_object_mut().ok_or_else(|| invalid("Invalid daily counter"))?;
            for (field, source) in [("rawModel", "model"), ("provider", "provider")] {
                match e.get(source) {
                    Some(value @ (Value::String(_) | Value::Null)) => {
                        fields.insert(field.to_owned(), value.clone());
                    }
                    _ => {
                        fields.remove(field);
                    }
                }
            }
        }
        if group == "byApiKey" {
            item["apiKey"] = json!(key);
        }
        if group == "byEndpoint" {
            item["endpoint"] = json!(ep);
        }
    }
    sqlx::query("INSERT INTO usageDaily(dateKey,data) VALUES(?,?) ON CONFLICT(dateKey) DO UPDATE SET data=excluded.data").bind(date).bind(day.to_string()).execute(&mut *c).await?;
    let n=sqlx::query("INSERT INTO _meta(key,value) VALUES('totalRequestsLifetime','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1 WHERE value=CAST(CAST(value AS INTEGER) AS TEXT) AND CAST(value AS INTEGER) BETWEEN 0 AND 9223372036854775806").execute(c).await?;
    if n.rows_affected() != 1 {
        return Err(invalid("Invalid lifetime counter"));
    }
    Ok(true)
}
/// Recompute live cost from trusted prices; false indicates a duplicate.
pub async fn save_request_usage(pool: &SqlitePool, entry: &Value) -> Result<bool> {
    save_and_notify(pool, entry, crate::api::usage::usage_committed).await
}

async fn save_and_notify(pool: &SqlitePool, entry: &Value, on_commit: impl FnOnce()) -> Result<bool> {
    // Capture completion time before waiting for the SQLite writer lock.
    let stamp = match text(entry, "timestamp") {
        Some(s) => s.to_owned(),
        None => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let inserted = history(&mut tx, entry, &stamp, true).await?;
    tx.commit().await?;
    if inserted {
        on_commit();
    }
    Ok(inserted)
}

fn detail_limit(settings: &Value, key: &str, env: &str, fallback: i64) -> i64 {
    settings[key]
        .as_i64()
        .filter(|n| *n > 0)
        .or_else(|| std::env::var(env).ok()?.parse().ok().filter(|n| *n > 0))
        .unwrap_or(fallback)
}

fn detail_label<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    const MAX_LABEL_BYTES: usize = 256;
    let s = text(entry, key)?;
    if s.len() > MAX_LABEL_BYTES
        || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/+".contains(&b))
        || s.contains("://")
        || ["sk-", "sk_", "AIza", "ghp_", "eyJ", "Bearer:"]
            .iter()
            .any(|prefix| s.starts_with(*prefix))
    {
        return None;
    }
    Some(s)
}

// Only protocol metadata; never copy headers, text, reasoning or raw previews.
pub(crate) fn detail_payload(value: &Value) -> Value {
    let mut safe = json!({"redacted":true});
    for key in ["stream", "parallel_tool_calls", "store"] {
        if let Some(flag) = value[key].as_bool() {
            safe[key] = json!(flag);
        }
    }
    for key in ["max_tokens", "max_completion_tokens", "max_output_tokens", "n"] {
        if value[key].is_u64() {
            safe[key] = value[key].clone();
        }
    }
    for key in ["status", "statusCode"] {
        if let Some(code @ 100..=599) = value[key].as_u64() {
            safe[key] = json!(code);
        }
    }
    if let Some(reason @ ("stop" | "length" | "tool_calls" | "content_filter" | "end_turn"
        | "max_tokens" | "tool_use" | "stop_sequence")) = value["finish_reason"].as_str()
    {
        safe["finish_reason"] = json!(reason);
    }
    safe
}

fn detail_metrics(entry: &Value) -> Value {
    let mut out = json!({"latency": {}, "tokens": {}});
    for field in ["total", "ttft"] {
        let n = &entry["latency"][field];
        if n.as_f64().is_some_and(|v| v >= 0.0) {
            out["latency"][field] = n.clone();
        }
    }
    let tokens = &entry["tokens"];
    if let Some(estimated) = tokens["estimated"].as_bool() {
        out["tokens"]["estimated"] = estimated.into();
    }
    for field in [
        "prompt_tokens", "completion_tokens", "input_tokens", "output_tokens",
        "cached_tokens", "reasoning_tokens", "cache_read_input_tokens",
        "cache_creation_input_tokens", "cache_creation_5m_input_tokens",
        "cache_creation_1h_input_tokens", "total_tokens",
    ] {
        if tokens[field].is_u64() {
            out["tokens"][field] = tokens[field].clone();
        }
    }
    for (group, field) in [
        ("cache_creation", "ephemeral_5m_input_tokens"),
        ("cache_creation", "ephemeral_1h_input_tokens"),
        ("prompt_tokens_details", "cached_tokens"),
        ("input_tokens_details", "cached_tokens"),
        ("completion_tokens_details", "reasoning_tokens"),
        ("output_tokens_details", "reasoning_tokens"),
    ] {
        if tokens[group][field].is_u64() {
            out["tokens"][group][field] = tokens[group][field].clone();
        }
    }
    let summary = &entry["pxpipe"];
    if let Some(applied) = summary["applied"].as_bool() {
        let mut safe = json!({"applied": applied});
        for key in [
            "originalChars", "threshold", "compressedBodyChars", "imagedChars",
            "imageCount", "imageBytes", "tokensBeforeEst", "tokensAfterEst",
            "tokensSavedEst", "savedPct", "durationMs",
        ] {
            if summary[key].is_number() {
                safe[key] = summary[key].clone();
            }
        }
        if summary["cacheOwnsControl"].is_boolean() {
            safe["cacheOwnsControl"] = summary["cacheOwnsControl"].clone();
        }
        if let Some(reason @ ("applied" | "disabled" | "not_installed" | "missing_body"
            | "unsupported_format" | "below_threshold" | "timeout" | "passthrough"
            | "transform_error")) = text(summary, "reason")
        {
            safe["reason"] = json!(reason);
        }
        out["pxpipe"] = safe;
    }
    out
}

enum QueuedDetail {
    Ready(Detail),
    Stream(Value),
}

pub(crate) mod spawn_usage_write {
    use super::*;

    pub(crate) struct Terminal(mpsc::OwnedPermit<QueuedDetail>);

    impl Terminal {
        pub(crate) fn send(self, entry: Value) {
            enqueue(self.0, entry);
        }
    }

    fn enqueue(permit: mpsc::OwnedPermit<QueuedDetail>, mut entry: Value) {
        for key in ["provider", "model", "connectionId"] {
            if detail_label(&entry, key).is_none() {
                entry[key] = Value::Null;
            }
        }
        let _registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        drop(permit.send(QueuedDetail::Stream(entry)));
    }

    pub(crate) fn opening_detail(pool: &SqlitePool, entry: Value) -> Option<Terminal> {
        let session = {
            let registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
            let writes = registry.get(&Handle::current().id())?;
            if writes.producers.is_closed() {
                return None;
            }
            writes.failed.clone()
        };
        let sender = detail_sender(pool, &session).ok()?;
        // Reserve both ends without waiting or borrowing a usage producer during SSE.
        let terminal = sender.clone().try_reserve_owned().ok()?;
        let opening = sender.try_reserve_owned().ok()?;
        enqueue(opening, entry);
        Some(Terminal(terminal))
    }
}

struct Detail {
    data: String,
    limit: i64,
    batch_size: usize,
    due: Instant,
}

fn detail_sender(pool: &SqlitePool, session: &Arc<AtomicBool>) -> Result<mpsc::Sender<QueuedDetail>> {
    let runtime = Handle::current().id();
    // Clones share the options address, kept alive by the consumer's pool handle.
    let key = std::ptr::from_ref(pool.options()) as usize;
    let mut registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let writes = registry.get_mut(&runtime)
        .filter(|w| Arc::ptr_eq(&w.failed, session))
        .ok_or_else(|| invalid("Detail session closed"))?;
    if writes.consumers.is_closed() || pool.is_closed() {
        return Err(invalid("Detail queue closed"));
    }
    let sender = writes.queues.entry(key).or_insert_with(|| {
        let (sender, receiver) = mpsc::channel(DETAIL_CAPACITY);
        let pool = pool.clone();
        let mut completion = WriteCompletion { failed: writes.failed.clone(), completed: false };
        let flush = writes.flush.clone();
        writes.consumers.spawn(async move {
            consume_details(runtime, key, pool, receiver, &completion.failed, flush).await;
            completion.completed = true;
            drop(completion);
        });
        sender
    });
    Ok(sender.clone())
}

async fn consume_details(
    runtime: Id,
    key: usize,
    pool: SqlitePool,
    mut receiver: mpsc::Receiver<QueuedDetail>,
    failed: &Arc<AtomicBool>,
    flush: CancellationToken,
) {
    while let Some(first) = receiver.recv().await {
        let mut batch = Vec::new();
        let mut due = None;
        let mut next = Some(first);
        while let Some(item) = next {
            let detail = match item {
                QueuedDetail::Ready(detail) => detail,
                QueuedDetail::Stream(entry) => match prepare_detail(&pool, &entry).await {
                    Ok(Some(detail)) => detail,
                    Ok(None) => break,
                    Err(_) => {
                        failed.store(true, Ordering::Release);
                        tracing::error!("Request detail preparation failed");
                        break;
                    }
                },
            };
            let deadline = due.unwrap_or(detail.due).min(detail.due);
            due = Some(deadline);
            let size = detail.batch_size;
            batch.push(detail);
            if batch.len() >= size {
                break;
            }
            next = tokio::select! {
                biased;
                _ = flush.cancelled() => receiver.try_recv().ok(),
                _ = pool.close_event() => None,
                _ = tokio::time::sleep_until(deadline) => None,
                item = receiver.recv() => item,
            };
        }
        if flush_details(&pool, &batch).await.is_err() {
            failed.store(true, Ordering::Release);
            tracing::error!("Request detail batch write failed");
        }
        // Retire idle workers atomically with enqueue, never between two pending batches.
        let mut registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(writes) = registry.get_mut(&runtime)
            && Arc::ptr_eq(&writes.failed, failed)
            && writes.queues.get(&key).is_some_and(|sender| sender.strong_count() == 1)
            && receiver.is_empty()
        {
            writes.queues.remove(&key);
            return;
        }
    }
}

async fn flush_details(pool: &SqlitePool, batch: &[Detail]) -> Result<()> {
    let Some(last) = batch.last() else { return Ok(()) };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for item in batch {
        sqlx::query(
            "INSERT INTO requestDetails(id,timestamp,provider,model,connectionId,status,data)
             VALUES(json_extract(?1,'$.id'),json_extract(?1,'$.timestamp'),
                    json_extract(?1,'$.provider'),json_extract(?1,'$.model'),
                    json_extract(?1,'$.connectionId'),json_extract(?1,'$.status'),?1)
             ON CONFLICT(id) DO UPDATE SET timestamp=excluded.timestamp,
             provider=excluded.provider, model=excluded.model, connectionId=excluded.connectionId,
             status=excluded.status, data=excluded.data",
        )
        .bind(&item.data)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "DELETE FROM requestDetails WHERE rowid IN (
         SELECT rowid FROM requestDetails ORDER BY timestamp DESC, rowid DESC LIMIT -1 OFFSET ?)",
    )
    .bind(last.limit)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Pass server-generated IDs and resolved labels only. Success means queued, not committed.
pub async fn save_request_detail(pool: &SqlitePool, entry: &Value) -> Result<bool> {
    let Some(detail) = prepare_detail(pool, entry).await? else { return Ok(false) };
    // Existing producers may deliver terminal details after admission closes.
    let (session, _permit) = match PRODUCER.try_with(Arc::clone) {
        Ok(session) => (session, None),
        Err(_) => {
            let registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
            let writes = registry.get(&Handle::current().id())
                .ok_or_else(|| invalid("Detail session closed"))?;
            if writes.producers.is_closed() || writes.producers.len() >= MAX_PENDING_WRITES {
                writes.failed.store(true, Ordering::Release);
                return Err(invalid("Detail write rejected"));
            }
            (writes.failed.clone(), Some(writes.producers.token()))
        }
    };
    // Only the bounded producer waits for capacity, never the stream reader.
    let permit = detail_sender(pool, &session)?.reserve_owned().await
        .map_err(|_| invalid("Detail queue closed"))?;
    // Release the temporary sender atomically with enqueue for idle retirement.
    let _registry = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    drop(permit.send(QueuedDetail::Ready(detail)));
    Ok(true)
}

async fn prepare_detail(pool: &SqlitePool, entry: &Value) -> Result<Option<Detail>> {
    let override_flag = std::env::var_os("ENABLE_REQUEST_LOGS")
        .map(|s| s.to_str().is_some_and(|v| v.eq_ignore_ascii_case("true")));
    if override_flag == Some(false) {
        return Ok(None);
    }
    let settings = get_settings(pool).await?;
    let enabled = override_flag.or_else(|| settings["enableObservability"].as_bool())
        .unwrap_or_else(|| std::env::var("OBSERVABILITY_ENABLED").as_deref() != Ok("false"));
    if !enabled {
        return Ok(None);
    }
    if !entry.is_object() {
        return Err(invalid("Invalid request detail"));
    }
    let limit = detail_limit(&settings, "observabilityMaxRecords", "OBSERVABILITY_MAX_RECORDS", 200);
    let max_bytes = detail_limit(&settings, "observabilityMaxJsonSize", "OBSERVABILITY_MAX_JSON_SIZE", 5)
        .saturating_mul(1024);
    let id = match text(entry, "id") {
        Some(_) => detail_label(entry, "id").ok_or_else(|| invalid("Invalid detail ID"))?.to_owned(),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let stamp = match text(entry, "timestamp") {
        Some(s) => iso_date(s, true)?,
        None => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    let provider = detail_label(entry, "provider");
    let model = detail_label(entry, "model");
    let account = detail_label(entry, "connectionId");
    let status = text(entry, "status").filter(|s| matches!(*s, "success" | "error" | "pending" | "streaming" | "cancelled"));
    let mut data = detail_metrics(entry);
    normalize_cache(&mut data["tokens"])?;
    data["id"] = json!(id);
    data["timestamp"] = json!(stamp);
    data["provider"] = json!(provider);
    data["model"] = json!(model);
    data["connectionId"] = json!(account);
    data["status"] = json!(status);
    const PAYLOADS: [&str; 4] = ["request", "providerRequest", "providerResponse", "response"];
    for field in PAYLOADS {
        let safe = detail_payload(&entry[field]);
        let encoded = safe.to_string();
        let size = encoded.encode_utf16().count();
        data[field] = if size as i64 > max_bytes {
            json!({"redacted":true, "_truncated":true, "_originalSize":size,
                "_preview":encoded.chars().take(200).collect::<String>()})
        } else {
            safe
        };
    }
    let raw = data.to_string();
    let batch_size = detail_limit(&settings, "observabilityBatchSize", "OBSERVABILITY_BATCH_SIZE", 20)
        .min(DETAIL_CAPACITY as i64) as usize;
    let interval = detail_limit(
        &settings, "observabilityFlushIntervalMs", "OBSERVABILITY_FLUSH_INTERVAL_MS", 5000,
    ).min(i32::MAX as i64) as u64;
    Ok(Some(Detail {
        data: raw,
        limit,
        batch_size,
        due: Instant::now() + Duration::from_millis(interval),
    }))
}

fn calculate_cost(t: &Value, price: &Value, input: i64, output: i64, cached: i64) -> Result<f64> {
    const MILLION: f64 = 1_000_000.0;
    let tier = &price["long_context"];
    // Older custom pricing records can store decimal rates as strings.
    let decimal = |v: &Value| {
        v.as_f64().or_else(|| v.as_str()?.trim().parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let long = decimal(&tier["threshold"]).is_some_and(|n| input as f64 > n);
    let rate = |key: &str, fallback: f64| -> Result<f64> {
        let v = if long && tier.get(key).is_some() {
            &tier[key]
        } else {
            &price[key]
        };
        if v.is_null() {
            return Ok(fallback);
        }
        if v.as_str() == Some("") {
            return Ok(fallback);
        }
        let n = decimal(v).ok_or_else(|| invalid("Invalid price"))?;
        Ok(if n == 0.0 && !v.is_string() { fallback } else { n })
    };
    // Node stores zero when either required rate is absent, even for a partial override.
    if ["input", "output"]
        .iter()
        .any(|&key| price.get(key).is_none() && !(long && tier.get(key).is_some()))
    {
        return Ok(0.0);
    }
    let base = rate("input", 0.0)?;
    let out = rate("output", 0.0)?;
    let created = tokens(
        t,
        "cache_creation_input_tokens",
        "cache_creation_input_tokens",
    )?;
    let hour = created.min(tokens(
        t,
        "cache_creation_1h_input_tokens",
        "cache_creation_1h_input_tokens",
    )?);
    // An explicit zero overrides nested counts, even when both formats are present.
    let reasoning = [t, &t["output_tokens_details"], &t["completion_tokens_details"]]
        .into_iter()
        .find(|group| !group["reasoning_tokens"].is_null())
        .map(|group| tokens(group, "reasoning_tokens", "reasoning_tokens"))
        .transpose()?
        .unwrap_or_default();
    let regular = (input - cached).saturating_sub(created).max(0);
    let mut cost = regular as f64 * (base / MILLION);
    if cached > 0 {
        cost += cached as f64 * (rate("cached", base)? / MILLION);
    }
    cost += output as f64 * (out / MILLION);
    if reasoning > 0 {
        cost += reasoning as f64 * (rate("reasoning", out)? / MILLION);
    }
    if created > 0 {
        cost += (created - hour) as f64 * (rate("cache_creation", base)? / MILLION);
        cost += hour as f64 * (rate("cache_creation_1h", base * 2.0)? / MILLION);
    }
    if !cost.is_finite() {
        return Err(invalid("Cost overflow"));
    }
    Ok(cost)
}

// Only expose usage counters, including for rows imported from older databases.
fn public_counts(mut counts: Value) -> Value {
    if let Some(fields) = counts.as_object_mut() {
        fields.retain(|key, value| {
            if matches!(
                key.as_str(),
                "prompt_tokens_details"
                    | "completion_tokens_details"
                    | "input_tokens_details"
                    | "output_tokens_details"
                    | "cache_creation"
            ) && value.is_object()
            {
                *value = public_counts(value.take());
                return true;
            }
            key.ends_with("_tokens") && (value.is_number() || value.is_null())
        });
    }
    counts
}

fn mask_key(key: &str) -> String {
    let key = key.trim();
    let size = key.chars().count();
    if size <= 12 {
        return "***".to_owned();
    }
    format!(
        "{}***{}",
        key.chars().take(8).collect::<String>(),
        key.chars().skip(size - 4).collect::<String>()
    )
}

fn iso_date(s: &str, live: bool) -> Result<String> {
    if !live {
        return crate::api::usage::filter_date(s).ok_or_else(|| invalid("Invalid usage date"));
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return Ok(format!("{date}T00:00:00.000Z"));
    }
    if s.parse::<chrono::NaiveDateTime>()
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M"))
        .is_ok()
    {
        // Keep live input validation but resolve DST gaps and overlaps like history filters.
        return crate::api::usage::filter_date(s).ok_or_else(|| invalid("Invalid usage date"));
    }
    Ok(chrono::DateTime::parse_from_rfc3339(s)
        .map_err(|_| invalid("Invalid usage date"))?
        .to_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

pub async fn get_usage_history(pool: &SqlitePool, filter: &Value) -> Result<Vec<Value>> {
    if !filter.is_object() {
        return Err(invalid("Invalid usage filter"));
    }
    use crate::api::usage::{counts, filter_date, scan_start, token_object};
    use futures_util::TryStreamExt;
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT timestamp,provider,model,connectionId,apiKey,endpoint,cost,status,tokens,promptTokens,completionTokens FROM usageHistory WHERE 1=1",
    );
    let field = |name: &str| -> Result<Option<&str>> {
        match &filter[name] {
            Value::Null => Ok(None),
            Value::String(s) if s.is_empty() => Ok(None),
            Value::String(s) => Ok(Some(s)),
            _ => Err(invalid("Invalid usage filter field")),
        }
    };
    for (name, clause) in [("provider", " AND provider="), ("model", " AND model=")] {
        if let Some(value) = field(name)? {
            query.push(clause).push_bind(value);
        }
    }
    let bound = |name: &str| -> Result<Option<String>> {
        field(name)?
            .map(|s| crate::api::usage::date_bound(s).ok_or_else(|| invalid("Invalid usage date")))
            .transpose()
    };
    let start = bound("startDate")?;
    let end = bound("endDate")?;
    // Imported timestamps retain their original offset. Narrow by date, then compare UTC instants.
    if let Some(s) = &start {
        query.push(" AND timestamp>=").push_bind(scan_start(s));
    }
    if let Some(day) = end.as_deref().and_then(|s| s.get(..10))
        .and_then(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
        .and_then(|d| d.succ_opt()).map(|d| d.to_string()).filter(|s| s.len() == 10)
    {
        query.push(" AND timestamp<").push_bind(format!("{day}Z"));
    }
    if !filter["keyId"].is_null() {
        let id = filter["keyId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| invalid("Invalid keyId"))?;
        query
            .push(" AND apiKey=(SELECT key FROM apiKeys WHERE id=")
            .push_bind(id)
            .push(" AND trim(key) <> '')");
    }
    query.push(" ORDER BY id ASC");
    let mut rows = query.build().fetch(pool);
    let mut entries = Vec::new();
    while let Some(row) = rows.try_next().await? {
        let Some(stamp) = row.try_get::<Option<&str>, _>("timestamp")?.and_then(filter_date) else {
            continue;
        };
        if start.as_ref().is_some_and(|s| &stamp < s) || end.as_ref().is_some_and(|s| &stamp > s) {
            continue;
        }
        let key = row.try_get::<Option<&str>, _>("apiKey")?;
        let raw = token_object(row.try_get("tokens")?);
        let estimated = raw["estimated"].as_bool();
        let mut tk = public_counts(raw);
        if tk["cache_creation"].is_object()
            || tk.get("cache_creation_1h_input_tokens").is_some()
            || tk.get("cache_creation_5m_input_tokens").is_some()
        {
            if normalize_cache(&mut tk).is_err() {
                tracing::debug!("Invalid legacy cache breakdown");
            }
        }
        if let Some(estimated) = estimated {
            tk["estimated"] = estimated.into();
        }
        let (p, c, _) = counts(&tk, row.try_get("promptTokens")?, row.try_get("completionTokens")?);
        for (primary, alt, n) in [("prompt_tokens", "input_tokens", p), ("completion_tokens", "output_tokens", c)] {
            if n > 0 && tk[primary].as_i64().unwrap_or_default() <= 0 && tk[alt].as_i64().unwrap_or_default() <= 0 {
                tk[primary] = json!(n);
            }
        }
        let endpoint = row.try_get::<Option<&str>, _>("endpoint")?;
        let mut entry = json!({
            "timestamp":stamp,
            "apiKeyMasked":key.filter(|k| !k.is_empty()).map(mask_key),
            "tokens":tk,
            "cost":row.try_get::<Option<f64>,_>("cost")?.unwrap_or_default(),
            "endpoint":endpoint.and_then(|path| path.split(['?', '#']).next()),
        });
        for name in ["provider", "model", "connectionId", "status"] {
            entry[name] = json!(row.try_get::<Option<&str>, _>(name)?);
        }
        entries.push(entry);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn history_key_and_time_boundaries() -> Result<()> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        sqlx::query("CREATE TABLE apiKeys(id TEXT, key TEXT)")
            .execute(&pool)
            .await?;
        sqlx::query("INSERT INTO apiKeys VALUES ('public','PRIVATE')")
            .execute(&pool)
            .await?;
        sqlx::query("CREATE TABLE usageHistory(id INTEGER PRIMARY KEY,timestamp TEXT,provider TEXT,model TEXT,connectionId TEXT,apiKey TEXT,endpoint TEXT,promptTokens INTEGER,completionTokens INTEGER,cost REAL,status TEXT,tokens TEXT,meta TEXT)").execute(&pool).await?;
        let mut tx = pool.begin().await?;
        for key in ["PRIVATE", "OTHER"] {
            history(
                &mut tx,
                &json!({"apiKey":key,"tokens":{
                    "accessToken":"PRIVATE", "other_tokens":"PRIVATE", "prompt_tokens":4,
                    "prompt_tokens_details":{"cached_tokens":2,"refreshToken":"PRIVATE"}
                }}),
                "2025-01-02T01:00:00+02:00",
                false,
            )
            .await?;
        }
        tx.commit().await?;
        let rows=get_usage_history(&pool,&json!({"keyId":"public","startDate":"2025-01-01T23:00:00Z","endDate":"2025-01-01T23:00:00Z"})).await?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["timestamp"], "2025-01-01T23:00:00.000Z");
        assert!(!rows[0].to_string().contains("PRIVATE"));
        assert_eq!(
            rows[0]["tokens"],
            json!({
                "prompt_tokens":4, "prompt_tokens_details":{"cached_tokens":2}
            })
        );
        assert!(
            get_usage_history(&pool, &json!({"keyId":"missing"}))
                .await?
                .is_empty()
        );
        assert!(
            get_usage_history(&pool, &json!({"keyId":" "}))
                .await
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn shared_prices_bill_cache_reads_and_writes_once() -> Result<()> {
        let price = crate::open_sse::config::pricing("claude", "claude-sonnet-4-6")
            .expect("missing shared model price");
        let read_only = calculate_cost(&json!({}), price, 10, 2, 4)?;
        assert!((read_only - 0.0000492).abs() < 1e-12);

        let writes = json!({"cache_creation_input_tokens":3,"cache_creation_1h_input_tokens":1});
        let mixed = calculate_cost(&writes, price, 10, 2, 4)?;
        assert!((mixed - 0.0000537).abs() < 1e-12);
        Ok(())
    }

    #[test]
    fn partial_prices_and_cache_tier_boundary() -> Result<()> {
        let tokens = json!({"cache_creation_input_tokens":2,"cache_creation_1h_input_tokens":3});
        for price in [json!({"input":1}), json!({"output":2})] {
            assert_eq!(calculate_cost(&tokens, &price, 10, 1, 2)?, 0.0);
        }
        let price =
            json!({"input":1,"output":2,"cached":0.5,"long_context":{"threshold":10,"input":3}});
        let cost = calculate_cost(&tokens, &price, 10, 1, 2)?;
        assert!((cost - 0.000013).abs() < 1e-12);
        Ok(())
    }

    #[test]
    fn long_context_can_supply_missing_rates_only_above_threshold() -> Result<()> {
        let tokens = json!({"reasoning_tokens":1,"cache_creation_input_tokens":2,
            "cache_creation_1h_input_tokens":1});
        for mut price in [json!({"input":1}), json!({"output":2})] {
            price["long_context"] = json!({"threshold":10,"input":3,"output":4,
                "cached":0.5,"reasoning":5,"cache_creation":6,"cache_creation_1h":7});
            assert_eq!(calculate_cost(&tokens, &price, 10, 1, 2)?, 0.0);
            let cost = calculate_cost(&tokens, &price, 11, 1, 2)?;
            assert!((cost - 0.000044).abs() < 1e-12);
        }
        Ok(())
    }

    #[tokio::test]
    async fn user_rate_replaces_gateway_without_merging_missing_fields() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = open(dir.path()).await?;
        let mut entry = json!({"provider":"gemini","model":"gemini-4-carbon",
            "tokens":{"input_tokens":1000000,"output_tokens":1000000}});
        for (index, (rate, expected)) in [
            (Value::Null, 24.0),
            (json!({"input":1,"output":2}), 3.0),
            (json!({"input":1}), 0.0),
            (json!({"output":2}), 0.0),
            (json!({"input":0,"output":2}), 2.0),
        ]
        .into_iter()
        .enumerate()
        {
            sqlx::query("INSERT OR REPLACE INTO kv(scope,key,value) VALUES('pricing','gemini',?)")
                .bind(json!({"gemini-4-carbon":rate}).to_string())
                .execute(&pool)
                .await?;
            entry["timestamp"] = json!(format!("2024-05-01T12:00:0{index}.000Z"));
            assert!(save_request_usage(&pool, &entry).await?);
            let cost: f64 =
                sqlx::query_scalar("SELECT cost FROM usageHistory ORDER BY id DESC LIMIT 1")
                    .fetch_one(&pool)
                    .await?;
            assert!((cost - expected).abs() < 1e-12);
        }
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn only_new_committed_usage_notifies() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = open(dir.path()).await?;
        let entry = json!({"timestamp":"2024-05-01T12:00:00.000Z","model":"demo"});
        let events = std::cell::Cell::new(0);
        let notify = || events.set(events.get() + 1);

        // A deferred constraint lets all three writes succeed before COMMIT fails.
        sqlx::query(
            "CREATE TABLE commit_guard (required_id INTEGER REFERENCES usageHistory(id) \
             DEFERRABLE INITIALLY DEFERRED)",
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            "CREATE TRIGGER guard_usage AFTER INSERT ON usageHistory BEGIN \
             INSERT INTO commit_guard VALUES (NEW.id + 1); END",
        )
        .execute(&pool)
        .await?;
        let err = save_and_notify(&pool, &entry, notify).await.unwrap_err();
        assert!(err.to_string().contains("FOREIGN KEY constraint failed"));
        assert_eq!(events.get(), 0);
        let state: (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM usageHistory), (SELECT COUNT(*) FROM usageDaily), \
             COALESCE((SELECT CAST(value AS INTEGER) FROM _meta WHERE key='totalRequestsLifetime'), 0)",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(state, (0, 0, 0));
        sqlx::query("DROP TRIGGER guard_usage").execute(&pool).await?;
        assert!(save_and_notify(&pool, &entry, notify).await?);
        assert_eq!(events.get(), 1);
        assert!(!save_and_notify(&pool, &entry, notify).await?);
        assert_eq!(events.get(), 1);
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_usage_rolls_back_before_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = open(dir.path()).await?;
        let stamp = "2024-05-01T12:00:00.000Z";
        let mut entry = json!({"timestamp":stamp,"model":"demo","tokens":{"prompt_tokens":10,"cached_tokens":2,"cache_read_input_tokens":7}});
        assert!(save_request_usage(&pool, &entry).await?);
        entry["tokens"]["prompt_tokens"] = json!(11);
        {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            assert!(history(&mut tx, &entry, stamp, true).await?);
            // Cancellation drops the transaction before commit.
        }
        pool.close().await;
        let pool = open(dir.path()).await?;
        let state: (i64, String, String) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM usageHistory), data, (SELECT value FROM _meta WHERE key='totalRequestsLifetime') FROM usageDaily",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(state.0, 1);
        let day = parse(&state.1)?;
        assert_eq!(day["requests"], 1);
        assert_eq!(day["promptTokens"], 10);
        assert_eq!(day["cachedTokens"], 2);
        assert_eq!(state.2, "1");
        let rows = get_usage_history(&pool, &json!({})).await?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["tokens"]["prompt_tokens"], 10);
        assert!(save_request_usage(&pool, &entry).await?);
        assert!(!save_request_usage(&pool, &entry).await?);
        let rows = get_usage_history(&pool, &json!({})).await?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["tokens"], entry["tokens"]);
        let raw: String = sqlx::query_scalar("SELECT data FROM usageDaily")
            .fetch_one(&pool)
            .await?;
        let day = parse(&raw)?;
        for totals in [&day, &day["byModel"]["demo"]] {
            assert_eq!(totals["requests"], 2);
            assert_eq!(totals["promptTokens"], 21);
            assert_eq!(totals["cachedTokens"], 4);
        }
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn usage_reopens_with_prices_filters_and_image_duplicates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = open(dir.path()).await?;
        let prices = json!({"demo":{"input":1,"output":2,"cached":0.5,"cache_creation":3,"reasoning":4,"long_context":{"threshold":9,"input":2}}});
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
            .bind(prices.to_string())
            .execute(&pool)
            .await?;
        let mut entry = json!({"provider":"example","model":"demo","apiKey":"abcdefgh-test-1234","timestamp":"2024-02-01T01:00:00.000Z","cost":999,"tokens":{"input_tokens":10,"output_tokens":2,"reasoning_tokens":1,"cache_read_input_tokens":2,"cache_creation_input_tokens":3,"cache_creation_1h_input_tokens":1}});
        let (a, b) = tokio::join!(
            save_request_usage(&pool, &entry),
            save_request_usage(&pool, &entry)
        );
        assert_ne!(a?, b?);
        entry["endpoint"] = json!("/v1/chat/completions");
        assert!(!save_request_usage(&pool, &entry).await?);
        entry["timestamp"] = json!("2024-02-02T01:00:00.000Z");
        entry["endpoint"] = json!("/api/v1/images/generations/");
        for _ in 0..2 {
            assert!(save_request_usage(&pool, &entry).await?);
        }
        pool.close().await;
        let pool = open(dir.path()).await?;
        let rows=get_usage_history(&pool,&json!({"provider":"example","model":"demo","startDate":"2024-02-01","endDate":"2024-02-01T02:00:00+01:00"})).await?;
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row["endpoint"], "/v1/chat/completions");
        assert_eq!(row["apiKeyMasked"], "abcdefgh***1234");
        assert!(row.get("apiKey").is_none());
        assert_eq!(row["tokens"], entry["tokens"]);
        assert!((row["cost"].as_f64().unwrap() - 0.000029).abs() < 1e-12);
        assert_eq!(get_usage_history(&pool, &json!({})).await?.len(), 3);
        let local_day = chrono::DateTime::parse_from_rfc3339(entry["timestamp"].as_str().unwrap())
            .unwrap()
            .with_timezone(&chrono::Local)
            .date_naive();
        let latest: String = sqlx::query_scalar("SELECT MAX(dateKey) FROM usageDaily")
            .fetch_one(&pool)
            .await?;
        assert_eq!(latest, local_day.to_string());
        let days: Vec<String> = sqlx::query_scalar("SELECT data FROM usageDaily ORDER BY dateKey")
            .fetch_all(&pool)
            .await?;
        assert_eq!(days.len(), 2);
        let day = parse(&days[1])?;
        assert_eq!(day["requests"], 2);
        assert_eq!(day["byModel"]["demo|example"]["cachedTokens"], 4);
        assert_eq!(day["promptTokens"], 20);
        assert_eq!(day["completionTokens"], 4);
        let total: String =
            sqlx::query_scalar("SELECT value FROM _meta WHERE key='totalRequestsLifetime'")
                .fetch_one(&pool)
                .await?;
        assert_eq!(total, "3");
        pool.close().await;
        Ok(())
    }
}
