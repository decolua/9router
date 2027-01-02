use super::{NetworkPolicy, TransportError, lookup};
use crate::open_sse::{
    lib::client,
    translator::{RequestFormat, RequestOptions, response::{FromClaude, gemini, responses}, translate_request_between},
};
use TransportError::*;
use reqwest::{
    Client, RequestBuilder, Response, StatusCode, Url,
    header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue},
};
use ring::digest::{Context, SHA256};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::time::timeout;

pub(super) const ID: &str = "zed";
const LIMIT: Duration = Duration::from_secs(60);
const MAX_METADATA: usize = 4 * 1024 * 1024;
const MAX_LINE: usize = 32 * 1024 * 1024;

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

fn identifier(v: &Value) -> Option<String> {
    text(v)
        .or_else(|| text(&v[0]))
        .or_else(|| text(&v["id"]))
        .map(str::to_owned)
        .or_else(|| v.as_u64().map(|n| n.to_string()))
}

fn secret(s: &str) -> Result<HeaderValue, TransportError> {
    let mut value = HeaderValue::from_str(s).map_err(|_| InvalidRequest)?;
    value.set_sensitive(true);
    Ok(value)
}

async fn send(request: RequestBuilder) -> Result<Response, TransportError> {
    #[cfg(test)]
    if crate::sse::replay::active() {
        return Ok(crate::sse::replay::respond(request.build().unwrap()));
    }
    let response = timeout(LIMIT, request.send())
        .await
        .map_err(|_| Timeout)?
        .map_err(|e| {
            if e.is_connect() {
                Connection
            } else if e.is_builder() {
                InvalidRequest
            } else {
                DeliveryUnknown
            }
        })?;
    if response.status().is_redirection() {
        return Err(Redirect);
    }
    Ok(response)
}

enum SessionError {
    Transport(TransportError),
    Rejected(StatusCode),
}

impl From<TransportError> for SessionError {
    fn from(error: TransportError) -> Self {
        Self::Transport(error)
    }
}

impl SessionError {
    fn into_result(self) -> Result<Response, TransportError> {
        match self {
            Self::Transport(error) => Err(error),
            Self::Rejected(status) => {
                // Keep the account fallback signal without forwarding private metadata.
                let mut response = http::Response::new(reqwest::Body::from("{}"));
                *response.status_mut() = status;
                Ok(Response::from(response))
            }
        }
    }
}

async fn metadata(mut response: Response) -> Result<Value, SessionError> {
    if response.status().is_client_error() || response.status().is_server_error() {
        return Err(SessionError::Rejected(response.status()));
    }
    if !response.status().is_success() {
        return Err(Connection.into());
    }
    timeout(LIMIT, async {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Connection)? {
            if chunk.len() > MAX_METADATA - bytes.len() {
                return Err(Connection);
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| Connection)
    })
    .await
    .map_err(|_| Timeout)?
    .map_err(SessionError::from)
}

const MODEL_TTL: Duration = Duration::from_secs(60 * 60);
const MAX_ACCOUNTS: usize = 32;
const MAX_MODELS: usize = 1024;

type Fingerprint = [u8; 32];
type CatalogSlot = Arc<tokio::sync::Mutex<Option<Catalog>>>;
static CATALOGS: Mutex<Vec<(Fingerprint, CatalogSlot)>> = Mutex::new(Vec::new());

struct Catalog {
    loaded: Instant,
    providers: HashMap<Fingerprint, &'static str>,
}

fn fingerprint(parts: &[&[u8]]) -> Fingerprint {
    let mut hash = Context::new(&SHA256);
    for part in parts {
        hash.update(&part.len().to_be_bytes());
        hash.update(part);
    }
    hash.finish().as_ref().try_into().expect("SHA-256 length")
}

fn catalog_slot(key: Fingerprint) -> CatalogSlot {
    let mut slots = CATALOGS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(index) = slots.iter().position(|(id, _)| *id == key) {
        let entry = slots.remove(index);
        let slot = entry.1.clone();
        slots.push(entry);
        return slot;
    }
    if slots.len() == MAX_ACCOUNTS {
        slots.remove(0);
    }
    let slot = CatalogSlot::default();
    slots.push((key, slot.clone()));
    slot
}

struct Session {
    http: Client,
    endpoint: Url,
    user: HeaderMap,
    org: String,
    bearer: HeaderValue,
}

