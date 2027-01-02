use reqwest::{redirect::Policy, Client, Url};
use std::net::{IpAddr, SocketAddr};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    InvalidDestination,
    ProxyUnavailable,
    Timeout,
    Connection,
    DeliveryUnknown,
    Redirect,
    InvalidRequest,
    UnsupportedProvider,
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Upstream: {self:?}")
    }
}
impl std::error::Error for TransportError {}

// Only the operator may grant an exact local origin or select a trusted proxy.
#[derive(Default)]
pub struct NetworkPolicy<'a> {
    pub local_origin: Option<&'a str>,
    pub proxy: Option<&'a str>,
    pub unresolved_proxy: bool,
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a,b,c,_] = v.octets();
            !matches!((a,b,c), (0 | 10 | 127 | 224..=255,_,_) | (100,64..=127,_)
                | (169,254,_) | (172,16..=31,_) | (192,0,0 | 2) | (192,88,99)
                | (192,168,_) | (198,18 | 19,_) | (198,51,100) | (203,0,113))
                && v.octets() != [168,63,129,16]
        }
        IpAddr::V6(v) => {
            let [a,b,..] = v.segments();
            matches!(a, 0x2000..=0x3fff) && !matches!((a,b),
                (0x2001,0..=0x1ff | 0xdb8) | (0x2002,_) | (0x3fff,0..=0xfff))
        }
    }
}

