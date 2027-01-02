use super::super::{cli_selection_id, cowork_origin, location, on_path, public_url};
use super::{
    AuthState, Change, Extension, MAX_CONFIG_BYTES, Method, Path, Peer, Request, SqlitePool,
    StatusCode, Value, WRITE, env, formats, home_relative, json, store,
};
use crate::api::{BoundPort, assets::response, auto_options, keys};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::State,
    response::Response,
};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use yaml_rust2::{
    Yaml, YamlLoader,
    scanner::{Scanner, TokenType},
};

const TOOLS: &[(&str, &str)] = &[
    ("mistral-vibe", "vibe"),
    ("aider", "aider"),
    ("goose", "goose"),
    ("zed", "zed"),
    ("cursor-cli", "cursor-agent"),
    ("deepseek-harness", "dsh"),
];
const HARNESS: &str = "deepseek-harness";
const CURSOR: &str = "cursor-cli";
const DSH_KEY: &str = "NINEROUTER_HARNESS_API_KEY";
const VIBE_KEY: &str = "NINEROUTER_VIBE_API_KEY";
const AIDER_KEY: &str = "AIDER_OPENAI_API_KEY";
const GOOSE: &str = "custom_9router";
const CONFLICT: &str =
    "Settings changed outside 9Router. Check the files and refresh before retrying.";
const FORMAT: &str =
    "Cannot safely merge the existing configuration. Check its syntax and permissions.";
const FAILED: &str = "Could not access settings. Check permissions and refresh.";
const KEY_ERROR: &str = "Select an active API key for this endpoint.";
const INVALID: &str = "Choose distinct chat models or combos and a default from the list.";
const LIMIT: &str = "Use positive integer context and output limits.";
const URL_ERROR: &str = "Use HTTPS or local HTTP without credentials, query or fragment.";
const BLOCK: &str = "# >>> 9Router DeepSeek Harness";
const END: &str = "# <<< 9Router DeepSeek Harness";
const ROW: &str = "llm-pi-ai-nine-router";
const DEFAULT: &str = "agent-default-model";
type Result<T> = std::result::Result<T, &'static str>;

pub(in super::super) fn router() -> Router<SqlitePool> {
    let mut routes = Router::new();
    for &(id, command) in TOOLS {
        let path = if id == HARNESS {
            format!("/api/cli-tools/{id}-settings")
        } else {
            format!("/api/cli-tools/managed/{id}")
        };
        let handle = move |State(pool): State<SqlitePool>,
                           Extension(peer): Extension<Peer>,
                           Extension(auth): Extension<AuthState>,
                           req: Request| async move {
            match dispatch(id, command, pool, peer, auth, req).await {
                Ok(value) => response(StatusCode::OK, value),
                Err(msg) => {
                    let code = match msg {
                        FAILED => StatusCode::INTERNAL_SERVER_ERROR,
                        CONFLICT | FORMAT => StatusCode::CONFLICT,
                        "Local dashboard required" => StatusCode::FORBIDDEN,
                        "Expected JSON" => StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        _ => StatusCode::BAD_REQUEST,
                    };
                    response(code, json!({"error":{"message":msg}}))
                }
            }
        };
        routes = routes.route(
            &path,
            auto_options!(get(handle).post(handle).delete(handle)),
        );
    }
    let routes = routes.route(
        "/api/v1/cursor-cli/{*path}",
        auto_options!(get(cursor).post(cursor)),
    );
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let routes = routes.merge(desktop::router());
    #[cfg(not(any(target_os="macos",target_os="linux")))]
    let routes = routes.route("/api/cli-tools/antigravity-desktop-settings", auto_options!(get(|| async {
        response(StatusCode::OK,json!({"installed":false,"canRestore":false,"problem":"Antigravity Desktop custom models require macOS or Linux."}))
    })));
    routes
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[path = "desktop.rs"]
mod desktop;

fn hash(input: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(input))
}
fn pretty(v: &Value) -> String {
    format!("{v:#}\n")
}
fn check(value: bool) -> Result<()> {
    value.then_some(()).ok_or(CONFLICT)
}
fn parse(raw: &str) -> Result<Value> {
    serde_json::from_str(raw).map_err(|_| FORMAT)
}
fn layout(home: &Path, tool: &str) -> Result<Vec<String>> {
    let root = if cfg!(windows) {
        location("APPDATA", home.join("AppData/Roaming"))
    } else {
        location("XDG_CONFIG_HOME", home.join(".config"))
    };
    let (base, names): (_, &[&str]) = match tool {
        "mistral-vibe" => (
            location("VIBE_HOME", home.join(".vibe")),
            &["config.toml", ".env"],
        ),
        "aider" => (home.to_owned(), &[".aider.conf.yml", ".aider/9router.env"]),
        "goose" => (
            env::var_os("GOOSE_PATH_ROOT")
                .map(std::path::PathBuf::from)
                .filter(|p| p.is_absolute())
                .map(|p| p.join("config"))
                .unwrap_or_else(|| {
                    root.join(if cfg!(windows) {
                        "Block/goose/config"
                    } else {
                        "goose"
                    })
                }),
            &["config.yaml", "custom_providers/custom_9router.json"],
        ),
        "zed" => (
            root.join(if cfg!(windows) { "Zed" } else { "zed" }),
            &["settings.json"],
        ),
        CURSOR => (home.join(".cursor"), &["cli-config.json"]),
        HARNESS => (
            location("DSH_HOME", home.join(".dsh")),
            &[
                ".env",
                "profiles/web/cordis.patch.yml",
                "profiles/headless/cordis.patch.yml",
                "cordis.patch.yml",
            ],
        ),
        _ => return Err(FORMAT),
    };
    let mut paths = names
        .iter()
        .map(|name| home_relative(home, &base.join(name)))
        .collect::<Result<Vec<_>>>()?;
    if tool != HARNESS {
        paths.push(home_relative(
            home,
            &base.join(format!(".9router-{tool}.restore")),
        )?);
    }
    Ok(paths)
}

