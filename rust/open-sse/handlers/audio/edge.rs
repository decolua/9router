use super::{Failure, HeaderValue, Url, bounded_body, invalid, unavailable};
const UA: &str = "Mozilla/5.0";
const PAGE_LIMIT: usize = 4 * 1024 * 1024;
pub(super) async fn speak(
    http: &reqwest::Client,
    page: Url,
    text: &str,
    name: &str,
) -> Result<reqwest::Response, Failure> {
    let voice = super::fallback(name, "vi-VN-HoaiMyNeural");
    if voice.len() > 256
        || !voice
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(Failure(400, "Invalid voice".into()));
    }
    let lang = voice.split('-').take(2).collect::<Vec<_>>().join("-");
    let gender = if voice.to_ascii_lowercase().contains("male") {
        "Male"
    } else {
        "Female"
    };
    let text = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let ssml = format!(
        "<speak version='1.0' xml:lang='{lang}'><voice xml:lang='{lang}' xml:gender='{gender}' name='{voice}'><prosody rate='0.00%'>{text}</prosody></voice></speak>"
    );
    let endpoint = page
        .join("/tfettts?isVertical=1&&IG=1&IID=translator.5023&SFX=1")
        .map_err(|_| unavailable())?;
    for attempt in 0..2 {
        let res = http
            .get(page.clone())
            .header("user-agent", UA)
            .header("accept-language", "vi,en-US;q=0.9,en;q=0.8")
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !res.status().is_success() {
            return Err(unavailable());
        }
        let cookies = res
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|h| h.to_str().ok()?.split(';').next())
            .collect::<Vec<_>>()
            .join("; ");
        let bytes = bounded_body(res, PAGE_LIMIT).await?;
        let html = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
        let mut values = html
            .split("params_AbusePreventionHelper")
            .skip(1)
            .find_map(|s| {
                s.trim_start()
                    .strip_prefix('=')?
                    .trim_start()
                    .strip_prefix('[')
            })
            .ok_or_else(invalid)?
            .splitn(3, ',');
        let key = values.next().ok_or_else(invalid)?.trim();
        let token = values.next().ok_or_else(invalid)?.trim().trim_matches('"');
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_digit())
            || token.is_empty()
            || token.len() > 4096
            || values.next().is_none()
        {
            return Err(invalid());
        }
        let body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("ssml", &ssml)
            .append_pair("token", token)
            .append_pair("key", key)
            .finish();
        let mut req = http
            .post(endpoint.clone())
            .header("user-agent", UA)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("origin", "https://www.bing.com")
            .header("referer", page.as_str())
            .body(body);
        if !cookies.is_empty() {
            let mut cookie = HeaderValue::from_str(&cookies).map_err(|_| invalid())?;
            cookie.set_sensitive(true);
            req = req.header("cookie", cookie)
        }
        let response = req.send().await.map_err(|_| unavailable())?;
        if attempt != 0 || !matches!(response.status().as_u16(), 403 | 429) {
            return Ok(response);
        }
    }
    Err(unavailable())
}