impl Session {
    async fn connect(account: &Value, policy: &NetworkPolicy<'_>) -> Result<Self, SessionError> {
        let data = &account["providerSpecificData"];
        let uid = identifier(&data["userId"])
            .or_else(|| identifier(&account["userId"]))
            .ok_or(InvalidRequest)?;
        let token = text(&account["accessToken"])
            .or_else(|| text(&account["apiKey"]))
            .ok_or(InvalidRequest)?;
        if uid.contains(char::is_whitespace) || token.contains(char::is_whitespace) {
            return Err(InvalidRequest.into());
        }
        let mut user = HeaderMap::new();
        user.insert(ACCEPT, HeaderValue::from_static("application/json"));
        user.insert(AUTHORIZATION, secret(&format!("{uid} {token}"))?);
        if let Some(id) = text(&data["systemId"]).or_else(|| text(&account["systemId"])) {
            user.insert("x-zed-system-id", secret(id)?);
        }
        let endpoint = Url::parse(lookup(ID).ok_or(UnsupportedProvider)?.endpoint)
            .map_err(|_| InvalidDestination)?;
        #[cfg(test)]
        crate::sse::replay::check_target(&endpoint, policy);
        let http = timeout(LIMIT, client(&endpoint, policy, true))
            .await
            .map_err(|_| Timeout)??;
        let org = if let Some(org) = identifier(&data["organizationId"])
            .or_else(|| identifier(&data["defaultOrganizationId"]))
        {
            org
        } else {
            let url = endpoint
                .join("/client/users/me")
                .map_err(|_| InvalidDestination)?;
            let me = metadata(send(http.get(url).headers(user.clone())).await?).await?;
            identifier(&me["default_organization_id"])
                .or_else(|| identifier(&me["defaultOrganizationId"]))
                .or_else(|| {
                    let rows = me["organizations"].as_array()?;
                    let org = rows
                        .iter()
                        .find(|o| o["is_personal"] == true)
                        .or_else(|| rows.first())?;
                    identifier(&org["id"])
                })
                .ok_or(InvalidRequest)?
        };
        let bearer = Self::issue(&http, &endpoint, &user, &org).await?;
        Ok(Self {
            http,
            endpoint,
            user,
            org,
            bearer,
        })
    }

    async fn issue(
        http: &Client,
        endpoint: &Url,
        user: &HeaderMap,
        org: &str,
    ) -> Result<HeaderValue, SessionError> {
        let url = endpoint
            .join("/client/llm_tokens")
            .map_err(|_| InvalidDestination)?;
        let request = http
            .post(url)
            .headers(user.clone())
            .json(&json!({"organization_id":org}));
        let grant = metadata(send(request).await?).await?;
        let token = &grant["token"];
        let value = text(token)
            .or_else(|| text(&token[0]))
            .or_else(|| text(&token["value"]))
            .filter(|v| !v.contains(char::is_whitespace))
            .ok_or(Connection)?;
        secret(&format!("Bearer {value}")).map_err(SessionError::from)
    }

    async fn fetch(&mut self, request: RequestBuilder) -> Result<Response, SessionError> {
        let first = request.try_clone().ok_or(InvalidRequest)?;
        let response = send(first.header(AUTHORIZATION, self.bearer.clone())).await?;
        if response.status() != StatusCode::UNAUTHORIZED
            && !response.headers().contains_key("x-zed-expired-token")
            && !response.headers().contains_key("x-zed-outdated-token")
        {
            return Ok(response);
        }
        drop(response);
        self.bearer = Self::issue(&self.http, &self.endpoint, &self.user, &self.org).await?;
        send(request.header(AUTHORIZATION, self.bearer.clone())).await.map_err(SessionError::from)
    }

    async fn catalog(&mut self, model: &str) -> Option<&'static str> {
        let key = fingerprint(&[
            self.user[AUTHORIZATION].as_bytes(),
            self.org.as_bytes(),
            self.user
                .get("x-zed-system-id")
                .map_or(&[][..], HeaderValue::as_bytes),
        ]);
        let slot = catalog_slot(key);
        let mut cached = slot.lock().await;
        let wanted = fingerprint(&[model.as_bytes()]);
        let mut attempts = 2;
        if let Some(entry) = cached.as_ref().filter(|e| e.loaded.elapsed() < MODEL_TTL) {
            if let Some(provider) = entry.providers.get(&wanted) {
                return Some(*provider);
            }
            attempts = 1;
        }
        let url = self.endpoint.join("/models").ok()?;
        for _ in 0..attempts {
            let request = self
                .http
                .get(url.clone())
                .header(ACCEPT, "application/json")
                .header("x-zed-client-supports-x-ai", "true");
            let data = metadata(self.fetch(request).await.ok()?).await.ok()?;
            let rows = data["models"].as_array()?;
            let mut providers = HashMap::new();
            let mut found = None;
            let mut cacheable = !rows.is_empty()
                && rows.len() <= MAX_MODELS
                && data["error"].is_null()
                && data["errors"].is_null();
            for row in rows {
                let Some(id) = identifier(&row["id"]) else {
                    cacheable = false;
                    continue;
                };
                if !cacheable && id != model {
                    continue;
                }
                let raw = text(&row["provider"]).map(str::to_ascii_lowercase);
                let provider = route(raw.as_deref(), &id).0;
                if id == model {
                    found = Some(provider);
                }
                if cacheable {
                    providers.insert(fingerprint(&[id.as_bytes()]), provider);
                }
            }
            if cacheable {
                *cached = Some(Catalog {
                    loaded: Instant::now(),
                    providers,
                });
            }
            if found.is_some() {
                return found;
            }
        }
        None
    }
}

