use serde_json::Value;
use std::{sync::{Arc, Mutex}, time::{Duration, Instant}};

const TTL: Duration = Duration::from_secs(300);
const MAX_ACCOUNTS: usize = 128;
static CACHE: Mutex<Vec<Catalog>> = Mutex::new(Vec::new());

pub(crate) struct Catalog {
    key: [u8; 32],
    started: Instant,
    selected: Option<String>,
    ids: Arc<[String]>,
    size: usize,
}

impl Catalog {
    pub(crate) fn new(machine: &str, token: &str, started: Instant, rows: &[Model<'_>]) -> Self {
        Self {
            key: cache_key(machine, token),
            started,
            selected: selection(rows),
            ids: rows.iter().map(|m| m.id.to_owned()).collect(),
            size: rows.iter().map(|m| m.id.len() + std::mem::size_of::<String>()).sum(),
        }
    }

    pub(crate) fn publish(self) -> Option<Arc<[String]>> {
        const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
        let mut cache = CACHE.lock().ok()?;
        cache.retain(|entry| entry.started.elapsed() < TTL);
        if let Some(newer) = cache.iter().find(|e| e.key == self.key && e.started > self.started) {
            return Some(newer.ids.clone());
        }
        if self.ids.is_empty() || self.started.elapsed() >= TTL || self.size > MAX_CACHE_BYTES {
            return None;
        }
        cache.retain(|entry| entry.key != self.key);
        let mut total = self.size + cache.iter().map(|e| e.size).sum::<usize>();
        while cache.len() >= MAX_ACCOUNTS || total > MAX_CACHE_BYTES {
            total -= cache.remove(0).size;
        }
        let ids = self.ids.clone();
        cache.push(self);
        Some(ids)
    }
}

pub(crate) fn cached_ids(machine: &str, token: &str) -> Option<Arc<[String]>> {
    let key = cache_key(machine, token);
    CACHE.lock().ok()?.iter().find(|e| e.key == key && e.started.elapsed() < TTL)
        .map(|e| e.ids.clone())
}

fn cache_key(machine: &str, token: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::new().chain_update(machine.len().to_be_bytes()).chain_update(machine.as_bytes())
        .chain_update(token.as_bytes()).finalize().into()
}

fn selection(rows: &[Model<'_>]) -> Option<String> {
    rows.iter().filter(|m| m.flags.agent && !m.flags.chat_only && !m.flags.hidden
        && !matches!(m.id, "auto" | "default"))
        .min_by_key(|m| !m.flags.default_on).map(|m| m.id.to_owned())
}

pub(super) async fn auto_model(http: &reqwest::Client, token: &str, extra: &Value) -> Option<String> {
    let machine = extra["machineId"].as_str()?;
    let key = cache_key(machine, token);
    let cached = || CACHE.lock().ok()?.iter().find(|e| {
        e.key == key && e.started.elapsed() < TTL
    }).map(|e| e.selected.clone());
    if let Some(id) = cached() {
        return id;
    }
    fetch_catalog(http, token, extra, machine).await;
    cached().flatten()
}

async fn fetch_catalog(http: &reqwest::Client, token: &str, extra: &Value, machine: &str) -> Option<Arc<[String]>> {
    const MAX_BYTES: usize = 4 * 1024 * 1024;
    let started = Instant::now();
    let mut response = request(http, token, extra)?.send().await.ok()?;
    if response.status() != http::StatusCode::OK || response.version() != reqwest::Version::HTTP_2
        || response.content_length().is_some_and(|n| n > MAX_BYTES as u64) {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - bytes.len() { return None; }
        bytes.extend_from_slice(&chunk);
    }
    let rows = parse(&bytes, machine, token).ok()?;
    Catalog::new(machine, token, started, &rows).publish()
}

pub(crate) const URL: &str = "https://agent.api5.cursor.sh/agent.v1.AgentService/GetUsableModels";
const CURSOR_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MODELS: usize = 10_000;

pub(super) fn cursor_checksum(machine: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let timestamp = (chrono::Utc::now().timestamp_millis() / 1_000_000) as u32;
    // JavaScript masks shift counts to five bits, including the first two bytes.
    let mut previous = 165u8;
    let mut bits = 0u64;
    for (i, shift) in [8, 0, 24, 16, 8, 0].into_iter().enumerate() {
        previous = (previous ^ (timestamp >> shift) as u8).wrapping_add(i as u8);
        bits = (bits << 8) | u64::from(previous);
    }
    let mut value: String = (0..8)
        .rev()
        .map(|i| ALPHABET[((bits >> (6 * i)) & 63) as usize] as char)
        .collect();
    value.push_str(machine);
    value
}

pub(crate) fn request(
    http: &reqwest::Client,
    secret: &str,
    extra: &Value,
) -> Option<reqwest::RequestBuilder> {
    use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY, SHA256, digest};
    use uuid::Uuid;
    let machine = extra["machineId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())?;
    let mut hash = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    hash.update(Uuid::NAMESPACE_DNS.as_bytes());
    hash.update(secret.as_bytes());
    let mut session = [0u8; 16];
    session.copy_from_slice(&hash.finish().as_ref()[..16]);
    session[6] = session[6] & 15 | 0x50;
    session[8] = session[8] & 63 | 0x80;
    let client_key: String = digest(&SHA256, secret.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let req = http
        .post(URL)
        .version(reqwest::Version::HTTP_2)
        .timeout(CURSOR_TIMEOUT)
        .bearer_auth(secret)
        .header("accept", "application/proto")
        .header("content-type", "application/proto")
        .header("user-agent", "connect-es/1.6.1")
        .header("x-amzn-trace-id", format!("Root={}", Uuid::new_v4()))
        .header("x-client-key", client_key)
        .header("x-cursor-checksum", cursor_checksum(machine))
        .header("x-cursor-client-version", "3.12.17")
        .header(
            "x-cursor-client-commit",
            "0fb762053c34788bb7760d5673f8a6d4c8589d50",
        )
        .header("x-cursor-client-type", "ide")
        .header("x-cursor-client-os", std::env::consts::OS)
        .header(
            "x-cursor-client-arch",
            if cfg!(target_arch = "aarch64") {
                "aarch64"
            } else {
                "x64"
            },
        )
        .header("x-cursor-client-device-type", "desktop")
        .header("x-cursor-config-version", Uuid::new_v4().to_string())
        .header("x-cursor-timezone", "UTC")
        .header("x-ghost-mode", (extra["ghostMode"] != false).to_string())
        .header("x-request-id", Uuid::new_v4().to_string())
        .header("x-session-id", Uuid::from_bytes(session).to_string())
        .body(Vec::new());
    Some(req)
}

#[derive(Default, Clone, Copy)]
pub(super) struct Flags {
    pub(super) default_on: bool,
    pub(super) agent: bool,
    pub(super) chat_only: bool,
    pub(super) hidden: bool,
}

pub(crate) struct Model<'a> {
    pub(crate) id: &'a str,
    pub(crate) name: &'a str,
    pub(super) flags: Flags,
}

pub(crate) fn parse<'a>(
    mut input: &'a [u8],
    machine: &str,
    secret: &str,
) -> Result<Vec<Model<'a>>, ()> {
    let mut available = std::collections::HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    while !input.is_empty() {
        let (field, mut detail, _) = proto_field(&mut input)?;
        if !matches!(field, 1 | 2) {
            continue;
        }
        let mut fields = [""; 6];
        let mut flags = Flags::default();
        let mut found = 0u64;
        while !detail.is_empty() {
            let (tag, value, number) = proto_field(&mut detail)?;
            if tag > 35 || found & (1u64 << tag) != 0 {
                continue;
            }
            found |= 1u64 << tag;
            if field == 2 && tag != 1 {
                let on = number == Some(1);
                match tag {
                    2 => flags.default_on = on,
                    4 => flags.chat_only = on,
                    5 => flags.agent = on,
                    35 => flags.hidden = on,
                    _ => (),
                }
            } else if number.is_none() && matches!(tag, 1 | 3..=5) {
                fields[tag] = std::str::from_utf8(value).map_err(|_| ())?.trim();
            }
        }
        let [_, id, _, display, full, short] = fields;
        if id.is_empty() {
            continue;
        }
        if field == 2 {
            available.entry(id).or_insert(flags);
            if available.len() > MAX_MODELS {
                return Err(());
            }
            continue;
        }
        if !seen.insert(id) {
            continue;
        }
        let name = [full, short, display]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or(id);
        if rows.len() >= MAX_MODELS
            || [id, name]
                .iter()
                .any(|s| s.contains(machine) || s.contains(secret) || s.contains(char::is_control))
        {
            return Err(());
        }
        rows.push(Model { id, name, flags });
    }
    if rows.is_empty() {
        return Ok(rows);
    }
    for row in &mut rows {
        row.flags = available.get(row.id).copied().unwrap_or_default();
    }
    Ok(rows)
}

fn proto_field<'a>(input: &mut &'a [u8]) -> Result<(usize, &'a [u8], Option<u64>), ()> {
    fn varint(input: &mut &[u8]) -> Result<u64, ()> {
        let mut n = 0u64;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = (*input).split_first().ok_or(())?;
            *input = rest;
            if shift == 63 && byte > 1 {
                return Err(());
            }
            n |= u64::from(byte & 127) << shift;
            if byte < 128 {
                return Ok(n);
            }
        }
        Err(())
    }
    let tag = u32::try_from(varint(input)?).map_err(|_| ())?;
    if tag < 8 {
        return Err(());
    }
    let len = match tag & 7 {
        0 => {
            return Ok(((tag >> 3) as usize, &[], Some(varint(input)?)));
        }
        1 => 8,
        2 => usize::try_from(varint(input)?).map_err(|_| ())?,
        5 => 4,
        _ => return Err(()),
    };
    let (value, rest) = (*input).split_at_checked(len).ok_or(())?;
    *input = rest;
    Ok((
        if tag & 7 == 2 { (tag >> 3) as usize } else { 0 },
        value,
        None,
    ))
}
