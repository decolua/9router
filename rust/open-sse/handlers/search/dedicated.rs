//! Dedicated search only. Fixed request drafts carry no credentials, transport or grants.
#[path = "../mod.rs"]
mod counts;
use counts::safe_count;
use chrono::{DateTime, SecondsFormat, Utc};
use icu_normalizer::ComposingNormalizer;
use serde::Deserialize;
use serde_json::{Value, json};

const PAGE: usize = 10;
const GLOBAL_MS: u64 = 15_000;
const WEB: &[&str] = &["web"];
const NEWS: &[&str] = &["web", "news"];

struct Config {
    id: &'static str,
    kinds: &'static [&'static str],
    cap: usize,
    usd: Option<f64>,
}

impl crate::ModelOps {
    pub(crate) fn search_cost_per_query(provider: &str) -> Option<f64> {
        dedicated(provider)?.usd
    }
}

fn dedicated(id: &str) -> Option<Config> {
    let (id, kinds, cap, usd) = match id {
        "brave-search" => ("brave-search", NEWS, 20, Some(0.005)),
        "desearch" => ("desearch", WEB, 20, None),
        "exa" => ("exa", NEWS, 100, Some(0.007)),
        "glm" => ("glm", WEB, 50, Some(0.0)),
        "google-pse" => ("google-pse", NEWS, 10, Some(0.005)),
        "jina-reader" => ("jina-reader", NEWS, 20, None),
        "linkup" => ("linkup", WEB, 50, Some(0.005)),
        "ollama-search" => ("ollama-search", WEB, 10, Some(0.0)),
        "searchapi" => ("searchapi", NEWS, 100, Some(0.004)),
        "searxng" => ("searxng", NEWS, 50, Some(0.0)),
        "serper" => ("serper", NEWS, 100, Some(0.001)),
        "tavily" => ("tavily", NEWS, 20, Some(0.008)),
        "tinyfish" => (
            "tinyfish",
            &["web", "news", "research_paper"][..],
            PAGE,
            Some(0.0),
        ),
        "xquik" => ("xquik", &["x"][..], 100, None),
        "youcom" => ("youcom", NEWS, 100, Some(0.005)),
        _ => return None,
    };
    Some(Config {
        id,
        kinds,
        cap,
        usd,
    })
}

pub(in super::super) struct SearchError {
    pub(in super::super) status: u16,
    pub(in super::super) message: std::borrow::Cow<'static, str>,
    pub(in super::super) received: bool,
}

impl SearchError {
    pub(super) fn new(
        status: u16,
        message: impl Into<std::borrow::Cow<'static, str>>,
    ) -> Self {
        Self { status, message: message.into(), received: false }
    }
    pub(super) fn timeout() -> Self {
        Self::new(504, "Search timeout")
    }
    pub(super) fn upstream() -> Self {
        Self::new(502, "Search failed")
    }
    pub(super) fn with_received(mut self, received: bool) -> Self {
        self.received = received;
        self
    }
    pub(super) fn after_response(mut self) -> Self {
        self.received = true;
        self
    }
}