struct Snapshot {
    paths: Vec<String>,
    files: Vec<Option<String>>,
    originals: Vec<Option<String>>,
    modes: Vec<u32>,
    revision: String,
    installed: bool,
    configured: bool,
    restore: bool,
    base: Value,
    models: Vec<Value>,
    default: Value,
    key: Option<String>,
}

fn key_name(id: &str) -> Option<&'static str> {
    match id {
        "aider" => Some(AIDER_KEY),
        "mistral-vibe" => Some(VIBE_KEY),
        HARNESS => Some(DSH_KEY),
        _ => None,
    }
}

fn valid_key(key: &str) -> bool {
    (1..=4096).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~+/=-".contains(&b))
        && !matches!(key, "sk_9router" | "your_api_key")
}

fn key_line(text: &str, key: &str) -> Result<Option<String>> {
    let mut result = None;
    for line in text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let line = line.strip_prefix("export ").unwrap_or(line).trim();
        let (name, value) = line.split_once('=').ok_or(FORMAT)?;
        let value = value.trim();
        if value.starts_with(['\'', '"', '`']) && (value.len() < 2 || !value.ends_with(&value[..1]))
        {
            return Err(FORMAT);
        }
        if name.trim() == key {
            check(result.is_none() && valid_key(value))?;
            result = Some(value.to_owned());
        }
    }
    Ok(result)
}

