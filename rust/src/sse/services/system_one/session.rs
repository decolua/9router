use ring::digest::{SHA256, digest};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(2 * 60 * 60);
const LIMIT: usize = 5000;
const ASSISTANT_PREFIX: usize = 50;
pub(crate) type Session = [u8; 32];
type Key = (String, Session);
static STORE: LazyLock<Mutex<HashMap<Key, (String, Instant)>>> = LazyLock::new(Default::default);

impl crate::ModelOps {
    pub(in crate::sse) fn reset_combo_sessions(name: Option<&str>) {
        let mut store = STORE.lock().unwrap_or_else(|e| e.into_inner());
        match name {
            Some(name) => store.retain(|(combo, _), _| combo.as_str() != name),
            None => store.clear(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Binding {
    key: Key,
    pub model: String,
}
impl Binding {
    pub fn clear(&self) {
        let mut store = STORE.lock().unwrap_or_else(|e| e.into_inner());
        if store.get(&self.key).is_some_and(|(m, _)| m == &self.model) {
            store.remove(&self.key);
        }
    }
    pub(super) fn get(
        name: &str,
        session: Session,
        models: &[super::Candidate<'_>],
    ) -> Option<Self> {
        let key = (name.to_owned(), session);
        let mut store = STORE.lock().unwrap_or_else(|e| e.into_inner());
        let (model, used) = store.get_mut(&key)?;
        if used.elapsed() > TTL || !models.iter().any(|m| m.0 == model.as_str()) {
            store.remove(&key);
            return None;
        }
        *used = Instant::now();
        Some(Self {
            key,
            model: model.clone(),
        })
    }
    pub(super) fn set(name: &str, session: Session, model: &str) -> Self {
        let key = (name.to_owned(), session);
        let mut store = STORE.lock().unwrap_or_else(|e| e.into_inner());
        if store.len() >= LIMIT {
            store.retain(|_, (_, t)| t.elapsed() <= TTL);
        }
        if store.len() >= LIMIT {
            let mut oldest: Vec<_> = store.iter().map(|(k, (_, t))| (*t, k.clone())).collect();
            oldest.sort_by_key(|x| x.0);
            for (_, k) in oldest.into_iter().take(LIMIT / 4) {
                store.remove(&k);
            }
        }
        store.insert(key.clone(), (model.to_owned(), Instant::now()));
        Self {
            key,
            model: model.to_owned(),
        }
    }
}

fn valid(s: &str) -> Option<&str> {
    let s = super::trim(s);
    (!s.is_empty() && s.encode_utf16().count() <= 256).then_some(s)
}
fn hash(s: &str) -> Session {
    let mut bytes = [0; 32];
    bytes.copy_from_slice(digest(&SHA256, s.as_bytes()).as_ref());
    bytes
}
fn hex_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
}

pub(crate) fn session(headers: &http::HeaderMap, body: &Value) -> Option<Session> {
    let header = |key: &str| headers.get(key)?.to_str().ok().and_then(valid);
    let user = body["metadata"]["user_id"].as_str().unwrap_or_default();
    let meta = user
        .starts_with('{')
        .then(|| serde_json::from_str::<Value>(user).ok())
        .flatten();
    if let Some(id) = user
        .rsplit_once("_session_")
        .map(|p| p.1)
        .filter(|s| hex_id(s) && !s.bytes().any(|c| c.is_ascii_uppercase()))
        .and_then(valid)
        .or_else(|| meta.as_ref()?["session_id"].as_str().and_then(valid))
        .or_else(|| header("x-claude-code-session-id"))
    {
        return Some(hash(&format!("claude:{id}")));
    }
    let sid = &body["request"]["sessionId"];
    let scalar = (sid.is_number() || sid.is_boolean()).then(|| sid.to_string());
    let envelope = || {
        if !sid.is_null() && sid != "" {
            return sid.as_str().or(scalar.as_deref()).and_then(valid);
        }
        let mut parts = body["requestId"].as_str()?.split('/');
        let prefix = parts.next()?;
        let id = parts.next()?;
        parts.next()?;
        (!prefix.is_empty()
            && prefix.bytes().all(|b| b.is_ascii_alphabetic())
            && id.len() == 36
            && hex_id(id))
        .then_some(id)
    };
    if let Some(id) = envelope() {
        return Some(hash(&format!("antigravity:{id}")));
    }
    if let Some(id) = [
        "x-session-id",
        "session-id",
        "session_id",
        "x-amp-thread-id",
        "x-client-request-id",
    ]
    .into_iter()
    .find_map(header)
    .or_else(|| {
        [
            &body["prompt_cache_key"],
            &body["session_id"],
            &body["conversation_id"],
            &body["metadata"]["user_id"],
        ]
        .into_iter()
        .find_map(|v| valid(v.as_str()?))
    }) {
        return Some(hash(id));
    }
    let mut prefix = Vec::with_capacity(ASSISTANT_PREFIX);
    for msg in super::messages(body)
        .iter()
        .filter(|m| m["role"] == "assistant")
    {
        let content = &msg["content"];
        for text in content
            .as_str()
            .into_iter()
            .chain(super::items(content).iter().filter_map(|p| {
                p["text"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or(p["output"].as_str())
            }))
        {
            prefix.extend(text.encode_utf16().take(ASSISTANT_PREFIX - prefix.len()));
            if prefix.len() == ASSISTANT_PREFIX {
                return Some(hash(&format!(
                    "assistant:{}",
                    String::from_utf16_lossy(&prefix)
                )));
            }
        }
    }
    None
}
