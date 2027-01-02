use super::{
    COPILOT_CONFIG, Extension, Json, MAX_CONFIG_BYTES, OPENCLAW_CONFIG, Path, PathBuf, Peer, Reply,
    SqlitePool, StatusCode, Value, env,
    formats::{self, INVALID, string},
    json,
    store::{self, Change},
};
use super::codex_profiles;
#[cfg(test)]
use super::Router;
use crate::api::implicit_options;
use crate::lib::auth::AuthState;
use axum::{extract::Request, http::Method, routing::MethodRouter};
use std::sync::Mutex;

#[path = "codex.rs"]
mod codex;
#[path = "hermes.rs"]
mod hermes;
#[path = "managed.rs"]
pub(super) mod managed;
#[path = "omp.rs"]
mod omp;
#[path = "toml_settings.rs"]
mod toml_settings;

const CODEX_PROFILES: &str = "codex-profiles";
static WRITE: Mutex<()> = Mutex::new(());
const FAILED: &str = "Failed to save configuration";
const COWORK_UNMANAGED: &str = "Cannot remove MCP server not managed by 9Router";
const CONFIG: &str = "configPath";
const SETTINGS: &str = "settingsPath";

// HOME-relative, '/'-separated form of a path; anything outside HOME is rejected.
fn home_relative(home: &Path, path: &Path) -> formats::Result<String> {
    path.strip_prefix(home)
        .ok()
        .and_then(Path::to_str)
        .map(|p| p.replace(std::path::MAIN_SEPARATOR, "/"))
        .ok_or(INVALID)
}

// Native absolute path for responses, matching what the original route reports.
fn native(home: &Path, relative: &str) -> PathBuf {
    relative.split('/').fold(home.to_path_buf(), |p, s| p.join(s))
}

pub(super) fn settings(
    id: &'static str,
    read: MethodRouter<SqlitePool>,
) -> MethodRouter<SqlitePool> {
    const WRITABLE: &[&str] = &[
        "claude",
        "codex",
        CODEX_PROFILES,
        "cline",
        "kilo",
        "pi",
        "omp",
        "crush",
        "smelt",
        "droid",
        "opencode",
        "openclaw",
        "copilot",
        "cowork",
        "deepseek-tui",
        "grok-build",
        "hermes",
        "codewhale",
        "forge",
        "jcode",
    ];
    if !WRITABLE.contains(&id) {
        return implicit_options(read, &["get"]);
    }
    let handler = move |Extension(peer): Extension<Peer>,
                        axum::extract::State(pool): axum::extract::State<SqlitePool>,
                        auth: Option<Extension<AuthState>>,
                        request: Request| async move {
        let Some(Extension(state)) = auth else {
            return deny();
        };
        if !peer.local || peer.via_proxy || state.active_session(request.headers()).await.is_none() {
            return deny();
        }
        if id == "cowork" && !super::cowork_origin(&peer, request.headers(), true) {
            return deny();
        }
        if let Some(origin) = request.headers().get("origin") {
            let host = crate::proxy::header(request.headers(), "host");
            if host.is_none()
                || origin
                    .to_str()
                    .ok()
                    .and_then(|s| s.split_once("://"))
                    .map(|(_, a)| a)
                    != host
            {
                return deny();
            }
        }
        let mut request = request;
        request.extensions_mut().insert(state);
        apply(id, request, pool).await
    };
    let methods = read.post(handler).delete(handler);
    if id == "opencode" {
        return implicit_options(methods.patch(handler), &["get", "post", "delete", "patch"]);
    }
    implicit_options(methods, &["get", "post", "delete"])
}

#[cfg(test)]
#[tokio::test]
async fn omp_methods_match_platform_and_require_session() {
    use axum::{body::Body, http::header::ALLOW};
    use tower::ServiceExt;

    let app: Router = super::router()
        .layer(Extension(Peer::default()))
        .with_state(SqlitePool::connect_lazy("sqlite::memory:").unwrap());
    let (post_status, expected) = (StatusCode::FORBIDDEN, vec!["DELETE", "GET", "HEAD", "POST"]);

    for (method, status) in [
        (Method::DELETE, StatusCode::FORBIDDEN),
        (Method::POST, post_status),
        (Method::PATCH, StatusCode::METHOD_NOT_ALLOWED),
    ] {
        let request = Request::builder()
            .method(method.clone())
            .uri("/api/cli-tools/omp-settings")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{method}");
        if status == StatusCode::METHOD_NOT_ALLOWED {
            let mut allowed: Vec<_> = response.headers()[ALLOW]
                .to_str()
                .unwrap()
                .split(',')
                .map(str::trim)
                .collect();
            allowed.sort_unstable();
            assert_eq!(allowed, expected, "{method}");
        }
    }
}

fn deny() -> Reply {
    Err((
        StatusCode::FORBIDDEN,
        Json(json!({"error":"Local administrator session required"})),
    ))
}
fn error(id: &str, msg: &str) -> (StatusCode, Json<Value>) {
    let status = if (id == "hermes" && msg == hermes::MISSING)
        || (id == CODEX_PROFILES && msg == codex_profiles::MISSING)
    {
        StatusCode::NOT_FOUND
    } else if matches!(
        msg,
        formats::UNVERIFIED
            | formats::DESTINATION_CONFLICT
            | formats::HEADER_CONFLICT
            | COWORK_UNMANAGED
    ) {
        StatusCode::CONFLICT
    } else if msg == FAILED
        || (id == CODEX_PROFILES
            && matches!(
                msg,
                codex_profiles::SAVE_FAILED | codex_profiles::DELETE_FAILED
            ))
    {
        StatusCode::INTERNAL_SERVER_ERROR
    } else {
        StatusCode::BAD_REQUEST
    };
    let detail = if matches!(id, "pi" | "omp" | "smelt" | "crush" | "codewhale" | "forge") {
        json!({"message":msg})
    } else {
        json!(msg)
    };
    (status, Json(json!({"error":detail})))
}
fn can_keep(id: &str) -> bool {
    matches!(id, "cline" | "kilo" | "hermes" | "cowork" | "jcode" | "omp")
}