fn route(raw: Option<&str>, model: &str) -> (&'static str, RequestFormat) {
    use RequestFormat::*;
    let name = model.to_ascii_lowercase();
    match raw {
        Some("anthropic") => ("anthropic", Claude),
        Some("google" | "gemini") => ("google", Gemini),
        Some("xai" | "x_ai" | "x-ai") => ("x_ai", OpenAi),
        Some("openai" | "open_ai") => ("open_ai", Responses),
        _ if name.contains("claude") => ("anthropic", Claude),
        _ if name.contains("gemini") => ("google", Gemini),
        _ if name.contains("grok") || name.contains("xai") => ("x_ai", OpenAi),
        _ => ("open_ai", Responses),
    }
}

pub(super) async fn execute(
    model: &str,
    mut body: Value,
    stream: bool,
    account: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    use RequestFormat::*;
    if !body.is_object() || model.is_empty() {
        return Err(InvalidRequest);
    }
    let mut session = match Session::connect(account, policy).await {
        Ok(session) => session,
        Err(error) => return error.into_result(),
    };
    let (provider, target) = route(session.catalog(model).await, model);
    let mut payload = json!({"model":model,"provider":provider});
    if let Some(thread) = text(&body["thread_id"]).or_else(|| text(&account["_clientSessionId"])) {
        payload["thread_id"] = thread.into();
    }
    if let Some(prompt) = body.get("prompt_id") {
        payload["prompt_id"] = prompt.clone();
    }
    let decoder = match target {
        Claude => ProviderStream::Claude(FromClaude::default()),
        Gemini => ProviderStream::Gemini(gemini::Incoming::default()),
        Responses => ProviderStream::Responses(responses::Incoming::default()),
        OpenAi => ProviderStream::Xai,
    };
    if target == OpenAi {
        body["model"] = model.into();
        body["stream"] = stream.into();
    } else {
        body = translate_request_between(
            OpenAi,
            target,
            body,
            model,
            true,
            RequestOptions {
                provider: ID,
                ..Default::default()
            },
        );
        let fields = body.as_object_mut().ok_or(InvalidRequest)?;
        if target == Gemini {
            fields.remove("safetySettings");
        }
    }
    payload["provider_request"] = body;
    let request = session
        .http
        .post(session.endpoint.clone())
        .header(ACCEPT, "application/x-ndjson, text/event-stream, */*")
        .header("user-agent", "9router/zed")
        .header("x-zed-version", "0.200.0")
        .header("x-zed-client-supports-status-messages", "true")
        .header(
            "x-zed-client-supports-stream-ended-request-completion-status",
            "true",
        )
        .json(&payload);
    drop(payload);
    let response = match session.fetch(request).await {
        Ok(response) => response,
        Err(error) => return error.into_result(),
    };
    if !response.status().is_success() {
        return Ok(response);
    }
    wrap(response, decoder, model.to_owned())
}

// Zed owns the outer stream; provider finishes must not discard later status or usage.
enum ProviderStream {
    Claude(FromClaude),
    Gemini(gemini::Incoming),
    Responses(responses::Incoming),
    Xai,
    Done,
}

impl ProviderStream {
    fn is_done(&self) -> bool {
        matches!(self, Self::Done)
    }

    fn finish(&mut self) -> String {
        let last = match std::mem::replace(self, Self::Done) {
            Self::Responses(mut state) => state.finish(),
            Self::Gemini(mut state) => state.finish(),
            Self::Claude(_) | Self::Xai => None,
            Self::Done => return String::new(),
        };
        let mut out = String::new();
        if let Some(chunk) = last {
            out.push_str(&format!("data: {chunk}\n\n"));
        }
        out.push_str("data: [DONE]\n\n");
        out
    }

