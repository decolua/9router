use super::*;
use std::sync::{LazyLock, Mutex, MutexGuard};
use tokio::{
    sync::{broadcast, watch},
    time::{Duration, Instant, sleep_until},
};

const IDLE: Duration = Duration::from_secs(15 * 60);
const HIGHLIGHT: Duration = Duration::from_secs(10);
const PENDING: Duration = Duration::from_millis(150);
const UPDATE: Duration = Duration::from_millis(250);
const RING_CAP: i64 = 50;
const ACCOUNT_TTL: Duration = Duration::from_secs(30);
const ACTIVITY_CAPACITY: usize = 64;

#[derive(Clone, PartialEq)]
struct Group {
    model: String,
    provider: String,
    connection: String,
}

struct StateData {
    groups: Vec<(Group, usize)>,
    error: Option<(String, Instant)>,
    activity: broadcast::Sender<Vec<String>>,
    pending: watch::Sender<()>,
    updates: watch::Sender<u64>,
}

static LIVE: LazyLock<Mutex<StateData>> = LazyLock::new(|| {
    Mutex::new(StateData {
        groups: Vec::new(),
        error: None,
        activity: broadcast::channel(ACTIVITY_CAPACITY).0,
        pending: watch::channel(()).0,
        updates: watch::channel(0).0,
    })
});

fn state() -> MutexGuard<'static, StateData> {
    LIVE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn usage_committed() {
    state().updates.send_modify(|version| *version = version.wrapping_add(1));
}

impl StateData {
    fn providers(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        self.groups
            .iter()
            .filter_map(|(group, _)| {
                let id = &group.provider;
                (public_label(id, false) && seen.insert(id)).then(|| id.clone())
            })
            .collect()
    }

    fn changed(&self, activity: bool) {
        if activity && self.activity.receiver_count() > 0 {
            let _ = self.activity.send(self.providers());
        }
        self.pending.send_replace(());
    }
}

#[must_use]
pub(crate) struct PendingRequest {
    request: std::sync::Arc<Mutex<Option<Group>>>,
    deadline: watch::Sender<Instant>,
    timer: tokio::task::AbortHandle,
}

pub(crate) fn start_request(model: &str, provider: &str, connection_id: &str) -> PendingRequest {
    let group = Group {
        model: model.into(),
        provider: provider.into(),
        connection: connection_id.into(),
    };
    let (deadline, mut rx) = watch::channel(Instant::now() + IDLE);
    let request = std::sync::Arc::new(Mutex::new(Some(group.clone())));
    let timer = request.clone();
    let mut data = state();
    if let Some((_, count)) = data.groups.iter_mut().find(|(key, _)| key == &group) {
        *count += 1;
        data.changed(false);
    } else {
        data.groups.push((group, 1));
        data.changed(true);
    }
    drop(data);
    let task = tokio::spawn(async move {
        loop {
            let until = *rx.borrow_and_update();
            tokio::select! {
                biased;
                changed = rx.changed() => if changed.is_err() { break },
                _ = sleep_until(until) => {
                    let mut slot = timer.lock().unwrap_or_else(|e| e.into_inner());
                    if *rx.borrow() <= Instant::now() {
                        end(slot.take(), false);
                        break;
                    }
                }
            }
        }
    });
    PendingRequest {
        request,
        deadline,
        timer: task.abort_handle(),
    }
}

fn end(group: Option<Group>, failed: bool) {
    let Some(group) = group else { return };
    let mut data = state();
    let Some(i) = data.groups.iter().position(|(key, _)| key == &group) else {
        return;
    };
    data.groups[i].1 -= 1;
    let last = data.groups[i].1 == 0;
    if last {
        data.groups.remove(i);
    }
    if failed && public_label(&group.provider, false) {
        data.error = Some((group.provider.to_lowercase(), Instant::now() + HIGHLIGHT));
    }
    data.changed(last);
}

impl PendingRequest {
    pub(crate) fn touch(&self) {
        let slot = self.request.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            self.deadline.send_replace(Instant::now() + IDLE);
        }
    }

    pub(crate) fn finish(self, failed: bool) {
        end(
            self.request
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take(),
            failed,
        );
    }
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.timer.abort();
        end(
            self.request
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take(),
            false,
        );
    }
}