fn saved_key(home: &Path, id: &str, profile: &str) -> Option<(String, String)> {
    let pair = |base: &Value, key: &Value| Some((string(base)?.to_owned(), string(key)?.to_owned()));
    let tool = || super::TOOLS.iter().find(|t| t.id == id);
    match id {
        "hermes" => hermes::saved_key(home, profile),
        "cowork" => {
            let (_, doc) = super::cowork_config(home).ok()?;
            if !super::cowork_enabled(&doc) { return None; }
            pair(&doc["inferenceGatewayBaseUrl"], &doc["inferenceGatewayApiKey"])
        }
        "copilot" => {
            let path = home_relative(home, &super::copilot_path(home)).ok()?;
            let (_, list) = load(home, &path).ok()?;
            let mut entries = list.as_array()?.iter().filter(|e| e["name"] == "9Router");
            let entry = entries.next()?;
            let models = entry["models"].as_array()?;
            let first = &models.first()?["url"];
            if entries.next().is_some() || models.iter().any(|m| m["url"] != *first) { return None; }
            let raw = string(first)?;
            let base = raw.strip_suffix("#models.ai.azure.com").unwrap_or(raw).strip_suffix("/chat/completions")?;
            pair(&json!(base), &entry["apiKey"])
        }
        "omp" => {
            let bytes = store::load(home, tool()?.markers[1]).ok()??;
            let doc = crate::cli::show::parse_omp(std::str::from_utf8(&bytes).ok()?).ok()?;
            let p = &doc["providers"]["9router"];
            pair(&p["baseUrl"], &p["apiKey"])
        }
        "deepseek-tui" | "grok-build" | "jcode" | "codewhale" | "forge" => {
            let path = if id == "jcode" { ".jcode/config.toml" } else { tool()?.markers[0] };
            let bytes = store::load(home, path).ok()??;
            let text = std::str::from_utf8(&bytes).ok()?;
            let doc: Value = toml::from_str(text).ok()?;
            let section = match id {
                "deepseek-tui" => &doc["providers"]["openai"],
                "grok-build" => &doc["model"]["9router"],
                "jcode" => {
                    let p = &doc["providers"]["9router"];
                    return Some((string(&p["base_url"])?.to_owned(), toml_settings::saved_key(home, text, p)?));
                }
                _ => &doc["openai"],
            };
            pair(&section["base_url"], &section["api_key"])
        }
        _ => {
            let doc = super::tool_config(tool()?, home).ok()??;
            let p = &doc["providers"]["9router"];
            match id {
                "cline" => {
                    if doc["actModeApiProvider"] != "openai" || doc["planModeApiProvider"] != "openai" { return None; }
                    let (_, aux) = load(home, ".cline/data/secrets.json").ok()?;
                    pair(&doc["openAiBaseUrl"], &aux["openAiApiKey"])
                }
                "kilo" => {
                    let (_, aux) = load(home, ".config/Code/User/settings.json").ok()?;
                    formats::verify_kilo(&doc, &aux, None).ok()?;
                    let entry = &doc["openai-compatible"];
                    pair(&entry["baseUrl"], &entry["apiKey"])
                }
                "claude" => pair(&doc["env"]["ANTHROPIC_BASE_URL"], &doc["env"]["ANTHROPIC_AUTH_TOKEN"]),
                "opencode" => {
                    let opts = &doc["provider"]["9router"]["options"];
                    pair(&opts["baseURL"], &opts["apiKey"])
                }
                "droid" => {
                    let mut models = doc["customModels"].as_array()?.iter().filter(|m| super::droid_model_id(m).is_some());
                    let first = models.next()?;
                    if models.any(|m| m["baseUrl"] != first["baseUrl"] || m["apiKey"] != first["apiKey"]) { return None; }
                    pair(&first["baseUrl"], &first["apiKey"])
                }
                "openclaw" => {
                    let p = &doc["models"]["providers"]["9router"];
                    pair(&p["baseUrl"], &p["apiKey"])
                }
                "pi" => pair(&p["baseUrl"], &p["apiKey"]),
                "crush" => pair(&p["base_url"], &p["api_key"]),
                "smelt" => pair(&doc["baseUrl"], &doc["apiKey"]),
                _ => None,
            }
        }
    }
}

fn key_endpoint(raw: &str) -> Option<String> {
    if raw.ends_with("//") { return None; }
    let url = super::yaml_endpoint(raw)?;
    if url != raw.trim_end_matches('/') { return None; }
    Some(formats::versioned(&url))
}

pub(super) async fn selection_status(id: &'static str, mut data: Value, pool: &SqlitePool) -> Reply {
    let profile = data["profile"]["name"].as_str().unwrap_or("default").to_owned();
    let fail = || error(id, FAILED);
    let saved = tokio::task::spawn_blocking(move || {
        let _guard = WRITE.lock().ok()?;
        let home = env::home_dir().filter(|p| p.is_absolute())?;
        saved_key(&home, id, &profile)
    }).await.map_err(|_| fail())?;
    data["configuredKey"] = Value::Null;
    if let Some((base, secret)) = saved
        && !matches!(secret.as_str(), "sk_9router" | "your_api_key" | "")
    {
        let reference = managed::known_key(pool, &secret).await.map_err(|_| fail())?;
        let endpoint = key_endpoint(&base);
        let keep = reference.is_none() && can_keep(id) && endpoint.is_some();
        data["configuredKey"] = json!({"id":reference,"masked":"••••","endpoint":endpoint,"canKeep":keep});
    }
    Ok(Json(data))
}

