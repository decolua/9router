#[cfg(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
mod codex_profiles;
#[cfg(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
mod formats;
#[cfg(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
mod mutations;
#[cfg(not(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
)))]
impl crate::cli::connect::CodexConfig {
    pub(crate) const SUPPORTED: bool = false;

    pub(crate) fn apply(_: &Path, _: &Value, _: bool) -> Result<bool, &'static str> {
        Err("Unsupported platform")
    }
}
#[cfg(not(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
)))]
impl crate::cli::connect::OmpYaml {
    pub(crate) fn update(_: &[u8], _: Option<(&str, &str)>) -> Result<Vec<u8>, &'static str> {
        Err("Unsupported platform")
    }
}

#[cfg(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
mod store;
use crate::api::auto_options;
use crate::proxy::Peer;
use axum::{Extension, Json, Router, http::StatusCode, routing::get};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{env, fs, fs::File, io, path::Path, path::PathBuf};

struct Tool {
    id: &'static str,
    binary: &'static str,
    markers: &'static [&'static str],
    field: &'static str,
    missing: &'static str,
}

const OPENCODE_CONFIG: &str = ".config/opencode/opencode.json";

const TOOLS: &[Tool] = &[
    Tool {
        id: "claude",
        binary: "claude",
        markers: &[".claude/settings.json"],
        field: "settings",
        missing: "Claude CLI is not installed",
    },
    Tool {
        id: "codex",
        binary: "codex",
        markers: &[".codex/config.toml"],
        field: "config",
        missing: "Codex CLI is not installed",
    },
    Tool {
        id: "opencode",
        binary: "opencode",
        markers: &[OPENCODE_CONFIG],
        field: "config",
        missing: "OpenCode CLI is not installed",
    },
    Tool {
        id: "droid",
        binary: "droid",
        markers: &[".factory/settings.json"],
        field: "settings",
        missing: "Factory Droid CLI is not installed",
    },
    Tool {
        id: "openclaw",
        binary: "openclaw",
        markers: &[OPENCLAW_CONFIG],
        field: "settings",
        missing: "Open Claw CLI is not installed",
    },
    Tool {
        id: "hermes",
        binary: "hermes",
        markers: &[".hermes/config.yaml"],
        field: "settings",
        missing: "Hermes Agent is not installed",
    },
    Tool {
        id: "cowork",
        binary: "cowork",
        markers: &[],
        field: "config",
        missing: "Claude Desktop (Cowork mode) not detected",
    },
    Tool {
        id: "cline",
        binary: "cline",
        markers: &[CLINE_CONFIG],
        field: "settings",
        missing: "Cline CLI is not installed",
    },
    Tool {
        id: "kilo",
        binary: "kilo",
        markers: &[".local/share/kilo/auth.json"],
        field: "settings",
        missing: "Kilo Code CLI is not installed",
    },
    Tool {
        id: "deepseek-tui",
        binary: "deepseek",
        markers: &[".deepseek/config.toml"],
        field: "settings",
        missing: "DeepSeek TUI is not installed",
    },
    Tool {
        id: "jcode",
        binary: "jcode",
        markers: &[".jcode"],
        field: "",
        missing: "jcode not installed.",
    },
    Tool {
        id: "grok-build",
        binary: "grok",
        markers: &[".grok/config.toml", ".grok/bin/grok"],
        field: "settings",
        missing: "Grok Build is not installed",
    },
    Tool {
        id: "pi",
        binary: "pi",
        markers: &[".pi/agent/models.json", ".pi/models.json"],
        field: "config",
        missing: "Pi CLI is not installed",
    },
    Tool {
        id: "omp",
        binary: "omp",
        markers: &[".omp/agent/agent.db", ".omp/agent/models.yml"],
        field: "config",
        missing: "Oh My Pi is not installed",
    },
    Tool {
        id: "crush",
        binary: "crush",
        markers: &[],
        field: "config",
        missing: "Crush CLI is not installed",
    },
    Tool {
        id: "forge",
        binary: "forge",
        markers: &[".forge/config.toml"],
        field: "config",
        missing: "ForgeCode CLI is not installed",
    },
    Tool {
        id: "smelt",
        binary: "smelt",
        markers: &[".smelt/config.json"],
        field: "config",
        missing: "Smelt CLI is not installed",
    },
    Tool {
        id: "codewhale",
        binary: "codewhale",
        markers: &[".codewhale/config.toml"],
        field: "config",
        missing: "CodeWhale CLI is not installed",
    },
];

type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;

const INTEGRATION_HOSTS: &[(&str, &[&str])] = &[
    ("antigravity", &["daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"]),
    ("copilot", &["api.individual.githubcopilot.com"]),
    ("kiro", &[
        "runtime.us-east-1.kiro.dev",
        "q.us-east-1.amazonaws.com",
        "codewhisperer.us-east-1.amazonaws.com",
    ]),
    ("cursor", &["api2.cursor.sh"]),
];

fn integration_hosts() -> io::Result<String> {
    use std::io::Read;
    const LIMIT: u64 = 1024 * 1024;
    #[cfg(windows)]
    let path = location("SystemRoot", PathBuf::from(r"C:\Windows"))
        .join("System32/drivers/etc/hosts");
    #[cfg(not(windows))]
    let path = Path::new("/etc/hosts");
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut text = String::new();
    if file.take(LIMIT + 1).read_to_string(&mut text)? as u64 > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(text)
}

async fn integration_dns() -> Result<Value, (StatusCode, Json<Value>)> {
    tokio::task::spawn_blocking(|| {
        let text = integration_hosts()?;
        let mut status = json!({});
        for &(tool, hosts) in INTEGRATION_HOSTS {
            // A commented, partial or conflicting entry must never permit a write.
            let enabled = hosts.iter().all(|host| {
                let mut present = false;
                for line in text.lines() {
                    let mut fields = line.split('#').next().unwrap_or_default().split_ascii_whitespace();
                    let Some(address) = fields.next() else { continue };
                    if fields.any(|name| name.trim_end_matches('.').eq_ignore_ascii_case(host)) {
                        if address != "127.0.0.1" {
                            return false;
                        }
                        present = true;
                    }
                }
                present
            });
            status[tool] = json!(enabled);
        }
        Ok::<_, io::Error>(status)
    }).await.ok().and_then(Result::ok).ok_or_else(|| (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error":"Cannot verify local host mappings"})),
    ))
}

const DEFAULT_MITM_ROUTER_BASE: &str = "http://localhost:20128";

fn mitm_is_admin() -> bool {
    #[cfg(unix)]
    {
        unsafe extern "C" { fn geteuid() -> u32; }
        // SAFETY: geteuid has no preconditions.
        return unsafe { geteuid() == 0 };
    }
    #[cfg(windows)]
    {
        crate::lib::mitm::priv_exec::is_admin()
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

async fn mitm_password(pool: &SqlitePool, provided: Option<&Value>) -> String {
    if let Some(value) = provided.and_then(Value::as_str).filter(|v| !v.is_empty()) {
        return value.to_owned();
    }
    if let Some(cached) = crate::lib::mitm::manager::cached_password().filter(|v| !v.is_empty()) {
        return cached;
    }
    crate::lib::mitm::manager::load_encrypted_password(pool).await.unwrap_or_default()
}

fn mitm_sudo_password_required() -> bool {
    #[cfg(not(windows))]
    {
        crate::lib::mitm::priv_exec::is_sudo_password_required()
    }
    #[cfg(windows)]
    {
        false
    }
}

fn mitm_requires_sudo(password: &str) -> bool {
    !cfg!(windows) && password.is_empty() && mitm_sudo_password_required()
}

fn mitm_check_privilege(password: &str) -> bool {
    if mitm_is_admin() { return true; }
    if cfg!(windows) { return false; }
    if !mitm_sudo_password_required() { return true; }
    !password.is_empty()
}

fn normalize_mitm_base(value: Option<&Value>) -> Result<String, String> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(DEFAULT_MITM_ROUTER_BASE.to_owned());
    };
    let raw = match value {
        Value::String(s) => s.trim().to_owned(),
        other => other.to_string(),
    };
    if raw.is_empty() {
        return Ok(DEFAULT_MITM_ROUTER_BASE.to_owned());
    }
    let trimmed = raw.trim_end_matches('/').to_owned();
    let url = url::Url::parse(&trimmed).map_err(|_| "Invalid MITM router URL".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("MITM router URL must use http or https".into());
    }
    Ok(trimmed)
}

async fn integration_status(axum::extract::State(pool): axum::extract::State<SqlitePool>) -> Reply {
    let settings = crate::db::get_settings(&pool).await.map_err(|_| (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"error":"Failed to get MITM status"})),
    ))?;
    let url = settings["mitmRouterBaseUrl"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map_or_else(|| DEFAULT_MITM_ROUTER_BASE.to_owned(), str::to_owned);
    let status = crate::lib::mitm::manager::status(&pool).await;
    let has_cached = crate::lib::mitm::manager::cached_password().is_some_and(|v| !v.is_empty())
        || crate::lib::mitm::manager::load_encrypted_password(&pool).await.is_some();
    let neosudo = !cfg!(windows) && !has_cached && mitm_sudo_password_required();
    Ok(Json(json!({
        "running": status.running, "pid": status.pid, "certExists": status.cert_exists,
        "certTrusted": status.cert_trusted, "dnsStatus": status.dns_status,
        "hasCachedPassword": has_cached, "isWin": cfg!(windows),
        "needsSudoPassword": neosudo, "isAdmin": mitm_is_admin(),
        "mitmRouterBaseUrl": url,
    })))
}

