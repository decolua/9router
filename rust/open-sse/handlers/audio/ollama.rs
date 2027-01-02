use super::{Failure, HeaderMap, Url, Value, bounded_body, json, unavailable};
const DEFAULT: &str = "phonon:multilingual";
const VOICE: &str = "default";
const MAX_TAGS: usize = 1024 * 1024;
async fn installed(http: &reqwest::Client, url: &Url, model: &str) -> Option<String> {
    let mut tags = url.clone();
    tags.set_path(&format!(
        "{}/api/tags",
        url.path().strip_suffix("/v1/audio/speech")?
    ));
    let response = http.get(tags).send().await.ok()?.error_for_status().ok()?;
    let data: Value = serde_json::from_slice(&bounded_body(response, MAX_TAGS).await.ok()?).ok()?;
    data["models"]
        .as_array()?
        .iter()
        .filter_map(|m| m["name"].as_str().or_else(|| m["model"].as_str()))
        .find(|s| s.starts_with("phonon") && *s != model)
        .map(str::to_owned)
}
pub(super) async fn synthesize(
    http: &reqwest::Client,
    url: Url,
    headers: HeaderMap,
    name: &str,
    text: &str,
    codec: &str,
) -> Result<reqwest::Response, Failure> {
    let mut parts = name.split('/').filter(|s| !s.is_empty());
    let first = parts.next().unwrap_or(DEFAULT);
    let rest = parts.collect::<Vec<_>>().join("/");
    let (model, voice) = if !rest.is_empty() {
        (first, rest.as_str())
    } else if first.starts_with("phonon") {
        (first, VOICE)
    } else {
        (DEFAULT, first)
    };
    let mut payload = json!({"model":model,"voice":voice,"input":text,"response_format":codec});
    let send = |body: &Value| {
        http.post(url.clone())
            .headers(headers.clone())
            .json(body)
            .send()
    };
    let mut response = send(&payload).await.map_err(|_| unavailable())?;
    if response.status() == 404 && model.starts_with("phonon") {
        let alt = installed(http, &url, model).await.or_else(|| match model {
            "phonon" => Some(DEFAULT.into()),
            DEFAULT => Some("phonon:latest".into()),
            _ => None,
        });
        if let Some(alt) = alt {
            payload["model"] = alt.into();
            response = send(&payload).await.map_err(|_| unavailable())?;
        }
    }
    if response.status() == 400 && voice != VOICE {
        let bytes = bounded_body(response, 64 * 1024).await?;
        let message = String::from_utf8_lossy(&bytes);
        if !message.contains("voice") || !message.contains("not found") {
            return Err(Failure(400, "TTS upstream error (400)".into()));
        }
        payload["voice"] = VOICE.into();
        response = send(&payload).await.map_err(|_| unavailable())?;
    }
    Ok(response)
}
