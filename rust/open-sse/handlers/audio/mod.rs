mod device;
mod edge;
mod ollama;
use super::Failure;
use crate::open_sse::lib::{NetworkPolicy, TransportError, client};
use axum::{
    Json,
    response::{IntoResponse, Response},
};
use reqwest::{
    Url,
    header::{HeaderMap, HeaderValue},
};
use serde_json::{Value, json};
use std::{future::Future, time::Duration};
use tokio::time::Instant;

use futures_util::{StreamExt, stream::BoxStream};

pub(super) enum SpeechError {
    Http(Failure),
    ElevenBadRequest(Failure, reqwest::Response, Instant),
    Local(Failure),
    DeviceUnavailable(Failure),
}

impl From<Failure> for SpeechError {
    fn from(error: Failure) -> Self {
        Self::Local(error)
    }
}

type AudioChunks = BoxStream<'static, Result<bytes::Bytes, Failure>>;

pub(super) enum Output {
    Ready(Response),
    Audio {
        upstream: AudioChunks,
        first: bytes::Bytes,
        content: String,
        deadline: Instant,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::stream;
    use tokio::sync::oneshot::{self, error::TryRecvError};

    async fn audio<const N: usize>(chunks: [Result<Bytes, Failure>; N]) -> Result<Output, Failure> {
        Output::audio(
            stream::iter(chunks).boxed(),
            "audio/mpeg".into(),
            Instant::now() + DEADLINE,
        )
        .await
    }

    fn completion() -> (impl Future<Output = ()>, oneshot::Receiver<()>) {
        let (tx, rx) = oneshot::channel();
        (async move { tx.send(()).unwrap() }, rx)
    }

    #[tokio::test]
    async fn commits_only_after_clean_eof() {
        let first = Bytes::from_static(b"a");
        let last = Bytes::from_static(b"b");
        let output = audio([Ok(Bytes::new()), Ok(first.clone()), Ok(last.clone())])
            .await
            .unwrap_or_else(|_| panic!("expected audio"));
        let (success, mut signal) = completion();
        let mut body = output.finish(success).into_body().into_data_stream();
        for expected in [first, last] {
            assert_eq!(body.next().await.unwrap().unwrap(), expected);
            tokio::task::yield_now().await;
            assert_eq!(signal.try_recv(), Err(TryRecvError::Empty));
        }
        assert!(body.next().await.is_none());
        assert_eq!(signal.try_recv(), Ok(()));
    }

    #[tokio::test]
    async fn cancellation_drops_source_and_completion() {
        let (lease, mut released) = oneshot::channel::<()>();
        let chunks = stream::iter([Ok(Bytes::from_static(b"a")), Ok(Bytes::from_static(b"b"))])
            .inspect(move |_| { let _ = &lease; });
        let output = Output::audio(chunks.boxed(), "audio/mpeg".into(), Instant::now() + DEADLINE)
            .await
            .unwrap_or_else(|_| panic!("expected audio"));
        let (success, mut signal) = completion();
        let mut body = output.finish(success).into_body().into_data_stream();
        assert_eq!(body.next().await.unwrap().unwrap(), Bytes::from_static(b"a"));
        assert_eq!(released.try_recv(), Err(TryRecvError::Empty));
        drop(body);
        assert_eq!(released.try_recv(), Err(TryRecvError::Closed));
        assert_eq!(signal.try_recv(), Err(TryRecvError::Closed));
    }

    #[tokio::test]
    async fn rejects_empty_or_failed_stream_before_first_byte() {
        for result in [
            audio([]).await,
            audio([Ok(Bytes::new())]).await,
            audio([Ok(Bytes::new()), Err(invalid()), Ok(Bytes::from_static(b"a"))]).await,
        ] {
            assert!(matches!(result, Err(Failure(502, _))));
        }
    }

    #[tokio::test]
    async fn audio_limit_counts_first_chunk_and_rejects_one_extra_byte() {
        let block = Bytes::from(vec![0; 1024 * 1024]);
        for overflow in [false, true] {
            let chunks = std::iter::repeat_n(block.clone(), MAX_AUDIO / block.len())
                .chain([block.slice(..MAX_AUDIO % block.len())])
                .chain(overflow.then_some(Bytes::from_static(b"x")))
                .map(Ok);
            let output = Output::audio(
                stream::iter(chunks).boxed(),
                "audio/mpeg".into(),
                Instant::now() + DEADLINE,
            )
            .await
            .unwrap_or_else(|_| panic!("expected audio"));
            let (success, mut signal) = completion();
            let mut body = output.finish(success).into_body().into_data_stream();
            let mut received = 0;
            while received < MAX_AUDIO {
                received += body.next().await.unwrap().unwrap().len();
            }
            assert_eq!(received, MAX_AUDIO);
            if overflow {
                assert!(body.next().await.unwrap().is_err());
            }
            assert!(body.next().await.is_none());
            assert_eq!(signal.try_recv().is_ok(), !overflow);
        }
    }

    #[tokio::test]
    async fn partial_audio_error_never_commits() {
        let first = Bytes::from_static(b"a");
        let output = audio([Ok(first.clone()), Err(invalid()), Ok(first.clone())])
            .await
            .unwrap_or_else(|_| panic!("expected audio"));
        let (success, mut signal) = completion();
        let mut body = output.finish(success).into_body().into_data_stream();
        assert_eq!(body.next().await.unwrap().unwrap(), first);
        assert!(body.next().await.unwrap().is_err());
        assert!(body.next().await.is_none());
        assert_eq!(signal.try_recv(), Err(TryRecvError::Closed));
    }
}

impl Output {
    async fn audio(
        mut upstream: AudioChunks,
        content: String,
        deadline: Instant,
    ) -> Result<Self, Failure> {
        while let Some(chunk) = upstream.next().await {
            let first = chunk?;
            if first.len() > MAX_AUDIO {
                return Err(invalid());
            }
            if !first.is_empty() {
                return Ok(Self::Audio { upstream, first, content, deadline });
            }
        }
        Err(Failure(502, "Upstream returned empty audio".into()))
    }

