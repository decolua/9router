// Web image providers: chatgpt-web, gemini-web, grok-web, muse-web, uc-web,
// veoaifree-web. Ported 1:1 from open-sse/handlers/imageProviders/{...}.js
// + open-sse/executors/{...}.js.
//
// Wiring (see report):
//   mod.rs : `mod web;` + `Adapter::Web(web::WebProvider)` variant;
//            `new()` maps the six ids; `run()` delegates; `local()` includes
//            `Web(p) if p.local()`.
//   generations.rs : no signature change; `adapter.local()` already gates
//            credential selection (veoaifree-web is no-auth; UC cookie
//            rotation persistence still needs caller support).

mod browser;
mod chatgpt;
mod common;
mod gemini;
mod grok;
mod muse;
mod uc;
mod veoaifree;

pub(crate) use self::common::RotatedApiKey;
use self::common::*;
use super::Error;
use crate::open_sse::executors::NetworkPolicy;
use axum::{
    Json,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use std::time::Duration;

const MAX_DOWNLOAD_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WebProvider {
    ChatGpt,
    Gemini,
    Grok,
    Muse,
    Uc,
    VeoAiFree,
}

pub(super) const PROVIDER_IDS: [&str; 6] = [
    "chatgpt-web",
    "gemini-web",
    "grok-web",
    "muse-web",
    "uc-web",
    "veoaifree-web",
];

pub(super) fn provider_of(provider: &str) -> Option<WebProvider> {
    Some(match provider {
        "chatgpt-web" => WebProvider::ChatGpt,
        "gemini-web" => WebProvider::Gemini,
        "grok-web" => WebProvider::Grok,
        "muse-web" => WebProvider::Muse,
        "uc-web" => WebProvider::Uc,
        "veoaifree-web" => WebProvider::VeoAiFree,
        _ => return None,
    })
}

pub(super) fn is_provider(provider: &str) -> bool {
    provider_of(provider).is_some()
}

// Mirror Node's NO_AUTH_PROVIDERS entry for veoaifree-web.
pub(super) fn local_for(provider: &str) -> bool {
    matches!(provider_of(provider), Some(WebProvider::VeoAiFree))
}

pub(super) fn is_no_auth(provider: &str) -> bool {
    local_for(provider)
}

pub(super) fn validate_model(provider: &str, model: &str) -> Result<(), (u16, String)> {
    if model.is_empty() {
        return Ok(());
    }
    let known = match provider_of(provider) {
        Some(WebProvider::Uc) => uc::image_model_known(model)
            || crate::open_sse::providers::model_matches(provider, model, "image"),
        Some(_) => crate::open_sse::providers::model_matches(provider, model, "image"),
        None => false,
    };
    if known {
        return Ok(());
    }
    Err((400, format!("[{provider}] Unknown image model \"{model}\" — see the provider's model list")))
}

impl WebProvider {
    pub(super) fn id(self) -> &'static str {
        match self {
            Self::ChatGpt => "chatgpt-web",
            Self::Gemini => "gemini-web",
            Self::Grok => "grok-web",
            Self::Muse => "muse-web",
            Self::Uc => "uc-web",
            Self::VeoAiFree => "veoaifree-web",
        }
    }

    // Node imageGeneration.js skips credentials for veoaifree-web.
    pub(super) fn local(self) -> bool {
        matches!(self, Self::VeoAiFree)
    }

    // No image adapter among the six implements canUseCredentials.
    pub(super) fn entitled(self, _account: &Value) -> bool {
        true
    }

    async fn generate(
        self,
        model: &str,
        body: &Value,
        account: &Value,
        policy: &NetworkPolicy<'_>,
    ) -> WebResult<Vec<Media>> {
        match self {
            Self::ChatGpt => chatgpt::generate(policy, model, body, account).await,
            Self::Gemini => gemini::generate(policy, model, body, account).await,
            Self::Grok => grok::generate(policy, model, body, account).await,
            Self::Muse => muse::generate(policy, model, body, account).await,
            Self::Uc => uc::generate(policy, model, body, account).await,
            Self::VeoAiFree => veoaifree::generate(policy, model, body, account).await,
        }
    }
}

