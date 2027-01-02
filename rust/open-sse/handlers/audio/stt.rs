use super::{Failure, Result, core};
use crate::open_sse::lib::{NetworkPolicy, TransportError, client};
use axum::{
    Json,
    response::{IntoResponse, Response},
};
use reqwest::{RequestBuilder, Url};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{sleep, timeout};

#[path = "codex.rs"]
mod codex;
#[path = "live.rs"]
mod live;
#[path = "upload.rs"]
mod upload;
#[cfg(target_os = "macos")]
pub(super) use codex::convert;
pub(super) use upload::Upload;

const MAX_REPLY: usize = 16 * 1024 * 1024;
const CODEX_MAX_REPLY: usize = 1024 * 1024;
const CODEX_MAX_TEXT: usize = 250_000;

fn failure() -> Failure {
    Failure(502, "STT credential or transport failure".into())
}

pub(super) fn endpoint(provider: &str) -> Result<&'static str> {
    Ok(match provider {
        "openai" => "https://api.openai.com/v1/audio/transcriptions",
        "groq" => "https://api.groq.com/openai/v1/audio/transcriptions",
        "selfhosted-stt" => "http://localhost:8080/v1/audio/transcriptions",
        "codex" => "https://chatgpt.com/backend-api/transcribe",
        "xai" => "https://api.x.ai/v1/stt",
        "deepgram" => "https://api.deepgram.com/v1/listen",
        "assemblyai" => "https://api.assemblyai.com/v2/transcript",
        "huggingface" => "https://router.huggingface.co/hf-inference/models",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/models",
        "elevenlabs" => "https://api.elevenlabs.io/v1/speech-to-text",
        _ => {
            return Err(Failure(
                400,
                format!("Provider '{provider}' does not support STT"),
            ));
        }
    })
}

pub(super) fn validate(provider: &str, form: &Upload) -> Result<()> {
    if provider == "codex" {
        return codex::validate(form);
    }
    if provider != "xai" {
        return Ok(());
    }
    if !matches!(
        form.get("response_format")
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "" | "json" | "verbose_json" | "text"
    ) || form.get("stream") == "true"
    {
        return Err(Failure(
            400,
            "xAI file transcription supports json, text, and verbose_json without streaming".into(),
        ));
    }
    if form.fields.iter().any(|(key, value)| {
        matches!(
            key.as_str(),
            "timestamp_granularities" | "timestamp_granularities[]"
        ) && value != "word"
    }) {
        return Err(Failure(
            400,
            "xAI file transcription supports word timestamps".into(),
        ));
    }
    for &key in XAI_FIELDS {
        let mut values = xai_values(form, key);
        if values.any(|value| value.trim().is_empty())
            || (!matches!(key, "keyterm" | "redact") && xai_values(form, key).nth(1).is_some())
        {
            return Err(Failure(
                400,
                format!("Invalid xAI transcription parameter: {key}"),
            ));
        }
    }
    Ok(())
}

const XAI_FIELDS: &[&str] = &[
    "language",
    "format",
    "multichannel",
    "channels",
    "diarize",
    "filler_words",
    "vad_threshold",
    "show_redacted_text",
    "keyterm",
    "redact",
];

fn xai_values<'a>(form: &'a Upload, key: &'static str) -> impl Iterator<Item = &'a str> {
    form.fields
        .iter()
        .filter_map(move |(k, v)| (k == key).then_some(v.as_str()))
}

fn extra_format(fmt: &str) -> Option<&str> {
    match fmt {
        "srt" | "vtt" => Some(fmt),
        "verbose_json" => Some("seg_json"),
        _ => None,
    }
}