async fn mitm_start(
    axum::extract::State(pool): axum::extract::State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    headers: axum::http::HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Reply {
    if !cowork_origin(&peer, &headers, true) {
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":"Local origin required"}))));
    }
    let Json(body) = body.map_err(|_| (StatusCode::BAD_REQUEST, Json(json!({"error":"Invalid request body"}))))?;
    let api_key = body["apiKey"].as_str().filter(|v| !v.is_empty()).ok_or_else(|| (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":"Missing apiKey"})),
    ))?;
    let pwd = mitm_password(&pool, body.get("sudoPassword")).await;
    if mitm_requires_sudo(&pwd) {
        return Err((StatusCode::BAD_REQUEST, Json(json!({"error":"Missing sudoPassword"}))));
    }
    if !mitm_check_privilege(&pwd) {
        let message = if cfg!(windows) {
            "Administrator required — restart 9Router as Administrator"
        } else {
            "Root or sudo password required to start MITM"
        };
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":message}))));
    }
    if body.get("mitmRouterBaseUrl").is_some_and(|v| !v.is_null()) {
        let normalized = normalize_mitm_base(body.get("mitmRouterBaseUrl"))
            .map_err(|message| (StatusCode::BAD_REQUEST, Json(json!({"error":message}))))?;
        crate::db::update_settings(&pool, &json!({"mitmRouterBaseUrl": normalized}))
            .await
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":"Failed to update settings"}))))?;
    }
    match crate::lib::mitm::manager::start_server(&pool, api_key, &pwd, body["forceKillPort443"] == true).await {
        Ok((running, pid)) => {
            if !cfg!(windows) && !pwd.is_empty() {
                crate::lib::mitm::manager::set_cached_password(Some(pwd));
            }
            Ok(Json(json!({"success":true,"running":running,"pid":pid})))
        }
        Err(crate::lib::mitm::manager::StartError::PortBusy(pid, name)) => Err((
            StatusCode::CONFLICT,
            Json(json!({
                "error": format!("Port 443 is already in use by \"{name}\" (PID {pid})."),
                "code": "PORT_443_BUSY",
                "portOwner": {"pid": pid, "name": name},
            })),
        )),
        Err(crate::lib::mitm::manager::StartError::Message(message)) => {
            Err((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":message}))))
        }
    }
}

async fn mitm_stop(
    axum::extract::State(pool): axum::extract::State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    headers: axum::http::HeaderMap,
    body: Option<Json<Value>>,
) -> Reply {
    if !cowork_origin(&peer, &headers, true) {
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":"Local origin required"}))));
    }
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let pwd = mitm_password(&pool, body.get("sudoPassword")).await;
    if mitm_requires_sudo(&pwd) {
        return Err((StatusCode::BAD_REQUEST, Json(json!({"error":"Missing sudoPassword"}))));
    }
    match crate::lib::mitm::manager::stop_server(&pool, &pwd).await {
        Ok(_) => {
            if !cfg!(windows) && !pwd.is_empty() {
                crate::lib::mitm::manager::set_cached_password(Some(pwd));
            }
            Ok(Json(json!({"success":true,"running":false})))
        }
        Err(message) => Err((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":message})))),
    }
}

async fn mitm_patch(
    axum::extract::State(pool): axum::extract::State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    headers: axum::http::HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Reply {
    if !cowork_origin(&peer, &headers, true) {
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":"Local origin required"}))));
    }
    let Json(body) = body.map_err(|_| (StatusCode::BAD_REQUEST, Json(json!({"error":"tool and action required"}))))?;
    let action = body["action"].as_str().filter(|v| !v.is_empty()).ok_or_else(|| (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":"tool and action required"})),
    ))?;
    let tool = match action {
        "enable" | "disable" => Some(body["tool"].as_str().filter(|v| !v.is_empty()).ok_or_else(|| (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"tool and action required"})),
        ))?),
        _ => None,
    };
    let pwd = mitm_password(&pool, body.get("sudoPassword")).await;
    if mitm_requires_sudo(&pwd) {
        return Err((StatusCode::BAD_REQUEST, Json(json!({"error":"Missing sudoPassword"}))));
    }
    if !mitm_check_privilege(&pwd) {
        let message = if cfg!(windows) {
            "Administrator required — restart 9Router as Administrator"
        } else {
            "Root or sudo password required to modify DNS"
        };
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":message}))));
    }
    match action {
        "enable" => {
            let tool = tool.ok_or_else(|| (StatusCode::BAD_REQUEST, Json(json!({"error":"tool and action required"}))))?;
            crate::lib::mitm::manager::enable_tool_dns(&pool, tool, &pwd)
                .await
                .map_err(|message| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":message}))))?;
        }
        "disable" => {
            let tool = tool.ok_or_else(|| (StatusCode::BAD_REQUEST, Json(json!({"error":"tool and action required"}))))?;
            crate::lib::mitm::manager::disable_tool_dns(&pool, tool, &pwd)
                .await
                .map_err(|message| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":message}))))?;
        }
        "trust-cert" => {
            crate::lib::mitm::manager::trust_cert(&pool, &pwd)
                .await
                .map_err(|message| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":message}))))?;
            if !cfg!(windows) && body.get("sudoPassword").and_then(Value::as_str).is_some_and(|v| !v.is_empty()) {
                crate::lib::mitm::manager::set_cached_password(Some(pwd));
            }
            let status = crate::lib::mitm::manager::status(&pool).await;
            return Ok(Json(json!({"success":true,"certTrusted":status.cert_trusted})));
        }
        _ => {
            return Err((StatusCode::BAD_REQUEST, Json(json!({"error":"action must be enable, disable, or trust-cert"}))));
        }
    }
    if !cfg!(windows) && body.get("sudoPassword").and_then(Value::as_str).is_some_and(|v| !v.is_empty()) {
        crate::lib::mitm::manager::set_cached_password(Some(pwd));
    }
    let status = crate::lib::mitm::manager::status(&pool).await;
    Ok(Json(json!({"success":true,"dnsStatus":status.dns_status})))
}

async fn save_integration_aliases(
    axum::extract::State(pool): axum::extract::State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    headers: axum::http::HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Reply {
    if !cowork_origin(&peer, &headers, true) {
        return Err((StatusCode::FORBIDDEN, Json(json!({"error":"Local origin required"}))));
    }
    let invalid = || (StatusCode::BAD_REQUEST, Json(json!({"error":"tool and mappings required"})));
    let Json(body) = body.map_err(|_| invalid())?;
    let tool = body["tool"].as_str()
        .filter(|name| INTEGRATION_HOSTS.iter().any(|(id, _)| id == name))
        .ok_or_else(invalid)?;
    let mappings = body["mappings"].as_object().ok_or_else(invalid)?;
    let mut filtered = json!({});
    for (alias, value) in mappings {
        if value.is_null() || value.as_str().is_some_and(|v| v.trim().is_empty()) {
            continue;
        }
        if matches!(alias.as_str(), "__proto__" | "constructor" | "prototype")
            || cli_selection_id(alias) != Some(alias.as_str()) {
            return Err(invalid());
        }
        let model = value.as_str().and_then(|v| cli_selection_id(v.trim())).ok_or_else(invalid)?;
        filtered[alias.as_str()] = json!(model);
    }
    if integration_dns().await?[tool] != true {
        return Err((StatusCode::FORBIDDEN, Json(json!({
            "error": format!("DNS must be enabled for {tool} before editing model mappings")
        }))));
    }
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('mitmAlias',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .bind(tool)
        .bind(filtered.to_string())
        .execute(&pool)
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":"Failed to save aliases"}))))?;
    crate::lib::mitm::manager::write_alias_for_tool(tool, &filtered).await;
    Ok(Json(json!({"success":true,"aliases":filtered})))
}

async fn mitm_aliases(
    axum::extract::State(pool): axum::extract::State<SqlitePool>,
    uri: axum::http::Uri,
) -> Reply {
    let tool = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "tool")
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty());
    let failure = || {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": "Failed to fetch aliases"})),
        )
    };
    let rows = sqlx::query_as::<_, (String, String)>(
        "SELECT key, value FROM kv WHERE scope = 'mitmAlias' AND (?1 IS NULL OR key = ?1)",
    )
    .bind(tool.as_deref())
    .fetch_all(&pool)
    .await
    .map_err(|_| failure())?;
    let mut aliases = json!({});
    for (key, raw) in rows {
        let value: Value = serde_json::from_str(&raw).map_err(|_| failure())?;
        if tool.is_some() {
            if value.is_object() {
                aliases = value;
            }
            break;
        }
        aliases[key] = value;
    }
    Ok(Json(json!({"aliases": aliases})))
}

pub fn router() -> Router<SqlitePool> {
    #[cfg(not(any(
        windows,
        target_vendor = "apple",
        all(
            target_os = "linux",
            any(
                target_arch = "x86",
                target_arch = "x86_64",
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "riscv64"
            )
        )
    )))]
    let settings = |_id: &'static str, read| crate::api::implicit_options(read, &["get"]);
    #[cfg(any(
        windows,
        target_vendor = "apple",
        all(
            target_os = "linux",
            any(
                target_arch = "x86",
                target_arch = "x86_64",
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "riscv64"
            )
        )
    ))]
    let settings = mutations::settings;
    let mut routes = Router::new()
        .route("/api/cli-tools/all-statuses", auto_options!(get(all)))
        .route("/api/cli-tools/antigravity-mitm", auto_options!(get(integration_status).post(mitm_start).delete(mitm_stop).patch(mitm_patch)))
        .route(
            "/api/cli-tools/antigravity-mitm/alias",
            auto_options!(get(mitm_aliases).put(save_integration_aliases)),
        )
        .route("/api/cli-tools/codex-profiles", settings("codex-profiles", get(codex_profiles)))
        .route("/api/cli-tools/copilot-settings", settings("copilot", get(copilot_settings)))
        .route("/api/cli-tools/hermes-profiles", auto_options!(get(hermes_profiles)));
    #[cfg(any(
        windows,
        target_vendor = "apple",
        all(
            target_os = "linux",
            any(
                target_arch = "x86",
                target_arch = "x86_64",
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "riscv64"
            )
        )
    ))]
    { routes = routes.merge(mutations::managed::router()); }
    for tool in TOOLS {
        routes = routes.route(
            &format!("/api/cli-tools/{}-settings", tool.id),
            settings(tool.id, get(move |uri: axum::http::Uri,
                peer: Option<Extension<Peer>>,
                auth: Option<Extension<crate::lib::auth::AuthState>>,
                headers: axum::http::HeaderMap| async move {
                let local = peer.as_ref().is_some_and(|Extension(p)| cowork_origin(p, &headers, false));
                let session = match auth {
                    Some(Extension(state)) if local && state.active_session(&headers).await.is_some() => Some(state.pool),
                    _ => None,
                };
                let result = match tool.id {
                    "cowork" if session.is_none() => {
                        return Err((StatusCode::FORBIDDEN, Json(json!({"error":"Local administrator session required"}))));
                    }
                    "cowork" => inspect("Failed to read cowork settings", move |home| cowork_settings(tool, home)).await?,
                    "hermes" => hermes_settings(tool, uri.query().unwrap_or("")).await?,
                    _ => inspect("Failed to check installation", move |home| Ok(status(tool, home))).await?,
                };
                with_selection(tool.id, result, session, &headers).await
            })),
        );
    }
    routes
}

