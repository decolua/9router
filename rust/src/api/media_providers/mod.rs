mod dashboard;
mod local;
mod names;
pub(super) use dashboard::router;
use ring::digest::{Context, SHA256};
use std::{
    collections::VecDeque,
    sync::{Arc, LazyLock, Mutex},
    time::Instant,
};

use crate::{
    db,
    open_sse::lib::{NetworkPolicy, client},
};
use axum::http::{HeaderValue, StatusCode};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{collections::HashSet, time::Duration};

const EDGE: &str = "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
const MAX_BYTES: usize = 8 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

type Error = (StatusCode, String);
fn failed() -> Error {
    (StatusCode::BAD_GATEWAY, "Failed to fetch voices".into())
}

const TTL: Duration = Duration::from_secs(24 * 60 * 60);
const CACHE_BYTES: usize = 16 * 1024 * 1024;
const CACHE_ENTRIES: usize = 64;
struct Entry {
    id: [u8; 32],
    at: Instant,
    data: Arc<[u8]>,
}
static CACHE: LazyLock<Mutex<VecDeque<Entry>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

enum Source<'a> {
    Public,
    Dashboard,
    Generic(Option<&'a str>),
    Models,
    Minimax(&'a str),
}

pub(super) async fn list(
    pool: &SqlitePool,
    provider: &str,
    lang: Option<&str>,
) -> Result<Vec<Value>, Error> {
    let raw = if provider == "local-device" {
        Value::Array(local::voices().await)
    } else {
        tokio::time::timeout(TIMEOUT, fetch(pool, provider, Source::Public))
            .await
            .map_err(|_| failed())??
    };
    if matches!(provider, "edge-tts" | "local-device") {
        let mut rows = dashboard::generic_rows(provider, &raw, lang)?;
        if lang.is_none() {
            let mut groups = serde_json::Map::new();
            for row in rows {
                let code = row["lang"].as_str().unwrap_or_default().to_owned();
                groups
                    .entry(code)
                    .or_insert_with(|| json!([]))
                    .as_array_mut()
                    .ok_or_else(failed)?
                    .push(row);
            }
            rows = flatten(groups);
        }
        return Ok(rows);
    }
    normalize(provider, &raw, lang)
}

async fn fetch(pool: &SqlitePool, provider: &str, source: Source<'_>) -> Result<Value, Error> {
    let (endpoint, title, prefix) = match provider {
        "edge-tts" => (EDGE, "Edge TTS", ""),
        "minimax" => ("https://api.minimax.io/v1/get_voice", provider, "Bearer "),
        "minimax-cn" => ("https://api.minimaxi.com/v1/get_voice", provider, "Bearer "),
        "elevenlabs" if matches!(source, Source::Models) => {
            ("https://api.elevenlabs.io/v1/models", "ElevenLabs", "")
        }
        "elevenlabs" => ("https://api.elevenlabs.io/v1/voices", "ElevenLabs", ""),
        "deepgram" => ("https://api.deepgram.com/v1/models", "Deepgram", "Token "),
        "inworld" => ("https://api.inworld.ai/tts/v1/voices", "Inworld", "Basic "),
        _ => return Err(failed()),
    };
    let cfg = db::get_settings(pool).await.map_err(|_| failed())?;
    let mut account = Value::Null;
    if let Source::Generic(key) = &source
        && provider == "elevenlabs"
    {
        account = json!({"apiKey":key.ok_or_else(||(StatusCode::BAD_GATEWAY,"ElevenLabs API key required".to_owned()))?});
    } else if provider != "edge-tts" {
        // The Node self-request carries neither a dashboard session nor CLI credentials.
        if matches!(source, Source::Public) && cfg["requireLogin"] != false {
            return Err((StatusCode::UNAUTHORIZED, "Unauthorized".into()));
        }
        account = db::get_provider_connections(pool, Some(provider), Some(true))
            .await
            .map_err(|_| failed())?
            .into_iter()
            .next()
            .unwrap_or_default();
        if text(&account["apiKey"]).is_none() {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("No {title} connection found"),
            ));
        }
    }
    let extra = &account["providerSpecificData"];
    let enabled = extra["connectionProxyEnabled"] == true;
    let proxy = if enabled {
        text(&extra["connectionProxyUrl"])
    } else if cfg["outboundProxyEnabled"] == true {
        text(&cfg["outboundProxyUrl"])
    } else {
        None
    };
    let policy = NetworkPolicy {
        proxy,
        unresolved_proxy: ((enabled || cfg["outboundProxyEnabled"] == true) && proxy.is_none())
            || ["proxyPoolId", "connectionProxyPoolId"]
                .iter()
                .any(|k| text(&extra[*k]).is_some()),
        ..Default::default()
    };
    if policy.unresolved_proxy {
        return Err(failed());
    }
    let key = text(&account["apiKey"]).unwrap_or_default();
    let voices = !matches!(source, Source::Models);
    let models = provider == "elevenlabs" && matches!(source, Source::Models);
    let cache_id = if (voices && matches!(provider, "edge-tts" | "elevenlabs")) || models {
        let mut hash = Context::new(&SHA256);
        for field in [endpoint, proxy.unwrap_or_default(), key] {
            hash.update(&field.len().to_be_bytes());
            hash.update(field.as_bytes());
        }
        let mut id = [0; 32];
        id.copy_from_slice(hash.finish().as_ref());
        let hit = CACHE.lock().ok().and_then(|cache| {
            cache
                .iter()
                .find(|e| e.id == id && e.at.elapsed() < TTL)
                .map(|e| Arc::clone(&e.data))
        });
        if let Some(data) = hit {
            return serde_json::from_slice(&data).map_err(|_| failed());
        }
        Some(id)
    } else {
        None
    };
    let url = reqwest::Url::parse(endpoint).map_err(|_| failed())?;
    let http = client(&url, &policy, true).await.map_err(|_| failed())?;
    let mut request = if let Source::Minimax(kind) = source {
        http.post(url).json(&json!({"voice_type":kind}))
    } else {
        http.get(url)
    };
    if provider == "edge-tts" {
        request = request.header("user-agent", UA);
    } else {
        if key.is_empty() {
            return Err(failed());
        }
        let mut value = HeaderValue::from_str(&format!("{prefix}{key}")).map_err(|_| failed())?;
        value.set_sensitive(true);
        request = if provider == "elevenlabs" {
            request
                .header("xi-api-key", value)
                .header("content-type", "application/json")
        } else {
            request.header("authorization", value)
        };
    }
    let mut response = request.send().await.map_err(|_| failed())?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let message = match provider {
            "elevenlabs" | "edge-tts" => format!("{title} voices fetch failed: {status}"),
            _ => {
                let body = response.text().await.unwrap_or_default();
                let detail = provider
                    .starts_with("minimax")
                    .then(|| serde_json::from_str::<Value>(&body).ok())
                    .flatten()
                    .and_then(|v| {
                        let base = if !v["base_resp"].is_null() {
                            v["base_resp"].clone()
                        } else {
                            v["baseResp"].clone()
                        };
                        text(&base["status_msg"])
                            .or_else(|| text(&base["statusMsg"]))
                            .or_else(|| text(&v["message"]))
                            .map(str::to_owned)
                    })
                    .unwrap_or_else(|| body.trim().to_owned());
                let detail: String = detail.chars().take(200).collect();
                format!(
                    "{title} API {status}: {}",
                    if detail.is_empty() { "Failed".to_owned() } else { detail }
                )
            }
        };
        return Err((StatusCode::BAD_GATEWAY, message));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err(failed());
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| failed())?;
    if let Some(id) = cache_id
        && let Some(payload) = if models {
            model_cache(&data)
        } else {
            voice_cache(provider, &data, key, proxy)
        }
        && let Ok(mut cache) = CACHE.lock()
    {
        cache.retain(|e| e.at.elapsed() < TTL && e.id != id);
        while cache.len() >= CACHE_ENTRIES
            || cache.iter().map(|e| e.data.len()).sum::<usize>() + payload.len() > CACHE_BYTES
        {
            cache.pop_front();
        }
        cache.push_back(Entry {
            id,
            at: Instant::now(),
            data: payload.into(),
        });
    }
    Ok(data)
}