async fn apply(id: &'static str, request: Request, pool: SqlitePool) -> Reply {
    let auth = request.extensions().get::<AuthState>().cloned();
    let same_origin = crate::api::keys::same_origin(request.headers());
    let request_host = request.extensions().get::<Peer>().is_some_and(|p| super::cowork_origin(p, request.headers(), true));
    let listener = request.extensions().get::<crate::api::BoundAddress>().copied();
    let reset = request.method() == Method::DELETE;
    let patch = request.method() == Method::PATCH;
    let target = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "model")
        .map(|(_, v)| v.into_owned());
    if reset
        && id == "opencode"
        && target
            .as_deref()
            .is_some_and(|id| id.trim().is_empty() || id.chars().any(char::is_control))
    {
        return Err(error(id, "Invalid model"));
    }
    let approval = match (id, reset) {
        ("cowork", false) => Some("cowork:apply"),
        ("cowork", true) => Some("cowork:reset"),
        ("codex", true) => Some("codex:reset"),
        _ => None,
    };
    // Older dashboard cards send no confirmation field; require an exact operator grant instead.
    let dashboard_approved = approval.is_some_and(|action| {
        let headers = request.headers();
        let Some(peer) = request.extensions().get::<crate::proxy::Peer>() else { return false };
        let Some(origin) = crate::proxy::header(headers, "origin") else { return false };
        let Some(referer) = crate::proxy::header(headers, "referer") else { return false };
        same_origin && super::cowork_origin(peer, headers, true)
            && peer.socket.is_some_and(|ip| ip.is_loopback())
            && request.uri().query().is_none()
            && ["referer", "cookie", "sec-fetch-site"].iter().all(|h| headers.get_all(*h).iter().count() == 1)
            && crate::proxy::header(headers, "sec-fetch-site") == Some("same-origin")
            && referer.split(['?', '#']).next().is_some_and(|path| {
                path.trim_end_matches('/') == format!("{origin}/dashboard/cli-tools/{id}")
            })
            && (reset || (headers.get_all("content-type").iter().count() == 1
                && crate::proxy::header(headers, "content-type") == Some("application/json")))
            && env::var("ROUTER9_CONFIRMED_CLI_ACTIONS").ok()
                .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
                .is_some_and(|actions| actions.iter().any(|v| v == action))
    });
    let query = (id == "hermes").then(|| request.uri().query().unwrap_or_default().to_owned());
    let mut b: Value = if reset && !matches!(id, "hermes" | "cowork" | "codex" | CODEX_PROFILES) {
        json!({})
    } else {
        let raw = axum::body::to_bytes(request.into_body(), MAX_CONFIG_BYTES as usize)
            .await
            .map_err(|_| error(id, "Invalid JSON body"))?;
        if reset && raw.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&raw).map_err(|_| error(id, "Invalid JSON body"))?
        }
    };
    if !b.is_object()
        || b.get("apiKey")
            .is_some_and(|k| !k.is_null() && k != "" && string(k).is_none())
    {
        return Err(error(id, "Invalid JSON body"));
    }
    if approval.is_some() && b["confirm"] != true
        && (!dashboard_approved || b.get("confirm").is_some() || (reset && b != json!({})))
    {
        return Err(error(id, "Explicit confirmation required"));
    }
    if let Some(query) = query {
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if matches!(key.as_ref(), "profile" | "applyToAll") && b[key.as_ref()].is_null() {
                b[key.as_ref()] = json!(value);
            }
        }
    }
    if id == "cowork" {
        b.as_object_mut().ok_or_else(|| error(id, INVALID))?.remove("_localBridge");
        if !reset && b.get("localPlugins").is_some_and(|v| v != &json!([])) {
            if b["localPlugins"] != json!(["browsermcp"]) || !same_origin { return deny(); }
            let addr = listener.ok_or_else(|| error(id, INVALID))?.0;
            let auth = auth.as_ref().ok_or_else(|| error(id, INVALID))?;
            if !addr.ip().is_loopback() || addr.port() == 0 || !super::browser_bridge_available() { return deny(); }
            b["_localBridge"] = json!({"name":"browsermcp", "transport":"sse",
                "url":format!("http://{addr}/api/mcp/browsermcp/sse"),
                "headers":{"x-9r-browser-bridge":auth.browser_bridge_token()}});
        }
    }
    let models_only = id == "codex" && codex::models_only(&b).map_err(|e| error(id, e))?;
    let mut retained = None;
    if let Some(keep) = b.get("keepConfiguredKey") {
        if !same_origin || !can_keep(id) || reset || patch || keep != true || b.get("apiKeyId").is_some()
            || b.get("apiKey").is_some() || b.get("applyToAll").is_some()
            || !request_host
        {
            return deny();
        }
        let profile = b["profile"].as_str().map(str::trim).filter(|v| !v.is_empty()).unwrap_or("default").to_owned();
        let target = formats::endpoint(&b["baseUrl"]).map_err(|e| error(id, e))?;
        let conflict = || error(id, formats::DESTINATION_CONFLICT);
        let name = profile.clone();
        let (base, secret) = tokio::task::spawn_blocking(move || {
            let _guard = WRITE.lock().ok()?;
            let home = env::home_dir().filter(|p| p.is_absolute())?;
            saved_key(&home, id, &name)
        }).await.map_err(|_| error(id, FAILED))?.ok_or_else(conflict)?;
        if key_endpoint(&base).ok_or_else(conflict)? != key_endpoint(target).ok_or_else(conflict)?
            || matches!(secret.as_str(), "sk_9router" | "your_api_key" | "")
            || managed::known_key(&pool, &secret).await.map_err(|_| error(id, FAILED))?.is_some()
        {
            return Err(conflict());
        }
        b["apiKey"] = json!(secret);
        retained = Some((profile, (base, secret)));
    }
    if let Some(reference) = b.get("apiKeyId") {
        if !same_origin {
            return deny();
        }
        if reset || patch || models_only || id == CODEX_PROFILES || b.get("apiKey").is_some()
            || (id == "claude" && (!b["env"].is_object() || b["env"].get("ANTHROPIC_AUTH_TOKEN").is_some()))
        {
            return Err(error(id, "Invalid API key selection"));
        }
        let key_id = string(reference).ok_or_else(|| error(id, "Invalid API key selection"))?;
        let secret = crate::api::keys::cli_key(&pool, key_id)
            .await
            .map_err(|_| error(id, FAILED))?
            .ok_or_else(|| error(id, "API key unavailable. Reload and select an active key."))?;
        b.as_object_mut().ok_or_else(|| error(id, INVALID))?.remove("apiKeyId");
        if id == "claude" {
            b["env"]["ANTHROPIC_AUTH_TOKEN"] = Value::String(secret);
        } else {
            b["apiKey"] = Value::String(secret);
        }
    }
    if !reset && !patch && !models_only && !matches!(id, "claude" | CODEX_PROFILES) {
        let missing = match id {
            "cline" | "kilo" | "codex" => "baseUrl, apiKey and model are required",
            "opencode" | "droid" => "baseUrl and at least one model are required",
            "copilot" => "baseUrl and models are required",
            "cowork" | "jcode" => "baseUrl and apiKey are required",
            "hermes" | "openclaw" | "deepseek-tui" | "grok-build" => "baseUrl and model are required",
            _ => "baseUrl is required",
        };
        if string(&b["baseUrl"]).is_none()
            || (matches!(id, "jcode" | "codex") && string(&b["apiKey"]).is_none())
            || (id == "codex" && string(&b["model"]).is_none())
            || (matches!(id, "openclaw" | "deepseek-tui" | "grok-build") && string(&b["model"]).is_none())
        {
            return Err(error(id, missing));
        }
        formats::endpoint(&b["baseUrl"]).map_err(|e| error(id, e))?;
        if matches!(
            id,
            "pi" | "omp"
                | "crush"
                | "smelt"
                | "opencode"
                | "copilot"
                | "deepseek-tui"
                | "grok-build"
                | "codewhale"
                | "forge"
        ) && string(&b["apiKey"]).is_none_or(|v| v.trim() == "sk_9router")
        {
            // BoundPort alone cannot prove which loopback address serves this gateway.
            return Err(error(id, "An explicit apiKey is required"));
        }
    }
    tokio::task::spawn_blocking(move || {
        let _guard = WRITE.lock().map_err(|_| FAILED)?;
        let home = env::home_dir().filter(|p| p.is_absolute()).ok_or(FAILED)?;
        if let Some((profile, expected)) = retained
            && saved_key(&home, id, &profile).as_ref() != Some(&expected)
        {
            return Err(formats::DESTINATION_CONFLICT);
        }
        if id == "hermes" {
            return hermes::save(&home, &b, reset, listener.ok_or(INVALID)?.0);
        }
        // The serving socket identifies this gateway for legacy Cline adoption.
        let cline_listener = if id == "cline" {
            listener.map(|bound| crate::cli::dashboard_address(bound.0))
        } else {
            None
        };
        save(&home, id, &b, reset, patch, target.as_deref(), "", cline_listener)
    })
    .await
    .map_err(|_| error(id, FAILED))?
    .map(Json)
    .map_err(|e| error(id, e))
}