#[derive(Default, Deserialize)]
pub(super) struct Options {
    #[serde(rename = "baseUrl")]
    base_url: Option<String>,
    pub(super) cx: Option<String>,
    pub(super) depth: Option<String>,
    #[serde(rename = "queryType")]
    pub(super) query_type: Option<String>,
    pub(super) cursor: Option<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct Content {
    pub(super) full_page: Option<bool>,
    pub(super) format: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ResultLimit {
    Number(f64),
    Text(String),
}

#[derive(Deserialize)]
pub(in super::super) struct Input {
    provider: Option<String>,
    model: Option<String>,
    pub(super) query: String,
    max_results: Option<ResultLimit>,
    search_type: Option<String>,
    pub(super) country: Option<String>,
    pub(super) language: Option<String>,
    pub(super) time_range: Option<String>,
    offset: Option<Value>,
    pub(super) domain_filter: Option<Vec<String>>,
    pub(super) content_options: Option<Content>,
    pub(super) provider_options: Option<Options>,
}

fn trim_setting(value: &str) -> Option<&str> {
    let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (!value.is_empty()).then_some(value)
}

fn invalid(s: &str) -> bool {
    s.trim().is_empty() || s.contains("://") || s.chars().any(char::is_control)
}

impl Input {
    pub(in super::super) fn parse(body: Value) -> Result<Self, SearchError> {
        let mut body = body;
        let provider = &body["provider"];
        let fallback = provider.is_null()
            || provider == false
            || provider == ""
            || provider.as_f64() == Some(0.0);
        let requested = if fallback { &body["model"] } else { provider };
        if !requested.as_str().is_some_and(|name| !invalid(name)) {
            return Err(SearchError::new(
                400,
                "Missing required field: provider (or model)",
            ));
        }
        if !body["query"].is_string() {
            return Err(SearchError::new(400, "Missing required field: query"));
        }
        // Only the selected name participates in validation and routing.
        if let Some(fields) = body.as_object_mut() {
            fields.remove(if fallback { "provider" } else { "model" });
        }
        let mut input: Self =
            serde_json::from_value(body).map_err(|_| SearchError::new(400, "Invalid search request"))?;
        let whitespace = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
        if input
            .query
            .chars()
            .any(|c| matches!(c, '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f' | '\x7f'))
        {
            return Err(SearchError::new(
                400,
                "Query contains invalid control characters",
            ));
        }
        let normalized = ComposingNormalizer::new_nfkc().normalize(&input.query);
        let query = normalized.trim_matches(whitespace);
        if query.is_empty() {
            return Err(SearchError::new(400, "Missing required field: query"));
        }
        input.query = query
            .split(whitespace)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if input.query.is_empty() {
            return Err(SearchError::new(400, "Query is empty after normalization"));
        }
        if let Some(opts) = input.provider_options.as_mut() {
            for field in [&mut opts.base_url, &mut opts.cx, &mut opts.depth, &mut opts.cursor, &mut opts.query_type] {
                *field = field.as_deref().and_then(trim_setting).map(str::to_owned);
            }
        }
        let opts = input.provider_options.as_ref();
        let fields = [
            input.country.as_deref(),
            input.language.as_deref(),
            input.time_range.as_deref(),
            opts.and_then(|o| o.cx.as_deref()),
            opts.and_then(|o| o.cursor.as_deref()),
        ];
        if fields.into_iter().flatten().any(invalid)
            || input.domain_filter.iter().flatten().any(|d| {
                let host = d.strip_prefix('-').unwrap_or(d);
                invalid(host)
                    || host.contains(['/', '\\', ':', '@', '?', '#', ','])
                    || host.contains(char::is_whitespace)
            })
            || input
                .content_options
                .as_ref()
                .and_then(|c| c.format.as_deref())
                .is_some_and(|f| !matches!(f, "markdown" | "html" | "text"))
        {
            return Err(SearchError::new(400, "Invalid search options"));
        }
        Ok(input)
    }

    pub(in super::super) fn requested(&self) -> &str {
        self.provider
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(self.model.as_deref())
            .unwrap_or_default()
    }

    pub(super) fn chat_limit(&self) -> usize {
        match &self.max_results {
            Some(ResultLimit::Number(n)) if n.is_finite() && *n > 0.0 => n.floor() as usize,
            _ => 10,
        }
    }

    pub(super) fn supports(id: &str) -> bool {
        dedicated(id).is_some()
    }
    pub(super) fn plan(&self, member: &str) -> Result<Plan<'_>, SearchError> {
        let config = dedicated(member).ok_or(SearchError::new(
            400,
            "Provider does not support dedicated web search",
        ))?;
        let kind = self
            .search_type
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(config.kinds[0]);
        if !config.kinds.contains(&kind) {
            return Err(SearchError::new(400, "Unsupported search type"));
        }
        // Dedicated providers coerce numeric strings; chat uses Number.isFinite instead.
        let limit = match &self.max_results {
            None | Some(ResultLimit::Number(0.0)) => 5.0,
            Some(ResultLimit::Number(n)) => *n,
            Some(ResultLimit::Text(text)) => text
                .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .parse::<f64>()
                .map_err(|_| SearchError::new(400, "Invalid result limit"))?,
        };
        if !limit.is_finite() || limit <= 0.0 {
            return Err(SearchError::new(400, "Invalid result limit"));
        }
        let limit = limit.min(config.cap as f64);
        // Resolve per combo member: TinyFish ignores strings and non-positive or fractional offsets.
        let offset = match self.offset.as_ref() {
            None => 0,
            Some(value) if member == "tinyfish" => match value.as_f64() {
                Some(n) if n > 0.0 && n.fract() == 0.0 => n as usize,
                _ => 0,
            },
            Some(value) => safe_count(value)
                .and_then(|n| usize::try_from(n).ok())
                .ok_or(SearchError::new(400, "Invalid offset"))?,
        };
        if let Some(opts) = &self.provider_options {
            if (opts.cx.is_some() && member != "google-pse")
                || (opts.depth.is_some() && member != "linkup")
                || ((opts.query_type.is_some() || opts.cursor.is_some()) && member != "xquik")
            {
                return Err(SearchError::new(400, "Invalid provider options"));
            }
        }
        match member {
            "desearch" if offset > 100 => {
                return Err(SearchError::new(
                    400,
                    "Desearch search offset must be an integer between 0 and 100",
                ));
            }
            "tinyfish" if offset >= 110 => {
                return Err(SearchError::new(
                    400,
                    "TinyFish search offset exceeds available pages",
                ));
            }
            "tinyfish" if (offset % PAGE) as f64 + limit > PAGE as f64 => {
                return Err(SearchError::new(
                    400,
                    "TinyFish search offset and max_results must fit within one page",
                ));
            }
            _ => {}
        }
        Ok(Plan {
            config,
            input: self,
            kind,
            limit,
            offset,
        })
    }
}

// Secret placement only: never put an actual key into a draft or its URL.
pub(super) enum SearchAuth {
    Anonymous,
    Header(&'static str),
    Bearer,
    Query(&'static str),
}

pub(super) struct SearchDraft {
    pub(super) method: http::Method,
    pub(super) url: url::Url,
    pub(super) headers: http::HeaderMap,
    pub(super) local_origin: Option<String>,
    pub(super) operator_search: bool,
    pub(super) auth: SearchAuth,
    pub(super) body: Option<Value>,
}

fn linkup_start(today: chrono::NaiveDate, range: &str) -> Option<chrono::NaiveDate> {
    use chrono::{Datelike, Days, Months};
    match range {
        "day" => today.pred_opt(),
        "week" => today.checked_sub_days(Days::new(7)),
        "month" | "year" => {
            // JS rolls excess days forward rather than clamping to month end.
            let months = if range == "month" { 1 } else { 12 };
            today
                .with_day(1)?
                .checked_sub_months(Months::new(months))?
                .checked_add_days(Days::new(u64::from(today.day0())))
        }
        _ => Some(today),
    }
}

pub(super) struct Plan<'a> {
    config: Config,
    pub(super) input: &'a Input,
    pub(super) kind: &'a str,
    limit: f64,
    pub(super) offset: usize,
}

impl Plan<'_> {
    pub(super) fn id(&self) -> &'static str {
        self.config.id
    }
    pub(super) fn query(&self) -> &str {
        &self.input.query
    }
    pub(super) fn timeout_ms(&self, elapsed_ms: u64) -> u64 {
        let cap = if self.id() == "jina-reader" {
            20_000
        } else {
            10_000
        };
        GLOBAL_MS.saturating_sub(elapsed_ms).max(1000).min(cap)
    }

