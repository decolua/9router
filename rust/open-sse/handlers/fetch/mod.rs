use super::{Failure, Result};
use crate::open_sse::{
    lib::{NetworkPolicy, TransportError, client},
    providers,
};
use reqwest::header::HeaderValue;
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};
use std::time::{Duration, Instant};
use tokio::time::timeout;
use url::Url;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const DNS_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn target(raw: &str) -> Result<String> {
    let invalid = || Failure(400, "Invalid URL format".into());
    let mut url = Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
        || raw.contains(['\\', '\r', '\n', '\t'])
    {
        return Err(invalid());
    }
    let host = url.host_str().ok_or_else(invalid)?.trim_end_matches('.');
    if matches!(host, "localhost" | "ip6-localhost" | "ip6-loopback")
        || [".internal", ".local", ".localhost"]
            .iter()
            .any(|suffix| host.ends_with(*suffix))
        || (!host.contains('.') && !host.contains(':'))
    {
        return Err(Failure(400, "Blocked URL: internal host".into()));
    }
    let literal = !matches!(url.host(), Some(url::Host::Domain(_)));
    let canonical = url.to_string();
    // Reuse the transport's public-address check without sending a target request.
    url.set_fragment(None);
    url.set_scheme("https").map_err(|_| invalid())?;
    let policy = NetworkPolicy::default();
    match timeout(DNS_TIMEOUT, client(&url, &policy, false)).await {
        Ok(Ok(_)) => Ok(canonical),
        Ok(Err(TransportError::InvalidDestination)) => Err(Failure(
            400,
            if literal {
                "Blocked URL: internal host"
            } else {
                "Blocked URL: hostname resolves to an internal host"
            }
            .into(),
        )),
        _ => Err(Failure(400, "Blocked URL: DNS lookup failed".into())),
    }
}

pub(super) struct Service {
    pub id: &'static str,
    endpoint: &'static str,
    seconds: u64,
    cost: Option<f64>,
}

pub(super) fn service(name: &str, format: &str) -> Result<Service> {
    let id = providers::lookup(name)
        .ok_or_else(|| Failure(400, format!("Unknown provider: {name}")))?
        .id;
    let (endpoint, seconds, cost, formats): (_, _, _, &[&str]) = match id {
        "firecrawl" => (
            "https://api.firecrawl.dev/v2/scrape",
            30,
            Some(0.002),
            &["markdown", "html"],
        ),
        "jina-reader" => (
            "https://r.jina.ai/",
            30,
            Some(0.0),
            &["markdown", "text", "html"],
        ),
        "tavily" => (
            "https://api.tavily.com/extract",
            15,
            Some(0.008),
            &["markdown", "text"],
        ),
        "exa" => (
            "https://api.exa.ai/contents",
            15,
            Some(0.001),
            &["text", "markdown"],
        ),
        "ollama" => ("https://ollama.com/api/web_fetch", 30, None, &["markdown"]),
        "tinyfish" => (
            "https://api.fetch.tinyfish.ai/",
            150,
            Some(0.0),
            &["markdown", "html"],
        ),
        _ => {
            return Err(Failure(
                400,
                format!("Provider {id} does not support web fetch"),
            ));
        }
    };
    if !formats.contains(&format) {
        let supported = formats.join(", ");
        return Err(Failure(
            400,
            format!("Unsupported format for {id}. Supported: {supported}"),
        ));
    }
    Ok(Service {
        id,
        endpoint,
        seconds,
        cost,
    })
}

pub(super) struct Input<'a> {
    pub url: String,
    pub raw: &'a str,
    pub format: &'a str,
    pub max: usize,
}

fn jina_title(text: &str) -> Option<&str> {
    let space = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    let lines = text.split(['\r', '\n', '\u{2028}', '\u{2029}']);
    for marker in ["Title:", "#"] {
        let mut rows = lines.clone();
        while let Some(row) = rows.next() {
            let row = row.trim_start_matches(space);
            let Some((prefix, rest)) = row.split_at_checked(marker.len()) else {
                continue;
            };
            if !prefix.eq_ignore_ascii_case(marker)
                || (marker == "#" && !rest.is_empty() && !rest.starts_with(space))
            {
                continue;
            }
            // JavaScript's whitespace match can span line breaks after either marker.
            let title = std::iter::once(rest)
                .chain(rows.by_ref())
                .map(|s| s.trim_matches(space))
                .find(|s| !s.is_empty());
            if title.is_some() || !rest.is_empty() {
                return title;
            }
        }
    }
    None
}