fn load(home: &Path, path: &str) -> formats::Result<(Option<Vec<u8>>, Value)> {
    let bytes = store::load(home, path).map_err(|_| FAILED)?;
    let array = path.ends_with(COPILOT_CONFIG);
    let Some(raw) = &bytes else {
        return Ok((None, if array { json!([]) } else { json!({}) }));
    };
    let mut data = raw.clone();
    if array
        || matches!(path, OPENCLAW_CONFIG | super::OPENCODE_CONFIG)
        || matches!(path, ".cline/data/globalState.json" | ".cline/data/secrets.json")
        || path.contains("/configLibrary/")
        || path.ends_with("/claude_desktop_config.json")
    {
        super::clear_trailing_commas(&mut data);
    }
    let v: Value = serde_json::from_slice(&data).map_err(|_| INVALID)?;
    if !(if array { v.is_array() } else { v.is_object() }) {
        return Err(INVALID);
    }
    Ok((bytes, v))
}
fn prepare(
    path: &str,
    before: Option<Vec<u8>>,
    doc: &Value,
    delete: bool,
) -> formats::Result<Change> {
    let after = if delete {
        None
    } else {
        let bytes = serde_json::to_vec_pretty(doc).map_err(|_| INVALID)?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(INVALID);
        }
        Some(bytes)
    };
    Ok(Change { path: path.into(), before, after })
}
fn stage(
    changes: &mut Vec<Change>,
    path: &str,
    before: Option<Vec<u8>>,
    doc: &Value,
    delete: bool,
) -> formats::Result<()> {
    let change = prepare(path, before, doc, delete)?;
    if change.before != change.after {
        changes.push(change);
    }
    Ok(())
}
fn stage_openclaw_agents(
    changes: &mut Vec<Change>, home: &Path, doc: &Value, b: &Value,
) -> formats::Result<()> {
    const MAX_AGENT_FILES: usize = 128;
    const MAX_BATCH_BYTES: usize = 16 * MAX_CONFIG_BYTES as usize;
    let mut paths = std::collections::HashSet::new();
    let mut budget = MAX_BATCH_BYTES;
    for agent in doc["agents"]["list"].as_array().into_iter().flatten() {
        if agent["agentDir"].is_null() || agent["agentDir"] == "" {
            continue;
        }
        let dir = super::openclaw_agent_dir(home, agent).ok_or(INVALID)?;
        let path = home_relative(home, &dir.join("models.json"))?;
        if !paths.insert(path.to_ascii_lowercase()) || paths.len() > MAX_AGENT_FILES {
            return Err(INVALID);
        }
        let (before, mut models) = load(home, &path)?;
        let original = models.clone();
        formats::openclaw_agent(&mut models, b, agent)?;
        if original != models {
            let change = prepare(&path, before, &models, false)?;
            for bytes in [&change.before, &change.after].into_iter().flatten() {
                budget = budget.checked_sub(bytes.len()).ok_or(INVALID)?;
            }
            changes.push(change);
        }
    }
    Ok(())
}

fn commit_openclaw(home: &Path, changes: Vec<Change>) -> formats::Result<()> {
    let mut batch = Vec::new();
    for change in changes {
        if let Some(original) = &change.before {
            let path = format!("{}.9router.bak", change.path);
            let before = store::load(home, &path).map_err(|_| FAILED)?;
            batch.push(Change { path, before, after: Some(original.clone()) });
        }
        batch.push(change);
    }
    store::commit(home, batch).map_err(|_| FAILED)
}

fn save(
    home: &Path,
    id: &str,
    b: &Value,
    reset: bool,
    patch: bool,
    target: Option<&str>,
    fallback: &str,
    cline_listener: Option<std::net::SocketAddr>,
) -> formats::Result<Value> {
    match id {
        CODEX_PROFILES => return codex_profiles::save(home, b, reset),
        "omp" => return omp::save(home, b, reset, fallback),
        _ => {}
    }
    if id == "codex" {
        return codex::save(home, b, reset);
    }
    if matches!(id, "codewhale" | "forge" | "jcode") {
        return toml_settings::save(home, id, b, reset, fallback);
    }
    if matches!(id, "deepseek-tui" | "grok-build") {
        return save_text(home, id, b, reset, fallback);
    }
    if id == "cowork" {
        return cowork(home, b, reset);
    }
    let copilot;
    let crush_path;
    let (path, field, side) = match id {
        "claude" => (".claude/settings.json", SETTINGS, Some(".claude.json")),
        "cline" => (
            ".cline/data/globalState.json",
            "globalStatePath",
            Some(".cline/data/secrets.json"),
        ),
        "kilo" => (
            ".local/share/kilo/auth.json",
            "authPath",
            Some(".config/Code/User/settings.json"),
        ),
        "pi" => {
            let primary = ".pi/agent/models.json";
            let legacy = ".pi/models.json";
            let use_legacy = store::load(home, primary).map_err(|_| FAILED)?.is_none()
                && store::load(home, legacy).map_err(|_| FAILED)?.is_some();
            (if use_legacy { legacy } else { primary }, CONFIG, None)
        }
        "crush" => {
            let root = super::location("XDG_CONFIG_HOME", home.join(".config"));
            crush_path = home_relative(home, &root.join("crush/crush.json"))?;
            (crush_path.as_str(), CONFIG, None)
        }
        "smelt" => (".smelt/config.json", CONFIG, None),
        "droid" => (".factory/settings.json", SETTINGS, None),
        "opencode" => (super::OPENCODE_CONFIG, CONFIG, None),
        "openclaw" => (OPENCLAW_CONFIG, SETTINGS, None),
        "copilot" => {
            copilot = home_relative(home, &super::copilot_path(home))?;
            (copilot.as_str(), CONFIG, None)
        }
        _ => return Err(INVALID),
    };
    let (before, mut doc) = load(home, path)?;
    // Without the main settings file, leave any companion file untouched.
    if before.is_none() && (reset || patch) {
        let msg = if patch {
            "No config file found"
        } else if field == CONFIG {
            "No config file to reset"
        } else {
            "No settings file to reset"
        };
        return Ok(json!({"success":true,"message":msg}));
    }
    let (previous, mut aux) = if let Some(side) = side {
        load(home, side)?
    } else {
        (None, json!({}))
    };
    let initial = (reset || patch || id == "cline").then(|| doc.clone());
    let original = aux.clone();
    // Adopt an unmarked legacy Cline file only on proof of ownership (see adopt_cline).
    if let Some(addr) = cline_listener {
        formats::adopt_cline(&mut doc, &mut aux, b, reset, addr)?;
    }
    let msg = formats::update(id, &mut doc, &mut aux, b, reset, patch, target, fallback)?;
    if id == "cline" {
        let paired = |path: &str, before: Option<Vec<u8>>, value: &Value, changed: bool| {
            if changed {
                prepare(path, before, value, false)
            } else {
                Ok(Change { path: path.into(), after: before.clone(), before })
            }
        };
        let state = paired(path, before, &doc, initial.as_ref() != Some(&doc))?;
        let secrets = paired(side.ok_or(INVALID)?, previous, &aux, original != aux)?;
        // Publish the destination first on apply; remove the key first on reset.
        let pair = if reset { [secrets, state] } else { [state, secrets] };
        store::commit_pair(home, pair).map_err(|_| FAILED)?;
    } else {
        let mut changes = Vec::new();
        if id == "openclaw" && !reset {
            stage_openclaw_agents(&mut changes, home, &doc, b)?;
        }
        if let Some(side) = side.filter(|_| original != aux) {
            stage(&mut changes, side, previous, &aux, false)?;
        }
        if initial.as_ref() != Some(&doc) {
            stage(
                &mut changes,
                path,
                before,
                &doc,
                id == "smelt" && reset && doc == json!({}),
            )?;
        }
        if id == "openclaw" {
            commit_openclaw(home, changes)?;
        } else {
            store::commit(home, changes).map_err(|_| FAILED)?;
        }
    }
    let mut result = json!({"success":true,"message":msg});
    if !reset && !patch && !matches!(id, "claude" | "cline" | "kilo") {
        result[field] = json!(native(home, path));
    }
    Ok(result)
}