    pub(super) fn prepare(
        &self,
        now: DateTime<Utc>,
        extra: &Value,
    ) -> Result<SearchDraft, SearchError> {
        use SearchAuth::{Bearer, Header, Query};
        let id = self.id();
        let news = self.kind == "news";
        let api_key = Header("x-api-key");
        let mut local_origin = None;
        let mut operator_search = false;
        let searx;
        let (endpoint, auth) = match id {
            "glm" => ("https://api.z.ai/api/mcp/web_search_prime/mcp", Bearer),
            "searxng" => {
                let custom = self
                    .input
                    .provider_options
                    .as_ref()
                    .and_then(|o| o.base_url.as_deref());
                let configured_env = std::env::var("SEARXNG_URL").ok();
                let configured = configured_env
                    .as_deref()
                    .and_then(trim_setting)
                    .unwrap_or("http://localhost:8888/search");
                operator_search = custom.is_none() && configured_env.as_deref().and_then(trim_setting).is_some();
                let base = custom.unwrap_or(configured).trim_end_matches('/');
                searx = if base.ends_with("/search") {
                    base.to_owned()
                } else {
                    format!("{base}/search")
                };
                let parsed =
                    url::Url::parse(&searx).map_err(|_| SearchError::new(400, "Invalid baseUrl"))?;
                if !matches!(parsed.scheme(), "http" | "https")
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                    || parsed.query().is_some()
                    || parsed.fragment().is_some()
                    || !parsed.has_host()
                {
                    return Err(SearchError::new(400, "Invalid baseUrl"));
                }
                if custom.is_none() && !crate::open_sse::lib::public_proxy_host(&parsed) {
                    local_origin = Some(parsed.origin().ascii_serialization());
                }
                (searx.as_str(), SearchAuth::Anonymous)
            }
            "brave-search" => (
                if news {
                    "https://api.search.brave.com/res/v1/news/search"
                } else {
                    "https://api.search.brave.com/res/v1/web/search"
                },
                Header("x-subscription-token"),
            ),
            "desearch" => ("https://api.desearch.ai/web", Header("authorization")),
            "exa" => ("https://api.exa.ai/search", api_key),
            "google-pse" => ("https://www.googleapis.com/customsearch/v1", Query("key")),
            "jina-reader" => ("https://s.jina.ai", Bearer),
            "linkup" => ("https://api.linkup.so/v1/search", Bearer),
            "ollama-search" => ("https://ollama.com/api/web_search", Bearer),
            "searchapi" => ("https://www.searchapi.io/api/v1/search", Query("api_key")),
            "serper" => (
                if news {
                    "https://google.serper.dev/news"
                } else {
                    "https://google.serper.dev/search"
                },
                api_key,
            ),
            "tavily" => ("https://api.tavily.com/search", Bearer),
            "tinyfish" => ("https://api.search.tinyfish.ai", api_key),
            "xquik" => ("https://xquik.com/api/v1/x/tweets/search", api_key),
            "youcom" => ("https://ydc-index.io/v1/search", api_key),
            _ => return Err(SearchError::new(503, "Fixed search endpoint unavailable")),
        };
        let mut url = url::Url::parse(endpoint).map_err(|_| SearchError::upstream())?;
        let mut headers = http::HeaderMap::new();
        let q = self.query();
        if id == "jina-reader" {
            if matches!(q, "." | "..") {
                return Err(SearchError::new(400, "Invalid search path"));
            }
            url.set_path(&format!("/{}", component(q)));
            headers.insert(
                "x-respond-with",
                http::HeaderValue::from_static("no-content"),
            );
        }
        let input = self.input;
        let options = input.provider_options.as_ref();
        let setting = |key: &str, select: fn(&Options) -> &Option<String>| {
            options
                .and_then(|opts| select(opts).as_deref())
                .or_else(|| extra[key].as_str().and_then(trim_setting))
        };
        let country = input.country.as_deref();
        let language = input.language.as_deref();
        let range = input.time_range.as_deref().filter(|r| *r != "any");
        let mut includes = Vec::new();
        let mut excludes = Vec::new();
        for domain in input.domain_filter.iter().flatten() {
            if let Some(host) = domain.strip_prefix('-') {
                excludes.push(host);
            } else {
                includes.push(domain.as_str());
            }
        }
        let n = if self.limit.fract() == 0.0 {
            json!(self.limit as usize)
        } else {
            json!(self.limit)
        };
        let offset = self.offset;
        let body = match id {
            "glm" => Some(
                json!({"jsonrpc":"2.0","id":format!("9r-{}",now.timestamp_millis()),"method":"tools/call","params":{"name":"web_search_prime","arguments":{"search_query":q,"count":n}}}),
            ),
            "serper" => {
                let mut body = json!({"q":q,"num":n});
                if let Some(c) = country {
                    body["gl"] = json!(c.to_lowercase());
                }
                if let Some(l) = language {
                    body["hl"] = json!(l);
                }
                Some(body)
            }
            "exa" | "linkup" | "tavily" => {
                let mut body = match id {
                    "exa" => {
                        let mut body = json!({"query":q,"numResults":n,"type":"auto","text":true,"highlights":true});
                        if news {
                            body["category"] = json!("news");
                        }
                        body
                    }
                    "linkup" => {
                        let depth = setting("depth", |o| &o.depth)
                            .filter(|d| matches!(*d, "fast" | "standard" | "deep"))
                            .unwrap_or("standard");
                        let mut body = json!({"q":q,"depth":depth,"outputType":"searchResults","maxResults":n});
                        if let Some(r) = range {
                            let today = now.date_naive();
                            let start = linkup_start(today, r).ok_or_else(SearchError::upstream)?;
                            body["fromDate"] = json!(start.to_string());
                            body["toDate"] = json!(today.to_string());
                        }
                        body
                    }
                    _ => {
                        let topic = if news { "news" } else { "general" };
                        let mut body = json!({"query":q,"max_results":n,"topic":topic});
                        if let Some(c) = country {
                            body["country"] = json!(c);
                        }
                        body
                    }
                };
                let (inc, exc) = if id == "tavily" {
                    ("include_domains", "exclude_domains")
                } else {
                    ("includeDomains", "excludeDomains")
                };
                if !includes.is_empty() {
                    body[inc] = json!(includes);
                }
                if !excludes.is_empty() {
                    body[exc] = json!(excludes);
                }
                Some(body)
            }
            "ollama-search" => {
                let mut body = json!({"query":q,"max_results":n});
                if let Some(c) = country {
                    body["country"] = json!(c);
                }
                if let Some(l) = language {
                    body["language"] = json!(l);
                }
                Some(body)
            }
            _ => {
                let mut qp = url.query_pairs_mut();
                let mut add = |key: &str, value: &str| {
                    qp.append_pair(key, value);
                };
                let count = self.limit.to_string();
                let page = || (offset as f64 / self.limit).floor() as usize;
                match id {
                    "searxng" => {
                        add("q", q);
                        add("format", "json");
                        add("categories", if news { "news" } else { "general" });
                        if let Some(l) = language {
                            add("language", l);
                        }
                        if let Some(r) = range {
                            add("time_range", r);
                        }
                        if offset > 0 {
                            add("pageno", &page().saturating_add(1).to_string());
                        }
                    }
                    "brave-search" => {
                        add("q", q);
                        add("count", &count);
                        if let Some(c) = country {
                            add("country", c);
                        }
                        if let Some(l) = language {
                            add("search_lang", l);
                        }
                    }
                    "desearch" => {
                        add("query", q);
                        if input.offset.is_some() {
                            add("start", &offset.to_string());
                        }
                    }
                    "jina-reader" | "google-pse" | "searchapi" => {
                        if id == "google-pse" {
                            let cx = setting("cx", |o| &o.cx)
                                .filter(|s| !invalid(s))
                                .ok_or(SearchError::new(
                                    400,
                                    "Google Programmable Search requires both apiKey and cx",
                                ))?;
                            add("cx", cx);
                        }
                        if id == "searchapi" {
                            add("engine", if news { "google_news" } else { "google" });
                        }
                        if id != "jina-reader" {
                            add("q", q);
                        }
                        if id != "searchapi" {
                            add("num", &count);
                        }
                        if id == "jina-reader" {
                            for site in includes {
                                add("site", site);
                            }
                            if news {
                                add("type", "news");
                            }
                        }
                        if let Some(c) = country {
                            add("gl", &c.to_lowercase());
                        }
                        if let Some(l) = language {
                            add("hl", l);
                        }
                        if id == "google-pse" {
                            match range {
                                Some("day") => add("dateRestrict", "d1"),
                                Some("week") => add("dateRestrict", "w1"),
                                Some("month") => add("dateRestrict", "m1"),
                                Some("year") => add("dateRestrict", "y1"),
                                _ => {}
                            }
                            if offset > 0 {
                                add("start", &(offset.min(90) + 1).to_string());
                            }
                        } else if id == "searchapi" && offset > 0 {
                            add("page", &page().saturating_add(1).to_string());
                        }
                    }
                    "xquik" => {
                        add("q", q);
                        add("limit", &count);
                        if let Some(c) = setting("cursor", |o| &o.cursor) {
                            if invalid(c) {
                                return Err(SearchError::new(400, "Invalid search options"));
                            }
                            add("cursor", c);
                        }
                        if let Some(t) = setting("queryType", |o| &o.query_type) {
                            if !matches!(t, "Latest" | "Top") {
                                return Err(SearchError::new(400, "Xquik queryType must be Latest or Top"));
                            }
                            add("queryType", t);
                        }
                        if let Some(l) = language {
                            add("language", l);
                        }
                    }
                    "youcom" | "tinyfish" => {
                        add("query", q);
                        if id == "youcom" {
                            add("count", &count);
                            if let Some(r) = range {
                                add("freshness", r);
                            }
                            if offset > 0 {
                                add("offset", &page().min(9).to_string());
                            }
                            if let Some(c) = country {
                                add("country", c);
                            }
                        } else {
                            if self.kind != "web" {
                                add("domain_type", self.kind);
                            }
                            if let Some(c) = country {
                                add("location", c);
                            }
                        }
                        if let Some(l) = language {
                            add("language", l);
                        }
                        if !includes.is_empty() {
                            add("include_domains", &includes.join(","));
                        }
                        if !excludes.is_empty() {
                            add("exclude_domains", &excludes.join(","));
                        }
                        if id == "tinyfish" {
                            if offset > 0 {
                                add("page", &(offset / PAGE).to_string());
                            }
                        } else if let Some(content) = input
                            .content_options
                            .as_ref()
                            .filter(|c| c.full_page == Some(true))
                        {
                            add("livecrawl", self.kind);
                            add(
                                "livecrawl_formats",
                                if content.format.as_deref() == Some("markdown") {
                                    "markdown"
                                } else {
                                    "html"
                                },
                            );
                        }
                    }
                    _ => return Err(SearchError::upstream()),
                }
                None
            }
        };
        let (method, name) = if body.is_some() {
            (http::Method::POST, http::header::CONTENT_TYPE)
        } else {
            (http::Method::GET, http::header::ACCEPT)
        };
        headers.insert(name, http::HeaderValue::from_static("application/json"));
        Ok(SearchDraft {
            method,
            url,
            headers,
            local_origin,
            operator_search,
            auth,
            body,
        })
    }

