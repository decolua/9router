mod download;

use base64::{Engine, engine::general_purpose::STANDARD};
use clap::{CommandFactory, Parser, error::ErrorKind};
use reqwest::{Client, Response, StatusCode, header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue}};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, IsTerminal, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{io::AsyncReadExt, time::{sleep, timeout}};
use url::Url;

const BODY_LIMIT: usize = 128 * 1024 * 1024;
const RESPONSE_LIMIT: usize = 1024 * 1024;
const IMAGE_LIMIT: u64 = (BODY_LIMIT / 4 * 3) as u64;
const CONNECTION: &str = "x-9router-connection-id";

/// Generate a Grok Imagine video via your 9router gateway (requires a connected xAI account — Grok Build OAuth or API key).
#[derive(Parser)]
#[command(bin_name = "9router xai video", args_override_self = true)]
struct Video {
    /// Video description (required)
    #[arg(long)]
    prompt: String,
    /// Output MP4 path (default: video.mp4, or a unique name if occupied).
    #[arg(short = 'o', long)]
    output: Option<PathBuf>,
    /// Explicitly download the public MP4 directly even when proxy variables are set.
    #[arg(long)]
    direct_download: bool,
    /// Model
    #[arg(long, default_value = "xai/grok-imagine-video")]
    model: String,
    /// Video duration
    #[arg(long, value_name = "SECONDS", value_parser = clap::value_parser!(u32).range(1..))]
    duration: Option<u32>,
    /// e.g. 16:9, 9:16, 1:1
    #[arg(long)]
    aspect_ratio: Option<String>,
    /// 480p | 720p | 1080p
    #[arg(long)]
    resolution: Option<String>,
    /// Image input for image-to-video
    #[arg(long, value_name = "PATH-OR-URL")]
    image: Option<String>,
    /// Max wait for the job in seconds
    #[arg(long, default_value_t = 600, value_parser = clap::value_parser!(u32).range(1..))]
    timeout: u32,
    /// Gateway port
    #[arg(short = 'p', long, default_value_t = 20128, value_parser = clap::value_parser!(u16).range(1..))]
    port: u16,
    /// Gateway hostname (HTTPS for remote hosts, HTTP for loopback)
    #[arg(short = 'H', long, default_value = "127.0.0.1")]
    host: String,
    /// Gateway key (prefer NINE_ROUTER_API_KEY to avoid shell history).
    #[arg(long)]
    api_key: Option<String>,
    /// Polling interval in milliseconds
    #[arg(long, default_value_t = 5000, value_parser = clap::value_parser!(u32).range(1..))]
    poll_interval_ms: u32,
}

pub fn run() -> i32 {
    let mut args = env::args_os().skip(2);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("video")) {
        eprintln!("Usage: 9router xai video --prompt <text> [options]");
        return 1;
    }
    // JS accepts only separate values and checks unknown options even after help.
    let mut command = Video::command();
    let args: Vec<_> = args.collect();
    let mut tokens = args.iter();
    let mut help = false;
    while let Some(token) = tokens.next() {
        if token == "--help" || token == "-h" {
            help = true;
            continue;
        }
        let option = token.to_str().and_then(|name| {
            command.get_arguments().find(|arg| {
                arg.get_long().is_some_and(|long| name.strip_prefix("--") == Some(long))
                    || arg.get_short().is_some_and(|short| name == format!("-{short}"))
            })
        });
        let Some(option) = option else {
            eprintln!("Invalid xai video options");
            let _ = command.print_help();
            return 1;
        };
        if option.get_action().takes_values() { let _ = tokens.next(); }
    }
    if help {
        let _ = command.print_help();
        return 0;
    }
    let video = match Video::try_parse_from(std::iter::once(std::ffi::OsString::from("video")).chain(args)) {
        Ok(video) => video,
        Err(err) if err.kind() == ErrorKind::DisplayHelp => {
            print!("{err}");
            return 0;
        }
        Err(err) => {
            // Clap diagnostics can echo a misplaced key.
            if err.kind() == ErrorKind::MissingRequiredArgument {
                eprintln!("--prompt is required");
            } else {
                eprintln!("Invalid xai video options");
            }
            let _ = Video::command().print_help();
            return 1;
        }
    };
    execute(video)
}

