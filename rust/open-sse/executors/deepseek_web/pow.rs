// DeepSeekHashV1 PoW challenge + solver (port of deepseek-web/pow.js, lib/deepseek-pow.js,
// lib/deepseek-pow-hash.js and lib/deepseek-pow-worker.mjs).
use super::super::{NetworkPolicy, TransportError};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Url, header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue}};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Semaphore;

const CHALLENGE_URL: &str = "https://chat.deepseek.com/api/v0/chat/create_pow_challenge";
const ALGORITHM: &str = "DeepSeekHashV1";
const MAX_DIFFICULTY: i64 = 250_000;
const MAX_SALT_LENGTH: usize = 1024;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_CONCURRENT_WORKERS: usize = 2;
const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const REQUEST_TIMEOUT: Duration = Duration::from_millis(300_000);
const BLOCK: usize = 136;
const ROUNDS: usize = 23;

#[derive(Clone)]
pub(super) struct Challenge {
    pub(super) algorithm: String,
    pub(super) challenge: String,
    pub(super) salt: String,
    pub(super) difficulty: i64,
    pub(super) expire_at: i64,
    pub(super) signature: String,
    pub(super) target_path: String,
}

fn transport_message(err: TransportError) -> String {
    format!("create_pow_challenge {err:?}")
}

fn safe_int(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    let n = value.as_f64()?;
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 {
        Some(n as i64)
    } else {
        None
    }
}

pub(super) async fn request_challenge(
    access_token: &str, base_headers: &HeaderMap, target_path: &str, policy: &NetworkPolicy<'_>,
) -> Result<Challenge, String> {
    let url = Url::parse(CHALLENGE_URL).map_err(|_| "Invalid DeepSeek PoW URL".to_string())?;
    let http = crate::open_sse::lib::client(&url, policy, true).await.map_err(transport_message)?;
    let mut headers = base_headers.clone();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let mut auth = HeaderValue::from_str(&format!("Bearer {access_token}"))
        .map_err(|_| "Invalid DeepSeek access token".to_string())?;
    auth.set_sensitive(true);
    headers.insert(AUTHORIZATION, auth);
    let body = json!({"target_path": target_path});
    let payload = serde_json::to_vec(&body).map_err(|_| "Invalid PoW challenge payload".to_string())?;
    let request = http.post(url).headers(headers).body(payload);
    let future = async move {
        let response = request.send().await.map_err(|e| format!("create_pow_challenge {e}"))?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(format!("create_pow_challenge HTTP {status}"));
        }
        let bytes = response.bytes().await.map_err(|e| format!("create_pow_challenge {e}"))?;
        serde_json::from_slice::<Value>(&bytes).map_err(|_| "Invalid DeepSeek PoW challenge".to_string())
    };
    let json = tokio::time::timeout(REQUEST_TIMEOUT, future).await
        .map_err(|_| "create_pow_challenge timeout".to_string())??;
    let raw = json["data"]["biz_data"].get("challenge")
        .filter(|v| v.is_object())
        .or_else(|| json["biz_data"].get("challenge").filter(|v| v.is_object()))
        .cloned()
        .unwrap_or(Value::Null);
    let mut candidate = raw.as_object().cloned().unwrap_or_default();
    candidate.insert("target_path".into(), json!(target_path));
    let candidate = Value::Object(candidate);
    let algorithm = candidate.get("algorithm").and_then(Value::as_str).map(str::to_owned);
    let challenge = candidate.get("challenge").and_then(Value::as_str).map(str::to_owned);
    let salt = candidate.get("salt").and_then(Value::as_str).map(str::to_owned);
    let signature = candidate.get("signature").and_then(Value::as_str).map(str::to_owned);
    let difficulty = candidate.get("difficulty").and_then(safe_int);
    let expire_at = candidate.get("expire_at").and_then(safe_int);
    let target_path = candidate.get("target_path").and_then(Value::as_str).map(str::to_owned);
    let (Some(algorithm), Some(challenge), Some(salt), Some(signature), Some(difficulty), Some(expire_at), Some(target_path)) =
        (algorithm, challenge, salt, signature, difficulty, expire_at, target_path)
    else {
        return Err("Invalid DeepSeek PoW challenge".into());
    };
    if difficulty < 1 || expire_at < 0 {
        return Err("Invalid DeepSeek PoW challenge".into());
    }
    Ok(Challenge { algorithm, challenge, salt, difficulty, expire_at, signature, target_path })
}