    pub(super) fn finish(
        &self,
        status: u16,
        bytes: &[u8],
        now: DateTime<Utc>,
        ms: u64,
    ) -> Result<Value, SearchError> {
        if !(200..300).contains(&status) {
            return Err(if (400..600).contains(&status) {
                SearchError::new(status, "Search provider returned an error")
            } else {
                SearchError::upstream()
            });
        }
        let id = self.id();
        let bytes = if id == "searxng" {
            bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)
        } else {
            bytes
        };
        let data: Value = serde_json::from_slice(bytes).map_err(|err| match id {
            "searxng" if err.is_eof() => SearchError::new(502, "searxng error: Unexpected end of JSON input"),
            "searxng" => SearchError::new(502, "searxng error: Invalid JSON response"),
            _ => SearchError::upstream(),
        })?;
        let news = self.kind == "news";
        let failed = |v: &Value| {
            ["error", "errors"].iter().any(|key| match &v[*key] {
                Value::Null | Value::Bool(false) => false,
                Value::String(s) => !s.trim().is_empty(),
                Value::Array(items) => !items.is_empty(),
                _ => true,
            })
                || v["success"] == false
                || (matches!(id, "tavily" | "glm")
                    && match &v["status"] {
                        Value::Null => false,
                        Value::Number(n) => n.as_u64().is_none_or(|code| (400..600).contains(&code)),
                        Value::String(s) => s.trim().parse::<f64>().is_ok_and(|code| {
                            code.fract() == 0.0 && (400.0..600.0).contains(&code)
                        }),
                        _ => true,
                    })
                || v["status"].as_str().is_some_and(|s| {
                    ["error", "failed", "failure"]
                        .iter()
                        .any(|name| s.trim().eq_ignore_ascii_case(name))
                })
        };
        let glm_failed = |v: &Value| {
            failed(v) || v.get("isError").is_some_and(|flag| flag.as_bool() != Some(false))
        };
        let data = if id == "glm" {
            let result = &data["result"];
            if glm_failed(&data)
                || glm_failed(result)
                || (!result.is_null() && !result.is_object())
                || (!result["content"].is_null() && !result["content"].is_array())
            {
                return Err(SearchError::upstream());
            }
            match result["content"].as_array().and_then(|items| items.first()) {
                Some(item) => {
                    let text = item["text"].as_str().ok_or_else(SearchError::upstream)?;
                    serde_json::from_str(text).map_err(|_| SearchError::upstream())?
                }
                None => data,
            }
        } else {
            data
        };
        let array = |key: &str| data[key].as_array();
        let (rows, total) = match id {
            "serper" => (
                array(if news { "news" } else { "organic" }),
                data["searchParameters"]["totalResults"].as_number().cloned().map(Value::Number),
            ),
            "brave-search" => {
                let section = if !news {
                    &data["web"]
                } else if data["news"].is_null() {
                    &data
                } else {
                    &data["news"]
                };
                (
                    section["results"].as_array(),
                    reported_total(&section["totalCount"]),
                )
            }
            "desearch" => (array("data"), None),
            "tinyfish" => (array("results"), reported_total(&data["total_results"])),
            "google-pse" => (array("items"), {
                let primary = &data["searchInformation"]["totalResults"];
                count(if primary.is_null() {
                    &data["queries"]["request"][0]["totalResults"]
                } else {
                    primary
                })
            }),
            "xquik" => (array("tweets"), None),
            _ => {
                let rows = match id {
                    "jina-reader" => array("data"),
                    "youcom" => data["results"][self.kind].as_array(),
                    "searchapi" => array("organic_results").or_else(|| array("top_stories")),
                    "glm" => array("results")
                        .or_else(|| array("news"))
                        .or_else(|| data.as_array()),
                    "ollama-search" => array("results").or_else(|| data.as_array()),
                    _ => array("results"),
                };
                let mut total = rows.map(|r| Value::from(r.len()));
                if id == "searchapi" {
                    total = count(&data["search_information"]["total_results"]).or(total);
                }
                (rows, total)
            }
        };
        if failed(&data)
            || (id == "glm" && glm_failed(&data))
            || (id == "tavily" && !data["detail"].is_null())
            || (id == "searchapi" && failed(&data["search_metadata"]))
            || (id == "brave-search" && failed(&data[self.kind]))
            || (id == "youcom" && failed(&data["results"]))
        {
            return Err(SearchError::upstream());
        }
        if id == "searxng" {
            if data.is_null() {
                return Err(SearchError::new(502, "searxng error: Invalid response"));
            }
            // Validate the whole page before slicing, without projecting unused rows.
            if let Some(items) = rows {
                for row in items {
                    if row.is_null() || (truthy(&row["url"]) && !row["url"].is_string()) {
                        return Err(SearchError::new(502, "searxng error: Invalid result URL"));
                    }
                }
            }
        }
        // Missing lists have provider-specific totals; malformed lists still fail.
        let (rows, total): (&[Value], _) = match rows {
            Some(items) => (items, total),
            None if id == "searxng" => (&[], Some(Value::from(0))),
            None if data.is_object() => {
                let missing = match id {
                    "tavily" => data["results"].is_null(),
                    "glm" => data.get("results").is_none() && data.get("news").is_none(),
                    "serper" => data.get(if news { "news" } else { "organic" }).is_none(),
                    "brave-search" => {
                        let section = if news {
                            Some(data.get("news").filter(|v| !v.is_null()).unwrap_or(&data))
                        } else {
                            data.get("web")
                        };
                        section.is_none_or(|v| {
                            v.is_object() && !failed(v) && v.get("results").is_none()
                        })
                    }
                    "desearch" | "jina-reader" => data.get("data").is_none(),
                    "google-pse" => data.get("items").is_none(),
                    "searchapi" => {
                        data.get("organic_results").is_none() && data.get("top_stories").is_none()
                    }
                    "youcom" => data
                        .get("results")
                        .is_none_or(|v| v.is_object() && !failed(v) && v.get(self.kind).is_none()),
                    "xquik" => data.get("tweets").is_none(),
                    _ => data.get("results").is_none(),
                };
                if !missing {
                    return Err(SearchError::upstream());
                }
                let total = match id {
                    "tinyfish" | "google-pse" => total,
                    "glm" | "linkup" | "searchapi" | "youcom" | "ollama-search" => {
                        total.or(Some(Value::from(0)))
                    }
                    _ => None,
                };
                (&[], total)
            }
            None => return Err(SearchError::upstream()),
        };
        // Preserve source ranks within the upstream page, even after local slicing.
        let skip = if id == "tinyfish" {
            self.offset % PAGE
        } else {
            0
        };
        let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        let results = rows
            .iter()
            .enumerate()
            .skip(skip)
            .take((skip as f64 + self.limit) as usize - skip)
            .map(|(i, row)| self.item(row, i + 1, &stamp))
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = json!({"provider":id,"query":self.query(),"results":results,"answer":null,
            "usage":{"queries_used":1,"search_cost_usd":self.config.usd},
            "metrics":{"response_time_ms":ms,"upstream_latency_ms":ms,"total_results_available":total},"errors":[]});
        if id == "xquik" {
            out["usage"]["provider_credits_used"] = json!(results.len());
            out["pagination"] = json!({"has_more":data["has_next_page"] == true,"next_cursor":text(&data, &["/next_cursor"])});
        }
        Ok(out)
    }

    fn item(&self, row: &Value, rank: usize, stamp: &str) -> Result<Value, SearchError> {
        if self.id() != "searxng" && !row.is_object() {
            return Err(SearchError::upstream());
        }
        let get = |paths: &[&str]| text(row, paths);
        let id = self.id();
        let mut title = get(&["/title"]).unwrap_or_default().to_owned();
        let mut url = get(
            if matches!(id, "desearch" | "google-pse" | "searchapi" | "serper") {
                &["/link"]
            } else {
                &["/url"]
            },
        )
        .unwrap_or_default()
        .to_owned();
        let mut author = None;
        let mut image = None;
        let mut source = None;
        let mut icon = None;
        let mut full = None;
        let mut format = "text";
        let mut score = None;
        let mut date = Value::Null;
        let mut snippet = get(&["/snippet"]).unwrap_or_default().to_owned();
        match id {
            "brave-search" | "jina-reader" => {
                snippet = get(&["/description"]).unwrap_or_default().into();
                if id == "brave-search" {
                    date = published_at(row, &["page_age", "age"]);
                    icon = get(&["/meta_url/favicon", "/favicon"]);
                } else {
                    date = published_at(row, &["date"]);
                }
            }
            "serper" | "searchapi" => {
                if snippet.is_empty() {
                    snippet = get(&["/description"]).unwrap_or_default().into();
                }
                if id == "searchapi" {
                    date = published_at(row, &["date", "published_at"]);
                    icon = get(&["/favicon"]);
                    author = get(&["/source"]).map(str::to_owned);
                    image = get(&["/thumbnail"]);
                } else {
                    date = published_at(row, &["date"]);
                }
            }
            "exa" | "tavily" => {
                score = row["score"].as_f64().map(|s| s.clamp(0., 1.));
                if id == "exa" {
                    full = get(&["/text"]);
                    snippet = get(&["/highlights/0"])
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            String::from_utf16_lossy(
                                &full
                                    .unwrap_or_default()
                                    .encode_utf16()
                                    .take(300)
                                    .collect::<Vec<_>>(),
                            )
                        });
                    date = published_at(row, &["publishedDate"]);
                    icon = get(&["/favicon"]);
                    author = get(&["/author"]).map(str::to_owned);
                    image = get(&["/image"]);
                } else {
                    full = get(&["/raw_content"]);
                    snippet = get(&["/content"]).unwrap_or_default().into();
                    date = published_at(row, &["published_date"]);
                }
            }
            "google-pse" => {
                image = get(&[
                    "/pagemap/cse_image/0/src",
                    "/pagemap/cse_thumbnail/0/src",
                    "/pagemap/metatags/0/og:image",
                ])
            }
            "tinyfish" => {
                date = published_at(row, &["date"]);
                source = get(&["/publisher"]).map(str::to_owned);
                author = joined(&row["authors"]);
            }
            "searxng" => {}
            "linkup" | "ollama-search" => {
                if let Some(s) = get(&["/content"]) {
                    snippet = s.into();
                }
                full = get(&["/content"]);
                match id {
                    "linkup" => {
                        if let Some(name) = get(&["/name"]) {
                            title = name.into();
                        }
                        source = Some(get(&["/type"]).unwrap_or("web").into());
                        image = get(&["/image_url", "/imageUrl"]);
                    }
                    _ => {
                        date = published_at(row, &["published_at"]);
                        source = get(&["/source"]).map(str::to_owned);
                    }
                }
            }
            "youcom" => {
                snippet = row["snippets"]
                    .as_array()
                    .and_then(|a| a.iter().find_map(Value::as_str))
                    .or_else(|| get(&["/description"]))
                    .unwrap_or_default()
                    .into();
                date = published_at(row, &["page_age"]);
                source = Some(self.kind.into());
                image = get(&["/thumbnail_url"]);
                icon = get(&["/favicon_url"]);
                format = if row["markdown"].is_string() {
                    "markdown"
                } else {
                    "html"
                };
                full = row[format].as_str().filter(|s| !s.is_empty());
            }
            "xquik" => {
                let username = get(&["/author/username"]);
                let tweet = get(&["/id"]).map(str::to_owned).or_else(|| {
                    row["id"]
                        .as_u64()
                        .filter(|n| *n != 0)
                        .map(|n| n.to_string())
                });
                url = tweet
                    .map(|t| {
                        format!(
                            "https://x.com/{}/status/{}",
                            username.map(component).unwrap_or_else(|| "i/web".into()),
                            component(&t)
                        )
                    })
                    .unwrap_or_default();
                author = username
                    .map(|u| format!("@{u}"))
                    .or_else(|| get(&["/author/name"]).map(str::to_owned));
                title = author
                    .as_ref()
                    .map(|a| format!("{a} on X"))
                    .unwrap_or_else(|| "X post".into());
                full = get(&["/text"]);
                snippet = full.unwrap_or_default().into();
                date = json!(get(&["/createdAt"]));
                source = Some("x_post".into());
                image = row["media"]
                    .as_array()
                    .and_then(|a| a.iter().find_map(|v| v["mediaUrl"].as_str()))
                    .filter(|s| !s.is_empty());
            }
            "glm" => {
                url = get(&["/link", "/url"]).unwrap_or_default().into();
                snippet = get(&["/content"]).unwrap_or_default().into();
                date = published_at(row, &["publish_date", "published_at"]);
                icon = get(&["/icon"]);
                source = get(&["/media"]).map(str::to_owned);
            }
            "perplexity" => date = published_at(row, &["date", "last_updated"]),
            "desearch" => {}
            _ => return Err(SearchError::upstream()),
        }
        let content =
            full.map(|s| json!({"format":format,"text":s,"length":s.encode_utf16().count()}));
        let mut result = json!({"title":title,"url":url,"snippet":snippet,"position":rank,"score":score,
            "published_at":date,"favicon_url":icon,"content":content,"provider_raw":null,
            "metadata":{"author":author,"language":null,"source_type":source,"image_url":image},
            "citation":{"provider":id,"retrieved_at":stamp,"rank":rank}});
        if id == "searxng" {
            let pick = |keys: &[&str]| {
                keys.iter().map(|key| &row[*key]).find(|v| truthy(v)).cloned()
            };
            result["title"] = pick(&["title"]).unwrap_or_else(|| json!(""));
            result["snippet"] = pick(&["content", "snippet"]).unwrap_or_else(|| json!(""));
            result["published_at"] = pick(&["publishedDate", "published_date"]).unwrap_or_default();
            result["metadata"]["image_url"] = pick(&["thumbnail", "img_src"]).unwrap_or_default();
            result["metadata"]["source_type"] = match row["engines"].as_array() {
                Some(items) => {
                    let names = items.iter().map(join_item).collect::<Vec<_>>().join(", ");
                    json!((!names.is_empty()).then_some(names))
                }
                None => pick(&["engine", "category"]).unwrap_or_default(),
            };
        }
        if !url.is_empty() {
            let display = url
                .strip_prefix("https://")
                .or_else(|| url.strip_prefix("http://"))
                .map(|s| s.strip_prefix("www.").unwrap_or(s))
                .unwrap_or(&url);
            result["display_url"] = json!(display.split('?').next());
        }
        Ok(result)
    }
}

