// Port of src/mitm/server.js: TLS-intercepting proxy on :443. Each intercepted
// tool request is translated to the local router's OpenAI-shaped API or
// forwarded upstream as-is (passthrough).
use super::{cert, config, dns, handlers, logger, manager};
use super::handlers::kiro;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Response, StatusCode};
use axum::Router;
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::error::Error;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;

const LOCAL_PORT: u16 = 443;
const HOST_REWRITE: &[(&str, &str)] = &[("cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com")];
const INTERNAL_HEADER: (&str, &str) = ("x-request-source", "local");
const DNS_TTL: Duration = Duration::from_secs(5 * 60);
const DNS_SERVER: &str = "8.8.8.8:53";
const MAX_BODY: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct AppState {
    dir: PathBuf,
    router_base: String,
    api_key: String,
}

static TLS_CONFIGS: LazyLock<Mutex<HashMap<String, Arc<rustls::ServerConfig>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DEFAULT_TLS: LazyLock<Mutex<Option<Arc<rustls::ServerConfig>>>> =
    LazyLock::new(|| Mutex::new(None));
static DNS_CACHE: LazyLock<Mutex<HashMap<String, (IpAddr, Instant)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static CLIENTS: LazyLock<Mutex<HashMap<String, (reqwest::Client, Instant)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cert_der(pem: &str) -> Option<rustls::pki_types::CertificateDer<'static>> {
    let (_, parsed) = x509_parser::pem::parse_x509_pem(pem.as_bytes()).ok()?;
    Some(rustls::pki_types::CertificateDer::from(parsed.contents))
}

fn private_key(pem: &str) -> Option<rustls::pki_types::PrivateKeyDer<'static>> {
    use rustls::pki_types::pem::PemObject;
    rustls::pki_types::PrivateKeyDer::from_pem_slice(pem.as_bytes()).ok()
}

fn build_server_config(key_pem: &str, cert_pem: &str, chain: &[String]) -> Option<Arc<rustls::ServerConfig>> {
    let mut certs = vec![cert_der(cert_pem)?];
    for extra in chain {
        certs.push(cert_der(extra)?);
    }
    let key = private_key(key_pem)?;
    let mut config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .ok()?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Some(Arc::new(config))
}

fn tls_config_for(dir: &std::path::Path, domain: Option<&str>) -> Option<Arc<rustls::ServerConfig>> {
    let Some(domain) = domain.filter(|d| !d.is_empty()) else {
        if let Ok(guard) = DEFAULT_TLS.lock() {
            if let Some(config) = guard.as_ref() {
                return Some(Arc::clone(config));
            }
        }
        let key = std::fs::read_to_string(dir.join("rootCA.key")).ok()?;
        let cert = std::fs::read_to_string(dir.join("rootCA.crt")).ok()?;
        let config = build_server_config(&key, &cert, &[])?;
        if let Ok(mut guard) = DEFAULT_TLS.lock() {
            *guard = Some(Arc::clone(&config));
        }
        return Some(config);
    };
    if let Ok(guard) = TLS_CONFIGS.lock() {
        if let Some(config) = guard.get(domain) {
            return Some(Arc::clone(config));
        }
    }
    let leaf = cert::leaf_cert_for_domain(dir, domain).ok()?;
    let root = cert::root_ca_cert_pem(dir).ok()?;
    let config = build_server_config(&leaf.key_pem, &leaf.cert_pem, &[root])?;
    if let Ok(mut guard) = TLS_CONFIGS.lock() {
        guard.insert(domain.to_owned(), Arc::clone(&config));
    }
    Some(config)
}

// ── Target DNS (bypasses /etc/hosts MITM loop via 8.8.8.8) ──────────────────

fn skip_dns_name(data: &[u8], mut offset: usize) -> Option<usize> {
    loop {
        let len = *data.get(offset)?;
        if len == 0 {
            return Some(offset + 1);
        }
        if len & 0xC0 == 0xC0 {
            return Some(offset + 2);
        }
        offset += 1 + len as usize;
        if offset > data.len() {
            return None;
        }
    }
}

