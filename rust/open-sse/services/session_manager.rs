use ring::digest::{SHA256, digest};
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(2 * 60 * 60);
const CONNECTION_LIMIT: usize = 1000;
const ASSISTANT_LIMIT: usize = 5000;
const PREFIX: usize = 50;
type Store = Mutex<VecDeque<(Vec<u8>, String, Instant)>>;
static CONNECTIONS: Store = Mutex::new(VecDeque::new());
static ASSISTANTS: Store = Mutex::new(VecDeque::new());

fn generated() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4(),
        chrono::Utc::now().timestamp_millis()
    )
}

fn cached(store: &Store, key: &[u8], limit: usize) -> String {
    let mut entries = store.lock().unwrap_or_else(|err| err.into_inner());
    entries.retain(|(_, _, used)| used.elapsed() <= TTL);
    if let Some((_, id, used)) = entries.iter_mut().find(|(k, _, _)| k.as_slice() == key) {
        *used = Instant::now();
        return id.clone();
    }
    if entries.len() >= limit {
        entries.pop_front();
    }
    let id = generated();
    entries.push_back((key.to_vec(), id.clone(), Instant::now()));
    id
}

fn normalized(v: &Value) -> Option<&str> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
}

pub(super) fn resolve(body: &Value, c: &Value) -> String {
    let headers = &c["rawHeaders"];
    let user = &body["metadata"]["user_id"];
    if let Some(id) = user.as_str() {
        if let Some((_, suffix)) = id.rsplit_once("_session_") {
            if !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9' | b'-'))
            {
                return format!("claude:{suffix}");
            }
        }
        if id.starts_with('{')
            && let Ok(meta) = serde_json::from_str::<Value>(id)
            && let Some(session) = normalized(&meta["session_id"])
        {
            return format!("claude:{session}");
        }
    }
    if let Some(id) = normalized(&headers["x-claude-code-session-id"]) {
        return format!("claude:{id}");
    }
    if let Some(id) = normalized(&body["request"]["sessionId"]) {
        return format!("antigravity:{id}");
    }
    if let Some(request) = body["requestId"].as_str()
        && let Some((prefix, rest)) = request.split_once('/')
        && let Some((id, _)) = rest.split_once('/')
        && !prefix.is_empty()
        && prefix.bytes().all(|b| b.is_ascii_alphabetic())
        && id.len() == 36
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return format!("antigravity:{id}");
    }
    for header in [
        "x-session-id",
        "session-id",
        "session_id",
        "x-amp-thread-id",
        "x-client-request-id",
    ] {
        if let Some(id) = normalized(&headers[header]) {
            return id.to_owned();
        }
    }
    for v in [
        &body["prompt_cache_key"],
        &body["session_id"],
        &body["conversation_id"],
        user,
    ] {
        if let Some(id) = normalized(v) {
            return id.to_owned();
        }
    }
    let connection = normalized(&c["connectionId"])
        .or_else(|| normalized(&c["id"]))
        .unwrap_or_default();
    let messages = body["messages"]
        .as_array()
        .or_else(|| body["input"].as_array());
    let mut text = String::new();
    for msg in messages
        .into_iter()
        .flatten()
        .filter(|m| m["role"] == "assistant")
    {
        let content = &msg["content"];
        if let Some(s) = content.as_str() {
            text.extend(s.chars().take(PREFIX));
        }
        for part in content.as_array().into_iter().flatten() {
            let s = part["text"]
                .as_str()
                .or_else(|| part["output"].as_str())
                .unwrap_or_default();
            text.extend(s.chars().take(PREFIX));
            if text.len() >= PREFIX * 4 {
                break;
            }
        }
        if text.encode_utf16().count() >= PREFIX {
            let prefix =
                String::from_utf16_lossy(&text.encode_utf16().take(PREFIX).collect::<Vec<_>>());
            let hash = digest(&SHA256, format!("codex:{connection}:{prefix}").as_bytes());
            return cached(&ASSISTANTS, &hash.as_ref()[..8], ASSISTANT_LIMIT);
        }
    }
    if let Some(id) = normalized(&c["providerSpecificData"]["workspaceId"]) {
        return id.to_owned();
    }
    if connection.is_empty() {
        return generated();
    }
    cached(&CONNECTIONS, connection.as_bytes(), CONNECTION_LIMIT)
}