    pub(super) fn finish(self, success: impl Future<Output = ()> + Send + 'static) -> Response {
        let (mut upstream, first, content, deadline) = match self {
            Self::Ready(response) => {
                if !response.status().is_success() {
                    return response;
                }
                let (parts, body) = response.into_parts();
                let length = parts.headers.get("content-length").cloned();
                let mut data = body.into_data_stream();
                // ready() produces a single full frame; Content-Length may suppress the EOF poll.
                let stream = futures_util::stream::once(async move {
                    match data.next().await {
                        Some(Ok(bytes)) if !bytes.is_empty() && length.as_ref().is_none_or(|v| {
                            v.to_str().ok().and_then(|s| s.parse::<usize>().ok()) == Some(bytes.len())
                        }) => {
                            tokio::spawn(success);
                            Ok(bytes)
                        }
                        _ => Err(std::io::Error::other("Incomplete audio response")),
                    }
                });
                return Response::from_parts(parts, axum::body::Body::from_stream(stream));
            }
            Self::Audio {
                upstream,
                first,
                content,
                deadline,
            } => (upstream, first, content, deadline),
        };
        // The downstream body owns the upstream request, including while backpressured.
        let stream = async_stream::stream! {
            let mut total = first.len();
            if Instant::now() >= deadline {
                drop(upstream);
                yield Err(std::io::Error::other("Upstream audio timed out"));
                return;
            }
            yield Ok(first);
            loop {
                let next = if Instant::now() < deadline {
                    tokio::time::timeout_at(deadline, upstream.next()).await.ok().map(Option::transpose)
                } else {
                    None
                };
                if next.is_none() || Instant::now() >= deadline {
                    drop(upstream);
                    yield Err(std::io::Error::other("Upstream audio timed out"));
                    return;
                }
                match next {
                    Some(Ok(Some(chunk))) if chunk.len() <= MAX_AUDIO - total => {
                        total += chunk.len();
                        if !chunk.is_empty() {
                            yield Ok(chunk);
                        }
                    }
                    Some(Ok(None)) => break,
                    _ => {
                        drop(upstream);
                        yield Err(std::io::Error::other("Incomplete upstream audio"));
                        return;
                    }
                }
            }
            drop(upstream);
            // Only clean EOF commits success; later cancellation cannot interrupt cleanup.
            if tokio::spawn(success).await.is_err() {
                tracing::error!("TTS completion task failed");
            }
        };
        (
            [
                ("access-control-allow-origin", "*".to_owned()),
                ("content-type", content),
            ],
            axum::body::Body::from_stream(stream),
        )
            .into_response()
    }
}

const MAX_AUDIO: usize = 128 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(120);
const MINI: &[&str] = &[
    "speech-2.8-hd",
    "speech-2.8-turbo",
    "speech-2.6-hd",
    "speech-2.6-turbo",
    "speech-02-hd",
    "speech-02-turbo",
    "speech-01-hd",
    "speech-01-turbo",
];
fn has_error(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(fields) => !fields.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::Bool(true) => true,
    }
}

fn failed(error: &Value, errors: &Value, status: &Value) -> bool {
    if has_error(error) || has_error(errors) {
        return true;
    }
    match status {
        Value::Null => false,
        Value::Number(n) => !n.as_u64().is_some_and(|code| code < 400),
        Value::String(s) => {
            let s = s.trim();
            s.parse::<u64>().is_ok_and(|code| code >= 400)
                || ["error", "failed", "failure"].iter().any(|v| s.eq_ignore_ascii_case(v))
        }
        _ => true,
    }
}

pub(super) fn media_failed(value: &Value) -> bool {
    !value.is_object() || failed(&value["error"], &value["errors"], &value["status"])
}

// Borrow large payloads and skip unrelated metadata on pass-through responses.
#[derive(serde::Deserialize)]
struct Payload<'a>(#[serde(borrow)] std::borrow::Cow<'a, str>);

#[derive(serde::Deserialize)]
struct Envelope<'a> {
    #[serde(default)]
    error: Value,
    #[serde(default)]
    errors: Value,
    #[serde(default)]
    status: Value,
    #[serde(borrow)]
    audio: Option<Payload<'a>>,
    #[serde(borrow)]
    text: Option<Payload<'a>>,
}

fn envelope(bytes: &[u8]) -> Option<Envelope<'_>> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes).trim_ascii_start();
    if !bytes.starts_with(b"{") {
        return None;
    }
    serde_json::from_slice::<Envelope<'_>>(bytes)
        .ok()
        .filter(|v| !failed(&v.error, &v.errors, &v.status))
}

// Check the upstream byte count without forwarding Content-Length on streamed responses.
fn speech_chunks(res: reqwest::Response) -> AudioChunks {
    async_stream::try_stream! {
        let expected = res.content_length();
        let mut received = 0u64;
        let mut source = res.bytes_stream();
        while let Some(chunk) = source.next().await {
            let chunk = chunk.map_err(|_| invalid())?;
            received += chunk.len() as u64;
            if received > expected.unwrap_or(MAX_AUDIO as u64) {
                Err(invalid())?;
            }
            yield chunk;
        }
        if expected.is_some_and(|n| n != received) {
            Err(invalid())?;
        }
    }.boxed()
}

// Only release the leading audio string before the timestamp envelope is validated.
fn timestamp_chunks(mut source: AudioChunks) -> AudioChunks {
    async_stream::try_stream! {
        let mut body = Vec::new();
        let mut sent = 0;
        let mut buffering = false;
        while let Some(chunk) = source.next().await {
            let chunk = chunk?;
            if chunk.len() > MAX_AUDIO - body.len() {
                Err(invalid())?;
            }
            body.extend_from_slice(&chunk);
            if buffering || chunk.is_empty() {
                continue;
            }
            let data = if sent == 0 {
                let Some(data) = body.trim_ascii_start().strip_prefix(b"{\"audio\":\"") else {
                    buffering = body.len() >= 32;
                    continue;
                };
                data
            } else {
                &body[sent..]
            };
            let end = body.len() - data.len() + data.iter().take_while(|&&b| {
                b.is_ascii_alphanumeric() || b"+/=".contains(&b)
            }).count();
            buffering = end < body.len();
            if end > sent && end > body.len() - data.len() && !(sent == 0 && buffering) {
                let part = bytes::Bytes::copy_from_slice(&body[sent..end]);
                sent = end;
                yield part;
            }
        }
        if !valid_audio_json(&body) {
            Err(invalid())?;
        }
        yield bytes::Bytes::from(body).slice(sent..);
    }.boxed()
}

fn valid_audio_json(bytes: &[u8]) -> bool {
    envelope(bytes).is_some_and(|v| v.audio.is_some_and(|s| !s.0.trim().is_empty()))
}

pub(super) fn valid_transcript_json(bytes: &[u8]) -> bool {
    envelope(bytes).is_some_and(|v| v.text.is_some())
}

fn invalid() -> Failure {
    Failure(502, "Invalid upstream audio".into())
}
fn unavailable() -> Failure {
    Failure(502, "TTS synthesis failed".into())
}
// Connect failures happen before any request bytes are sent; other send failures stay local.
fn send_error(error: reqwest::Error) -> SpeechError {
    if error.is_connect() {
        SpeechError::Http(unavailable())
    } else {
        SpeechError::Local(unavailable())
    }
}