async fn multipart(
    request: RequestBuilder,
    provider: &str,
    model: &str,
    form: &Upload,
    fmt: &str,
) -> Result<RequestBuilder> {
    let boundary = format!("----9router-{}", uuid::Uuid::new_v4());
    let mut body = Vec::new();
    let (file, name, mime) = if provider == "codex" {
        (codex::wav(&form.file).await?, "audio.wav", "audio/wav")
    } else {
        (
            form.file.clone(),
            form.filename.as_str(),
            form.mime.as_str(),
        )
    };
    let add_file = |body: &mut Vec<u8>| {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
        body.extend_from_slice(&file);
        body.extend_from_slice(b"\r\n");
    };
    if provider != "xai" {
        add_file(&mut body);
    }
    let mut add = |k: &str, v: &str| {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n")
                .as_bytes(),
        );
    };
    match provider {
        "codex" => (),
        "xai" => {
            add("model", model);
            for &key in XAI_FIELDS {
                for value in xai_values(form, key) {
                    add(key, value);
                }
            }
        }
        "elevenlabs" => {
            add("model_id", model);
            let lang = form.get("language").trim();
            if !lang.is_empty() {
                add("language_code", lang);
            }
            let granularity = form.get("timestamps_granularity").trim();
            if matches!(granularity, "word" | "character" | "none") {
                add("timestamps_granularity", granularity);
            }
            if form.get("tag_audio_events").trim() == "true" {
                add("tag_audio_events", "true");
            }
            if form.get("diarize").trim() == "true" {
                add("diarize", "true");
            } else if let Ok(n) = form.get("num_speakers").trim().parse::<f64>()
                && (1.0..=32.0).contains(&n)
                && n.fract() == 0.0
            {
                add("num_speakers", &n.to_string());
            }
            if let Some(format) = extra_format(fmt) {
                add(
                    "additional_formats",
                    &json!([{"format":format}]).to_string(),
                );
            }
        }
        _ => {
            add("model", model);
            for key in ["language", "prompt", "response_format", "temperature"] {
                let value = form.get(key);
                if !value.is_empty() {
                    add(key, value);
                }
            }
        }
    }
    if provider == "xai" {
        add_file(&mut body);
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok(request
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body))
}

async fn send(request: RequestBuilder, provider: &str, rejected: &mut bool, unsent: &mut bool) -> Result<reqwest::Response> {
    let response = request.send().await.map_err(|error| {
        if error.is_connect() {
            *unsent = true;
        }
        match provider {
            "codex" => Failure(502, "Codex transcription failed".into()),
            "xai" => Failure(502, "xAI transcription endpoint unavailable".into()),
            _ => failure(),
        }
    })?;
    if response.status().is_success() {
        return Ok(response);
    }
    // Preserve input errors: a synthetic 429 would replay the upload on another account.
    let status = response.status().as_u16();
    *rejected = (500..=599).contains(&status);
    let message = match provider {
        "codex" => "Codex transcription failed",
        "xai" => "xAI transcription request failed",
        _ => "Transcription request failed",
    };
    Err(Failure(
        if (400..=599).contains(&status) || (provider == "xai" && status >= 400) {
            status
        } else {
            502
        },
        message.into(),
    ))
}

fn invalid_transcript(provider: &str) -> Failure {
    match provider {
        "codex" => Failure(502, "Invalid transcription response".into()),
        "xai" => Failure(502, "xAI did not return a transcript".into()),
        _ => failure(),
    }
}