async fn with_selection(
    id: &'static str, result: Json<Value>, session: Option<SqlitePool>, headers: &axum::http::HeaderMap,
) -> Reply {
    #[cfg(any(windows, target_vendor = "apple", all(target_os = "linux", any(
        target_arch = "x86", target_arch = "x86_64", target_arch = "arm", target_arch = "aarch64", target_arch = "riscv64"
    ))))]
    if result.0["installed"] == true && id != "codex" && crate::api::keys::same_origin(headers)
        && let Some(pool) = session
    {
        return mutations::selection_status(id, result.0, &pool).await;
    }
    Ok(result)
}

async fn inspect(
    message: &'static str,
    probe: impl FnOnce(&Path) -> io::Result<Value> + Send + 'static,
) -> Reply {
    let result = tokio::task::spawn_blocking(move || {
        let home = env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or(io::ErrorKind::NotFound)?;
        probe(&home)
    })
    .await;
    match result {
        Ok(Ok(value)) => Ok(Json(value)),
        _ => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": message})),
        )),
    }
}

async fn all(Extension(peer): Extension<Peer>, auth: Option<Extension<crate::lib::auth::AuthState>>, port: Option<Extension<crate::api::BoundPort>>, headers: axum::http::HeaderMap) -> Reply {
    let on_host = cowork_origin(&peer, &headers, false) && auth.as_ref().is_some_and(|Extension(a)| a.session(&headers).is_some());
    let Json(mut results) = inspect("Failed to check installations", move |home| {
        let mut results = json!({});
        for tool in TOOLS {
            // Never expose the local-only desktop probe through the batch endpoint.
            results[tool.id] = if tool.id == "cowork" && !peer.local {
                Value::Null
            } else {
                status(tool, home)
            };
        }
        #[cfg(any(
            windows,
            target_vendor = "apple",
            all(
                target_os = "linux",
                any(
                    target_arch = "x86",
                    target_arch = "x86_64",
                    target_arch = "arm",
                    target_arch = "aarch64",
                    target_arch = "riscv64"
                )
            )
        ))]
        if on_host { mutations::managed::overview(home, &mut results); }
        Ok(results)
    }).await?;
    #[cfg(any(target_os="macos",all(target_os="linux",any(target_arch="x86",target_arch="x86_64",target_arch="arm",target_arch="aarch64",target_arch="riscv64"))))]
    if on_host && let (Some(Extension(auth)), Some(Extension(port))) = (auth, port) {
        results["antigravity-desktop"] = mutations::managed::desktop_overview(&auth.pool,port.0).await;
    }
    Ok(Json(results))
}

fn executable(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    meta.is_file()
}

fn on_path(binary: &str) -> bool {
    let suffixes: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ".com"]
    } else {
        &[""]
    };
    let contains_binary = |dir: PathBuf| {
        dir.is_absolute()
            && suffixes
                .iter()
                .any(|ext| executable(&dir.join(format!("{binary}{ext}"))))
    };
    #[cfg(windows)]
    if matches!(
        binary,
        "claude" | "codex" | "opencode" | "droid" | "openclaw" | "cline" | "kilo"
    ) && env::var_os("APPDATA").is_some_and(|root| contains_binary(PathBuf::from(root).join("npm")))
    {
        return true;
    }
    env::var_os("PATH").is_some_and(|paths| env::split_paths(&paths).any(contains_binary))
}

fn location(key: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(fallback)
}

fn desktop_roots(home: &Path) -> Vec<PathBuf> {
    let roots = if cfg!(windows) {
        let local = location("LOCALAPPDATA", home.join("AppData/Local"));
        vec![local, location("APPDATA", home.join("AppData/Roaming"))]
    } else if cfg!(target_os = "macos") {
        vec![home.join("Library/Application Support")]
    } else {
        vec![home.join(".config")]
    };
    ["Claude-3p", "Claude"]
        .into_iter()
        .flat_map(|app| roots.iter().map(move |root| root.join(app)))
        .collect()
}

fn cowork_directory(home: &Path, path: &Path) -> io::Result<bool> {
    let relative = path.strip_prefix(home).map_err(|_| io::ErrorKind::PermissionDenied)?;
    if !relative.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(windows)]
    return directory(path);
    #[cfg(not(windows))]
    match open_config(home, relative.to_str().ok_or(io::ErrorKind::InvalidInput)?) {
        Ok(handle) => Ok(handle.metadata()?.is_dir()),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => Ok(false),
        Err(e) => Err(e),
    }
}

fn desktop(home: &Path) -> bool {
    if cfg!(windows) {
        let local = location("LOCALAPPDATA", home.join("AppData/Local"));
        let programs = location("ProgramFiles", PathBuf::from(r"C:\Program Files"));
        if cowork_directory(home, &local.join("AnthropicClaude")).unwrap_or(false)
            || programs.join("Claude").is_dir()
            || programs.join("AnthropicClaude").is_dir()
        {
            return true;
        }
    } else if cfg!(target_os = "macos") {
        if Path::new("/Applications/Claude.app").is_dir()
            || cowork_directory(home, &home.join("Applications/Claude.app")).unwrap_or(false)
        {
            return true;
        }
    }
    desktop_roots(home).iter().any(|root| cowork_directory(home, root).unwrap_or(false))
}

fn cowork_library(home: &Path, roots: Vec<PathBuf>) -> io::Result<Option<PathBuf>> {
    for root in roots {
        let dir = root.join("configLibrary");
        if cowork_directory(home, &dir)? {
            return Ok(Some(dir));
        }
    }
    Ok(None)
}

#[test]
fn cowork_library_stops_on_denied_paths() {
    let base = Path::new("Z:/synthetic-cowork");
    let home = base.join("home");
    for root in [base.join("home-other/Claude-3p"), home.join("../other/Claude")] {
        let error = cowork_library(&home, vec![root]).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }
}

pub(super) fn cowork_origin(peer: &Peer, headers: &axum::http::HeaderMap, write: bool) -> bool {
    if !peer.local || peer.via_proxy || headers.get_all("host").iter().count() != 1 {
        return false;
    }
    let Some(host) = crate::proxy::header(headers, "host") else { return false };
    let scheme = if peer.secure { "https" } else { "http" };
    let expected = format!("{scheme}://{host}");
    if !url::Url::parse(&expected).is_ok_and(|u| {
        u.origin().ascii_serialization() == expected && match u.host() {
            Some(url::Host::Domain("localhost")) => true,
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        }
    }) { return false; }
    match headers.get_all("origin").iter().count() {
        0 => !write && (!headers.contains_key("sec-fetch-site")
            || crate::proxy::header(headers, "sec-fetch-site") == Some("same-origin")),
        1 => crate::proxy::header(headers, "origin") == Some(expected.as_str()),
        _ => false,
    }
}

pub(super) fn valid_cowork_plugin_name(name: &str) -> bool {
    valid_id(name) && name != "browsermcp"
}

fn cowork_defaults() -> Value {
    json!([
        {"name":"exa","title":"Exa","description":"Real-time web search and code documentation",
         "url":"https://mcp.exa.ai/mcp","transport":"http","oauth":false,"toolNames":["web_search_exa","web_fetch_exa"]},
        {"name":"tavily","title":"Tavily","description":"Real-time web search optimized for LLM agents",
         "url":"https://mcp.tavily.com/mcp","transport":"http","oauth":true,
         "toolNames":["tavily_search","tavily_extract","tavily_crawl","tavily_map"]}
    ])
}

// Display-only tool names; never translated into Claude tool execution permissions.
const COWORK_TOOL_METADATA: &str = "_9routerToolNames";

fn cowork_tool_names<'a>(prefix: &str, tools: impl Iterator<Item = &'a str>) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    tools
        .filter(|raw| !raw.is_empty())
        .filter_map(|raw| {
            let mut name = raw;
            while let Some(rest) = name.strip_prefix(prefix) {
                name = rest;
            }
            (!name.is_empty() && seen.insert(name)).then(|| Value::String(name.to_owned()))
        })
        .collect()
}