async fn dns_query(host: &str) -> Option<IpAddr> {
    use tokio::net::UdpSocket;
    let mut packet = Vec::with_capacity(512);
    let id: u16 = rand::random();
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0x01, 0x00]);
    packet.extend_from_slice(&1u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    for label in host.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&1u16.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes());
    let socket = UdpSocket::bind("0.0.0.0:0").await.ok()?;
    socket.connect(DNS_SERVER).await.ok()?;
    socket.send(&packet).await.ok()?;
    let mut buf = [0u8; 1232];
    let n = tokio::time::timeout(Duration::from_secs(4), socket.recv(&mut buf)).await.ok()?.ok()?;
    let data = &buf[..n];
    if data.len() < 12 || data[0..2] != id.to_be_bytes() || data[3] & 0x0f != 0 {
        return None;
    }
    let qdcount = u16::from_be_bytes([data[4], data[5]]) as usize;
    let ancount = u16::from_be_bytes([data[6], data[7]]) as usize;
    let mut offset = 12;
    for _ in 0..qdcount {
        offset = skip_dns_name(data, offset)?;
        offset += 4;
        if offset > data.len() {
            return None;
        }
    }
    for _ in 0..ancount {
        offset = skip_dns_name(data, offset)?;
        if offset + 10 > data.len() {
            return None;
        }
        let rtype = u16::from_be_bytes([data[offset], data[offset + 1]]);
        let rdlen = u16::from_be_bytes([data[offset + 8], data[offset + 9]]) as usize;
        offset += 10;
        if offset + rdlen > data.len() {
            return None;
        }
        if rtype == 1 && rdlen == 4 {
            return Some(IpAddr::V4(Ipv4Addr::new(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])));
        }
        offset += rdlen;
    }
    None
}

async fn resolve_target(host: &str) -> Option<IpAddr> {
    if let Ok(cache) = DNS_CACHE.lock() {
        if let Some((ip, at)) = cache.get(host) {
            if at.elapsed() < DNS_TTL {
                return Some(*ip);
            }
        }
    }
    let ip = dns_query(host).await?;
    if let Ok(mut cache) = DNS_CACHE.lock() {
        cache.insert(host.to_owned(), (ip, Instant::now()));
    }
    Some(ip)
}

async fn upstream_client(host: &str, ip: IpAddr) -> Option<reqwest::Client> {
    let key = format!("{host}|{ip}");
    if let Ok(cache) = CLIENTS.lock() {
        if let Some((client, at)) = cache.get(&key) {
            if at.elapsed() < DNS_TTL {
                return Some(client.clone());
            }
        }
    }
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve(host, SocketAddr::new(ip, LOCAL_PORT))
        .build()
        .ok()?;
    if let Ok(mut cache) = CLIENTS.lock() {
        cache.insert(key, (client.clone(), Instant::now()));
    }
    Some(client)
}