fn cowork_servers(b: &Value) -> formats::Result<Vec<Value>> {
    let defaults = super::cowork_defaults();
    let empty = json!([]);
    let mut servers = Vec::new();
    let mut names = std::collections::HashSet::new();
    for (custom, plugins) in [
        (false, b.get("plugins").unwrap_or(&defaults)),
        (true, b.get("customPlugins").unwrap_or(&empty)),
    ] {
        for plugin in plugins.as_array().ok_or(INVALID)? {
            let name = string(&plugin["name"]).ok_or(INVALID)?;
            if !super::valid_cowork_plugin_name(name) {
                return Err(INVALID);
            }
            if !names.insert(name) {
                return Err("Cowork plugin names must be unique across plugins and customPlugins");
            }
            let raw = formats::endpoint(&plugin["url"])?;
            let url = url::Url::parse(raw).map_err(|_| INVALID)?;
            let host = url.host_str().ok_or(INVALID)?.trim_end_matches('.');
            if url.scheme() != "https"
                || !host.contains('.')
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || url.domain().is_none()
            {
                return Err(INVALID);
            }
            let default = if custom || url.path().split('/').any(|s| s.eq_ignore_ascii_case("sse"))
            {
                "sse"
            } else {
                "http"
            };
            let transport = plugin["transport"].as_str().unwrap_or(default);
            if !matches!(transport, "sse" | "http") {
                return Err(INVALID);
            }
            let mut entry = json!({"name":name,"url":raw,"transport":transport});
            if custom {
                entry["custom"] = json!(true);
            } else {
                if plugin["oauth"] == true {
                    entry["oauth"] = json!(true);
                }
                let is_default = defaults.as_array().into_iter().flatten()
                    .any(|p| p["name"] == name && p["url"] == raw);
                if !is_default && let Some(tools) = plugin["toolNames"].as_array() {
                    let prefix = format!("{name}-");
                    entry[super::COWORK_TOOL_METADATA] = Value::Array(
                        super::cowork_tool_names(&prefix, tools.iter().filter_map(Value::as_str)),
                    );
                }
            }
            servers.push(entry);
        }
    }
    if b.get("localPlugins").is_some_and(|v| v != &json!([])) {
        if b["localPlugins"] != json!(["browsermcp"]) || !b["_localBridge"].is_object() { return Err(INVALID); }
        servers.push(b["_localBridge"].clone());
    }
    Ok(servers)
}

// Mirrors the GET projection: only entries the dashboard lists may be deselected.
fn cowork_visible(server: &Value) -> bool {
    let Some(name) = server["name"].as_str().filter(|name| super::valid_id(name)) else {
        return false;
    };
    let Some(url) = server["url"].as_str().and_then(super::cowork_public_url) else {
        return false;
    };
    super::cowork_browser_preset(name, url) || !super::cowork_local_bridge(name, url)
}

const COWORK_FIELDS: [&str; 5] = [
    "inferenceProvider",
    "inferenceGatewayBaseUrl",
    "inferenceGatewayApiKey",
    "inferenceModels",
    "managedMcpServers",
];