fn cowork_config(home: &Path) -> io::Result<(Option<PathBuf>, Value)> {
    let Some(dir) = cowork_library(home, desktop_roots(home))? else {
        return Ok((None, Value::Null));
    };
    let meta = read_home_config(home, &dir.join("_meta.json"))?.unwrap_or_default();
    let Some(id) = meta["appliedId"].as_str() else { return Ok((None, Value::Null)) };
    if !valid_id(id) || id.eq_ignore_ascii_case("_meta") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let path = dir.join(format!("{id}.json"));
    let config = read_home_config(home, &path)?.unwrap_or_default();
    Ok((Some(path), config))
}

fn cowork_enabled(config: &Value) -> bool {
    config["inferenceProvider"] == "gateway"
        && config["inferenceGatewayBaseUrl"].as_str().is_some_and(|url| !url.is_empty())
}

fn cowork_status(home: &Path) -> io::Result<bool> {
    cowork_config(home).map(|(_, config)| cowork_enabled(&config))
}

fn cowork_browser_preset(name: &str, url: &str) -> bool {
    name == "browsermcp" && url::Url::parse(url).is_ok_and(|u| {
        u.path() == "/api/mcp/browsermcp/sse" && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
    })
}

fn cowork_local_bridge(name: &str, url: &str) -> bool {
    if !url.contains("/api/mcp/") {
        return false;
    }
    if name == "browsermcp" {
        return true;
    }
    url::Url::parse(url).ok().is_some_and(|parsed| match parsed.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    })
}

pub(super) fn browser_bridge_path() -> Option<PathBuf> {
    let path = PathBuf::from(env::var_os("ROUTER9_BROWSERMCP_BIN")?);
    if !path.is_absolute() || !path.symlink_metadata().ok()?.is_file() || !executable(&path) { return None; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        unsafe extern "C" { fn geteuid() -> u32; }
        // SAFETY: geteuid has no parameters and returns the current effective UID.
        let uid = unsafe { geteuid() };
        for entry in path.ancestors() {
            let meta = entry.symlink_metadata().ok()?;
            if meta.is_symlink() || ![0, uid].contains(&meta.uid()) || meta.mode() & 0o6022 != 0 { return None; }
        }
    }
    #[cfg(windows)]
    if !path.extension()?.to_str()?.eq_ignore_ascii_case("exe") { return None; }
    Some(path)
}

pub(super) const BROWSER_TOOLS: &[&str] = &[
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_screenshot",
    "browser_get_console_logs",
    "browser_wait",
    "browser_press_key",
    "browser_go_back",
    "browser_go_forward",
];

fn browser_bridge_available() -> bool {
    browser_bridge_path().is_some()
}

fn cowork_settings(tool: &Tool, home: &Path) -> io::Result<Value> {
    if !desktop(home) {
        return Ok(json!({"installed":false,"config":null,"message":tool.missing}));
    }
    let (path, config) = cowork_config(home)?;
    let id = path.as_deref().and_then(Path::file_stem).and_then(|v| v.to_str());
    let models: Vec<_> = config["inferenceModels"].as_array().into_iter().flatten()
        .filter_map(|m| m.as_str().or_else(|| m["name"].as_str()))
        .filter(|m| !m.is_empty()).collect();
    let defaults = cowork_defaults();
    let mut plugins = Vec::new();
    let mut local_plugins = Vec::new();
    let mut custom = Vec::new();
    let mut servers = Vec::new();
    for server in config["managedMcpServers"].as_array().into_iter().flatten() {
        let Some(name) = server["name"].as_str().filter(|n| valid_id(n)) else { continue };
        let Some(raw) = server["url"].as_str() else { continue };
        let Some(url) = cowork_public_url(raw) else { continue };
        let transport = server["transport"].as_str().filter(|t| matches!(*t, "sse" | "http"));
        let mut entry = json!({"name":name,"url":url,"transport":transport});
        // Report configured presets without exposing connection headers or credentials.
        if cowork_local_bridge(name, url) {
            if cowork_browser_preset(name, url) && local_plugins.is_empty() { local_plugins.push(name); }
            servers.push(entry);
            continue;
        }
        if server["custom"] == true {
            entry["custom"] = json!(true);
            custom.push(entry.clone());
        } else {
            entry["oauth"] = json!(server["oauth"] == true);
            let preset = defaults.as_array().into_iter().flatten()
                .find(|p| p["name"] == name && p["url"] == url);
            let prefix = format!("{name}-");
            let stored = server.get(COWORK_TOOL_METADATA).and_then(Value::as_array);
            entry["toolNames"] = if let Some(p) = preset {
                p["toolNames"].clone()
            } else if let Some(tools) = stored {
                json!(cowork_tool_names(&prefix, tools.iter().filter_map(Value::as_str)))
            } else {
                json!(cowork_tool_names(
                    &prefix,
                    server["toolPolicy"].as_object().into_iter().flat_map(|m| m.keys()).map(String::as_str),
                ))
            };
            plugins.push(entry.clone());
        }
        servers.push(entry);
    }
    let base = config["inferenceGatewayBaseUrl"].as_str().and_then(cowork_public_url);
    let provider = config["inferenceProvider"].as_str();
    // Project only display fields; never return gateway keys, MCP headers or unrelated settings.
    let mut public = Value::Null;
    if config.is_object() {
        public = json!({"inferenceProvider":provider,"inferenceGatewayBaseUrl":base,
            "inferenceModels":models.iter().map(|name| json!({"name":name})).collect::<Vec<_>>(),
            "managedMcpServers":servers});
    }
    Ok(json!({"installed":true,"config":public,"has9Router":cowork_enabled(&config),"configPath":path,
        "cowork":{"appliedId":id,"baseUrl":base,"models":models,"provider":provider,
            "plugins":plugins,"localPlugins":local_plugins,"customPlugins":custom},
        "defaultPlugins":defaults,
        "localStdioPlugins":if browser_bridge_available() { json!([{
            "name":"browsermcp","title":"Browser MCP",
            "description":"Control your running Chrome (requires Chrome extension)",
            "extensionUrl":"https://chromewebstore.google.com/detail/browser-mcp-automate-your/bjfgambnhccakkhmkepdoekmckoijdlc",
            "toolNames": BROWSER_TOOLS
        }]) } else { json!([]) }}))
}

fn cowork_public_url(raw: &str) -> Option<&str> {
    let url = url::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none() && !raw.contains('\\')).then_some(raw)
}

fn status(tool: &Tool, home: &Path) -> Value {
    let found = tool.id != "cowork" && on_path(tool.binary);
    if matches!(
        tool.id,
        "claude" | "opencode" | "droid" | "cline" | "kilo" | "pi" | "crush" | "openclaw" | "smelt"
    ) {
        return json_status(tool, home, found);
    }
    if matches!(tool.id, "codex" | "forge" | "codewhale" | "omp") {
        return text_status(tool, home, found);
    }
    let installed = found
        || match tool.id {
            "cowork" => desktop(home),
            "jcode" => home.join(tool.markers[0]).is_dir(),
            _ => tool.markers.iter().any(|path| home.join(path).is_file()),
        };
    let mut result = json!({"installed": installed});
    if !tool.field.is_empty() {
        result[tool.field] = Value::Null;
    }
    if !installed {
        result["message"] = json!(tool.missing);
        return result;
    }
    match tool.id {
        "cowork" => result["has9Router"] = json!(cowork_status(home).ok()),
        "hermes" => hermes_flags(home, "default", &mut result),
        "deepseek-tui" | "grok-build" | "jcode" => {
            let path = if tool.id == "jcode" {
                result["config"] = Value::Null;
                ".jcode/config.toml"
            } else {
                tool.markers[0]
            };
            let field = if tool.id == "jcode" { "config" } else { tool.field };
            let text = read_text(home, path);
            toml_details(tool.id, text.as_deref().ok(), field, &mut result);
        }
        _ => {}
    }
    result
}

#[cfg(any(
    target_vendor = "apple",
    all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
fn open_config(root: &Path, file: &str) -> io::Result<File> {
    use std::{
        ffi::{CString, c_char, c_int},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::OpenOptionsExt,
        },
    };

    unsafe extern "C" {
        fn openat(dir: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }
    // Native O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC and O_DIRECTORY.
    #[cfg(target_vendor = "apple")]
    const FLAGS: (c_int, c_int) = (0x100 | 0x4 | 0x1000000, 0x100000);
    #[cfg(all(
        not(target_vendor = "apple"),
        any(target_arch = "arm", target_arch = "aarch64")
    ))]
    const FLAGS: (c_int, c_int) = (0x8000 | 0x800 | 0x80000, 0x4000);
    #[cfg(all(
        not(target_vendor = "apple"),
        not(any(target_arch = "arm", target_arch = "aarch64"))
    ))]
    const FLAGS: (c_int, c_int) = (0x20000 | 0x800 | 0x80000, 0x10000);
    let (flags, directory) = FLAGS;
    let mut handle = File::options()
        .read(true)
        .custom_flags(flags | directory)
        .open(root)?;
    let mut parts = file.split('/').peekable();
    while let Some(part) = parts.next() {
        let name = CString::new(part)?;
        let mode = if parts.peek().is_some() {
            flags | directory
        } else {
            flags
        };
        // SAFETY: the parent and NUL-terminated name stay live; O_CREAT is never set.
        let fd = unsafe { openat(handle.as_raw_fd(), name.as_ptr(), mode) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a fresh descriptor owned solely by this File.
        handle = unsafe { File::from_raw_fd(fd) };
    }
    Ok(handle)
}

#[cfg(windows)]
use store::read_config_bytes as read_bytes;

#[cfg(not(any(
    windows,
    target_vendor = "apple",
    all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
)))]
fn open_config(_: &Path, _: &str) -> io::Result<File> {
    Err(io::ErrorKind::Unsupported.into())
}

const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

