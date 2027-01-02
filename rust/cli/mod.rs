use crate::lib::auth::AuthState;
use axum::{Router, body::Body, http::Request};
use clap::{ArgAction, Parser};
use ring::digest;
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Read, Write},
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
};
use tokio::sync::mpsc;
use tower::ServiceExt;

pub mod connect;
pub mod show;
#[cfg(any(windows, target_os = "macos"))]
pub mod tray;
#[cfg(target_os = "linux")]
#[path = "tray/linux.rs"]
pub mod tray;
pub mod xai;

pub const NPM_PACKAGE: &str = "9router-rs";
pub const CLI_VERSION: &str = "0.6.5";
const ANSI_RESET: &str = "\x1b[0m";
const ANSI_BOLD: &str = "\x1b[1m";
const ANSI_DIM: &str = "\x1b[2m";
const ANSI_REVERSE: &str = "\x1b[7m";
const ANSI_GREEN: &str = "\x1b[32m";
const ANSI_RED: &str = "\x1b[31m";
const ANSI_YELLOW: &str = "\x1b[33m";
const ANSI_CYAN: &str = "\x1b[36m";
const ANSI_TERRACOTTA: &str = "\x1b[38;2;217;119;87m";
const DEFAULT_PORT: &str = "20128";
const DEFAULT_HOST: &str = "0.0.0.0";

fn in_docker() -> bool {
    option_env!("ROUTER9_DISTRIBUTION") == Some("docker")
        || env::var_os("container").is_some_and(|value| value == "docker")
        || Path::new("/.dockerenv").exists()
        || (cfg!(target_os = "linux")
            && std::fs::read_to_string("/proc/1/cgroup")
                .is_ok_and(|groups| groups.contains("docker")))
}

fn docker_host(value: &str) -> Option<&str> {
    if value.parse::<IpAddr>().is_ok() {
        return Some(value);
    }
    // Docker sets HOSTNAME to the short container ID when the image doesn't override it.
    if value.len() == 12
        && value.bytes().all(|b| b.is_ascii_hexdigit())
        && std::fs::read_to_string("/proc/sys/kernel/hostname")
            .is_ok_and(|name| name.trim_end() == value)
    {
        return Some(DEFAULT_HOST);
    }
    parse_host(value).ok().map(|_| value)
}

// Clap validates each default only if the corresponding command-line option is absent.
static LISTEN_DEFAULTS: std::sync::LazyLock<(String, String)> = std::sync::LazyLock::new(|| {
    if !in_docker() {
        return (DEFAULT_PORT.into(), DEFAULT_HOST.into());
    }
    let port = match env::var("PORT") {
        Err(env::VarError::NotPresent) => DEFAULT_PORT.into(),
        Ok(value) if value.parse::<u16>().is_ok() => value,
        _ => "<invalid PORT>".into(),
    };
    let host = match env::var("HOSTNAME") {
        Err(env::VarError::NotPresent) => DEFAULT_HOST.into(),
        Ok(value) => docker_host(&value).unwrap_or("<invalid HOSTNAME>").to_owned(),
        Err(_) => "<invalid HOSTNAME>".into(),
    };
    (port, host)
});

#[derive(Parser)]
#[command(
    name = NPM_PACKAGE,
    bin_name = NPM_PACKAGE,
    version = CLI_VERSION,
    disable_version_flag = true,
    args_override_self = true,
    override_usage = "9router-rs [options]",
    after_help = "Commands:\n  connect [url]   Configure local tools for a remote server (optional: --save, --print-env)\n  show [tool…]    Show local CLI tool settings and models (offline)\n  xai video --prompt \"...\" --output video.mp4\n                  Generate a Grok Imagine video via the running gateway\n                  (see: 9router-rs xai video --help)"
)]
pub struct Cli {
    /// Port to run the server
    #[arg(short = 'p', long, value_name = "port", default_value = LISTEN_DEFAULTS.0.as_str())]
    pub port: u16,
    /// Host to bind
    #[arg(short = 'H', long, value_name = "host", default_value = LISTEN_DEFAULTS.1.as_str(),
        value_parser = parse_host)]
    pub host: String,
    /// Don't open browser automatically
    #[arg(short = 'n', long)]
    pub no_browser: bool,
    /// Show server logs (default: hidden)
    #[arg(short = 'l', long)]
    pub log: bool,
    /// Request system tray mode
    #[arg(short = 't', long)]
    pub tray: bool,
    /// Skip auto-update check
    #[arg(long)]
    pub skip_update: bool,
    /// Show version
    #[arg(short = 'v', long, action = ArgAction::Version)]
    version: Option<bool>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Interface {
    Server,
    Tray,
    Terminal,
    Exit,
}

impl Cli {
    pub fn interface(&self, stdin_tty: bool, stdout_tty: bool) -> Interface {
        if in_docker() {
            return Interface::Server;
        }
        if self.tray || (self.skip_update && !stdin_tty) {
            return Interface::Tray;
        }
        if !stdin_tty {
            // The Node interface selector treats missing input as a cancelled selection.
            return Interface::Exit;
        }
        if stdout_tty { Interface::Terminal } else { Interface::Server }
    }
}

fn parse_host(value: &str) -> Result<String, &'static str> {
    if value.parse::<IpAddr>().is_ok() {
        return Ok(value.to_owned());
    }
    // Reject legacy numeric aliases such as 0 or 0x0 that can resolve to all interfaces.
    if in_docker()
        && value.trim_end_matches('.').split('.').all(|part| {
            part.bytes().all(|b| b.is_ascii_digit())
                || part
                    .strip_prefix("0x")
                    .or_else(|| part.strip_prefix("0X"))
                    .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        return Err("expected a canonical IP address or hostname");
    }
    let name = value.strip_suffix('.').unwrap_or(value);
    if name.len() > 253
        || !name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err("expected an IP address or hostname without a port");
    }
    Ok(value.to_owned())
}

pub fn data_dir() -> io::Result<PathBuf> {
    if let Some(value) = env::var_os("DATA_DIR") {
        if value.is_empty() || (cfg!(windows) && value.to_string_lossy().starts_with('/')) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid DATA_DIR",
            ));
        }
        return Ok(value.into());
    }
    #[cfg(windows)]
    if let Some(value) = env::var_os("APPDATA").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(value).join("9router"));
    }
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Set DATA_DIR"))?;
    #[cfg(windows)]
    return Ok(home.join("AppData/Roaming/9router"));
    #[cfg(not(windows))]
    Ok(home.join(".9router"))
}

const RESPONSE_LIMIT: usize = 8 * 1024 * 1024;
const SETTINGS: &str = "/api/settings";
const TUNNEL_STATUS: &str = "/api/tunnel/status";
const PROVIDERS: &str = "/api/providers";
const KEYS: &str = "/api/keys";
const COMBOS: &str = "/api/combos";

struct Terminal<'a> {
    listener: SocketAddr,
    addr: SocketAddr,
    app: &'a Router,
    token: http::HeaderValue,
    input: mpsc::Receiver<io::Result<u8>>,
    instant: bool,
    hidden_pending: bool,
    subtitle: String,
    header: String,
    breadcrumb: Vec<String>,
}

fn cli_header(state: &AuthState, dir: &Path) -> io::Result<http::HeaderValue> {
    let invalid = || io::Error::other("CLI authentication failed");
    let read = |path: PathBuf| {
        if !path.symlink_metadata()?.is_file() {
            return Err(invalid());
        }
        std::fs::read_to_string(path)
    };
    let machine = read(dir.join("machine-id"))?;
    let extra = read(dir.join("auth/cli-secret"))?;
    let raw = format!("{}9r-cli-auth{}", machine.trim(), extra.trim());
    let hash = digest::digest(&digest::SHA256, raw.as_bytes());
    let token: String = hash.as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if !state.cli_valid(&token) {
        return Err(invalid());
    }
    let mut header = http::HeaderValue::from_str(&token).map_err(|_| invalid())?;
    header.set_sensitive(true);
    Ok(header)
}

fn label(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or("-")
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect()
}

fn status_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    !id.is_empty() && id.len() <= 256
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:/+".contains(&c))
        && !id.contains("//") && !id.contains("..")
        && !lower.split(['/', ':']).any(|part| {
            ["sk-", "sk_", "ghp_", "github_pat_", "bearer", "eyj", "akia", "aiza", "xoxb-"]
                .iter().any(|prefix| part.starts_with(*prefix))
        })
}

fn opaque_tag(id: &str) -> String {
    let hash = digest::digest(&digest::SHA256, id.as_bytes());
    hash.as_ref()[..6].iter().map(|b| format!("{b:02x}")).collect()
}

fn model_label(id: &str) -> String {
    use crate::open_sse::providers;
    // Only echo identifiers from the compiled catalog, never arbitrary configuration text.
    if status_id(id) && !id.contains(':') && providers::ALL.iter().any(|p| {
        let model = id.split_once('/').and_then(|(owner, model)| {
            [p.id, p.alias, p.ui_alias].contains(&owner).then_some(model)
        });
        p.models.unwrap_or_default().iter().any(|m| m.id == id || Some(m.id) == model)
    }) {
        return id.to_owned();
    }
    format!("Custom model [{}]", opaque_tag(id))
}

fn tool_state(data: &Value) -> &'static str {
    match (data["installed"].as_bool(), data["has9Router"].as_bool()) {
        (Some(false), _) => "Not installed",
        (Some(true), Some(true)) => "Configured",
        (Some(true), Some(false)) => "Not configured",
        _ => "Unknown",
    }
}

pub fn dashboard_address(mut addr: SocketAddr) -> SocketAddr {
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    addr
}

fn dashboard_opener() -> Option<(&'static str, &'static [&'static str])> {
    if ["CI", "SSH_CONNECTION", "SSH_TTY", "HEADLESS"]
        .iter()
        .any(|key| env::var_os(key).is_some())
        || Cli::try_parse().ok()?.no_browser
    {
        return None;
    }
    if cfg!(windows) {
        Some((r"C:\Windows\explorer.exe", &[]))
    } else if cfg!(target_os = "macos") {
        Some(("/usr/bin/open", &[]))
    } else if cfg!(target_os = "linux")
        && ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()))
    {
        Some(("/usr/bin/gio", &["open"]))
    } else {
        None
    }
}

