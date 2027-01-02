use super::{Adapter, IntoResponse, NetworkPolicy, Response, Url, Value, client, json, read_limited};

pub(super) fn has_error(error: &Value) -> bool {
    // JS error checks use truthiness: null, false, 0 and "" mean no error.
    match error {
        Value::Null | Value::Bool(false) => false,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64() != Some(0.0),
        _ => true,
    }
}

pub(super) fn has_image_item(item: &Value) -> bool {
    !has_error(&item["error"])
        && ["url", "b64_json"]
            .into_iter()
            .any(|key| item[key].as_str().is_some_and(|s| !s.trim().is_empty()))
}

pub(super) fn has_image(raw: &Value) -> bool {
    raw["data"].as_array().is_some_and(|items| items.iter().any(has_image_item))
}

pub(super) fn check_errors(raw: &Value) -> Result<(), super::Error> {
    if has_error(&raw["error"]) || has_error(&raw["response"]["error"]) {
        return Err(super::invalid());
    }
    Ok(())
}

pub(super) fn parse(bytes: &[u8]) -> Result<Value, super::Error> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| super::invalid())?;
    if !raw.is_object() {
        return Err(super::invalid());
    }
    check_errors(&raw)?;
    Ok(raw)
}

pub(super) fn normalize(adapter: &Adapter, mut raw: Value, prompt: &Value) -> Value {
    let mut data = Vec::new();
    match adapter {
        Adapter::Fal => {
            let images = match raw["images"].take() {
                Value::Array(images) => images,
                _ => vec![raw["image"].take()],
            };
            for item in images {
                if has_error(&item["error"]) {
                    data.push(json!({"error":{"message":"Image generation failed"}}));
                    continue;
                }
                if let Some(url) = item.as_str().or_else(|| item["url"].as_str())
                    && !url.trim().is_empty()
                {
                    data.push(json!({"url":url}));
                }
            }
        }
        Adapter::Runway => {
            if !has_error(&raw["failure"])
                && let Some(items) = raw["output"].as_array()
            {
                for url in items.iter().filter_map(Value::as_str).filter(|v| !v.trim().is_empty()) {
                    data.push(json!({"url":url}));
                }
            }
        }
        Adapter::Forest => {
            let result = &raw["result"];
            if !has_error(&result["error"])
                && let Some(url) = result["sample"].as_str().filter(|v| !v.trim().is_empty())
            {
                data.push(json!({"url":url}));
            }
        }
        Adapter::Nano => {
            let response = &raw["response"];
            if ![&raw["errorMessage"], &response["errorMessage"]]
                .into_iter()
                .any(|v| has_error(v) && v.as_str().is_none_or(|s| !s.trim().is_empty()))
                && let Some(url) = ["resultImageUrl", "originImageUrl"]
                    .into_iter()
                    .filter_map(|k| response[k].as_str())
                    .find(|v| !v.trim().is_empty())
            {
                data.push(json!({"url":url,"revised_prompt":prompt}));
            }
        }
        Adapter::Gemini | Adapter::Antigravity => {
            if raw["candidates"].is_null() && raw["response"].is_object() {
                raw = raw["response"].take();
            }
            if let Some(parts) = raw
                .pointer_mut("/candidates/0/content/parts")
                .and_then(Value::as_array_mut)
            {
                for part in parts {
                    if part["inlineData"]["data"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    {
                        data.push(json!({"b64_json":part["inlineData"]["data"].take()}));
                    }
                }
            }
            if data.is_empty() {
                data.push(json!({"b64_json":"","revised_prompt":prompt}));
            }
        }
        Adapter::Sd => {
            if let Value::Array(images) = raw["images"].take() {
                for image in images {
                    data.push(json!({"b64_json":image}));
                }
            }
        }
        _ => return raw,
    }
    json!({"created":chrono::Utc::now().timestamp(),"data":data})
}

pub(super) fn usage(raw: &Value) -> Value {
    use super::super::safe_count;
    const MAX_SAFE: u64 = (1 << 53) - 1;
    let usage = [
        &raw["usageMetadata"],
        &raw["response"]["usageMetadata"],
        &raw["usage"],
    ]
    .into_iter()
    .find(|v| !v.is_null())
    .unwrap_or(&Value::Null);
    let count = |paths: &[&str]| {
        paths
            .iter()
            .filter_map(|p| usage.pointer(p))
            .find(|v| !v.is_null())
            .and_then(safe_count)
    };
    let input = count(&["/input_tokens", "/prompt_tokens", "/promptTokenCount"]);
    let output = count(&[
        "/output_tokens",
        "/completion_tokens",
        "/candidatesTokenCount",
    ]);
    let (Some(input), Some(output)) = (input, output) else {
        return json!({});
    };
    let mut tokens = json!({"prompt_tokens":input,"completion_tokens":output});
    let total = ["total_tokens", "totalTokenCount"]
        .into_iter()
        .map(|k| &usage[k])
        .find(|v| !v.is_null())
        .map_or_else(|| input.checked_add(output), safe_count);
    if let Some(n) = total.filter(|n| *n <= MAX_SAFE) {
        tokens["total_tokens"] = n.into();
    }
    if let Some(n) = count(&[
        "/input_tokens_details/cached_tokens",
        "/prompt_tokens_details/cached_tokens",
        "/cachedContentTokenCount",
    ]) {
        tokens["cached_tokens"] = n.into();
    }
    if let Some(n) = count(&[
        "/output_tokens_details/reasoning_tokens",
        "/completion_tokens_details/reasoning_tokens",
        "/thoughtsTokenCount",
    ]) {
        tokens["reasoning_tokens"] = n.into();
    }
    tokens
}

pub(super) fn decode(text: &str) -> Option<Vec<u8>> {
    decode_limited(text, usize::MAX)
}

pub(super) fn decode_limited(text: &str, limit: usize) -> Option<Vec<u8>> {
    let data = text.trim_end_matches('=');
    if data.len() % 4 == 1
        || text.len() - data.len() > 2
        || (data.len() != text.len() && text.len() % 4 != 0)
    {
        return None;
    }
    let size = data.len().checked_mul(3)? / 4;
    if size > limit {
        return None;
    }
    let mut result = Vec::with_capacity(size);
    let (mut acc, mut bits) = (0u16, 0);
    for b in data.bytes() {
        let digit = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u16::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((acc >> bits) as u8);
        }
    }
    (!result.is_empty()).then_some(result)
}