// Check both URL components and form values without changing the returned text.
pub(super) fn reflects_key(text: &str, key: &str) -> bool {
    const URL_LAYERS: usize = 2;
    if text.len() < key.len() {
        return false;
    }
    if text.contains(key) {
        return true;
    }
    let mut current = std::borrow::Cow::Borrowed(text);
    for _ in 0..URL_LAYERS {
        if key.contains(' ')
            && current.contains('+')
            && decode_component(&current, true).contains(key)
        {
            return true;
        }
        if !current.contains('%') {
            break;
        }
        let decoded = decode_component(&current, false);
        if decoded == current {
            break;
        }
        if decoded.contains(key) {
            return true;
        }
        current = std::borrow::Cow::Owned(decoded);
    }
    false
}

fn decode_component(text: &str, form: bool) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let [b'%', hi, lo, ..] = &bytes[i..] {
            if let (Some(h), Some(l)) = ((*hi as char).to_digit(16), (*lo as char).to_digit(16)) {
                decoded.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        decoded.push(if form && bytes[i] == b'+' {
            b' '
        } else {
            bytes[i]
        });
        i += 1;
    }
    String::from_utf8(decoded)
        .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
}

// Inspect decoded fields after projection, including joined text and pagination.
pub(super) fn checked_output(out: Value, key: &str) -> Result<Value, SearchError> {
    fn reflected(value: &Value, key: &str) -> bool {
        match value {
            Value::String(s) => reflects_key(s, key),
            Value::Number(n) => n.to_string().contains(key),
            Value::Array(items) => items.iter().any(|item| reflected(item, key)),
            Value::Object(fields) => fields
                .iter()
                .any(|(name, item)| reflects_key(name, key) || reflected(item, key)),
            _ => false,
        }
    }
    if key.is_empty() || reflected(&out, key) {
        return Err(SearchError::upstream());
    }
    Ok(out)
}