fn load(home: &Path, id: &str, command: &str) -> Result<Snapshot> {
    let paths = layout(home, id)?;
    let mut files = Vec::new();
    let mut modes = Vec::new();
    for path in &paths {
        let text = store::load(home, path)
            .map_err(|_| FORMAT)?
            .map(String::from_utf8)
            .transpose()
            .map_err(|_| FORMAT)?;
        if text.as_ref().is_some_and(|s| s.contains('\0')) {
            return Err(FORMAT);
        }
        #[cfg(unix)]
        let mode = if text.is_some() {
            store::managed_mode(home, path).map_err(|_| FORMAT)?
        } else {
            0o600
        };
        #[cfg(windows)]
        let mode = 0o600;
        if path.ends_with(".restore") && mode & 0o077 != 0 {
            return Err(FORMAT);
        }
        files.push(text);
        modes.push(mode);
    }
    let revision = hash(json!([paths, files, modes]).to_string());
    let installed = on_path(command)
        || super::super::executable(&home.join(".local/bin").join(command))
        || match id {
            HARNESS => home
                .join(&paths[1])
                .parent()
                .and_then(Path::parent)
                .is_some_and(Path::is_dir),
            CURSOR => files[0].is_some() || on_path("agent"),
            "zed" => {
                files[0].is_some()
                    || (cfg!(target_os = "macos") && Path::new("/Applications/Zed.app").is_dir())
            }
            _ => files[0].is_some(),
        };
    let count = files.len() - 1;
    modes.pop();
    let mut state = Snapshot {
        paths,
        originals: files[..count].to_vec(),
        files,
        modes,
        revision,
        installed,
        configured: false,
        restore: false,
        base: Value::Null,
        models: vec![],
        default: Value::Null,
        key: None,
    };
    if id == HARNESS {
        read_harness(&mut state)?;
    } else if let Some(raw) = &state.files[count] {
        let rec = parse(raw)?;
        check(
            rec["version"] == 1
                && rec["id"] == id
                && rec["applied"] == hash(json!(&state.files[..count]).to_string()),
        )?;
        state.originals = serde_json::from_value(rec["originals"].clone()).map_err(|_| FORMAT)?;
        state.modes = serde_json::from_value(rec["modes"].clone()).map_err(|_| FORMAT)?;
        check(
            state.originals.len() == count
                && state.modes.len() == count
                && state.modes.iter().all(|m| *m <= 0o777 && *m & 0o022 == 0),
        )?;
        state.models = rec["models"].as_array().ok_or(FORMAT)?.clone();
        state.base = rec["baseUrl"].clone();
        state.default = rec["defaultModel"].clone();
        if let Some(name) = key_name(id) {
            state.key =
                Some(key_line(state.files[1].as_deref().ok_or(FORMAT)?, name)?.ok_or(FORMAT)?);
        }
        state.installed = true;
        state.configured = true;
        state.restore = true;
    }
    Ok(state)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(in super::super) async fn desktop_overview(pool: &SqlitePool, port: u16) -> Value {
    desktop::status(pool, port)
        .await
        .map(|v| json!({"installed":v["installed"],"has9Router":v["has9Router"]}))
        .unwrap_or(Value::Null)
}

pub(in super::super) fn overview(home: &Path, results: &mut Value) {
    for &(id, command) in TOOLS {
        results[id] = load(home, id, command)
            .map(|s| json!({"installed":s.installed,"has9Router":s.configured}))
            .unwrap_or(Value::Null);
    }
}

fn model_id(v: &Value) -> Result<&str> {
    v.as_str().and_then(cli_selection_id).ok_or(INVALID)
}
fn endpoint(v: &Value) -> Result<String> {
    let raw = formats::endpoint(v).map_err(|_| URL_ERROR)?;
    let u = url::Url::parse(raw).map_err(|_| URL_ERROR)?;
    if raw.chars().any(char::is_whitespace)
        || raw.split_once("://").is_none_or(|(scheme, host)| {
            !scheme.eq_ignore_ascii_case(u.scheme()) || host.is_empty() || host.starts_with('/')
        })
        || (u.scheme() != "https"
            && !matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    {
        return Err(URL_ERROR);
    }
    Ok(formats::versioned(u.as_str().trim_end_matches('/')))
}

pub(super) async fn known_key(pool: &SqlitePool, secret: &str) -> Result<Option<String>> {
    sqlx::query_scalar::<_, String>("SELECT id FROM apiKeys WHERE key=?")
        .bind(secret)
        .fetch_optional(pool)
        .await
        .map_err(|_| FAILED)
}

const LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
fn summary(model: &Value) -> Result<Value> {
    let id = model_id(&model["id"])?;
    let levels: Vec<_> = LEVELS
        .iter()
        .copied()
        .filter(|level| {
            model["reasoningEfforts"].get(*level).is_some()
                || model["thinking_levels"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == *level))
        })
        .collect();
    Ok(
        json!({"id":id,"contextWindow":model["contextWindow"].as_u64(),"maxOutput":model["maxTokens"].as_u64().or_else(||model["maxOutput"].as_u64()),"vision":model["vision"]==true || model["input"].as_array().is_some_and(|v| v.iter().any(|i| i=="image")),"reasoning":model["reasoning"]==true || !levels.is_empty(),"thinking_levels":(!levels.is_empty()).then_some(levels)}),
    )
}

async fn dispatch(
    id: &'static str,
    command: &'static str,
    pool: SqlitePool,
    peer: Peer,
    auth: AuthState,
    req: Request,
) -> Result<Value> {
    let write = !matches!(*req.method(), Method::GET | Method::HEAD);
    if !cowork_origin(&peer, req.headers(), write)
        || (write && !keys::same_origin(req.headers()))
        || auth.active_session(req.headers()).await.is_none()
    {
        return Err("Local dashboard required");
    }
    let port = req
        .extensions()
        .get::<BoundPort>()
        .map(|p| p.0)
        .filter(|p| *p != 0);
    let home = env::home_dir().ok_or(FAILED)?;
    let root = home.clone();
    let state = tokio::task::spawn_blocking(move || load(&root, id, command))
        .await
        .map_err(|_| FAILED)??;
    if !write {
        let key = if let Some(secret) = &state.key {
            Some(json!({"id":known_key(&pool,secret).await?,"masked":"••••"}))
        } else {
            None
        };
        let visible = public_url(&state.base);
        let private_path = !state.base.is_null() && state.base.as_str() != visible.as_deref();
        let mut info = json!({"installed":state.installed,"has9Router":state.configured,"canRestore":state.restore,"revision":state.revision,"baseUrl":visible,"privatePath":private_path,"configuredKey":key,
            "config":{"model":state.default.as_str().and_then(cli_selection_id),"models":state.models.iter().map(summary).collect::<Result<Vec<_>>>()?}});
        if id == CURSOR
            && let Some(port) = port
        {
            let url = format!("http://127.0.0.1:{port}/api/v1/cursor-cli");
            info["command"] = json!(if cfg!(windows) {
                format!("$env:CURSOR_API_ENDPOINT='{url}'; cursor-agent")
            } else {
                format!("CURSOR_API_ENDPOINT={url} cursor-agent")
            });
        }
        return Ok(info);
    }
    if !crate::proxy::header(req.headers(), "content-type")
        .and_then(|s| s.split(';').next())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err("Expected JSON");
    }
    let reset = req.method() == Method::DELETE;
    let body = to_bytes(req.into_body(), MAX_CONFIG_BYTES as usize)
        .await
        .map_err(|_| "Invalid JSON")?;
    let data: Value = serde_json::from_slice(&body).map_err(|_| "Invalid JSON")?;
    check(data["revision"] == state.revision)?;
    if !reset && !state.installed {
        return Err("Install or start the tool before applying settings.");
    }
    let selection = if reset || id == CURSOR {
        Value::Null
    } else {
        select(&pool, id, &data, &state).await?
    };
    tokio::task::spawn_blocking(move || {
        let _write = WRITE.lock().map_err(|_| FAILED)?;
        #[cfg(unix)]
        let _lock = store::lock_home(&home).map_err(|_| FAILED)?;
        check(load(&home, id, command)?.revision == state.revision)?;
        if reset && !state.restore { return Ok(()); }
        let mut next = if reset { state.originals.clone() } else { render(&home, id, &state, &selection)? };
        if id != HARNESS {
            let models = selection["models"].as_array().into_iter().flatten().map(summary).collect::<Result<Vec<_>>>()?;
            let backup = (!reset).then(|| pretty(&json!({"id":id,"version":1,"originals":state.originals,"modes":state.modes,"applied":hash(json!(next).to_string()),"baseUrl":selection["baseUrl"],"defaultModel":selection["defaultModel"],"models":models})));
            next.push(backup);
        }
        #[cfg(unix)]
        let modes: Vec<_> = state.paths.iter().enumerate().map(|(i, path)| {
            let original_mode = state.modes.get(i).copied().unwrap_or(0o600);
            let keep_mode = id == HARNESS && i != 0 || id != HARNESS && reset;
            (path.clone(), if keep_mode { original_mode } else { 0o600 })
        }).collect();
        let mut changes: Vec<_> = state.paths.into_iter().zip(state.files).zip(next)
            .filter_map(|((path,before),after)| (before != after).then(|| Change {
                path, before: before.map(String::into_bytes), after: after.map(String::into_bytes),
            })).collect();
        if !reset && id != HARNESS || reset && id == HARNESS { changes.reverse(); }
        #[cfg(unix)]
        let result = store::commit_managed(&home, changes, &modes);
        #[cfg(windows)]
        let result = store::commit(&home, changes);
        result.map_err(|_| FAILED)
    }).await.map_err(|_|FAILED)??;
    Ok(
        json!({"success":true,"message":if reset {"Original settings restored. Restart the tool."} else {"Settings applied. Restart the tool."}}),
    )
}

