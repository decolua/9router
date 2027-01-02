use super::*;
use crate::open_sse::{
    translator::{RequestFormat, response::gemini::Antigravity},
    utils::input_tokens,
};
use axum::{
    http::{HeaderMap, HeaderValue, header},
    response::IntoResponse,
};
use futures_util::StreamExt;
use std::os::unix::fs::MetadataExt;

const SETTINGS: &str = "/api/cli-tools/antigravity-desktop-settings";
const PREFIX: &str = "/api/v1/antigravity-desktop";
const FILE: &str = ".9router/antigravity-desktop.key";
const START: &str = "# >>> 9Router Antigravity Desktop >>>";
const FINISH: &str = "# <<< 9Router Antigravity Desktop <<<";
const BASH_PROFILES: [&str; 3] = [".bash_profile", ".bash_login", ".profile"];
const ZSH_PROFILE: &str = ".zlogin";
const PROFILE_ERROR: &str =
    "Use the default zsh or bash login profile. Restore any previous setup first.";
const EDITED: &str =
    "The 9Router startup block has been changed. Check the login profile before retrying.";
const KEY_FILE_ERROR: &str = "Check ownership and permissions of the Desktop key in ~/.9router. Unrecognized keys cannot be replaced.";
const PRIVATE: u32 = 0o600;
const MAX_MODELS: usize = 32;
const CATALOG: &str = "v1internal:fetchAvailableModels";
const SLOTS: std::ops::RangeInclusive<u16> = 334..=399;
const OUTPUT_RESERVE: u64 = 40_000;
const CLOUD_HEADERS: &[&str] = &[
    "authorization",
    "accept",
    "content-type",
    "content-encoding",
    "user-agent",
    "x-goog-api-client",
    "x-goog-user-project",
    "x-goog-request-params",
    "x-goog-ext-525006001-bin",
    "x-client-data",
];
const CLOUD_RESPONSE: &[&str] = &[
    "content-type",
    "content-encoding",
    "retry-after",
    "www-authenticate",
    "x-request-id",
];
const CLOUD_FAILED: &str = "Could not reach the Antigravity service.";
const SHELL_BUFFER: usize = 16 * 1024;
const MAX_BODY: usize = 128 * 1024 * 1024;
const MAX_EVENT: usize = 8 * 1024 * 1024;
const MODEL_ERROR: &str = "Select 1–32 distinct chat models or combos allowed by this key.";
const NOT_LOCAL: &str = "Open the dashboard on the computer running Antigravity.";
const DISABLED: &str = "Desktop integration is off";
const READ: &str = "SELECT value FROM kv WHERE scope='antigravityDesktop' AND key='desktop'";

pub(super) fn router() -> Router<SqlitePool> {
    Router::new()
        .route(
            SETTINGS,
            auto_options!(get(settings).post(settings).delete(settings)),
        )
        .route(
            &format!("{PREFIX}/{{*path}}"),
            auto_options!(get(request).post(request)),
        )
}

fn installed(home: &Path) -> bool {
    if cfg!(target_os = "macos") {
        let path = "Applications/Antigravity.app/Contents/Resources/bin/language_server";
        home.join(path).is_file() || Path::new("/").join(path).is_file()
    } else {
        home.join(".local/bin/antigravity").is_file()
            || [
                "/opt/Antigravity/antigravity",
                "/opt/antigravity/antigravity",
                "/usr/bin/antigravity",
            ]
            .iter()
            .any(|name| Path::new(name).is_file())
    }
}

fn conflict() -> Result<bool> {
    use crate::lib::mitm::dns;
    let hosts = dns::hosts_for("antigravity").ok_or(FAILED)?;
    let content = std::fs::read_to_string(dns::hosts_file_path()).map_err(|_| FAILED)?;
    Ok(content.lines().any(|line| {
        line.split('#')
            .next()
            .unwrap_or_default()
            .split_whitespace()
            .skip(1)
            .any(|name| hosts.iter().any(|host| host.eq_ignore_ascii_case(name)))
    }))
}

fn local_key(home: &Path, config: &Value) -> Result<Option<Vec<u8>>> {
    match home.join(".9router").symlink_metadata() {
        Ok(meta) => check(
            meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
        )?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(FAILED),
    }
    let Some(bytes) = store::load(home, FILE).map_err(|_| FORMAT)? else {
        return Ok(None);
    };
    check(store::managed_mode(home, FILE).map_err(|_| FORMAT)? == PRIVATE)?;
    let token = std::str::from_utf8(&bytes)
        .map_err(|_| FORMAT)?
        .strip_suffix('\n')
        .ok_or(FORMAT)?;
    check(valid_token(token, config))?;
    Ok(Some(bytes))
}