#[cfg(not(windows))]
fn read_bytes(home: &Path, relative: &str) -> io::Result<Option<Vec<u8>>> {
    use std::{io::Read, path::Component};
    if relative.contains(':')
        || !Path::new(relative)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let file = match open_config(home, relative) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(bytes))
}

const CLINE_CONFIG: &str = ".cline/data/globalState.json";
const OPENCLAW_CONFIG: &str = ".openclaw/openclaw.json";
const COPILOT_CONFIG: &str = "Code/User/chatLanguageModels.json";

fn clear_trailing_commas(bytes: &mut [u8]) {
    let mut quoted = false;
    let mut escaped = false;
    let mut previous = None;
    for i in 0..bytes.len() {
        let byte = bytes[i];
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
            continue;
        }
        match byte {
            b' ' | b'\t' | b'\r' | b'\n' => continue,
            b'"' => quoted = true,
            b',' if !matches!(previous, None | Some(b'[' | b'{' | b',')) => {
                let next = bytes[i + 1..].iter().find(|b| !b.is_ascii_whitespace());
                if matches!(next, Some(b']' | b'}')) {
                    bytes[i] = b' ';
                }
            }
            _ => {}
        }
        previous = Some(byte);
    }
}

fn read_config(home: &Path, relative: &str) -> io::Result<Option<Value>> {
    Ok(read_bytes(home, relative)?.map(|mut bytes| {
        if matches!(relative, OPENCLAW_CONFIG | CLINE_CONFIG | OPENCODE_CONFIG)
            || relative.contains("/configLibrary/")
            || Path::new(relative).ends_with(COPILOT_CONFIG)
        {
            clear_trailing_commas(&mut bytes);
        }
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }))
}

impl crate::cli::connect::CodexConfig {
    pub(crate) fn valid(model: &str) -> bool {
        identifier(model) == Some(model)
            && !model.split('/').any(|part| matches!(part, "" | "." | "__proto__" | "prototype" | "constructor"))
    }
}

fn codex_status(config: io::Result<Option<Vec<u8>>>) -> Value {
    use toml::Value as Item;

    let parsed = config.ok().and_then(|bytes| match bytes {
        Some(bytes) => std::str::from_utf8(&bytes).ok()?.parse::<toml::Table>().ok(),
        None => Some(toml::Table::new()),
    });
    let readable = parsed.is_some();
    let doc = parsed.unwrap_or_default();
    let active = doc.get("model_provider").and_then(Item::as_str) == Some("9router");
    let provider = doc.get("model_providers").and_then(|v| v.get("9router"));
    let configured = readable.then_some(active || provider.is_some_and(Item::is_table));
    let has_base_url = provider
        .and_then(|p| p.get("base_url"))
        .and_then(Item::as_str)
        .is_some_and(|url| !url.trim().is_empty());
    let subagent = doc.get("agents").and_then(|agents| {
        ["default_subagent_model", "subagent"].into_iter().find_map(|key| {
            let value = agents.get(key)?;
            value.as_str().or_else(|| value.get("model")?.as_str())
                .filter(|m| !m.trim().is_empty())
        })
    });
    let safe = |model: &&str| {
        active && crate::cli::connect::CodexConfig::valid(model) && cli_selection_id(model).is_some()
    };
    let model = doc.get("model").and_then(Item::as_str).filter(safe);
    let selected = subagent.filter(safe);
    // Rebuild only the dashboard's TOML fields; provider headers can contain credentials.
    let mut view = toml::Table::new();
    if active {
        view.insert("model_provider".into(), Item::String("9router".into()));
    }
    if let Some(id) = model {
        view.insert("model".into(), Item::String(id.into()));
    }
    if let Some(id) = selected {
        let mut agents = toml::Table::new();
        agents.insert("default_subagent_model".into(), Item::String(id.into()));
        view.insert("agents".into(), Item::Table(agents));
    }
    if let Some(section) = provider.and_then(Item::as_table) {
        let mut settings = toml::Table::new();
        if let Some(url) = section.get("base_url").and_then(Item::as_str)
            .and_then(|raw| public_url(&json!(raw)))
        {
            settings.insert("base_url".into(), Item::String(url));
        }
        let mut providers = toml::Table::new();
        providers.insert("9router".into(), Item::Table(settings));
        view.insert("model_providers".into(), Item::Table(providers));
    }
    let config = if view.is_empty() { None } else { toml::to_string(&view).ok() };
    json!({"installed": true, "config": config, "has9Router": configured, "codex": {
        "activeModel": model,
        "subagentModel": selected,
        "isActive": active,
        "hasBaseUrl": has_base_url,
        "hasSubagentModel": subagent.is_some(),
    }})
}

fn omp_status(bytes: &[u8]) -> Option<(bool, Option<String>)> {
    let cfg = crate::cli::show::parse_omp(std::str::from_utf8(bytes).ok()?).ok()?;
    let provider = &cfg["providers"]["9router"];
    let endpoint = provider["baseUrl"].as_str().and_then(yaml_endpoint);
    Some((provider.is_object(), endpoint))
}

fn text_status(tool: &Tool, home: &Path, found: bool) -> Value {
    // Status checks use the OMP database only as an installation marker.
    let (path, installed) = if tool.id == "omp" {
        (
            tool.markers[1],
            found || home.join(tool.markers[0]).is_file(),
        )
    } else {
        (tool.markers[0], found)
    };
    let config = read_bytes(home, path);
    if tool.id == "codex" && (installed || !matches!(config, Ok(None))) {
        return codex_status(config);
    }
    if !installed && !matches!(config, Ok(Some(_))) {
        return json!({"installed": false, "config": null, "message": tool.missing});
    }
    if tool.id == "omp" {
        let (configured, endpoint) = match config {
            Ok(Some(bytes)) => omp_status(&bytes)
                .map(|(present, url)| (Some(present), url))
                .unwrap_or_default(),
            Ok(None) => (Some(false), None),
            Err(_) => (None, None),
        };
        let config = endpoint.map(|url| json!({"providers":{"9router":{"baseUrl":url}}}));
        return json!({"installed":true,"config":config,"configPath":null,"has9Router":configured});
    }
    let mut status = json!({"installed":true,"config":null});
    let text = match &config {
        Ok(Some(bytes)) => std::str::from_utf8(bytes).ok(),
        Ok(None) => Some(""),
        Err(_) => None,
    };
    toml_details(tool.id, text, "config", &mut status);
    status
}

fn router_url(value: &Value) -> bool {
    value.as_str().is_some_and(|url| {
        ["localhost", "127.0.0.1", "9router"]
            .iter()
            .any(|part| url.contains(*part))
    })
}

fn droid_model_id(model: &Value) -> Option<&str> {
    let id = model["id"].as_str()?;
    let index = id.strip_prefix("custom:9Router-")?;
    (index.parse::<usize>().ok()?.to_string() == index).then_some(id)
}

fn configured(id: &str, doc: &Value) -> bool {
    match id {
        "claude" => doc["env"]["ANTHROPIC_BASE_URL"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "openclaw" => doc["models"]["providers"]["9router"].is_object(),
        "smelt" => {
            doc["_managedBy"] == "9router"
                || doc["baseUrl"].as_str().is_some_and(|s| s.contains("20128"))
        }
        "opencode" => doc["provider"]["9router"].is_object(),
        "droid" => doc["customModels"]
            .as_array()
            .is_some_and(|models| models.iter().any(|m| droid_model_id(m).is_some())),
        "cline" => {
            (doc["actModeApiProvider"] == "openai" || doc["planModeApiProvider"] == "openai")
                && router_url(&doc["openAiBaseUrl"])
        }
        "kilo" => {
            let entry = doc
                .get("openai-compatible")
                .filter(|v| v.is_object())
                .unwrap_or(&doc["9router"]);
            let url = entry
                .get("baseUrl")
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()));
            router_url(url.unwrap_or(&entry["baseURL"]))
        }
        "pi" | "crush" => {
            let field = if id == "pi" { "baseUrl" } else { "base_url" };
            doc["providers"].as_object().is_some_and(|providers| {
                providers.iter().any(|(name, provider)| {
                    provider[field].as_str().is_some_and(|url| {
                        !url.is_empty() && (name == "9router" || url.contains("20128"))
                    })
                })
            })
        }
        _ => false,
    }
}

fn read_home_config(home: &Path, path: &Path) -> io::Result<Option<Value>> {
    let relative = path
        .strip_prefix(home)
        .ok()
        .and_then(Path::to_str)
        .ok_or(io::ErrorKind::PermissionDenied)?;
    read_config(home, &relative.replace(std::path::MAIN_SEPARATOR, "/"))
}

fn tool_config(tool: &Tool, home: &Path) -> io::Result<Option<Value>> {
    if tool.id == "crush" {
        let path = location("XDG_CONFIG_HOME", home.join(".config")).join("crush/crush.json");
        return read_home_config(home, &path);
    }
    for marker in tool.markers {
        if let Some(doc) = read_config(home, marker)? {
            return Ok(Some(doc));
        }
    }
    Ok(None)
}

fn identifier(raw: &str) -> Option<&str> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 512 || id.contains("//") || id.contains("..") {
        return None;
    }
    for part in id.split('/') {
        let lower = part.to_ascii_lowercase();
        if ["sk-", "sk_", "ghp_", "github_pat_", "bearer", "eyj", "akia"]
            .iter()
            .any(|prefix| lower.starts_with(*prefix))
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:@[]+".contains(&b))
        {
            return None;
        }
    }
    Some(id)
}

fn model_id(value: &Value) -> Option<&str> {
    identifier(value.as_str()?)
}