fn model_cache(data: &Value) -> Option<Vec<u8>> {
    let rows = data.as_array()?;
    let mut models = Vec::new();
    for row in rows {
        if row["can_do_text_to_speech"] != true || row["requires_alpha_access"] == true {
            continue;
        }
        let id = text(&row["model_id"])?;
        let name = text(&row["name"]).unwrap_or(id);
        if name.len() > 256 || id.contains(char::is_control) || name.contains(char::is_control) {
            return None;
        }
        models.push(json!({"model_id":id,"name":name,"can_do_text_to_speech":true}));
    }
    let payload = serde_json::to_vec(&Value::Array(models)).ok()?;
    (payload.len() <= MAX_BYTES && payload.len() <= CACHE_BYTES).then_some(payload)
}

fn voice_cache(provider: &str, data: &Value, key: &str, proxy: Option<&str>) -> Option<Vec<u8>> {
    let edge = provider == "edge-tts";
    let voices = if edge { data } else { &data["voices"] }.as_array()?;
    let invalid = |v: &Value| {
        ["error", "errors", "detail", "message"]
            .iter()
            .any(|k| !v[*k].is_null())
            || v["success"] == false
            || v["ok"] == false
            || matches!(text(&v["status"]), Some("error" | "failed"))
            || v["status"].as_u64().is_some_and(|code| code >= 400)
    };
    if voices.is_empty() || invalid(data) {
        return None;
    }
    let safe = |s: &str| {
        !s.trim().is_empty()
            && !s.contains(char::is_control)
            && !s.contains("://")
            && (key.is_empty() || !s.contains(key))
            && !proxy.is_some_and(|p| s.contains(p))
    };
    let fields = |v: &Value, names: &[&str]| {
        if invalid(v) {
            return None;
        }
        let mut out = json!({});
        for &name in names {
            if !v[name].is_null() {
                let value = v[name].as_str()?;
                if !value.is_empty() && !safe(value) {
                    return None;
                }
                out[name] = json!(value);
            }
        }
        Some(out)
    };
    let mut rows = Vec::new();
    for v in voices {
        if edge {
            text(&v["ShortName"])?;
            text(&v["Locale"])?;
            rows.push(fields(
                v,
                &["ShortName", "Locale", "FriendlyName", "Gender"],
            )?);
            continue;
        }
        text(&v["voice_id"])?;
        let mut row = fields(v, &["voice_id", "name", "category"])?;
        if !v["is_owner"].is_null() {
            row["is_owner"] = json!(v["is_owner"].as_bool()?);
        }
        let labels = &v["labels"];
        if !labels.is_null() {
            labels.as_object()?;
            row["labels"] = fields(labels, &["language", "gender"])?;
        }
        if !v["verified_languages"].is_null() {
            let mut languages = Vec::new();
            for lang in v["verified_languages"].as_array()? {
                text(&lang["language"])?;
                languages.push(fields(lang, &["language"])?);
            }
            row["verified_languages"] = Value::Array(languages);
        }
        rows.push(row);
    }
    let projected = if edge {
        Value::Array(rows)
    } else {
        json!({"voices":rows})
    };
    // A filtered request must not populate the cache with an oversized full listing.
    dashboard::generic_rows(provider, &projected, None).ok()?;
    if !edge {
        normalize(provider, &projected, None).ok()?;
    }
    let payload = serde_json::to_vec(&projected).ok()?;
    (payload.len() <= MAX_BYTES && payload.len() <= CACHE_BYTES).then_some(payload)
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn normalize(provider: &str, raw: &Value, filter: Option<&str>) -> Result<Vec<Value>, Error> {
    let field = if provider == "deepgram" { "tts" } else { "voices" };
    if matches!(provider, "deepgram" | "inworld") {
        let object = raw.as_object().ok_or_else(failed)?;
        if ["error", "errors", "detail", "err_code", "err_msg"]
            .iter()
            .any(|key| !raw[*key].is_null())
            || raw["success"] == false
            || raw["ok"] == false
        {
            return Err(failed());
        }
        let mut success = raw["success"] == true || raw["ok"] == true || raw[field].is_array();
        for key in ["status", "statusCode", "status_code", "code"] {
            let value = &raw[key];
            let label = text(value).unwrap_or_default().trim();
            let code = value.as_u64().or_else(|| label.parse::<u64>().ok());
            if code.is_some_and(|n| n >= 400)
                || ["error", "failed", "failure"]
                    .iter()
                    .any(|s| label.eq_ignore_ascii_case(s))
            {
                return Err(failed());
            }
            success |= code.is_some_and(|n| (200..300).contains(&n) || (key == "code" && n == 0))
                || label.eq_ignore_ascii_case("ok")
                || label.eq_ignore_ascii_case("success");
        }
        if !success && !raw["message"].is_null() {
            return Err(failed());
        }
        if !object.contains_key(field) {
            return Ok(Vec::new());
        }
    }
    let rows = &raw[field];
    let mut groups = serde_json::Map::new();
    let mut seen = HashSet::new();
    let mut remaining = MAX_BYTES;
    for v in rows.as_array().ok_or_else(failed)? {
        let mut add = |code: &str, id: &str, name: &str, gender: &str| -> Result<(), Error> {
            if filter.is_some_and(|lang| lang != code) {
                return Ok(());
            }
            if !seen.insert((code.to_owned(), id.to_owned())) {
                return Ok(());
            }
            let size = code.len() + id.len() * 2 + name.len() + gender.len() + 128;
            remaining = remaining.checked_sub(size).ok_or_else(failed)?;
            let group = groups.entry(code.to_owned()).or_insert_with(|| json!([]));
            let mut row = json!({"id":id,"name":name,"lang":code,"gender":gender});
            if provider == "elevenlabs" {
                row["free_users_allowed"] =
                    json!(v["category"] == "premade" || v["is_owner"] == true);
            }
            group.as_array_mut().ok_or_else(failed)?.push(row);
            Ok(())
        };
        match provider {
            "elevenlabs" => {
                let id = text(&v["voice_id"]).ok_or_else(failed)?;
                let name = text(&v["name"]).unwrap_or(id);
                let gender = text(&v["labels"]["gender"]).unwrap_or_default();
                add(
                    text(&v["labels"]["language"]).unwrap_or("en"),
                    id,
                    name,
                    gender,
                )?;
                for lang in items(&v["verified_languages"])
                    .iter()
                    .filter_map(|l| text(&l["language"]))
                {
                    add(lang, id, name, gender)?;
                }
            }
            "deepgram" | "inworld" => {
                let (id, name, gender, fallback) = if provider == "deepgram" {
                    let canonical = text(&v["canonical_name"]);
                    let id = canonical.or_else(|| text(&v["name"])).ok_or_else(failed)?;
                    let gender = items(&v["metadata"]["tags"])
                        .iter()
                        .filter_map(text)
                        .find(|g| matches!(*g, "masculine" | "feminine"))
                        .unwrap_or_default();
                    let lang = canonical
                        .and_then(|s| s.rsplit('-').next())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("en");
                    (id, text(&v["name"]).unwrap_or(id), gender, lang)
                } else {
                    let id = text(&v["voiceId"]).ok_or_else(failed)?;
                    (
                        id,
                        text(&v["displayName"]).unwrap_or(id),
                        text(&v["gender"]).unwrap_or_default(),
                        "en",
                    )
                };
                let languages = items(&v["languages"]);
                if languages.is_empty() {
                    add(fallback, id, name, gender)?;
                }
                for lang in languages.iter().filter_map(text) {
                    add(lang, id, name, gender)?;
                }
            }
            _ => return Err(failed()),
        }
    }
    Ok(flatten(groups))
}
fn flatten(groups: serde_json::Map<String, Value>) -> Vec<Value> {
    groups
        .into_iter()
        .flat_map(|(_, group)| match group {
            Value::Array(values) => values,
            _ => Vec::new(),
        })
        .collect()
}