impl Terminal<'_> {
    async fn request(&self, method: &str, path: &str, body: Value) -> io::Result<Value> {
        Self::api_request(self.app, &self.token, method, path, body).await
    }

    async fn api_request(
        app: &Router, token: &http::HeaderValue, method: &str, path: &str, body: Value,
    ) -> io::Result<Value> {
        let payload = if body.is_null() {
            Body::empty()
        } else {
            Body::from(body.to_string())
        };
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .header("x-9r-cli-token", token.clone())
            .body(payload)
            .map_err(io::Error::other)?;
        let Ok(res) = app.clone().oneshot(req).await;
        if !res.status().is_success() {
            let kind = match res.status() {
                http::StatusCode::CONFLICT if path.starts_with(Self::NODES) => io::ErrorKind::InvalidInput,
                http::StatusCode::CONFLICT if method == "POST" && path == PROVIDERS => {
                    const CONFLICT_LIMIT: usize = 4096;
                    let data = axum::body::to_bytes(res.into_body(), CONFLICT_LIMIT).await.ok()
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                    let kind = match data.as_ref().and_then(|v| v["code"].as_str()) {
                        Some("PROVIDER_NAME_CONFLICT") => io::ErrorKind::AlreadyExists,
                        Some("NODE_CHANGED") if body.get("nodeUpdatedAt").is_some() => io::ErrorKind::InvalidInput,
                        _ => io::ErrorKind::Other,
                    };
                    return Err(io::Error::new(kind, "Connection creation conflict"));
                }
                http::StatusCode::NOT_FOUND
                    if method == "POST" && path == PROVIDERS && body.get("nodeUpdatedAt").is_some() =>
                    io::ErrorKind::InvalidInput,
                http::StatusCode::UNAUTHORIZED | http::StatusCode::FORBIDDEN => io::ErrorKind::PermissionDenied,
                http::StatusCode::NOT_IMPLEMENTED | http::StatusCode::METHOD_NOT_ALLOWED => io::ErrorKind::Unsupported,
                _ => io::ErrorKind::Other,
            };
            return Err(io::Error::new(kind, format!("API returned {}", res.status())));
        }
        let bytes = axum::body::to_bytes(res.into_body(), RESPONSE_LIMIT)
            .await
            .map_err(io::Error::other)?;
        serde_json::from_slice(&bytes).map_err(io::Error::other)
    }

    async fn byte(&mut self) -> io::Result<u8> {
        if self.hidden_pending {
            self.discard_cancelled_input().await?;
            self.hidden_pending = false;
            println!("Menu input resumed. Enter your selection:");
        }
        self.raw_byte().await
    }

    async fn raw_byte(&mut self) -> io::Result<u8> {
        match self.input.recv().await.transpose()? {
            Some(3 | 4) | None => Err(io::ErrorKind::UnexpectedEof.into()),
            Some(byte) => Ok(byte),
        }
    }

    async fn prompt(&mut self, text: &str) -> io::Result<String> {
        self.read_prompt(text, false).await
    }

    async fn read_prompt(&mut self, text: &str, cancel_on_escape: bool) -> io::Result<String> {
        Ok(self.prompt_value(text, cancel_on_escape).await?.unwrap_or_default())
    }

    async fn prompt_value(&mut self, text: &str, cancel_on_escape: bool) -> io::Result<Option<String>> {
        print!("{text} ");
        io::stdout().flush()?;
        let mut line = Vec::new();
        loop {
            match self.byte().await? {
                b'\n' | b'\r' => break,
                27 if cancel_on_escape => {
                    println!();
                    return Ok(None);
                }
                8 | 127 if self.instant => {
                    if line.pop().is_some() {
                        while !line.is_empty() && std::str::from_utf8(&line).is_err() {
                            line.pop();
                        }
                        print!("\x08 \x08");
                    }
                }
                byte if !byte.is_ascii_control() => {
                    if line.len() >= 4096 {
                        return Err(io::Error::other("Input too long"));
                    }
                    line.push(byte);
                    if self.instant
                        && let Ok(value) = std::str::from_utf8(&line)
                    {
                        print!("{}", value.chars().next_back().unwrap_or_default());
                    }
                }
                _ => (),
            }
            if self.instant {
                io::stdout().flush()?;
            }
        }
        if self.instant {
            println!();
        }
        let value = String::from_utf8(line).map_err(|_| io::Error::other("Invalid input"))?;
        Ok(Some(value.trim().to_owned()))
    }

    async fn select(&mut self, title: &str, items: &[impl AsRef<str>]) -> io::Result<usize> {
        let mut index = 0;
        loop {
            self.render_menu(title, items, index)?;
            match self.byte().await? {
                b'\n' | b'\r' => return Ok(index + 1),
                27 => {
                    let wait = std::time::Duration::from_millis(100);
                    match tokio::time::timeout(wait, self.byte()).await {
                        Ok(Ok(b'[' | b'O')) => match self.byte().await? {
                            b'A' => index = (index + items.len() - 1) % items.len(),
                            b'B' => index = (index + 1) % items.len(),
                            _ => (),
                        },
                        Ok(Ok(_)) => return Ok(0),
                        Ok(Err(err)) => return Err(err),
                        Err(_) => return Ok(0),
                    }
                }
                _ => (),
            }
        }
    }

    fn render_menu(
        &self,
        title: &str,
        items: &[impl AsRef<str>],
        index: usize,
    ) -> io::Result<()> {
        let mut out = String::new();
        if self.instant { out.push_str("\x1b[2J\x1b[H"); } else { out.push('\n'); }
        let width = env::var("COLUMNS").ok().and_then(|v| v.parse::<usize>().ok())
            .map_or(40, |columns| columns.clamp(1, 40));
        let rule = "=".repeat(width);
        out.push_str(&format!("\n{ANSI_TERRACOTTA}{rule}{ANSI_RESET}\n"));
        out.push_str(&format!("  {ANSI_BOLD}{ANSI_TERRACOTTA}{title}{ANSI_RESET}\n"));
        if !self.subtitle.is_empty() {
            out.push_str(&format!("  {ANSI_DIM}{}{ANSI_RESET}\n", self.subtitle));
        }
        out.push_str(&format!("{ANSI_TERRACOTTA}{rule}{ANSI_RESET}\n"));
        if !self.breadcrumb.is_empty() {
            out.push_str(&format!("  {ANSI_DIM}{}{ANSI_RESET}\n", self.breadcrumb.join(" > ")));
        }
        out.push('\n');
        if !self.header.is_empty() {
            out.push_str(&self.header);
            out.push_str("\n\n");
        }
        let windows = cfg!(windows);
        for (i, item) in items.iter().enumerate() {
            let selected = i == index;
            let icon = match (selected, windows) {
                (true, true) => ">",
                (true, false) => "★",
                (false, true) => " ",
                (false, false) => "☆",
            };
            if selected {
                out.push_str(&format!(" {ANSI_REVERSE}{ANSI_BOLD}{icon} {}{ANSI_RESET}", item.as_ref()));
            } else {
                out.push_str(&format!("  {icon} {}", item.as_ref()));
            }
            out.push('\n');
        }
        print!("{out}");
        io::stdout().flush()
    }

    async fn model_groups(&self, editing: Option<(&str, &str)>) -> io::Result<Vec<(String, Vec<String>)>> {
        use std::collections::{HashMap, HashSet};

        let (catalog, providers) = tokio::join!(
            self.request("GET", "/v1/models", Value::Null),
            self.request("GET", PROVIDERS, Value::Null),
        );
        let catalog = catalog?;
        let providers = providers.unwrap_or(Value::Null);
        let mut active = HashSet::from(["opencode", "oc"]);
        for row in providers["connections"].as_array().into_iter().flatten() {
            if row["isActive"] == false {
                continue;
            }
            let Some(id) = row["provider"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            active.insert(id);
            let alias = row["providerSpecificData"]["prefix"].as_str().filter(|p| !p.is_empty())
                .unwrap_or(match id {
                    "claude" => "cc", "codex" => "cx", "gemini-cli" => "gc", "github" => "gh",
                    "antigravity" => "ag", "qwen" => "qw", "kiro" => "kr",
                    "cursor" => "cu", "qoder" | "qoder-cn" => "qd", "codebuddy-cn" => "cb",
                    "codebuddy-intl" => "cbai", "opencode" => "oc", "opencode-go" => "ocg",
                    "opencode-zen" => "ocz", _ => id,
                });
            active.insert(alias);
        }
        let mut groups: Vec<(String, Vec<String>)> = Vec::new();
        let mut indices = HashMap::new();
        for row in catalog["data"].as_array().ok_or_else(|| io::Error::other("Invalid local model catalog"))? {
            let (Some(owner), Some(id)) = (row["owned_by"].as_str(), row["id"].as_str()) else {
                continue;
            };
            if owner == "combo" {
                let Some((current, renamed)) = editing else { continue };
                if id == current || id == renamed || !Self::valid_combo_id(id) {
                    continue;
                }
            } else if !active.contains(owner) || owner.is_empty()
                || id.trim().is_empty()
                || id.len() > 4096 || id.chars().any(char::is_control) || id.contains("://")
            {
                continue;
            }
            let index = *indices.entry(owner).or_insert_with(|| {
                groups.push((owner.to_owned(), Vec::new()));
                groups.len() - 1
            });
            groups[index].1.push(id.to_owned());
        }
        groups.sort_by_key(|(owner, _)| owner != "combo");
        Ok(groups)
    }

    async fn select_model(&mut self, name: &str, current: Option<&str>) -> io::Result<Option<String>> {
        self.select_model_for(name, current, None).await
    }

    async fn select_model_for(
        &mut self,
        name: &str,
        current: Option<&str>,
        editing: Option<(&str, &str)>,
    ) -> io::Result<Option<String>> {
        const ORDER: &[&str] = &[
            "combo", "cc", "ag", "cx", "if", "qw", "gc", "gh", "kr", "oc", "openrouter", "glm", "kimi",
            "minimax", "openai", "anthropic", "gemini",
        ];
        let title = format!("Select {name} Model");
        let mut groups = match self.model_groups(editing).await {
            Ok(groups) => groups,
            Err(_) => {
                println!("Local model list unavailable.");
                Vec::new()
            }
        };
        if groups.is_empty() {
            println!("\n{title}\nNo connected providers found. Please connect a provider in Providers menu first.");
            let action = self.read_prompt("m. Enter custom model ID / 0. Cancel:", true).await?;
            if !action.eq_ignore_ascii_case("m") {
                return Ok(None);
            }
            let id = self.read_prompt("Enter custom model ID:", true).await?;
            return Ok((!id.is_empty()).then_some(id));
        }
        // Search follows catalog order, unlike the sorted provider menu.
        let all: Vec<String> = groups.iter().flat_map(|(_, ids)| ids.iter().cloned()).collect();
        groups.sort_by_key(|(owner, _)| {
            ORDER.iter().position(|&alias| alias == owner.as_str()).unwrap_or(ORDER.len())
        });
        let labels: Vec<_> = groups.iter().map(|(owner, _)| {
            match owner.as_str() {
                "combo" => "[Combos]", "cc" => "Claude Code", "ag" => "Antigravity",
                "cx" => "OpenAI Codex", "if" => "iFlow AI", "qw" => "Qwen Code",
                "gc" => "Gemini CLI", "gh" => "GitHub Copilot", "kr" => "Kiro AI",
                "oc" | "opencode" => "OpenCode Free", "openrouter" => "OpenRouter",
                "glm" => "Zai GLM Coding", "kimi" => "Kimi Coding", "minimax" => "Minimax Coding",
                "openai" => "OpenAI", "anthropic" => "Anthropic", "gemini" => "Gemini",
                other => return crate::open_sse::providers::ALL.iter()
                    .find(|p| [p.id, p.alias, p.ui_alias].contains(&other))
                    .map_or_else(|| format!("Custom [{}]", opaque_tag(other)), |_| other.to_owned()),
            }.to_owned()
        }).collect();
        let mut query = String::new();
        loop {
            println!("\n{title}");
            if let Some(id) = current {
                println!("Current: {}", model_label(id));
            }
            if !query.is_empty() {
                let matches: Vec<_> = all.iter().filter(|id| id.to_lowercase().contains(&query)).collect();
                println!("Search results: {} found", matches.len());
                if matches.is_empty() {
                    println!("No matching models found.");
                }
                for (i, id) in matches.iter().enumerate() {
                    println!("  {}. {}", i + 1, model_label(id));
                }
                let input = self.read_prompt("Number / 0. Back to providers / s. Search again:", true).await?;
                if input.eq_ignore_ascii_case("s") {
                    query = self.read_prompt("Enter search keyword:", true).await?.to_lowercase();
                } else if let Some(i) = input.parse::<usize>().ok().and_then(|n| n.checked_sub(1)) {
                    if let Some(id) = matches.get(i) {
                        return Ok(Some(id.to_string()));
                    }
                    if matches.is_empty() {
                        query.clear();
                    }
                } else {
                    query.clear();
                }
                continue;
            }
            if groups.len() == 1 {
                println!("[{}]", labels[0]);
                for (i, id) in groups[0].1.iter().enumerate() {
                    println!("  {}. {}", i + 1, model_label(id));
                }
            } else {
                println!("[Providers & Groups]");
                for (i, label) in labels.iter().enumerate() {
                    println!("  {}. {label} ({} models)", i + 1, groups[i].1.len());
                }
            }
            let input = self.read_prompt("Number or keyword / s. Search / m. Enter model ID / 0. Cancel:", true).await?;
            match input.as_str() {
                "" | "0" => return Ok(None),
                "m" | "M" => {
                    let id = self.read_prompt("Enter custom model ID:", true).await?;
                    if !id.is_empty() {
                        return Ok(Some(id));
                    }
                }
                "s" | "S" => query = self.read_prompt("Enter search keyword:", true).await?.to_lowercase(),
                _ => {
                    let Some(i) = input.parse::<usize>().ok().and_then(|n| n.checked_sub(1)) else {
                        query = input.to_lowercase();
                        continue;
                    };
                    if groups.len() == 1 {
                        if let Some(id) = groups[0].1.get(i) {
                            return Ok(Some(id.clone()));
                        }
                    } else if let Some((_, ids)) = groups.get(i) {
                        loop {
                            println!("{title} > {}", labels[i]);
                            for (j, id) in ids.iter().enumerate() {
                                println!("  {}. {}", j + 1, model_label(id));
                            }
                            let input = self.read_prompt("Enter number to select (0 to back):", true).await?;
                            let Some(j) = input.parse::<usize>().ok().and_then(|n| n.checked_sub(1)) else { break };
                            if let Some(id) = ids.get(j) {
                                return Ok(Some(id.clone()));
                            }
                        }
                        continue;
                    }
                    query = input;
                }
            }
        }
    }

    async fn tool_status(&self, path: &str) -> Value {
        const STATUS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
        match tokio::time::timeout(STATUS_TIMEOUT, self.request("GET", path, Value::Null)).await {
            Ok(Ok(data)) if data["error"].is_null() => data,
            _ => Value::Null,
        }
    }

    const HERMES: &'static str = "/api/cli-tools/hermes-settings";
    const PROFILES: &'static str = "/api/cli-tools/hermes-profiles";
    const OPENCLAW: &'static str = "/api/cli-tools/openclaw-settings";

    fn profile_label(name: &str) -> String {
        if name == "default" { name.to_owned() } else { format!("Profile [{}]", opaque_tag(name)) }
    }

    async fn hermes_status(&mut self) -> io::Result<()> {
        loop {
            let data = self.tool_status(Self::PROFILES).await;
            let Some(profiles) = data["profiles"].as_array().filter(|p| !p.is_empty()) else {
                println!("Hermes: Unknown (profiles unavailable)");
                return Ok(());
            };
            let mut items = vec![String::from("Back")];
            let mut names = Vec::new();
            for profile in profiles {
                let Some(name) = profile["name"].as_str().filter(|s| {
                    (1..=64).contains(&s.len()) && s.as_bytes()[0].is_ascii_alphanumeric()
                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                }) else { continue };
                let state = match profile["has9Router"].as_bool() {
                    Some(true) => "9router",
                    Some(false) if profile["baseUrl"].as_str().is_some_and(|s| !s.is_empty()) => "Other endpoint",
                    Some(false) => "Not configured",
                    None => "Unknown",
                };
                let display = Self::profile_label(name);
                let mut line = format!("{display} - {state}");
                if let Some(model) = profile["model"].as_str().filter(|s| status_id(s)) {
                    line.push_str(" - ");
                    line.push_str(&model_label(model));
                }
                items.push(line);
                names.push((name, display));
            }
            if names.is_empty() {
                println!("Hermes: Unknown (no valid profiles)");
                return Ok(());
            }
            if names.len() == profiles.len() {
                items.push(format!("Apply to All Profiles ({})", names.len()));
            }
            let choice = self.select("Hermes | Select profile", &items).await?;
            if choice < 2 {
                return Ok(());
            }
            let Some(&(name, ref display)) = names.get(choice - 2) else {
                if names.len() == profiles.len() && choice == names.len() + 2 {
                    self.configure_agent(Self::PROFILES, &data, false).await?;
                }
                continue;
            };
            let path = format!("{}?profile={name}", Self::HERMES);
            let status = self.tool_status(&path).await;
            if status["installed"] != false && status["profile"]["name"].as_str() != Some(name) {
                println!("Hermes ({display}): Unknown");
                continue;
            }
            println!("Hermes ({display}): {}", tool_state(&status));
            if status["installed"] == true
                && let Some(model) = status["settings"]["model"]["default"].as_str().filter(|s| status_id(s))
            {
                println!("Model: {}", model_label(model));
            }
            if status["installed"] == true {
                self.agent_actions(&format!("Hermes ({display})"), &path, &status).await?;
            }
        }
    }

    async fn agent_actions(&mut self, title: &str, path: &str, status: &Value) -> io::Result<()> {
        match self.select(title, &["Back", "Quick Setup", "Reset 9Router Settings"]).await? {
            2 => self.configure_agent(path, status, false).await,
            3 => self.configure_agent(path, status, true).await,
            _ => Ok(()),
        }
    }

    async fn openclaw_status(&mut self) -> io::Result<()> {
        let status = self.tool_status(Self::OPENCLAW).await;
        println!("OpenClaw: {}", tool_state(&status));
        if status["installed"] != true {
            return Ok(());
        }
        let settings = &status["settings"];
        let provider = &settings["models"]["providers"]["9router"];
        if let Some(model) = settings["agents"]["defaults"]["model"]["primary"]
            .as_str().and_then(|id| id.strip_prefix("9router/"))
            .or_else(|| provider["models"][0]["id"].as_str())
            .filter(|s| status_id(s))
        {
            println!("Model: {}", model_label(model));
        }
        self.agent_actions("OpenClaw", Self::OPENCLAW, &status).await
    }

    async fn terminal_header(&self, addr: SocketAddr) -> String {
        let (status, keys) = tokio::join!(self.tool_status(TUNNEL_STATUS), self.tool_status(KEYS));
        let (state, endpoint) = Self::endpoint(addr, &status);
        let mut lines = Vec::new();
        match state {
            "ON" => {
                let short = status["tunnel"]["shortId"].as_str().unwrap_or("-");
                lines.push(format!("Endpoint: {ANSI_GREEN}{endpoint}{ANSI_RESET}"));
                lines.push(format!("Tunnel:   {ANSI_GREEN}ON{ANSI_RESET} {ANSI_DIM}({short}){ANSI_RESET}"));
            }
            "OFF" => {
                lines.push(format!("Endpoint: {endpoint}"));
                lines.push(format!("Tunnel:   {ANSI_RED}OFF{ANSI_RESET} {ANSI_DIM}(local only){ANSI_RESET}"));
            }
            _ => {
                lines.push(format!("Endpoint: {endpoint}"));
                lines.push(format!("Tunnel:   {ANSI_YELLOW}Unavailable{ANSI_RESET}"));
            }
        }
        let keys: Vec<&str> = keys["keys"].as_array().into_iter().flatten()
            .filter_map(|row| row["key"].as_str())
            .filter(|key| !key.is_empty() && key.len() <= 256 && key.bytes().all(|b| b.is_ascii_graphic()))
            .collect();
        if keys.is_empty() {
            lines.push(format!("Key:      {ANSI_DIM}No API keys yet{ANSI_RESET}"));
        } else {
            lines.push(format!("Key:      {ANSI_CYAN}{}{ANSI_RESET}", keys[0]));
            for key in keys.iter().skip(1) {
                lines.push(format!("          {ANSI_CYAN}{key}{ANSI_RESET}"));
            }
        }
        lines.join("\n")
    }

    fn endpoint(addr: SocketAddr, status: &Value) -> (&'static str, String) {
        let tunnel = &status["tunnel"];
        let local = format!("http://{addr}/v1");
        let (state, endpoint) = match (tunnel["enabled"].as_bool(), tunnel["running"].as_bool()) {
            (Some(true), Some(true)) => {
                // Accept only the exact public origin generated by the tunnel manager.
                let public = tunnel["shortId"].as_str()
                    .filter(|id| (1..=62).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric()))
                    .map(|id| format!("https://r{id}.abc-tunnel.us"))
                    .filter(|origin| tunnel["publicUrl"].as_str() == Some(origin.as_str()));
                ("ON", public.map_or(local, |origin| format!("{origin}/v1")))
            }
            (Some(false), Some(false)) => ("OFF", local),
            _ => ("Unavailable", local),
        };
        (state, endpoint)
    }

    async fn clipboard(secret: &str) -> bool {
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        let tool = if cfg!(target_os = "macos") { "/usr/bin/pbcopy" }
            else if cfg!(windows) { r"C:\Windows\System32\clip.exe" }
            else if env::var_os("WAYLAND_DISPLAY").is_some() { "/usr/bin/wl-copy" }
            else { "/usr/bin/xclip" };
        let mut cmd = tokio::process::Command::new(tool);
        if tool.ends_with("/xclip") { cmd.args(["-selection", "clipboard"]); }
        cmd.env_clear().stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        for name in ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY", "SystemRoot"] {
            if let Some(value) = env::var_os(name) { cmd.env(name, value); }
        }
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut child = cmd.spawn().ok()?;
            let mut input = child.stdin.take()?;
            input.write_all(secret.as_bytes()).await.ok()?;
            drop(input);
            child.wait().await.ok()?.success().then_some(())
        }).await.ok().flatten().is_some()
    }

    async fn manage_key(&mut self, id: Option<&str>) -> io::Result<()> {
        if !self.listener.ip().is_loopback() || self.listener.port() == 0 || !self.hidden_input_available()
            || ["CI", "SSH_TTY", "SSH_CONNECTION"].iter().any(|k| env::var_os(k).is_some()) {
            println!("Use a secure local terminal or the Dashboard.");
            return Ok(());
        }
        let (path, body) = if let Some(id) = id {
            if !self.confirm_action("Copy this key to the system clipboard? Other apps may read it.", "COPY").await? { return Ok(()); }
            ("/api/cli-tools/copy-key", json!({"apiKeyId":id}))
        } else {
            let Some(name) = self.hidden_line("API key name").await? else { return Ok(()) };
            let name = name.trim();
            if name.is_empty() || name.len() > 100 || name.chars().any(char::is_control) {
                println!("Invalid API key name.");
                return Ok(());
            }
            if !self.confirm_action("Create an unrestricted API key?", "CREATE").await? { return Ok(()); }
            (KEYS, json!({"name":name}))
        };
        let Some(password) = self.hidden_line("Dashboard password").await? else { return Ok(()) };
        let Some(cookie) = self.password_session(password).await? else { return Ok(()) };
        let origin = format!("http://{}", self.listener);
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never()).timeout(std::time::Duration::from_secs(15)).build().map_err(io::Error::other)?;
        let result = async {
            let mut response = client.post(format!("{origin}{path}"))
                .header(http::header::ORIGIN, origin.as_str()).header(http::header::COOKIE, cookie)
                .json(&body).send().await.ok()?;
            if !response.status().is_success() { return None; }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.ok()? {
                if bytes.len() + chunk.len() > RESPONSE_LIMIT { return None; }
                bytes.extend_from_slice(&chunk);
            }
            serde_json::from_slice::<Value>(&bytes).ok()
        }.await;
        let Some(key) = result.as_ref().and_then(|v| v["key"].as_str())
            .filter(|v| !v.is_empty() && v.bytes().all(|c| c.is_ascii_graphic())) else {
            println!("Cannot confirm key operation. Check the Dashboard before retrying.");
            return Ok(());
        };
        if id.is_none() {
            println!("API key created.");
            if !self.confirm_action("Copy the new key to the system clipboard? Other apps may read it.", "COPY").await? { return Ok(()); }
        }
        if self.hidden_input_available() && Self::clipboard(key).await { println!("Key copied."); }
        else { println!("Clipboard unavailable. Use the Dashboard to copy the key."); }
        Ok(())
    }

    async fn endpoint_text(&self) -> String {
        let status = self.tool_status(TUNNEL_STATUS).await;
        Self::endpoint(self.addr, &status).1
    }

    async fn show_key_endpoint(&self) {
        println!("Endpoint: {}", self.endpoint_text().await);
    }

    async fn admin_action(&mut self, tunnel: Option<bool>) -> io::Result<()> {
        let dashboard = self.dashboard_url();
        let listener = self.listener;
        if listener.port() == 0 || !(listener.ip() == std::net::Ipv4Addr::LOCALHOST
            || listener.ip() == std::net::Ipv6Addr::LOCALHOST) || !self.hidden_input_available()
        {
            println!("A direct loopback listener and secure terminal are required. Use the local Dashboard.");
            return Ok(());
        }
        let status = self.tool_status("/api/auth/status").await;
        if !matches!(status["authMode"].as_str(), Some("password" | "both"))
            || status["hasPassword"] != true || status["requireLogin"] != true
        {
            println!("Use the configured sign-in method at {dashboard} to manage this setting.");
            return Ok(());
        }
        let (question, action) = match tunnel {
            Some(true) => ("Expose the API publicly through a Cloudflare tunnel?", "ENABLE"),
            Some(false) => ("Stop the Cloudflare tunnel and disconnect remote clients?", "DISABLE"),
            None if status["authMode"] == "both" => ("Disable optional SSO and use password-only login?", "PASSWORD"),
            None => {
                println!("Already using password-only login.");
                return Ok(());
            }
        };
        let Some(password) = self.hidden_line("Dashboard password").await? else { return Ok(()) };
        if !self.confirm_action(question, action).await? { return Ok(()) }
        let Some(cookie) = self.password_session(password).await? else {
            println!("Sign in at {dashboard} to continue.");
            return Ok(());
        };
        let settings = Self::session_request(self.app, &cookie, "GET", SETTINGS, None).await;
        let Some(cfg) = settings.filter(|cfg| cfg["hasPassword"] == true && cfg["requireLogin"] == true
            && cfg["authMode"] == status["authMode"]) else {
            println!("Cannot verify current settings. Check {dashboard}.");
            return Ok(());
        };
        let Some(enable) = tunnel else {
            let patch = json!({"authMode":"password"});
            match Self::session_request(self.app, &cookie, "PATCH", SETTINGS, Some(&patch)).await {
                Some(saved) if saved["authMode"] == "password" => println!("Login mode: password only."),
                _ => println!("Cannot confirm login mode. Check {dashboard}."),
            }
            return Ok(());
        };
        if enable && (cfg["requireApiKey"] != true || cfg["tunnelDashboardAccess"] != false) {
            println!("Require API keys and block tunnel access to the Dashboard first: {dashboard}.");
            return Ok(());
        }
        if Self::tunnel_action(listener, cookie, enable).await == Some(true) {
            println!("Tunnel {}.", if enable { "enabled" } else { "disabled" });
        } else {
            println!("Cannot confirm tunnel state. Check {dashboard} before retrying.");
        }
        Ok(())
    }

    async fn tunnel_action(listener: SocketAddr, cookie: http::HeaderValue, enable: bool) -> Option<bool> {
        // Use the running server's own socket so the API verifies the actual peer.
        let origin = format!("http://{listener}");
        let path = if enable { "/api/tunnel/enable" } else { "/api/tunnel/disable" };
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never()).timeout(std::time::Duration::from_secs(120)).build().ok()?;
        let mut response = client.post(format!("{origin}{path}"))
            .header(http::header::ORIGIN, origin).header(http::header::COOKIE, cookie)
            .send().await.ok()?;
        if !response.status().is_success() { return None; }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > RESPONSE_LIMIT { return None; }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<Value>(&bytes).ok()?["success"].as_bool()
    }

    async fn settings(&mut self, addr: SocketAddr) -> io::Result<()> {
        self.subtitle.clear();
        self.breadcrumb = vec!["9Router".to_owned(), "Settings".to_owned()];
        loop {
            let (status, cfg) = tokio::join!(self.tool_status(TUNNEL_STATUS), self.tool_status(SETTINGS));
            let (state, endpoint) = Self::endpoint(addr, &status);
            let auth = match cfg["authMode"].as_str() {
                Some(mode @ ("password" | "both" | "sso" | "saml" | "oidc")) => mode,
                _ => "Unavailable",
            };
            let enabled = cfg["rtkEnabled"].as_bool();
            let flag = |value: Option<bool>| match value {
                Some(true) => "ON",
                Some(false) => "OFF",
                None => "Unavailable",
            };
            let rtk = flag(enabled);
            let headroom = flag(cfg["headroomEnabled"].as_bool());
            let colored = |value: &str, good: bool| if good {
                format!("{ANSI_GREEN}{value}{ANSI_RESET}")
            } else {
                format!("{ANSI_RED}{value}{ANSI_RESET}")
            };
            let tunnel_line = match state {
                "ON" => format!("{ANSI_GREEN}ON{ANSI_RESET} {ANSI_DIM}({}){ANSI_RESET}",
                    status["tunnel"]["shortId"].as_str().unwrap_or("-")),
                "OFF" => format!("{ANSI_RED}OFF{ANSI_RESET} {ANSI_DIM}(local only){ANSI_RESET}"),
                _ => format!("{ANSI_YELLOW}Unavailable{ANSI_RESET}"),
            };
            let auth_color = if auth == "password" { ANSI_GREEN } else { ANSI_YELLOW };
            let headroom_line = flag(cfg["headroomEnabled"].as_bool());
            self.header = format!(
                "  Endpoint: {}\n  Tunnel:   {}\n  RTK:      {} {ANSI_DIM}(Token Saver){ANSI_RESET}\n  Headroom: {} {ANSI_DIM}({}){ANSI_RESET}\n  Auth:     {auth_color}{}{ANSI_RESET} {ANSI_DIM}(login mode){ANSI_RESET}",
                if state == "ON" { format!("{ANSI_GREEN}{endpoint}{ANSI_RESET}") } else { endpoint },
                tunnel_line,
                colored(&rtk, enabled == Some(true)),
                colored(&headroom_line, cfg["headroomEnabled"].as_bool() == Some(true)),
                cfg["headroomUrl"].as_str().filter(|s| !s.is_empty()).unwrap_or("http://localhost:8787"),
                auth.to_uppercase(),
            );
            let title = "⚙️  Settings";
            let mut items = vec!["Back", "Reset Password to Default"];
            if let Some(on) = enabled {
                items.push(if on { "Disable Token Saver (RTK)" } else { "Enable Token Saver (RTK)" });
            } else {
                println!("To change RTK, sign in to the dashboard and open Token Saver.");
            }
            let headroom_choice = items.len() + 1;
            let headroom_on = cfg["headroomEnabled"].as_bool();
            if let Some(on) = headroom_on {
                items.push(if on { "Disable Headroom" } else { "Enable Headroom" });
            }
            let first = items.len() + 1;
            items.extend(["Tunnel ON", "Tunnel OFF", "Reset Auth Mode to Password"]);
            match (self.select(&title, &items).await?, enabled) {
                (i, _) if (first..first + 3).contains(&i) => {
                    self.admin_action(match i - first { 0 => Some(true), 1 => Some(false), _ => None }).await?;
                    continue;
                }
                (i, _) if i == headroom_choice && headroom_on.is_some() => {
                    let next = headroom_on == Some(false);
                    let target = flag(Some(next));
                    if self.confirm_action(&format!("Turn Headroom {target}?"), "HEADROOM").await? {
                        let saved = self.request("PATCH", SETTINGS, json!({"headroomEnabled":next})).await?;
                        if saved["headroomEnabled"].as_bool() == Some(next) {
                            println!("Headroom: {target}");
                        } else {
                            println!("Could not confirm Headroom update. Check dashboard settings.");
                        }
                    }
                    continue;
                }
                (3, Some(on)) => {
                    let next = !on;
                    let target = flag(Some(next));
                    let question = format!("Turn Token Saver (RTK) {target}?");
                    if self.confirm_action(&question, "RTK").await? {
                        match self.request("PATCH", SETTINGS, json!({"rtkEnabled": next})).await {
                            Ok(saved) if saved["rtkEnabled"].as_bool() == Some(next) => {
                                println!("Token Saver (RTK): {target}");
                            }
                            _ => println!("Could not confirm RTK update. Check dashboard settings."),
                        }
                    }
                    continue;
                }
                (2, _) => {}
                _ => return Ok(()),
            }
            let warning = "Reset dashboard password to the initial password? Type RESET:";
            if self.prompt(warning).await? == "RESET" {
                self.request("POST", "/api/auth/reset-password", json!({}))
                    .await?;
                println!("Password reset. Change the initial password before remote use.");
            }
        }
    }

    fn hidden_input_available(&self) -> bool {
        #[cfg(unix)]
        {
            use std::io::IsTerminal;
            if !self.instant || !io::stdin().is_terminal() || !io::stdout().is_terminal() {
                return false;
            }
            let Ok(out) = Mode::stty().env("LC_ALL", "C").arg("-a").output() else {
                return false;
            };
            let flags = String::from_utf8_lossy(&out.stdout);
            out.status.success() && flags.split_ascii_whitespace()
                .any(|flag| flag.trim_end_matches(';') == "-echo")
        }
        #[cfg(windows)]
        {
            self.instant && windows_console::hidden()
        }
        #[cfg(not(any(unix, windows)))]
        false
    }

    async fn hidden_line(&mut self, prompt: &str) -> io::Result<Option<String>> {
        self.hidden_field(prompt, false).await
    }

    async fn hidden_field(&mut self, prompt: &str, keep: bool) -> io::Result<Option<String>> {
        const INPUT_LIMIT: usize = 4096;
        if !self.hidden_input_available() {
            println!("Hidden input unavailable. Action cancelled.");
            return Ok(None);
        }
        // Keep all subsequent bytes hidden until an independent challenge succeeds.
        self.hidden_pending = true;
        let hint = if keep { "Esc to cancel, empty to keep" } else { "Esc or empty to cancel" };
        print!("{prompt} (hidden, {hint}): ");
        io::stdout().flush()?;
        let mut line = Vec::new();
        let mut invalid = false;
        loop {
            match self.raw_byte().await? {
                b'\n' | b'\r' => break,
                27 => {
                    println!();
                    return Ok(None);
                }
                8 | 127 => { line.pop(); }
                byte if !byte.is_ascii_control() && line.len() < INPUT_LIMIT => line.push(byte),
                _ => invalid = true,
            }
        }
        println!();
        if invalid || !self.hidden_input_available() {
            println!("Input rejected. Action cancelled.");
            return Ok(None);
        }
        Ok(String::from_utf8(line).ok().filter(|s| keep || !s.trim().is_empty()))
    }

    async fn input_quiet(&mut self) -> io::Result<bool> {
        const QUIET: std::time::Duration = std::time::Duration::from_millis(100);
        if let Ok(byte) = tokio::time::timeout(QUIET, self.raw_byte()).await {
            byte?;
            return Ok(false);
        }
        Ok(true)
    }

    fn challenge(action: &str) -> io::Result<String> {
        use ring::rand::{SecureRandom, SystemRandom};

        let mut nonce = [0_u8; 4];
        SystemRandom::new().fill(&mut nonce)
            .map_err(|_| io::Error::new(io::ErrorKind::Interrupted, "Confirmation unavailable. Action cancelled."))?;
        Ok(format!("{action} {:08X}", u32::from_be_bytes(nonce)))
    }

    async fn discard_cancelled_input(&mut self) -> io::Result<()> {
        // Only a fresh full line can separate delayed paste bytes from menu input.
        loop {
            if !self.hidden_input_available() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "Hidden input unavailable."));
            }
            let expected = Self::challenge("BACK")?;
            print!("\nAction cancelled. Press Enter, then type {expected} and press Enter to resume (hidden): ");
            io::stdout().flush()?;
            let mut matched = 0;
            loop {
                match self.raw_byte().await? {
                    b'\n' | b'\r' if matched == expected.len() => break,
                    b'\n' | b'\r' => matched = 0,
                    byte if expected.as_bytes().get(matched) == Some(&byte) => matched += 1,
                    _ => matched = expected.len() + 1,
                }
            }
            println!();
            if self.input_quiet().await? && self.hidden_input_available() {
                return Ok(());
            }
        }
    }

    async fn confirm_action(&mut self, question: &str, action: &str) -> io::Result<bool> {
        if !self.hidden_input_available() {
            println!("Independent confirmation unavailable. Action cancelled.");
            return Ok(false);
        }
        self.hidden_pending = true;
        if !self.input_quiet().await? {
            println!("Independent confirmation unavailable. Action cancelled.");
            return Ok(false);
        }
        let expected = Self::challenge(action)?;
        let answer = self.hidden_line(&format!("{question} Type {expected}")).await?;
        if answer.as_deref() != Some(expected.as_str()) || !self.input_quiet().await? {
            return Ok(false);
        }
        self.hidden_pending = false;
        Ok(true)
    }

    async fn connection_name(&mut self) -> io::Result<Option<String>> {
        let Some(name) = self.hidden_line("Connection Name").await? else {
            return Ok(None);
        };
        let name = name.trim();
        if name.len() > 64 || !name.split(' ').filter(|s| !s.is_empty()).all(|word| {
            word.len() <= 20 && status_id(word)
                && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        }) {
            println!("Use a short, non-secret connection name.");
            return Ok(None);
        }
        Ok(Some(name.to_owned()))
    }

    const DEVICE_PROVIDERS: &'static [&'static str] = &["github", "qwen", "kiro", "glm"];
    const OAUTH_LIMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);

    fn dashboard_url(&self) -> String {
        format!("http://{}/dashboard", self.addr)
    }

    async fn oauth_login(&mut self, display: &str) -> io::Result<Option<http::HeaderValue>> {
        let status = self.request("GET", "/api/auth/status", Value::Null).await?;
        match status["authMode"].as_str() {
            Some("sso" | "saml" | "oidc") => {
                println!("SSO required. Sign in at {} and add the connection under Providers.", self.dashboard_url());
                return Ok(None);
            }
            Some("password" | "both") => (),
            _ => {
                println!("Cannot determine sign-in mode. Open {} to continue.", self.dashboard_url());
                return Ok(None);
            }
        }
        let Some(password) = self.hidden_line("Dashboard password for OAuth").await? else {
            return Ok(None);
        };
        if !self.confirm_action(&format!("Authorize a new {display} connection?"), "ADD").await? {
            return Ok(None);
        }
        self.password_session(password).await
    }

    async fn password_session(&self, password: String) -> io::Result<Option<http::HeaderValue>> {
        use crate::lib::auth::SESSION_COOKIE;
        let request = Request::post("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(json!({"password":password}).to_string()))
            .map_err(|_| io::Error::other("Cannot prepare dashboard login"))?;
        let Ok(response) = self.app.clone().oneshot(request).await;
        if !response.status().is_success() {
            println!("Dashboard sign-in failed ({}). Open {} to continue.", response.status(), self.dashboard_url());
            return Ok(None);
        }
        let pair = response.headers().get(http::header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.split(';').skip(1).any(|attr| attr.trim().eq_ignore_ascii_case("Secure")))
            .and_then(|v| v.split(';').next())
            .filter(|v| v.split_once('=').is_some_and(|(k, t)| k == SESSION_COOKIE && !t.is_empty()));
        let Some(mut cookie) = pair.and_then(|v| http::HeaderValue::from_str(v).ok()) else {
            println!("Dashboard session unavailable.");
            return Ok(None);
        };
        cookie.set_sensitive(true);
        Ok(Some(cookie))
    }

    async fn oauth_request(app: &Router, cookie: &http::HeaderValue, provider: &str, action: &str, body: Option<&Value>) -> Option<Value> {
        let method = if body.is_some() { "POST" } else { "GET" };
        Self::session_request(app, cookie, method, &format!("/api/oauth/{provider}/{action}"), body).await
    }

    async fn session_request(app: &Router, cookie: &http::HeaderValue, method: &str, path: &str, body: Option<&Value>) -> Option<Value> {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(http::header::COOKIE, cookie.clone())
            .header("content-type", "application/json")
            .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string()))).ok()?;
        let Ok(response) = app.clone().oneshot(request).await;
        if !response.status().is_success() { return None; }
        let bytes = axum::body::to_bytes(response.into_body(), RESPONSE_LIMIT).await.ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn login_url(value: &Value) -> Option<&str> {
        let text = value.as_str()?;
        let url = url::Url::parse(text).ok()?;
        (url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
            && text.bytes().all(|b| b.is_ascii_graphic())).then_some(text)
    }

    async fn show_login_link(link: &str, copy: bool) {
        println!("Open in your browser: {link}");
        if copy && Self::clipboard(link).await { println!("Link copied to clipboard."); }
    }

    async fn device_login_on(app: &Router, cookie: &http::HeaderValue, provider: &str, copy: bool) -> Option<Value> {
        use tokio::time::{Duration, sleep, timeout};
        const INTERVAL: u64 = 5;
        let data = Self::oauth_request(app, cookie, provider, "device-code", None).await?;
        let device = data["device_code"].as_str().filter(|v| !v.is_empty())?;
        let complete = Self::login_url(&data["verification_uri_complete"]);
        let link = complete.or_else(|| Self::login_url(&data["verification_uri"]))?;
        Self::show_login_link(link, copy).await;
        if complete.is_none() {
            let code = data["user_code"].as_str().filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_graphic()))?;
            println!("Enter code: {code}");
        }
        let payload = json!({"deviceCode":device,"codeVerifier":data["codeVerifier"],"extraData":data["extraData"]});
        let ttl = data["expires_in"].as_u64().unwrap_or(Self::OAUTH_LIMIT.as_secs()).min(Self::OAUTH_LIMIT.as_secs());
        let mut interval = data["interval"].as_u64().unwrap_or(INTERVAL).clamp(INTERVAL, Self::OAUTH_LIMIT.as_secs());
        timeout(Duration::from_secs(ttl), async {
            loop {
                sleep(Duration::from_secs(interval)).await;
                let result = Self::oauth_request(app, cookie, provider, "poll", Some(&payload)).await?;
                if result["fatal"] == true || result["pending"] != true { return Some(result); }
                if result["error"] == "slow_down" { interval += INTERVAL; }
            }
        }).await.ok().flatten()
    }

    async fn oauth_flow(&mut self, provider: &str, cookie: &http::HeaderValue, device: bool) -> io::Result<Option<Value>> {
        let copy = self.hidden_input_available() && self.listener.ip().is_loopback()
            && ["CI", "SSH_TTY", "SSH_CONNECTION", "SSH_CLIENT"].iter().all(|k| env::var_os(k).is_none())
            && self.confirm_action("Copy the sign-in link to the clipboard? Other apps may read it.", "COPY").await?;
        if device {
            println!("Waiting for device authorization (Esc to cancel).");
            // Keep the same polling future alive across unrelated keystrokes.
            let input = &mut self.input;
            let app = self.app;
            let poll = Self::device_login_on(app, cookie, provider, copy);
            tokio::pin!(poll);
            loop {
                tokio::select! {
                    biased;
                    byte = input.recv() => match byte.transpose()? {
                        Some(27) => return Ok(None),
                        Some(3 | 4) | None => return Err(io::ErrorKind::UnexpectedEof.into()),
                        _ => (),
                    },
                    result = &mut poll => return Ok(result),
                }
            }
        }
        let redirect = if provider == "codex" { "http://localhost:1455/auth/callback" } else { "http://localhost:20128/callback" };
        let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("redirect_uri", redirect).finish();
        let Some(data) = Self::oauth_request(self.app, cookie, provider, &format!("authorize?{query}"), None).await else { return Ok(None) };
        let (Some(link), Some(state), Some(verifier)) = (Self::login_url(&data["authUrl"]), data["state"].as_str(), data["codeVerifier"].as_str()) else { return Ok(None) };
        if data["redirectUri"] != redirect || state.is_empty() || verifier.is_empty() { return Ok(None); }
        Self::show_login_link(link, copy).await;
        println!("Complete authorization and copy the callback URL.");
        let Some(raw) = self.hidden_line("Paste callback URL").await? else { return Ok(None) };
        if raw.trim().split_once('?').map(|v| v.0) != Some(redirect) { return Ok(None); }
        let Ok(callback) = url::Url::parse(raw.trim()) else { return Ok(None) };
        if callback.fragment().is_some() { return Ok(None); }
        let mut code = None;
        let mut matched = false;
        for (key, value) in callback.query_pairs() {
            match key.as_ref() {
                "code" if code.is_none() && !value.trim().is_empty() => code = Some(value.into_owned()),
                "state" if !matched && value == state => matched = true,
                "code" | "state" | "error" => return Ok(None),
                _ => (),
            }
        }
        let Some(code) = code.filter(|_| matched) else { return Ok(None) };
        if !self.confirm_action("Save this OAuth connection?", "SAVE").await? { return Ok(None); }
        let payload = json!({"code":code,"state":state,"redirectUri":redirect,"codeVerifier":verifier});
        Ok(Self::oauth_request(self.app, cookie, provider, "exchange", Some(&payload)).await)
    }

    async fn add_oauth(&mut self, provider: &str, display: &str) -> io::Result<()> {
        let device = Self::DEVICE_PROVIDERS.contains(&provider);
        if device && crate::lib::oauth::DeviceProvider::parse(provider).is_none() {
            println!("Device login unavailable for this provider.");
            return Ok(());
        }
        let Some(cookie) = self.oauth_login(display).await? else { return Ok(()) };
        match tokio::time::timeout(Self::OAUTH_LIMIT, self.oauth_flow(provider, &cookie, device)).await {
            Err(_) => println!("OAuth timed out. Check connections before retrying."),
            Ok(result) => match result? {
                Some(v) if v["success"] == true && v["connection"]["id"].as_str().is_some_and(|id| !id.is_empty()) => println!("Connection created successfully!"),
                _ => println!("OAuth cancelled, expired or failed. Check connections before retrying."),
            },
        }
        Ok(())
    }

    async fn providers_menu(&mut self) -> io::Result<()> {
        use crate::open_sse::providers;
        const API_KEY_PROVIDERS: &[&str] = &[
            "openrouter", "glm", "minimax", "kimi", "openai", "anthropic", "gemini",
        ];
        const OAUTH_PROVIDERS: &[&str] = &["claude", "codex", "gemini-cli", "github", "antigravity", "qwen", "kiro", "glm"];
        let oauth = OAUTH_PROVIDERS.iter().filter_map(|&id| providers::lookup(id)
            .filter(|p| p.id == id && !p.hidden && p.category != "webCookie").map(|p| (p, true)));
        let choices: Vec<_> = oauth.chain(API_KEY_PROVIDERS.iter().filter_map(|&id| {
            providers::lookup(id).filter(|p| {
                p.id == id && !p.hidden && p.category != "webCookie"
                    && (p.category == "apikey" || p.auth_modes.contains(&"apikey"))
            }).map(|p| (p, false))
        })).collect();
        self.subtitle.clear();
        self.header.clear();
        self.breadcrumb = vec!["9Router".to_owned(), "Providers".to_owned()];
        loop {
            let mut data = self.request("GET", PROVIDERS, Value::Null).await?;
            let count = match self.request("GET", Self::NODES, Value::Null).await {
                Ok(data) => data["nodes"].as_array().map(Vec::len),
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                    // Recheck access before treating the node count as optional.
                    data = self.request("GET", PROVIDERS, Value::Null).await?;
                    None
                }
                Err(_) => None,
            };
            let rows = data["connections"].as_array()
                .ok_or_else(|| io::Error::other("Invalid list response"))?;
            let mut items = vec!["Back".to_owned()];
            for &(p, oauth) in &choices {
                let n = rows.iter().filter(|row| Self::connection_owner(row) == Some(p.id)).count();
                items.push(format!("{} ({}) - {n} Connected", p.name, if oauth { "OAuth" } else { "API" }));
            }
            items.push(count.map_or_else(|| "Custom Providers".to_owned(),
                |n| format!("Custom Providers - {n} Configured")));
            let custom = items.len();
            // Keep existing accounts outside the CLI allowlists manageable.
            let mut others = Vec::new();
            for row in rows {
                let owner = Self::connection_owner(row);
                if choices.iter().any(|(p, _)| owner == Some(p.id)) {
                    continue;
                }
                let name = owner.and_then(providers::lookup).map_or("Custom", |p| p.name);
                items.push(format!("{name} | {}", Self::connection_label(row)));
                others.push(row);
            }
            match self.select("🔌 Providers Management", &items).await? {
                0 | 1 => return Ok(()),
                n if n == custom => self.custom_providers().await?,
                n if n > custom => self.detail(PROVIDERS, others[n - custom - 1], &items[n - 1]).await?,
                n => self.connection_list(PROVIDERS, None, Some(choices[n - 2])).await?,
            }
        }
    }

    fn connection_owner(row: &Value) -> Option<&str> {
        row["provider"].as_str().filter(|id| !id.is_empty()).or_else(|| row["providerId"].as_str())
    }

    fn connection_label(row: &Value) -> String {
        let tag = opaque_tag(row["id"].as_str().unwrap_or_default());
        let status = match row["testStatus"].as_str() {
            Some("active") => "Active",
            Some("error") => "Error",
            _ => "Unknown",
        };
        format!("Connection [{tag}] ({status})")
    }

    fn provider_header(p: &crate::open_sse::providers::Provider, oauth: bool) -> String {
        const PREVIEW: usize = 5;
        let alias = if p.alias.is_empty() { p.id } else { p.alias };
        let models = p.models.unwrap_or_default();
        let mut preview = models.iter().take(PREVIEW).map(|m| format!("{alias}/{}", m.id))
            .collect::<Vec<_>>().join(", ");
        if models.is_empty() {
            preview.push_str("No models configured");
        } else if models.len() > PREVIEW {
            preview.push_str(&format!(" (+{} more)", models.len() - PREVIEW));
        }
        format!("{} ({}) | Connections\nAlias: {alias}\nModels: {preview}", p.name, if oauth { "OAuth" } else { "API" })
    }

    async fn create_connection(
        &mut self, provider: &str, display: &str, node_updated_at: Option<&str>,
    ) -> io::Result<()> {
        let Some(name) = self.connection_name().await? else { return Ok(()) };
        let Some(key) = self.hidden_line("API Key").await? else { return Ok(()) };
        if key == name || !key.bytes().all(|b| b.is_ascii_graphic()) {
            println!("Invalid connection details.");
            return Ok(());
        }
        let confirm = format!("Save a new {display} connection?");
        if !self.confirm_action(&confirm, "ADD").await? {
            return Ok(());
        }
        let mut body = json!({"provider":provider, "name":name});
        body["apiKey"] = Value::String(key);
        if let Some(version) = node_updated_at {
            body["nodeUpdatedAt"] = json!(version);
        }
        let message = match self.request("POST", PROVIDERS, body).await {
            Ok(data) if data["connection"]["provider"] == provider
                && data["connection"]["id"].as_str().is_some_and(|id| !id.is_empty()) =>
                "Connection created. Use Test Connection to verify it.",
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists =>
                "This provider already has a connection with that name. Choose a different name.",
            Err(e) if node_updated_at.is_some() && e.kind() == io::ErrorKind::InvalidInput => {
                println!("Custom provider changed or unavailable. Reload and reselect it before adding a connection.");
                return Err(e);
            }
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => "Permission denied.",
            _ => "Could not confirm creation. Check the connection list before retrying.",
        };
        println!("{message}");
        Ok(())
    }

    const NODES: &'static str = "/api/provider-nodes";
    const NODE_TYPES: [(&'static str, &'static str, Option<&'static str>); 3] = [
        ("OpenAI Chat", "openai-compatible", Some("chat")),
        ("OpenAI Responses", "openai-compatible", Some("responses")),
        ("Anthropic", "anthropic-compatible", None),
    ];

    fn valid_node_field(value: &str, name: bool) -> bool {
        let valid = |word: &str| status_id(word)
            && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
        !value.is_empty() && value.len() <= 64 && if name {
            value.split_whitespace().all(valid)
        } else {
            valid(value)
        }
    }

    async fn add_node(&mut self) -> io::Result<()> {
        let mut types = vec!["Back"];
        types.extend(Self::NODE_TYPES.iter().map(|item| item.0));
        let choice = self.select("Add Custom Provider", &types).await?;
        if choice < 2 {
            return Ok(());
        }
        let (display, kind, api) = Self::NODE_TYPES[choice - 2];
        let Some(name) = self.hidden_line("Provider Name (non-secret)").await? else { return Ok(()) };
        let name = name.trim();
        if !Self::valid_node_field(name, true) {
            println!("Use a short, non-secret provider name.");
            return Ok(());
        }
        let Some(prefix) = self.hidden_line("Model prefix (non-secret)").await? else { return Ok(()) };
        let prefix = prefix.trim();
        if !Self::valid_node_field(prefix, false) {
            println!("Invalid model prefix.");
            return Ok(());
        }
        let Some(base) = self.hidden_line("Base URL without credentials").await? else { return Ok(()) };
        if !self.confirm_action(&format!("Create {display} provider?"), "CREATE").await? {
            return Ok(());
        }
        let mut body = json!({"name":name, "prefix":prefix, "baseUrl":base, "type":kind});
        if let Some(api) = api {
            body["apiType"] = json!(api);
        }
        match self.request("POST", Self::NODES, body).await {
            Ok(data) if data["node"]["type"] == kind && data["node"]["apiType"].as_str() == api
                && data["node"]["id"].as_str().is_some_and(|id| !id.is_empty()) => {
                println!("Provider created [{tag}].", tag = opaque_tag(data["node"]["id"].as_str().unwrap_or_default()));
            }
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => println!("Permission denied."),
            _ => println!("Could not confirm creation. Check the URL and provider list before retrying."),
        }
        Ok(())
    }

    async fn edit_node(&mut self, node: &Value, id: &str, title: &str, version: &str) -> io::Result<Option<Value>> {
        let mut body = json!({"updatedAt":version});
        if node["type"] == "openai-compatible" {
            if !matches!(node["apiType"].as_str(), Some("chat" | "responses")) {
                println!("API type unavailable. Edit cancelled.");
                return Ok(None);
            }
            body["apiType"] = node["apiType"].clone();
        }
        let mut changed = false;
        for (field, prompt) in [
            ("name", "Provider Name (non-secret)"),
            ("baseUrl", "Base URL without credentials"),
            ("prefix", "Model prefix (non-secret)"),
        ] {
            let previous = node[field].as_str().filter(|s| !s.trim().is_empty());
            let Some(input) = self.hidden_field(prompt, previous.is_some()).await? else { return Ok(None) };
            let value = input.trim();
            if value.is_empty() {
                let Some(old) = previous else { return Ok(None) };
                body[field] = json!(old);
                continue;
            }
            if field != "baseUrl" && !Self::valid_node_field(value, field == "name") {
                println!("Invalid provider name or prefix. Edit cancelled.");
                return Ok(None);
            }
            changed |= previous != Some(value);
            body[field] = json!(value);
        }
        if !changed {
            println!("No changes.");
            return Ok(None);
        }
        if body["baseUrl"] != node["baseUrl"] {
            let Some(ids) = self.review_node_connections(id).await? else { return Ok(None) };
            let question = format!(
                "Changing the destination can send saved API keys for all {} listed connections to the new URL. Trust this destination?",
                ids.len(),
            );
            if !self.confirm_action(&question, "TRUST").await? {
                return Ok(None);
            }
            body["connectionIds"] = json!(ids);
        }
        if !self.confirm_action(&format!("Update {title} and its linked connections?"), "UPDATE").await? {
            return Ok(None);
        }
        Ok(Some(body))
    }

    async fn node_connections(&self, id: &str) -> io::Result<Vec<String>> {
        let invalid = || io::Error::other("Incomplete connection list");
        let data = self.request("GET", PROVIDERS, Value::Null).await?;
        // Only the unpaginated response is a complete connection snapshot.
        if data.as_object().is_none_or(|fields| fields.len() != 1) {
            return Err(invalid());
        }
        let mut ids = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for row in data["connections"].as_array().ok_or_else(invalid)? {
            let owner = row["provider"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
            let key = row["id"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
            if !seen.insert(key) {
                return Err(invalid());
            }
            if owner == id {
                ids.push(key.to_owned());
            }
        }
        Ok(ids)
    }

    async fn review_node_connections(&self, id: &str) -> io::Result<Option<Vec<String>>> {
        let ids = match self.node_connections(id).await {
            Ok(ids) => ids,
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return Err(e),
            Err(_) => {
                println!("Complete connection list unavailable. Change cancelled.");
                return Ok(None);
            }
        };
        for key in &ids {
            println!("Connection [{}]", opaque_tag(key));
        }
        Ok(Some(ids))
    }

    async fn change_node(&mut self, node: &Value, id: &str, title: &str, version: &str, delete: bool) -> io::Result<()> {
        let (method, body) = if delete {
            let Some(ids) = self.review_node_connections(id).await? else { return Ok(()) };
            let question = format!("Delete {title}, its models and all {} listed connections?", ids.len());
            if !self.confirm_action(&question, "DELETE").await? {
                return Ok(());
            }
            ("DELETE", json!({"updatedAt":version, "connectionIds":ids}))
        } else {
            let Some(body) = self.edit_node(node, id, title, version).await? else { return Ok(()) };
            ("PUT", body)
        };
        let path = format!("{}/{id}", Self::NODES);
        match self.request(method, &path, body).await {
            Ok(data) if delete && data["success"] == true => println!("Node deleted."),
            Ok(data) if !delete && data["node"]["id"] == id => println!("Node updated."),
            Err(e) if e.kind() == io::ErrorKind::InvalidInput => {
                println!("Provider or connections changed. Reload and reselect the provider before retrying.");
            }
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return Err(e),
            _ => println!("Could not confirm the change. Check the provider list before retrying."),
        }
        Ok(())
    }

    async fn custom_providers(&mut self) -> io::Result<()> {
        loop {
            let data = self.request("GET", Self::NODES, Value::Null).await?;
            let nodes = data["nodes"].as_array().ok_or_else(|| io::Error::other("Invalid node list"))?;
            let mut items = vec![String::from("Back"), String::from("Add Custom Provider")];
            for node in nodes {
                let kind = Self::NODE_TYPES.iter().find(|entry| {
                    node["type"] == entry.1 && node["apiType"].as_str() == entry.2
                }).map_or("Custom", |entry| entry.0);
                let tag = opaque_tag(node["id"].as_str().unwrap_or_default());
                items.push(format!("{kind} [{tag}]"));
            }
            let choice = self.select("Custom Providers", &items).await?;
            if choice < 2 {
                return Ok(());
            }
            if choice == 2 {
                self.add_node().await?;
                continue;
            }
            let node = &nodes[choice - 3];
            let id = node["id"].as_str().unwrap_or_default();
            let prefix = node["prefix"].as_str().unwrap_or_default();
            let title = &items[choice - 1];
            let configured = node["baseUrl"].as_str().is_some_and(|s| !s.is_empty());
            let endpoint = if configured { "configured (hidden)" } else { "unavailable" };
            let detail = format!("{title} | Prefix [{}] | Base URL: {endpoint}", opaque_tag(prefix));
            let kind = node["type"].as_str().unwrap_or_default();
            let embedding = kind == "custom-embedding";
            if (!embedding && !Self::NODE_TYPES.iter().any(|entry| entry.1 == kind))
                || !id.strip_prefix(kind).and_then(|s| s.strip_prefix('-'))
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)))
            {
                println!("{detail} | Provider management unavailable.");
                continue;
            }
            let version = node["updatedAt"].as_str().filter(|s| !s.trim().is_empty());
            let selected = (id, title.as_str(), configured, version);
            let actions = ["Back", "Connections", "Edit Node", "Delete Node"];
            loop {
                let action = if embedding {
                    let options = [actions[0], actions[2], actions[3]];
                    let choice = self.select(&detail, &options).await?;
                    if choice < 2 { break; }
                    choice + 1
                } else {
                    self.select(&detail, &actions).await?
                };
                match action {
                    2 => match self.connection_list(PROVIDERS, Some(selected), None).await {
                        Err(e) if e.kind() == io::ErrorKind::InvalidInput => break,
                        result => result?,
                    },
                    3 | 4 => {
                        if let Some(version) = version {
                            self.change_node(node, id, title, version, action == 4).await?;
                        } else {
                            println!("Provider version unavailable. Reload and reselect the provider.");
                        }
                        break;
                    }
                    _ => break,
                }
            }
        }
    }

    async fn list(&mut self, path: &str) -> io::Result<()> {
        self.connection_list(path, None, None).await
    }

    async fn connection_list(
        &mut self, path: &str, node: Option<(&str, &str, bool, Option<&str>)>,
        provider: Option<(&crate::open_sse::providers::Provider, bool)>,
    ) -> io::Result<()> {
        let (title, field, create) = match path {
            KEYS => ("🔑 API Keys Management", "keys", "Create New API Key"),
            COMBOS => ("🔀 Combos Management", "combos", "Create New Combo"),
            _ if matches!(provider, Some((_, true))) => ("Providers", "connections", "Add OAuth Connection"),
            _ => ("Providers", "connections", "Add API Key Connection"),
        };
        match path {
            KEYS => {
                self.breadcrumb = vec!["9Router".to_owned(), "API Keys".to_owned()];
                self.header = format!("Endpoint: {}", self.endpoint_text().await);
            }
            COMBOS if node.is_none() && provider.is_none() => {
                self.breadcrumb = vec!["9Router".to_owned(), "Combos".to_owned()];
                self.header.clear();
            }
            PROVIDERS => {
                self.breadcrumb = vec!["9Router".to_owned(), "Providers".to_owned()];
                self.header.clear();
            }
            _ => (),
        }
        let title = match (node, provider) {
            (Some((_, display, ..)), _) => format!("{display} | Connections"),
            (_, Some((p, oauth))) => Self::provider_header(p, oauth),
            _ => title.to_owned(),
        };
        loop {
            let data = self.request("GET", path, Value::Null).await?;
            let mut items = vec![String::from("Back"), create.to_owned()];
            let rows: Vec<_> = data[field].as_array()
                .ok_or_else(|| io::Error::other("Invalid list response"))?
                .iter().filter(|row| node.is_none_or(|(id, ..)| row["provider"] == id)
                    && provider.is_none_or(|(p, _)| Self::connection_owner(row) == Some(p.id))).collect();
            let offset = items.len();
            for row in &rows {
                items.push(match path {
                    PROVIDERS => Self::connection_label(row),
                    COMBOS => {
                        const MAX_CHAIN: usize = 35;
                        let mut chain = Self::combo_chain(row);
                        if chain.encode_utf16().count() > MAX_CHAIN {
                            // Model labels are ASCII, including masked custom IDs.
                            chain = chain.chars().take(MAX_CHAIN - 3).collect();
                            chain.push_str("...");
                        }
                        format!("{}: {chain}", label(&row["name"]))
                    }
                    KEYS => {
                        let id = row["id"].as_str().filter(|id| !id.is_empty())
                            .ok_or_else(|| io::Error::other("Invalid record ID"))?;
                        format!("{} [{}]", label(&row["name"]), opaque_tag(id))
                    }
                    _ => label(&row["name"]),
                });
            }
            match self.select(&title, &items).await? {
                0 | 1 => return Ok(()),
                2 if path == PROVIDERS => match node {
                    Some((id, display, true, Some(version))) => {
                        self.create_connection(id, display, Some(version)).await?;
                    }
                    Some((_, _, true, None)) => {
                        println!("Provider version unavailable. Connection not created. Reselect the provider.");
                        return Err(io::ErrorKind::InvalidInput.into());
                    }
                    Some(_) => println!("Provider URL unavailable. Connection not created."),
                    None => {
                        let (p, oauth) = provider.ok_or_else(|| io::Error::other("Missing provider"))?;
                        if oauth {
                            self.add_oauth(p.id, p.name).await?;
                        } else {
                            self.create_connection(p.id, p.name, None).await?;
                        }
                    }
                },
                2 if path == COMBOS => self.save_combo(None).await?,
                2 => self.manage_key(None).await?,
                n => {
                    self.detail(path, &rows[n - offset - 1], &items[n - 1])
                        .await?
                }
            }
        }
    }

    fn combo_chain(row: &Value) -> String {
        let Some(models) = row["models"].as_array() else { return String::new() };
        models.iter().map(|model| {
            model.as_str().or_else(|| model["id"].as_str().filter(|id| !id.is_empty()))
                .or_else(|| model["name"].as_str().filter(|name| !name.is_empty()))
                .map(model_label).unwrap_or_else(|| match (model["provider"].as_str(), model["model"].as_str()) {
                    (Some(owner), Some(id)) => model_label(&format!("{owner}/{id}")),
                    _ => "Unknown model".to_owned(),
                })
        }).collect::<Vec<_>>().join(" → ")
    }

    fn combo_model_id(model: &Value) -> Option<String> {
        let id = if let Some(id) = model.as_str().or_else(|| {
            model["fullModel"].as_str().filter(|id| !id.is_empty())
        }) {
            id.to_owned()
        } else {
            let provider = model["provider"].as_str()?;
            let name = model["model"].as_str()?;
            format!("{provider}/{name}")
        };
        Self::valid_combo_id(&id).then_some(id)
    }

    fn valid_combo_id(id: &str) -> bool {
        status_id(id) && id.split('/').all(|part| !part.is_empty() && part != ".")
    }

    async fn create_combo_chain(&mut self) -> io::Result<Option<Vec<String>>> {
        const MIN_CREATE_MODELS: usize = 2;
        let data = self.request("GET", "/api/models", Value::Null).await?;
        let available = data["models"].as_array()
            .ok_or_else(|| io::Error::other("Invalid model list"))?;
        if available.is_empty() {
            println!("No models available. Please add providers first.");
            return Ok(None);
        }
        let choices: Vec<_> = available.iter().map(Self::combo_model_id).collect();
        let mut models: Vec<String> = Vec::new();
        loop {
            println!("Selected models ({}):", models.len());
            if models.is_empty() {
                println!("  (none)");
            }
            for (i, id) in models.iter().enumerate() {
                println!("  {}. {}", i + 1, model_label(id));
            }
            println!("\nAvailable models:");
            for (i, id) in choices.iter().enumerate() {
                let display = id.as_deref().map(model_label).unwrap_or_else(|| "Invalid model".into());
                println!("  {}. {display}", i + 1);
            }
            let Some(input) = self.prompt_value("Model number, done (min 2) or cancel:", true).await?
                else { return Ok(None) };
            if input.eq_ignore_ascii_case("cancel") {
                return Ok(None);
            }
            if input.eq_ignore_ascii_case("done") {
                if models.len() >= MIN_CREATE_MODELS {
                    return Ok(Some(models));
                }
                println!("Please select at least {MIN_CREATE_MODELS} models");
                continue;
            }
            let Some(id) = input.parse::<usize>().ok()
                .and_then(|n| n.checked_sub(1)).and_then(|i| choices.get(i)) else {
                println!("Invalid model number");
                continue;
            };
            let Some(id) = id else {
                println!("Selected model has no valid identifier");
                continue;
            };
            models.push(id.clone());
        }
    }

    async fn save_combo(&mut self, edit: Option<(&str, &Value)>) -> io::Result<()> {
        let prompt = if edit.is_some() {
            "New name (Enter to keep, Esc to cancel):"
        } else {
            "Combo name (empty to cancel):"
        };
        let Some(name) = self.prompt_value(prompt, true).await? else { return Ok(()) };
        if name.chars().any(char::is_control) || (edit.is_none() && name.is_empty()) {
            return Ok(());
        }
        let mut body = json!({});
        if !name.is_empty() && edit.is_none_or(|(_, row)| row["name"] != name.as_str()) {
            body["name"] = json!(name);
        }
        if edit.is_none() {
            let Some(models) = self.create_combo_chain().await? else { return Ok(()) };
            body["models"] = json!(models);
        } else if match self.select("Model chain", &["Keep current chain", "Replace chain", "Cancel"]).await? {
            1 => false,
            2 => true,
            _ => return Ok(()),
        } {
            let Some(current) = edit.and_then(|(_, row)| row["name"].as_str()) else {
                return Err(io::Error::other("Invalid combo name"));
            };
            let renamed = body["name"].as_str().unwrap_or(current);
            let mut models = Vec::new();
            let mut labels = Vec::new();
            loop {
                let title = format!("Combo #{}", models.len() + 1);
                let Some(id) = self.select_model_for(&title, None, Some((current, renamed))).await? else {
                    break;
                };
                if id == current || id == renamed || !Self::valid_combo_id(&id) {
                    println!("Invalid model ID. Combo not saved.");
                    return Ok(());
                }
                labels.push(model_label(&id));
                models.push(id);
                println!("Chain: {}", labels.join(" → "));
                match self.select("Combo", &["Add another model", "Done", "Cancel"]).await? {
                    1 => continue,
                    2 if models.len() < 2 => {
                        println!("Please select at least 2 models");
                        continue;
                    }
                    2 => break,
                    _ => return Ok(()),
                }
            }
            if !models.is_empty() {
                body["models"] = json!(models);
            }
        }
        if body["name"].is_null() && body["models"].is_null() {
            return Ok(());
        }
        let (method, path) = edit.map_or(("POST", COMBOS), |(target, _)| ("PUT", target));
        self.request(method, path, body).await?;
        println!("Saved.");
        Ok(())
    }

    async fn detail(&mut self, path: &str, row: &Value, title: &str) -> io::Result<()> {
        let id = row["id"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
            })
            .ok_or_else(|| io::Error::other("Invalid record ID"))?;
        let target = format!("{path}/{id}");
        let action = match path {
            KEYS => {
                self.header = format!("Endpoint: {}", self.endpoint_text().await);
                "Key Status"
            }
            COMBOS => {
                println!("Models: {}", Self::combo_chain(row));
                "Edit Combo"
            }
            _ => "Rename Connection",
        };
        let mut actions = vec!["Back", action, "Delete"];
        if path == KEYS { actions.push("Copy API Key"); }
        if path == PROVIDERS {
            actions.push("Test Connection");
        }
        match self.select(title, &actions).await? {
            4 if path == KEYS => self.manage_key(Some(id)).await?,
            4 if path == PROVIDERS => {
                println!("Test Connection: {title}");
                let warning = "Contact the provider using saved credentials and possibly update status?";
                if !self.confirm_action(warning, "TEST").await? {
                    return Ok(());
                }
                let encoded: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
                let endpoint = format!("{PROVIDERS}/{encoded}/test");
                let result = self.request("POST", &endpoint, Value::Null).await;
                let unsupported = "Connection test not supported for this account.";
                let failed = "Connection test failed.";
                let message = match result {
                    Ok(data) if data["valid"] == true => "Connection successful.",
                    Ok(data) => match data["error"].as_str() {
                        Some("Provider test not supported" | "Provider test not supported for this account"
                            | "AWS profile/SSO not supported") => unsupported,
                        Some("Invalid API key or base URL") => "Check provider credentials and base URL.",
                        _ => failed,
                    },
                    Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                        "Permission denied for connection test."
                    }
                    Err(err) if err.kind() == io::ErrorKind::Unsupported => unsupported,
                    Err(_) => failed,
                };
                println!("{message}");
            }
            2 if path == KEYS => {
                let state = match row["isActive"].as_bool() {
                    Some(true) => "Active",
                    Some(false) => "Inactive",
                    None => "Unavailable",
                };
                println!("Key: {state}");
            }
            2 if path == PROVIDERS => {
                let Some(name) = self.connection_name().await? else { return Ok(()) };
                let confirm = format!("Rename {title}?");
                if !self.confirm_action(&confirm, "RENAME").await? {
                    return Ok(());
                }
                let message = match self.request("PUT", &target, json!({"name": name})).await {
                    Ok(data) if data["connection"]["id"] == id
                        && data["connection"]["name"].as_str() == Some(name.as_str()) =>
                        "Connection renamed.",
                    Err(e) if e.kind() == io::ErrorKind::PermissionDenied => "Permission denied.",
                    Err(e) if e.kind() == io::ErrorKind::Unsupported => "Renaming connections is not supported.",
                    _ => "Could not confirm rename. Check the connection before retrying.",
                };
                println!("{message}");
            }
            2 if path == COMBOS => self.save_combo(Some((&target, row))).await?,
            3 => {
                let question = if path == KEYS {
                    format!("Permanently delete API key {title}?")
                } else {
                    "Permanently delete?".to_owned()
                };
                if self.confirm_action(&question, "DELETE").await? {
                    // The list reload still requires authorization after a denied action.
                    match self.request("DELETE", &target, Value::Null).await {
                        Ok(_) => println!("Deleted."),
                        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                            println!("Permission denied for deletion.");
                        }
                        Err(e) if e.kind() == io::ErrorKind::Unsupported => {
                            println!("Deletion not supported.");
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
            _ => (),
        }
        Ok(())
    }

    async fn run(&mut self, latest: Option<String>) -> io::Result<MenuExit> {
        let addr = self.addr;
        let title = format!("Choose Interface (v{CLI_VERSION})");
        let dashboard = self.dashboard_url();
        let opener = addr.ip().is_loopback().then(dashboard_opener).flatten();
        let update = latest.as_deref().map(|version| {
            format!("Update to v{version} (current: v{CLI_VERSION})")
        });
        let mut main = vec![
            "Web UI (Open in Browser)",
            "Terminal UI (Interactive CLI)",
            "Hide to Tray (Background)",
            "Exit",
        ];
        if let Some(label) = update.as_deref() {
            main.insert(0, label);
        }
        let pages = [
            "← Back to Interface Menu",
            "Providers",
            "API Keys",
            "Combos",
            "CLI Tools",
            "Settings",
        ];
        loop {
            let status = self.tool_status(TUNNEL_STATUS).await;
            let (state, endpoint) = Self::endpoint(addr, &status);
            let server_url = if state == "ON" {
                endpoint.strip_suffix("/v1").unwrap_or(&endpoint).to_owned()
            } else {
                format!("http://{addr}")
            };
            self.subtitle = format!("🚀 Server: {ANSI_GREEN}{server_url}{ANSI_RESET}");
            self.header.clear();
            self.breadcrumb.clear();
            let choice = self.select(&title, &main).await?;
            self.subtitle.clear();
            if let (1, Some(version)) = (choice, latest.as_deref()) {
                print!("\x1b[2J\x1b[H");
                println!("\n⬆  Update v{CLI_VERSION} → v{version}\n");
                println!("Run this after exit:\n");
                println!("   {ANSI_YELLOW}npm i -g {NPM_PACKAGE}@latest --prefer-online{ANSI_RESET}\n");
                return Ok(MenuExit::Stop);
            }
            match choice.saturating_sub(usize::from(update.is_some())) {
                1 => {
                    println!("\nDashboard: {dashboard}");
                    if let Some((program, args)) = opener {
                        let result = std::process::Command::new(program)
                            .args(args)
                            .arg(&dashboard)
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn();
                        match result {
                            Ok(mut child) => {
                                std::thread::spawn(move || {
                                    if !matches!(child.wait(), Ok(status) if status.success()) {
                                        eprintln!("Could not open browser. Open the URL manually.");
                                    }
                                });
                            }
                            Err(_) => eprintln!("Could not open browser. Open the URL manually."),
                        }
                    }
                    self.prompt("\nPress Enter to go back to menu...").await?;
                }
                2 => loop {
                    self.header = self.terminal_header(addr).await;
                    self.breadcrumb = vec!["9Router".to_owned()];
                    let result = match self.select("📡 9Router Terminal UI", &pages).await? {
                        2 => self.providers_menu().await,
                        3 => self.list(KEYS).await,
                        4 => self.list(COMBOS).await,
                        5 => {
                            let status = self.tool_status(TUNNEL_STATUS).await;
                            let (_, endpoint) = Self::endpoint(addr, &status);
                            self.breadcrumb = vec!["9Router".to_owned(), "CLI Tools".to_owned()];
                            self.header = format!("Configure CLI tools to use 9Router\nEndpoint: {endpoint}");
                            self.tools(addr).await
                        }
                        6 => self.settings(addr).await,
                        _ => break,
                    };
                    if let Err(err) = result {
                        match err.kind() {
                            io::ErrorKind::PermissionDenied => {
                                return Err(io::Error::new(err.kind(), "Terminal access denied."));
                            }
                            io::ErrorKind::Unsupported => eprintln!("Operation not supported."),
                            io::ErrorKind::Other => eprintln!("Could not complete operation."),
                            _ => return Err(err),
                        }
                    }
                },
                3 => {
                    print!("\x1b[2J\x1b[H");
                    let _ = io::stdout().flush();
                    #[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
                    let _ = tray::enable_auto_start().await;
                    #[cfg(target_os = "macos")]
                    {
                        println!();
                        println!("⏳ Switching to tray mode... (icon already visible in menu bar)");
                        println!("🔔 9Router is running in tray (PID: {})", std::process::id());
                        println!("   Server: http://{}", self.addr);
                        println!("\n💡 You can close this terminal. Right-click tray icon to quit.\n");
                        STAY_IN_TRAY.store(true, std::sync::atomic::Ordering::Relaxed);
                        return Ok(MenuExit::Background);
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        println!("\n⏳ Starting background process... (tray icon will appear in ~3s)");
                        return Ok(MenuExit::Background);
                    }
                }
                _ => return Ok(MenuExit::Stop),
            }
        }
    }
}