async fn select(pool: &SqlitePool, id: &str, data: &Value, old: &Snapshot) -> Result<Value> {
    let url = match (data.get("baseUrl"), data.get("keepEndpoint")) {
        (Some(base), None) => endpoint(base)?,
        (None, Some(Value::Bool(true))) if old.configured => endpoint(&old.base)?,
        _ => return Err(URL_ERROR),
    };
    let key = if key_name(id).is_some() {
        let key = match (data.get("apiKeyId"), data.get("apiKey")) {
            (Some(k), None) => keys::cli_key(pool, formats::string(k).ok_or(KEY_ERROR)?)
                .await
                .map_err(|_| FAILED)?
                .ok_or(KEY_ERROR)?,
            (None, Some(k)) => k.as_str().ok_or(KEY_ERROR)?.to_owned(),
            (None, None) if endpoint(&old.base).ok().as_ref() == Some(&url) => {
                old.key.clone().ok_or(KEY_ERROR)?
            }
            _ => return Err(KEY_ERROR),
        };
        if !valid_key(&key) {
            return Err(KEY_ERROR);
        }
        if let Some(reference) = known_key(pool, &key).await?
            && keys::cli_key(pool, &reference)
                .await
                .map_err(|_| FAILED)?
                .as_ref()
                != Some(&key)
        {
            return Err(KEY_ERROR);
        }
        Some(key)
    } else {
        None
    };
    let items = data["models"].as_array().ok_or(INVALID)?;
    let ids = items
        .iter()
        .map(|v| model_id(&v["id"]))
        .collect::<Result<Vec<_>>>()?;
    let default = model_id(&data["defaultModel"])?;
    if !ids.contains(&default)
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        || (id == "aider" && ids.len() != 1)
    {
        return Err(INVALID);
    }
    let caps = crate::ModelOps::cli_caps(pool, &ids)
        .await
        .map_err(|e| if e.0 == 400 { INVALID } else { FAILED })?;
    let mut models = Vec::new();
    for ((id, item), base) in ids.into_iter().zip(items).zip(caps) {
        let override_caps = &item["caps"];
        let get = |name: &str| {
            if base["combo"] != true && !override_caps[name].is_null() {
                &override_caps[name]
            } else {
                &base[name]
            }
        };
        let limit = |name: &str| {
            get(name)
                .as_u64()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
                .ok_or(LIMIT)
        };
        let context = limit("contextWindow")?;
        let max = limit("maxOutput")?.min(context);
        let mut efforts = Value::Bool(false);
        if get("reasoning") == true {
            let mut map = json!({});
            for level in LEVELS.iter().copied() {
                if get("thinking_levels")
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .map_or(!matches!(level, "xhigh" | "max"), |a| {
                        a.iter()
                            .any(|v| v == level || (v == "none" && level == "off"))
                    })
                {
                    map[level] = json!(if level == "off" { "none" } else { level });
                }
            }
            if map
                .as_object()
                .is_some_and(|m| m.keys().any(|k| k != "off"))
            {
                efforts = map;
            }
        }
        let input = if get("vision") == true {
            json!(["text", "image"])
        } else {
            json!(["text"])
        };
        models.push(json!({"id":id,"name":id,"input":input,"reasoningEfforts":efforts,"contextWindow":context,"maxTokens":max}));
    }
    Ok(json!({"models":models,"defaultModel":default,"baseUrl":url,"apiKey":key}))
}

