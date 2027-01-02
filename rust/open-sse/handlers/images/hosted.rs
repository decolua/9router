use super::{
    Adapter, Error, Failure, MAX_RESPONSE, NetworkPolicy, Url, Value, client, image_ref, invalid,
    json, output, read, valid_segment,
};
fn mapping(model: &str) -> Option<(&'static str, Option<&'static str>)> {
    Some(match model {
        "black-forest-labs/FLUX.1-schnell" => ("fal-ai/fal-ai/flux/schnell", None),
        "black-forest-labs/FLUX.1-dev" => ("fal-ai/fal-ai/flux/dev", None),
        "black-forest-labs/FLUX.1-Krea-dev" => ("fal-ai/fal-ai/flux/krea", None),
        "black-forest-labs/FLUX.1-Kontext-dev" => {
            ("fal-ai/fal-ai/flux-kontext/dev", Some("image_url"))
        }
        "black-forest-labs/FLUX.2-dev" => ("fal-ai/fal-ai/flux-2/edit", Some("image_urls")),
        "black-forest-labs/FLUX.2-klein-9B" => {
            ("fal-ai/fal-ai/flux-2/klein/9b/edit", Some("image_urls"))
        }
        "black-forest-labs/FLUX.2-klein-4B" => (
            "fal-ai/fal-ai/flux-2/klein/4b/distilled/edit",
            Some("image_urls"),
        ),
        "black-forest-labs/FLUX.2-klein-base-9B" => (
            "fal-ai/fal-ai/flux-2/klein/9b/base/edit",
            Some("image_urls"),
        ),
        "black-forest-labs/FLUX.2-klein-base-4B" => (
            "fal-ai/fal-ai/flux-2/klein/4b/base/edit",
            Some("image_urls"),
        ),
        "stabilityai/stable-diffusion-xl-base-1.0" => ("fal-ai/fal-ai/fast-sdxl", None),
        "stabilityai/stable-diffusion-3.5-large" => {
            ("fal-ai/fal-ai/stable-diffusion-v35-large", None)
        }
        "stabilityai/stable-diffusion-3.5-large-turbo" => {
            ("fal-ai/fal-ai/stable-diffusion-v35-large/turbo", None)
        }
        "Qwen/Qwen-Image" => ("fal-ai/fal-ai/qwen-image", None),
        "Qwen/Qwen-Image-2512" => ("fal-ai/fal-ai/qwen-image-2512", None),
        "Qwen/Qwen-Image-Edit" => ("fal-ai/fal-ai/qwen-image-edit", Some("image_urls")),
        "Qwen/Qwen-Image-Edit-2509" => ("fal-ai/fal-ai/qwen-image-edit-2509", Some("image_urls")),
        "Qwen/Qwen-Image-Edit-2511" => ("fal-ai/fal-ai/qwen-image-edit-plus", Some("image_urls")),
        "ideogram-ai/ideogram-4-fp8" => ("fal-ai/ideogram/v4", None),
        "tencent/HunyuanImage-3.0" => ("fal-ai/fal-ai/hunyuan-image/v3/text-to-image", None),
        "Tongyi-MAI/Z-Image-Turbo" => ("fal-ai/fal-ai/z-image/turbo", None),
        "krea/Krea-2-Turbo" => ("fal-ai/fal-ai/krea-2/turbo", None),
        "HiDream-ai/HiDream-I1-Fast" => ("fal-ai/fal-ai/hidream-i1-fast", None),
        "playgroundai/playground-v2.5-1024px-aesthetic" => ("fal-ai/fal-ai/playground-v25", None),
        _ => return None,
    })
}
fn bad() -> Error {
    Error::Stop(Failure(400, "Invalid image input or model".into()))
}
fn encode(bytes: &[u8]) -> String {
    const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let mut n = 0u32;
        for i in 0..3 {
            n = (n << 8) | u32::from(chunk.get(i).copied().unwrap_or(0));
        }
        for i in 0..4 {
            out.push(if i > chunk.len() {
                '='
            } else {
                ABC[((n >> (18 - 6 * i)) & 63) as usize] as char
            });
        }
    }
    out
}
const SOURCE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