async fn audio_result(
    http: &reqwest::Client,
    mut res: reqwest::Response,
) -> Result<reqwest::Response, Failure> {
    const MAX_REDIRECTS: usize = 20;
    let origin = res.url().origin();
    for _ in 0..MAX_REDIRECTS {
        let locations = res.headers().get_all(reqwest::header::LOCATION);
        let mut locations = locations.iter();
        let location = locations.next().and_then(|h| h.to_str().ok()).ok_or_else(unavailable)?;
        if locations.next().is_some() || location.trim().is_empty() || location.contains(['\\', '\t']) {
            return Err(unavailable());
        }
        let mut next = res.url().join(location).map_err(|_| unavailable())?;
        if next.origin() != origin || !next.username().is_empty() || next.password().is_some() {
            return Err(unavailable());
        }
        next.set_fragment(None);
        // Reuse the pinned client but never forward synthesis headers or replay the POST.
        res = http.get(next).send().await.map_err(|_| unavailable())?;
        if res.status().is_success() {
            return Ok(res);
        }
        if !matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Err(unavailable());
        }
    }
    Err(unavailable())
}

fn fallback<'a>(s: &'a str, default: &'a str) -> &'a str {
    if s.is_empty() { default } else { s }
}
fn parse<'a>(name: &'a str, models: &'a [&'a str], voice: &'a str) -> (&'a str, &'a str) {
    if let Some(id) = models
        .iter()
        .copied()
        .filter(|id| name == *id || name.strip_prefix(*id).is_some_and(|s| s.starts_with('/')))
        .max_by_key(|id| id.len())
    {
        return (id, name.get(id.len() + 1..).unwrap_or(voice));
    }
    name.rsplit_once('/')
        .filter(|(m, _)| !m.is_empty())
        .unwrap_or((
            models.first().copied().unwrap_or(name),
            fallback(voice, name),
        ))
}
fn secret(headers: &mut HeaderMap, name: &'static str, value: &str) -> Result<(), Failure> {
    let mut v = HeaderValue::from_str(value).map_err(|_| unavailable())?;
    v.set_sensitive(true);
    headers.insert(name, v);
    Ok(())
}
pub(super) fn encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let bits = u32::from_be_bytes([
            0,
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ]);
        for i in 0..4 {
            output.push(if i > chunk.len() {
                '='
            } else {
                TABLE[((bits >> (18 - i * 6)) & 63) as usize] as char
            });
        }
    }
    output
}
fn decode(text: &str) -> Result<Vec<u8>, Failure> {
    let mut buf = Vec::with_capacity(text.len() / 4 * 3);
    let mut bits = 0u32;
    let mut n = 0;
    let raw = text.trim_end_matches('=');
    if text.len() - raw.len() > 2 || (text != raw && text.len() % 4 != 0) {
        return Err(invalid());
    }
    for c in raw.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(invalid()),
        };
        bits = (bits << 6) | u32::from(v);
        n += 6;
        if n >= 8 {
            n -= 8;
            buf.push((bits >> n) as u8)
        }
    }
    if n >= 6 || bits & ((1 << n) - 1) != 0 {
        return Err(invalid());
    }
    Ok(buf)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Deepgram,
    OpenAi,
    Compatible,
    Hosted,
    Ollama,
    Device,
    Edge,
    Router,
    Fish,
    Inworld,
    Nvidia,
    MiniMax,
    Eleven,
    Xai,
    Gemini,
    Google,
    Mimo,
}
use Kind::*;
pub(super) struct Adapter {
    kind: Kind,
    url: &'static str,
    models: &'static [&'static str],
}
impl Adapter {
    pub(super) fn new(provider: &str) -> Option<Self> {
        let (kind, url, models): (Kind, &str, &[&str]) = match provider {
            "gemini" => (
                Gemini,
                "https://generativelanguage.googleapis.com/v1beta/models",
                &[
                    "gemini-3.1-flash-tts-preview",
                    "gemini-2.5-flash-preview-tts",
                    "gemini-2.5-pro-preview-tts",
                ],
            ),
            "deepgram" => (Deepgram, "https://api.deepgram.com/v2/speak", &[]),
            "google-tts" => (Google, "https://translate.google.com/", &[]),
            "xiaomi-mimo" => (
                Mimo,
                "https://api.xiaomimimo.com/v1/chat/completions",
                &["mimo-v2.5-tts"],
            ),
            "openai" => (
                OpenAi,
                "https://api.openai.com/v1/audio/speech",
                &["gpt-4o-mini-tts"],
            ),
            "openrouter" => (
                Router,
                "https://openrouter.ai/api/v1/audio/speech",
                &["openai/gpt-4o-mini-tts"],
            ),
            "edge-tts" => (Edge, "https://www.bing.com/translator", &[]),
            "local-device" => (Device, "", &[]),
            "ollama-local" => (Ollama, "http://localhost:11434/v1/audio/speech", &[]),
            "selfhosted-tts" => (Hosted, "http://localhost:8880/v1/audio/speech", &["kokoro"]),
            "fish-audio" => (
                Fish,
                "https://api.fish.audio/v1/tts",
                &["s2.1-pro-free", "s2.1-pro", "s2-pro", "s1"],
            ),
            "inworld" => (
                Inworld,
                "https://api.inworld.ai/tts/v1/voice",
                &["inworld-tts-1.5-mini", "inworld-tts-1.5-max"],
            ),
            "nvidia" => (
                Nvidia,
                "https://integrate.api.nvidia.com/v1/audio/speech",
                &["fastpitch", "tacotron2"],
            ),
            "minimax" => (MiniMax, "https://api.minimax.io/v1/t2a_v2", MINI),
            "minimax-cn" => (MiniMax, "https://api.minimaxi.com/v1/t2a_v2", MINI),
            "elevenlabs" => (Eleven, "https://api.elevenlabs.io/v1/text-to-speech", &[]),
            "xai" => (Xai, "https://api.x.ai/v1/tts", &["grok-tts"]),
            _ if provider.starts_with("openai-compatible-") => (Compatible, "", &[]),
            _ => return None,
        };
        Some(Self { kind, url, models })
    }
    pub(super) fn no_auth(&self) -> bool {
        matches!(self.kind, Google | Device | Edge)
    }
    pub(super) fn optional_key(&self) -> bool {
        matches!(self.kind, Hosted | Ollama)
    }
    pub(super) async fn run(
        &self,
        name: &str,
        body: &Value,
        format: &str,
        data: &Value,
        route: &super::AudioRoute,
        require_proxy: &mut bool,
    ) -> Result<(Output, Value), SpeechError> {
        let deadline = Instant::now() + DEADLINE;
        let result = tokio::time::timeout_at(
            deadline,
            self.synthesize(name, body, format, data, route, require_proxy, deadline),
        )
        .await;
        // A ready future can finish after the deadline without yielding to the timer.
        match result {
            Ok(output) if Instant::now() < deadline => output,
            _ if self.kind == Device => Err(SpeechError::DeviceUnavailable(Failure(504, "TTS request timed out".into()))),
            _ => Err(Failure(504, "TTS request timed out".into()).into()),
        }
    }
    async fn synthesize(
        &self,
        name: &str,
        body: &Value,
        format: &str,
        data: &Value,
        route: &super::AudioRoute,
        require_proxy: &mut bool,
        deadline: Instant,
    ) -> Result<(Output, Value), SpeechError> {
        let text = body["input"].as_str().unwrap_or_default().trim();
        if self.kind == Device {
            let bytes = device::speak(text, name).await.map_err(|e| {
                if matches!(e.0, 500..=599) { SpeechError::DeviceUnavailable(e) } else { SpeechError::Local(e) }
            })?;
            return Ok(ready(bytes, "mp3", format, json!({})));
        }
        let extra = &data["providerSpecificData"];
        let base = extra["baseUrl"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| data["baseUrl"].as_str().filter(|s| !s.is_empty()));
        let custom = matches!(self.kind, Hosted | Ollama | OpenAi | Compatible) && base.is_some();
        let mut url = Url::parse(if custom {
            base.unwrap_or_default()
        } else {
            self.url
        })
        .map_err(|_| unavailable())?;
        if custom {
            if url.query().is_some() {
                return Err(unavailable().into());
            }
            let path = url.path().trim_end_matches('/');
            if !path.ends_with("/audio/speech") {
                let suffix = if path.ends_with("/v1") || self.kind == Compatible && !path.is_empty()
                {
                    "/audio/speech"
                } else {
                    "/v1/audio/speech"
                };
                url.set_path(&format!("{path}{suffix}"));
            } else {
                let path = path.to_owned();
                url.set_path(&path)
            }
        }
        let key = data["apiKey"].as_str().unwrap_or_default();
        let mut headers = HeaderMap::new();
        match self.kind {
            Google | Device | Edge => (),
            Gemini => secret(&mut headers, "x-goog-api-key", key)?,
            Hosted | Ollama if key.is_empty() => (),
            Deepgram => secret(&mut headers, "authorization", &format!("Token {key}"))?,
            Inworld => secret(&mut headers, "authorization", &format!("Basic {key}"))?,
            Eleven => secret(&mut headers, "xi-api-key", key)?,
            _ => secret(&mut headers, "authorization", &format!("Bearer {key}"))?,
        }
        let field = body["voice"].as_str().unwrap_or_default();
        let (model, voice) = parse(name, self.models, if self.no_auth() { "" } else { field });
        let mut codec = if format == "json" && self.kind != Hosted {
            "mp3"
        } else {
            format
        };
        if matches!(self.kind, Hosted | Ollama) {
            let valid_part = |part: &str| {
                !part.is_empty()
                    && !part.starts_with('.')
                    && !part.contains("..")
                    && part
                        .chars()
                        .all(|c| c.is_alphanumeric() || " ._+-,:()".contains(c))
            };
            let valid = !name.contains(":/")
                && name.matches('/').count() <= 1
                && name.split('/').all(valid_part);
            if !valid {
                return Err(Failure(400, "Invalid local voice".into()).into());
            }
        }
        let language = body["language"].as_str().unwrap_or_default();
        let mut gemini_selection = None;
        let payload = match self.kind {
            Deepgram => {
                const MAX_FLUX_CHARS: usize = 2000;
                const SPEED_STEPS: f64 = 20.0;
                static VOICE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                    regex::Regex::new(r"^(?:flux|aura(?:-2)?)-[a-z0-9]+-[a-z]{2,3}$").unwrap()
                });
                let bad = |msg: &str| Failure(400, msg.into());
                if key.is_empty() { return Err(Failure(401, "A Deepgram API key is required".into()).into()); }
                if !VOICE.is_match(name) || body.get("voice").is_some_and(|v| v != name) {
                    return Err(bad("Select the voice in the Deepgram model ID").into());
                }
                if body.get("stream").is_some_and(|v| v != false) { return Err(bad("Use batch mode for Deepgram speech").into()); }
                if !matches!(format, "mp3" | "wav" | "json") { return Err(bad("Expected mp3, wav or json").into()); }
                let flux = name.starts_with("flux-");
                if flux && text.chars().count() > MAX_FLUX_CHARS {
                    return Err(bad(&format!("Flux accepts up to {MAX_FLUX_CHARS} characters")).into());
                }
                if !flux { url.set_path("/v1/speak"); }
                let mut params = url.query_pairs_mut();
                params.append_pair("model", name).append_pair("encoding", if codec == "wav" { "linear16" } else { "mp3" });
                if codec == "wav" { params.append_pair("container", "wav"); }
                if let Some(speed) = body.get("speed") {
                    let speeds = if name.ends_with("-en") { 0.5..=1.5 } else { 0.85..=1.15 };
                    let speed = speed.as_f64().filter(|v| flux && speeds.contains(v) && (v * SPEED_STEPS).fract() == 0.0)
                        .ok_or_else(|| bad("Invalid speed for this Deepgram voice"))?;
                    params.append_pair("speed", &speed.to_string());
                }
                if let Some(level) = body.get("expressivity") {
                    let level = level.as_i64().filter(|v| flux && (-2..=2).contains(v)).ok_or_else(|| bad("Invalid Flux expressivity"))?;
                    params.append_pair("expressivity", &level.to_string());
                }
                if let Some(normalize) = body.get("normalize_volume") {
                    let normalize = normalize.as_bool().filter(|_| flux).ok_or_else(|| bad("Invalid Flux normalize_volume"))?;
                    params.append_pair("normalize_volume", &normalize.to_string());
                }
                json!({"text":text})
            }
            Google | Device | Edge => Value::Null,
            Ollama => {
                codec = if format == "pcm" { "pcm" } else { "wav" };
                Value::Null
            }
            Gemini => {
                let (id, speaker) = self
                    .models
                    .iter()
                    .find_map(|&id| {
                        if name == id {
                            return Some((id, "Kore"));
                        }
                        name.strip_prefix(id)?.strip_prefix('/').map(|v| (id, v))
                    })
                    .unwrap_or((self.models[0], fallback(name, "Kore")));
                gemini_selection = Some((id, speaker));
                url.path_segments_mut()
                    .map_err(|_| unavailable())?
                    .push(&format!("{id}:generateContent"));
                let prompt = if text
                    .match_indices(':')
                    .any(|(i, _)| text[i + 1..].starts_with(char::is_whitespace))
                {
                    text.to_owned()
                } else if language.is_empty() {
                    format!("Say: {text}")
                } else {
                    format!("Say in {language}: {text}")
                };
                json!({"contents":[{"parts":[{"text":prompt}]}],"generationConfig":{"responseModalities":["AUDIO"],"speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":speaker}}}}})
            }
            Mimo => {
                const DEFAULT: &str = "mimo_default";
                let (id, speaker) = parse(name, self.models, DEFAULT);
                let mut instructions = Vec::new();
                if !language.is_empty() {
                    instructions.push(format!("Speak in {language}."));
                }
                if let Some(style) = body["style"].as_str().filter(|s| !s.is_empty()) {
                    instructions.push(style.to_owned());
                }
                let mut messages = Vec::new();
                if !instructions.is_empty() {
                    messages.push(json!({"role":"user","content":instructions.join(" ")}));
                }
                messages.push(json!({"role":"assistant","content":text}));
                json!({"model":id,"stream":false,"messages":messages,"audio":{"format":"wav","voice":fallback(speaker,DEFAULT)}})
            }

            OpenAi => {
                let (id, v) = match name.split_once('/') {
                    Some((_, v)) if v.contains('/') => (self.models[0], "alloy"),
                    Some(pair) => pair,
                    None => (self.models[0], fallback(name, "alloy")),
                };
                codec = "mp3";
                json!({"model":id,"input":text,"voice":v})
            }
            Compatible => {
                let (id, v) = name
                    .rsplit_once('/')
                    .unwrap_or((name, fallback(field, "alloy")));
                codec = "mp3";
                json!({"model":id,"voice":v,"input":text,"response_format":codec,"speed":1.0})
            }
            Hosted => {
                let mut parts = name.split('/').filter(|s| !s.is_empty());
                let id = parts.next().unwrap_or("kokoro");
                let v = parts.collect::<Vec<_>>().join("/");
                json!({"model":id,"voice":fallback(&v,"af_heart"),"input":text,"response_format":codec})
            }
            Router => {
                headers.insert(
                    "http-referer",
                    HeaderValue::from_static("https://endpoint-proxy.local"),
                );
                headers.insert("x-title", HeaderValue::from_static("Endpoint Proxy"));
                let namespace = name.split_once('/').and_then(|(vendor, rest)| {
                    let slug = rest.split('/').next()?;
                    (!vendor.is_empty() && !slug.is_empty())
                        .then(|| &name[..vendor.len() + 1 + slug.len()])
                });
                let known = [namespace.unwrap_or(self.models[0])];
                let (id, v) = parse(name, &known, "");
                let default = match id {
                    "openai/gpt-4o-mini-tts" | "openai/tts-1" | "openai/tts-1-hd" => "alloy",
                    "elevenlabs/eleven-v4-turbo" => "george",
                    _ => "",
                };
                let v = fallback(v, fallback(field, default));
                let mut p = json!({"model":id,"input":text,"response_format":codec});
                if !v.is_empty() {
                    p["voice"] = v.into()
                }
                p
            }
            Eleven => {
                let (id, v) = name.split_once('/').unwrap_or_else(|| {
                    if name.starts_with("eleven_") && !field.is_empty() {
                        (name, field)
                    } else {
                        ("eleven_flash_v2_5", name)
                    }
                });
                let v = if name.contains('/') {
                    v.split('/').next().unwrap_or_default()
                } else {
                    v
                };
                if matches!(v, "" | "." | "..") {
                    return Err(Failure(400, "Invalid voice".into()).into());
                }
                url.path_segments_mut().map_err(|_| unavailable())?.push(v);
                let param = match codec {
                    "opus" => "opus_48000_128",
                    "pcm" => "pcm_24000",
                    "wav" => "wav_24000",
                    _ => {
                        codec = "mp3";
                        "mp3_44100_128"
                    }
                };
                url.query_pairs_mut().append_pair("output_format", param);
                let mut p = json!({"text":text,"model_id":id});
                if let Some(lang) = body["language"].as_str().filter(|s| !s.is_empty()) {
                    p["language_code"] = lang.into()
                }
                for k in [
                    "voice_settings",
                    "seed",
                    "apply_text_normalization",
                    "previous_text",
                    "next_text",
                    "pronunciation_dictionary_locators",
                ] {
                    if let Some(value) = body.get(k) {
                        p[k] = value.clone()
                    }
                }
                p
            }
            Xai => {
                if name != "grok-tts" && !name.starts_with("grok-tts/") {
                    return Err(Failure(400, "Unsupported Grok speech model".into()).into());
                }
                let requested = &body["output_format"]["codec"];
                if !requested.is_null() {
                    codec = requested.as_str().unwrap_or_default();
                }
                if !matches!(codec, "mp3" | "wav" | "pcm" | "mulaw" | "ulaw" | "alaw") {
                    return Err(Failure(400, "Unsupported Grok speech output format".into()).into());
                }
                let v = body["voice_id"]
                    .as_str()
                    .or_else(|| body["voice"].as_str())
                    .unwrap_or(if name == model { "eve" } else { voice });
                let mut output = body["output_format"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                output.insert("codec".into(), codec.into());
                let mut p = json!({"text":text,"voice_id":v,"language":fallback(body["language"].as_str().unwrap_or_default(),"auto"),"output_format":output});
                for k in [
                    "speed",
                    "optimize_streaming_latency",
                    "text_normalization",
                    "with_timestamps",
                    "replace",
                ] {
                    if let Some(value) = body.get(k) {
                        p[k] = value.clone()
                    }
                }
                p
            }
            Fish => {
                headers.insert(
                    "model",
                    HeaderValue::from_str(model)
                        .map_err(|_| Failure(400, "Invalid model".into()))?,
                );
                let mut p = json!({"text":text,"format":"mp3"});
                if !voice.is_empty() {
                    p["reference_id"] = voice.into()
                }
                p
            }
            Inworld => {
                json!({"text":text,"voiceId":fallback(voice,"Alex"),"modelId":model,"audioConfig":{"audioEncoding":"MP3"}})
            }
            Nvidia => {
                json!({"input":{"text":text},"voice":fallback(voice,"default"),"model":model})
            }
            MiniMax => {
                json!({"model":model,"text":text,"stream":false,"language_boost":"auto","output_format":"hex","voice_setting":{"voice_id":fallback(voice,"English_expressive_narrator"),"speed":1,"vol":1,"pitch":0},"audio_setting":{"sample_rate":32000,"bitrate":128000,"format":"mp3","channel":1}})
            }
        };
        let origin = url.origin().ascii_serialization();
        let fixed = !custom && !matches!(self.kind, Edge | Ollama | Google);
        let (proxy, relay) = route.resolve(&mut url, fixed, require_proxy)?;
        headers.extend(relay);
        let policy = NetworkPolicy {
            local_origin: (matches!(self.kind, Hosted | Ollama))
                .then_some(origin.as_str()),
            proxy: proxy.as_deref(),
            ..Default::default()
        };
        let http = client(&url, &policy, !custom && !matches!(route, super::AudioRoute::Relay(_)))
            .await
            .map_err(|error| match error {
                // Target DNS failed before a request was built; another account may serve it.
                TransportError::Connection => SpeechError::Http(unavailable()),
                _ => SpeechError::Local(Failure(503, "Upstream unavailable".into())),
            })?;
        let res = if self.kind == Edge {
            codec = "mp3";
            edge::speak(&http, url, text, name).await?
        } else if self.kind == Ollama {
            ollama::synthesize(&http, url, headers, name, text, codec).await?
        } else {
            let request = if self.kind == Google {
                google_request(&http, url, text, fallback(name, "en")).await?
            } else {
                http.post(url).headers(headers).json(&payload)
            };
            request.send().await.map_err(send_error)?
        };
        let res = if !matches!(self.kind, Xai | Deepgram) && res.status() == reqwest::StatusCode::SEE_OTHER {
            // A relay's origin is not the provider's origin.
            if matches!(route, super::AudioRoute::Relay(_)) {
                return Err(unavailable().into());
            }
            audio_result(&http, res).await?
        } else {
            res
        };
        let status = res.status().as_u16();
        if !res.status().is_success() {
            let code = match status {
                404 | 422 if self.kind == Eleven => 400,
                407 => return Err(Failure(503, "Audio proxy unavailable".into()).into()),
                400..=599 => status,
                _ => return Err(unavailable().into()),
            };
            // Keep provider diagnostics local: error bodies may echo credentials or input.
            let message = match self.kind {
                Xai => "Grok speech synthesis failed".into(),
                Eleven => format!("ElevenLabs TTS failed: {status}"),
                OpenAi => format!("OpenAI TTS failed: {status}"),
                Router => format!("OpenRouter TTS failed: {status}"),
                Hosted => format!("Self-hosted TTS failed: {status}"),
                Gemini => format!("Gemini TTS failed: {status}"),
                Mimo => format!("MiMo TTS error ({status})"),
                MiniMax => format!("MiniMax TTS error ({status})"),
                _ => format!("Upstream error ({status})"),
            };
            let failure = Failure(code, message);
            if self.kind == Eleven && code == 400 {
                return Err(SpeechError::ElevenBadRequest(failure, res, deadline));
            }
            return Err(SpeechError::Http(failure));
        }
        let mime = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let expected = res.content_length();
        if status == 206 || res.headers().contains_key("content-range")
            || expected.is_some_and(|n| n > MAX_AUDIO as u64)
        {
            return Err(invalid().into());
        }
        if self.kind == Deepgram && !matches!((codec, mime.as_str()),
            ("wav", "audio/wav" | "audio/x-wav") | ("mp3", "audio/mpeg" | "audio/mp3")) {
            return Err(Failure(502, "Deepgram did not return speech audio".into()).into());
        }
        let timestamps = self.kind == Xai && body["with_timestamps"] == true;
        if matches!(self.kind, Router | Xai) && (timestamps || format != "json") {
            let valid = if timestamps {
                matches!(
                    mime.as_str(),
                    "application/json" | "application/octet-stream"
                )
            } else {
                audio_mime(&mime)
            };
            if !valid && !mime.is_empty() {
                return Err(invalid().into());
            }
            if timestamps {
                let output = Output::audio(
                    timestamp_chunks(speech_chunks(res)), "application/json".into(), deadline,
                ).await?;
                return Ok((output, json!({})));
            }
            let content = match (self.kind, codec) {
                (Router, _) if !mime.is_empty() => res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(invalid)?
                    .to_owned(),
                (_, "mp3") => "audio/mpeg".into(),
                (Xai, "ulaw" | "mulaw") => "audio/basic".into(),
                _ => format!("audio/{codec}"),
            };
            let output = Output::audio(speech_chunks(res), content, deadline).await?;
            return Ok((output, json!({})));
        }
        let missing_type = !res.headers().contains_key("content-type");
        let mut bytes = bounded_body(res, MAX_AUDIO).await?;
        if expected.is_some_and(|n| n != bytes.len() as u64) {
            return Err(invalid().into());
        }
        // Only infer buffered audio when the provider default matches the file signature.
        let mime = if missing_type {
            match self.kind {
                Ollama | Hosted if codec == "wav" => {
                    validate_wave(&bytes)?;
                    "audio/wav".to_owned()
                }
                Nvidia => {
                    if !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(&b"WAVE"[..]) {
                        return Err(invalid().into());
                    }
                    "audio/wav".to_owned()
                }
                Xai | Eleven if codec == "wav" => {
                    validate_wave(&bytes)?;
                    "audio/wav".to_owned()
                }
                Eleven if codec == "opus" && bytes.starts_with(b"OggS") => "audio/ogg".to_owned(),
                Xai | Eleven if matches!(codec, "pcm" | "alaw" | "ulaw" | "mulaw") => {
                    let prefix = bytes.trim_ascii_start();
                    if matches!(prefix.first(), Some(b'{' | b'[' | b'<')) {
                        return Err(invalid().into());
                    }
                    format!("audio/{codec}")
                }
                Fish | Compatible | Router | OpenAi | Eleven | Xai
                    if !matches!(self.kind, Eleven | Xai) || codec == "mp3" => {
                    let mut frames = bytes.as_slice();
                    if let [b'I', b'D', b'3', 2..=4, _, _, size @ ..] = frames {
                        let size = size.get(..4).ok_or_else(invalid)?;
                        if size.iter().any(|&b| b >= 128) {
                            return Err(invalid().into());
                        }
                        let len = size.iter().fold(0usize, |n, &b| (n << 7) | usize::from(b));
                        frames = frames.get(10 + len..).ok_or_else(invalid)?;
                    }
                    if !matches!(frames, [0xff, 0xfa | 0xfb | 0xf2 | 0xf3 | 0xe2 | 0xe3, rate, _, ..]
                        if rate >> 4 != 0xf && rate & 0x0c != 0x0c)
                    {
                        return Err(invalid().into());
                    }
                    "audio/mpeg".to_owned()
                }
                _ => mime,
            }
        } else {
            mime
        };
        let mut tokens = json!({});
        if self.kind == Google {
            bytes = google_audio(&bytes)?;
            codec = "mp3";
        } else if matches!(self.kind, MiniMax | Inworld | Gemini | Mimo) {
            let raw: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if media_failed(&raw) {
                return Err(invalid().into());
            }
            for k in [
                "prompt_tokens",
                "completion_tokens",
                "input_tokens",
                "output_tokens",
            ] {
                if let Some(n) = raw["usage"][k].as_u64() {
                    tokens[k] = n.into()
                }
            }
            if self.kind == Gemini {
                let (id, speaker) = gemini_selection.ok_or_else(invalid)?;
                bytes = gemini_wav(&raw, speaker, id)?;
                codec = "wav";
                for (source, target) in [
                    ("promptTokenCount", "prompt_tokens"),
                    ("candidatesTokenCount", "completion_tokens"),
                ] {
                    if let Some(n) = raw["usageMetadata"][source].as_u64() {
                        tokens[target] = n.into();
                    }
                }
            } else if self.kind == Mimo {
                let audio = &raw["choices"][0]["message"]["audio"];
                let data = audio["data"].as_str().filter(|s| !s.is_empty())
                    .ok_or_else(|| Failure(502, "MiMo TTS returned no audio".into()))?;
                bytes = decode(data)?;
                codec = match audio["format"].as_str().unwrap_or("wav") {
                    "wav" | "" => "wav",
                    "mp3" => "mp3",
                    "pcm" => "pcm",
                    "ogg" => "ogg",
                    "flac" => "flac",
                    "opus" => "opus",
                    "aac" => "aac",
                    _ => return Err(invalid().into()),
                };
            } else if self.kind == MiniMax {
                let base = raw
                    .get("base_resp")
                    .filter(|v| v.is_object())
                    .unwrap_or(&raw["baseResp"]);
                if let Some(code) = base
                    .get("status_code")
                    .filter(|v| !v.is_null())
                    .or_else(|| base.get("statusCode"))
                    && !code.is_null()
                    && code != 0
                    && code != "0"
                {
                    return Err(Failure(502, "MiniMax TTS upstream error".into()).into());
                }
                codec = match raw["extra_info"]["audio_format"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| raw["extraInfo"]["audioFormat"].as_str())
                {
                    Some("wav") => "wav",
                    Some("pcm") => "pcm",
                    Some("flac") => "flac",
                    Some("opus") => "opus",
                    Some("ogg") => "ogg",
                    Some("aac") => "aac",
                    Some("mp3" | "") | None => "mp3",
                    _ => return Err(invalid().into()),
                };
                let hex = raw["data"]["audio"].as_str().unwrap_or_default().trim();
                if hex.is_empty() {
                    return Err(Failure(502, "MiniMax TTS returned no audio".into()).into());
                }
                if hex.len() % 2 != 0 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(Failure(502, "MiniMax TTS returned invalid audio".into()).into());
                }
                bytes = (0..hex.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| invalid()))
                    .collect::<Result<Vec<_>, _>>()?;
            } else {
                let audio = raw["audioContent"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| Failure(502, "Inworld TTS returned no audio".into()))?;
                bytes = decode(audio)?;
                codec = "mp3";
            }
        } else if mime == "application/x-wav"
            && (self.kind == Nvidia
                || matches!(self.kind, Ollama | Hosted) && codec == "wav")
        {
            validate_wave(&bytes)?;
        } else if self.kind == Hosted && format == "json" && mime == "application/json" {
            if !valid_audio_json(&bytes) {
                return Err(invalid().into());
            }
        } else if !audio_mime(&mime) {
            return Err(invalid().into());
        }
        let min = match self.kind {
            Eleven | Edge => 1024,
            Deepgram | OpenAi | Hosted | Xai | Inworld | MiniMax | Gemini | Mimo | Google => 1,
            _ => 100,
        };
        if bytes.len() < min {
            let message = match self.kind {
                Eleven => "ElevenLabs TTS returned empty audio",
                Edge => "Bing TTS returned empty audio",
                _ => "Upstream returned empty audio",
            };
            return Err(Failure(502, message.into()).into());
        }
        if matches!(
            self.kind,
            Fish | Nvidia | Compatible | Ollama
        ) || self.kind == Router && format == "json"
        {
            codec = match mime.as_str() {
                m if m.contains("wav") => "wav",
                m if m.contains("mpeg") || m.contains("mp3") => "mp3",
                m if m.contains("ogg") => "ogg",
                m if m.contains("pcm") => "pcm",
                _ if self.kind == Ollama => format,
                _ if self.kind == Nvidia => "wav",
                _ => "mp3",
            };
        }
        let (mut output, usage) = ready(bytes, codec, format, tokens);
        if self.kind == Deepgram {
            if let Output::Ready(response) = &mut output {
                response.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
                if format == "mp3" { response.headers_mut().insert("content-type", HeaderValue::from_static("audio/mpeg")); }
            }
        }
        Ok((output, usage))
    }
}
fn ready(bytes: Vec<u8>, codec: &str, format: &str, tokens: Value) -> (Output, Value) {
    let cors = [("access-control-allow-origin", "*")];
    let response = if format == "json" {
        (cors, Json(json!({"audio":encode(&bytes),"format":codec}))).into_response()
    } else {
        let content = format!("audio/{codec}");
        let length = bytes.len().to_string();
        let headers = [("content-type", content), ("content-length", length)];
        (cors, headers, bytes).into_response()
    };
    (Output::Ready(response), tokens)
}

