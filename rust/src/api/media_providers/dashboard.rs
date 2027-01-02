use super::*;
use crate::api::auto_options;
use crate::open_sse::providers;
use axum::{
    Json, Router,
    extract::State,
    http::Uri,
    response::{IntoResponse, Response},
};

pub(in super::super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/media-providers/tts/voices", auto_options!(get(generic)))
        .route("/api/media-providers/tts/elevenlabs/models", auto_options!(get(models)))
        .route(
            "/api/media-providers/tts/elevenlabs/voices",
            auto_options!(get(|State(pool): State<SqlitePool>, uri: Uri| dedicated(pool, uri, "elevenlabs"))),
        )
        .route(
            "/api/media-providers/tts/deepgram/voices",
            auto_options!(get(|State(pool): State<SqlitePool>, uri: Uri| dedicated(pool, uri, "deepgram"))),
        )
        .route(
            "/api/media-providers/tts/inworld/voices",
            auto_options!(get(|State(pool): State<SqlitePool>, uri: Uri| dedicated(pool, uri, "inworld"))),
        )
        .route(
            "/api/media-providers/tts/minimax/voices",
            auto_options!(get(|State(pool): State<SqlitePool>, uri: Uri| dedicated(pool, uri, "minimax"))),
        )
}

fn param(uri: &Uri, name: &str) -> Option<String> {
    url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
        .filter(|v| !v.is_empty())
}
fn reply(result: Result<Value, Error>) -> Response {
    let (status, value) = match result {
        Ok(value) => (StatusCode::OK, value),
        Err((status, error)) => (status, json!({"error":error})),
    };
    (
        status,
        [("cache-control", "private, no-store")],
        Json(value),
    )
        .into_response()
}
async fn models(State(pool): State<SqlitePool>) -> Response {
    let raw = tokio::time::timeout(TIMEOUT, fetch(&pool, "elevenlabs", Source::Models))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let mut models: Vec<Value> = items(&raw)
        .iter()
        .filter(|m| m["can_do_text_to_speech"] == true && m["requires_alpha_access"] != true)
        .filter_map(|m| {
            let id = text(&m["model_id"])?;
            Some(json!({"id":id,"name":text(&m["name"]).unwrap_or(id),"type":"tts"}))
        })
        .collect();
    let source = if models.is_empty() {
        models = providers::models("elevenlabs-tts-models")
            .unwrap_or_default()
            .iter()
            .map(|m| json!({"id":m.id,"name":m.name,"type":m.kind}))
            .collect();
        "static"
    } else {
        "live"
    };
    reply(Ok(json!({"models":models,"source":source})))
}
async fn dedicated(pool: SqlitePool, uri: Uri, provider: &'static str) -> Response {
    let lang = param(&uri, "lang");
    let mini = provider == "minimax";
    let provider = if mini && param(&uri, "provider").as_deref() == Some("minimax-cn") {
        "minimax-cn"
    } else {
        provider
    };
    let kind = param(&uri, "voice_type");
    let source = if mini {
        Source::Minimax(kind.as_deref().unwrap_or("all"))
    } else {
        Source::Dashboard
    };
    let result = tokio::time::timeout(TIMEOUT, fetch(&pool, provider, source))
        .await
        .unwrap_or_else(|_| Err(failed()))
        .and_then(|raw| {
            let rows = if mini {
                minimax(&raw, lang.as_deref())?
            } else {
                normalize(provider, &raw, lang.as_deref())?
            };
            if lang.is_some() {
                return Ok(json!({"voices":rows}));
            }
            grouped(rows, false, mini)
        });
    reply(result)
}
fn minimax(data: &Value, filter: Option<&str>) -> Result<Vec<Value>, Error> {
    let base = data
        .get("base_resp")
        .filter(|v| !v.is_null())
        .unwrap_or(&data["baseResp"]);
    let status = base
        .get("status_code")
        .filter(|v| !v.is_null())
        .unwrap_or(&base["statusCode"]);
    if !status.is_null() && status != 0 && status != "0" {
        return Err((StatusCode::BAD_GATEWAY, "MiniMax voice API error".into()));
    }
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for (category, label) in [
        ("system_voice", "System"),
        ("voice_cloning", "Cloned"),
        ("voice_generation", "Generated"),
        ("music_generation", "Music"),
    ] {
        for v in items(&data[category]) {
            let Some(id) = text(&v["voice_id"]).or_else(|| text(&v["voiceId"])) else {
                continue;
            };
            let system = category == "system_voice";
            let code = if system {
                id.trim()
                    .split_once('_')
                    .map(|(code, _)| code)
                    .filter(|code| !code.is_empty())
                    .unwrap_or("Custom")
            } else {
                "Custom"
            };
            if filter.is_some_and(|f| f != code) || !seen.insert((code, id)) {
                continue;
            }
            let name = text(&v["voice_name"])
                .or_else(|| text(&v["voiceName"]))
                .unwrap_or(id);
            let name = if system {
                name.to_owned()
            } else {
                format!("{name} · {label}")
            };
            rows.push(json!({"id":id,"name":name,"lang":code,"category":category}));
        }
    }
    rows.sort_by_cached_key(|row| text(&row["name"]).unwrap_or_default().to_lowercase());
    Ok(rows)
}
async fn generic(State(pool): State<SqlitePool>, uri: Uri) -> Response {
    let provider = param(&uri, "provider");
    let provider = provider.as_deref().unwrap_or("edge-tts");
    let raw = match provider {
        "local-device" => Ok(Value::Array(local::voices().await)),
        "gemini" => Ok(Value::Array(
            providers::models("gemini-tts-voices")
                .unwrap_or_default()
                .iter()
                .map(|m| {
                    let gender = match m.id {
                        "Zephyr" | "Kore" | "Leda" | "Aoede" | "Callirrhoe" | "Autonoe"
                        | "Despina" | "Erinome" | "Laomedeia" | "Achernar" | "Gacrux"
                        | "Pulcherrima" | "Vindemiatrix" | "Sulafat" => "Female",
                        _ => "Male",
                    };
                    json!({"voice_id":m.id,"name":m.id,"labels":{"language":"en","gender":gender}})
                })
                .collect(),
        )),
        "elevenlabs" | "edge-tts" => {
            let key = param(&uri, "apiKey");
            tokio::time::timeout(
                TIMEOUT,
                fetch(&pool, provider, Source::Generic(key.as_deref())),
            )
            .await
            .unwrap_or_else(|_| Err(failed()))
        }
        _ => Err((
            StatusCode::BAD_REQUEST,
            match providers::lookup(provider) {
                Some(p) if !p.hidden && p.id == provider => {
                    format!("Provider '{}' does not support voice listing", p.id)
                }
                _ => "Provider does not support voice listing".to_owned(),
            },
        )),
    };
    reply(
        raw.and_then(|raw| generic_rows(provider, &raw, param(&uri, "lang").as_deref()))
            .and_then(|rows| grouped(rows, true, false)),
    )
}
pub(super) fn generic_rows(
    provider: &str,
    raw: &Value,
    filter: Option<&str>,
) -> Result<Vec<Value>, Error> {
    let mut rows = Vec::new();
    let raw = if provider == "elevenlabs" {
        &raw["voices"]
    } else {
        raw
    };
    let mut remaining = MAX_BYTES;
    for v in raw.as_array().ok_or_else(failed)? {
        let (id, name, locale, gender) = match provider {
            "edge-tts" => {
                let id = text(&v["ShortName"]).ok_or_else(failed)?;
                (
                    id,
                    text(&v["FriendlyName"])
                        .unwrap_or(id)
                        .replacen("Microsoft ", "", 1)
                        .replace(" Online (Natural) - ", " ("),
                    text(&v["Locale"]).ok_or_else(failed)?,
                    text(&v["Gender"]),
                )
            }
            "local-device" => {
                let id = text(&v["name"]).ok_or_else(failed)?;
                (
                    id,
                    id.to_owned(),
                    text(&v["locale"]).ok_or_else(failed)?,
                    text(&v["gender"]),
                )
            }
            _ => {
                let id = text(&v["voice_id"]).ok_or_else(failed)?;
                (
                    id,
                    text(&v["name"]).unwrap_or(id).to_owned(),
                    text(&v["labels"]["language"]).unwrap_or("en"),
                    text(&v["labels"]["gender"]),
                )
            }
        };
        let mut parts = locale.split('-');
        let lang = parts.next().unwrap_or_default();
        if filter.is_some_and(|f| f != lang) {
            continue;
        }
        let country = if matches!(provider, "edge-tts" | "local-device") {
            parts.next().unwrap_or_default()
        } else {
            ""
        };
        let region = if provider == "edge-tts" && country.is_empty() {
            lang
        } else {
            country
        };
        remaining = remaining
            .checked_sub(
                256 + id.len() + name.len() + locale.len() * 3 + gender.unwrap_or_default().len(),
            )
            .ok_or_else(failed)?;
        let mut row = json!({"id":id,"name":name,"locale":locale,"lang":lang,"country":country,"countryName":names::region(region),"langName":names::language(lang),"gender":gender.unwrap_or_default()});
        if provider == "elevenlabs"
            && let Some(category) = text(&v["category"])
        {
            row["category"] = json!(category);
        }
        rows.push(row);
    }
    Ok(rows)
}
fn grouped(rows: Vec<Value>, generic: bool, mini: bool) -> Result<Value, Error> {
    let mut groups = serde_json::Map::new();
    for row in &rows {
        let code = row["lang"].as_str().ok_or_else(failed)?;
        let name = if mini { code } else { names::language(code) };
        let group = groups
            .entry(code.to_owned())
            .or_insert_with(|| json!({"code":code,"name":name,"voices":[]}));
        group["voices"]
            .as_array_mut()
            .ok_or_else(failed)?
            .push(row.clone());
    }
    let mut languages: Vec<_> = groups.values().cloned().collect();
    languages.sort_by_cached_key(|g| {
        (
            mini && g["code"] == "Custom",
            text(&g["name"]).unwrap_or_default().to_lowercase(),
        )
    });
    let mut result = Value::Object(serde_json::Map::new());
    if generic {
        result["voices"] = Value::Array(rows);
    }
    result["languages"] = Value::Array(languages);
    result["byLang"] = Value::Object(groups);
    Ok(result)
}