fn valid_token(text: &str, config: &Value) -> bool {
    use subtle::ConstantTimeEq;
    text.len() == 64
        && text.bytes().all(|b| b.is_ascii_hexdigit())
        && config["tokenHash"]
            .as_str()
            .is_some_and(|expected| bool::from(hash(text).as_bytes().ct_eq(expected.as_bytes())))
}

fn endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}{PREFIX}")
}

fn shell() -> Option<std::path::PathBuf> {
    use std::{ffi::CStr, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    if let Some(value) = env::var_os("SHELL").filter(|v| !v.is_empty()) {
        return Some(value.into());
    }
    let mut entry = MaybeUninit::<libc::passwd>::uninit();
    let mut found = std::ptr::null_mut();
    let size = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
    let mut buf = vec![
        0;
        if size > 0 {
            (size as usize).min(MAX_CONFIG_BYTES as usize)
        } else {
            SHELL_BUFFER
        }
    ];
    let rc = unsafe {
        libc::getpwuid_r(
            libc::geteuid(),
            entry.as_mut_ptr(),
            buf.as_mut_ptr(),
            buf.len(),
            &mut found,
        )
    };
    if rc != 0 || found.is_null() {
        return None;
    }
    let path = unsafe { (*found).pw_shell };
    if path.is_null() {
        return None;
    }
    Some(std::ffi::OsStr::from_bytes(unsafe { CStr::from_ptr(path) }.to_bytes()).into())
}

fn login_profile(home: &Path) -> Result<&'static str> {
    let shell = shell().ok_or(PROFILE_ERROR)?;
    match shell.file_name().and_then(|v| v.to_str()) {
        Some("zsh")
            if env::var_os("ZDOTDIR").is_none_or(|d| d.is_empty() || Path::new(&d) == home) =>
        {
            Ok(ZSH_PROFILE)
        }
        Some("bash") => {
            for name in BASH_PROFILES {
                match home.join(name).symlink_metadata() {
                    Ok(_) => return Ok(name),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(_) => return Err(FORMAT),
                }
            }
            Ok(".profile")
        }
        _ => Err(PROFILE_ERROR),
    }
}

fn saved_profile(config: &Value) -> Result<Option<&'static str>> {
    if config.is_null() {
        return Ok(None);
    }
    for (name, len) in [("healthId", 32), ("revision", 32), ("tokenHash", 64)] {
        check(config[name].as_str().is_some_and(|v| {
            v.len() == len
                && v.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }))?;
    }
    check(
        config["port"]
            .as_u64()
            .is_some_and(|n| (1..=u16::MAX as u64).contains(&n)),
    )?;
    if config["mode"] == "explicit" && config.get("profile").is_none() {
        return Ok(None);
    }
    check(config.get("mode").is_none() && config["created"].is_boolean())?;
    BASH_PROFILES
        .into_iter()
        .chain([ZSH_PROFILE])
        .find(|name| config["profile"] == *name)
        .map(Some)
        .ok_or(PROFILE_ERROR)
}

fn startup_block(config: &Value) -> Result<String> {
    saved_profile(config)?.ok_or(PROFILE_ERROR)?;
    let health = config["healthId"].as_str().ok_or(FORMAT)?;
    let base = endpoint(config["port"].as_u64().ok_or(FORMAT)? as u16);
    Ok(format!(
        r#"
{START}
if [ "${{ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}}" = 1 ] && [ -z "${{CLOUD_CODE_URL:-}}${{GOOGLE_GEMINI_BASE_URL:-}}${{GEMINI_API_KEY:-}}${{AGY_LLM_GATEWAY_URL:-}}" ]; then
  if [ "$(command curl -q -fsS --noproxy '*' --max-time 3 '{base}/health' 2>/dev/null)" = '{health}' ] && IFS= read -r _nine_ag_key < "$HOME/{FILE}"; then
    export CLOUD_CODE_URL='{base}' GOOGLE_GEMINI_BASE_URL='{base}' GEMINI_API_KEY="$_nine_ag_key"
    export JETSKI_MCP_ENV_RESTORE_PREFIX=NINE_AG_PREVIOUS_ JETSKI_MCP_ENV_RESTORE_VARS=CLOUD_CODE_URL,GOOGLE_GEMINI_BASE_URL,GEMINI_API_KEY
  fi
  unset _nine_ag_key
fi
{FINISH}
"#
    ))
}

struct Profile {
    before: Option<Vec<u8>>,
    original: String,
    attached: bool,
    mode: u32,
}

impl Profile {
    fn load(home: &Path, name: &str, config: &Value) -> Result<Self> {
        let before = store::load(home, name).map_err(|_| FORMAT)?;
        let mode = if before.is_some() {
            store::managed_mode(home, name).map_err(|_| FORMAT)?
        } else {
            PRIVATE
        };
        let text =
            std::str::from_utf8(before.as_deref().unwrap_or_default()).map_err(|_| FORMAT)?;
        if text.contains('\0') {
            return Err(FORMAT);
        }
        let marked = |v: &str| v.contains(START) || v.contains(FINISH);
        let attached = marked(text);
        let original = if attached {
            if saved_profile(config)? != Some(name) {
                return Err(EDITED);
            }
            let block = startup_block(config)?;
            let rest = text.replacen(&block, "", 1);
            if marked(&rest) {
                return Err(EDITED);
            }
            rest
        } else {
            text.to_owned()
        };
        Ok(Self {
            before,
            original,
            attached,
            mode,
        })
    }
}

