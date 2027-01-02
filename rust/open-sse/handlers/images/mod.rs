use super::Failure;
use crate::open_sse::{
    executors::{self, NetworkPolicy},
    lib::client,
};
use axum::{
    Json,
    response::{IntoResponse, Response},
};
use reqwest::{Url, header::HeaderValue};
use serde_json::{Value, json};
use std::time::Duration;

mod codex;
mod hosted;
mod output;
pub(super) mod web;

type Completion = tokio::sync::oneshot::Sender<(Value, tokio::sync::oneshot::Sender<()>)>;

fn image_ref(s: &str) -> String {
    if ["https://", "http://", "data:image/"]
        .iter()
        .any(|p| s.get(..p.len()).is_some_and(|v| v.eq_ignore_ascii_case(p)))
    {
        s.to_owned()
    } else {
        format!("data:image/png;base64,{s}")
    }
}

const DEADLINE: Duration = Duration::from_secs(120);
const MAX_RESPONSE: usize = 128 * 1024 * 1024;
const DEFAULT_SIZE: &str = "1024x1024";
const STANDARD: &[&str] = &[
    "size",
    "quality",
    "style",
    "response_format",
    "output_format",
];
const SENSE: &[&str] = &[
    "size",
    "output_format",
    "response_format",
    "watermark",
    "prompt_extend",
];

pub(super) enum Error {
    NotEntitled,
    Rejected(Failure),
    Stop(Failure),
}

fn invalid() -> Error {
    Error::Stop(Failure(502, "Invalid image response".into()))
}

async fn read(response: reqwest::Response) -> Result<Vec<u8>, Error> {
    read_limited(response, MAX_RESPONSE).await
}

async fn read_limited(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid())? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

const RUNWAY: &str = "https://api.dev.runwayml.com/v1";
const POLL_INTERVAL: Duration = Duration::from_millis(1500);

fn ratio(size: &str) -> &'static str {
    match size {
        "1024x1792" => "9:16",
        "1792x1024" => "16:9",
        "1024x1536" => "2:3",
        "1536x1024" => "3:2",
        _ => "1:1",
    }
}