async fn download_any(url: &str, policy: &NetworkPolicy<'_>) -> Option<Vec<u8>> {
    let headers = reqwest::header::HeaderMap::new();
    let response = follow(
        reqwest::Method::GET,
        url,
        headers,
        policy,
        Duration::from_secs(60),
    )
    .await
    .ok()?;
    if !response.status().is_success() {
        return None;
    }
    read_limited(response, MAX_DOWNLOAD_BYTES)
        .await
        .ok()
        .filter(|bytes| !bytes.is_empty())
}

async fn binary_response(first: &Value, format: &Value, policy: &NetworkPolicy<'_>) -> Option<Response> {
    let mut b64 = first["b64_json"]
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    if b64.is_none()
        && let Some(url) = first["url"].as_str().filter(|url| !url.is_empty())
        && let Some(bytes) = download_any(url, policy).await
    {
        b64 = Some(encode_base64(&bytes));
    }
    let b64 = b64?;
    let bytes = decode_base64_lenient(&b64);
    let format_text = if js_truthy(format) {
        js_string(format).to_lowercase()
    } else {
        "png".into()
    };
    let (mime, filename) = match format_text.as_str() {
        "jpeg" | "jpg" => ("image/jpeg", "image.jpg".to_owned()),
        "webp" => ("image/webp", "image.webp".to_owned()),
        other => ("image/png", format!("image.{other}")),
    };
    let disposition = format!("inline; filename=\"{filename}\"");
    Some(
        (
            [
                ("access-control-allow-origin", "*"),
                ("content-type", mime),
                ("content-disposition", disposition.as_str()),
            ],
            bytes,
        )
            .into_response(),
    )
}

pub(super) async fn run(
    provider: WebProvider,
    model: &str,
    body: &Value,
    account: &Value,
    route: &NetworkPolicy<'_>,
    binary: bool,
    _stream: Option<tokio::sync::oneshot::Sender<(Value, tokio::sync::oneshot::Sender<()>)>>,
) -> Result<(Response, Option<Value>), Error> {
    let policy = NetworkPolicy { ..*route };
    let media = match provider.generate(model, body, account, &policy).await {
        Ok(media) => media,
        Err(error) => return Err(into_core(error)),
    };
    let rotated = media.iter().find_map(|item| item.rotated_api_key.clone());
    let mut data = Vec::new();
    for item in media {
        if let Some(url) = item.url {
            data.push(json!({"url": url}));
            continue;
        }
        let mut entry = Map::new();
        entry.insert("b64_json".into(), Value::String(item.b64.unwrap_or_default()));
        if let Some(mime) = item.mime.filter(|mime| !mime.is_empty()) {
            entry.insert("mime_type".into(), Value::String(mime));
        }
        data.push(Value::Object(entry));
    }
    let success = data.iter().any(|item| {
        ["b64_json", "url"]
            .iter()
            .any(|key| item[*key].as_str().is_some_and(|value| !value.is_empty()))
    });
    if binary && success {
        if let Some(mut response) = binary_response(&data[0], &body["output_format"], &policy).await {
            response.extensions_mut().insert(("images.has_image", true));
            if let Some(rotated) = rotated.clone() {
                response.extensions_mut().insert(RotatedApiKey(rotated));
            }
            return Ok((response, Some(json!({}))));
        }
    }
    let result = json!({"created": now_sec(), "data": data});
    let mut response = ([("access-control-allow-origin", "*")], Json(result)).into_response();
    response.extensions_mut().insert(("images.has_image", success));
    if let Some(rotated) = rotated {
        response.extensions_mut().insert(RotatedApiKey(rotated));
    }
    Ok((response, success.then(|| json!({}))))
}