    fn fail(&mut self, model: &str, failure: &Value) -> String {
        // Only relay known public reasons, never arbitrary upstream diagnostics.
        let reason = [&failure["message"], &failure["error"], &failure["error"]["code"], &failure["code"]]
            .into_iter().filter_map(text).find(|s| matches!(*s,
                "trial_blocked" | "rate_limit_exceeded" | "insufficient_quota" | "overloaded_error"
                | "invalid_request_error" | "rate limit exceeded" | "quota exceeded" | "timeout"
            )).unwrap_or("request failed");
        let now = crate::open_sse::utils::now_ms();
        let chunk = json!({"id":format!("chatcmpl-zed-error-{now}"),"object":"chat.completion.chunk",
            "created":now / 1000,"model":model,"choices":[{"index":0,
            "delta":{"content":format!("[Zed error] {reason}")},"finish_reason":"stop"}]});
        *self = Self::Done;
        format!("data: {chunk}\n\ndata: [DONE]\n\n")
    }

    fn push(&mut self, mut event: Value, model: &str) -> String {
        let chunks = match self {
            Self::Claude(state) => state.push(event),
            Self::Gemini(state) => state.push(event),
            Self::Responses(state) => {
                if event["data"].is_object() {
                    let mut data = event["data"].take();
                    if let Some(kind) = text(&event["type"]).or_else(|| text(&event["event"])) {
                        data["type"] = kind.into();
                    }
                    event = data;
                } else if event["type"].is_null() && event["event"].is_string() {
                    event["type"] = event["event"].clone();
                }
                state.push(event).into_iter().collect()
            }
            Self::Xai => match event {
                Value::Array(items) => items,
                item => vec![item],
            },
            Self::Done => return String::new(),
        };
        let mut out = String::new();
        for chunk in chunks.into_iter().filter(Value::is_object) {
            if !chunk["error"].is_null() {
                out.push_str(&self.fail(model, &chunk["error"]));
                break;
            }
            out.push_str(&format!("data: {chunk}\n\n"));
        }
        out
    }
}

fn line(bytes: &[u8], decoder: &mut ProviderStream, model: &str) -> String {
    let raw = String::from_utf8_lossy(bytes);
    let raw = raw.trim();
    let data = raw.strip_prefix("data:").unwrap_or(raw).trim();
    if data == "[DONE]" {
        return decoder.finish();
    }
    let Ok(mut frame) = serde_json::from_str::<Value>(data) else {
        return String::new();
    };
    if let Some(event) = frame.get_mut("event") {
        frame = event.take();
    } else if let Some(status) = frame.get("status") {
        let kind = status.as_str().or_else(|| text(&status["type"]));
        if let Some(failed) = status.get("failed").filter(|v| {
            v.is_object() || v.is_array() || v.is_null() || **v == true
                || text(v).is_some() || v.as_f64().is_some_and(|n| n != 0.0)
        }) {
            return decoder.fail(model, failed);
        }
        if kind == Some("failed") {
            return decoder.fail(model, status);
        }
        if kind == Some("stream_ended") || status.get("stream_ended")
            .is_some_and(|v| v.is_object() || v.is_null() || v.is_array())
        {
            return decoder.finish();
        }
        return String::new();
    }
    if !frame.is_object() && !frame.is_array() {
        return String::new();
    }
    decoder.push(frame, model)
}

fn wrap(
    mut response: Response,
    mut decoder: ProviderStream,
    model: String,
) -> Result<Response, TransportError> {
    let status = response.status();
    let output = async_stream::try_stream! {
        let mut pending = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| DeliveryUnknown)? {
            for part in chunk.split_inclusive(|b| *b == b'\n') {
                if part.len() > MAX_LINE - pending.len() {
                    Err(DeliveryUnknown)?;
                }
                pending.extend_from_slice(part);
                if part.last() != Some(&b'\n') {
                    continue;
                }
                let out = line(&pending, &mut decoder, &model);
                pending.clear();
                if !out.is_empty() {
                    yield bytes::Bytes::from(out);
                }
                if decoder.is_done() {
                    return;
                }
            }
        }
        let mut out = line(&pending, &mut decoder, &model);
        out.push_str(&decoder.finish());
        if !out.is_empty() {
            yield bytes::Bytes::from(out);
        }
    };
    fn typed(
        s: impl futures_util::Stream<Item = Result<bytes::Bytes, TransportError>> + Send + 'static,
    ) -> reqwest::Body {
        reqwest::Body::wrap_stream(s)
    }
    http::Response::builder()
        .status(status)
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .body(typed(output))
        .map(Response::from)
        .map_err(|_| InvalidRequest)
}