pub(crate) fn valid_label(label: &str) -> bool {
    const MAX_LABEL: usize = 63;
    (1..=MAX_LABEL).contains(&label.len())
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

pub(crate) fn public_proxy_host(url: &Url) -> bool {
    use url::Host;

    match url.host() {
        Some(Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            if name == "localhost" {
                return false;
            }
            name.contains('.')
                && name.split('.').all(valid_label)
                && ![".internal", ".local", ".localhost"]
                    .iter()
                    .any(|suffix| name.ends_with(*suffix))
        }
        Some(Host::Ipv4(ip)) => public(ip.into()),
        Some(Host::Ipv6(ip)) => public(ip.into()),
        None => false,
    }
}

fn host(url: &Url) -> Result<&str, TransportError> {
    url.host_str().map(|s| s.trim_matches(&['[',']'][..]))
        .ok_or(TransportError::InvalidDestination)
}

async fn addresses(url: &Url, local: bool) -> Result<Vec<SocketAddr>, TransportError> {
    let name = host(url)?;
    let port = url.port_or_known_default().filter(|p| *p != 0)
        .ok_or(TransportError::InvalidDestination)?;
    let ips: Vec<_> = tokio::net::lookup_host((name, port)).await
        .map_err(|_| TransportError::Connection)?.collect();
    if ips.is_empty() || ips.iter().any(|a| if local { !a.ip().is_loopback() } else { !public(a.ip()) }) {
        return Err(TransportError::InvalidDestination);
    }
    Ok(ips)
}

pub(crate) fn bypass_proxy(url: &Url, patterns: &str) -> bool {
    let Some(name) = url.host_str() else { return false };
    patterns.split(',').map(str::trim).any(|pattern| {
        if pattern == "*" { return true; }
        let suffix = pattern.strip_prefix('.').unwrap_or(pattern).to_ascii_lowercase();
        !suffix.is_empty() && (name == suffix || name.strip_suffix(suffix.as_str())
            .is_some_and(|prefix| prefix.ends_with('.')))
    })
}

pub(crate) fn relay_headers(url: &Url) -> [(&'static str, String); 2] {
    use url::Position::{AfterQuery, BeforePath};

    [
        ("x-relay-target", url.origin().ascii_serialization()),
        ("x-relay-path", url[BeforePath..AfterQuery].to_owned()),
    ]
}

fn env_value(keys: &[&str]) -> Result<Option<String>, TransportError> {
    for key in keys {
        if let Some(value) = std::env::var_os(key).filter(|v| !v.is_empty()) {
            return value.into_string().map(Some).map_err(|_| TransportError::ProxyUnavailable);
        }
    }
    Ok(None)
}

fn env_proxy(scheme: &str) -> Result<Option<String>, TransportError> {
    match scheme {
        "https" => env_value(&["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]),
        "http" => env_value(&["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]),
        _ => Err(TransportError::InvalidDestination),
    }
}

// Carry host-dependent rules through the existing Option<String> boundary, never a URL fragment.
const ROUTE_PREFIX: &str = "\0proxy-route:";

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProxyRoute {
    pub connection: Option<String>,
    pub no_proxy: String,
    pub strict: bool,
    pub outbound: Option<String>,
    pub outbound_no_proxy: String,
}

impl ProxyRoute {
    pub(crate) fn encode(self) -> Result<Option<String>, TransportError> {
        use TransportError::ProxyUnavailable;
        if let Some(proxy) = &self.connection {
            proxy_endpoint(proxy)?;
            if self.no_proxy.is_empty() { return Ok(self.connection); }
        }
        if self.connection.is_none() && self.outbound.is_none() && env_proxy("https")?.is_none() {
            if self.strict { return Err(ProxyUnavailable); }
            if self.outbound_no_proxy.is_empty() || env_proxy("http")?.is_none() { return Ok(None); }
        }
        let data = serde_json::to_string(&self).map_err(|_| ProxyUnavailable)?;
        Ok(Some(format!("{ROUTE_PREFIX}{data}")))
    }

    fn select(self, url: &Url) -> Result<Option<String>, TransportError> {
        if let Some(proxy) = self.connection {
            if !bypass_proxy(url, &self.no_proxy) { return Ok(Some(proxy)); }
            if self.strict { return Err(TransportError::ProxyUnavailable); }
        }
        let excluded = if self.outbound_no_proxy.is_empty() {
            env_value(&["NO_PROXY", "no_proxy"])?.unwrap_or_default()
        } else {
            self.outbound_no_proxy
        };
        let proxy = if bypass_proxy(url, &excluded) {
            None
        } else if self.outbound.is_some() {
            self.outbound
        } else {
            env_proxy(url.scheme())?
        };
        if self.strict && proxy.is_none() { return Err(TransportError::ProxyUnavailable); }
        Ok(proxy)
    }
}

fn proxy_endpoint(raw: &str) -> Result<Url, TransportError> {
    use TransportError::ProxyUnavailable;
    if raw.contains(['\\', '`', '$']) || raw.chars().any(char::is_control) {
        return Err(ProxyUnavailable);
    }
    let raw = raw.trim();
    let normalized;
    let proxy = if raw.contains("://") { raw } else {
        if !raw.rsplit_once(':').is_some_and(|(_, port)| port.parse::<u16>().is_ok()) {
            return Err(ProxyUnavailable);
        }
        normalized = format!("http://{raw}");
        &normalized
    };
    let (_, authority) = proxy.split_once("://").ok_or(ProxyUnavailable)?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty() || authority.contains('/') || authority.ends_with(':')
        || proxy.contains(char::is_whitespace)
    {
        return Err(ProxyUnavailable);
    }
    let endpoint = Url::parse(proxy).map_err(|_| ProxyUnavailable)?;
    // Only anonymous CONNECT can cross a cleartext first hop.
    if !(endpoint.scheme() == "https" || endpoint.scheme() == "http" && !authority.contains('@'))
        || endpoint.port() == Some(0) || endpoint.path() != "/" || endpoint.query().is_some()
        || endpoint.fragment().is_some() || !public_proxy_host(&endpoint)
    {
        return Err(ProxyUnavailable);
    }
    Ok(endpoint)
}

const RELAY_PREFIX: &str = "\0relay-route:";

pub(crate) fn relay_route(kind: &str, raw: &str) -> Result<String, TransportError> {
    use TransportError::ProxyUnavailable;
    let (suffix, path) = match kind {
        "vercel" => (".vercel.app", "/"),
        "cloudflare" => (".workers.dev", "/"),
        "deno" => (".deno.net", "/"),
        "netlify" => (".netlify.app", "/.netlify/functions/relay"),
        _ => return Err(ProxyUnavailable),
    };
    let relay = Url::parse(raw).map_err(|_| ProxyUnavailable)?;
    let host = relay.domain().filter(|h| h.ends_with(suffix) && h.len() <= 253).ok_or(ProxyUnavailable)?;
    let canonical = format!("https://{host}{path}");
    if !public_proxy_host(&relay) || (raw != canonical && !(path == "/" && canonical.strip_suffix('/') == Some(raw))) {
        return Err(ProxyUnavailable);
    }
    Ok(format!("{RELAY_PREFIX}{canonical}"))
}

pub(crate) fn relay_auth(relay: &str) -> Result<Option<reqwest::header::HeaderValue>, TransportError> {
    use TransportError::ProxyUnavailable;
    let raw = match std::env::var("ROUTER9_RELAY_KEYS") {
        Err(std::env::VarError::NotPresent) => return Ok(None),
        Err(_) => return Err(ProxyUnavailable),
        Ok(v) => v,
    };
    let keys: std::collections::HashMap<String, String> = serde_json::from_str(&raw).map_err(|_| ProxyUnavailable)?;
    let Some(key) = keys.get(relay) else { return Ok(None) };
    if !(43..=128).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
        return Err(ProxyUnavailable);
    }
    let mut header = reqwest::header::HeaderValue::from_str(key).map_err(|_| ProxyUnavailable)?;
    header.set_sensitive(true);
    Ok(Some(header))
}

pub(crate) fn relay_permits(relay: &str) -> Result<Vec<String>, TransportError> {
    use TransportError::ProxyUnavailable;
    let raw = std::env::var("ROUTER9_RELAY_TARGETS").map_err(|_| ProxyUnavailable)?;
    let mut map: std::collections::HashMap<String, Vec<String>> = serde_json::from_str(&raw).map_err(|_| ProxyUnavailable)?;
    map.remove(relay).ok_or(ProxyUnavailable)
}

pub(crate) fn is_relay(route: &str) -> bool {
    route.starts_with(RELAY_PREFIX)
}

pub(crate) async fn refresh_request(route: &str, target: &Url) -> Result<reqwest::RequestBuilder, TransportError> {
    refresh_endpoint(route, target, reqwest::Method::POST).await
}

pub(crate) async fn refresh_endpoint(route: &str, target: &Url, method: reqwest::Method) -> Result<reqwest::RequestBuilder, TransportError> {
    let policy = NetworkPolicy { proxy: Some(route), ..Default::default() };
    provider_request(method, target, &policy, true).await
}

pub(crate) fn provider_route(url: &Url, policy: &NetworkPolicy<'_>, fixed: bool) -> Result<Option<Url>, TransportError> {
    use TransportError::ProxyUnavailable;
    let Some(raw) = policy.proxy.and_then(|s| s.strip_prefix(RELAY_PREFIX)) else {
        return proxy_for(url, policy);
    };
    if !fixed || policy.unresolved_proxy || policy.local_origin.is_some() || url.scheme() != "https"
        || !public_proxy_host(url) || url.fragment().is_some() || url.password().is_some() || !url.username().is_empty()
    { return Err(ProxyUnavailable); }
    let relay = Url::parse(raw).map_err(|_| ProxyUnavailable)?;
    if relay.scheme() != "https" || !public_proxy_host(&relay) || relay.origin() == url.origin()
        || relay.password().is_some() || !relay.username().is_empty() || relay.query().is_some() || relay.fragment().is_some()
    { return Err(ProxyUnavailable); }
    Ok(Some(relay))
}

pub(crate) async fn provider_request(method: reqwest::Method, url: &Url, policy: &NetworkPolicy<'_>, fixed: bool)
    -> Result<reqwest::RequestBuilder, TransportError>
{
    use TransportError::ProxyUnavailable;
    if !policy.proxy.is_some_and(is_relay) {
        return Ok(client(url, policy, fixed).await?.request(method, url.clone()));
    };
    let relay = provider_route(url, policy, fixed)?.ok_or(ProxyUnavailable)?;
    let [(target_header, origin), (path_header, route)] = relay_headers(url);
    addresses(url, false).await.map_err(|_| ProxyUnavailable)?;
    let pins = addresses(&relay, false).await.map_err(|_| ProxyUnavailable)?;
    let http = Client::builder().no_proxy().https_only(true).use_rustls_tls()
        .resolve_to_addrs(host(&relay)?, &pins).redirect(Policy::none()).retry(reqwest::retry::never())
        .build().map_err(|_| ProxyUnavailable)?;
    let mut path = reqwest::header::HeaderValue::from_str(&route).map_err(|_| ProxyUnavailable)?;
    path.set_sensitive(true);
    let auth = relay_auth(relay.as_str())?;
    let mut request = http.request(method, relay).header(target_header, origin).header(path_header, path);
    if let Some(key) = auth { request = request.header("x-9r-relay-key", key); }
    Ok(request)
}


/// Client for a route that may be a relay worker (media helpers).
pub(crate) async fn client_for(url: &Url, policy: &NetworkPolicy<'_>, fixed: bool) -> Result<Client, TransportError> {
    use TransportError::ProxyUnavailable;
    if !policy.proxy.is_some_and(is_relay) {
        return client(url, policy, fixed).await;
    }
    let relay = provider_route(url, policy, fixed)?.ok_or(ProxyUnavailable)?;
    addresses(url, false).await.map_err(|_| ProxyUnavailable)?;
    let pins = addresses(&relay, false).await.map_err(|_| ProxyUnavailable)?;
    Client::builder()
        .no_proxy()
        .https_only(true)
        .use_rustls_tls()
        .resolve_to_addrs(host(&relay)?, &pins)
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| ProxyUnavailable)
}

/// Sends through the active relay worker by retargeting the request.
pub(crate) async fn execute(
    http: Client,
    policy: &NetworkPolicy<'_>,
    request: reqwest::RequestBuilder,
    target: &Url,
) -> Result<reqwest::Response, TransportError> {
    use TransportError::{Connection, DeliveryUnknown, InvalidRequest, ProxyUnavailable};
    let mut built = request.build().map_err(|_| InvalidRequest)?;
    if policy.proxy.is_some_and(is_relay) {
        let relay = provider_route(target, policy, true)?.ok_or(ProxyUnavailable)?;
        let [(target_header, origin), (path_header, route)] = relay_headers(target);
        for (name, value) in [(target_header, origin), (path_header, route)] {
            let value = reqwest::header::HeaderValue::from_str(&value).map_err(|_| InvalidRequest)?;
            built.headers_mut().insert(name, value);
        }
        if let Some(key) = relay_auth(relay.as_str())? {
            built.headers_mut().insert("x-9r-relay-key", key);
        }
        *built.url_mut() = relay;
    }
    http.execute(built).await.map_err(|err| {
        if err.is_connect() { Connection } else { DeliveryUnknown }
    })
}

pub(crate) fn proxy_for(url: &Url, policy: &NetworkPolicy<'_>) -> Result<Option<Url>, TransportError> {
    use TransportError::ProxyUnavailable;
    if policy.unresolved_proxy { return Err(ProxyUnavailable); }
    if policy.proxy.is_some_and(|value| value.starts_with(RELAY_PREFIX)) { return Err(ProxyUnavailable); }
    let route = match policy.proxy {
        Some(value) => match value.strip_prefix(ROUTE_PREFIX) {
            Some(data) => serde_json::from_str::<ProxyRoute>(data).map_err(|_| ProxyUnavailable)?,
            None => return proxy_endpoint(value).map(Some),
        },
        None => ProxyRoute::default(),
    };
    route.select(url)?.as_deref().map(proxy_endpoint).transpose()
}

pub(crate) async fn private_search_client(url: &Url) -> Result<Client, TransportError> {
    use TransportError::*;
    let name = host(url)?;
    let port = url.port_or_known_default().filter(|p| *p != 0).ok_or(InvalidDestination)?;
    let pins: Vec<_> = tokio::net::lookup_host((name, port)).await.map_err(|_| Connection)?.collect();
    if pins.is_empty() || pins.iter().any(|addr| match addr.ip() {
        IpAddr::V4(ip) => !(ip.is_private() || ip.is_loopback()),
        IpAddr::V6(ip) => !(ip.is_unique_local() || ip.is_loopback()),
    }) { return Err(InvalidDestination); }
    Client::builder().no_proxy().use_rustls_tls().resolve_to_addrs(name, &pins)
        .redirect(Policy::none()).retry(reqwest::retry::never()).build().map_err(|_| InvalidRequest)
}

pub(crate) async fn internal_search_client(endpoint: &Url) -> Result<Client, TransportError> {
    use TransportError::ProxyUnavailable;
    let pins = addresses(endpoint, false).await.map_err(|_| ProxyUnavailable)?;
    Client::builder().no_proxy().https_only(true).use_rustls_tls()
        .resolve_to_addrs(host(endpoint)?, &pins)
        .redirect(Policy::none()).retry(reqwest::retry::never())
        .proxy(reqwest::Proxy::all(endpoint.clone()).map_err(|_| ProxyUnavailable)?)
        .build().map_err(|_| ProxyUnavailable)
}

pub(crate) async fn client(url: &Url, policy: &NetworkPolicy<'_>, fixed: bool) -> Result<Client, TransportError> {
    use TransportError::*;
    if policy.unresolved_proxy { return Err(ProxyUnavailable); }
    let local = policy.local_origin.is_some_and(|s| s == url.origin().ascii_serialization());
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(InvalidDestination);
    }
    let builder = Client::builder().no_proxy().retry(reqwest::retry::never()).redirect(Policy::none()).use_rustls_tls();
    if let Some(endpoint) = proxy_for(url, policy)? {
        // CONNECT delegates target DNS to the trusted proxy; never use it for custom hosts.
        if local || !fixed {
            return Err(ProxyUnavailable);
        }
        let pins = addresses(&endpoint, false)
            .await
            .map_err(|_| ProxyUnavailable)?;
        // Keep target validation, but never overwrite the proxy DNS pin for a shared hostname.
        addresses(url, false).await?;
        return builder
            .https_only(true)
            .resolve_to_addrs(host(&endpoint)?, &pins)
            .proxy(reqwest::Proxy::all(endpoint).map_err(|_| ProxyUnavailable)?)
            .build()
            .map_err(|_| ProxyUnavailable);
    }
    let pins = addresses(url, local).await?;
    builder.resolve_to_addrs(host(url)?, &pins).build().map_err(|_| InvalidRequest)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn loopback_requires_exact_operator_origin() {
        let target = Url::parse("http://127.0.0.1:8080/v1/chat/completions").unwrap();
        for local_origin in [None, Some("http://127.0.0.1:8081"), Some("https://127.0.0.1:8080"),
            Some("http://127.0.0.2:8080")] {
            let policy = NetworkPolicy { local_origin, ..Default::default() };
            assert!(matches!(client(&target, &policy, false).await, Err(TransportError::InvalidDestination)));
        }
        let policy = NetworkPolicy { local_origin: Some("http://127.0.0.1:8080"), ..Default::default() };
        assert!(client(&target, &policy, false).await.is_ok());
    }

    #[test]
    fn reserved_addresses() {
        for ip in ["127.0.0.1", "169.254.169.254", "100.64.0.1", "192.168.1.1", "::1",
            "::ffff:127.0.0.1", "fc00::1", "fe80::1", "64:ff9b::1", "2002:7f00:1::"] {
            assert!(!public(ip.parse().unwrap()));
        }
        assert!(public("1.1.1.1".parse().unwrap()));
    }
}


pub(crate) fn canonical_local_path(path: &std::path::Path) -> bool {
    if !path.is_absolute() { return false; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::path::{Component, Prefix};
        let mut parts = path.components();
        let Some(Component::Prefix(prefix)) = parts.next() else { return false };
        let drive = match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => return false,
        };
        if parts.next() != Some(Component::RootDir) { return false; }
        let mut expected = std::path::PathBuf::from(format!(r"\\?\{}:\", char::from(drive)));
        for part in parts {
            let Component::Normal(name) = part else { return false };
            let Some(text) = name.to_str() else { return false };
            if text.contains([':', '/', '\\']) || text.ends_with(['.', ' ']) { return false; }
            expected.push(name);
            if !expected.symlink_metadata().is_ok_and(|m| m.file_attributes() & 0x400 == 0) { return false; }
        }
        // Windows canonicalization adds a verbatim prefix to ordinary drive paths.
        path.canonicalize().is_ok_and(|actual| actual == expected)
    }
    #[cfg(not(windows))]
    { path.canonicalize().is_ok_and(|actual| actual == path) }
}
