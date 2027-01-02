use super::{NetworkPolicy, TransportError, base, lookup, provider_overrides};
use crate::open_sse::translator::response::commandcode::convert;
use reqwest::{
    Response, Url,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue, USER_AGENT},
};
use serde_json::Value;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

pub(super) const ID: &str = "commandcode";

// Only canonical decompositions that survive the ASCII slug filter are needed.
fn transliterate(path: &str) -> String {
    let mut text = String::with_capacity(path.len());
    for c in path.chars() {
        let replacement = match c {
            '\u{0300}'..='\u{036f}' => continue,
            '&' => " and ",
            '🦄' => " unicorn ",
            '♥' => " love ",
            'ß' => "ss",
            'ẞ' => "Ss",
            'ä' | 'æ' => "ae",
            'Ä' => "Ae",
            'ö' | 'œ' => "oe",
            'Ö' => "Oe",
            'ü' => "ue",
            'Ü' => "Ue",
            'Æ' => "AE",
            'Ø' | 'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ō' | 'Ŏ' | 'Ő' | 'Ơ' | 'Ǒ' | 'Ǫ' => "O",
            'Ǭ' | 'Ȍ' | 'Ȏ' | 'Ȫ' | 'Ȭ' | 'Ȯ' | 'Ȱ' | 'Ṍ' | 'Ṏ' | 'Ṑ' | 'Ṓ' => "O",
            'Ọ' | 'Ỏ' | 'Ố' | 'Ồ' | 'Ổ' | 'Ỗ' | 'Ộ' | 'Ớ' | 'Ờ' | 'Ở' => "O",
            'Ỡ' | 'Ợ' => "O",
            'ø' | 'ò' | 'ó' | 'ô' | 'õ' | 'ō' | 'ŏ' | 'ő' | 'ơ' | 'ǒ' | 'ǫ' => "o",
            'ǭ' | 'ȍ' | 'ȏ' | 'ȫ' | 'ȭ' | 'ȯ' | 'ȱ' | 'ṍ' | 'ṏ' | 'ṑ' | 'ṓ' => "o",
            'ọ' | 'ỏ' | 'ố' | 'ồ' | 'ổ' | 'ỗ' | 'ộ' | 'ớ' | 'ờ' | 'ở' => "o",
            'ỡ' | 'ợ' => "o",
            'Œ' => "OE",
            'Ð' | 'Đ' | 'Ď' | 'Ḋ' | 'Ḍ' | 'Ḏ' | 'Ḑ' | 'Ḓ' => "D",
            'ð' | 'đ' | 'ď' | 'ḋ' | 'ḍ' | 'ḏ' | 'ḑ' | 'ḓ' => "d",
            'Þ' => "TH",
            'þ' => "th",
            'Ł' | 'Ĺ' | 'Ļ' | 'Ľ' | 'Ḷ' | 'Ḹ' | 'Ḻ' | 'Ḽ' => "L",
            'ł' | 'ĺ' | 'ļ' | 'ľ' | 'ḷ' | 'ḹ' | 'ḻ' | 'ḽ' => "l",
            'ı' | 'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ǐ' | 'ȉ' => "i",
            'ȋ' | 'ḭ' | 'ḯ' | 'ỉ' | 'ị' => "i",
            'À' | 'Á' | 'Â' | 'Ã' | 'Å' | 'Ā' | 'Ă' | 'Ą' | 'Ǎ' | 'Ǟ' | 'Ǡ' => "A",
            'Ǻ' | 'Ȁ' | 'Ȃ' | 'Ȧ' | 'Ḁ' | 'Ạ' | 'Ả' | 'Ấ' | 'Ầ' | 'Ẩ' => "A",
            'Ẫ' | 'Ậ' | 'Ắ' | 'Ằ' | 'Ẳ' | 'Ẵ' | 'Ặ' | 'Å' => "A",
            'Ç' | 'Ć' | 'Ĉ' | 'Ċ' | 'Č' | 'Ḉ' => "C",
            'È' | 'É' | 'Ê' | 'Ë' | 'Ē' | 'Ĕ' | 'Ė' | 'Ę' | 'Ě' | 'Ȅ' | 'Ȇ' => "E",
            'Ȩ' | 'Ḕ' | 'Ḗ' | 'Ḙ' | 'Ḛ' | 'Ḝ' | 'Ẹ' | 'Ẻ' | 'Ẽ' | 'Ế' => "E",
            'Ề' | 'Ể' | 'Ễ' | 'Ệ' => "E",
            'Ì' | 'Í' | 'Î' | 'Ï' | 'Ĩ' | 'Ī' | 'Ĭ' | 'Į' | 'İ' | 'Ǐ' | 'Ȉ' => "I",
            'Ȋ' | 'Ḭ' | 'Ḯ' | 'Ỉ' | 'Ị' => "I",
            'Ñ' | 'Ń' | 'Ņ' | 'Ň' | 'Ǹ' | 'Ṅ' | 'Ṇ' | 'Ṉ' | 'Ṋ' => "N",
            'Ù' | 'Ú' | 'Û' | 'Ũ' | 'Ū' | 'Ŭ' | 'Ů' | 'Ű' | 'Ų' | 'Ư' | 'Ǔ' => "U",
            'Ǖ' | 'Ǘ' | 'Ǚ' | 'Ǜ' | 'Ȕ' | 'Ȗ' | 'Ṳ' | 'Ṵ' | 'Ṷ' | 'Ṹ' | 'Ṻ' => "U",
            'Ụ' | 'Ủ' | 'Ứ' | 'Ừ' | 'Ử' | 'Ữ' | 'Ự' => "U",
            'Ý' | 'Ŷ' | 'Ÿ' | 'Ȳ' | 'Ẏ' | 'Ỳ' | 'Ỵ' | 'Ỷ' | 'Ỹ' => "Y",
            'à' | 'á' | 'â' | 'ã' | 'å' | 'ā' | 'ă' | 'ą' | 'ǎ' | 'ǟ' | 'ǡ' => "a",
            'ǻ' | 'ȁ' | 'ȃ' | 'ȧ' | 'ḁ' | 'ạ' | 'ả' | 'ấ' | 'ầ' | 'ẩ' => "a",
            'ẫ' | 'ậ' | 'ắ' | 'ằ' | 'ẳ' | 'ẵ' | 'ặ' => "a",
            'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' | 'ḉ' => "c",
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' | 'ȅ' | 'ȇ' => "e",
            'ȩ' | 'ḕ' | 'ḗ' | 'ḙ' | 'ḛ' | 'ḝ' | 'ẹ' | 'ẻ' | 'ẽ' | 'ế' => "e",
            'ề' | 'ể' | 'ễ' | 'ệ' => "e",
            'ñ' | 'ń' | 'ņ' | 'ň' | 'ǹ' | 'ṅ' | 'ṇ' | 'ṉ' | 'ṋ' => "n",
            'ù' | 'ú' | 'û' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' | 'ư' | 'ǔ' => "u",
            'ǖ' | 'ǘ' | 'ǚ' | 'ǜ' | 'ȕ' | 'ȗ' | 'ṳ' | 'ṵ' | 'ṷ' | 'ṹ' | 'ṻ' => "u",
            'ụ' | 'ủ' | 'ứ' | 'ừ' | 'ử' | 'ữ' | 'ự' => "u",
            'ý' | 'ÿ' | 'ŷ' | 'ȳ' | 'ẏ' | 'ẙ' | 'ỳ' | 'ỵ' | 'ỷ' | 'ỹ' => "y",
            'Ĝ' | 'Ğ' | 'Ġ' | 'Ģ' | 'Ǧ' | 'Ǵ' | 'Ḡ' => "G",
            'ĝ' | 'ğ' | 'ġ' | 'ģ' | 'ǧ' | 'ǵ' | 'ḡ' => "g",
            'Ĥ' | 'Ȟ' | 'Ḣ' | 'Ḥ' | 'Ḧ' | 'Ḩ' | 'Ḫ' => "H",
            'ĥ' | 'ȟ' | 'ḣ' | 'ḥ' | 'ḧ' | 'ḩ' | 'ḫ' | 'ẖ' => "h",
            'Ĵ' => "J",
            'ĵ' | 'ǰ' => "j",
            'Ķ' | 'Ǩ' | 'Ḱ' | 'Ḳ' | 'Ḵ' | 'K' => "K",
            'ķ' | 'ǩ' | 'ḱ' | 'ḳ' | 'ḵ' => "k",
            'Ŕ' | 'Ŗ' | 'Ř' | 'Ȑ' | 'Ȓ' | 'Ṙ' | 'Ṛ' | 'Ṝ' | 'Ṟ' => "R",
            'ŕ' | 'ŗ' | 'ř' | 'ȑ' | 'ȓ' | 'ṙ' | 'ṛ' | 'ṝ' | 'ṟ' => "r",
            'Ś' | 'Ŝ' | 'Ş' | 'Š' | 'Ș' | 'Ṡ' | 'Ṣ' | 'Ṥ' | 'Ṧ' | 'Ṩ' => "S",
            'ś' | 'ŝ' | 'ş' | 'š' | 'ș' | 'ṡ' | 'ṣ' | 'ṥ' | 'ṧ' | 'ṩ' => "s",
            'Ţ' | 'Ť' | 'Ț' | 'Ṫ' | 'Ṭ' | 'Ṯ' | 'Ṱ' => "T",
            'ţ' | 'ť' | 'ț' | 'ṫ' | 'ṭ' | 'ṯ' | 'ṱ' | 'ẗ' => "t",
            'Ŵ' | 'Ẁ' | 'Ẃ' | 'Ẅ' | 'Ẇ' | 'Ẉ' => "W",
            'ŵ' | 'ẁ' | 'ẃ' | 'ẅ' | 'ẇ' | 'ẉ' | 'ẘ' => "w",
            'Ź' | 'Ż' | 'Ž' | 'Ẑ' | 'Ẓ' | 'Ẕ' => "Z",
            'ź' | 'ż' | 'ž' | 'ẑ' | 'ẓ' | 'ẕ' => "z",
            'Ḃ' | 'Ḅ' | 'Ḇ' => "B",
            'ḃ' | 'ḅ' | 'ḇ' => "b",
            'Ḟ' => "F",
            'ḟ' => "f",
            'Ḿ' | 'Ṁ' | 'Ṃ' => "M",
            'ḿ' | 'ṁ' | 'ṃ' => "m",
            'Ṕ' | 'Ṗ' => "P",
            'ṕ' | 'ṗ' => "p",
            'Ṽ' | 'Ṿ' => "V",
            'ṽ' | 'ṿ' => "v",
            'Ẋ' | 'Ẍ' => "X",
            'ẋ' | 'ẍ' => "x",
            _ => {
                text.push(c);
                continue;
            }
        };
        text.push_str(replacement);
    }
    text
}