#[cfg(unix)]
struct Mode(String);

#[cfg(unix)]
impl Mode {
    fn stty() -> std::process::Command {
        let mut cmd = std::process::Command::new("/bin/stty");
        cmd.stdin(std::process::Stdio::inherit());
        cmd
    }

    fn enter() -> Option<Self> {
        let out = Self::stty().arg("-g").output().ok()?;
        if !out.status.success() {
            return None;
        }
        let mode = Self(String::from_utf8(out.stdout).ok()?);
        Self::stty()
            .args(["-icanon", "-echo", "min", "1", "time", "0"])
            .status()
            .ok()?
            .success()
            .then_some(mode)
    }
}

#[cfg(unix)]
impl Drop for Mode {
    fn drop(&mut self) {
        if !matches!(Self::stty().arg(self.0.trim()).status(), Ok(s) if s.success()) {
            eprintln!("Could not restore terminal mode; run stty sane");
        }
    }
}

#[cfg(windows)]
mod windows_console {
    use std::{
        io::{self, IsTerminal},
        os::windows::io::{AsHandle, AsRawHandle, OwnedHandle, RawHandle},
    };

    const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
    const ENABLE_LINE_INPUT: u32 = 0x0002;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    const DISABLED: u32 = ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetConsoleMode(handle: RawHandle, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: RawHandle, mode: u32) -> i32;
        fn GetNumberOfConsoleInputEvents(handle: RawHandle, count: *mut u32) -> i32;
    }

    fn input_mode(input: &impl AsRawHandle) -> Option<u32> {
        let handle = input.as_raw_handle();
        let mut mode = 0;
        let mut count = 0;
        // GetConsoleMode alone also accepts a screen buffer, not just console input.
        unsafe {
            (GetNumberOfConsoleInputEvents(handle, &mut count) != 0
                && GetConsoleMode(handle, &mut mode) != 0)
                .then_some(mode)
        }
    }

    pub(super) fn hidden() -> bool {
        io::stdout().is_terminal() && input_mode(&io::stdin()).is_some_and(|m| m & DISABLED == 0)
    }

    pub(super) struct Mode {
        input: OwnedHandle,
        original: u32,
    }

    impl Mode {
        pub(super) fn enter() -> Option<Self> {
            if !io::stdout().is_terminal() {
                return None;
            }
            let input = io::stdin().as_handle().try_clone_to_owned().ok()?;
            let original = input_mode(&input)?;
            // Deliver Ctrl+C as a byte so cancellation unwinds through the mode guard.
            let target = original & !DISABLED;
            if unsafe { SetConsoleMode(input.as_raw_handle(), target) } == 0 {
                return None;
            }
            let guard = Self { input, original };
            (input_mode(&guard.input) == Some(target) && hidden()).then_some(guard)
        }
    }

    impl Drop for Mode {
        fn drop(&mut self) {
            if unsafe { SetConsoleMode(self.input.as_raw_handle(), self.original) } == 0
                || input_mode(&self.input) != Some(self.original)
            {
                eprintln!("Could not restore Windows console input mode.");
            }
        }
    }
}