fn invalid_response() -> Failure {
    Failure(502, "Invalid web fetch response".into())
}

fn missing_content(id: &str) -> Failure {
    match id {
        "ollama" => Failure(502, "Ollama returned an empty or invalid web fetch response".into()),
        "tinyfish" => Failure(502, "TinyFish returned no extractable content".into()),
        _ => invalid_response(),
    }
}

#[derive(Serialize)]
struct Content {
    format: String,
    text: Box<RawValue>,
    length: usize,
}

#[derive(Serialize)]
pub(super) struct Output {
    provider: &'static str,
    url: String,
    title: Option<String>,
    content: Content,
    metadata: Value,
    usage: Value,
    metrics: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    links: Option<Value>,
}

fn raw_json(json: String) -> Result<Box<RawValue>> {
    RawValue::from_string(json).map_err(|_| invalid_response())
}

fn truncated_text(source: &str, limit: usize) -> Result<(Box<RawValue>, usize)> {
    let mut units = 0;
    for (offset, ch) in source.char_indices() {
        let width = ch.len_utf16();
        if units + width > limit {
            let mut json =
                serde_json::to_string(&source[..offset]).map_err(|_| invalid_response())?;
            if width == 2 && limit - units == 1 {
                // JS slice can keep a lone high surrogate; JSON.stringify escapes it.
                json.pop();
                let high = 0xD800 + ((ch as u32 - 0x1_0000) >> 10);
                json.push_str(&format!("\\u{high:04x}\""));
            }
            return Ok((raw_json(json)?, limit));
        }
        units += width;
    }
    let json = serde_json::to_string(source).map_err(|_| invalid_response())?;
    Ok((raw_json(json)?, units))
}

fn upstream_error(id: &str, status: u16) -> Failure {
    // Never expose upstream bodies, which can contain account details or credentials.
    let label = match id {
        "jina-reader" => "Jina",
        "firecrawl" => "Firecrawl",
        "tavily" => "Tavily",
        "exa" => "Exa",
        "ollama" => "Ollama",
        "tinyfish" => "TinyFish",
        _ => return invalid_response(),
    };
    Failure(status, format!("{label} error: {status}"))
}

fn too_large() -> Failure {
    Failure(502, "Web fetch response too large".into())
}

const ACCEPTED_ENCODINGS: &str = "gzip, deflate";

enum Coding {
    Identity,
    Gzip,
    Deflate,
}

fn coding(res: &reqwest::Response) -> Result<Coding> {
    let unsupported = || Failure(502, "Unsupported web fetch Content-Encoding".into());
    let values = res.headers().get_all(reqwest::header::CONTENT_ENCODING);
    let mut values = values.iter();
    let Some(value) = values.next() else {
        return Ok(Coding::Identity);
    };
    if values.next().is_some() {
        return Err(unsupported());
    }
    match value.to_str().map_err(|_| unsupported())?.trim().to_ascii_lowercase().as_str() {
        "identity" => Ok(Coding::Identity),
        "gzip" | "x-gzip" => Ok(Coding::Gzip),
        "deflate" => Ok(Coding::Deflate),
        _ => Err(unsupported()),
    }
}