#[tokio::main(flavor = "current_thread")]
async fn execute(video: Video) -> i32 {
    tokio::select! {
        biased;
        signal = tokio::signal::ctrl_c() => {
            if signal.is_err() {
                eprintln!("Cannot install interrupt handler");
                return 1;
            }
            eprintln!("\nCancelled locally; a submitted job may still run.");
            130
        }
        result = generate(video) => match result {
            Ok(()) => 0,
            Err(message) => {
                eprintln!("{message}");
                1
            }
        }
    }
}

fn destination(path: &Path) -> Result<PathBuf, String> {
    let name = path.file_name().ok_or("Invalid output path")?;
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
        || path.to_string_lossy().ends_with(std::path::is_separator)
        || path.to_string_lossy().ends_with("/.")
        || (cfg!(windows) && path.to_string_lossy().ends_with("\\."))
        || path.to_string_lossy().contains("://")
        || path.to_string_lossy().contains(char::is_control)
    {
        return Err("Expected an MP4 output file".into());
    }
    #[cfg(windows)]
    if name.to_string_lossy().contains(':') {
        return Err("Invalid output path".into());
    }
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let dir = parent.canonicalize().map_err(|_| "Output directory unavailable")?;
    let meta = fs::metadata(&dir).map_err(|_| "Cannot inspect output directory")?;
    if !meta.is_dir() || meta.permissions().readonly() {
        return Err("Output directory not writable".into());
    }
    let target = dir.join(name);
    match fs::symlink_metadata(&target) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(target),
        Ok(_) => Err("Output already exists; choose a new file".into()),
        Err(_) => Err("Cannot inspect output path".into()),
    }
}

async fn image_url(input: &str) -> Result<String, String> {
    let scheme = input.split_once(':').map(|(s, _)| s.to_ascii_lowercase());
    match scheme.as_deref() {
        Some("data") => return Ok(input.to_owned()),
        Some("http" | "https") => {
            let url = Url::parse(input).map_err(|_| "Invalid image URL")?;
            if !url.username().is_empty() || url.password().is_some() {
                return Err("Image URLs cannot contain credentials".into());
            }
            return Ok(input.to_owned());
        }
        _ => (),
    }
    let path = Path::new(input);
    let meta = fs::symlink_metadata(path).map_err(|_| "Cannot inspect image file")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > IMAGE_LIMIT {
        return Err("Invalid or oversized image file".into());
    }
    let file = tokio::fs::File::open(path).await.map_err(|_| "Cannot open image file")?;
    let mut bytes = Vec::new();
    file.take(IMAGE_LIMIT + 1).read_to_end(&mut bytes).await.map_err(|_| "Cannot read image file")?;
    if bytes.is_empty() || bytes.len() as u64 > IMAGE_LIMIT {
        return Err("Invalid or oversized image file".into());
    }
    let mime = match path.extension().and_then(|s| s.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn gateway(video: &Video, key: &str) -> Result<(Client, Url), String> {
    let host = video.host.as_str();
    let ip = match host {
        s if s.eq_ignore_ascii_case("localhost") => Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
        "[::1]" => Some(IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)),
        s => s.parse::<IpAddr>().ok(),
    };
    let url = if let Some(ip) = ip.filter(IpAddr::is_loopback) {
        let addr = SocketAddr::new(ip, video.port);
        Url::parse(&format!("http://{addr}/v1/videos")).map_err(|_| "Invalid gateway")?
    } else {
        let name = host.strip_prefix("https://").unwrap_or(host);
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b)) {
            return Err("Expected a gateway hostname; use --port for the port".into());
        }
        let authority = match name.parse::<std::net::Ipv6Addr>() {
            Ok(ip) => format!("[{ip}]"),
            Err(_) => name.to_ascii_lowercase(),
        };
        let remote = Url::parse(&format!("https://{authority}:{}/v1/videos", video.port))
            .map_err(|_| "Invalid HTTPS gateway")?;
        if remote.host_str() != Some(authority.as_str()) || remote.port_or_known_default() != Some(video.port) {
            return Err("Invalid HTTPS gateway hostname".into());
        }
        if key.trim().is_empty() { return Err("Remote gateway requires an API key".into()); }
        remote
    };
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    if !key.is_empty() {
        let mut auth = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| "Invalid API key")?;
        auth.set_sensitive(true);
        headers.insert(AUTHORIZATION, auth);
    }
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .default_headers(headers)
        .build().map_err(|_| "Cannot initialize gateway client")?;
    Ok((client, url))
}