struct Tables {
    pi: [usize; 24],
    rotl: [u32; 24],
    iota_h: [u32; 24],
    iota_l: [u32; 24],
}

fn tables() -> &'static Tables {
    static TABLES: OnceLock<Tables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut pi = [0usize; 24];
        let mut rotl = [0u32; 24];
        let mut iota_h = [0u32; 24];
        let mut iota_l = [0u32; 24];
        let mut r: u64 = 1;
        let mut x: i64 = 1;
        let mut y: i64 = 0;
        for round in 0..24usize {
            let nx = y;
            let ny = (2 * x + 3 * y).rem_euclid(5);
            x = nx;
            y = ny;
            pi[round] = (2 * (5 * y + x)) as usize;
            rotl[round] = ((((round + 1) * (round + 2)) / 2) % 64) as u32;
            let mut t: u64 = 0;
            for j in 0..7u32 {
                r = ((r << 1) ^ ((r >> 7) * 0x71)) % 256;
                if r & 2 != 0 {
                    t ^= 1u64 << ((1u64 << j) - 1);
                }
            }
            iota_h[round] = (t & 0xffff_ffff) as u32;
            iota_l[round] = (t >> 32) as u32;
        }
        Tables { pi, rotl, iota_h, iota_l }
    })
}

fn rotl_sh(h: u32, l: u32, s: u32) -> u32 { (h << s) | (l >> (32 - s)) }
fn rotl_sl(h: u32, l: u32, s: u32) -> u32 { (l << s) | (h >> (32 - s)) }
fn rotl_bh(h: u32, l: u32, s: u32) -> u32 { (l << (s - 32)) | (h >> (64 - s)) }
fn rotl_bl(h: u32, l: u32, s: u32) -> u32 { (h << (s - 32)) | (l >> (64 - s)) }
fn rotl_h(h: u32, l: u32, s: u32) -> u32 { if s > 32 { rotl_bh(h, l, s) } else { rotl_sh(h, l, s) } }
fn rotl_l(h: u32, l: u32, s: u32) -> u32 { if s > 32 { rotl_bl(h, l, s) } else { rotl_sl(h, l, s) } }

fn keccak_p(s: &mut [u32; 50], rounds: usize) {
    let tabs = tables();
    let mut b = [0u32; 10];
    for round in (24 - rounds)..24 {
        for x in 0..10 {
            b[x] = s[x] ^ s[x + 10] ^ s[x + 20] ^ s[x + 30] ^ s[x + 40];
        }
        let mut x = 0;
        while x < 10 {
            let idx1 = (x + 8) % 10;
            let idx0 = (x + 2) % 10;
            let b0 = b[idx0];
            let b1 = b[idx0 + 1];
            let th = rotl_h(b0, b1, 1) ^ b[idx1];
            let tl = rotl_l(b0, b1, 1) ^ b[idx1 + 1];
            let mut y = 0;
            while y < 50 {
                s[x + y] ^= th;
                s[x + y + 1] ^= tl;
                y += 10;
            }
            x += 2;
        }
        let mut cur_h = s[2];
        let mut cur_l = s[3];
        for t in 0..24 {
            let shift = tabs.rotl[t];
            let th = rotl_h(cur_h, cur_l, shift);
            let tl = rotl_l(cur_h, cur_l, shift);
            let pi = tabs.pi[t];
            cur_h = s[pi];
            cur_l = s[pi + 1];
            s[pi] = th;
            s[pi + 1] = tl;
        }
        let mut y = 0;
        while y < 50 {
            let b0 = s[y];
            let b1 = s[y + 1];
            let b2 = s[y + 2];
            let b3 = s[y + 3];
            s[y] ^= !s[y + 2] & s[y + 4];
            s[y + 1] ^= !s[y + 3] & s[y + 5];
            s[y + 2] ^= !s[y + 4] & s[y + 6];
            s[y + 3] ^= !s[y + 5] & s[y + 7];
            s[y + 4] ^= !s[y + 6] & s[y + 8];
            s[y + 5] ^= !s[y + 7] & s[y + 9];
            s[y + 6] ^= !s[y + 8] & b0;
            s[y + 7] ^= !s[y + 9] & b1;
            s[y + 8] ^= !b0 & b2;
            s[y + 9] ^= !b1 & b3;
            y += 10;
        }
        s[0] ^= tabs.iota_h[round];
        s[1] ^= tabs.iota_l[round];
    }
}