// JavaScript truthiness for JSON values (empty arrays/objects are truthy).
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

// Array.prototype.join renders null/undefined entries as empty strings.
fn join_item(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        other => js_string(other),
    }
}

// String() coercion used by Array.prototype.join.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".into(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Array(items) => items.iter().map(join_item).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn published_at(row: &Value, keys: &[&str]) -> Value {
    keys.iter()
        .map(|key| &row[*key])
        .find(|v| match v {
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            _ => false,
        })
        .cloned()
        .unwrap_or_default()
}

fn reported_total(value: &Value) -> Option<Value> {
    (value.is_number() || value.is_string()).then(|| value.clone())
}

fn count(value: &Value) -> Option<Value> {
    if value.is_number() {
        return Some(value.clone());
    }
    let raw = value.as_str()?.trim();
    if raw.is_empty() {
        return Some(Value::from(0));
    }
    if let Ok(n) = raw.parse::<u64>() {
        return Some(Value::from(n));
    }
    serde_json::Number::from_f64(raw.parse().ok()?).map(Value::Number)
}

fn text<'a>(row: &'a Value, paths: &[&str]) -> Option<&'a str> {
    paths
        .iter()
        .find_map(|p| row.pointer(p)?.as_str().filter(|s| !s.is_empty()))
}

fn joined(value: &Value) -> Option<String> {
    let s = value
        .as_array()?
        .iter()
        .map(|item| item.as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join(", ");
    (!s.is_empty()).then_some(s)
}

fn component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