fn decompress(input: &[u8], coding: Coding) -> Result<Vec<u8>> {
    use flate2::bufread::{DeflateDecoder, GzDecoder, ZlibDecoder};
    use std::io::Read;

    let mut remaining = input;
    let mut output = Vec::new();
    let mut decode = |reader: &mut dyn Read| {
        reader.take(MAX_BYTES as u64 + 1).read_to_end(&mut output)
    };
    match coding {
        Coding::Gzip => decode(&mut GzDecoder::new(&mut remaining)),
        // Some HTTP servers omit the zlib wrapper for deflate.
        Coding::Deflate if input.first().is_some_and(|b| b & 0x0f == 8) => {
            decode(&mut ZlibDecoder::new(&mut remaining))
        }
        Coding::Deflate => decode(&mut DeflateDecoder::new(&mut remaining)),
        Coding::Identity => return Err(invalid_response()),
    }
    .map_err(|_| invalid_response())?;
    if output.len() > MAX_BYTES {
        return Err(too_large());
    }
    if !remaining.is_empty() {
        return Err(invalid_response());
    }
    Ok(output)
}

fn reflects_key(data: &Value, key: &str) -> bool {
    match data {
        Value::String(text) => text.contains(key),
        Value::Array(items) => items.iter().any(|v| reflects_key(v, key)),
        Value::Object(fields) => fields
            .iter()
            .any(|(k, v)| k.contains(key) || reflects_key(v, key)),
        _ => false,
    }
}

fn present(value: &Value) -> bool {
    !(value.is_null() || value == false || value == 0 || value == "")
}