// Validate each word separately so a label cannot hide a credential after a space.
fn cli_selection_id(id: &str) -> Option<&str> {
    if id.len() > 512 || id.contains(['@', '\\']) || id.contains(":/") || id.contains("..") {
        return None;
    }
    for part in id.split('/') {
        if part.trim() != part || !part.chars().any(char::is_alphanumeric) {
            return None;
        }
        for word in part.split([' ', ':', '[', ']', '+']).filter(|w| !w.is_empty()) {
            let ascii: String = word.chars().map(|c| {
                if !c.is_ascii() && c.is_alphanumeric() { 'x' } else { c }
            }).collect();
            if identifier(&ascii)? != ascii.as_str() {
                return None;
            }
            let lower = ascii.to_ascii_lowercase();
            if matches!(lower.as_str(), "__proto__" | "constructor" | "prototype" | "http"
                | "https" | "file" | "data" | "password" | "secret" | "token" | "api_key" | "apikey")
                || ["aiza", "glpat-", "xoxb-", "xoxp-", "gho_", "ghs_", "ghu_", "ghr_", "asia", "rk-"]
                    .iter().any(|prefix| lower.starts_with(*prefix))
            {
                return None;
            }
        }
    }
    Some(id)
}

fn opencode_selection(value: &Value) -> Option<Option<&str>> {
    match value.as_str().and_then(|m| m.strip_prefix("9router/")) {
        Some(id) => Some(Some(cli_selection_id(id)?)),
        None if value.is_null() || value.is_string() => Some(None),
        None => None,
    }
}

fn public_url(value: &Value) -> Option<String> {
    let url = url::Url::parse(value.as_str()?).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return None;
    }
    // Only retain known endpoint paths; credentials may also occur in path segments.
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    match path {
        "/v1" | "/chat/completions" | "/v1/chat/completions" | "/v1/messages" => {
            Some(format!("{origin}{path}"))
        }
        _ => Some(origin),
    }
}

fn model_list(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = model_id(&m["id"])?;
            let mut out = json!({"id": id});
            if let Some(url) = public_url(&m["url"]) {
                out["url"] = json!(url);
            }
            Some(out)
        })
        .collect()
}

fn pi_public_model(model: &Value) -> Option<Value> {
    const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const LIMITS: [(&str, u64); 2] = [("contextWindow", 2_000_000), ("maxTokens", 200_000)];

    let id = model_id(model.get("id").unwrap_or(model))?;
    if id.contains(":/")
        || id.contains('@')
        || id.split('/').any(|part| {
            let lower = part.to_ascii_lowercase();
            matches!(part, "" | "." | "__proto__" | "constructor" | "prototype")
                || ["http:", "https:", "file:", "data:", "aiza", "glpat-", "xoxb-"]
                    .iter()
                    .any(|prefix| lower.starts_with(*prefix))
        })
    {
        return None;
    }
    if model.is_string() {
        return Some(json!(id));
    }
    let mut out = json!({"id": id});
    for (field, max) in LIMITS {
        let value = &model[field];
        if let Some(n) = value
            .as_u64()
            .or_else(|| value.as_str()?.trim().parse().ok())
            .filter(|n| *n > 0 && *n <= max)
        {
            out[field] = json!(n);
        }
    }
    if let Some(reasoning) = model["reasoning"].as_bool() {
        out["reasoning"] = json!(reasoning);
    }
    if let Some(input) = model["input"].as_array() {
        let mut values = Vec::new();
        for kind in input.iter().filter_map(Value::as_str) {
            if matches!(kind, "text" | "image") && !values.contains(&kind) {
                values.push(kind);
            }
        }
        if !values.is_empty() {
            out["input"] = json!(values);
        }
    }
    // Provider strings are free-form on disk; expose only known Pi values.
    for level in LEVELS {
        if let Some(value) = model["thinkingLevelMap"].get(level) {
            if value.is_null() || value.as_str().is_some_and(|v| v == "none" || LEVELS.contains(&v)) {
                out["thinkingLevelMap"][level] = value.clone();
            } else if value.is_string() && matches!(level, "xhigh" | "max") {
                // Keep the public map incomplete so destination changes still fail closed.
                out["enabledPrivateLevels"][level] = json!(true);
            }
        }
    }
    Some(out)
}

fn openclaw_id(value: &Value) -> Option<&str> {
    model_id(value).filter(|id| !id.starts_with('/') && !id.contains(":/") && !id.starts_with("./"))
}

fn openclaw_agent_dir<'a>(home: &Path, agent: &'a Value) -> Option<&'a Path> {
    let dir = Path::new(agent["agentDir"].as_str()?);
    let relative = dir.strip_prefix(home.join(".openclaw/agents")).ok()?;
    if relative.as_os_str().is_empty()
        || !relative.components().all(|part| {
            matches!(part, std::path::Component::Normal(name) if name.to_str().is_some_and(valid_id))
        })
    {
        return None;
    }
    Some(dir)
}

fn openclaw_current_model(home: &Path, agent: &Value) -> Option<String> {
    let dir = openclaw_agent_dir(home, agent)?;
    let doc = read_home_config(home, &dir.join("models.json")).ok()??;
    openclaw_id(&doc["providers"]["9router"]["models"][0]["id"]).map(str::to_owned)
}

fn json_details(tool: &Tool, home: &Path, doc: &Value, status: &mut Value) {
    let mut data = json!({});
    match tool.id {
        "claude" => {
            let env = &doc["env"];
            let compact = env["ANTHROPIC_CUSTOM_HEADERS"]
                .as_str()
                .unwrap_or_default()
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    if name.trim().eq_ignore_ascii_case("x-9router-compact-model") {
                        identifier(value)
                    } else {
                        None
                    }
                });
            status["compactModel"] = json!(compact);
            data["env"] = json!({});
            for key in [
                "ANTHROPIC_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "ANTHROPIC_DEFAULT_FABLE_MODEL",
            ] {
                if let Some(model) = model_id(&env[key]) {
                    data["env"][key] = json!(model);
                }
            }
            if let Some(url) = public_url(&env["ANTHROPIC_BASE_URL"]) {
                data["env"]["ANTHROPIC_BASE_URL"] = json!(url);
            }
        }
        "opencode" => {
            let provider = &doc["provider"]["9router"];
            let models = &provider["models"];
            if !models.is_null() && !models.is_object() {
                return;
            }
            let Some(models) = models.as_object().into_iter()
                .flat_map(|map| map.keys())
                .map(|name| cli_selection_id(name))
                .collect::<Option<Vec<_>>>() else {
                return;
            };
            let Some(active) = opencode_selection(&doc["model"]) else {
                return;
            };
            let explorer = &doc["agent"]["explorer"]["model"];
            let Some(subagent) = opencode_selection(explorer) else {
                return;
            };
            if subagent.is_some() {
                data["agent"]["explorer"]["model"] = explorer.clone();
            }
            let url = public_url(&provider["options"]["baseURL"]);
            status["opencode"] = json!({"models": models, "activeModel": active, "baseURL": url});
            if provider.is_object() {
                let map: serde_json::Map<String, Value> = models
                    .iter()
                    .map(|id| (id.to_string(), json!({})))
                    .collect();
                data["provider"]["9router"] = json!({"models": map, "options": {"baseURL": url}});
            }
            data["model"] = json!(active.map(|id| format!("9router/{id}")));
        }
        "cline" => {
            for key in ["actModeApiProvider", "planModeApiProvider", "openAiModelId"] {
                if let Some(value) = model_id(&doc[key]) {
                    data[key] = json!(value);
                }
            }
            if let Some(url) = public_url(&doc["openAiBaseUrl"]) {
                data["openAiBaseUrl"] = json!(url);
            }
        }
        "kilo" => {
            let names: Vec<_> = doc
                .as_object()
                .into_iter()
                .flat_map(|map| map.keys())
                .filter_map(|key| identifier(key))
                .collect();
            data["auth"] = json!(names);
            let entry = &doc["openai-compatible"];
            data["baseUrl"] = json!(yaml_endpoint(entry["baseUrl"].as_str().unwrap_or_default()));
            data["model"] = json!(model_id(&entry["model"]));
        }
        "droid" => {
            let models: Vec<_> = doc["customModels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| {
                    let id = droid_model_id(m)?;
                    Some(json!({"id": id, "model": model_id(&m["model"]),
                        "baseUrl": public_url(&m["baseUrl"]), "index": m["index"].as_u64()}))
                })
                .collect();
            data["customModels"] = json!(models);
        }
        "pi" => {
            let provider = &doc["providers"]["9router"];
            data["providers"] = json!({});
            if provider.is_object() {
                let models: Vec<_> = provider["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(pi_public_model)
                    .collect();
                data["providers"]["9router"] = json!({"models": models, "baseUrl":public_url(&provider["baseUrl"])});
            }
        }
        "crush" | "openclaw" => {
            let claw = tool.id == "openclaw";
            let root = if claw { &doc["models"] } else { doc };
            let field = if tool.id == "crush" {
                "base_url"
            } else {
                "baseUrl"
            };
            let mut providers = json!({});
            if let Some(map) = root["providers"].as_object() {
                for (name, provider) in map {
                    let Some(id) = identifier(name) else {
                        continue;
                    };
                    if id != "9router"
                        && (claw
                            || !provider[field]
                                .as_str()
                                .is_some_and(|u| u.contains("20128")))
                    {
                        continue;
                    }
                    if !claw && id == "9router" && name != id {
                        return;
                    }
                    let models = &provider["models"];
                    let list = if claw {
                        model_list(models)
                    } else {
                        if !models.is_null() && !models.is_array() {
                            return;
                        }
                        let Some(list) = models.as_array().into_iter().flatten()
                            .map(|m| cli_selection_id(m["id"].as_str()?).map(|id| json!({"id": id})))
                            .collect::<Option<Vec<_>>>() else {
                                return;
                            };
                        list
                    };
                    providers[id] = json!({"models": list});
                    providers[id][field] = json!(public_url(&provider[field]));
                }
            }
            if claw {
                data["models"]["providers"] = providers;
                let primary = &doc["agents"]["defaults"]["model"];
                data["agents"]["defaults"]["model"]["primary"] =
                    json!(openclaw_id(&primary["primary"]).or_else(|| openclaw_id(primary)));
                let agents: Vec<_> = doc["agents"]["list"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|agent| {
                        let id = openclaw_id(&agent["id"])?;
                        let model = &agent["model"];
                        Some(json!({
                            "id": id,
                            "model": openclaw_id(model).or_else(|| openclaw_id(&model["primary"])).unwrap_or_default(),
                            "agentDir": openclaw_agent_dir(home, agent).and_then(|p| p.strip_prefix(home).ok()),
                            "currentModel": openclaw_current_model(home, agent),
                        }))
                    })
                    .collect();
                status["agents"] = json!(agents);
            } else {
                data["providers"] = providers;
            }
        }
        "smelt" => {
            data =
                json!({"baseUrl": public_url(&doc["baseUrl"]), "model": model_id(&doc["model"])});
            if doc["_managedBy"] == "9router" {
                data["_managedBy"] = json!("9router");
            }
        }
        _ => return,
    }
    if doc.is_object() || matches!(tool.id, "cline" | "kilo") {
        status[tool.field] = data;
    }
}

