#[path = "../mod.rs"]
mod counts;
use counts::safe_count;
use base64::{Engine, engine::general_purpose::STANDARD};
use super::Failure;
use crate::open_sse::{
    executors::{NetworkPolicy, TransportError},
    lib::provider_request,
    providers,
};
use reqwest::{
    Url,
    header::{AUTHORIZATION, HeaderMap, HeaderValue},
};
use serde_json::{Value, json};
use std::time::Duration;

const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(60);

const OLLAMA: &str = "ollama-local";
const OLLAMA_ORIGIN: &str = "http://localhost:11434";
const SELF_HOSTED: &str = "selfhosted-embedding";
const OPENAI_COMPATIBLE: &str = "openai-compatible-";
const CUSTOM_EMBEDDING: &str = "custom-embedding-";
const VOYAGE_MAX_INPUTS: usize = 1000;
const VOYAGE_DEFAULT_DIMENSION: u64 = 1024;
const VOYAGE_DIMENSIONS: &[u64] = &[256, 512, VOYAGE_DEFAULT_DIMENSION, 2048];
const OPENAI_ORIGIN: &str = "https://api.openai.com/v1";

pub(super) struct Request<'a> {
    provider: &'a str,
    model: &'a str,
    url: Option<Url>,
    payload: Value,
    count: usize,
    dimensions: Option<u64>,
    requested_base64: bool,
}
pub(super) enum Error {
    Stop(Failure),
    Unauthorized(Failure),
    Retry(Failure),
}
fn invalid() -> Failure {
    Failure(400, "Invalid embedding request".into())
}
fn bad_response() -> Error {
    Error::Stop(Failure(502, "Invalid embedding response".into()))
}

