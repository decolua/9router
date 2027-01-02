// Port of open-sse/shared/mimoAccount.js: exchange MiMo Desktop's persisted
// passToken for a mimo-server service session cookie via the two-phase SSO
// handshake, with a 30-minute per-account cache.
use crate::open_sse::lib::{NetworkPolicy, client};
use base64::Engine;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use url::Url;

const API_BASE_BY_REGION: [(&str, &str); 5] = [
    ("cn", "https://mimo-server-cn.xiaomimimo.com"),
    ("sgp", "https://mimo-server-sgp.xiaomimimo.com"),
    ("ams", "https://mimo-server-ams.xiaomimimo.com"),
    ("ru", "https://mimo-server-ru.xiaomimimo.com"),
    ("in", "https://mimo-server-in.xiaomimimo.com"),
];
const SID_BY_REGION: [(&str, &str); 5] = [
    ("cn", "mimopc"),
    ("sgp", "mimosgp"),
    ("ams", "mimoams"),
    ("ru", "mimoru"),
    ("in", "mimoin"),
];
const ACCOUNT_HOST: &str = "account.xiaomi.com";
const API_UA: &str = "miNative PC/Normal Windows_NT/10.0.19045 SDKV/1.0.0 DEVT/PC DEVS/Windows APP/miaccount_desktop APPV/0.1.0";
const SSO_UA: &str = "MiClaw/1.0";
const COOKIE_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_BODY: usize = 1024 * 1024;

type Cache = LazyLock<Mutex<HashMap<String, (String, Instant)>>>;
static CACHE: Cache = LazyLock::new(|| Mutex::new(HashMap::new()));
static ACQUIRE: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

pub(crate) fn region(extra: &Value) -> &'static str {
    let raw = extra["region"].as_str().unwrap_or("cn").to_ascii_lowercase();
    API_BASE_BY_REGION
        .iter()
        .find(|&&(r, _)| r == raw)
        .map_or("cn", |&(r, _)| r)
}

fn api_base(region: &str) -> &'static str {
    API_BASE_BY_REGION
        .iter()
        .find(|&&(r, _)| r == region)
        .map_or(API_BASE_BY_REGION[0].1, |&(_, base)| base)
}

fn sid(region: &str) -> &'static str {
    SID_BY_REGION
        .iter()
        .find(|&&(r, _)| r == region)
        .map_or(SID_BY_REGION[0].1, |&(_, sid)| sid)
}

fn text(extra: &Value, key: &str) -> Option<String> {
    match &extra[key] {
        Value::String(value) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

fn desktop_cookies_path() -> Option<std::path::PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let home = std::path::PathBuf::from(home);
    if cfg!(windows) {
        Some(home.join("AppData/Roaming/Xiaomi MiMo/Partitions/xiaomi-account/Network/Cookies"))
    } else if cfg!(target_os = "macos") {
        Some(home.join("Library/Application Support/Xiaomi MiMo/Partitions/xiaomi-account/Network/Cookies"))
    } else {
        Some(home.join(".config/Xiaomi MiMo/Partitions/xiaomi-account/Network/Cookies"))
    }
}

pub(crate) async fn desktop_pass_token() -> Option<(String, Option<String>, Option<String>)> {
    use sqlx::sqlite::SqliteConnectOptions;
    use sqlx::{Connection, Row};
    let source = desktop_cookies_path()?;
    if !source.is_file() {
        return None;
    }
    let tmp = tempfile::Builder::new().prefix("9r-mimo-cookies-").tempfile().ok()?;
    let path = tmp.path().to_owned();
    drop(tmp);
    std::fs::copy(&source, &path).ok()?;
    let cleanup = || {
        let _ = std::fs::remove_file(&path);
    };
    let options = SqliteConnectOptions::new().filename(&path).read_only(true);
    let mut db = match tokio::time::timeout(Duration::from_secs(5), sqlx::SqliteConnection::connect_with(&options)).await {
        Ok(Ok(db)) => db,
        _ => {
            cleanup();
            return None;
        }
    };
    let rows = sqlx::query("SELECT name, value FROM cookies WHERE host_key = ?")
        .bind(format!(".{ACCOUNT_HOST}"))
        .fetch_all(&mut db)
        .await
        .ok();
    let _ = db.close().await;
    cleanup();
    let mut jar = HashMap::new();
    for row in rows.unwrap_or_default() {
        let Ok(name) = row.try_get::<String, _>(0) else { continue };
        let Ok(value) = row.try_get::<String, _>(1) else { continue };
        jar.insert(name, value);
    }
    let pass = jar.get("passToken").filter(|v| !v.is_empty())?.clone();
    Some((pass, jar.get("userId").cloned(), jar.get("cUserId").cloned()))
}

fn absorb_set_cookie(jar: &mut HashMap<String, String>, response: &reqwest::Response) {
    for value in response.headers().get_all(reqwest::header::SET_COOKIE).iter() {
        let Ok(text) = value.to_str() else { continue };
        let first = text.split(';').next().unwrap_or_default();
        if let Some((name, value)) = first.split_once('=')
            && !value.is_empty()
        {
            jar.insert(name.trim().to_owned(), value.to_owned());
        }
    }
}

fn cookie_header(jar: &HashMap<String, String>) -> String {
    jar.iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn client_sign(nonce: &str, ssecurity: &str) -> String {
    let mut input = format!("nonce={nonce}");
    let security = ssecurity.trim();
    if !security.is_empty() {
        input.push('&');
        input.push_str(security);
    }
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, input.as_bytes());
    encode_uri_component(&base64::engine::general_purpose::STANDARD.encode(digest.as_ref()))
}

async fn read_text(response: reqwest::Response) -> Option<String> {
    let mut bytes = Vec::new();
    let mut response = response;
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).ok()
}