pub(super) fn overlay(out: &mut Value, labels: Option<&Labels>) -> Option<Instant> {
    let (groups, error) = {
        let mut data = state();
        if data
            .error
            .as_ref()
            .is_some_and(|(_, until)| *until <= Instant::now())
        {
            data.error = None;
        }
        (data.groups.clone(), data.error.clone())
    };
    let mut active = Vec::new();
    let mut pending = json!({"byAccount":{},"byModel":{}});
    for (group, count) in groups {
        let Group {
            model,
            provider,
            connection,
        } = group;
        let model = public_model(&model);
        let key = if public_label(&provider, false) {
            format!("{model} ({provider})")
        } else {
            model.to_owned()
        };
        if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
            continue;
        }
        let add = |total: &mut Value| {
            *total = json!(total.as_u64().unwrap_or_default() + count as u64);
        };
        add(&mut pending["byModel"][&key]);
        if public_label(&connection, false)
            && !matches!(connection.as_str(), "__proto__" | "prototype" | "constructor")
        {
            add(&mut pending["byAccount"][&connection][&key]);
        }
    }
    if let Some(labels) = labels && let Some(accounts) = pending["byAccount"].as_object() {
        for (connection, models) in accounts {
            let Some(models) = models.as_object() else { continue };
            for (key, count) in models {
                let (model, provider) = key.strip_suffix(')')
                    .and_then(|s| s.rsplit_once(" ("))
                    .unwrap_or((key.as_str(), "unknown"));
                active.push(json!({"model":model,"provider":provider,"account":labels.account(connection),"count":count}));
            }
        }
    }
    out["pending"] = pending;
    if labels.is_some() {
        out["activeRequests"] = Value::Array(active);
    }
    out["errorProvider"] = json!(error.as_ref().map_or("", |(id, _)| id.as_str()));
    error.map(|(_, until)| until)
}

fn activity(ids: Vec<String>) -> Event {
    Event::default()
        .event("activity")
        .data(json!(ids).to_string())
}

async fn wait(deadline: Option<Instant>) {
    match deadline {
        Some(until) => sleep_until(until).await,
        None => std::future::pending().await,
    }
}

pub(super) fn events(
    pool: SqlitePool,
    f: Filter,
) -> impl futures_util::Stream<Item = std::result::Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        // Activity and quick snapshots are global, never key-scoped.
        if f.key.is_some() || pool.is_closed() {
            return;
        }
        // Keep subscriptions and timers owned by this response so disconnect drops them together.
        let (mut changes, mut pending, mut updates, initial) = {
            let data = state();
            (data.activity.subscribe(), data.pending.subscribe(), data.updates.subscribe(), data.providers())
        };
        yield Ok(activity(initial));
        let mut quick = QuickSnapshot::default();
        let mut cached = Value::Null;
        let mut refresh = true;
        let mut due = None;
        let mut update_due = None;
        let mut expires = None;
        let closed = pool.close_event();
        tokio::pin!(closed);
        loop {
            let result = {
                let work = async {
                    if refresh {
                        let stats = report(&pool, &f).await?;
                        return Ok::<_, sqlx::Error>((Some(stats), None));
                    }
                    loop {
                        tokio::select! {
                            _ = pending.changed(), if due.is_none() => due = Some(Instant::now() + PENDING),
                            _ = updates.changed(), if update_due.is_none() => update_due = Some(Instant::now() + UPDATE),
                            _ = wait(expires) => {
                                expires = None;
                                due.get_or_insert(Instant::now() + PENDING);
                            }
                            _ = wait(due) => {
                                pending.borrow_and_update();
                                due = None;
                                break;
                            }
                            _ = wait(update_due) => {
                                updates.borrow_and_update();
                                update_due = None;
                                refresh = true;
                                break;
                            }
                        }
                    }
                    let version = *updates.borrow();
                    quick.refresh(&pool, version).await?;
                    Ok((None, Some(())))
                };
                tokio::pin!(work);
                loop {
                    let ids = tokio::select! {
                        _ = &mut closed => return,
                        ids = changes.recv() => match ids {
                                Ok(ids) => ids,
                                Err(broadcast::error::RecvError::Lagged(_)) => {
                                    let data = state();
                                    changes = data.activity.subscribe();
                                    data.providers()
                                }
                                Err(broadcast::error::RecvError::Closed) => return,
                        },
                        result = &mut work => break result,
                    };
                    yield Ok(activity(ids));
                }
            };
            let Ok((full, light)) = result else { break };
            if let Some(stats) = full {
                cached = stats;
                refresh = false;
                expires = state().error.as_ref().map(|(_, until)| *until);
            } else if light.is_some() {
                cached["recentRequests"] = quick.recent.clone();
                // Node caches pending by reference; refresh the owned snapshot on every quick push.
                expires = overlay(&mut cached, Some(&quick.labels));
            }
            yield Ok(Event::default().data(cached.to_string()));
        }
    }
}

#[derive(Default)]
struct QuickSnapshot {
    labels: Labels,
    loaded: Option<Instant>,
    version: Option<u64>,
    recent: Value,
}