// Match JS truthiness: false, 0, "", and null in an `error` field mean no error.
fn has_error(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(reported) => *reported,
        Value::Number(number) => !number.as_f64().is_some_and(|n| n == 0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

// Gemini applies String() to each batch entry, including nested token arrays.
fn gemini_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => items.iter()
            .map(|item| if item.is_null() { String::new() } else { gemini_text(item) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Number(n) if n.is_f64() => n.as_f64().unwrap_or_default().to_string(),
        other => other.to_string(),
    }
}

fn dimension(value: &Value) -> Option<u64> {
    let n = match value {
        Value::String(s) => {
            let s = s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
            safe_count(&Value::from(s.parse::<f64>().ok()?))?
        }
        Value::Array(_) => return dimension(&Value::String(gemini_text(value))),
        Value::Bool(true) => 1,
        _ => safe_count(value)?,
    };
    (n > 0).then_some(n)
}

pub(super) fn prepare<'a>(
    provider: &'a str,
    model: &'a str,
    body: &Value,
) -> Result<Request<'a>, Failure> {
    let gemini = matches!(provider, "gemini" | "google_ai_studio");
    let input = &body["input"];
    let token_ids = |items: &[Value]| -> Result<Value, Failure> {
        if items.is_empty() {
            return Err(invalid());
        }
        items.iter().map(|v| {
            safe_count(v).and_then(|n| u32::try_from(n).ok()).map(Value::from).ok_or_else(invalid)
        }).collect::<Result<Vec<_>, _>>().map(Value::Array)
    };
    if provider == "voyage-ai" && input.as_array().is_some_and(|items| items.is_empty()
        || items.len() > VOYAGE_MAX_INPUTS || !items.iter().all(Value::is_string)) {
        return Err(Failure(400, format!("Voyage input must contain 1 to {VOYAGE_MAX_INPUTS} strings")));
    }
    let normalized;
    let (input, count) = match input {
        Value::Null => return Err(Failure(400, "Missing required field: input".into())),
        Value::String(s) if !s.is_empty() => (input, 1),
        // JS forwards an empty array to the provider as zero inputs; keep that contract.
        Value::Array(items) if items.is_empty() => (input, 0),
        // Gemini stringifies every entry, including numbers and nested arrays.
        Value::Array(items) if gemini => (input, items.len()),
        // A flat token sequence is one OpenAI input.
        Value::Array(items) if items.iter().all(Value::is_number) => {
            normalized = token_ids(items)?;
            (&normalized, 1)
        }
        Value::Array(items) if items.iter().all(Value::is_array) => {
            normalized = Value::Array(items.iter().map(|v| {
                token_ids(v.as_array().ok_or_else(invalid)?)
            }).collect::<Result<_, _>>()?);
            (&normalized, items.len())
        }
        Value::Array(items) if items.iter().all(Value::is_string) => (input, items.len()),
        _ => return Err(Failure(400, "input must be a string or array of strings".into())),
    };
    let unsupported = || Failure(400, format!("Provider '{provider}' does not support embeddings."));
    let provider = if gemini { "gemini" } else { provider };
    let id = if gemini {
        model.strip_prefix("models/").unwrap_or(model)
    } else {
        model
    };
    let upstream = providers::upstream_name(provider, id);
    let id = upstream.as_ref();
    let models = providers::models(provider).unwrap_or_default();
    let known = models.iter().find(|m| m.id == id && m.kind == "embedding");
    if known.is_none() && models.iter().any(|m| m.id == id) {
        return Err(invalid());
    }
    // JS ignores an unusable dimensions value instead of rejecting the request.
    let dimensions = dimension(&body["dimensions"]);
    let (endpoint, payload) = if gemini {
        let entry = providers::lookup(provider).ok_or_else(unsupported)?;
        if id.is_empty()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err(invalid());
        }
        let make = |input: &Value| {
            let text = gemini_text(input);
            let mut item =
                json!({"model":format!("models/{id}"),"content":{"parts":[{"text":text}]}});
            if let Some(dim) = dimensions {
                item["outputDimensionality"] = dim.into()
            }
            item
        };
        let (op, payload) = match input.as_array() {
            Some(batch) => (
                "batchEmbedContents",
                json!({"requests":batch.iter().map(make).collect::<Vec<_>>()}),
            ),
            None => ("embedContent", make(input)),
        };
        (Some(format!("{}/{id}:{op}", entry.endpoint)), payload)
    } else {
        let endpoint = match provider {
            "openai" => "https://api.openai.com/v1/embeddings",
            "openrouter" => "https://openrouter.ai/api/v1/embeddings",
            "mistral" => "https://api.mistral.ai/v1/embeddings",
            "voyage-ai" => "https://api.voyageai.com/v1/embeddings",
            "fireworks" => "https://api.fireworks.ai/inference/v1/embeddings",
            "together" => "https://api.together.xyz/v1/embeddings",
            "nebius" => "https://api.tokenfactory.nebius.com/v1/embeddings",
            "nvidia" => "https://integrate.api.nvidia.com/v1/embeddings",
            "jina-ai" => "https://api.jina.ai/v1/embeddings",
            "vercel-ai-gateway" => "https://ai-gateway.vercel.sh/v1/embeddings",
            "github" => "https://api.githubcopilot.com/embeddings",
            OLLAMA | SELF_HOSTED => "",
            id if id.starts_with(OPENAI_COMPATIBLE) || id.starts_with(CUSTOM_EMBEDDING) => "",
            _ => return Err(unsupported()),
        };
        let encoding = match &body["encoding_format"] {
            Value::Null | Value::Bool(false) => "float",
            Value::Number(n) if n.as_f64() == Some(0.0) => "float",
            Value::String(s) if s.is_empty() || s == "float" => "float",
            Value::String(s) if s == "base64" => "base64",
            _ => return Err(invalid()),
        };
        let mut payload = json!({"model":id,"input":input});
        if provider == "voyage-ai" {
            if !body["encoding_format"].is_null() && !matches!(body["encoding_format"].as_str(), Some("float" | "base64")) {
                return Err(Failure(400, "Voyage encoding_format must be float or base64".into()));
            }
            if encoding == "base64" { payload["encoding_format"] = encoding.into(); }
            if !body["input_type"].is_null() {
                let kind = body["input_type"].as_str().unwrap_or_default().trim().to_ascii_lowercase();
                if !matches!(kind.as_str(), "query" | "document") {
                    return Err(Failure(400, "Voyage input_type must be query or document".into()));
                }
                payload["input_type"] = kind.into();
            }
            let size = &body["dimensions"];
            if !size.is_null() && size != "" {
                let unsupported = || Failure(400, "Unsupported dimensions for this Voyage model".into());
                let dim = dimensions.filter(|n| (size.is_string() || size.is_number()) && VOYAGE_DIMENSIONS.contains(n)).ok_or_else(unsupported)?;
                if known.ok_or_else(unsupported)?.options.dimensions.is_some() {
                    payload["output_dimension"] = dim.into();
                } else if dim != VOYAGE_DEFAULT_DIMENSION { return Err(unsupported()); }
            }
        } else {
            payload["encoding_format"] = encoding.into();
            if let Some(dim) = dimensions { payload["dimensions"] = dim.into(); }
        }
        if provider != "voyage-ai" && known.is_some_and(|m| m.options.params.contains(&"input_type")) {
            let input_type = body["input_type"].as_str().unwrap_or_default();
            // ECMAScript trim includes BOM but excludes NEXT LINE.
            let input_type = input_type.trim_matches(|c: char| {
                c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
            });
            payload["input_type"] = if input_type.eq_ignore_ascii_case("passage") {
                "passage"
            } else {
                "query"
            }
            .into();
        }
        ((!endpoint.is_empty()).then(|| endpoint.to_owned()), payload)
    };
    Ok(Request {
        provider,
        model,
        url: endpoint
            .as_deref()
            .map(Url::parse)
            .transpose()
            .map_err(|_| unsupported())?,
        payload,
        count,
        dimensions,
        requested_base64: body["encoding_format"] == "base64",
    })
}