fn json_status(tool: &Tool, home: &Path, found: bool) -> Value {
    let config = tool_config(tool, home);
    let installed = found || matches!(config, Ok(Some(_)));
    let mut status = json!({"installed": installed});
    status[tool.field] = Value::Null;
    if !installed {
        status["message"] = json!(tool.missing);
        return status;
    }
    // Project only allowlisted fields; never return raw configuration or paths.
    status["has9Router"] = match config {
        Ok(Some(doc)) if doc.is_object() => {
            json_details(tool, home, &doc, &mut status);
            // An incomplete selection must not look like a fresh, writable configuration.
            if matches!(tool.id, "opencode" | "crush") && status[tool.field].is_null() {
                Value::Null
            } else {
                json!(configured(tool.id, &doc))
            }
        }
        Ok(None) => {
            json_details(tool, home, &Value::Null, &mut status);
            json!(false)
        }
        _ => Value::Null,
    };
    if tool.id == "claude" {
        status["exaMcpEnabled"] = match read_config(home, ".claude.json") {
            Ok(Some(doc)) if doc.is_object() => json!(doc["mcpServers"]["exa"].is_object()),
            Ok(None) => json!(false),
            _ => Value::Null,
        };
    }
    status
}

#[cfg(windows)]
const REPARSE_POINT: u32 = 0x400;

#[cfg(windows)]
fn pin_directory(path: &Path) -> io::Result<Vec<File>> {
    use std::{
        os::windows::fs::{MetadataExt, OpenOptionsExt},
        path::{Component, Prefix},
    };
    const SHARE_READ: u32 = 1;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;
    let mut parts = path.components();
    if !matches!(parts.next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        || !matches!(parts.next(), Some(Component::RootDir))
        || !parts.all(|part| matches!(part, Component::Normal(s) if s.to_str().is_some_and(|n| !n.contains([':', '/', '\\']) && !n.ends_with([' ', '.']))))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // Keep each ancestor protected against replacement until enumeration ends.
    let mut paths = path.ancestors().collect::<Vec<_>>();
    let mut pins = Vec::with_capacity(paths.len());
    while let Some(dir) = paths.pop() {
        let handle = File::options()
            .read(true)
            .share_mode(SHARE_READ)
            .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
            .open(dir)?;
        let meta = handle.metadata()?;
        if !meta.is_dir() || meta.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        pins.push(handle);
    }
    Ok(pins)
}

#[cfg(windows)]
fn directory(path: &Path) -> io::Result<bool> {
    match pin_directory(path) {
        Ok(_) => Ok(true),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => Ok(false),
        Err(e) => Err(e),
    }
}

#[cfg(not(windows))]
fn directory(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => Ok(meta.is_dir()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn valid_id(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn read_text(home: &Path, path: &str) -> io::Result<String> {
    String::from_utf8(read_bytes(home, path)?.unwrap_or_default())
        .map_err(|_| io::ErrorKind::InvalidData.into())
}

fn scalar(raw: &str) -> &str {
    let raw = raw.trim();
    if raw.starts_with(['\'', '"']) {
        let quote = raw.as_bytes()[0] as char;
        return raw[1..].split_once(quote).map_or("", |(s, _)| s);
    }
    raw.split('#').next().unwrap_or_default().trim()
}

fn local_endpoint(url: &str) -> bool {
    ["localhost", "127.0.0.1", "0.0.0.0"]
        .iter()
        .any(|host| url.contains(*host))
}

const GROK_SUBAGENTS: [&str; 3] = ["general-purpose", "explore", "plan"];

// Project only dashboard fields; raw sections can include credentials and custom headers.
fn toml_model(section: &Value) -> Value {
    if !section.is_object() {
        return Value::Null;
    }
    json!({"model":model_id(&section["model"]),"base_url":public_url(&section["base_url"])})
}

fn grok_settings(doc: &Value) -> Value {
    let slot = |key: &str| {
        let section = &doc["model"][key];
        let mut view = toml_model(section);
        if view.is_object() {
            let name = key.replacen("9router", "9Router", 1).replacen('-', " ", 1);
            view["name"] = json!(section["name"].as_str().filter(|v| *v == name.as_str()));
            view["api_backend"] = json!(model_id(&section["api_backend"]));
            view["context_window"] = json!(section["context_window"].as_u64().filter(|v| *v > 0));
        }
        view
    };
    let mut settings = json!({
        "model":slot("9router"), "default":model_id(&doc["models"]["default"]),
        "subagentMappings":{}, "subagentModels":{}
    });
    for kind in GROK_SUBAGENTS {
        let mapping = model_id(&doc["subagents"]["models"][kind]);
        let key = format!("9router-{kind}");
        settings["subagentMappings"][kind] = json!(mapping);
        settings["subagentModels"][kind] = if mapping == Some(key.as_str()) {
            slot(&key)
        } else {
            Value::Null
        };
    }
    settings
}

fn toml_details(id: &str, text: Option<&str>, field: &str, result: &mut Value) {
    result["configPath"] = Value::Null;
    result["has9Router"] = Value::Null;
    let Some(text) = text else { return };
    let Ok(doc) = toml::from_str::<Value>(text) else { return };
    let configured = match id {
        "deepseek-tui" => {
            let provider = model_id(&doc["provider"]);
            let section = &doc["providers"]["openai"];
            let mut settings = json!({});
            if let Some(name) = provider {
                settings["provider"] = json!(name);
            }
            if section.is_object() {
                settings["providers.openai"] = toml_model(section);
            }
            result[field] = settings;
            provider == Some("openai") && section["base_url"].as_str().is_some_and(local_endpoint)
        }
        "grok-build" => {
            result[field] = grok_settings(&doc);
            result[field]["model"]["base_url"].is_string()
        }
        "jcode" => {
            let providers = &doc["providers"];
            let profile = &providers["9router"];
            result[field] = json!({"providers":{}});
            if profile.is_object() {
                result[field]["providers"]["9router"] = json!({
                    "default_model":model_id(&profile["default_model"]),
                    "base_url":public_url(&profile["base_url"]),
                    "type":model_id(&profile["type"]),
                    "requires_api_key":profile["requires_api_key"].as_bool()
                });
            }
            profile.is_object() || providers.as_object().is_some_and(|entries| {
                entries.values().any(|p| p["base_url"].as_str().is_some_and(|url| url.contains("localhost:20128")))
            })
        }
        "forge" | "codewhale" => {
            if doc["openai"].is_object() {
                result[field] = json!({"openai":toml_model(&doc["openai"])});
            }
            text.contains("managed by 9Router") || text.contains("localhost:20128")
        }
        _ => return,
    };
    result["has9Router"] = json!(configured);
}

// Only inspect the simple mappings emitted by the CLI writers.
fn yaml_fields(text: &str) -> impl Iterator<Item = (&str, &str, &str, &str)> {
    let mut section = "";
    let mut nested = "";
    text.lines().filter_map(move |line| {
        let trimmed = line.trim_start_matches(' ');
        if trimmed.is_empty() || trimmed.starts_with('#') {
            return None;
        }
        let indent = line.len() - trimmed.len();
        let (key, raw) = trimmed.split_once(':').unwrap_or(("", ""));
        let block = if raw.trim().is_empty() { key } else { "" };
        match indent {
            0 => {
                section = block;
                nested = "";
                Some((section, "", "", ""))
            }
            2 => {
                nested = block;
                Some((section, "", key, scalar(raw)))
            }
            4 if !nested.is_empty() => Some((section, nested, key, scalar(raw))),
            _ => None,
        }
    })
}

fn yaml_endpoint(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "/" | "/v1" | "/v1/")
    {
        return None;
    }
    public_url(&json!(raw))
}

fn hermes_model_id(value: &str) -> Option<&str> {
    let id = identifier(value)?;
    if id.starts_with(['/', '.']) || id.contains(":/") {
        return None;
    }
    if let Some((model, revision)) = id.split_once('@') {
        if model.is_empty()
            || model.ends_with('/')
            || model.contains(':')
            || identifier(revision).is_none()
            || !revision.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return None;
        }
    }
    Some(id)
}

fn hermes_yaml(text: &str) -> (Value, bool, bool) {
    let mut settings = json!({"model":null,"delegation":null,"auxiliary":{},"stt":null});
    let mut key_ref = false;
    for (section, nested, key, value) in yaml_fields(text) {
        let target = match (section, nested) {
            ("model" | "delegation" | "stt", "") => &mut settings[section],
            ("stt", "openai") => &mut settings["stt"],
            ("auxiliary", role)
                if valid_id(role)
                    && identifier(role).is_some()
                    && !matches!(role, "__proto__" | "constructor" | "prototype") =>
            {
                &mut settings["auxiliary"][role]
            }
            _ => continue,
        };
        if target.is_null() {
            *target = json!({"provider":null,"base_url":null});
            let field = if section == "model" {
                "default"
            } else {
                "model"
            };
            target[field] = Value::Null;
        }
        match (section, nested, key) {
            ("stt", "openai", "api_key") => key_ref = value == "${OPENAI_API_KEY}",
            ("stt", "", "enabled") if matches!(value, "true" | "false") => {
                target[key] = json!(value);
            }
            ("stt", "", "provider") | ("model" | "delegation" | "auxiliary", _, "provider") => {
                target[key] = json!(identifier(value).filter(|id| valid_id(id)));
            }
            ("stt", "", _) => continue,
            (_, _, "base_url") => target[key] = json!(yaml_endpoint(value)),
            ("model", _, "default") | ("delegation" | "auxiliary" | "stt", _, "model") => {
                target[key] = json!(hermes_model_id(value));
            }
            _ => {}
        }
    }
    let local = |block: &Value| {
        block["provider"] == "custom" && block["base_url"].as_str().is_some_and(|base| {
            url::Url::parse(base).is_ok_and(|url| match url.host() {
                Some(url::Host::Domain("localhost")) => true,
                Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            })
        })
    };
    let configured = local(&settings["model"])
        || local(&settings["delegation"])
        || settings["auxiliary"]
            .as_object()
            .is_some_and(|roles| roles.values().any(local));
    let stt = &settings["stt"];
    let audio = key_ref && stt["provider"] == "openai" && stt["base_url"].is_string();
    (settings, configured, audio)
}

fn hermes_root(name: &str) -> String {
    if name == "default" {
        ".hermes".to_owned()
    } else {
        format!(".hermes/profiles/{name}")
    }
}

fn hermes_flags(home: &Path, name: &str, result: &mut Value) {
    let path = format!("{}/config.yaml", hermes_root(name));
    result["profile"] = json!({"name": name, "isDefault": name == "default", "dir": null});
    result["configPath"] = Value::Null;
    result["has9Router"] = Value::Null;
    result["has9RouterStt"] = Value::Null;
    if let Ok(text) = read_text(home, &path) {
        let (settings, configured, audio) = hermes_yaml(&text);
        result["settings"] = settings;
        result["has9Router"] = json!(configured);
        result["has9RouterStt"] = json!(audio);
    }
}

async fn hermes_settings(tool: &'static Tool, query: &str) -> Reply {
    let name = url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == "profile")
        .map(|(_, value)| value.trim().to_owned())
        .unwrap_or_default();
    if name.is_empty() || name == "default" {
        return inspect("Failed to check hermes settings", move |home| {
            Ok(status(tool, home))
        })
        .await;
    }
    if !valid_id(&name)
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || name.eq_ignore_ascii_case("default")
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "Invalid Hermes profile"})),
        ));
    }
    let reply = inspect("Failed to check hermes settings", move |home| {
        if !on_path(tool.binary) && !home.join(tool.markers[0]).is_file() {
            return Ok(json!({"installed": false, "settings": null, "message": tool.missing}));
        }
        let root = home.join(".hermes");
        if !directory(&root)?
            || !directory(&root.join("profiles"))?
            || !directory(&root.join("profiles").join(&name))?
        {
            return Ok(Value::Null);
        }
        let mut result = json!({"installed": true, "settings": null});
        hermes_flags(home, &name, &mut result);
        Ok(result)
    })
    .await?;
    if reply.0.is_null() {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({"error": "Hermes profile not found"})),
        ));
    }
    Ok(reply)
}