// Accept the application alias only for complete PCM or IEEE float WAVE files.
fn validate_wave(bytes: &[u8]) -> Result<(), Failure> {
    let [b'R', b'I', b'F', b'F', a, b, c, d, b'W', b'A', b'V', b'E', rest @ ..] = bytes else {
        return Err(invalid());
    };
    if u32::from_le_bytes([*a, *b, *c, *d]) as usize != bytes.len() - 8 {
        return Err(invalid());
    }
    let mut chunks = rest;
    let mut frame = None;
    let mut has_data = false;
    while !chunks.is_empty() {
        let (header, body) = chunks.split_at_checked(8).ok_or_else(invalid)?;
        let size = u32::from_le_bytes(header[4..].try_into().map_err(|_| invalid())?) as usize;
        let (chunk, next) = body.split_at_checked(size).ok_or_else(invalid)?;
        chunks = next.get(size % 2..).ok_or_else(invalid)?;
        match &header[..4] {
            b"fmt " => {
                if frame.is_some() || !(size == 16 || size == 18 && chunk[16..] == [0, 0]) {
                    return Err(invalid());
                }
                let word = |i: usize| u16::from_le_bytes([chunk[i], chunk[i + 1]]);
                let rate = u32::from_le_bytes(chunk[4..8].try_into().map_err(|_| invalid())?);
                let per_sec = u32::from_le_bytes(chunk[8..12].try_into().map_err(|_| invalid())?);
                let (channels, align, bits) = (word(2), word(12), word(14));
                if !matches!((word(0), bits), (1, 8 | 16 | 24 | 32) | (3, 32 | 64))
                    || align == 0 || rate == 0
                    || channels.checked_mul(bits / 8) != Some(align)
                    || rate.checked_mul(u32::from(align)) != Some(per_sec)
                {
                    return Err(invalid());
                }
                frame = Some(usize::from(align));
            }
            b"data" => {
                if has_data || size == 0 || size % frame.ok_or_else(invalid)? != 0 {
                    return Err(invalid());
                }
                has_data = true;
            }
            _ => (),
        }
    }
    has_data.then_some(()).ok_or_else(invalid)
}