fn xor_byte(state: &mut [u32; 50], pos: usize, byte: u8) {
    state[pos / 4] ^= (byte as u32) << ((pos % 4) * 8);
}

fn find_nonce(prefix: &str, challenge: &str, difficulty: i64) -> i64 {
    let mut target = [0u8; 32];
    for i in 0..32 {
        target[i] = u8::from_str_radix(&challenge[i * 2..i * 2 + 2], 16).unwrap_or(0);
    }
    let mut state = [0u32; 50];
    let mut pos = 0usize;
    for byte in prefix.as_bytes() {
        xor_byte(&mut state, pos, *byte);
        pos += 1;
        if pos == BLOCK {
            keccak_p(&mut state, ROUNDS);
            pos = 0;
        }
    }
    let snap_state = state;
    let snap_pos = pos;
    for nonce in 0..difficulty {
        let mut st = snap_state;
        let mut p = snap_pos;
        for byte in nonce.to_string().as_bytes() {
            xor_byte(&mut st, p, *byte);
            p += 1;
            if p == BLOCK {
                keccak_p(&mut st, ROUNDS);
                p = 0;
            }
        }
        xor_byte(&mut st, p, 0x06);
        xor_byte(&mut st, BLOCK - 1, 0x80);
        keccak_p(&mut st, ROUNDS);
        let mut ok = true;
        for i in 0..32 {
            if ((st[i / 4] >> ((i % 4) * 8)) as u8) != target[i] { ok = false; break; }
        }
        if ok { return nonce; }
    }
    -1
}

fn validate_challenge(challenge: &Challenge) -> Result<(String, String, i64), String> {
    if challenge.algorithm != ALGORITHM {
        return Err(format!("Unsupported DeepSeek PoW algorithm: {}", challenge.algorithm));
    }
    if challenge.challenge.len() != 64 || !challenge.challenge.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("DeepSeek PoW challenge must be a 64-character SHA3-256 hex digest".into());
    }
    let salt_len = challenge.salt.encode_utf16().count();
    if salt_len == 0 || salt_len > MAX_SALT_LENGTH {
        return Err(format!("DeepSeek PoW salt must contain 1-{MAX_SALT_LENGTH} characters"));
    }
    if challenge.difficulty < 1 || challenge.difficulty > MAX_DIFFICULTY {
        return Err(format!("DeepSeek PoW difficulty must be an integer from 1 to {MAX_DIFFICULTY}"));
    }
    if challenge.expire_at < 0 || challenge.expire_at > MAX_SAFE_INTEGER {
        return Err("DeepSeek PoW expiry must be a non-negative safe integer".into());
    }
    Ok((challenge.challenge.to_lowercase(), format!("{}_{}_", challenge.salt, challenge.expire_at), challenge.difficulty))
}

fn worker_slots() -> &'static Arc<Semaphore> {
    static SLOTS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SLOTS.get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_WORKERS)))
}

async fn solve_async(prefix: String, challenge: String, difficulty: i64) -> Result<i64, String> {
    let Ok(permit) = worker_slots().clone().try_acquire_owned() else {
        return Err(format!("DeepSeek PoW worker capacity reached ({MAX_CONCURRENT_WORKERS})"));
    };
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        find_nonce(&prefix, &challenge, difficulty)
    });
    match tokio::time::timeout(Duration::from_millis(DEFAULT_TIMEOUT_MS), task).await {
        Ok(Ok(answer)) if answer >= -1 => Ok(answer),
        Ok(Ok(_)) => Err("DeepSeek PoW worker returned an invalid answer".into()),
        Ok(Err(err)) => Err(format!("DeepSeek PoW worker failed: {err}")),
        Err(_) => Err(format!("DeepSeek PoW computation exceeded {DEFAULT_TIMEOUT_MS}ms")),
    }
}

pub(super) async fn solve_pow_answer(challenge: &Challenge) -> Result<String, String> {
    let (challenge_hex, prefix, difficulty) = validate_challenge(challenge)?;
    let answer = solve_async(prefix, challenge_hex, difficulty).await?;
    if answer < 0 { return Err("PoW solver failed".into()); }
    let payload = json!({
        "algorithm": challenge.algorithm,
        "challenge": challenge.challenge,
        "salt": challenge.salt,
        "answer": answer,
        "signature": challenge.signature,
        "target_path": challenge.target_path,
    });
    let bytes = serde_json::to_vec(&payload).map_err(|_| "Invalid PoW answer".to_string())?;
    Ok(STANDARD.encode(bytes))
}