impl Request<'_> {
    fn destination(&self, extra: &Value) -> Result<Url, Error> {
        if let Some(url) = &self.url {
            return Ok(url.clone());
        }
        let invalid = || Error::Stop(Failure(400, "Invalid embedding baseUrl".into()));
        let base = match &extra["baseUrl"] {
            Value::String(s) if self.provider != OLLAMA && !s.is_empty() && s.trim().is_empty() => return Err(invalid()),
            Value::String(s) => s.trim(),
            Value::Null => "",
            _ => return Err(invalid()),
        };
        let base = match (self.provider, base) {
            (OLLAMA, "") => OLLAMA_ORIGIN,
            (SELF_HOSTED, "") => {
                return Err(Error::Stop(Failure(
                    400,
                    "Self-hosted Embedding needs a connection baseUrl".into(),
                )));
            }
            // Compatible nodes default to OpenAI when the node carries no baseUrl, as JS does.
            (p, "") if p.starts_with(OPENAI_COMPATIBLE) => OPENAI_ORIGIN,
            (p, "") if p.starts_with(CUSTOM_EMBEDDING) => OPENAI_ORIGIN,
            (_, "") => return Err(invalid()),
            _ => base,
        };
        if base.contains('\\') || base.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(invalid());
        }
        let mut url = Url::parse(base).map_err(|_| invalid())?;
        let local = self.provider == OLLAMA && url.origin().ascii_serialization() == OLLAMA_ORIGIN;
        if url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || (!local
                && (url.scheme() != "https" || !crate::open_sse::lib::public_proxy_host(&url)))
        {
            return Err(invalid());
        }
        let path = url.path().trim_end_matches('/');
        let path = if self.provider == OLLAMA {
            let path = path.strip_suffix("/v1/embeddings").unwrap_or(path);
            format!("{}/v1/embeddings", path.strip_suffix("/v1").unwrap_or(path))
        } else {
            format!(
                "{}/embeddings",
                path.strip_suffix("/embeddings").unwrap_or(path)
            )
        };
        url.set_path(&path);
        Ok(url)
    }

    fn headers(&self, account: &Value) -> Result<HeaderMap, Error> {
        let mut h = HeaderMap::new();
        let choices = if self.provider == OLLAMA {
            if account["apiKey"].is_null() || account["apiKey"] == "" {
                return Ok(h);
            }
            [&account["apiKey"], &Value::Null, &Value::Null]
        } else if self.provider == "github" {
            h.insert(
                "copilot-integration-id",
                HeaderValue::from_static("vscode-chat"),
            );
            h.insert("editor-version", HeaderValue::from_static("vscode/1.110.0"));
            h.insert(
                "editor-plugin-version",
                HeaderValue::from_static("copilot-chat/0.38.0"),
            );
            h.insert(
                "user-agent",
                HeaderValue::from_static("GitHubCopilotChat/0.38.0"),
            );
            h.insert(
                "x-github-api-version",
                HeaderValue::from_static("2025-04-01"),
            );
            [
                &account["copilotToken"],
                &account["providerSpecificData"]["copilotToken"],
                &account["accessToken"],
            ]
        } else {
            [&account["apiKey"], &account["accessToken"], &Value::Null]
        };
        if self.provider == "openrouter" {
            h.insert(
                "http-referer",
                HeaderValue::from_static("https://endpoint-proxy.local"),
            );
            h.insert("x-title", HeaderValue::from_static("Endpoint Proxy"));
        }
        let missing = || Error::Retry(Failure(401, "Invalid provider credentials".into()));
        let token = choices
            .iter()
            .filter_map(|v| v.as_str())
            .find(|s| !s.is_empty())
            .ok_or_else(missing)?;
        let (key, value) = if self.provider == "gemini" {
            (
                reqwest::header::HeaderName::from_static("x-goog-api-key"),
                HeaderValue::from_str(token),
            )
        } else {
            (
                AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {token}")),
            )
        };
        let mut value = value.map_err(|_| missing())?;
        value.set_sensitive(true);
        h.insert(key, value);
        Ok(h)
    }
    pub(super) fn route(&self, account: &Value, proxy: Option<&str>) -> Result<Option<Url>, Failure> {
        let url = self.destination(&account["providerSpecificData"]).map_err(|e| match e {
            Error::Stop(f) | Error::Unauthorized(f) | Error::Retry(f) => f,
        })?;
        let policy = NetworkPolicy { proxy, ..Default::default() };
        crate::open_sse::lib::provider_route(&url, &policy, self.url.is_some())
            .map_err(|_| Failure(503, "Upstream unavailable".into()))
    }
    pub(super) async fn run(&self, account: &Value, proxy: Option<&str>) -> Result<Value, Error> {
        let extra = &account["providerSpecificData"];
        let mut policy = NetworkPolicy { proxy, ..Default::default() };
        let url = self.destination(extra)?;
        policy.local_origin = (self.provider == OLLAMA).then_some(OLLAMA_ORIGIN);
        let headers = self.headers(account)?;
        let mut dispatched = false;
        tokio::time::timeout(DEADLINE, async {
            let request = provider_request(reqwest::Method::POST, &url, &policy, self.url.is_some())
                .await
                .map_err(|e| match e {
                    TransportError::Connection if proxy.is_none() => {
                        Error::Retry(Failure(502, "Upstream connection failed".into()))
                    }
                    _ => Error::Stop(Failure(503, "Upstream unavailable".into())),
                })?;
            dispatched = true;
            let mut res = request
                .headers(headers.clone())
                .json(&self.payload)
                .send()
                .await
                .map_err(|e| {
                    if e.is_connect() && proxy.is_none() {
                        Error::Retry(Failure(502, "Upstream connection failed".into()))
                    } else {
                        bad_response()
                    }
                })?;
            let status = res.status().as_u16();
            if res.status() == reqwest::StatusCode::SEE_OTHER {
                // The POST may already be billed; never retry it if result retrieval fails.
                let locations = res.headers().get_all(reqwest::header::LOCATION);
                let mut values = locations.iter();
                let location = values.next().and_then(|v| v.to_str().ok())
                    .filter(|s| !s.is_empty() && !s.contains('\\') && !s.contains(char::is_whitespace))
                    .ok_or_else(bad_response)?;
                if values.next().is_some() {
                    return Err(bad_response());
                }
                let next = url.join(location).map_err(|_| bad_response())?;
                if next.origin() != url.origin() || !next.username().is_empty()
                    || next.password().is_some() || next.fragment().is_some()
                {
                    return Err(bad_response());
                }
                drop(res);
                res = provider_request(reqwest::Method::GET, &next, &policy, self.url.is_some())
                    .await.map_err(|_| bad_response())?.headers(headers).send().await.map_err(|_| bad_response())?;
                if !res.status().is_success() {
                    return Err(bad_response());
                }
            } else if !res.status().is_success() {
                let failure = Failure(status, "Upstream embedding request failed".into());
                return Err(match status {
                    407 => Error::Stop(Failure(503, "Upstream unavailable".into())),
                    401 | 403 => Error::Unauthorized(failure),
                    402 | 404 | 429 | 500..=599 => Error::Retry(failure),
                    400..=499 => Error::Stop(failure),
                    _ => bad_response(),
                });
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|_| bad_response())? {
                if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                    return Err(bad_response());
                }
                bytes.extend_from_slice(&chunk);
            }
            // An HTTP 200 body that is not a usable embedding means the upstream
            // already accepted (and billed) this request; never resend it.
            let response = serde_json::from_slice(&bytes).map_err(|_| {
                Error::Stop(Failure(
                    502,
                    format!("Invalid JSON response from {}", self.provider),
                ))
            })?;
            self.normalize(response)
        })
        .await
        .map_err(|_| {
            if dispatched || proxy.is_some() {
                Error::Stop(Failure(504, "Gateway timeout".into()))
            } else {
                Error::Retry(Failure(502, "Upstream connection failed".into()))
            }
        })?
    }
    fn normalize(&self, mut value: Value) -> Result<Value, Error> {
        if has_error(&value["error"]) {
            return Err(bad_response());
        }
        if !value.is_object() {
            return Err(bad_response());
        }
        if self.provider == "voyage-ai" {
            let usage = &mut value["usage"];
            if let Some(total) = safe_count(&usage["total_tokens"])
                && usage["estimated"] != true && usage["prompt_tokens"].is_null() && usage["input_tokens"].is_null()
                && ["completion_tokens", "output_tokens"].iter().all(|&key| usage[key].is_null() || usage[key] == 0)
            {
                usage["prompt_tokens"] = total.into();
            }
        }
        let gemini_list = self.provider == "gemini"
            && value["object"] == "list"
            && value["data"].is_array();
        if self.provider == "gemini" && !gemini_list {
            let mut items = match value["embeddings"].take() {
                Value::Array(a) => a,
                _ => vec![value["embedding"].take()],
            };
            if items.len() != self.count {
                return Err(bad_response());
            }
            for item in &mut items {
                let values = item
                    .as_object_mut()
                    .and_then(|obj| obj.remove("values"))
                    .ok_or_else(bad_response)?;
                *item = json!({});
                item["embedding"] = values;
            }
            value = json!({"usage":{"prompt_tokens":0,"total_tokens":0}});
            value["data"] = Value::Array(items);
        }
        let data = value["data"].as_array_mut().ok_or_else(bad_response)?;
        if data.len() != self.count {
            return Err(bad_response());
        }
        let mut seen = vec![false; self.count];
        // Compatible servers may choose their own width, but every vector must agree.
        let mut width = if self.provider.starts_with(OPENAI_COMPATIBLE)
            || self.provider.starts_with(CUSTOM_EMBEDDING) || self.provider == SELF_HOSTED
        { None } else { self.dimensions };
        // Upstreams may ignore encoding_format and return floats; JS passes those through.
        let first_encoded = data.first().is_some_and(|item| item["embedding"].is_string());
        let encoded = self.requested_base64
            && first_encoded
            && (self.provider != "gemini" || gemini_list);
        let indexed = data.first().is_some_and(|item| !item["index"].is_null());
        for (position, item) in data.iter_mut().enumerate() {
            let size = match &item["embedding"] {
                Value::Array(v) if !encoded && !v.is_empty() && v.iter().all(|n| {
                    n.as_f64().is_some_and(|x| (x as f32).is_finite())
                }) => {
                    v.len()
                }
                Value::String(s) if encoded => encoded_width(s).ok_or_else(bad_response)?,
                _ => return Err(bad_response()),
            } as u64;
            if *width.get_or_insert(size) != size || indexed == item["index"].is_null() {
                return Err(bad_response());
            }
            let index = if item["index"].is_null() {
                position
            } else {
                safe_count(&item["index"])
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(bad_response)?
            };
            if index >= self.count || seen[index] {
                return Err(bad_response());
            }
            seen[index] = true;
            item["index"] = index.into();
            item["object"] = "embedding".into();
        }
        // Preserve upstream batch order; each validated index identifies its input.
        value["object"] = "list".into();
        if !value["model"].is_string() {
            value["model"] = self.model.into();
        }
        Ok(value)
    }
}

fn encoded_width(s: &str) -> Option<usize> {
    let bytes = STANDARD.decode(s).ok()?;
    if bytes.is_empty() || bytes.len() % 4 != 0 { return None; }
    for chunk in bytes.chunks_exact(4) {
        if !f32::from_le_bytes(chunk.try_into().ok()?).is_finite() { return None; }
    }
    Some(bytes.len() / 4)
}

pub(super) fn usage(raw: &Value) -> Option<u64> {
    let input = if raw["prompt_tokens"].is_null() {
        &raw["input_tokens"]
    } else {
        &raw["prompt_tokens"]
    };
    let output = if raw["completion_tokens"].is_null() {
        &raw["output_tokens"]
    } else {
        &raw["completion_tokens"]
    };
    let n = safe_count(input)?;
    (raw["estimated"] != true
        && n > 0
        && (output.is_null() || safe_count(output) == Some(0))
        && safe_count(&raw["total_tokens"]) == Some(n))
    .then_some(n)
}