fn prerequisite(installed: bool, mitm: bool) -> Result<()> {
    if !installed || mitm {
        return Err("Check the Desktop installation and turn off Antigravity DNS first.");
    }
    if !["/usr/bin/curl", "/usr/local/bin/curl"].iter().any(|p| {
        Path::new(p)
            .metadata()
            .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
    }) {
        return Err("Install curl so Antigravity can check whether 9Router is running.");
    }
    Ok(())
}

fn selected(config: &Value) -> Result<Vec<String>> {
    let list = config["models"].as_array().ok_or(MODEL_ERROR)?;
    if list.is_empty() || list.len() > MAX_MODELS {
        return Err(MODEL_ERROR);
    }
    let ids = list
        .iter()
        .map(|v| model_id(v).map(str::to_owned).map_err(|_| MODEL_ERROR))
        .collect::<Result<Vec<_>>>()?;
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(MODEL_ERROR);
    }
    Ok(ids)
}

async fn read(pool: &SqlitePool) -> Result<Value> {
    sqlx::query_scalar::<_, String>(READ)
        .fetch_optional(pool)
        .await
        .map_err(|_| FAILED)?
        .as_deref()
        .map(parse)
        .transpose()
        .map(|v| v.unwrap_or_default())
}

async fn access(pool: &SqlitePool, config: &Value) -> Result<(Option<String>, Vec<String>)> {
    let settings = crate::db::get_settings(pool).await.map_err(|_| FAILED)?;
    let key = match config.get("keyId") {
        Some(Value::String(id)) if !id.is_empty() => Some(
            keys::cli_key(pool, id)
                .await
                .map_err(|_| FAILED)?
                .ok_or(KEY_ERROR)?,
        ),
        Some(Value::Null) if settings["requireApiKey"] == false => None,
        _ => return Err(KEY_ERROR),
    };
    let models = crate::sse::desktop_models(pool, key.as_deref(), &selected(config)?)
        .await
        .map_err(|_| KEY_ERROR)?;
    Ok((key, models))
}

pub(super) async fn status(pool: &SqlitePool, port: u16) -> Result<Value> {
    let config = read(pool).await?;
    let previous = config.clone();
    let (installed, mitm, profile, present, problem, can_restore) =
        tokio::task::spawn_blocking(move || {
            let home = env::home_dir().ok_or(FAILED)?;
            let saved = saved_profile(&previous)?;
            let installed = installed(&home);
            let mitm = conflict()?;
            let current = login_profile(&home);
            let name = saved.or(current.ok());
            let key = local_key(&home, &previous).map_err(|_| KEY_FILE_ERROR);
            let snapshot = if installed || saved.is_some() {
                name.map(|n| Profile::load(&home, n, &previous)).transpose()
            } else {
                Ok(None)
            };
            let can_restore =
                !previous.is_null() && key.is_ok() && (saved.is_none() || snapshot.is_ok());
            let available = (|| {
                let has_key = key?.is_some();
                let profile = snapshot?;
                if saved.is_some_and(|v| current != Ok(v)) {
                    return Err(PROFILE_ERROR);
                }
                current?;
                if !installed || mitm {
                    return Ok(false);
                }
                prerequisite(installed, mitm)?;
                Ok(has_key && profile.is_some_and(|v| v.attached))
            })();
            Ok::<_, &'static str>((
                installed,
                mitm,
                name.map(|v| format!("~/{v}")),
                available.unwrap_or(false),
                available.err(),
                can_restore,
            ))
        })
        .await
        .map_err(|_| FAILED)??;
    let required =
        crate::db::get_settings(pool).await.map_err(|_| FAILED)?["requireApiKey"] != false;
    let (models, problem) = match selected(&config) {
        Ok(models) => (models, problem),
        Err(_) if config.is_null() => (Vec::new(), problem),
        Err(_) => (Vec::new(), problem.or(Some("Restore the previous settings before selecting new models. The saved list cannot be read safely."))),
    };
    let valid = present
        && config["port"] == port
        && access(pool, &config)
            .await
            .is_ok_and(|(_, allowed)| allowed == models);
    Ok(
        json!({"installed":installed,"has9Router":valid && !mitm,"mitm":mitm,"canRestore":can_restore,"requiresKey":required,
        "profile":profile,"problem":problem,"legacyEndpoint":config["mode"]=="explicit","endpoint":endpoint(port),"revision":config["revision"].as_str(),"models":models,
        "configuredKey":config["keyId"].as_str().map(|id|json!({"id":id,"masked":if valid {"••••"} else {"Unavailable"}}))}),
    )
}