fn yaml(text: &str, empty: &str) -> Result<Yaml> {
    let text = if text
        .lines()
        .all(|s| s.trim().is_empty() || s.trim_start().starts_with('#'))
    {
        empty
    } else {
        text
    };
    let mut depth = 0usize;
    let mut scanner = Scanner::new(text.chars());
    for token in scanner.by_ref() {
        match token.1 {
            TokenType::Tag(..) | TokenType::Alias(_) | TokenType::Anchor(_) => return Err(FORMAT),
            TokenType::BlockSequenceStart
            | TokenType::BlockMappingStart
            | TokenType::FlowSequenceStart
            | TokenType::FlowMappingStart => depth += 1,
            TokenType::BlockEnd | TokenType::FlowSequenceEnd | TokenType::FlowMappingEnd => {
                depth = depth.saturating_sub(1)
            }
            _ => {}
        }
        if depth > 64 {
            return Err(FORMAT);
        }
    }
    if scanner.get_error().is_some() {
        return Err(FORMAT);
    }
    let mut docs = YamlLoader::load_from_str(text).map_err(|_| FORMAT)?;
    if docs.len() != 1 {
        return Err(FORMAT);
    }
    docs.pop().ok_or(FORMAT)
}

fn options(text: &str, pairs: &[(&str, String)], refuse: &[&str]) -> Result<String> {
    let before = yaml(text, "{}")?;
    if before.as_hash().is_none() || refuse.iter().any(|k| !before[*k].is_badvalue()) {
        return Err(FORMAT);
    }
    let mut out = if text.trim() == "{}" {
        String::new()
    } else {
        text.to_owned()
    };
    for (k, value) in pairs {
        let line = format!("{k}: {}", json!(value));
        if before[*k].is_badvalue() {
            out.push_str(&format!("\n{line}\n"));
            continue;
        }
        if before[*k].as_str().is_none_or(|s| s.contains(['\n', '\r'])) {
            return Err(FORMAT);
        }
        let mut replaced = false;
        let mut next = String::new();
        for raw in out.split_inclusive('\n') {
            if raw
                .strip_prefix(k)
                .is_some_and(|s| s.trim_start().starts_with(':'))
            {
                check(!replaced)?;
                next.push_str(&line);
                next.push('\n');
                replaced = true;
            } else {
                next.push_str(raw);
            }
        }
        check(replaced)?;
        out = next;
    }
    let after = yaml(&out, "{}")?;
    check(
        pairs
            .iter()
            .all(|(k, v)| after[*k].as_str() == Some(v.as_str())),
    )?;
    Ok(out)
}

fn section<'a>(doc: &'a mut Value, k: &str) -> Result<&'a mut Value> {
    if !doc.is_object() {
        return Err(FORMAT);
    }
    if doc.get(k).is_none() {
        doc[k] = json!({});
    }
    if !doc[k].is_object() {
        return Err(FORMAT);
    }
    Ok(&mut doc[k])
}

fn config_json(main: &str, comments: bool) -> Result<Value> {
    if main.trim().is_empty() {
        return Ok(json!({}));
    }
    if !comments {
        return parse(main);
    }
    let mut bytes = main.as_bytes().to_vec();
    let mut quoted = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            quoted = !quoted;
        } else if quoted && bytes[i] == b'\\' {
            i += 1;
        } else if !quoted && bytes[i..].starts_with(b"//") {
            let n = bytes[i..]
                .iter()
                .position(|&c| c == b'\n')
                .unwrap_or(bytes.len() - i);
            bytes[i..i + n].fill(b' ');
            i += n;
            continue;
        } else if !quoted && bytes[i..].starts_with(b"/*") {
            let n = bytes[i + 2..]
                .windows(2)
                .position(|w| w == b"*/")
                .ok_or(FORMAT)?
                + 4;
            bytes[i..i + n].fill(b' ');
            i += n;
            continue;
        }
        i += 1;
    }
    super::super::clear_trailing_commas(&mut bytes);
    serde_json::from_slice(&bytes).map_err(|_| FORMAT)
}

fn vibe(text: &str, models: &[Value], base: &str, default: &str) -> Result<String> {
    let mut doc = text.parse::<toml::Table>().map_err(|_| FORMAT)?;
    let mut additions = toml::Table::new();
    for field in ["providers", "models"] {
        if let Some(values) = doc.get(field) {
            for item in values.as_array().ok_or(FORMAT)? {
                let entry = item.as_table().ok_or(FORMAT)?;
                let get = |k: &str| entry.get(k).and_then(toml::Value::as_str);
                check(
                    get("name") != Some("9router")
                        && get("api_key_env_var") != Some(VIBE_KEY)
                        && get("provider") != Some("9router")
                        && !models.iter().any(|m| {
                            get("alias").is_some_and(|a| {
                                a == format!("9router/{}", m["id"].as_str().unwrap_or_default())
                            })
                        }),
                )?;
            }
        }
    }
    let provider = json!([{"name":"9router","api_base":base,"api_key_env_var":VIBE_KEY,"api_style":"openai","backend":"generic","emits_finish_reason":true}]);
    let entries=models.iter().map(|m|json!({"name":m["id"],"alias":format!("9router/{}",m["id"].as_str().unwrap_or_default()),"provider":"9router","max_output_tokens":m["maxTokens"]})).collect::<Vec<_>>();
    additions.insert(
        "providers".into(),
        toml::Value::try_from(provider).map_err(|_| FORMAT)?,
    );
    additions.insert(
        "models".into(),
        toml::Value::try_from(entries).map_err(|_| FORMAT)?,
    );
    let active = format!("9router/{default}");
    let line = format!("active_model = {}\n", json!(active));
    let mut output = String::new();
    if !doc.contains_key("active_model") {
        output.push_str(&line);
    }
    let mut replaced = false;
    for row in text.split_inclusive('\n') {
        if !replaced
            && doc.contains_key("active_model")
            && row
                .trim_start()
                .strip_prefix("active_model")
                .is_some_and(|s| s.trim_start().starts_with('='))
        {
            output.push_str(&line);
            replaced = true;
        } else {
            output.push_str(row);
        }
    }
    output.push('\n');
    output.push_str(&toml::to_string(&additions).map_err(|_| FORMAT)?);
    doc.insert("active_model".into(), toml::Value::String(active));
    for (k, items) in additions {
        let values = doc
            .entry(k)
            .or_insert_with(|| toml::Value::Array(Vec::new()));
        values
            .as_array_mut()
            .ok_or(FORMAT)?
            .extend_from_slice(items.as_array().ok_or(FORMAT)?);
    }
    check(output.parse::<toml::Table>().map_err(|_| FORMAT)? == doc)?;
    Ok(output)
}