impl QuickSnapshot {
    async fn refresh(&mut self, pool: &SqlitePool, version: u64) -> Result<()> {
        if self.loaded.is_none_or(|at| at.elapsed() >= ACCOUNT_TTL) {
            let mut conn = pool.acquire().await?;
            self.labels = Labels::load(&mut conn).await?;
            self.loaded = Some(Instant::now());
        }
        // Pending changes do not modify the last committed requests.
        if self.version == Some(version) {
            return Ok(());
        }
        // The live ring uses token JSON alone, even when legacy columns contain counts.
        let mut rows = sqlx::query(
            "SELECT timestamp,provider,model,NULL,NULL,endpoint,NULL,NULL,NULL,cast(status as text),tokens
             FROM usageHistory ORDER BY id DESC LIMIT ?",
        )
        .bind(RING_CAP)
        .fetch_all(pool).await?;
        // Stable sort keeps insertion order on ties; SQLite treats zone-less times as UTC.
        rows.reverse();
        rows.sort_by_cached_key(|row| {
            std::cmp::Reverse(row.try_get::<&str, _>(0).ok()
                .and_then(canonical_stamp).map(|stamp| stamp.into_owned()))
        });
        let mut recent = Recent::default();
        for row in rows {
            recent.push(&row);
            if recent.items.len() == RECENT_LIMIT {
                break;
            }
        }
        self.recent = Value::Array(recent.items);
        self.version = Some(version);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::start_request;
    use crate::lib::auth::{AuthState, SESSION_COOKIE};
    use axum::{Router, body::{Body, BodyDataStream, to_bytes}, http::Request};
    use futures_util::StreamExt;
    use serde_json::{Value, json};
    use tokio::time::{Duration, timeout};
    use tower::ServiceExt;

    async fn frame(stream: &mut BodyDataStream, activity: bool) -> Value {
        let bytes = timeout(Duration::from_secs(5), stream.next())
            .await.expect("missing usage event").expect("stream closed").unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        let prefix = if activity { "event: activity\ndata: " } else { "data: " };
        let data = text.strip_prefix(prefix).unwrap().strip_suffix("\n\n").unwrap();
        serde_json::from_str(data).unwrap()
    }

    async fn connect(app: &Router, cookie: &str, providers: Value) -> BodyDataStream {
        let request = Request::get("/api/usage/stream")
            .header("cookie", cookie)
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        let mut stream = response.into_body().into_data_stream();
        assert_eq!(frame(&mut stream, true).await, providers);
        stream
    }

    fn check(snapshot: &Value, count: usize) {
        if count == 0 {
            assert_eq!(snapshot["pending"], json!({"byAccount":{},"byModel":{}}));
            assert_eq!(snapshot["activeRequests"], json!([]));
            return;
        }
        assert_eq!(snapshot["pending"], json!({
            "byModel":{"demo (example)":count},
            "byAccount":{"live-id":{"demo (example)":count}}
        }));
        assert_eq!(snapshot["activeRequests"], json!([{
            "model":"demo","provider":"example","account":"Account live-id...","count":count
        }]));
    }

    #[tokio::test]
    async fn router_pending_finish_and_reconnect() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", auth.issue());
        let app = crate::api::router(auth);
        sqlx::query("INSERT INTO apiKeys(id,name,key,isActive,createdAt) VALUES('k1','k1','synthetic-live',1,CURRENT_TIMESTAMP)")
            .execute(&pool).await.unwrap();

        let first = start_request("demo", "example", "live-id");
        let last = start_request("demo", "example", "live-id");
        let mut stream = connect(&app, &cookie, json!(["example"])).await;
        check(&frame(&mut stream, false).await, 2);
        let subscriptions = || {
            let data = super::state();
            [
                data.activity.receiver_count(),
                data.pending.receiver_count(),
                data.updates.receiver_count(),
            ]
        };
        let mut closing = connect(&app, &cookie, json!(["example"])).await;
        check(&frame(&mut closing, false).await, 2);
        assert_eq!(subscriptions(), [2; 3]);
        first.finish(false);
        // Poll into the pending refresh before disconnecting just this viewer.
        assert!(futures_util::poll!(closing.next()).is_pending());
        drop(closing);
        assert_eq!(subscriptions(), [1; 3]);
        check(&frame(&mut stream, false).await, 1);
        drop(stream);
        assert_eq!(subscriptions(), [0; 3]);

        for (route, pending) in [("stats?keyId=k1", 0), ("history?keyId=k1", 0), ("history", 1)] {
            let request = Request::get(format!("/api/usage/{route}"))
                .header("cookie", cookie.as_str())
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), 200);
            let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            let scoped: Value = serde_json::from_slice(&body).unwrap();
            check(&scoped, pending);
        }

        let mut stream = connect(&app, &cookie, json!(["example"])).await;
        check(&frame(&mut stream, false).await, 1);
        last.finish(false);
        assert_eq!(frame(&mut stream, true).await, json!([]));
        check(&frame(&mut stream, false).await, 0);
        drop(stream);
        let mut stream = connect(&app, &cookie, json!([])).await;
        check(&frame(&mut stream, false).await, 0);
        let unopened = super::events(pool.clone(), super::filter("period=all").unwrap());
        timeout(Duration::from_secs(5), pool.close())
            .await
            .expect("usage stream blocked pool shutdown");
        assert!(timeout(Duration::from_secs(5), stream.next())
            .await
            .expect("usage stream stayed open after shutdown")
            .is_none());
        tokio::pin!(unopened);
        assert!(timeout(Duration::from_secs(5), unopened.next())
            .await
            .expect("closed pool blocked first poll")
            .is_none());
    }
}