async fn read_body(mut response: Response) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Gateway response interrupted")? {
        if chunk.len() > RESPONSE_LIMIT - data.len() {
            return Err("Gateway response too large".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn generate(mut video: Video) -> Result<(), String> {
    if video.prompt.trim().is_empty() || video.model.trim().is_empty() {
        return Err("Prompt and model must not be empty".into());
    }
    let output = match video.output.as_ref() {
        Some(path) => path.clone(),
        None => {
            let default = PathBuf::from("video.mp4");
            match fs::symlink_metadata(&default) {
                Ok(_) => PathBuf::from(format!("video-{}.mp4", uuid::Uuid::new_v4())),
                Err(err) if err.kind() == io::ErrorKind::NotFound => default,
                Err(_) => return Err("Cannot inspect output path".into()),
            }
        }
    };
    let target = destination(&output)?;
    let key = match video.api_key.take() {
        Some(key) => key,
        None => match env::var("NINE_ROUTER_API_KEY") {
            Ok(key) => key,
            Err(env::VarError::NotPresent) => String::new(),
            Err(_) => return Err("Invalid gateway key".into()),
        },
    };
    let (client, mut url) = gateway(&video, &key)?;
    let mut body = json!({"model":video.model, "prompt":video.prompt});
    if let Some(duration) = video.duration { body["duration"] = duration.into(); }
    if let Some(ratio) = video.aspect_ratio.filter(|s| !s.is_empty()) { body["aspect_ratio"] = ratio.into(); }
    if let Some(res) = video.resolution.filter(|s| !s.is_empty()) { body["resolution"] = res.into(); }
    if let Some(image) = video.image.filter(|s| !s.is_empty()) {
        body["image"] = json!({"url":image_url(&image).await?});
    }
    let payload = serde_json::to_vec(&body).map_err(|_| "Invalid request")?;
    drop(body);
    if payload.len() > BODY_LIMIT { return Err("Video request too large".into()); }
    // Account routing stays at the gateway; the public MP4 GET carries no gateway credentials.
    let download = download::prepare_public(target, video.direct_download)?;
    let wait = Duration::from_secs(video.timeout.into());
    println!("Requesting video…");
    let response = client.post(format!("{url}/generations"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(wait).body(payload).send().await
        .map_err(|_| "Create failed: submission uncertain; the job may still run")?;
    let status = response.status();
    let connection = response.headers().get(CONNECTION).cloned();
    let bytes = read_body(response).await.map_err(|_| "Create response unavailable; the job may still run")?;
    let display = DisplayFilter {
        key: &key,
        connection: connection.as_ref().and_then(|h| h.to_str().ok()).unwrap_or_default(),
    };
    let created = serde_json::from_slice::<Value>(&bytes).ok();
    let id = created.as_ref().and_then(|body| body["request_id"].as_str())
        .filter(|s| !matches!(*s, "" | "." | "..") && !s.contains(char::is_control));
    if status != StatusCode::OK || id.is_none() {
        let mut error = format!("Create failed (HTTP {})", status.as_u16());
        if let Some(detail) = display.detail(created.as_ref(), &bytes, CREATE_DETAIL_LIMIT) {
            error.push_str(&format!(": {detail}"));
        }
        if status == StatusCode::BAD_REQUEST && String::from_utf8_lossy(&bytes).to_ascii_lowercase().contains("no credentials") {
            error.push_str("\nConnect an xAI account first: dashboard → Providers → xAI (Grok).");
        } else if status.is_success() {
            error.push_str("; missing or invalid request ID; the job may still run");
        }
        return Err(error);
    }
    let id = id.ok_or("Missing request ID")?;
    url.path_segments_mut().map_err(|_| "Invalid gateway URL")?.push(id);
    let job = if id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && display.safe(id) {
        println!("Job accepted: {id}");
        format!(" {id}")
    } else {
        println!("Job accepted");
        String::new()
    };
    let mut request = client.get(url);
    if let Some(connection) = connection.as_ref().filter(|h| !h.is_empty()) {
        request = request.header("x-connection-id", connection.clone());
    }
    let interval = Duration::from_millis(video.poll_interval_ms.into());
    let result = timeout(wait, poll(request, interval, &display, &job)).await;
    if io::stdout().is_terminal() { println!(); }
    let link = result.map_err(|_| format!("Timed out after {}s waiting for video job{job}", video.timeout))??;
    println!("Downloading…");
    download.save(&link).await?;
    let output = output.to_string_lossy();
    if display.safe(&output) {
        println!("Saved {output}");
    } else {
        println!("Saved video");
    }
    Ok(())
}

const CREATE_DETAIL_LIMIT: usize = 500;
const POLL_DETAIL_LIMIT: usize = 300;
const STATUS_LIMIT: usize = 48;

struct DisplayFilter<'a> {
    key: &'a str,
    connection: &'a str,
}

impl DisplayFilter<'_> {
    fn safe(&self, text: &str) -> bool {
        !text.contains(char::is_control)
            && [self.key, self.connection].iter().all(|s| s.is_empty() || !text.contains(*s))
    }

    fn detail(&self, body: Option<&Value>, raw: &[u8], limit: usize) -> Option<String> {
        // Never dump a response object, signed URL, or authorization data to the terminal.
        let text = match body {
            Some(value) => ["/error/message", "/error", "/message", "/error/code", "/error/type", ""]
                .into_iter().filter_map(|path| value.pointer(path)?.as_str()).find(|s| !s.trim().is_empty())?,
            None => std::str::from_utf8(raw).ok()?,
        }.trim();
        if text.is_empty() || !self.safe(text) || text.contains(['{', '}', '<', '>', '=', '/', '\\', '?', '@']) {
            return None;
        }
        let lower = text.to_ascii_lowercase();
        if ["bearer", "authorization", "token", "secret", "password", "cookie", "api_key", "apikey", "api-key", "api key", "sk-"]
            .iter().any(|marker| lower.contains(*marker))
            || text.split_whitespace().any(|word| word.len() > STATUS_LIMIT) {
            return None;
        }
        Some(text.chars().take(limit).collect())
    }
}

async fn poll(request: reqwest::RequestBuilder, interval: Duration, display: &DisplayFilter<'_>, job: &str) -> Result<String, String> {
    let mut last = String::new();
    loop {
        let response = request.try_clone().ok_or("Cannot prepare polling request")?
            .send().await.map_err(|_| "Polling failed: gateway unavailable")?;
        match response.status() {
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => (),
            StatusCode::OK => {
                let data = read_body(response).await?;
                let Ok(body) = serde_json::from_slice::<Value>(&data) else {
                    sleep(interval).await;
                    continue;
                };
                let state = body["status"].as_str().unwrap_or_default();
                let label = if !state.is_empty() && state.len() <= STATUS_LIMIT && display.safe(state)
                    && state.bytes().all(|b| b.is_ascii_alphabetic() || matches!(b, b'_' | b'-')) {
                    state.to_ascii_lowercase()
                } else {
                    "pending".to_owned()
                };
                let line = match body["progress"].as_number() {
                    Some(n) => format!("{label} {n}%"),
                    None => label.clone(),
                };
                if line != last {
                    if io::stdout().is_terminal() {
                        print!("\r\x1b[K{line}");
                        io::stdout().flush().map_err(|_| "Cannot display progress")?;
                    } else {
                        println!("{line}");
                    }
                    last = line;
                }
                match state.to_ascii_lowercase().as_str() {
                    "failed" | "error" | "expired" | "cancelled" => {
                        let detail = display.detail(Some(&body), &[], POLL_DETAIL_LIMIT)
                            .unwrap_or_else(|| "video generation failed".into());
                        return Err(format!("Job{job} failed: {detail}"));
                    }
                    "done" | "completed" => {
                        return ["/video/url", "/video/file_output/public_url"].into_iter()
                            .filter_map(|path| body.pointer(path)?.as_str()).find(|s| !s.trim().is_empty())
                            .map(str::to_owned).ok_or_else(|| "Job finished but no video URL was returned".into());
                    }
                    _ => (),
                }
            }
            status if status.is_success() || status.is_redirection() => (),
            status => {
                let mut error = format!("Polling failed (HTTP {})", status.as_u16());
                if let Ok(data) = read_body(response).await {
                    let body = serde_json::from_slice::<Value>(&data).ok();
                    if let Some(detail) = display.detail(body.as_ref(), &data, POLL_DETAIL_LIMIT) {
                        error.push_str(&format!(": {detail}"));
                    }
                }
                return Err(error);
            }
        }
        sleep(interval).await;
    }
}