async fn source_image(s: &str, limit: usize, policy: &NetworkPolicy<'_>) -> Result<Vec<u8>, Error> {
    if strip_ascii_prefix(s, "https://").is_some() {
        let url = Url::parse(s).map_err(|_| bad())?;
        if !crate::open_sse::lib::public_proxy_host(&url) || url.port().is_some() {
            return Err(bad());
        }
        // Never inherit a local origin or send provider credentials to a reference host.
        let public = NetworkPolicy { local_origin: None, ..*policy };
        return tokio::time::timeout(SOURCE_TIMEOUT, async {
            let http = client(&url, &public, false).await.map_err(|_| bad())?;
            let response = http.get(url).send().await.map_err(|_| bad())?;
            if !response.status().is_success() {
                return Err(bad());
            }
            let bytes = super::read_limited(response, limit).await.map_err(|_| bad())?;
            if bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.starts_with(b"\xff\xd8\xff")
                || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]))
                || bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")
            {
                Ok(bytes)
            } else {
                Err(bad())
            }
        }).await.map_err(|_| bad())?;
    }
    let data = cloudflare_base64(s).unwrap_or(s);
    output::decode_limited(data, limit).ok_or_else(bad)
}

fn dimensions(body: &Value, hf: bool) -> Value {
    let mut dims = json!({});
    if let Some((w, h)) = body["size"].as_str().and_then(|s| {
        let size = if hf { s.trim() } else { s };
        size.split_once('x')
    })
        && [w, h]
            .iter()
            .all(|s| (!hf || (2..=5).contains(&s.len())) && s.bytes().all(|b| b.is_ascii_digit()))
        && let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>())
    {
        dims = json!({"width":w,"height":h});
    }
    if !hf {
        for key in ["width", "height"] {
            if let Some(n) = body[key]
                .as_u64()
                .or_else(|| body[key].as_str()?.trim().parse().ok())
            {
                dims[key] = n.into();
            }
        }
    }
    dims
}
async fn huggingface(
    model: &str,
    b: &Value,
    a: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<(Url, Value, bool), Error> {
    let custom = a["providerSpecificData"]["baseUrl"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (path, edit) = mapping(model).unwrap_or(("", None));
    let url = if let Some(base) = custom {
        if !model.split('/').all(valid_segment) || model.contains("..") {
            return Err(bad());
        }
        let mut url = Url::parse(base).map_err(|_| bad())?;
        if url.query().is_some() || url.fragment().is_some() {
            return Err(bad());
        }
        url.path_segments_mut()
            .map_err(|_| bad())?
            .pop_if_empty()
            .extend(model.split('/'));
        url
    } else {
        if path.is_empty() {
            return Err(bad());
        }
        Url::parse(&format!("https://router.huggingface.co/{path}")).map_err(|_| bad())?
    };
    let mut refs = b["image"]
        .as_array()
        .map_or_else(|| std::slice::from_ref(&b["image"]), Vec::as_slice)
        .iter()
        .chain(b["images"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let missing_image = || Error::Stop(Failure(400, format!(
        r#"HuggingFace: model "{model}" requires a source image. Send it as "image" (or "images") in the request body."#
    )));
    if custom.is_some() {
        let req = if edit.is_some() {
            let bytes = source_image(refs.next().ok_or_else(missing_image)?, super::MAX_INLINE_BYTES, policy).await?;
            json!({"inputs":encode(&bytes),"parameters":{"prompt":b["prompt"]}})
        } else {
            json!({"inputs":b["prompt"]})
        };
        return Ok((url, req, false));
    }
    let mut req = json!({"prompt":b["prompt"],"sync_mode":true});
    let count = match &b["n"] {
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(|n| super::super::safe_count(&Value::from(n))),
        value => super::super::safe_count(value),
    };
    if let Some(n) = count.filter(|n| *n > 1) {
        req["num_images"] = n.into();
    }
    let size = dimensions(b, true);
    if !size["width"].is_null() {
        req["image_size"] = size;
    }
    if let Some(field) = edit {
        let first = refs.next().ok_or_else(missing_image)?;
        req[field] = if field == "image_url" {
            image_ref(first).into()
        } else {
            let mut remaining = super::MAX_INLINE_BYTES;
            let mut images = Vec::new();
            for source in std::iter::once(first).chain(refs) {
                let image = image_ref(source);
                remaining = remaining.checked_sub(image.len()).ok_or_else(|| {
                    Error::Stop(Failure(413, "Image references too large".into()))
                })?;
                images.push(Value::String(image));
            }
            Value::Array(images)
        };
    }
    Ok((url, req, true))
}
fn strip_ascii_prefix<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    let (head, rest) = value.split_at_checked(prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then_some(rest)
}
fn cloudflare_base64(value: &str) -> Option<&str> {
    let (kind, data) = strip_ascii_prefix(value, "data:image/")?.split_once(';')?;
    if kind.is_empty() {
        return None;
    }
    strip_ascii_prefix(data, "base64,")
}
async fn cloudflare(
    model: &str,
    b: &Value,
    a: &Value,
    multipart: bool,
    policy: &NetworkPolicy<'_>,
) -> Result<(Url, Value, bool), Error> {
    if a["providerSpecificData"]["accountId"].as_str().is_none_or(str::is_empty) {
        return Err(Error::Stop(Failure(400, "cloudflare-ai requires accountId in providerSpecificData".into())));
    }
    let id = a["providerSpecificData"]["accountId"]
        .as_str()
        .filter(|s| valid_segment(s))
        .ok_or_else(bad)?;
    if !model
        .split('/')
        .all(|s| valid_segment(s.strip_prefix('@').unwrap_or(s)))
    {
        return Err(bad());
    }
    let url = Url::parse(&format!(
        "https://api.cloudflare.com/client/v4/accounts/{id}/ai/run/{model}"
    ))
    .map_err(|_| bad())?;
    let mut req = dimensions(b, false);
    req["prompt"] = b["prompt"].clone();
    for k in [
        "negative_prompt",
        "guidance",
        "seed",
        "num_steps",
        "steps",
        "strength",
    ] {
        if !b[k].is_null() && b[k] != "" {
            req[k] = b[k].clone()
        }
    }
    if !multipart {
        const MAX_INPUT: usize = 8 * 1024 * 1024;
        for (k, v) in [
            ("image", &b["image"]),
            (
                "mask",
                ["mask_image", "maskImage", "mask"]
                    .iter()
                    .map(|k| &b[*k])
                    .find(|v| !v.is_null() && *v != "")
                    .unwrap_or(&Value::Null),
            ),
        ] {
            let bytes = match v {
                Value::String(s) if s.trim().is_empty() => continue,
                Value::String(s) => source_image(s.trim(), MAX_INPUT, policy).await?,
                Value::Array(arr) if arr.len() <= MAX_INPUT => arr
                    .iter()
                    .map(|n| {
                        n.as_u64()
                            .and_then(|i| u8::try_from(i).ok())
                            .ok_or_else(bad)
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Value::Null => continue,
                _ => return Err(bad()),
            };
            req[format!("{k}_b64")] = encode(&bytes).into();
            req[k] = json!(bytes);
            if k == "mask" {
                req["mask_image"] = json!(bytes);
            }
        }
    }
    Ok((url, req, true))
}
pub(super) async fn send(
    adapter: &Adapter,
    model: &str,
    body: Value,
    account: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<reqwest::Response, Error> {
    let multipart = matches!(adapter, Adapter::Cloudflare)
        && matches!(
            model,
            "@cf/black-forest-labs/flux-2-dev"
                | "@cf/black-forest-labs/flux-2-klein-4b"
                | "@cf/black-forest-labs/flux-2-klein-9b"
        );
    let (url, req, fixed) = if matches!(adapter, Adapter::HuggingFace) {
        huggingface(model, &body, account, policy).await?
    } else {
        cloudflare(model, &body, account, multipart, policy).await?
    };
    let request = crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, policy, fixed)
        .await
        .map_err(|_| Error::Stop(Failure(503, "Image destination unavailable".into())))?;
    let mut request = adapter.authorize(request, account)?;
    if multipart {
        let boundary = uuid::Uuid::new_v4().simple().to_string();
        let mut form = String::new();
        for (key, v) in req.as_object().ok_or_else(bad)? {
            let value = v
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string());
            form.push_str(&format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n"
            ));
        }
        form.push_str(&format!("--{boundary}--\r\n"));
        request = request
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(form);
    } else {
        request = request.json(&req);
    }
    request.send().await.map_err(|_| invalid())
}
pub(super) async fn parse(
    adapter: &Adapter,
    res: reqwest::Response,
    policy: &NetworkPolicy<'_>,
) -> Result<Value, Error> {
    let hf = matches!(adapter, Adapter::HuggingFace);
    let mime = res
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let bytes = read(res).await?;
    let now = chrono::Utc::now().timestamp();
    if bytes.is_empty() {
        return Err(invalid());
    }
    if mime.starts_with("image/") || (hf && mime.starts_with("application/octet-stream")) {
        return Ok(json!({"created":now,"data":[{"b64_json":encode(&bytes)}]}));
    }
    let mut raw: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let explicit_false = raw["error"] == false || raw["response"]["error"] == false;
    if output::has_error(&raw["error"])
        || output::has_error(&raw["response"]["error"])
        || raw["success"] == false
    {
        return Err(invalid());
    }
    let mut data = vec![];
    if hf {
        let images = raw["images"]
            .as_array()
            .map_or_else(|| std::slice::from_ref(&raw["image"]), Vec::as_slice);
        let mut total = 0usize;
        for item in images {
            let Some(url) = item.as_str().or_else(|| item["url"].as_str()) else {
                continue;
            };
            let remaining = MAX_RESPONSE - total;
            let image = if let Some(uri) = strip_ascii_prefix(url, "data:") {
                let Some((mime, encoded)) = uri.split_once(';') else {
                    continue;
                };
                let Some(data) = strip_ascii_prefix(encoded, "base64,") else {
                    continue;
                };
                if mime.is_empty() || data.is_empty() {
                    continue;
                }
                output::decode_limited(data, remaining).ok_or_else(invalid)?
            } else if strip_ascii_prefix(url, "https://").is_some()
                || strip_ascii_prefix(url, "http://").is_some()
            {
                if explicit_false || remaining == 0 {
                    return Err(invalid());
                }
                output::download(url, policy, remaining).await.ok_or_else(invalid)?
            } else {
                continue;
            };
            total += image.len();
            data.push(json!({"b64_json":encode(&image)}));
        }
        if data.is_empty() {
            return Err(invalid());
        }
    } else {
        loop {
            if raw["created"].is_number() && raw["data"].is_array() {
                if explicit_false && !output::has_image(&raw) {
                    return Err(invalid());
                }
                return Ok(raw);
            }
            let result = raw.get("result").filter(|v| !v.is_null()).unwrap_or(&raw);
            if output::has_error(&result["error"]) || result["success"] == false {
                return Err(invalid());
            }
            if let Some(next) = result["responses"]
                .as_array()
                .and_then(|a| a.iter().find(|v| v["success"] != false))
                .and_then(|v| v.get("result"))
            {
                if output::has_error(&next["error"]) || next["success"] == false {
                    return Err(invalid());
                }
                raw = next.clone();
                continue;
            }
            if let Some(s) = [
                result,
                &result["image"],
                &result["data"][0]["b64_json"],
                &result["data"][0]["url"],
            ]
            .into_iter()
            .filter_map(Value::as_str)
            .find(|s| !s.is_empty())
            {
                if strip_ascii_prefix(s, "https://").is_some()
                    || strip_ascii_prefix(s, "http://").is_some()
                {
                    data.push(json!({"url":s}));
                } else {
                    data.push(json!({"b64_json":cloudflare_base64(s).unwrap_or(s)}));
                }
            }
            break;
        }
    }
    let result = json!({"created":now,"data":data});
    if explicit_false && !output::has_image(&result) {
        return Err(invalid());
    }
    Ok(result)
}