fn render(
    home: &Path,
    id: &str,
    state: &Snapshot,
    selection: &Value,
) -> Result<Vec<Option<String>>> {
    let main = state.originals[0].as_deref().unwrap_or_default();
    if id == CURSOR {
        let mut doc = config_json(main, false)?;
        section(&mut doc, "network")?["useHttp1ForAgent"] = json!(true);
        return Ok(vec![Some(pretty(&doc))]);
    }
    let base = selection["baseUrl"].as_str().ok_or(URL_ERROR)?;
    let models = selection["models"].as_array().ok_or(INVALID)?;
    let default = model_id(&selection["defaultModel"])?;
    let key = selection["apiKey"].as_str().unwrap_or_default();
    let aux = state.originals.get(1).and_then(Option::as_deref);
    let (main, extra) = match id {
        "zed" => {
            let mut doc = config_json(main, true)?;
            let providers = section(section(&mut doc, "language_models")?, "openai_compatible")?;
            check(providers.get("9Router").is_none())?;
            let list=models.iter().map(|m|json!({"name":m["id"],"display_name":m["id"],"max_tokens":m["contextWindow"],"capabilities":{"images":m["input"].as_array().is_some_and(|v|v.iter().any(|s|s=="image")),"chat_completions":true}})).collect::<Vec<_>>();
            providers["9Router"] = json!({"api_url":base,"available_models":list});
            section(&mut doc, "agent")?["default_model"] =
                json!({"provider":"9Router","model":default});
            return Ok(vec![Some(pretty(&doc))]);
        }
        "goose" => {
            check(aux.is_none())?;
            let list = models
                .iter()
                .map(|m| json!({"name":m["id"],"context_limit":m["contextWindow"]}))
                .collect::<Vec<_>>();
            let cfg = options(
                main,
                &[
                    ("GOOSE_PROVIDER", GOOSE.into()),
                    ("GOOSE_MODEL", default.into()),
                ],
                &[],
            )?;
            let provider = json!({"name":GOOSE,"engine":"openai","display_name":"9Router","api_key_env":"CUSTOM_9ROUTER_API_KEY","base_url":base,"dynamic_models":false,"requires_auth":true,"supports_streaming":true,"models":list});
            (cfg, pretty(&provider))
        }
        "aider" => {
            check(aux.is_none())?;
            let path = home.join(&state.paths[1]);
            let cfg = options(
                main,
                &[
                    ("openai-api-base", base.into()),
                    ("model", format!("openai/{default}")),
                    ("env-file", path.to_str().ok_or(FORMAT)?.into()),
                ],
                &["openai-api-key", "env-file"],
            )?;
            (cfg, format!("{AIDER_KEY}={key}\n"))
        }
        "mistral-vibe" => {
            let text = aux.unwrap_or_default();
            check(key_line(text, VIBE_KEY)?.is_none())?;
            let env = format!("{text}\n{VIBE_KEY}={key}\n");
            check(key_line(&env, VIBE_KEY)?.as_deref() == Some(key))?;
            (vibe(main, models, base, default)?, env)
        }
        HARNESS => return harness(state, selection),
        _ => return Err(FORMAT),
    };
    Ok(vec![Some(main), Some(extra)])
}

fn split_block(text: &mut Option<String>) -> Result<Option<String>> {
    let Some(raw) = text.as_deref() else {
        return Ok(None);
    };
    if !raw.contains(BLOCK) && !raw.contains(END) {
        return Ok(None);
    }
    let (before, block) = raw.split_once(&format!("\n{BLOCK} ")).ok_or(CONFLICT)?;
    let (head, block) = block.split_once('\n').ok_or(CONFLICT)?;
    let (kind, digest) = head.split_once(' ').ok_or(CONFLICT)?;
    let (content, after) = block.split_once(&format!("\n{END}\n")).ok_or(CONFLICT)?;
    check(
        matches!(kind, "empty" | "new" | "append") && hash(format!("{kind}\n{content}")) == digest,
    )?;
    let mut rest = format!("{before}{after}");
    check(!rest.contains(BLOCK) && !rest.contains(END))?;
    if kind == "empty" && !rest.lines().any(|s| s.trim_start().starts_with('-')) {
        rest.insert_str(before.len(), "[]");
    }
    let content = content.to_owned();
    *text = (!rest.is_empty() || kind != "new").then_some(rest);
    Ok(Some(content))
}