fn project_slug(path: &str) -> String {
    let text = transliterate(path);
    let mut slug = String::with_capacity(text.len());
    let mut previous = ' ';
    let mut uppercase_run = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        // A trailing lowercase s keeps acronym plurals together.
        let word_start = matches!(chars.peek().copied(), Some('a'..='r' | 't'..='z'));
        let boundary = (uppercase_run >= 2 && c.is_ascii_digit())
            || (c.is_ascii_uppercase()
                && (previous.is_ascii_lowercase()
                    || previous.is_ascii_digit()
                    || (uppercase_run > 0 && word_start)));
        if !slug.is_empty() && !slug.ends_with('-') && (boundary || !c.is_ascii_alphanumeric()) {
            slug.push('-');
        }
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        }
        uppercase_run = if c.is_ascii_uppercase() {
            uppercase_run + 1
        } else {
            0
        };
        previous = c;
    }
    slug.truncate(slug.trim_end_matches('-').len());
    slug
}

fn headers(body: &Value, account: &Value, settings: &Value) -> Result<HeaderMap, TransportError> {
    use TransportError::InvalidRequest;
    let token = ["apiKey", "accessToken"]
        .into_iter()
        .filter_map(|key| account[key].as_str())
        .find(|s| !s.is_empty())
        .filter(|s| !s.contains(char::is_whitespace))
        .ok_or(InvalidRequest)?;
    let mut auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| InvalidRequest)?;
    auth.set_sensitive(true);
    let thread = body["threadId"].as_str().ok_or(InvalidRequest)?;
    uuid::Uuid::parse_str(thread).map_err(|_| InvalidRequest)?;
    let path = body["config"]["workingDir"]
        .as_str()
        .ok_or(InvalidRequest)?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    headers.insert(USER_AGENT, HeaderValue::from_static("cli"));
    headers.insert("x-command-code-version", HeaderValue::from_static("1.96.1"));
    headers.insert("x-cli-environment", HeaderValue::from_static("production"));
    headers.insert("x-cli-surface", HeaderValue::from_static("cli"));
    headers.insert("x-taste-learning", HeaderValue::from_static("false"));
    provider_overrides::apply(settings, ID, &mut headers);
    headers.insert(AUTHORIZATION, auth);
    for (name, value) in [
        ("x-session-id", thread),
        ("x-project-slug", &project_slug(path)),
    ] {
        let mut header = HeaderValue::from_str(value).map_err(|_| InvalidRequest)?;
        header.set_sensitive(true);
        headers.insert(name, header);
    }
    Ok(headers)
}

pub(super) async fn execute(
    model: &str,
    mut body: Value,
    account: &Value,
    policy: &NetworkPolicy<'_>,
    settings: &Value,
    cancel: CancellationToken,
) -> Result<Response, TransportError> {
    use TransportError::*;
    let endpoint = lookup(ID).ok_or(UnsupportedProvider)?.endpoint;
    let url = Url::parse(endpoint).map_err(|_| InvalidDestination)?;
    body.get_mut("params")
        .and_then(Value::as_object_mut)
        .ok_or(InvalidRequest)?
        .insert("stream".into(), true.into());
    let request = base::Request {
        urls: vec![url.clone()],
        headers: headers(&body, account, settings)?,
        body,
        config: super::config(ID),
        policy,
        fixed: true,
    
        claude_tools: None,};
    let deadline = Instant::now() + request.timeout_limit();
    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(DeliveryUnknown),
        result = request.send_once(&url, &request.body, deadline) => result?,
    };
    Ok(convert(response, model, cancel).await)
}