async fn settings(
    State(pool): State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    Extension(auth): Extension<AuthState>,
    Extension(BoundPort(port)): Extension<BoundPort>,
    req: Request,
) -> Response {
    let failure = crate::api::assets::failure;
    let write = !matches!(*req.method(), Method::GET | Method::HEAD);
    if !cowork_origin(&peer, req.headers(), write)
        || write && !keys::same_origin(req.headers())
        || auth.active_session(req.headers()).await.is_none()
    {
        return failure(StatusCode::FORBIDDEN, NOT_LOCAL);
    }
    if write {
        if !crate::proxy::header(req.headers(), "content-type")
            .and_then(|s| s.split(';').next())
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
        {
            return failure(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected JSON");
        }
        let restore = req.method() == Method::DELETE;
        let Ok(bytes) = to_bytes(req.into_body(), MAX_CONFIG_BYTES as usize).await else {
            return failure(StatusCode::BAD_REQUEST, INVALID);
        };
        let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
            return failure(StatusCode::BAD_REQUEST, INVALID);
        };
        if !matches!(data.get("revision"), Some(Value::Null | Value::String(_))) {
            return failure(StatusCode::BAD_REQUEST, "Refresh Desktop settings before applying.");
        }
        let writer = pool.clone();
        if let Err(msg) = tokio::spawn(async move { update(&writer, port, restore, data).await })
            .await
            .unwrap_or(Err(FAILED))
        {
            return failure(
                match msg {
                    FAILED => StatusCode::INTERNAL_SERVER_ERROR,
                    CONFLICT | FORMAT | EDITED | KEY_FILE_ERROR | PROFILE_ERROR => {
                        StatusCode::CONFLICT
                    }
                    _ => StatusCode::BAD_REQUEST,
                },
                msg,
            );
        }
    }
    match status(&pool, port).await {
        Ok(value) => response(StatusCode::OK, value),
        Err(msg) => failure(StatusCode::CONFLICT, msg),
    }
}

async fn update(pool: &SqlitePool, port: u16, restore: bool, data: Value) -> Result<()> {
    static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _writer = WRITER.lock().await;
    let config = read(pool).await?;
    check(
        data.get("revision") == Some(&config["revision"])
            && (config.is_null() || config["revision"].is_string()),
    )?;
    saved_profile(&config)?;
    if restore && config.is_null() {
        return Ok(());
    }
    let models = if restore {
        vec![]
    } else {
        let models = selected(&data)?;
        let (_, allowed) = access(pool, &data).await?;
        if allowed != models {
            return Err(MODEL_ERROR);
        }
        crate::ModelOps::cli_caps(pool, &models.iter().map(String::as_str).collect::<Vec<_>>())
            .await
            .map_err(|_| MODEL_ERROR)?;
        models
    };
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| FAILED)?;
    let current = sqlx::query_scalar::<_, String>(READ)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| FAILED)?;
    check(
        current
            .as_deref()
            .map(parse)
            .transpose()?
            .unwrap_or_default()
            == config,
    )?;
    let plan = tokio::task::spawn_blocking(move || {
        let _guard = WRITE.lock().map_err(|_| FAILED)?;
        DesktopPlan::prepare(&config, &data, port, restore, models)
    })
    .await
    .map_err(|_| FAILED)??;
    if let Some(record) = &plan.record {
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('antigravityDesktop','desktop',?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").bind(record.to_string()).execute(&mut *tx).await.map_err(|_|FAILED)?;
    } else {
        sqlx::query("DELETE FROM kv WHERE scope='antigravityDesktop' AND key='desktop'")
            .execute(&mut *tx)
            .await
            .map_err(|_| FAILED)?;
    }
    let undo = tokio::task::spawn_blocking(move || plan.apply())
        .await
        .map_err(|_| FAILED)??;
    if tx.commit().await.is_err() {
        tokio::task::spawn_blocking(move || undo.apply())
            .await
            .map_err(|_| FAILED)??;
        return Err(FAILED);
    }
    Ok(())
}

struct DesktopPlan {
    home: std::path::PathBuf,
    _lock: std::fs::File,
    changes: Vec<Change>,
    modes: Vec<(String, u32)>,
    record: Option<Value>,
}