fn block(original: Option<&str>, content: &str, profile: bool) -> String {
    let text = original.unwrap_or_default();
    let mut offset = 0;
    let pos = text.split_inclusive('\n').find_map(|line| {
        let current = offset;
        offset += line.len();
        (profile
            && line
                .strip_prefix("[]")
                .is_some_and(|v| v.trim().is_empty() || v.trim_start().starts_with('#')))
        .then_some(current)
    });
    let kind = if pos.is_some() {
        "empty"
    } else if original.is_some() {
        "append"
    } else {
        "new"
    };
    let digest = hash(format!("{kind}\n{content}"));
    let marker = format!("\n{BLOCK} {kind} {digest}\n{content}\n{END}\n");
    if let Some(i) = pos {
        format!("{}{}{}", &text[..i], marker, &text[i + 2..])
    } else {
        format!("{text}{marker}")
    }
}

fn rows(text: &str) -> Result<Vec<Yaml>> {
    let rows = yaml(text, "[]")?.into_vec().ok_or(FORMAT)?;
    if rows.iter().any(|r| r.as_hash().is_none()) {
        return Err(FORMAT);
    }
    Ok(rows)
}

fn read_harness(state: &mut Snapshot) -> Result<()> {
    if let Some(text) = split_block(&mut state.originals[0])? {
        state.key = Some(key_line(&text, DSH_KEY)?.ok_or(FORMAT)?);
        state.restore = true;
    }
    let mut profiles = Vec::new();
    for file in &mut state.originals[1..] {
        if let Some(text) = split_block(file)? {
            rows(file.as_deref().unwrap_or_default())?;
            profiles.push(text);
        }
    }
    let Some(first) = profiles.first() else {
        return Ok(());
    };
    check(profiles.iter().all(|p| p == first))?;
    let data = rows(first)?;
    check(data.len() == 2)?;
    let cfg = &data[0]["insert"][0]["config"];
    check(
        cfg["provider"].as_str() == Some("nine-router")
            && cfg["apiKeyEnv"].as_str() == Some(DSH_KEY)
            && data[1]["config"]["provider"].as_str() == Some("nine-router"),
    )?;
    state.base = json!(cfg["baseURL"].as_str().ok_or(FORMAT)?);
    state.default = json!(data[1]["config"]["model"].as_str().ok_or(FORMAT)?);
    for m in cfg["models"].as_vec().ok_or(FORMAT)? {
        let levels: Vec<_> = LEVELS
            .iter()
            .copied()
            .filter(|l| !m["reasoningEfforts"][*l].is_badvalue())
            .collect();
        state.models.push(json!({"id":m["id"].as_str().ok_or(FORMAT)?,"contextWindow":m["contextWindow"].as_i64(),"maxTokens":m["maxTokens"].as_i64(),"thinking_levels":levels,"vision":m["input"].as_vec().is_some_and(|a|a.iter().any(|v|v.as_str()==Some("image")))}));
    }
    state.configured = profiles.len() == 2 && state.key.is_some();
    state.restore = true;
    Ok(())
}

fn conflicts(text: &str, shared: bool) -> Result<()> {
    for row in rows(text)? {
        if shared
            && (row["id"].as_str() == Some(DEFAULT)
                || row["name"].as_str() == Some("@deepseek-ai/dsh-agent-default-model"))
            && !row["config"].is_badvalue()
        {
            return Err(CONFLICT);
        }
        for item in std::iter::once(&row).chain(row["insert"].as_vec().into_iter().flatten()) {
            let cfg = &item["config"];
            check(
                item["id"].as_str() != Some(ROW)
                    && cfg["provider"].as_str() != Some("nine-router")
                    && cfg["providers"]["nine-router"].is_badvalue()
                    && cfg["apiKeyEnv"].as_str() != Some(DSH_KEY),
            )?;
        }
    }
    Ok(())
}

fn harness(state: &Snapshot, s: &Value) -> Result<Vec<Option<String>>> {
    conflicts(state.files[3].as_deref().unwrap_or_default(), true)?;
    let original = state.originals[0].as_deref();
    check(
        env::var_os(DSH_KEY).is_none()
            && key_line(original.unwrap_or_default(), DSH_KEY)?.is_none(),
    )?;
    let key = s["apiKey"].as_str().ok_or(KEY_ERROR)?;
    let env = block(original, &format!("{DSH_KEY}={key}"), false);
    check(key_line(&env, DSH_KEY)?.as_deref() == Some(key))?;
    let mut files = vec![Some(env)];
    let provider = json!({"insert":[{"id":ROW,"name":"@deepseek-ai/dsh-llm-pi-ai/provider","config":{"provider":"nine-router","displayName":"9Router","api":"openai-completions","baseURL":s["baseUrl"],"apiKeyEnv":DSH_KEY,"models":s["models"]}}]});
    let default =
        json!({"id":DEFAULT,"config":{"provider":"nine-router","model":s["defaultModel"]}});
    let patch = format!("- {provider}\n- {default}");
    for original in &state.originals[1..] {
        conflicts(original.as_deref().unwrap_or_default(), false)?;
        let updated = block(original.as_deref(), &patch, true);
        let rows = rows(&updated)?;
        check(
            rows.len() >= 2
                && rows[rows.len() - 2]["insert"][0]["id"].as_str() == Some(ROW)
                && rows[rows.len() - 1]["config"]["model"].as_str() == s["defaultModel"].as_str(),
        )?;
        files.push(Some(updated));
    }
    Ok(files)
}