fn response_json(status: StatusCode, value: Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(value.to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn build_request(method: axum::http::Method, path: String, headers: HeaderMap, body: Vec<u8>) -> Request {
    let mut request = Request::new(Body::from(body));
    *request.method_mut() = method;
    if let Ok(uri) = path.parse() {
        *request.uri_mut() = uri;
    }
    *request.headers_mut() = headers;
    request
}

fn request_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn stream_body(response: reqwest::Response, status: u16, headers: HeaderMap, dumper: Option<logger::Dumper>) -> Response<Body> {
    let stream = response.bytes_stream().map(|r| r.map_err(std::io::Error::other));
    let mut builder = Response::builder().status(status);
    for (name, value) in headers.iter() {
        if matches!(name.as_str(), "connection" | "keep-alive" | "transfer-encoding" | "upgrade") {
            continue;
        }
        builder = builder.header(name, value);
    }
    let body = match dumper {
        Some(mut dumper) => {
            let output = async_stream::stream! {
                let mut stream = Box::pin(stream);
                while let Some(item) = stream.next().await {
                    if let Ok(bytes) = &item {
                        dumper.write_chunk(bytes);
                    }
                    yield item;
                }
                dumper.end();
            };
            Body::from_stream(output)
        }
        None => Body::from_stream(stream),
    };
    builder.body(body).unwrap_or_else(|_| Response::new(Body::empty()))
}

async fn passthrough(_state: &AppState, req: Request) -> Response<Body> {
    let (parts, body) = req.into_parts();
    let body = match axum::body::to_bytes(body, MAX_BODY).await {
        Ok(bytes) => bytes.to_vec(),
        Err(_) => return response_json(StatusCode::BAD_REQUEST, json!({"error":"Invalid request body"})),
    };
    let original_host = request_header(&parts.headers, "host")
        .unwrap_or("daily-cloudcode-pa.googleapis.com")
        .split(':')
        .next()
        .unwrap_or("daily-cloudcode-pa.googleapis.com")
        .to_owned();
    let path = parts.uri.path_and_query().map(|p| p.as_str().to_owned()).unwrap_or_else(|| "/".into());
    let mut dumper = logger::Dumper::new(&path, &original_host, "passthrough");
    let is_chat = path.contains(":generateContent") || path.contains(":streamGenerateContent");
    let target_host = if is_chat {
        HOST_REWRITE.iter().find(|&&(from, _)| from == original_host).map_or(original_host.clone(), |&(_, to)| to.to_owned())
    } else {
        original_host.clone()
    };
    let tool = config::get_tool_for_host(&original_host);
    let mut headers = HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if name.as_str() == "host" || name.as_str() == "content-length" {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    let mut body_bytes = body;
    if tool == Some("antigravity") {
        let ua = request_header(&parts.headers, "user-agent");
        let over = handlers::antigravity::apply_override(&body_bytes, ua, &path);
        if over.body != body_bytes {
            body_bytes = over.body;
        }
        if let Some(next) = over.user_agent {
            if let Ok(value) = HeaderValue::from_str(&next) {
                headers.insert(HeaderName::from_static("user-agent"), value);
            }
        }
    }
    if let Ok(value) = HeaderValue::from_str(&target_host) {
        headers.insert(HeaderName::from_static("host"), value);
    }
    let Some(ip) = resolve_target(&target_host).await else {
        return Response::builder().status(502).body(Body::from("Bad Gateway")).unwrap();
    };
    let Some(client) = upstream_client(&target_host, ip).await else {
        return Response::builder().status(502).body(Body::from("Bad Gateway")).unwrap();
    };
    let url = format!("https://{target_host}{path}");
    let mut request = client.request(parts.method.clone(), &url).headers(headers);
    if !body_bytes.is_empty() {
        request = request.body(body_bytes);
    }
    match request.send().await {
        Ok(upstream) => {
            let status = upstream.status().as_u16();
            if let Some(dumper) = dumper.as_mut() {
                dumper.write_header(status, upstream.headers());
            }
            let mut out_headers = HeaderMap::new();
            for (name, value) in upstream.headers().iter() {
                out_headers.append(name.clone(), value.clone());
            }
            stream_body(upstream, status, out_headers, dumper)
        }
        Err(error) => {
            if let Some(mut dumper) = dumper {
                dumper.write_chunk(format!("\n[ERROR] {error}\n").as_bytes());
                dumper.end();
            }
            Response::builder().status(502).body(Body::from("Bad Gateway")).unwrap()
        }
    }
}

fn load_aliases(state: &AppState, tool: &str) -> Value {
    let path = state.dir.join("aliases.json");
    let Ok(text) = std::fs::read_to_string(path) else { return json!({}) };
    let Ok(all) = serde_json::from_str::<Value>(&text) else { return json!({}) };
    all[tool].clone()
}

async fn router_fetch(state: &AppState, body: &Value, path: &str, client: &HeaderMap) -> Result<reqwest::Response, String> {
    let mut headers = HeaderMap::new();
    for (name, value) in client.iter() {
        if matches!(name.as_str(), "host" | "content-length" | "connection" | "transfer-encoding" | "content-type" | "authorization") {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    headers.insert(HeaderName::from_static("content-type"), HeaderValue::from_static("application/json"));
    if !state.api_key.is_empty() {
        if let Ok(value) = HeaderValue::from_str(&format!("Bearer {}", state.api_key)) {
            headers.insert(HeaderName::from_static("authorization"), value);
        }
    }
    let http = reqwest::Client::builder().no_proxy().build().map_err(|e| e.to_string())?;
    let url = format!("{}{}", state.router_base.trim_end_matches('/'), path);
    let response = http
        .post(&url)
        .headers(headers)
        .json(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    Ok(response)
}

fn pipe_sse(mut router_res: reqwest::Response, mut dumper: Option<logger::Dumper>) -> Response<Body> {
    let status = router_res.status().as_u16();
    if let Some(dumper) = dumper.as_mut() {
        dumper.write_header(status, router_res.headers());
    }
    let content_type = router_res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_owned();
    let mut headers = HeaderMap::new();
    headers.insert(HeaderName::from_static("content-type"), HeaderValue::from_str(&content_type).unwrap_or(HeaderValue::from_static("application/json")));
    headers.insert(HeaderName::from_static("cache-control"), HeaderValue::from_static("no-cache"));
    headers.insert(HeaderName::from_static("connection"), HeaderValue::from_static("keep-alive"));
    if content_type.contains("text/event-stream") {
        headers.insert(HeaderName::from_static("x-accel-buffering"), HeaderValue::from_static("no"));
    }
    let _ = &mut router_res;
    stream_body(router_res, status, headers, dumper)
}

async fn intercept_antigravity(state: &AppState, path: &str, headers: &HeaderMap, body: &[u8], mapped: &str) -> Response<Body> {
    let is_stream = path.contains(":streamGenerateContent");
    let mut dumper = logger::Dumper::new(path, request_header(headers, "host").unwrap_or_default(), "intercept-antigravity");
    let result: Result<reqwest::Response, String> = async {
        let mut parsed: Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        let truthy = match &parsed["model"] {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            Value::Array(a) => !a.is_empty(),
            Value::Object(o) => !o.is_empty(),
        };
        if truthy {
            parsed["model"] = Value::String(mapped.to_owned());
        }
        router_fetch(state, &parsed, "/v1/chat/completions", headers).await
    }
    .await;
    match result {
        Ok(response) => pipe_sse(response, dumper),
        Err(message) => {
            if let Some(mut d) = dumper.take() {
                d.write_chunk(format!("\n[ERROR] {message}\n").as_bytes());
                d.end();
            }
            if is_stream {
                Response::builder()
                    .status(200)
                    .header("content-type", "text/event-stream")
                    .body(Body::from(format!("data: {}\r\n\r\n", json!({"error":{"message":message}}))))
                    .unwrap()
            } else {
                response_json(StatusCode::INTERNAL_SERVER_ERROR, json!({"error":{"message":message,"type":"mitm_error"}}))
            }
        }
    }
}

async fn intercept_copilot(state: &AppState, path: &str, headers: &HeaderMap, body: &[u8], mapped: &str) -> Response<Body> {
    let result: Result<reqwest::Response, String> = async {
        let mut parsed: Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        parsed["model"] = Value::String(mapped.to_owned());
        let router_path = handlers::copilot::resolve_router_path(path);
        router_fetch(state, &parsed, router_path, headers).await
    }
    .await;
    match result {
        Ok(response) => pipe_sse(response, None),
        Err(message) => response_json(StatusCode::INTERNAL_SERVER_ERROR, json!({"error":{"message":message,"type":"mitm_error"}})),
    }
}

async fn intercept_kiro(state: &AppState, headers: &HeaderMap, body: &[u8], mapped: &str) -> Response<Body> {
    if kiro::is_binary_event_stream(body) {
        return response_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":{"message":format!("Binary EventStream format detected ({}B) - request should use passthrough instead of intercept", body.len()),"type":"mitm_error","handler":"kiro"}}),
        );
    }
    let prepared: Result<reqwest::Response, String> = async {
        let parsed: Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        let messages = kiro::code_whisperer_to_messages(&parsed);
        if messages.is_empty() {
            return Err("codeWhispererToMessages produced 0 messages — check request body".into());
        }
        let tools = kiro::extract_tools(&parsed);
        let mut openai = json!({"model":mapped,"messages":messages,"stream":true});
        if !tools.is_empty() {
            openai["tools"] = Value::Array(tools);
            openai["tool_choice"] = Value::String("auto".into());
        }
        router_fetch(state, &openai, "/v1/chat/completions", headers).await
    }
    .await;
    let response = match prepared {
        Ok(response) => response,
        Err(message) => {
            return response_json(StatusCode::INTERNAL_SERVER_ERROR, json!({"error":{"message":message,"type":"mitm_error","handler":"kiro"}}));
        }
    };
    let mut state = kiro::KiroState::new(mapped);
    let mut stream = response.bytes_stream();
    let output = async_stream::stream! {
        let mut buffer = String::new();
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else { break };
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            let mut lines: Vec<String> = Vec::new();
            while let Some(pos) = buffer.find('\n') {
                let line = buffer[..pos].to_owned();
                buffer.drain(..=pos);
                lines.push(line);
            }
            for line in lines {
                let trimmed = line.trim();
                if !trimmed.starts_with("data:") { continue; }
                let data = trimmed[5..].trim();
                if data == "[DONE]" { continue; }
                let Ok(value) = serde_json::from_str::<Value>(data) else { continue };
                for frame in kiro::convert_openai_chunk(Some(&value), &mut state) {
                    yield Ok::<_, std::io::Error>(frame);
                }
            }
        }
        // Process a trailing line with no newline.
        let trimmed = buffer.trim();
        if trimmed.starts_with("data:") {
            let data = trimmed[5..].trim();
            if data != "[DONE]"
                && let Ok(value) = serde_json::from_str::<Value>(data)
            {
                for frame in kiro::convert_openai_chunk(Some(&value), &mut state) {
                    yield Ok::<_, std::io::Error>(frame);
                }
            }
        }
        for frame in kiro::convert_openai_chunk(None, &mut state) {
            yield Ok::<_, std::io::Error>(frame);
        }
    };
    Response::builder()
        .status(200)
        .header("content-type", "application/vnd.amazon.eventstream")
        .header("cache-control", "no-cache")
        .header("connection", "keep-alive")
        .body(Body::from_stream(output))
        .unwrap()
}

async fn handle(State(state): State<AppState>, request: Request) -> Response<Body> {
    let path = request.uri().path_and_query().map(|p| p.as_str().to_owned()).unwrap_or_else(|| "/".into());
    if path == "/_mitm_health" {
        return response_json(StatusCode::OK, json!({"ok":true,"pid":std::process::id()}));
    }
    let headers = request.headers().clone();
    let method = request.method().clone();
    let body = match axum::body::to_bytes(request.into_body(), MAX_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return response_json(StatusCode::BAD_REQUEST, json!({"error":"Invalid request body"})),
    };
    let dump_host = request_header(&headers, "host").unwrap_or_default().to_owned();
    logger::dump_request(method.as_str(), &path, &dump_host, &headers, &body);
    if request_header(&headers, INTERNAL_HEADER.0) == Some(INTERNAL_HEADER.1) {
        let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
        return passthrough(&state, req).await;
    }
    let host = request_header(&headers, "host").unwrap_or_default().split(':').next().unwrap_or_default().to_owned();
    let Some(tool) = config::get_tool_for_host(&host) else {
        let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
        return passthrough(&state, req).await;
    };
    let is_chat = config::is_chat_request(tool, &path, request_header(&headers, "x-amz-target"));
    if !is_chat {
        let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
        return passthrough(&state, req).await;
    }
    if tool == "cursor" {
        return response_json(
            StatusCode::NOT_IMPLEMENTED,
            json!({"error":{"message":"Cursor MITM support is coming soon.","type":"not_implemented"}}),
        );
    }
    let model = config::extract_model(&path, &body);
    if let Some(model) = model.as_deref() {
        if config::is_never_mapped(tool, model) {
            let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
            return passthrough(&state, req).await;
        }
    }
    let aliases = load_aliases(&state, tool);
    let mapped = config::get_mapped_model(tool, model.as_deref(), &aliases).map(str::to_owned);
    let Some(mapped) = mapped else {
        let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
        return passthrough(&state, req).await;
    };
    match tool {
        "antigravity" => intercept_antigravity(&state, &path, &headers, &body, &mapped).await,
        "copilot" => intercept_copilot(&state, &path, &headers, &body, &mapped).await,
        "kiro" => intercept_kiro(&state, &headers, &body, &mapped).await,
        _ => {
            let req = build_request(method.clone(), path.clone(), headers.clone(), body.to_vec());
            passthrough(&state, req).await
        }
    }
}

async fn shutdown_dns() {
    let current = match std::fs::read_to_string(dns::hosts_file_path()) {
        Ok(text) => text,
        Err(_) => return,
    };
    if let Ok(Some(next)) = dns::remove_all(&current) {
        let _ = std::fs::write(dns::hosts_file_path(), next);
    }
}

pub async fn run() -> Result<(), Box<dyn Error + Send + Sync>> {
    use tokio::net::TcpListener;
    let _ = rustls::crypto::ring::default_provider().install_default();
    logger::clear_dump_dir();
    let dir = manager::mitm_dir()?;
    let mut args = std::env::args().skip(2);
    let router_base = args
        .next()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| std::env::var("MITM_ROUTER_BASE").unwrap_or_else(|_| "http://localhost:20128".to_owned()));
    let api_key = args
        .next()
        .unwrap_or_else(|| std::env::var("ROUTER_API_KEY").unwrap_or_default());
    let state = AppState { dir: dir.clone(), router_base, api_key };
    let app = Router::new().fallback(handle).with_state(state);
    let listener = TcpListener::bind(("0.0.0.0", LOCAL_PORT)).await?;
    let _ = std::io::Write::write_all(&mut std::io::stdout(), b"ready\n");
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    #[cfg(unix)]
    let shutdown = async {
        tokio::select! {
            _ = terminate.recv() => (),
            _ = interrupt.recv() => (),
        }
    };
    #[cfg(not(unix))]
    let shutdown = tokio::signal::ctrl_c();
    tokio::pin!(shutdown);
    loop {
        let accepted = tokio::select! {
            result = listener.accept() => result,
            _ = &mut shutdown => break,
        };
        let Ok((tcp, _)) = accepted else { continue };
        let app = app.clone();
        let dir = dir.clone();
        tokio::spawn(async move {
            use hyper_util::rt::TokioIo;
            let acceptor = tokio_rustls::LazyConfigAcceptor::new(rustls::server::Acceptor::default(), tcp);
            tokio::pin!(acceptor);
            let start = match tokio::time::timeout(Duration::from_secs(15), acceptor.as_mut()).await {
                Ok(Ok(start)) => start,
                _ => return,
            };
            let domain = start.client_hello().server_name().map(str::to_owned);
            let Some(config) = tls_config_for(&dir, domain.as_deref()) else { return };
            let stream = match start.into_stream(config).await {
                Ok(stream) => stream,
                Err(_) => return,
            };
            let service = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                let app = app.clone();
                async move {
                    let req = req.map(Body::new);
                    let response = match app.oneshot(req).await {
                        Ok(response) => response,
                        Err(_) => response_json(StatusCode::INTERNAL_SERVER_ERROR, json!({"error":"Internal error"})),
                    };
                    Ok::<_, std::convert::Infallible>(response)
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
    shutdown_dns().await;
    Ok(())
}