impl DesktopPlan {
    fn prepare(
        config: &Value,
        data: &Value,
        port: u16,
        restore: bool,
        models: Vec<String>,
    ) -> Result<Self> {
        let home = env::home_dir().ok_or(FAILED)?;
        let lock = store::lock_home(&home).map_err(|_| FAILED)?.ok_or(FAILED)?;
        let saved = saved_profile(config)?;
        let name = if restore {
            saved
        } else {
            prerequisite(installed(&home), conflict()?)?;
            let profile = login_profile(&home)?;
            if saved.is_some_and(|v| v != profile) {
                return Err(PROFILE_ERROR);
            }
            if let Some(displayed) = data.get("profile") {
                check(displayed.as_str() == Some(format!("~/{profile}").as_str()))?;
            }
            Some(profile)
        };
        let before = local_key(&home, config).map_err(|_| KEY_FILE_ERROR)?;
        let after = if restore {
            None
        } else if before.is_some() && saved.is_some() {
            before.clone()
        } else {
            Some(
                format!(
                    "{}\n",
                    crate::lib::auth::random_secret().map_err(|_| FAILED)?
                )
                .into_bytes(),
            )
        };
        let mut plan = Self {
            home,
            _lock: lock,
            changes: Vec::new(),
            modes: Vec::new(),
            record: None,
        };
        if before != after {
            plan.push(FILE, before, after.clone(), PRIVATE);
        }
        let Some(name) = name else {
            return Ok(plan);
        };
        let profile = Profile::load(&plan.home, name, config)?;
        let updated = if let Some(key) = after {
            let created = config["created"]
                .as_bool()
                .unwrap_or(profile.before.is_none());
            let health = if saved.is_some() {
                config["healthId"].clone()
            } else {
                json!(uuid::Uuid::new_v4().simple().to_string())
            };
            let record = json!({"models":models,"keyId":data["keyId"],"profile":name,"created":created,"port":port,
                "tokenHash":hash(key.trim_ascii()),"revision":uuid::Uuid::new_v4().simple().to_string(),"healthId":health});
            let block = startup_block(&record)?;
            plan.record = Some(record);
            if profile.attached && config["port"] == port {
                return Ok(plan);
            }
            Some((profile.original + &block).into_bytes())
        } else if !profile.attached {
            return Ok(plan);
        } else if profile.original.is_empty() && config["created"] == true {
            None
        } else {
            Some(profile.original.into_bytes())
        };
        plan.push(name, profile.before, updated, profile.mode);
        Ok(plan)
    }

    fn push(&mut self, path: &str, before: Option<Vec<u8>>, after: Option<Vec<u8>>, mode: u32) {
        self.modes.push((path.to_owned(), mode));
        self.changes.push(Change {
            path: path.to_owned(),
            before,
            after,
        });
    }

    fn apply(mut self) -> Result<Self> {
        let undo = self
            .changes
            .iter()
            .map(|c| Change {
                path: c.path.clone(),
                before: c.after.clone(),
                after: c.before.clone(),
            })
            .collect();
        store::commit_with_modes(&self.home, self.changes, &self.modes, true).map_err(
            |e| match e.kind() {
                std::io::ErrorKind::InvalidData => CONFLICT,
                std::io::ErrorKind::PermissionDenied => FORMAT,
                _ => FAILED,
            },
        )?;
        self.changes = undo;
        Ok(self)
    }
}

fn wire(model: &str) -> String {
    format!("9r-{}", &hash(model)[..24])
}
fn failure(code: StatusCode, message: &str) -> Response {
    response(
        code,
        json!({"error":{"code":code.as_u16(),"message":message}}),
    )
}

fn append_models(catalog: &mut Value, models: &[String], caps: &[Value]) -> Option<()> {
    let native = catalog.get("models")?.as_object()?;
    let used: HashSet<_> = native
        .values()
        .chain(
            catalog
                .get("groupedModels")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|v| v.values()),
        )
        .filter_map(|entry| entry["model"].as_str())
        .collect();
    let mut slots = SLOTS
        .map(|n| format!("MODEL_PLACEHOLDER_M{n}"))
        .filter(|v| !used.contains(v.as_str()));
    let defaults = crate::ModelOps::infer_capabilities("", "");
    let mut additions = Vec::new();
    for (model, cap) in models.iter().zip(caps) {
        let id = wire(model);
        let key = format!("9router/{id}");
        if native.contains_key(&key) || catalog["groupedModels"].get(&key).is_some() {
            continue;
        }
        let Some(slot) = slots.next() else {
            break;
        };
        let limit = |name: &str| {
            cap[name]
                .as_u64()
                .filter(|n| *n > 0)
                .or_else(|| defaults[name].as_u64())
        };
        let output = limit("maxOutput")?;
        let context = limit("contextWindow")?.checked_add(OUTPUT_RESERVE.max(output))?;
        let vision = cap["vision"] == true;
        let reasoning = cap["reasoning"] == true;
        let mut mime = json!({"text/plain":true});
        if vision {
            for format in ["image/jpeg", "image/png", "image/gif", "image/webp"] {
                mime[format] = true.into();
            }
        }
        additions.push((key,json!({
            "model":slot, "modelUrl":format!("gemini-api://{id}"), "displayName":format!("9Router · {model}"),
            "recommended":true,"maxTokens":context,"maxOutputTokens":output,"supportsImages":vision,
            "supportedMimeTypes":mime,"supportsThinking":reasoning,"supportsThoughtCirculation":reasoning,
            "apiProvider":"API_PROVIDER_GOOGLE_GEMINI","modelProvider":"MODEL_PROVIDER_GOOGLE",
            "toolFormatterType":"TOOL_FORMATTER_TYPE_NONE"
        })));
    }
    if additions.is_empty() {
        return None;
    }
    let sorts = list_field(catalog, "agentModelSorts")?;
    if sorts.is_empty() {
        sorts.push(json!({"displayName":"Recommended"}));
    }
    let pos = sorts
        .iter()
        .position(|sort| {
            sort["displayName"]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case("recommended"))
        })
        .unwrap_or(0);
    let groups = list_field(&mut sorts[pos], "groups")?;
    if groups.is_empty() {
        groups.push(json!({"displayName":"Models"}));
    }
    let ids = list_field(&mut groups[0], "modelIds")?;
    for (key, _) in &additions {
        if !ids.iter().any(|v| v.as_str() == Some(key.as_str())) {
            ids.push(json!(key));
        }
    }
    catalog["models"].as_object_mut()?.extend(additions);
    Some(())
}