fn local_client(req: &Request, peer: Peer, port: u16) -> bool {
    peer.local
        && !peer.via_proxy
        && port != 0
        && crate::proxy::header(req.headers(), "host") == Some(format!("127.0.0.1:{port}").as_str())
        && !["cookie", "origin", "sec-fetch-site"]
            .iter()
            .any(|name| req.headers().contains_key(*name))
}

async fn cursor(
    Extension(peer): Extension<Peer>,
    Extension(BoundPort(port)): Extension<BoundPort>,
    req: Request,
) -> Response {
    let fail = |code, msg: &str| response(code, json!({"message":msg}));
    if !local_client(&req, peer, port) {
        return fail(StatusCode::FORBIDDEN, "Local CLI only");
    }
    let path = req
        .uri()
        .path()
        .strip_prefix("/api/v1/cursor-cli/")
        .unwrap_or_default();
    let exchange = path == "auth/exchange_user_api_key";
    if exchange && req.method() != Method::POST {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "POST required");
    }
    let rpc = regex::Regex::new(
        r"\A(?:aiserver|agent)\.v1\.[A-Za-z][A-Za-z0-9_]*/[A-Za-z][A-Za-z0-9_]*\z",
    )
    .expect("RPC path");
    if !exchange && !rpc.is_match(path) && path != "v1/traces" {
        return fail(StatusCode::NOT_FOUND, "Unknown Cursor route");
    }
    let auth = crate::proxy::header(req.headers(), "authorization").unwrap_or_default();
    let pattern = if exchange {
        r"(?i)\ABearer crsr_[a-z0-9._~-]+\z"
    } else {
        r"(?i)\ABearer [a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\z"
    };
    if !regex::Regex::new(pattern)
        .expect("CLI authorization")
        .is_match(auth)
    {
        return fail(StatusCode::UNAUTHORIZED, "Use your Cursor CLI credentials");
    }
    let enabled = tokio::task::spawn_blocking(|| {
        env::home_dir()
            .and_then(|root| load(&root, CURSOR, "cursor-agent").ok())
            .is_some_and(|s| s.configured)
    })
    .await;
    if !matches!(enabled, Ok(true)) {
        return fail(
            StatusCode::NOT_FOUND,
            "Enable Cursor Agent CLI in CLI Tools first",
        );
    }
    let Ok(mut url) = url::Url::parse(&format!("https://api2.cursor.sh/{path}")) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid route");
    };
    for (k, v) in url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()) {
        if !matches!(
            k.as_ref(),
            "connect" | "encoding" | "message" | "base64" | "compression"
        ) {
            return fail(StatusCode::BAD_REQUEST, "Unsupported Cursor parameter");
        }
        url.query_pairs_mut().append_pair(&k, &v);
    }
    let input = [
        "accept",
        "authorization",
        "content-type",
        "content-encoding",
        "user-agent",
        "connect-protocol-version",
        "connect-timeout-ms",
        "connect-content-encoding",
        "connect-accept-encoding",
        "x-request-id",
        "x-client-key",
    ];
    let output = [
        "content-type",
        "connect-content-encoding",
        "connect-accept-encoding",
        "retry-after",
        "x-request-id",
        "grpc-status",
        "grpc-message",
    ];
    forward(req, url, &input, &output, true)
        .await
        .unwrap_or_else(|_| fail(StatusCode::BAD_GATEWAY, "Unable to reach Cursor"))
}

async fn forward(
    req: Request,
    url: url::Url,
    input: &[&str],
    output: &[&str],
    cursor: bool,
) -> Result<Response> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| FAILED)?;
    let mut request = client
        .request(req.method().clone(), url)
        .header("accept-encoding", "identity");
    for (k, v) in req.headers() {
        if input.contains(&k.as_str()) || cursor && k.as_str().starts_with("x-cursor-") {
            request = request.header(k, v);
        }
    }
    if req.method() == Method::POST {
        request = request.body(reqwest::Body::wrap_stream(
            req.into_body().into_data_stream(),
        ));
    }
    let res = request.send().await.map_err(|_| FAILED)?;
    if res.status().is_redirection() {
        return Err(FAILED);
    }
    let mut reply = Response::builder()
        .status(res.status())
        .header("cache-control", "no-store");
    for name in output {
        if let Some(value) = res.headers().get(*name) {
            reply = reply.header(*name, value);
        }
    }
    reply
        .body(Body::from_stream(res.bytes_stream()))
        .map_err(|_| FAILED)
}