async fn codex_reply(mut response: reqwest::Response) -> Result<Value> {
    if matches!(response.status().as_u16(), 204 | 205) {
        return Err(Failure(400, "Missing request body".into()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| Failure(502, "Codex transcription failed".into()))?
    {
        if chunk.len() > CODEX_MAX_REPLY - bytes.len() {
            return Err(Failure(502, "Body exceeds size limit".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid_transcript("codex"))
}

async fn data(response: reqwest::Response, limit: usize) -> Result<Value> {
    let raw = core::bounded_body(response, limit)
        .await
        .map_err(|_| failure())?;
    serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw)).map_err(|_| failure())
}

async fn assembly(
    http: &reqwest::Client,
    mut url: Url,
    token: &str,
    model: &str,
    form: &Upload,
    upload_accepted: &mut bool,
    rejected: &mut bool,
    unsent: &mut bool,
) -> Result<Value> {
    let mut upload = url.clone();
    upload.set_path("/v2/upload");
    let request = http
        .post(upload)
        .bearer_auth(token)
        .header("content-type", "application/octet-stream")
        .body(form.file.clone());
    let response = send(request, "assemblyai", rejected, unsent).await?;
    // A successful upload commits the audio even if its response cannot be decoded.
    *upload_accepted = true;
    let uploaded = data(response, MAX_REPLY).await?;
    let audio = uploaded["upload_url"].as_str().ok_or_else(failure)?;
    let source = Url::parse(audio).map_err(|_| failure())?;
    if source.scheme() != "https"
        || !source.username().is_empty()
        || source.password().is_some()
        || source.fragment().is_some()
        || source.path() == "/"
        || !(source.origin() == url.origin()
            || (url.host_str() == Some("api.assemblyai.com")
                && source.host_str() == Some("cdn.assemblyai.com")
                && source.port().is_none()))
    {
        return Err(failure());
    }
    let create = http.post(url.clone()).bearer_auth(token).json(
        &json!({"audio_url":source.as_str(),"speech_models":[model],"language_detection":true}),
    );
    let response = send(create, "assemblyai", rejected, unsent).await?;
    let task = data(response, MAX_REPLY).await?;
    let id = task["id"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .ok_or_else(failure)?;
    url.path_segments_mut().map_err(|_| failure())?.push(id);
    timeout(Duration::from_secs(120), async {
        loop {
            sleep(Duration::from_secs(2)).await;
            let poll = http
                .get(url.clone())
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| failure())?;
            if !poll.status().is_success() {
                continue;
            }
            let reply = data(poll, MAX_REPLY).await?;
            if reply.is_null() {
                return Err(failure());
            }
            match reply["status"].as_str() {
                Some("completed") => return Ok(reply),
                Some("error") => return Err(Failure(500, "AssemblyAI failed".into())),
                _ => (),
            }
        }
    })
    .await
    .map_err(|_| Failure(504, "AssemblyAI timeout after 120s".into()))?
}

fn additional_format<'a>(value: &'a Value, fmt: &str) -> Option<&'a str> {
    let format = extra_format(fmt)?;
    let item = value["additional_formats"]
        .as_array()?
        .iter()
        .find(|v| v["format"] == format)?;
    item["content"].as_str()
}

fn output(provider: &str, fmt: &str, mut value: Value) -> Result<Response> {
    if core::media_failed(&value) {
        return Err(invalid_transcript(provider));
    }
    let segments = if provider == "elevenlabs" && fmt == "verbose_json" {
        additional_format(&value, fmt)
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(|s| !s.is_null() && s.as_bool() != Some(false) && s.as_str() != Some("") && s.as_f64() != Some(0.0))
    } else {
        None
    };
    let empty = |v: &Value| v.as_array().is_some_and(Vec::is_empty);
    let missing_text = match provider {
        "assemblyai" => {
            value["status"] == "completed"
                && value["text"].is_null()
                && (empty(&value["words"])
                    || (value.get("text").is_some() && value["words"].is_null()))
        }
        "deepgram" => {
            let channels = &value["results"]["channels"];
            empty(channels) || empty(&channels[0]["alternatives"])
        }
        "gemini" => {
            let candidate = &value["candidates"][0];
            candidate["finishReason"] == "STOP"
                && value["promptFeedback"]["blockReason"].is_null()
                && empty(&candidate["content"]["parts"])
        }
        // Timed words or rendered segments can arrive without top-level text.
        "elevenlabs" => {
            value["text"].is_null()
                && (empty(&value["words"])
                    || (fmt == "verbose_json" && value["words"].is_array())
                    || segments.as_ref().is_some_and(|s| s.is_array() || s.is_object())
                    || (matches!(fmt, "srt" | "vtt") && additional_format(&value, fmt).is_some()))
        }
        "huggingface" => value["text"].is_null() && empty(&value["chunks"]),
        _ => false,
    };
    if missing_text {
        if !value["detail"].is_null() || !value["err_code"].is_null() || value["success"] == false {
            return Err(invalid_transcript(provider));
        }
        if provider != "elevenlabs" {
            return Ok(Json(json!({"text":""})).into_response());
        }
        value["text"] = Value::String(String::new());
    }
    if provider == "elevenlabs" && matches!(fmt, "srt" | "vtt") {
        let content = additional_format(&value, fmt)
            .or_else(|| value["text"].as_str())
            .ok_or_else(failure)?;
        return Ok(content.to_owned().into_response());
    }
    let text = match provider {
        "gemini" => {
            let mut parts = value["candidates"][0]["content"]["parts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p["text"].as_str())
                .peekable();
            parts.peek().ok_or_else(failure)?;
            parts.collect::<String>()
        }
        "deepgram" => value["results"]["channels"][0]["alternatives"][0]["transcript"]
            .as_str()
            .ok_or_else(failure)?
            .to_owned(),
        _ => value["text"]
            .as_str()
            .ok_or_else(|| invalid_transcript(provider))?
            .to_owned(),
    };
    if provider == "codex" && text.encode_utf16().count() > CODEX_MAX_TEXT {
        return Err(invalid_transcript(provider));
    }
    if matches!(provider, "xai" | "codex" | "elevenlabs") && fmt == "text" {
        return Ok(text.into_response());
    }
    if provider == "xai" {
        if fmt == "verbose_json"
            && let Some(words) = value["words"].as_array_mut()
        {
            for word in words {
                if word["text"].is_string() {
                    word["word"] = word["text"].clone();
                }
            }
        }
        return Ok(Json(value).into_response());
    }
    let mut result = json!({"text":text});
    if provider == "elevenlabs" && fmt == "verbose_json" {
        result["language"] = value["language_code"].clone();
        if !value["language_probability"].is_null() {
            result["language_probability"] = value["language_probability"].clone();
        }
        if value["words"].is_array() {
            result["words"] = value["words"].clone();
        }
        if !value["num_speakers"].is_null() {
            result["num_speakers"] = value["num_speakers"].clone();
        }
        if let Some(segments) = segments {
            result["segments"] = segments;
        }
    }
    Ok(Json(result).into_response())
}

pub(super) async fn run(
    provider: &str,
    model: &str,
    form: &Upload,
    row: &Value,
    route: &super::AudioRoute,
    require_proxy: &mut bool,
    live: bool,
    upload_accepted: &mut bool,
    rejected: &mut bool,
    unsent: &mut bool,
) -> Result<Response> {
    let extra = &row["providerSpecificData"];
    let custom = extra["baseUrl"]
        .as_str()
        .filter(|s| !s.is_empty() && !matches!(provider, "codex" | "xai"));
    let mut url = Url::parse(custom.unwrap_or(endpoint(provider)?).trim_end_matches('/'))
        .map_err(|_| failure())?;
    let token = if provider == "codex" {
        row["accessToken"].as_str()
    } else {
        row["apiKey"]
            .as_str()
            .filter(|t| !t.is_empty())
            .or_else(|| row["accessToken"].as_str())
    }
    .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
    .ok_or_else(|| match provider {
        "codex" => Failure(401, "A valid Codex OAuth account is required".into()),
        "xai" => Failure(401, "No API key for xAI transcription".into()),
        _ => Failure(401, format!("No credentials for STT provider: {provider}")),
    })?;
    let _slot = if provider == "codex" || live {
        Some(
            codex::SLOTS
                .try_acquire()
                .map_err(|_| Failure(503, "Transcription capacity reached".into()))?,
        )
    } else {
        None
    };
    let language = form.get("language").trim();
    let fmt = form.get("response_format").trim().to_ascii_lowercase();
    match provider {
        "deepgram" => {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("model", model)
                .append_pair("smart_format", "true")
                .append_pair("punctuate", "true");
            if language.is_empty() {
                query.append_pair("detect_language", "true");
            } else {
                query.append_pair("language", language);
            }
        }
        "gemini" | "huggingface" => {
            if model.contains("..")
                || model.split('/').any(|s| s.is_empty() || s == ".")
                || (provider == "gemini" && model.contains('/'))
            {
                return Err(Failure(400, "Invalid model ID".into()));
            }
            let mut path = url.path_segments_mut().map_err(|_| failure())?;
            if provider == "gemini" {
                path.push(&format!("{model}:generateContent"));
            } else {
                path.extend(model.split('/'));
            }
        }
        _ => (),
    }
    let origin = url.origin().ascii_serialization();
    let fixed = custom.is_none() && !live && provider != "assemblyai";
    let (proxy, relay) = route.resolve(&mut url, fixed, require_proxy)?;
    let policy = NetworkPolicy {
        local_origin: (provider == "selfhosted-stt").then_some(origin.as_str()),
        proxy: proxy.as_deref(),
        ..Default::default()
    };
    let gemini_live = live && provider == "gemini";
    if gemini_live {
        url = live::endpoint(url)?;
    }
    let http = match client(&url, &policy, custom.is_none() && relay.is_empty()).await {
        Ok(http) => http,
        // DNS failure happened before any request was built; policy blocks stay non-retriable.
        Err(TransportError::Connection) => {
            *unsent = true;
            return Err(Failure(503, "Upstream unavailable".into()));
        }
        Err(_) => return Err(Failure(503, "Upstream unavailable".into())),
    };
    if gemini_live {
        return live::run(&http, url, token, model, form, &fmt)
            .await
            .map(|(response, _)| response);
    }
    if provider == "assemblyai" {
        let reply = assembly(&http, url, token, model, form, upload_accepted, rejected, unsent).await?;
        return output(provider, &fmt, reply);
    }
    let post = http.post(url).headers(relay);
    let request = match provider {
        "deepgram" => post
            .header("authorization", format!("Token {token}"))
            .header("content-type", &*form.mime)
            .body(form.file.clone()),
        "huggingface" => post
            .bearer_auth(token)
            .header("content-type", &*form.mime)
            .body(form.file.clone()),
        "gemini" => {
            let mut prompt = form.get("prompt").trim().to_owned();
            if prompt.is_empty() {
                prompt = "Generate a transcript of the speech. Return only the transcribed text, no commentary.".into();
            }
            if !language.is_empty() {
                prompt.push_str(&format!(" Language: {language}."));
            }
            post.header("x-goog-api-key", token).json(&json!({"contents":[{"parts":[{"text":prompt},{"inline_data":{"mime_type":form.mime,"data":core::encode(&form.file)}}]}]}))
        }
        _ => {
            let post = match provider {
                "elevenlabs" => post.header("xi-api-key", token),
                "codex" => {
                    let id = ["workspaceId", "chatgptAccountId", "accountId"]
                        .iter()
                        .find_map(|k| extra[*k].as_str().filter(|s| !s.is_empty()))
                        .filter(|s| s.len() <= 256 && s.bytes().all(|b| b.is_ascii_graphic()))
                        .ok_or_else(|| {
                            Failure(401, "A valid Codex OAuth account is required".into())
                        })?;
                    post.bearer_auth(token)
                        .header("chatgpt-account-id", id)
                        .header("user-agent", "codex_cli_rs/0.177.1")
                }
                _ => post.bearer_auth(token),
            };
            multipart(post, provider, model, form, &fmt).await?
        }
    };
    let response = send(request, provider, rejected, unsent).await?;
    if matches!(provider, "openai" | "groq" | "selfhosted-stt" | "xai") {
        let content = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("application/json")
            .to_owned();
        let mime = content.split(';').next().unwrap_or("").trim();
        if provider != "xai"
            && !matches!(
                mime.to_ascii_lowercase().as_str(),
                "application/json"
                    | "text/plain"
                    | "text/vtt"
                    | "text/srt"
                    | "application/x-subrip"
                    | "text/event-stream"
            )
        {
            return Err(failure());
        }
        let raw = core::bounded_body(response, MAX_REPLY)
            .await
            .map_err(|_| invalid_transcript(provider))?;
        // Fetch decodes both text() and json() as UTF-8 without the leading BOM.
        let text = String::from_utf8_lossy(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw));
        if provider == "xai" {
            let value = serde_json::from_str(&text).map_err(|_| invalid_transcript(provider))?;
            return output(provider, &fmt, value);
        }
        if mime.eq_ignore_ascii_case("application/json")
            && !core::valid_transcript_json(text.as_bytes())
        {
            return Err(invalid_transcript(provider));
        }
        return Ok(([("content-type", content)], text.into_owned()).into_response());
    }
    let value = if provider == "codex" {
        codex_reply(response).await?
    } else {
        data(response, MAX_REPLY)
            .await
            .map_err(|_| invalid_transcript(provider))?
    };
    output(provider, &fmt, value)
}