fn list_field<'a>(parent: &'a mut Value, name: &str) -> Option<&'a mut Vec<Value>> {
    let entry = parent.as_object_mut()?.entry(name).or_insert(Value::Null);
    if entry.is_null() {
        *entry = Value::Array(Vec::new());
    }
    entry.as_array_mut()
}

async fn catalog_body(pool: &SqlitePool, config: &Value, bytes: &[u8]) -> Option<bytes::Bytes> {
    let mut catalog: Value = serde_json::from_slice(bytes).ok()?;
    let (_, models) = access(pool, config).await.ok()?;
    if models.is_empty() {
        return None;
    }
    let caps =
        crate::ModelOps::cli_caps(pool, &models.iter().map(String::as_str).collect::<Vec<_>>())
            .await
            .ok()?;
    append_models(&mut catalog, &models, &caps)?;
    serde_json::to_vec(&catalog).ok().map(bytes::Bytes::from)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = crate::proxy::header(headers, "authorization")?.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer")
        && !token.is_empty()
        && !token.contains(char::is_whitespace))
    .then_some(token)
}

fn desktop_key(req: &Request, config: &Value) -> bool {
    let mut found = false;
    for name in ["x-goog-api-key", "authorization"] {
        if !req.headers().contains_key(name) {
            continue;
        }
        let token = if name == "authorization" {
            bearer(req.headers())
        } else {
            crate::proxy::header(req.headers(), name)
        };
        if !token.is_some_and(|v| valid_token(v, config)) {
            return false;
        }
        found = true;
    }
    let mut query_key = false;
    for (k, v) in url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()) {
        if k != "key" {
            continue;
        }
        if query_key || !valid_token(&v, config) {
            return false;
        }
        query_key = true;
    }
    found || query_key
}

