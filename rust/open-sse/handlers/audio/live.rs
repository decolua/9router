use super::{Failure, MAX_REPLY, Result, Upload, codex, core, failure};
use axum::{
    Json,
    response::{IntoResponse, Response},
};
use reqwest::{Client, Url};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};

const RATE: u32 = 16000;
const MIME: &str = "audio/pcm;rate=16000";
const CHUNK: usize = 16384;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| failure())?;
    Ok(bytes)
}
fn duration(form: &Upload, key: &str, default: u64) -> Duration {
    Duration::from_millis(
        form.get(key)
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .unwrap_or(default)
            .min(300000),
    )
}
pub(super) fn endpoint(mut url: Url) -> Result<Url> {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(failure());
    }
    let origin = url.origin();
    url.set_path("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
    url.set_query(None);
    if url.origin() != origin {
        return Err(failure());
    }
    Ok(url)
}
async fn connect(
    http: &Client,
    url: Url,
    token: &str,
) -> Result<impl AsyncRead + AsyncWrite + Unpin + use<>> {
    let nonce = core::encode(&random::<16>()?);
    let mut key = http::HeaderValue::from_str(token).map_err(|_| failure())?;
    key.set_sensitive(true);
    let response = http
        .get(url)
        .version(http::Version::HTTP_11)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", &nonce)
        .header("x-goog-api-key", key)
        .send()
        .await
        .map_err(|_| failure())?;
    if response.status() != http::StatusCode::SWITCHING_PROTOCOLS {
        return Err(Failure(502, "Gemini Live connection failed".into()));
    }
    let expected = core::encode(
        digest::digest(
            &digest::SHA1_FOR_LEGACY_USE_ONLY,
            format!("{nonce}{WS_GUID}").as_bytes(),
        )
        .as_ref(),
    );
    let headers = response.headers();
    let has = |name: &str, word: &str| {
        headers
            .get_all(name)
            .iter()
            .filter_map(|s| s.to_str().ok())
            .any(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case(word)))
    };
    if !has("connection", "upgrade")
        || !has("upgrade", "websocket")
        || headers.contains_key("sec-websocket-extensions")
        || headers.contains_key("sec-websocket-protocol")
        || headers.get_all("sec-websocket-accept").iter().count() != 1
        || headers
            .get("sec-websocket-accept")
            .and_then(|s| s.to_str().ok())
            != Some(expected.as_str())
    {
        return Err(failure());
    }
    response.upgrade().await.map_err(|_| failure())
}
async fn send(ws: &mut (impl AsyncWrite + Unpin), opcode: u8, payload: &[u8]) -> Result<()> {
    let mask = random::<4>()?;
    let n = payload.len();
    let mut frame = Vec::with_capacity(n + 14);
    frame.push(128 | opcode);
    match n {
        0..=125 => frame.push(128 | n as u8),
        126..=65535 => {
            frame.push(254);
            frame.extend((n as u16).to_be_bytes())
        }
        _ => {
            frame.push(255);
            frame.extend((n as u64).to_be_bytes())
        }
    }
    frame.extend(mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| *b ^ mask[i % 4]));
    ws.write_all(&frame).await.map_err(|_| failure())
}
fn try_close(ws: &mut (impl AsyncWrite + Unpin), payload: &[u8]) {
    use futures_util::FutureExt;

    // Attempt the close inline without letting backpressure change the turn outcome.
    let _ = send(ws, 8, payload).now_or_never();
}
async fn next(
    ws: &mut (impl AsyncRead + AsyncWrite + Unpin),
    budget: &mut usize,
) -> Result<Option<Value>> {
    let mut data = Vec::new();
    let mut fragmented = false;
    loop {
        let mut header = [0; 2];
        ws.read_exact(&mut header).await.map_err(|_| failure())?;
        let [first, len] = header;
        let fin = first & 128 != 0;
        let op = first & 15;
        if first & 112 != 0 || len & 128 != 0 || op >= 8 && (!fin || len > 125) {
            return Err(failure());
        }
        let size = match len {
            126 => ws.read_u16().await.map_err(|_| failure())? as u64,
            127 => ws.read_u64().await.map_err(|_| failure())?,
            _ => len as u64,
        };
        if size > *budget as u64 || len == 126 && size < 126 || len == 127 && size <= 65535 {
            return Err(failure());
        }
        *budget = budget.checked_sub(size as usize + 2).ok_or_else(failure)?;
        let start = data.len();
        data.resize(start + size as usize, 0);
        ws.read_exact(&mut data[start..])
            .await
            .map_err(|_| failure())?;
        match op {
            8 => {
                let close = &data[start..];
                if !close.starts_with(&1000u16.to_be_bytes())
                    || std::str::from_utf8(&close[2..]).is_err()
                {
                    return Err(failure());
                }
                try_close(ws, close);
                return Ok(None);
            }
            9 | 10 => {
                if op == 9 {
                    send(ws, 10, &data[start..]).await?
                }
                data.truncate(start);
                continue;
            }
            0 if fragmented => (),
            1 | 2 if !fragmented => (),
            _ => return Err(failure()),
        }
        if fin {
            let v: Value = serde_json::from_slice(&data).map_err(|_| failure())?;
            if !v["error"].is_null() {
                return Err(failure());
            }
            return Ok(Some(v));
        }
        fragmented = true;
    }
}
fn setup(model: &str, form: &Upload) -> Value {
    let only = model.starts_with("gemini-3.5-transcribe-live");
    let mut setup = json!({"model":format!("models/{model}"),"generationConfig":{"responseModalities":[if only{"TEXT"}else{"AUDIO"}]},"inputAudioTranscription":{}});
    if !only {
        let mut text = form.get("system_instruction").trim().to_owned();
        if text.is_empty() {
            text = form.get("prompt").trim().to_owned();
            if text.is_empty() {
                text = "Transcribe the spoken audio verbatim.".into()
            }
            let lang = form.get("language").trim();
            if !lang.is_empty() {
                text.push_str(&format!(" Language: {lang}."))
            }
        }
        setup["systemInstruction"] = json!({"parts":[{"text":text}]});
    }
    json!({"setup":setup})
}
pub(super) async fn run(
    http: &Client,
    url: Url,
    token: &str,
    model: &str,
    form: &Upload,
    fmt: &str,
) -> Result<(Response, Value)> {
    let pcm = if form.mime == MIME {
        if form.file.len() % 2 != 0 || form.file.len() as u64 > codex::MAX_SECONDS * RATE as u64 * 2
        {
            return Err(Failure(400, "Invalid PCM audio length".into()));
        }
        form.file.to_vec()
    } else {
        codex::pcm(&form.file, RATE).await?
    };
    let mut budget = MAX_REPLY;
    let mut ws = timeout(duration(form, "setup_timeout_ms", 10000), async {
        let mut ws = connect(http, url, token).await?;
        send(&mut ws, 1, setup(model, form).to_string().as_bytes()).await?;
        while let Some(frame) = next(&mut ws, &mut budget).await? {
            if frame["setupComplete"].is_object() || frame["setupComplete"] == true {
                return Ok(ws);
            }
        }
        Err(failure())
    })
    .await
    .map_err(|_| Failure(504, "Gemini Live setup timed out".into()))??;
    timeout(duration(form, "turn_timeout_ms", 60000), async {
        for chunk in pcm.chunks(CHUNK) {
            let msg =
                json!({"realtimeInput":{"audio":{"mimeType":MIME,"data":core::encode(chunk)}}});
            send(&mut ws, 1, msg.to_string().as_bytes()).await?;
        }
        send(&mut ws, 1, br#"{"realtimeInput":{"audioStreamEnd":true}}"#).await?;
        let mut text = String::new();
        let mut segments = Vec::new();
        loop {
            let Some(frame) = next(&mut ws, &mut budget).await? else {
                if text.is_empty() {
                    return Err(failure());
                }
                break;
            };
            let sc = &frame["serverContent"];
            if let Some(delta) = sc["inputTranscription"]["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                text.push_str(delta);
                if fmt == "verbose_json" {
                    segments.push(json!({"id":segments.len(),"text":delta}))
                }
            }
            if sc["turnComplete"] == true {
                try_close(&mut ws, &1000u16.to_be_bytes());
                break;
            }
        }
        let mut value = json!({"text":text});
        if fmt == "verbose_json" {
            value["segments"] = Value::Array(segments)
        }
        Ok((Json(value).into_response(), json!({})))
    })
    .await
    .map_err(|_| Failure(504, "Gemini Live transcription timed out".into()))?
}