async fn acquire(
    pass_token: &str,
    user_id: Option<&str>,
    c_user_id: Option<&str>,
    policy: &NetworkPolicy<'_>,
    region: &str,
) -> Option<String> {
    let direct = NetworkPolicy::default();
    let policy = if region == "cn" { &direct } else { policy };
    let sid = sid(region);
    let mut jar: HashMap<String, String> = HashMap::new();
    let mut p1_jar = HashMap::new();
    if let Some(v) = user_id.filter(|v| !v.is_empty()) { p1_jar.insert("userId".to_owned(), v.to_owned()); }
    p1_jar.insert("passToken".to_owned(), pass_token.to_owned());
    if let Some(v) = c_user_id.filter(|v| !v.is_empty()) { p1_jar.insert("cUserId".to_owned(), v.to_owned()); }
    jar.extend(p1_jar.clone());

    let p1_url = Url::parse(&format!(
        "https://{ACCOUNT_HOST}/pass/serviceLogin?_locale=zh_CN&_snsNone=true&sid={}&_json=true",
        encode_uri_component(sid)
    )).ok()?;
    let http = client(&p1_url, policy, true).await.ok()?;
    let p1 = http
        .get(p1_url)
        .header("cookie", cookie_header(&p1_jar))
        .header("user-agent", SSO_UA)
        .header("accept", "application/json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    let status = p1.status();
    let mut p1_cookies = HashMap::new();
    absorb_set_cookie(&mut p1_cookies, &p1);
    let raw = read_text(p1).await?;
    let clean = raw.strip_prefix("&&&START&&&").unwrap_or(&raw);
    let raw_nonce = regex::Regex::new(r#""nonce"\s*:\s*(\d+)"#)
        .ok()?
        .captures(clean)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_owned()));
    let mut parsed: Value = serde_json::from_str(clean).ok()?;
    if let Some(nonce) = &raw_nonce {
        parsed["nonce"] = Value::String(nonce.clone());
    }
    if !status.is_success() || parsed["code"].as_i64() != Some(0) {
        return None;
    }
    let location = parsed["location"].as_str().filter(|v| !v.is_empty())?.to_owned();
    let ssecurity = parsed["ssecurity"].as_str().filter(|v| !v.is_empty())?.to_owned();
    let nonce = raw_nonce
        .or_else(|| match &parsed["nonce"] {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })?;
    jar.extend(p1_cookies);
    let sep = if location.contains('?') { '&' } else { '?' };
    let mut current = Url::parse(&format!("{location}{sep}clientSign={}", client_sign(&nonce, &ssecurity))).ok()?;
    for _ in 0..8 {
        let http = client(&current, policy, true).await.ok()?;
        let response = http
            .get(current.clone())
            .header("user-agent", SSO_UA)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .ok()?;
        let status = response.status();
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        absorb_set_cookie(&mut jar, &response);
        if status.is_redirection() && status.as_u16() >= 300 && location.is_some() {
            if let Ok(next) = current.join(location.as_deref().unwrap_or_default()) {
                current = next;
                continue;
            }
        }
        break;
    }
    let sid_key = format!("{sid}_serviceToken");
    if !jar.contains_key("serviceToken")
        && let Some(token) = jar.get(&sid_key).cloned()
    {
        jar.insert("serviceToken".to_owned(), token);
    }
    if !jar.get("serviceToken").is_some_and(|v| !v.is_empty()) {
        return None;
    }
    let filtered: HashMap<String, String> = jar
        .into_iter()
        .filter(|(k, v)| {
            !v.is_empty()
                && (k == "serviceToken" || k == "userId" || k.ends_with("_ph") || k.ends_with("_slh"))
        })
        .collect();
    Some(cookie_header(&filtered))
}

/// Resolve (and cache) a mimo-server account cookie for this connection.
pub(crate) async fn service_cookie(
    extra: &Value,
    policy: &NetworkPolicy<'_>,
) -> Option<(String, String)> {
    let region = region(extra);
    let base = api_base(region);
    let token = text(extra, "mimoPassToken")?;
    let user_id = text(extra, "mimoUserId");
    let c_user_id = text(extra, "mimoCUserId");
    let key = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{base}|{token}").as_bytes(),
    )
    .as_ref()
    .iter()
    .map(|b| format!("{b:02x}"))
    .collect::<String>();
    if let Ok(cache) = CACHE.lock()
        && let Some((cookie, at)) = cache.get(&key)
        && at.elapsed() < COOKIE_TTL
    {
        return Some((base.to_owned(), cookie.clone()));
    }
    let _guard = ACQUIRE.lock().await;
    if let Ok(cache) = CACHE.lock()
        && let Some((cookie, at)) = cache.get(&key)
        && at.elapsed() < COOKIE_TTL
    {
        return Some((base.to_owned(), cookie.clone()));
    }
    let cookie = acquire(
        &token,
        user_id.as_deref(),
        c_user_id.as_deref(),
        policy,
        region,
    )
    .await?;
    if let Ok(mut cache) = CACHE.lock() {
        cache.insert(key, (cookie.clone(), Instant::now()));
    }
    Some((base.to_owned(), cookie))
}