async fn cloud(
    pool: &SqlitePool,
    config: &Value,
    mut req: Request,
    path: &str,
) -> Result<Response> {
    static METHOD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\Av1internal(?::[a-zA-Z0-9_.-]+|(?:/[a-zA-Z0-9_.:-]+)+)\z")
            .expect("Cloud method")
    });
    if !METHOD.is_match(path) || path.split('/').any(|v| matches!(v, "." | "..")) {
        return Ok(failure(StatusCode::NOT_FOUND, "Unknown Cloud Code method"));
    }
    let forbidden = || failure(StatusCode::FORBIDDEN, "Unexpected Cloud Code credentials");
    if req.headers().contains_key(header::AUTHORIZATION) {
        let Some(token) = bearer(req.headers()) else {
            return Ok(forbidden());
        };
        if token.starts_with("sk-")
            || valid_token(token, config)
            || (token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Ok(forbidden());
        }
        if let Some(value) = req.headers_mut().get_mut(header::AUTHORIZATION) {
            value.set_sensitive(true);
        }
    }
    let host = crate::lib::mitm::dns::hosts_for("antigravity")
        .and_then(|v| v.first())
        .ok_or(FAILED)?;
    let mut url = url::Url::parse(&format!("https://{host}/{path}")).map_err(|_| FAILED)?;
    if let Some(query) = req.uri().query() {
        if url::form_urlencoded::parse(query.as_bytes()).any(|(name, value)| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "key"
                    | "api_key"
                    | "access_token"
                    | "oauth_token"
                    | "authorization"
                    | "x-goog-api-key"
            ) || valid_token(&value, config)
        }) {
            return Ok(forbidden());
        }
        url.set_query(Some(query));
    }
    if env::var("OFFLINE").is_ok_and(|s| matches!(s.as_str(), "1" | "true")) {
        return Err(CLOUD_FAILED);
    }
    let catalog = path == CATALOG && req.method() == Method::POST;
    let req = req.map(|body| Body::new(http_body_util::Limited::new(body, MAX_BODY)));
    let res = forward(req, url, CLOUD_HEADERS, CLOUD_RESPONSE, false).await?;
    if !catalog
        || res.status() != StatusCode::OK
        || res
            .headers()
            .get(header::CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
    {
        return Ok(res);
    }
    let (parts, body) = res.into_parts();
    let mut source = body.into_data_stream();
    let mut bytes = bytes::BytesMut::new();
    while let Some(chunk) = source.next().await {
        let chunk = chunk.map_err(|_| CLOUD_FAILED)?;
        if bytes.len().saturating_add(chunk.len()) > MAX_EVENT {
            let prefix = futures_util::stream::iter([Ok(bytes.freeze()), Ok(chunk)]);
            return Ok(Response::from_parts(
                parts,
                Body::from_stream(prefix.chain(source)),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = catalog_body(pool, config, &bytes)
        .await
        .unwrap_or_else(|| bytes.freeze());
    Ok(Response::from_parts(parts, Body::from(body)))
}

async fn request(
    State(pool): State<SqlitePool>,
    Extension(peer): Extension<Peer>,
    Extension(BoundPort(port)): Extension<BoundPort>,
    req: Request,
) -> Response {
    if !local_client(&req, peer, port) {
        return failure(StatusCode::FORBIDDEN, "Desktop only");
    }
    let Ok(config) = read(&pool).await else {
        return failure(StatusCode::SERVICE_UNAVAILABLE, FAILED);
    };
    let Ok(profile) = saved_profile(&config) else {
        return failure(StatusCode::CONFLICT, FORMAT);
    };
    if config["port"] != port {
        return failure(StatusCode::NOT_FOUND, DISABLED);
    }
    if !matches!(*req.method(), Method::GET | Method::POST) {
        return failure(StatusCode::METHOD_NOT_ALLOWED, "GET or POST required");
    }
    if crate::proxy::header(req.headers(), "content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .is_some_and(|v| v > MAX_BODY as u64)
    {
        return failure(StatusCode::PAYLOAD_TOO_LARGE, "Request too large");
    }
    if !matches!(tokio::task::spawn_blocking(conflict).await, Ok(Ok(false))) {
        return failure(
            StatusCode::CONFLICT,
            "Turn off Antigravity DNS before using custom models.",
        );
    }
    let method = req
        .uri()
        .path()
        .strip_prefix(PREFIX)
        .unwrap_or_default()
        .trim_start_matches('/');
    if method == "health" && req.method() == Method::GET {
        let state = config.clone();
        let ready = tokio::task::spawn_blocking(move || {
            env::home_dir().is_some_and(|home| matches!(local_key(&home, &state), Ok(Some(_))))
        })
        .await;
        if !matches!(ready, Ok(true)) {
            return failure(StatusCode::CONFLICT, KEY_FILE_ERROR);
        }
        return (
            [("cache-control", "no-store")],
            config["healthId"].as_str().unwrap_or_default().to_owned(),
        )
            .into_response();
    }
    if profile.is_some() && method.starts_with("v1internal") {
        let path = method.to_owned();
        return cloud(&pool, &config, req, &path)
            .await
            .unwrap_or_else(|_| failure(StatusCode::BAD_GATEWAY, CLOUD_FAILED));
    }
    if !desktop_key(&req, &config) {
        return failure(StatusCode::UNAUTHORIZED, "Invalid Desktop key");
    }
    let Ok((key, allowed)) = access(&pool, &config).await else {
        return failure(StatusCode::UNAUTHORIZED, KEY_ERROR);
    };
    let path = method
        .strip_prefix("v1beta/")
        .or_else(|| method.strip_prefix("v1/"))
        .unwrap_or(method);
    if req.method() == Method::GET && path == "models" {
        let models=allowed.iter().map(|id|json!({"name":format!("models/{}",wire(id)),"displayName":format!("9Router · {id}"),"supportedGenerationMethods":["generateContent","streamGenerateContent","countTokens"]})).collect::<Vec<_>>();
        return response(StatusCode::OK, json!({"models":models}));
    }
    let Some((id, action)) = path.strip_prefix("models/").and_then(|p| p.split_once(':')) else {
        return failure(StatusCode::NOT_FOUND, "Unknown operation");
    };
    if req.method() != Method::POST
        || !matches!(
            action,
            "generateContent" | "streamGenerateContent" | "countTokens"
        )
    {
        return failure(StatusCode::NOT_FOUND, "Unknown operation");
    }
    let Some(model) = allowed.iter().find(|m| wire(m) == id) else {
        return failure(StatusCode::FORBIDDEN, MODEL_ERROR);
    };
    let stream = action == "streamGenerateContent";
    let count = action == "countTokens";
    let sse = url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
        .any(|(k, v)| k == "alt" && v == "sse")
        || crate::proxy::header(req.headers(), "accept")
            .is_some_and(|s| s.contains("text/event-stream"));
    let Ok(bytes) = to_bytes(req.into_body(), MAX_BODY).await else {
        return failure(StatusCode::PAYLOAD_TOO_LARGE, "Cannot read request");
    };
    let Ok(mut body) = serde_json::from_slice::<Value>(&bytes) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid request");
    };
    if count && body["generateContentRequest"].is_object() {
        body = body["generateContentRequest"].take();
    }
    if !body["contents"].is_array() {
        return failure(StatusCode::BAD_REQUEST, "Expected Gemini contents");
    }
    if count {
        return response(StatusCode::OK, json!({"totalTokens":input_tokens(&body)}));
    }
    if body["systemInstruction"].is_null() && !body["system_instruction"].is_null() {
        body["systemInstruction"] = body["system_instruction"].take();
    }
    for tool in body["tools"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .filter(|t| t.is_object())
    {
        for item in tool["functionDeclarations"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|t| t.is_object())
        {
            if item["parameters"].is_null() && !item["parametersJsonSchema"].is_null() {
                item["parameters"] = item["parametersJsonSchema"].take();
            }
        }
    }
    let Ok(payload) = RequestFormat::gemini_rtk_chat(
        &json!({"userAgent":"antigravity","request":body}),
        model,
        stream,
    ) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid attachment or tool");
    };
    if !payload.is_object() {
        return failure(StatusCode::BAD_REQUEST, "Invalid message");
    }
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        header::USER_AGENT,
        HeaderValue::from_static("Antigravity Desktop"),
    );
    if let Some(key) = key {
        let Ok(mut value) = HeaderValue::from_str(&format!("Bearer {key}")) else {
            return failure(StatusCode::UNAUTHORIZED, KEY_ERROR);
        };
        value.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, value);
    }
    let res = match crate::sse::desktop_chat(&pool, &headers, payload).await {
        Ok(res) => res,
        Err(err) => return err.into_response(),
    };
    if !res.status().is_success() {
        return res;
    }
    let streaming = stream
        && crate::proxy::header(res.headers(), "content-type")
            .is_some_and(|s| s.starts_with("text/event-stream"));
    let mut source = res.into_body().into_data_stream();
    let converted = async_stream::stream! {
        let mut encoder=Antigravity::default();
        let mut pending=Vec::new();
        let mut started=false;
        loop {
            let chunk=match source.next().await {
                Some(Ok(bytes))=>Some(bytes),
                Some(Err(e))=>{ yield Err(e);return; }
                None=>None,
            };
            let last=chunk.is_none();
            let bytes=chunk.unwrap_or_default();
            let parts=bytes.split_inclusive(|b|streaming && *b==b'\n').chain(last.then_some(&[][..]));
            for part in parts {
                if pending.len()+part.len()>if streaming {MAX_EVENT} else {MAX_BODY} {yield Err(axum::Error::new(std::io::Error::other("Response too large")));return;}
                pending.extend_from_slice(part);
                if !last && (!streaming || !part.ends_with(b"\n")){continue;}
                let raw=std::mem::take(&mut pending);
                let data=if streaming {let Some(v)=raw.strip_prefix(b"data:") else{continue};v.trim_ascii()}else{raw.trim_ascii()};
                if data.is_empty()||data==b"[DONE]"{continue;}
                let Ok(mut event)=serde_json::from_slice::<Value>(data) else {yield Err(axum::Error::new(std::io::Error::other("Invalid response")));return;};
                if !streaming {for choice in event.get_mut("choices").and_then(Value::as_array_mut).into_iter().flatten().filter(|c|c.is_object()) {
                    choice["delta"]=choice["message"].take();
                    if let Some(calls)=choice["delta"].get_mut("tool_calls").and_then(Value::as_array_mut) {
                        for (index,call) in calls.iter_mut().enumerate().filter(|(_,call)|call.is_object()) {call["index"]=json!(index);}
                    }
                    if choice["finish_reason"].is_null(){choice["finish_reason"]=json!("stop");}
                }}
                let item=if !event["error"].is_null(){event}else if let Some(mut converted)=encoder.push(&event,None){
                    if converted["response"].is_null(){converted}else{converted["response"].take()}
                }else{continue};
                let frame=if stream && sse {format!("data: {item}\n\n")}else if stream {format!("{}{item}",if started{","}else{"["})}else{item.to_string()};
                started=true;yield Ok(frame);
            }
            if last {break;}
        }
        if stream && !sse {yield Ok(if started{"]".to_owned()}else{"[]".to_owned()});}
        else if !started {yield Err(axum::Error::new(std::io::Error::other("Missing model response")));}
    };
    let mime = if stream && sse {
        "text/event-stream"
    } else {
        "application/json"
    };
    (
        [("content-type", mime), ("cache-control", "no-store")],
        Body::from_stream(converted),
    )
        .into_response()
}