fn valid_segment(s: &str) -> bool {
    !matches!(s, "" | "." | "..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

pub(super) enum Adapter {
    Web(web::WebProvider),
    HuggingFace,
    Cloudflare,
    Codex,
    Fal,
    Forest,
    Runway,
    Nano,
    Open(&'static str, &'static [&'static str], bool),
    Gemini,
    Antigravity,
    Sd,
    Comfy,
}

const MAX_REFERENCE_IMAGES: usize = 10;
const IMAGE_OUTPUT_TOKENS: u32 = 8192;
const MAX_INLINE_BYTES: usize = 128 * 1024 * 1024;

fn inline_part(input: &str) -> Result<Value, Error> {
    let bad = || Error::Stop(Failure(400, "Invalid inline image".into()));
    let (mime, data) = if let Some(uri) = input.strip_prefix("data:image/") {
        let (kind, data) = uri.split_once(";base64,").ok_or_else(bad)?;
        if kind.is_empty()
            || !kind
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
        {
            return Err(bad());
        }
        (format!("image/{kind}"), data)
    } else if input.len() > 100 && !input.starts_with("http") {
        ("image/png".to_owned(), input)
    } else {
        return Err(bad());
    };
    if data.len() > MAX_INLINE_BYTES || output::decode(data).is_none() {
        return Err(bad());
    }
    Ok(json!({"inlineData":{"mimeType":mime,"data":data}}))
}

fn google_payload(body: &Value, target: Option<(&str, &Value)>) -> Result<Value, Error> {
    let mut parts = Vec::new();
    let prompt = body["prompt"].as_str().unwrap_or_default();
    let Some((model, account)) = target else {
        if let Some(input) = body["image"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| body["images"][0].as_str())
            .filter(|s| !s.is_empty() && !s.starts_with("http"))
        {
            parts.push(inline_part(input)?);
        }
        parts.push(json!({"text":prompt}));
        return Ok(
            json!({"contents":[{"parts":parts}],"generationConfig":{"responseModalities":["TEXT","IMAGE"]}}),
        );
    };
    let project = [
        &account["projectId"],
        &account["providerSpecificData"]["projectId"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|v| !v.is_empty())
    .ok_or_else(|| Error::Stop(Failure(503, "Missing Antigravity project".into())))?;
    let mut aspect = body["aspect_ratio"]
        .as_str()
        .filter(|v| {
            v.split_once(':').is_some_and(|(w, h)| {
                [w, h]
                    .iter()
                    .all(|s| (1..=2).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
            })
        })
        .or_else(|| body["size"].as_str().filter(|s| !s.is_empty()).map(ratio))
        .map(str::to_owned);
    let mut id = model;
    if let Some((base, suffix)) = model.rsplit_once('-')
        && let Some((w, h)) = suffix.split_once('x')
        && let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>())
        && w > 0
        && h > 0
    {
        id = base;
        let (mut a, mut b) = (w, h);
        while b != 0 {
            (a, b) = (b, a % b);
        }
        let divisor = if w.max(h) <= 16 { 1 } else { a };
        aspect.get_or_insert_with(|| format!("{}:{}", w / divisor, h / divisor));
    }
    let lower = id.to_ascii_lowercase();
    if !valid_segment(id) || !(lower.contains("image") || lower.contains("nano-banana")) {
        return Err(Error::Stop(Failure(400, "Invalid image model".into())));
    }
    let mut remaining = MAX_INLINE_BYTES;
    for item in ["reference_images", "images", "reference_image", "image"]
        .into_iter()
        .filter_map(|key| body.get(key))
        .filter(|v| !v.is_null())
        .flat_map(|v| {
            v.as_array()
                .map_or_else(|| std::slice::from_ref(v), Vec::as_slice)
        })
        .take(MAX_REFERENCE_IMAGES)
    {
        if let Some(input) = [
            item,
            &item["image_url"]["url"],
            &item["url"],
            &item["data"],
            &item["b64_json"],
        ]
        .into_iter()
        .filter_map(Value::as_str)
        .find(|v| !v.is_empty())
        {
            if input.starts_with("http://") || input.starts_with("https://") {
                continue;
            }
            remaining = remaining
                .checked_sub(input.len())
                .ok_or_else(|| Error::Stop(Failure(413, "Image references too large".into())))?;
            parts.push(inline_part(input)?);
        }
    }
    let text = match body["negative_prompt"].as_str().filter(|s| !s.is_empty()) {
        Some(negative) => format!("{prompt}\n\nNegative prompt: {negative}"),
        None => prompt.to_owned(),
    };
    parts.push(json!({"text":text}));
    let session = uuid::Uuid::new_v4().to_string();
    let trajectory = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let mut config = json!({"imageConfig":{"aspectRatio":aspect.as_deref().unwrap_or("1:1")}});
    let nano = lower.contains("nano-banana");
    if !nano {
        config["maxOutputTokens"] = IMAGE_OUTPUT_TOKENS.into();
    }
    if !nano && !lower.starts_with("gemini-4") {
        config["temperature"] = json!(1.0);
        config["topP"] = json!(0.95);
        config["topK"] = json!(40);
    }
    Ok(json!({
        "project":project,"model":id,"userAgent":"antigravity","requestType":"image_gen",
        "requestId":format!("agent/{session}/{now}/{trajectory}/1"),
        "request":{
            "contents":[{"role":"user","parts":parts}],"generationConfig":config,
            "sessionId":session,"labels":{"last_step_index":"0","trajectory_id":trajectory,
            "used_claude":"false","used_claude_conservative":"false"}
        }
    }))
}

impl Adapter {
    pub(super) fn new(provider: &str) -> Result<Self, Failure> {
        use Adapter::*;
        let standard = |url| Open(url, STANDARD, false);
        Ok(match provider {
            id if web::is_provider(id) => Web(web::provider_of(id).expect("listed web provider")),
            "huggingface" => HuggingFace,
            "cloudflare-ai" => Cloudflare,
            "codex" => Codex,
            "openai" => standard("https://api.openai.com/v1/images/generations"),
            "minimax" => standard("https://api.minimaxi.com/v1/images/generations"),
            "openrouter" => Open(
                "https://openrouter.ai/api/v1/images/generations",
                STANDARD,
                true,
            ),
            "recraft" => standard("https://external.api.recraft.ai/v1/images/generations"),
            "vercel-ai-gateway" => standard("https://ai-gateway.vercel.sh/v1/images/generations"),
            "xai" => Open(
                "https://api.x.ai/v1/images/generations",
                &["response_format"],
                false,
            ),
            "sensenova" => Open(
                "https://token.sensenova.cn/v1/images/generations",
                SENSE,
                false,
            ),
            "sensenova-intl" => Open(
                "https://token.sensenova.ai/v1/images/generations",
                SENSE,
                false,
            ),
            "stability-ai" => return Err(Failure(410, "Stability AI retired its image API on December 10, 2026. Select a different image provider.".into())),
            "fal-ai" => Fal,
            "black-forest-labs" => Forest,
            "runwayml" => Runway,
            "nanobanana" => Nano,
            "gemini" => Gemini,
            "antigravity" => Antigravity,
            "sdwebui" => Sd,
            "comfyui" => Comfy,
            _ => {
                return Err(Failure(
                    400,
                    format!("Provider '{provider}' does not support image generation"),
                ));
            }
        })
    }

    pub(super) fn entitled(&self, account: &Value) -> bool {
        !matches!(self, Self::Codex) || codex::entitled(account)
    }

    pub(super) fn local(&self) -> bool {
        matches!(self, Self::Sd | Self::Comfy) || matches!(self, Self::Web(p) if p.local())
    }

    fn payload(&self, model: &str, body: &Value, account: &Value) -> Result<Value, Error> {
        if matches!(self, Self::Web(_)) {
            return Err(Error::Stop(Failure(500, "Image adapter delegated".into())));
        }
        let prompt = &body["prompt"];
        let n = body.get("n").cloned().unwrap_or(json!(1));
        let size = body["size"].as_str().unwrap_or(DEFAULT_SIZE);
        Ok(match self {
            Self::Web(_) => return Err(Error::Stop(Failure(500, "Image adapter delegated".into()))),
            Self::Cloudflare | Self::HuggingFace => body.clone(),
            Self::Codex => codex::payload(model, body),
            Self::Open(_, fields, _) => {
                let mut payload = json!({"model":model,"prompt":prompt,"n":n});
                for &field in *fields {
                    if let Some(value) = body.get(field) {
                        if matches!(field, "quality" | "style" | "response_format")
                            && (value.is_null()
                                || value == false
                                || value == ""
                                || value.as_f64() == Some(0.0))
                        {
                            continue;
                        }
                        payload[field] = value.clone();
                    } else if field == "size" {
                        payload[field] = DEFAULT_SIZE.into();
                    }
                }
                payload
            }
            Self::Fal | Self::Forest | Self::Nano | Self::Runway => {
                let image = body.get("image").filter(|v| !v.is_null() && *v != "");
                let mut req = json!({"prompt":prompt});
                let count = if n.is_null() || n == false || n == "" || n.as_f64() == Some(0.0) {
                    json!(1)
                } else {
                    n
                };
                match self {
                    Self::Fal => {
                        req["num_images"] = count;
                        if body["size"].as_str().is_some_and(|s| !s.is_empty()) {
                            req["image_size"] = ratio(size).into();
                        }
                        if let Some(input) = image {
                            req["image_url"] = input.clone();
                        }
                    }
                    Self::Forest => {
                        if let Some(size) = body["size"].as_str() {
                            for (k, v) in ["width", "height"].into_iter().zip(size.split('x')) {
                                if let Ok(dim) = v.parse::<u32>()
                                    && dim > 0
                                {
                                    req[k] = dim.into();
                                }
                            }
                        }
                        if let Some(input) = image {
                            req["image_prompt"] = input.clone();
                        }
                    }
                    Self::Runway => {
                        req = json!({"promptText":prompt,"model":model,"ratio":ratio(size)});
                        if model.contains("image") {
                            if let Some(input) = image {
                                req["referenceImages"] = json!([{"uri":input}]);
                            }
                        } else {
                            req["duration"] = 5.into();
                            if let Some(input) = image {
                                req["promptImage"] = input.clone();
                            }
                        }
                    }
                    _ => {
                        let refs = body["images"].as_array();
                        let edit = image.is_some() || refs.is_some_and(|v| !v.is_empty());
                        req["type"] = if edit { "IMAGETOIAMGE" } else { "TEXTTOIAMGE" }.into();
                        req["numImages"] = count;
                        req["image_size"] = ratio(size).into();
                        req["callBackUrl"] = "https://localhost/callback".into();
                        if edit {
                            req["imageUrls"] = refs
                                .into_iter()
                                .flatten()
                                .filter(|v| !v.is_null() && *v != "" && *v != false)
                                .chain(image)
                                .cloned()
                                .collect();
                        }
                    }
                }
                req
            }
            Self::Comfy => json!({"prompt":prompt}),
            Self::Sd => {
                let mut dims = size.split('x');
                let mut dimension = || {
                    dims.next()
                        .and_then(|s| s.parse::<u32>().ok())
                        .filter(|n| *n > 0)
                        .unwrap_or(512)
                };
                json!({"prompt":prompt,"width":dimension(),"height":dimension(),"steps":20,"batch_size":n})
            }
            Self::Gemini => google_payload(body, None)?,
            Self::Antigravity => google_payload(body, Some((model, account)))?,
        })
    }

    async fn send(
        &self,
        model: &str,
        payload: Value,
        account: &Value,
        policy: &NetworkPolicy<'_>,
    ) -> Result<reqwest::Response, Error> {
        let unavailable = || Error::Stop(Failure(503, "Upstream unavailable".into()));
        let endpoint = match self {
            Self::Web(_) => return Err(invalid()),
            Self::Cloudflare | Self::HuggingFace => {
                return hosted::send(self, model, payload, account, policy).await;
            }
            Self::Codex => return codex::send(payload, account, policy).await,
            Self::Antigravity => {
                "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent".into()
            }
            Self::Gemini => {
                let id = model.strip_prefix("models/").unwrap_or(model);
                // Validate the literal image ID before the shared executor resolves chat suffixes.
                if !valid_segment(id) {
                    return Err(Error::Stop(Failure(400, "Invalid image model".into())));
                }
                return executors::execute("gemini", id, payload, false, account, policy)
                    .await
                    .map_err(|_| unavailable());
            }
            Self::Open(endpoint, _, _) => (*endpoint).to_owned(),
            Self::Sd => "http://localhost:7860/sdapi/v1/txt2img".into(),
            Self::Comfy => "http://localhost:8188".into(),
            Self::Fal | Self::Forest => {
                if !model.split('/').all(valid_segment) {
                    return Err(Error::Stop(Failure(400, "Invalid image model".into())));
                }
                match self {
                    Self::Fal => format!("https://queue.fal.run/{}", crate::open_sse::providers::upstream_name("fal-ai", model)),
                    _ => format!("https://api.bfl.ai/v1/{model}"),
                }
            }
            Self::Runway => {
                let path = if model.contains("image") {
                    "text_to_image"
                } else {
                    "image_to_video"
                };
                format!("{RUNWAY}/{path}")
            }
            Self::Nano => "https://api.nanobananaapi.ai/api/v1/nanobanana/generate".into(),
        };
        let url = Url::parse(&endpoint).map_err(|_| unavailable())?;
        let origin = url.origin().ascii_serialization();
        let scoped = NetworkPolicy {
            local_origin: self.local().then_some(origin.as_str()),
            ..*policy
        };
        let request = crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, &scoped, true)
            .await.map_err(|_| unavailable())?;
        let req = self.authorize(request.json(&payload), account)?;
        req.send()
            .await
            .map_err(|_| Error::Stop(Failure(502, "Image generation failed".into())))
    }

    fn authorize(
        &self,
        mut req: reqwest::RequestBuilder,
        account: &Value,
    ) -> Result<reqwest::RequestBuilder, Error> {
        if self.local() {
            return Ok(req);
        }
        let unavailable = || Error::Stop(Failure(503, "Upstream unavailable".into()));
        let fields: &[&str] = match self {
            Self::Antigravity => &["accessToken"],
            _ => &["apiKey", "accessToken"],
        };
        let token = fields
            .iter()
            .filter_map(|k| account[*k].as_str())
            .find(|s| !s.is_empty() && s.trim() == *s)
            .ok_or_else(unavailable)?;
        let (name, prefix) = match self {
            Self::Forest => ("x-key", ""),
            Self::Fal => ("authorization", "Key "),
            _ => ("authorization", "Bearer "),
        };
        let mut auth =
            HeaderValue::from_str(&format!("{prefix}{token}")).map_err(|_| unavailable())?;
        auth.set_sensitive(true);
        req = req.header(name, auth);
        Ok(match self {
            Self::Open(_, _, true) => req
                .header("HTTP-Referer", "https://endpoint-proxy.local")
                .header("X-Title", "Endpoint Proxy"),
            Self::Forest => req.header("accept", "application/json"),
            Self::Antigravity => req.header("user-agent", "antigravity/hub/2.33.0 darwin/arm64"),
            Self::Runway => req.header("X-Runway-Version", "2024-11-06"),
            _ => req,
        })
    }

    async fn finish(
        &self,
        raw: Value,
        origin: url::Origin,
        account: &Value,
        policy: &NetworkPolicy<'_>,
    ) -> Result<Value, Error> {
        let parse = |s: &str| Url::parse(s).map_err(|_| invalid());
        let status_url = match self {
            Self::Fal => parse(raw["status_url"].as_str().ok_or_else(invalid)?)?,
            Self::Forest => parse(raw["polling_url"].as_str().ok_or_else(invalid)?)?,
            Self::Runway => {
                let id = raw["id"]
                    .as_str()
                    .filter(|s| valid_segment(s))
                    .ok_or_else(invalid)?;
                parse(&format!("{RUNWAY}/tasks/{id}"))?
            }
            Self::Nano => {
                if raw["code"] != 200 {
                    return Err(invalid());
                }
                let id = raw["data"]["taskId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(invalid)?;
                let mut url = parse("https://api.nanobananaapi.ai/api/v1/nanobanana/record-info")?;
                url.query_pairs_mut().append_pair("taskId", id);
                url
            }
            _ => return Ok(raw),
        };
        let origin = &origin;
        let get = |url: Url| async move {
            if &url.origin() != origin || !url.username().is_empty() || url.password().is_some() {
                return Err(invalid());
            }
            // Poll only the exact origin of the fixed generation endpoint.
            let req = crate::open_sse::lib::provider_request(reqwest::Method::GET, &url, policy, true)
                .await.map_err(|_| invalid())?.header("content-type", "application/json");
            let res = self
                .authorize(req, account)?
                .send()
                .await
                .map_err(|_| invalid())?;
            if !res.status().is_success() {
                return Err(invalid());
            }
            output::parse(&read(res).await?)
        };
        loop {
            tokio::time::sleep(POLL_INTERVAL).await;
            let mut state = get(status_url.clone()).await?;
            let status = state["status"].as_str().unwrap_or_default();
            match (self, status) {
                (Self::Fal, "COMPLETED") => {
                    let link = raw["response_url"].as_str().ok_or_else(invalid)?;
                    return get(parse(link)?).await;
                }
                (Self::Runway, "SUCCEEDED") | (Self::Forest, "Ready") => return Ok(state),
                (Self::Nano, _) => {
                    output::check_errors(&state["data"])?;
                    match state["data"]["successFlag"].as_u64() {
                        Some(1) => return Ok(state["data"].take()),
                        Some(2 | 3) => return Err(invalid()),
                        _ => {}
                    }
                }
                (_, "FAILED" | "CANCELLED" | "Error" | "Failed") => return Err(invalid()),
                _ => {}
            }
        }
    }

    pub(super) async fn run(
        &self,
        model: &str,
        body: &Value,
        account: &Value,
        route: &NetworkPolicy<'_>,
        binary: bool,
        stream: Option<Completion>,
    ) -> Result<(Response, Option<Value>), Error> {
        let policy = NetworkPolicy { local_origin: None, ..*route };
        if let Self::Web(provider) = self {
            web::validate_model(provider.id(), model)
                .map_err(|(status, message)| Error::Stop(Failure(status, message)))?;
            return web::run(*provider, model, body, account, route, binary, stream).await;
        }
        enum Submission {
            Stream(Response),
            Body(url::Origin, Value),
        }
        let submitted = tokio::time::timeout(DEADLINE, async {
            let response = self
                .send(model, self.payload(model, body, account)?, account, &policy)
                .await?;
            if !response.status().is_success() {
                let status = response.status().as_u16();
                let e = Failure(status, "Upstream image request failed".into());
                return Err(match status {
                    401..=404 | 429 => Error::Rejected(e),
                    400..=599 => Error::Stop(e),
                    _ => invalid(),
                });
            }
            let origin = response.url().origin();
            let raw = if matches!(self, Self::Cloudflare | Self::HuggingFace) {
                hosted::parse(self, response, &policy).await?
            } else if matches!(self, Self::Codex) {
                if codex::native(model, body) {
                    let raw = codex::native_result(output::parse(&read(response).await?)?)?;
                    if let Some(tx) = stream {
                        return Ok(Submission::Stream(codex::native_stream(raw, tx)));
                    }
                    raw
                } else if let Some(tx) = stream {
                    return Ok(Submission::Stream(codex::stream(response, tx)));
                } else {
                    codex::collect(response).await?
                }
            } else {
                output::parse(&read(response).await?)?
            };
            Ok::<_, Error>(Submission::Body(origin, raw))
        })
        .await
        .map_err(|_| Error::Stop(Failure(504, "Gateway timeout".into())))??;
        let (origin, raw) = match submitted {
            Submission::Body(origin, raw) => (origin, raw),
            Submission::Stream(response) => return Ok((response, None)),
        };
        // An accepted job gets its own polling budget and must never be submitted again.
        let raw = tokio::time::timeout(DEADLINE, self.finish(raw, origin, account, &policy))
            .await
            .map_err(|_| Error::Stop(Failure(502, "Image polling timeout".into())))??;
        let require_image = matches!(self, Self::Fal | Self::Runway | Self::Forest | Self::Nano);
        let usage = output::usage(&raw);
        let mut result = output::normalize(self, raw, &body["prompt"]);
        let mut item_errors = false;
        if let Some(items) = result["data"].as_array_mut() {
            for item in items {
                if output::has_error(&item["error"]) {
                    item_errors = true;
                    if let Some(fields) = item.as_object_mut() {
                        fields.retain(|k, _| k == "error" || k == "revised_prompt");
                    }
                }
            }
        }
        let success = output::has_image(&result);
        if (require_image || item_errors) && !success {
            return Err(invalid());
        }
        let tokens = success.then_some(usage);
        // JS returns the first image as bytes even when a later item failed.
        if binary && output::has_image_item(&result["data"][0])
            && let Some(mut response) =
                output::binary(&result["data"][0], &body["output_format"], &policy).await
        {
            if matches!(self, Self::Codex)
                && let Some(usage) = &tokens
            {
                codex::headers(&mut response, usage, &result["usage"]);
            }
            return Ok((response, tokens));
        }
        let mut response =
            ([("access-control-allow-origin", "*")], Json(result)).into_response();
        super::mark_image_result(&mut response, success);
        Ok((response, tokens))
    }
}