fn names(root: &Path, hermes: bool) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    #[cfg(windows)]
    let _pins = match pin_directory(root) {
        Ok(pins) => pins,
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
            return Ok(names);
        }
        Err(e) => return Err(e),
    };
    #[cfg(not(windows))]
    if !directory(root)? {
        return Ok(names);
    }
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let Ok(filename) = entry.file_name().into_string() else {
            continue;
        };
        #[cfg(windows)]
        if entry.metadata()?.file_attributes() & REPARSE_POINT != 0 {
            continue;
        }
        let kind = entry.file_type()?;
        let name = if hermes && kind.is_dir() {
            filename.as_str()
        } else if !hermes && kind.is_file() {
            let Some(name) = filename.strip_suffix(".config.toml") else {
                continue;
            };
            name
        } else {
            continue;
        };
        if !valid_id(name) || name.eq_ignore_ascii_case(if hermes { "default" } else { "config" }) {
            continue;
        }
        if hermes {
            const IDENTITY: &[&str] = &[
                "config.yaml",
                ".env",
                "SOUL.md",
                "profile.yaml",
                "auth.json",
                "state.db",
            ];
            #[cfg(windows)]
            let Ok(_profile_pins) = pin_directory(&entry.path()) else {
                continue;
            };
            if !name.as_bytes()[0].is_ascii_alphanumeric()
                || !IDENTITY.iter().any(|file| {
                    entry
                        .path()
                        .join(file)
                        .symlink_metadata()
                        .is_ok_and(|m| {
                            #[cfg(windows)]
                            if m.file_attributes() & REPARSE_POINT != 0 {
                                return false;
                            }
                            m.is_file()
                        })
                })
            {
                continue;
            }
        }
        names.push(name.to_owned());
    }
    names.sort_by_cached_key(|name| (name.to_ascii_lowercase(), name.clone()));
    Ok(names)
}

fn copilot_path(home: &Path) -> PathBuf {
    let root = if cfg!(windows) {
        location("APPDATA", home.to_path_buf())
    } else if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else {
        home.join(".config")
    };
    root.join(COPILOT_CONFIG)
}

async fn copilot_settings(
    peer: Option<Extension<Peer>>, auth: Option<Extension<crate::lib::auth::AuthState>>, headers: axum::http::HeaderMap,
) -> Reply {
    let session = match (peer, auth) {
        (Some(Extension(p)), Some(Extension(a))) if cowork_origin(&p, &headers, false)
            && a.active_session(&headers).await.is_some() => Some(a.pool),
        _ => None,
    };
    let result = inspect("Failed to check copilot settings", |home| {
        let path = copilot_path(home);
        let config = read_home_config(home, &path);
        let entry = match &config {
            Ok(Some(Value::Array(entries))) => entries.iter().find(|e| e["name"] == "9Router"),
            _ => None,
        };
        let known = matches!(config, Ok(Some(Value::Array(_))) | Ok(None));
        let first = entry.map(|e| &e["models"][0]).unwrap_or(&Value::Null);
        let safe = entry.map(|e| json!([{"name": "9Router", "models": model_list(&e["models"])}]));
        Ok(json!({
            "installed": true,
            "configPath": null,
            "config": safe,
            "has9Router": known.then_some(entry.is_some()),
            "currentModel": model_id(&first["id"]),
            "currentUrl": public_url(&first["url"]),
        }))
    }).await?;
    with_selection("copilot", result, session, &headers).await
}

#[cfg(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
))]
async fn codex_profiles() -> Reply {
    inspect("Failed to read profiles", codex_profiles::list).await
}

#[cfg(not(any(
    windows,
    target_vendor = "apple",
    all(
        target_os = "linux",
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    )
)))]
async fn codex_profiles() -> Reply {
    inspect("Failed to read profiles", |home| {
        let profiles: Vec<_> = names(&home.join(".codex"), false)?
            .into_iter()
            .map(|name| json!({"name": name, "command": format!("codex -p {name}"), "model": ""}))
            .collect();
        Ok(json!({"profiles": profiles}))
    })
    .await
}

async fn hermes_profiles() -> Reply {
    inspect("Failed to list hermes profiles", |home| {
        let root = home.join(".hermes");
        let mut profiles = vec![json!({
            "name": "default", "isDefault": true, "command": "hermes", "alias": null
        })];
        if directory(&root)? {
            for name in names(&root.join("profiles"), true)? {
                profiles.push(json!({
                    "name": name, "isDefault": false, "alias": name,
                    "command": format!("hermes -p {name}")
                }));
            }
        }
        for profile in &mut profiles {
            if let Some(name) = profile["name"].as_str() {
                let mut flags = json!({});
                hermes_flags(home, name, &mut flags);
                let path = format!("{}/profile.yaml", hermes_root(name));
                let display = read_text(home, &path).ok().and_then(|text| {
                    let label = text.lines().find_map(|l| l.strip_prefix("display_name:"))?;
                    let label = scalar(label).trim();
                    const MAX_DISPLAY_CHARS: usize = 64;
                    ((1..=MAX_DISPLAY_CHARS).contains(&label.chars().count())
                        && label.chars().all(|c| {
                            c.is_alphanumeric()
                                || matches!(c, ' ' | '-' | '_' | '\u{0300}'..='\u{036f}')
                        })
                        && label
                            .split(|c: char| c == ' ' || !c.is_ascii())
                            .filter(|part| !part.is_empty())
                            .all(|part| identifier(part).is_some()))
                    .then(|| label.to_owned())
                });
                profile["displayName"] = json!(display);
                profile["dir"] = Value::Null;
                profile["model"] = flags["settings"]["model"]["default"].clone();
                profile["baseUrl"] = flags["settings"]["model"]["base_url"].clone();
                profile["has9Router"] = flags["has9Router"].take();
            }
        }
        Ok(json!({"profiles": profiles}))
    })
    .await
}