pub async fn npm_update(
    app: &Router, state: &AuthState, dir: &Path, args: &Cli,
) -> Option<String> {
    // Only an explicitly packaged npm build can use the registry-backed version API.
    if option_env!("ROUTER9_DISTRIBUTION") != Some("npm") {
        return None;
    }
    if args.skip_update
        || ["CI", "TRAY_MODE", "CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline", "container"]
            .iter()
            .any(|key| env::var_os(key).is_some())
        || Path::new("/.dockerenv").exists()
        || Path::new("/run/.containerenv").exists()
        || (cfg!(target_os = "linux")
            && std::fs::read_to_string("/proc/1/cgroup")
                .is_ok_and(|groups| groups.contains("docker")))
    {
        return None;
    }
    let token = cli_header(state, dir).ok()?;
    let info = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        Terminal::api_request(app, &token, "GET", "/api/version", Value::Null),
    )
    .await
    .ok()?
    .ok()?;
    let latest = info["latestVersion"].as_str()?;
    if info["currentVersion"] != CLI_VERSION || info["hasUpdate"] != true {
        return None;
    }
    // Only advertise stable releases; never put registry text into a command.
    let stable = |version: &str| {
        let mut parts = version.split('.');
        let mut numbers = [0_u64; 3];
        for number in &mut numbers {
            let part = parts.next()?;
            if (part.len() > 1 && part.starts_with('0')) || !part.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            *number = part.parse().ok()?;
        }
        parts.next().is_none().then_some(numbers)
    };
    (stable(latest)? > stable(CLI_VERSION)?).then(|| latest.to_owned())
}