fn cowork(home: &Path, b: &Value, reset: bool) -> formats::Result<Value> {
    // Serialize the whole Cowork update across Unix processes; Windows relies on sharing handles.
    #[cfg(unix)]
    let _guard = store::lock_home(home).map_err(|_| FAILED)?;
    let roots = super::desktop_roots(home);
    let primary = home_relative(home, &roots[0])?;
    // The last candidate is the 1p desktop root (Roaming on Windows).
    let legacy = home_relative(home, roots.last().ok_or(INVALID)?)?;
    let library = format!("{primary}/configLibrary");
    let meta_path = format!("{library}/_meta.json");
    let (before_meta, mut meta) = load(home, &meta_path)?;
    let mut source = library.clone();
    if before_meta.is_none() && !super::cowork_directory(home, &home.join(&library)).map_err(|_| FAILED)? {
        for root in roots.iter().skip(1) {
            let candidate = format!("{}/configLibrary", home_relative(home, root)?);
            let (bytes, data) = load(home, &format!("{candidate}/_meta.json"))?;
            if bytes.is_some() || super::cowork_directory(home, &home.join(&candidate)).map_err(|_| FAILED)? {
                source = candidate;
                meta = data;
                break;
            }
        }
    }
    let create_meta = meta["appliedId"].is_null();
    if create_meta {
        if reset {
            return Ok(json!({"success":true,"message":"No active config to reset"}));
        }
        if meta != json!({}) {
            return Err(INVALID);
        }
        let id = uuid::Uuid::new_v4().to_string();
        meta = json!({"appliedId":id,"entries":[{"id":id,"name":"Default"}]});
    }
    let id = string(&meta["appliedId"]).ok_or(INVALID)?;
    if !super::valid_id(id) || id.eq_ignore_ascii_case("_meta") {
        return Err(INVALID);
    }
    let dest = if reset { &source } else { &library };
    let path = format!("{dest}/{id}.json");
    let (before, mut doc) = load(home, &path)?;

    let backup_path = format!("{path}.9router.bak");
    let (backup, mut original) = load(home, &backup_path)?;
    let mut changes = Vec::new();
    if before.is_none() && source != library && !reset {
        doc = load(home, &format!("{source}/{id}.json"))?.1;
    }
    let mut retained = match doc.get("managedMcpServers") {
        None => Vec::new(),
        Some(v) => v.as_array().ok_or(INVALID)?.clone(),
    };
    // Only remove entries that still match the last write, including their security settings.
    if let Some(previous) = original.get("appliedServers") {
        for server in previous.as_array().ok_or(INVALID)? {
            if let Some(index) = retained.iter().position(|entry| entry == server) {
                retained.remove(index);
            }
        }
    } else if backup.is_some() {
        // Older snapshots have no ownership record. Do not guess which entries to discard.
        for server in original["managedMcpServers"].as_array().into_iter().flatten() {
            if !retained.contains(server) {
                if retained.iter().any(|entry| entry["name"] == server["name"]) {
                    return Err(formats::DESTINATION_CONFLICT);
                }
                retained.push(server.clone());
            }
        }
    }
    if reset {
        if before.is_none() {
            return Ok(json!({"success":true,"message":"Cowork config reset"}));
        }
        if backup.is_none() {
            // Config created outside this backup flow: never claim a reset without ownership proof.
            let ours = doc["inferenceProvider"] == "gateway"
                || ["inferenceGatewayBaseUrl", "inferenceGatewayApiKey"]
                    .iter()
                    .any(|key| doc.get(*key).is_some_and(|value| !value.is_null() && value != ""));
            return if ours {
                Err(formats::UNVERIFIED)
            } else {
                Ok(json!({"success":true,"message":"Cowork config reset"}))
            };
        }
        if doc["inferenceProvider"] != "gateway" {
            return Err(formats::UNVERIFIED);
        }
        let fields = formats::object(&mut doc)?;
        let saved = formats::object(&mut original)?;
        for key in COWORK_FIELDS {
            if key == "managedMcpServers" && !retained.is_empty() {
                fields.insert(key.into(), Value::Array(std::mem::take(&mut retained)));
            } else if let Some(value) = saved.shift_remove(key) {
                fields.insert(key.into(), value);
            } else {
                fields.shift_remove(key);
            }
        }
        // Restoring a pre-existing gateway config would leave Cowork active after reset.
        if super::cowork_enabled(&doc) {
            return Err(formats::UNVERIFIED);
        }
        stage(&mut changes, &path, before, &doc, false)?;
        stage(&mut changes, &backup_path, backup, &original, true)?;
        store::commit(home, changes).map_err(|_| FAILED)?;
        return Ok(json!({"success":true,"message":"Cowork config reset"}));
    }
    let key = string(&b["apiKey"]).ok_or("baseUrl and apiKey are required")?;
    let models: Vec<_> = b["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(string)
        .map(|name| json!({"name":name}))
        .collect();
    if models.is_empty() {
        return Err("At least one model is required");
    }
    let requested = cowork_servers(b)?;
    let selected: std::collections::HashSet<String> = requested
        .iter()
        .filter_map(|server| server["name"].as_str().map(str::to_owned))
        .collect();
    // Unowned entries are never removed; refuse instead of reporting a no-op removal as success.
    for server in &retained {
        if cowork_visible(server)
            && !server["name"]
                .as_str()
                .is_some_and(|name| selected.contains(name))
        {
            return Err(COWORK_UNMANAGED);
        }
    }
    let mut added = Vec::new();
    for server in requested {
        let mut matches = retained.iter_mut().filter(|entry| entry["name"] == server["name"]);
        if let Some(existing) = matches.next() {
            if server["name"] == "browsermcp" || matches.next().is_some()
                || existing["url"] != server["url"]
                || existing["transport"] != server["transport"]
                || ["custom", "oauth"].into_iter().any(|flag| {
                    let disabled = Value::Bool(false);
                    existing.get(flag).unwrap_or(&disabled) != server.get(flag).unwrap_or(&disabled)
                })
            {
                return Err(formats::DESTINATION_CONFLICT);
            }
            // Persist changed display tool names without touching the rest of an unowned entry.
            if server["custom"] != true {
                match server.get(super::COWORK_TOOL_METADATA) {
                    Some(tools) => existing[super::COWORK_TOOL_METADATA] = tools.clone(),
                    None => {
                        if let Some(entry) = existing.as_object_mut() {
                            entry.shift_remove(super::COWORK_TOOL_METADATA);
                        }
                    }
                }
            }
            continue;
        }
        added.push(server);
    }
    let desktop_path = format!("{legacy}/claude_desktop_config.json");
    let (desktop_before, mut desktop) = load(home, &desktop_path)?;
    let bootstrapped = desktop["deploymentMode"] != "3p";
    if backup.is_none() {
        for key in COWORK_FIELDS {
            if let Some(value) = doc.get(key) {
                original[key] = value.clone();
            }
        }
    } else if before.is_none() || doc["inferenceProvider"] != "gateway" {
        return Err(INVALID);
    }
    original["appliedServers"] = json!(added);
    stage(&mut changes, &backup_path, backup, &original, false)?;
    let mut servers = retained;
    servers.extend(added);
    doc["inferenceProvider"] = json!("gateway");
    doc["inferenceGatewayBaseUrl"] = b["baseUrl"].clone();
    doc["inferenceGatewayApiKey"] = json!(key);
    doc["inferenceModels"] = Value::Array(models);
    if servers.is_empty() {
        formats::object(&mut doc)?.shift_remove("managedMcpServers");
    } else {
        let (_, cfg) = load(home, &format!("{primary}/config.json"))?;
        let skip = &cfg["operonSkipMcpApprovals"];
        if !skip.is_null() && !skip.as_object().is_some_and(|m| m.is_empty()) {
            return Err("Existing MCP approval overrides must be removed first");
        }
        doc["managedMcpServers"] = Value::Array(servers);
    }
    stage(&mut changes, &path, before, &doc, false)?;
    if create_meta || before_meta.is_none() {
        stage(&mut changes, &meta_path, before_meta, &meta, false)?;
    }
    if bootstrapped {
        desktop["deploymentMode"] = json!("3p");
        stage(&mut changes, &desktop_path, desktop_before, &desktop, false)?;
    }
    store::commit(home, changes).map_err(|_| FAILED)?;
    let message = if bootstrapped {
        "Cowork enabled (3p mode set). Quit & reopen Claude Desktop."
    } else {
        "Cowork settings applied. Quit & reopen Claude Desktop."
    };
    Ok(json!({
        "success":true,"bootstrapped":bootstrapped,"message":message,
        "configPath":native(home, &path),"skipApprovals":{"written":0},
        "localMcp":{"applied":b.get("localPlugins").cloned().unwrap_or_else(|| json!([])),"via":"3p-sse-bridge"}
    }))
}

const OPENAI: &str = "providers.openai";
const UNSET: &str = "__9router_unset__";
const ROUTED: &str = "Routed via 9Router gateway";
const DEEP_MARK: &str = "# 9router-managed-openai";

// Restrict edits to unambiguous single-line TOML and keep unrelated lines verbatim.
struct TextConfig {
    lines: Vec<String>,
    eol: &'static str,
}

fn bare(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

impl TextConfig {
    fn parse(raw: &str) -> formats::Result<Self> {
        use std::collections::HashSet;
        let mut tables = HashSet::new();
        let mut keys = HashSet::new();
        let mut table = "";
        for line in raw.lines() {
            let text = line.trim_matches([' ', '\t']);
            if text.is_empty() || text.starts_with('#') {
                continue;
            }
            if let Some(header) = text.strip_prefix('[') {
                table = header.strip_suffix(']').ok_or(INVALID)?;
                if !table.split('.').all(bare) || !tables.insert(table) {
                    return Err(INVALID);
                }
                continue;
            }
            let (k, v) = text.split_once('=').ok_or(INVALID)?;
            let k = k.trim();
            let v = v.trim();
            if !bare(k)
                || !keys.insert((table, k))
                || v.is_empty()
                || v.contains("\"\"\"")
                || v.contains("'''")
                || v.starts_with('[')
            {
                return Err(INVALID);
            }
        }
        for (table, key) in keys {
            let path = if table.is_empty() {
                key.to_owned()
            } else {
                format!("{table}.{key}")
            };
            if tables.contains(path.as_str())
                || matches!(path.as_str(), "model" | "providers" | "subagents")
                    && tables.iter().any(|t| t.starts_with(&format!("{path}.")))
            {
                return Err(INVALID);
            }
        }
        Ok(Self {
            lines: raw.split_inclusive('\n').map(String::from).collect(),
            eol: if raw.contains("\r\n") { "\r\n" } else { "\n" },
        })
    }

    fn section(&self, name: &str) -> Option<std::ops::Range<usize>> {
        let start = if name.is_empty() {
            0
        } else {
            let header = format!("[{name}]");
            self.lines.iter().position(|l| l.trim() == header)? + 1
        };
        let end = (start..self.lines.len())
            .find(|&i| self.lines[i].trim_start().starts_with('['))
            .unwrap_or(self.lines.len());
        Some(start..end)
    }

    fn field(&self, table: &str, key: &str) -> Option<usize> {
        self.section(table)?.find(|&i| {
            self.lines[i]
                .split_once('=')
                .is_some_and(|(k, _)| k.trim() == key)
        })
    }

    fn get(&self, table: &str, key: &str) -> formats::Result<Option<String>> {
        self.field(table, key)
            .map(|i| {
                let (_, v) = self.lines[i].split_once('=').ok_or(INVALID)?;
                serde_json::from_str(v.trim()).map_err(|_| INVALID)
            })
            .transpose()
    }

    fn insert(&mut self, at: usize, line: &str) {
        if at > 0 && !self.lines[at - 1].ends_with('\n') {
            self.lines[at - 1].push_str(self.eol);
        }
        self.lines.insert(at, format!("{line}{}", self.eol));
    }

    fn set(&mut self, table: &str, key: &str, value: Option<Value>) -> formats::Result<()> {
        let current = self.field(table, key);
        let Some(value) = value else {
            if let Some(i) = current {
                self.lines.remove(i);
            }
            return Ok(());
        };
        if value
            .as_str()
            .is_some_and(|s| s.chars().any(char::is_control))
        {
            return Err(INVALID);
        }
        let line = format!("{key} = {value}");
        if let Some(i) = current {
            self.lines[i] = format!("{line}{}", self.eol);
        } else if let Some(range) = self.section(table) {
            self.insert(range.end, &line);
        } else {
            self.insert(self.lines.len(), "");
            self.insert(self.lines.len(), &format!("[{table}]"));
            self.insert(self.lines.len(), &line);
        }
        Ok(())
    }

    fn prune(&mut self, table: &str) {
        if let Some(range) = self.section(table) {
            if self.lines[range.clone()]
                .iter()
                .all(|s| s.trim().is_empty())
            {
                self.lines.drain(range.start - 1..range.end);
            }
        }
    }

    fn deepseek(&mut self, model: Option<&str>, url: &str, key: &str) -> formats::Result<()> {
        let provider = self.get("", "provider")?;
        let marker = self.lines.iter().position(|l| l.trim() == DEEP_MARK);
        let existing = ["base_url", "model", "api_key"]
            .iter()
            .any(|k| self.field(OPENAI, k).is_some());
        if existing {
            let base = self.get(OPENAI, "base_url")?.ok_or(INVALID)?;
            if marker.is_none() && !formats::managed_endpoint(&json!(base)) {
                return Err(INVALID);
            }
            self.get(OPENAI, "model")?;
            self.get(OPENAI, "api_key")?;
        }
        if let Some(model) = model {
            if !matches!(provider.as_deref(), None | Some("deepseek" | "openai")) {
                return Err(INVALID);
            }
            self.set("", "provider", Some(json!("openai")))?;
            if marker.is_none() && !formats::managed_endpoint(&json!(url)) {
                self.insert(0, DEEP_MARK);
            }
            for (k, v) in [("base_url", url), ("api_key", key), ("model", model)] {
                self.set(OPENAI, k, Some(json!(v)))?;
            }
        } else if existing && provider.as_deref() == Some("openai") {
            if let Some(i) = marker {
                self.lines.remove(i);
            }
            for k in ["base_url", "api_key", "model"] {
                self.set(OPENAI, k, None)?;
            }
            self.prune(OPENAI);
            self.set("", "provider", Some(json!("deepseek")))?;
        }
        Ok(())
    }

    fn grok_slot(
        &mut self,
        kind: Option<&str>,
        model: Option<&str>,
        window: &Value,
        url: &str,
        key: &str,
    ) -> formats::Result<()> {
        let (table, field, slot, name, tag) = match kind {
            Some(t) => (
                "subagents.models",
                t,
                format!("9router-{t}"),
                format!("9Router {t}"),
                format!("subagent-{t}"),
            ),
            None => (
                "models",
                "default",
                "9router".into(),
                "9Router".into(),
                "default".into(),
            ),
        };
        let section = format!("model.{slot}");
        let fields = [
            "model",
            "base_url",
            "name",
            "description",
            "api_backend",
            "api_key",
            "context_window",
        ];
        let managed = fields.iter().any(|k| self.field(&section, k).is_some());
        if managed {
            if self.get(&section, "description")?.as_deref() != Some(ROUTED)
                || self.get(&section, "name")?.as_deref() != Some(name.as_str())
            {
                return Err(INVALID);
            }
            for k in fields {
                if k == "context_window" {
                    if let Some(i) = self.field(&section, k) {
                        self.lines[i]
                            .split_once('=')
                            .ok_or(INVALID)?
                            .1
                            .trim()
                            .parse::<u64>()
                            .map_err(|_| INVALID)?;
                    }
                } else {
                    self.get(&section, k)?;
                }
            }
        }
        let prefix = format!("# 9router-prev-{tag} = ");
        let mut previous = None;
        for (i, line) in self.lines.iter().enumerate() {
            if let Some(raw) = line.trim().strip_prefix(&prefix) {
                if previous.is_some() {
                    return Err(INVALID);
                }
                previous = Some((i, serde_json::from_str::<String>(raw).map_err(|_| INVALID)?));
            }
        }
        let current = self.get(table, field)?;
        if let Some(model) = model {
            if previous.is_none()
                && current.as_deref() != Some(slot.as_str())
                && (kind.is_some() || current.is_some())
            {
                if current.as_deref() == Some(UNSET) {
                    return Err(INVALID);
                }
                let old = current.as_deref().unwrap_or(UNSET);
                let at = self
                    .section("model.9router")
                    .map_or(self.lines.len(), |r| r.start - 1);
                self.insert(at, &format!("{prefix}{}", json!(old)));
            }
            for (k, v) in [
                ("model", model),
                ("base_url", url),
                ("name", name.as_str()),
                ("description", ROUTED),
                ("api_backend", "chat_completions"),
            ] {
                self.set(&section, k, Some(json!(v)))?;
            }
            self.set(&section, "api_key", (!key.is_empty()).then(|| json!(key)))?;
            self.set(
                &section,
                "context_window",
                Some(json!(context_window(window, model))),
            )?;
            self.set(table, field, Some(json!(slot)))?;
        } else {
            let old = previous.map(|(i, v)| {
                self.lines.remove(i);
                v
            });
            if current.as_deref() == Some(slot.as_str()) {
                let old =
                    old.as_deref()
                        .unwrap_or(if kind.is_some() { UNSET } else { "grok-build" });
                self.set(table, field, (old != UNSET).then(|| json!(old)))?;
                self.prune(table);
            }
            if managed {
                for k in fields {
                    self.set(&section, k, None)?;
                }
                self.prune(&section);
            }
        }
        Ok(())
    }
}

fn context_window(value: &Value, model: &str) -> u64 {
    const DEFAULT_CONTEXT: u64 = 200_000;
    if let Some(n) = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite() && *n >= 1.0 && *n < i64::MAX as f64)
    {
        return n as u64;
    }
    model
        .split_once('/')
        .and_then(|(provider, id)| {
            crate::open_sse::providers::models(provider)?
                .iter()
                .find(|m| m.id == id)?
                .caps
                .map(|caps| u64::from(caps.context_window))
        })
        .unwrap_or(DEFAULT_CONTEXT)
}

fn save_text(
    home: &Path,
    id: &str,
    b: &Value,
    reset: bool,
    fallback: &str,
) -> formats::Result<Value> {
    let grok = id == "grok-build";
    let path = if grok {
        ".grok/config.toml"
    } else {
        ".deepseek/config.toml"
    };
    let before = store::load(home, path).map_err(|_| FAILED)?;
    if reset && before.is_none() {
        return Ok(json!({"success":true,"message":"No config file to reset"}));
    }
    let raw = std::str::from_utf8(before.as_deref().unwrap_or_default()).map_err(|_| INVALID)?;
    let mut doc = TextConfig::parse(raw)?;
    let model = string(&b["model"]);
    let key = string(&b["apiKey"])
        .map(str::trim)
        .filter(|v| *v != "sk_9router")
        .unwrap_or(fallback);
    let url = if reset {
        String::new()
    } else {
        formats::versioned(formats::endpoint(&b["baseUrl"])?.trim_end_matches('/'))
    };
    if grok {
        doc.grok_slot(None, model.map(str::trim), &b["contextWindow"], &url, key)?;
        if reset || b.get("subagentModels").is_some() {
            let agents = &b["subagentModels"];
            if !agents.is_null() && !agents.is_object() {
                return Err(INVALID);
            }
            for t in super::GROK_SUBAGENTS {
                let entry = &agents[t];
                let selected = if entry.is_object() {
                    &entry["model"]
                } else {
                    entry
                };
                if !selected.is_null()
                    && !selected
                        .as_str()
                        .is_some_and(|s| !s.chars().any(char::is_control))
                {
                    return Err(INVALID);
                }
                doc.grok_slot(
                    Some(t),
                    string(selected).map(str::trim),
                    &entry["contextWindow"],
                    &url,
                    key,
                )?;
            }
        }
    } else {
        if !reset && [model.unwrap_or_default(), &url, key].iter().any(|s| s.contains(['\u{2028}', '\u{2029}'])) {
            return Err(INVALID);
        }
        doc.deepseek(model, &url, key)?;
    }
    let after = doc.lines.concat();
    if after.len() as u64 > MAX_CONFIG_BYTES {
        return Err(INVALID);
    }
    if raw != after {
        TextConfig::parse(&after)?;
        let mut changes = Vec::new();
        if let Some(original) = &before {
            let backup = format!("{path}.9router.bak");
            if store::load(home, &backup).map_err(|_| FAILED)?.is_none() {
                changes.push(Change {
                    path: backup,
                    before: None,
                    after: Some(original.clone()),
                });
            }
        }
        changes.push(Change {
            path: path.into(),
            before,
            after: Some(after.into_bytes()),
        });
        store::commit(home, changes).map_err(|_| FAILED)?;
    }
    let message = match (grok, reset) {
        (true, false) => "Grok Build settings applied successfully!",
        (true, true) => "9router model slots removed from Grok Build",
        (false, false) => "DeepSeek TUI settings applied successfully!",
        (false, true) => "9router config reset to DeepSeek defaults",
    };
    let mut result = json!({"success":true,"message":message});
    if !reset {
        result[CONFIG] = json!(native(home, path));
        if grok {
            result["modelSlot"] = json!("9router");
        }
    }
    Ok(result)
}