fn decode(id: &str, res: &reqwest::Response, bytes: &[u8], key: &str) -> Result<Value> {
    if id == "ollama" {
        let data: Value = serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .map_err(|_| missing_content(id))?;
        if data["content"].as_str().is_none_or(|s| s.trim().is_empty()) { return Err(missing_content(id)); }
        if reflects_key(&data, key) { return Err(invalid_response()); }
        return Ok(data);
    }
    let headers = res.headers().get_all(reqwest::header::CONTENT_TYPE);
    let mut types = headers.iter();
    let mime = types
        .next()
        .and_then(|h| h.to_str().ok())
        .filter(|s| !s.contains(','))
        .and_then(|s| s.split(';').next())
        .ok_or_else(invalid_response)?
        .trim()
        .to_ascii_lowercase();
    if types.next().is_some() {
        return Err(invalid_response());
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let data: Value = if id == "jina-reader" {
        if !matches!(mime.as_str(), "text/plain" | "text/html" | "text/markdown") {
            return Err(invalid_response());
        }
        let body = std::str::from_utf8(bytes).map_err(|_| invalid_response())?;
        let payload = body.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if payload.starts_with('{')
            || (payload.starts_with('[') && serde_json::from_str::<Value>(payload).is_ok())
        {
            return Err(invalid_response());
        }
        Value::String(body.to_owned())
    } else {
        if mime != "application/json" {
            return Err(missing_content(id));
        }
        serde_json::from_slice(bytes).map_err(|_| missing_content(id))?
    };
    // Check decoded fields before truncation can hide a reflected credential.
    if reflects_key(&data, key) {
        return Err(invalid_response());
    }
    Ok(data)
}

fn allows_empty(id: &str, data: &Value) -> bool {
    let successful = |value: &Value| {
        (!present(&value["error"]))
            && (value["success"].is_null() || value["success"] == true)
            && ["status", "statusCode"].iter().all(|name| {
                let status = &value[*name];
                status.is_null()
                    || status.as_u64().is_some_and(|n| (200..300).contains(&n))
                    || status.as_str().is_some_and(|s| s.eq_ignore_ascii_case("success"))
            })
    };
    if !successful(data)
        || ["errors", "failed_results"].iter().any(|name| {
            let failures = &data[*name];
            !failures.is_null() && !failures.as_array().is_some_and(Vec::is_empty)
        })
    {
        return false;
    }
    match id {
        "tavily" | "exa" => {
            let Some(rows) = data["results"].as_array() else {
                return false;
            };
            rows.first().is_none_or(|row| row.is_object() && successful(row))
                && (data["statuses"].is_null()
                    || data["statuses"].as_array().is_some_and(|rows| {
                        rows.iter().all(|row| !row["status"].is_null() && successful(row))
                    }))
        }
        "firecrawl" => {
            let page = &data["data"];
            (page.is_object() || (page.is_null() && data["success"] == true))
                && successful(page)
                && successful(&page["metadata"])
        }
        _ => false,
    }
}

fn field(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn timed_out() -> Failure {
    Failure(504, "This operation was aborted".into())
}

fn transport_error(err: reqwest::Error) -> Failure {
    if err.is_timeout() {
        return timed_out();
    }
    Failure(502, "fetch failed".into())
}

impl Service {
    // Only confirmed provider failures and invalid credentials enter the inner result.
    pub(super) async fn run(
        &self,
        input: &Input<'_>,
        account: &Value,
        proxy: Option<&str>,
    ) -> Result<Result<Output>> {
        let deadline = Duration::from_secs(self.seconds);
        timeout(deadline, self.send(input, account, proxy))
            .await
            .map_err(|_| timed_out())?
    }

    async fn send(
        &self,
        input: &Input<'_>,
        account: &Value,
        proxy: Option<&str>,
    ) -> Result<Result<Output>> {
        let start = Instant::now();
        let policy = NetworkPolicy {
            proxy,
            ..Default::default()
        };
        let missing = || Failure(401, "Invalid provider credentials".into());
        let Some(key) = ["apiKey", "key", "token"]
            .iter()
            .filter_map(|k| account[*k].as_str())
            .map(str::trim)
            .find(|s| !s.is_empty())
        else {
            return Ok(Err(missing()));
        };
        let (header, value) = match self.id {
            "exa" | "tinyfish" => ("x-api-key", HeaderValue::from_str(key)),
            _ => (
                "authorization",
                HeaderValue::from_str(&format!("Bearer {key}")),
            ),
        };
        let Ok(mut value) = value else {
            return Ok(Err(missing()));
        };
        value.set_sensitive(true);
        let endpoint = Url::parse(self.endpoint).map_err(|_| invalid_response())?;
        let http = match client(&endpoint, &policy, true).await {
            Ok(http) => http,
            // Target DNS errors occur before dispatch; retry other accounts instead of aborting.
            Err(TransportError::Connection) => {
                return Ok(Err(Failure(502, "fetch failed".into())));
            }
            Err(_) => return Err(Failure(503, "Fetch transport unavailable".into())),
        };
        let url = &input.url;
        let fmt = input.format;
        let body = match self.id {
            "firecrawl" => json!({"url":url,"formats":[fmt]}),
            "tinyfish" => json!({"urls":[url],"format":fmt}),
            "tavily" => json!({"urls":[url],"extract_depth":"basic","format":fmt}),
            "exa" => json!({"ids":[url],"text":true}),
            _ => json!({"url":url}),
        };
        const MAX_REDIRECTS: usize = 20;
        let failed = || Failure(502, "fetch failed".into());
        let mut current = endpoint.clone();
        // After switching to GET, a failed result must never replay the accepted POST.
        let mut post = true;
        let mut redirects = 0;
        // Reuse the pinned client and the original deadline for every same-origin hop.
        let mut res = loop {
            let mut req = if post {
                http.post(current.clone()).json(&body)
            } else {
                http.get(current.clone())
            }
            .header(header, value.clone())
            .header(reqwest::header::ACCEPT_ENCODING, ACCEPTED_ENCODINGS);
            if self.id == "jina-reader" {
                req = req.header("x-respond-with", fmt);
            }
            let response = match req.send().await {
                Ok(response) => response,
                // Refused connections happen before any bytes are sent; let the caller fall back.
                Err(error) if redirects == 0 && error.is_connect() => {
                    return Ok(Err(Failure(502, "fetch failed".into())));
                }
                Err(error) => return Err(transport_error(error)),
            };
            let code = response.status().as_u16();
            if !matches!(code, 301 | 302 | 303 | 307 | 308) {
                break response;
            }
            let locations = response.headers().get_all(reqwest::header::LOCATION);
            let mut locations = locations.iter();
            let location = locations.next().and_then(|h| h.to_str().ok()).ok_or_else(failed)?;
            if redirects >= MAX_REDIRECTS || locations.next().is_some() || location.contains(['\\', '\t']) {
                return Err(failed());
            }
            let mut next = current.join(location).map_err(|_| failed())?;
            if next.origin() != endpoint.origin() || !next.username().is_empty() || next.password().is_some() {
                return Err(failed());
            }
            next.set_fragment(None);
            current = next;
            post &= matches!(code, 307 | 308);
            redirects += 1;
        };
        let latency = start.elapsed().as_millis();
        let status = res.status();
        if status.is_redirection() {
            return Err(failed());
        }
        if !status.is_success() {
            if !status.is_client_error() && !status.is_server_error() {
                return Err(invalid_response());
            }
            if !post {
                return Err(failed());
            }
            return Ok(Err(upstream_error(self.id, status.as_u16())));
        }
        let coding = coding(&res)?;
        let expected = res.content_length();
        if expected.is_some_and(|n| n > MAX_BYTES as u64) {
            return Err(too_large());
        }
        let interrupted = || {
            if self.id == "jina-reader" {
                Failure(502, "terminated".into())
            } else {
                missing_content(self.id)
            }
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|err| {
            if err.is_timeout() { timed_out() } else { interrupted() }
        })? {
            if chunk.len() > MAX_BYTES - bytes.len() {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        if expected.is_some_and(|n| n != bytes.len() as u64) {
            return Err(interrupted());
        }
        let bytes = match coding {
            Coding::Identity => bytes,
            _ => tokio::task::spawn_blocking(move || decompress(&bytes, coding))
                .await
                .map_err(|_| invalid_response())??,
        };
        let data = decode(self.id, &res, &bytes, key)?;
        if self.id == "tinyfish" {
            let error = &data["errors"][0];
            if present(error) {
                let code = match &error["status"] {
                    Value::String(s) if s.len() == 3 && s.bytes().all(|b| b.is_ascii_digit()) => {
                        s.parse::<u16>().ok()
                    }
                    value => value.as_u64().and_then(|n| u16::try_from(n).ok()),
                }
                .filter(|s| (400..=599).contains(s))
                .unwrap_or(502);
                let message = if present(&error["error"]) {
                    "TinyFish fetch failed"
                } else {
                    "TinyFish fetch failed: unknown error"
                };
                if !post {
                    return Err(failed());
                }
                return Ok(Err(Failure(code, message.into())));
            }
        }
        if present(&data["error"]) || data["success"] == false {
            return Err(invalid_response());
        }
        let first = &data["results"][0];
        let mut metadata = json!({"author":null,"published_at":null,"language":null});
        let mut links = &Value::Null;
        let (title, text) = match self.id {
            "jina-reader" => (jina_title(data.as_str().unwrap_or_default()), &data),
            "firecrawl" => (
                data["data"]["metadata"]["title"].as_str(),
                &data["data"][fmt],
            ),
            "tavily" => (None, &first["raw_content"]),
            "exa" => (first["title"].as_str(), &first["text"]),
            "ollama" => {
                links = &data["links"];
                (data["title"].as_str(), &data["content"])
            }
            "tinyfish" => {
                links = &first["links"];
                metadata = json!({
                    "author":field(&first["author"]),"language":field(&first["language"]),
                    "published_at":field(&first["published_date"])
                });
                (first["title"].as_str(), &first["text"])
            }
            _ => return Err(invalid_response()),
        };
        let limit = input.max;
        let source = match text.as_str() {
            Some("") if matches!(self.id, "firecrawl" | "exa" | "tavily") => {
                if !allows_empty(self.id, &data) {
                    return Err(invalid_response());
                }
                ""
            }
            Some(source) => source,
            None if text.is_null() && allows_empty(self.id, &data) => "",
            None => return Err(missing_content(self.id)),
        };
        let (text, length) = truncated_text(source, limit)?;
        Ok(Ok(Output {
            provider: self.id,
            url: input.raw.to_owned(),
            title: title.filter(|s| !s.is_empty()).map(str::to_owned),
            content: Content {
                format: fmt.to_owned(),
                text,
                length,
            },
            metadata,
            usage: json!({"fetch_cost_usd": self.cost}),
            metrics: json!({
                "response_time_ms": start.elapsed().as_millis(),
                "upstream_latency_ms": latency
            }),
            links: links.is_array().then(|| links.clone()),
        }))
    }
}