pub enum MenuExit { Stop, Background }

#[cfg(target_os = "macos")]
static STAY_IN_TRAY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn stay_in_tray() -> bool {
    #[cfg(target_os = "macos")]
    {
        STAY_IN_TRAY.load(std::sync::atomic::Ordering::Relaxed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

pub async fn menu(
    app: &Router,
    state: &AuthState,
    dir: &Path,
    addr: SocketAddr,
    latest: Option<String>,
) -> io::Result<MenuExit> {
    if in_docker() {
        // Completing the menu future would shut down the server.
        return std::future::pending().await;
    }
    let listener = addr;
    let addr = dashboard_address(addr);
    let token = cli_header(state, dir)?;
    #[cfg(unix)]
    let mode = Mode::enter();
    #[cfg(windows)]
    let mode = windows_console::Mode::enter();
    #[cfg(any(unix, windows))]
    let instant = mode.is_some();
    #[cfg(not(any(unix, windows)))]
    let instant = false;
    let (tx, input) = mpsc::channel(64);
    // A blocked stdin read must not hold the Tokio runtime open on shutdown.
    std::thread::Builder::new().spawn(move || {
        for byte in io::stdin().lock().bytes() {
            let failed = byte.is_err();
            if tx.blocking_send(byte).is_err() || failed {
                break;
            }
        }
    })?;
    let mut terminal = Terminal {
        listener,
        addr,
        app,
        token,
        input,
        instant,
        hidden_pending: false,
        subtitle: String::new(),
        header: String::new(),
        breadcrumb: Vec::new(),
    };
    let action = terminal.run(latest).await;
    #[cfg(target_os = "macos")]
    if matches!(&action, Ok(MenuExit::Background)) {
        drop(terminal);
        drop(mode);
        return std::future::pending().await;
    }
    match action {
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => Ok(MenuExit::Stop),
        result => result,
    }
}