fn audio_mime(mime: &str) -> bool {
    mime.strip_prefix("audio/").is_some_and(|kind| {
        !kind.is_empty()
            && kind
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".+-_".contains(&c))
            && !matches!(kind, "x-mpegurl" | "mpegurl" | "x-scpls")
    }) || matches!(
        mime,
        "application/octet-stream" | "application/ogg" | "binary/octet-stream"
    )
}

pub(super) async fn eleven_quota(response: reqwest::Response, deadline: Instant) -> bool {
    const MAX_ERROR_REPLY: usize = 16 * 1024;
    const ERROR_BUDGET: Duration = Duration::from_secs(1);
    let until = deadline.min(Instant::now() + ERROR_BUDGET);
    let Ok(Ok(raw)) = tokio::time::timeout_at(until, bounded_body(response, MAX_ERROR_REPLY)).await
    else {
        return false;
    };
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return false;
    };
    body["detail"]["message"].as_str().is_some_and(|message| {
        let text = message.to_ascii_lowercase();
        text.contains("quota exceeded") || text.contains("exceeded your current quota")
    })
}

pub(super) async fn bounded_body(
    mut res: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, Failure> {
    if res.content_length().is_some_and(|n| n > limit as u64) {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| invalid())? {
        if chunk.len() > limit - bytes.len() {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn gemini_wav(raw: &Value, voice: &str, model: &str) -> Result<Vec<u8>, Failure> {
    const RATE: u32 = 24000;
    const HEADER: usize = 44;
    let candidate = &raw["candidates"][0];
    let parts = candidate["content"]["parts"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut wav = vec![0; HEADER];
    for part in parts {
        let inline = &part["inlineData"];
        let Some(data) = inline["data"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(mime) = inline["mimeType"].as_str() {
            let mut fields = mime.split(';').map(str::trim);
            if !fields.next().is_some_and(|s| {
                s.eq_ignore_ascii_case("audio/L16") || s.eq_ignore_ascii_case("audio/pcm")
            }) || fields.any(|s| {
                s.strip_prefix("rate=")
                    .is_some_and(|v| v.parse::<u32>() != Ok(RATE))
                    || s.strip_prefix("channels=").is_some_and(|v| v != "1")
            }) {
                return Err(invalid());
            }
        }
        wav.extend(decode(data)?);
        // Non-streaming Gemini TTS uses only the first non-empty inline payload.
        break;
    }
    if wav.len() == HEADER {
        let reason = candidate["finishReason"].as_str().filter(|s| !s.is_empty())
            .or_else(|| raw["promptFeedback"]["blockReason"].as_str())
            .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
            .unwrap_or("unknown");
        let voice = if voice.len() <= 64 && voice.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)) {
            voice
        } else { "unknown" };
        return Err(Failure(502, format!(
            "Gemini TTS returned no audio (finishReason: {reason}, voice: {voice}, model: {model})"
        )));
    }
    if wav.len() % 2 != 0 || wav.len() > MAX_AUDIO {
        return Err(invalid());
    }
    let size = (wav.len() - HEADER) as u32;
    // Mono signed PCM16 at 24 kHz.
    wav[..4].copy_from_slice(b"RIFF");
    wav[4..8].copy_from_slice(&(36 + size).to_le_bytes());
    wav[8..24].copy_from_slice(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav[24..28].copy_from_slice(&RATE.to_le_bytes());
    wav[28..32].copy_from_slice(&(RATE * 2).to_le_bytes());
    wav[32..40].copy_from_slice(b"\x02\0\x10\0data");
    wav[40..44].copy_from_slice(&size.to_le_bytes());
    Ok(wav)
}

const GOOGLE_RPC: &str = "jQ1olc";
async fn google_request(
    http: &reqwest::Client,
    mut url: Url,
    text: &str,
    lang: &str,
) -> Result<reqwest::RequestBuilder, SpeechError> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(101000);
    const PAGE_LIMIT: usize = 8 * 1024 * 1024;
    let page = http
        .get(url.clone())
        .header("user-agent", "Mozilla/5.0")
        .send()
        .await
        .map_err(send_error)?;
    if !page.status().is_success() {
        return Err(unavailable().into());
    }
    let html = bounded_body(page, PAGE_LIMIT).await?;
    let html = std::str::from_utf8(&html).map_err(|_| invalid())?;
    let field = |prefix: &str| {
        html.split_once(prefix)
            .and_then(|(_, s)| s.split_once('"'))
            .map(|(v, _)| v)
            .filter(|v| !v.is_empty() && v.len() <= 1024)
            .ok_or_else(invalid)
    };
    // Both requests stay on the same guarded origin; session fields never leave this request.
    let referer = url.as_str().to_owned();
    url.set_path("/_/TranslateWebserverUi/data/batchexecute");
    url.query_pairs_mut().extend_pairs([
        ("rpcids", GOOGLE_RPC),
        ("f.sid", field("\"FdrFJe\":\"")?),
        ("bl", field("\"cfb2h\":\"")?),
        ("hl", lang),
        ("soc-app", "1"),
        ("soc-platform", "1"),
        ("soc-device", "1"),
        (
            "_reqid",
            &NEXT.fetch_add(100000, Ordering::Relaxed).to_string(),
        ),
        ("rt", "c"),
    ]);
    let clean = text
        .replace(|c: char| "@^*()\\/-_+=><\"'“”【】".contains(c), " ")
        .replace(", ", ". ");
    let payload = json!([clean, lang, null, "undefined", [0]]);
    let body = json!([[[GOOGLE_RPC, payload.to_string(), null, "generic"]]]);
    Ok(http
        .post(url)
        .header("referer", referer)
        .form(&[("f.req", body.to_string())]))
}
fn google_audio(bytes: &[u8]) -> Result<Vec<u8>, Failure> {
    for line in bytes
        .split(|b| *b == b'\n')
        .filter(|line| line.starts_with(b"[["))
    {
        let rows: Value = serde_json::from_slice(line).map_err(|_| invalid())?;
        for row in rows.as_array().ok_or_else(invalid)? {
            if row[1] != GOOGLE_RPC {
                continue;
            }
            let result: Value = serde_json::from_str(row[2].as_str().ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            return decode(
                result[0]
                    .as_str()
                    .filter(|s| s.len() >= 100)
                    .ok_or_else(invalid)?,
            );
        }
    }
    Err(invalid())
}