pub(super) async fn download(
    link: &str,
    policy: &NetworkPolicy<'_>,
    limit: usize,
) -> Option<Vec<u8>> {
    let url = Url::parse(link).ok()?;
    let public = NetworkPolicy { local_origin: None, ..*policy };
    let http = client(&url, &public, false).await.ok()?;
    let response = http.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    read_limited(response, limit)
        .await
        .ok()
        .filter(|v| !v.is_empty())
}

pub(super) async fn binary(
    first: &Value,
    format: &Value,
    policy: &NetworkPolicy<'_>,
) -> Option<Response> {
    let bytes = match first["b64_json"].as_str().filter(|s| !s.is_empty()) {
        Some(data) => decode(data)?,
        None => tokio::time::timeout(
            std::time::Duration::from_secs(15),
            download(first["url"].as_str()?, policy, super::MAX_RESPONSE),
        )
        .await
        .ok()??,
    };
    let (mime, disposition) = match format
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "jpeg" | "jpg" => ("image/jpeg", r#"inline; filename="image.jpg""#),
        "webp" => ("image/webp", r#"inline; filename="image.webp""#),
        _ => ("image/png", r#"inline; filename="image.png""#),
    };
    Some(
        (
            [
                ("access-control-allow-origin", "*"),
                ("content-type", mime),
                ("content-disposition", disposition),
                ("x-content-type-options", "nosniff"),
            ],
            bytes,
        )
            .into_response(),
    )
}
