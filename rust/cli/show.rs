use super::connect::OmpYaml;
use clap::Parser;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

pub(super) const LIMIT: u64 = 8 * 1024 * 1024;
pub(super) const TOOLS: &[(&str, &str, &str)] = &[
    ("claude", "Claude Code", ".claude/settings.json"),
    ("codex", "OpenAI Codex CLI", ".codex/config.toml"),
    ("opencode", "OpenCode", ".config/opencode/opencode.json"),
    ("droid", "Factory Droid", ".factory/settings.json"),
    ("crush", "Crush", ".config/crush/crush.json"),
    ("kilo", "Kilo Code CLI", ".local/share/kilo/auth.json"),
    ("cline", "Cline CLI", ".cline/data/globalState.json"),
    ("pi", "Pi", ".pi/agent/models.json"),
    ("omp", "Oh My Pi", ".omp/agent/models.yml"),
];

/// Read local settings offline. API keys are masked. OMP supports block and inline mappings and lists.
#[derive(Parser)]
#[command(bin_name = "9router show", disable_help_flag = true)]
struct Show {
    /// claude, codex, opencode, droid, crush, kilo, cline, pi, omp or all
    tool: Vec<String>,
    /// Comma-separated tool names
    #[arg(long, value_delimiter = ',')]
    tools: Vec<String>,
    /// Machine-readable output
    #[arg(long, action = clap::ArgAction::Count)]
    json: u8,
    /// Print help
    #[arg(short, long, action = clap::ArgAction::Count)]
    help: u8,
}

pub(super) fn paths(home: &Path, id: &str, relative: &str) -> Vec<PathBuf> {
    let path = home.join(relative);
    match id {
        "cline" => vec![path, home.join(".cline/data/secrets.json")],
        "pi" if matches!(path.try_exists(), Ok(false)) && home.join(".pi/models.json").exists() => {
            vec![home.join(".pi/models.json")]
        }
        "crush" => vec![
            env::var_os("XDG_CONFIG_HOME")
                .filter(|v| !v.is_empty())
                .map_or(path, |dir| PathBuf::from(dir).join("crush/crush.json")),
        ],
        _ => vec![path],
    }
}

fn read(path: &Path) -> Result<Value, &'static str> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Ok(meta) if meta.is_file() && meta.len() <= LIMIT => (),
        _ => return Err("Cannot safely read configuration"),
    }
    if path.extension().is_none_or(|ext| ext != "json") {
        return Err("TOML and YAML inspection is not supported yet");
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| "Cannot read configuration")?;
    if bytes.len() as u64 > LIMIT {
        return Err("Configuration too large");
    }
    // Permit trailing commas outside JSON strings.
    let (mut quoted, mut escaped) = (false, false);
    for i in 0..bytes.len() {
        match bytes[i] {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b',' if !quoted => {
                let next = bytes[i + 1..].iter().find(|b| !b.is_ascii_whitespace());
                if matches!(next.copied(), Some(b'}' | b']')) {
                    bytes[i] = b' ';
                }
            }
            _ => (),
        }
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid JSON configuration")
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

#[cfg(any(target_vendor = "apple", all(target_os = "linux", any(target_arch = "x86", target_arch = "x86_64", target_arch = "arm", target_arch = "aarch64", target_arch = "riscv64"))))]
fn open_omp(path: &Path) -> io::Result<fs::File> {
    use std::{
        ffi::{CString, c_char, c_int},
        os::{fd::{AsRawFd, FromRawFd}, unix::ffi::OsStrExt},
        path::Component,
    };
    unsafe extern "C" {
        fn openat(dir: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }
    // O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, plus O_DIRECTORY for parents.
    #[cfg(target_vendor = "apple")]
    const FLAGS: (c_int, c_int) = (0x100 | 0x4 | 0x1000000, 0x100000);
    #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
    const FLAGS: (c_int, c_int) = (0x8000 | 0x800 | 0x80000, 0x4000);
    #[cfg(all(target_os = "linux", not(any(target_arch = "arm", target_arch = "aarch64"))))]
    const FLAGS: (c_int, c_int) = (0x20000 | 0x800 | 0x80000, 0x10000);
    let mut parts = path.components().peekable();
    if parts.next() != Some(Component::RootDir) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut file = fs::File::open("/")?;
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        let name = CString::new(name.as_bytes())?;
        let flags = FLAGS.0 | if parts.peek().is_some() { FLAGS.1 } else { 0 };
        // SAFETY: the directory and name remain live and flags never include O_CREAT.
        let fd = unsafe { openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned file descriptor.
        file = unsafe { fs::File::from_raw_fd(fd) };
    }
    Ok(file)
}

#[cfg(not(any(windows, target_vendor = "apple", all(target_os = "linux", any(target_arch = "x86", target_arch = "x86_64", target_arch = "arm", target_arch = "aarch64", target_arch = "riscv64")))))]
fn open_omp(_: &Path) -> io::Result<fs::File> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(windows)]
use std::fs::File;
#[cfg(windows)]
const MAX_CONFIG_BYTES: u64 = LIMIT;
#[cfg(windows)]
#[path = "../src/api/cli_tools/store.rs"]
#[allow(dead_code, unused_imports)]
mod store;

#[cfg(windows)]
fn read_checked(path: &Path, limit: u64, unsafe_file: &'static str, invalid: &'static str) -> Result<String, &'static str> {
    // The store pins every directory from the drive root through the leaf's parent.
    let parent = path.parent().ok_or(unsafe_file)?;
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(unsafe_file)?;
    let bytes = store::read_config_bytes_with_limit(parent, name, limit)
        .map_err(|_| unsafe_file)?
        .unwrap_or_default();
    String::from_utf8(bytes).map_err(|_| invalid)
}

#[cfg(not(windows))]
fn read_checked(path: &Path, limit: u64, unsafe_file: &'static str, invalid: &'static str) -> Result<String, &'static str> {
    let file = match open_omp(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
        Err(_) => return Err(unsafe_file),
    };
    let meta = file.metadata().map_err(|_| unsafe_file)?;
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
        return Err(unsafe_file);
    }
    if !meta.is_file() || meta.len() > limit {
        return Err(unsafe_file);
    }
    let mut raw = String::new();
    file.take(limit + 1).read_to_string(&mut raw).map_err(|_| invalid)?;
    if raw.len() as u64 > limit {
        return Err(unsafe_file);
    }
    Ok(raw)
}

fn inspect_codex(path: &Path, record: &mut Value, menu: bool) -> Result<(), &'static str> {
    const INVALID: &str = "Invalid Codex configuration";
    let raw = read_checked(path, LIMIT, "Cannot safely read Codex configuration", INVALID)?;
    let cfg = raw.parse::<toml::Table>().map_err(|_| INVALID)?;
    let active = cfg.get("model_provider").and_then(toml::Value::as_str) == Some("9router");
    let provider = cfg.get("model_providers").and_then(|v| v.get("9router"));
    if menu {
        record["active"] = json!(active);
        record["configured"] = json!(active || provider.is_some_and(toml::Value::is_table));
        return Ok(());
    }
    if raw.is_empty() && !path.try_exists().map_err(|_| INVALID)? {
        finish(record, None, None, json!({}), None, &[]);
        return Ok(());
    }
    let base = provider.and_then(|p| p.get("base_url")).and_then(toml::Value::as_str);
    let key = provider.and_then(|p| p.get("http_headers"))
        .and_then(|h| h.get("Authorization")).and_then(toml::Value::as_str)
        .map(|auth| match auth.split_once(char::is_whitespace) {
            Some((kind, token)) if kind.eq_ignore_ascii_case("Bearer") => token.trim_start(),
            _ => auth,
        });
    let mut models = json!({});
    for (name, field) in [
        ("main", cfg.get("model")),
        ("subagent", cfg.get("agents").and_then(|a| a.get("default_subagent_model"))),
    ] {
        if let Some(model) = field.and_then(toml::Value::as_str).filter(|s| !s.is_empty()) {
            models[name] = json!(model);
        }
    }
    finish(record, base, key, models, Some(active), &[]);
    Ok(())
}

fn is_droid_id(id: &str) -> bool {
    id.strip_prefix("custom:9Router-").is_some_and(|index| {
        index == "0"
            || (!index.starts_with('0')
                && !index.starts_with('+')
                && index.parse::<usize>().is_ok())
    })
}

pub(crate) fn parse_omp(raw: &str) -> Result<Value, &'static str> {
    const INVALID: &str = "Invalid or unsupported OMP configuration";
    if raw.len() as u64 > OmpYaml::LIMIT { return Err(INVALID); }
    fn quoted(input: &str) -> Option<(String, &str)> {
        if input.starts_with('"') {
            let mut stream = serde_json::Deserializer::from_str(input).into_iter::<String>();
            let text = stream.next()?.ok()?;
            return Some((text, &input[stream.byte_offset()..]));
        }
        let mut rest = input.strip_prefix('\'')?;
        let mut text = String::new();
        loop {
            let (part, tail) = rest.split_once('\'')?;
            text.push_str(part);
            let Some(next) = tail.strip_prefix('\'') else { return Some((text, tail)) };
            text.push('\'');
            rest = next;
        }
    }

    type Parsed<T> = Result<T, &'static str>;
    fn check(depth: usize, fields: &mut usize) -> Parsed<()> {
        *fields += 1;
        if depth > OmpYaml::MAX_DEPTH || *fields > OmpYaml::MAX_FIELDS {
            return Err(INVALID);
        }
        Ok(())
    }

    fn mapping_key(input: &str, flow: bool) -> Parsed<(String, &str)> {
        let (name, rest) = if input.starts_with(['"', '\'']) {
            let (name, rest) = quoted(input).ok_or(INVALID)?;
            (name, rest.trim_start_matches(' ').strip_prefix(':').ok_or(INVALID)?)
        } else {
            let (name, rest) = input.split_once(':').ok_or(INVALID)?;
            let name = name.trim_end_matches(' ');
            if matches!(name, "-" | "---" | "...")
                || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-/".contains(&b)) {
                return Err(INVALID);
            }
            (name.to_owned(), rest)
        };
        if name.is_empty() || name.len() > OmpYaml::MAX_FIELD_BYTES
            || name.chars().any(char::is_control)
            || !(flow || rest.is_empty() || rest.starts_with(' ')) {
            return Err(INVALID);
        }
        Ok((name, rest.trim_start_matches(' ')))
    }

    fn inline<'a>(input: &'a str, depth: usize, fields: &mut usize, flow: bool) -> Parsed<(Value, &'a str)> {
        if input.starts_with(['"', '\'']) {
            let (text, tail) = quoted(input).ok_or(INVALID)?;
            return Ok((Value::String(text), tail));
        }
        if input.starts_with(['{', '[']) {
            let map = input.starts_with('{');
            let end = if map { '}' } else { ']' };
            let mut result = if map { json!({}) } else { json!([]) };
            let mut rest = input[1..].trim_start_matches(' ');
            loop {
                if let Some(tail) = rest.strip_prefix(end) {
                    return Ok((result, tail));
                }
                check(depth, fields)?;
                let (key, value) = if map { mapping_key(rest, true)? } else { (String::new(), rest) };
                let (item, tail) = inline(value, depth + 1, fields, true)?;
                if let Some(obj) = result.as_object_mut() {
                    if obj.insert(key, item).is_some() { return Err(INVALID); }
                } else {
                    result.as_array_mut().ok_or(INVALID)?.push(item);
                }
                rest = tail.trim_start_matches(' ');
                if !rest.starts_with(end) {
                    rest = rest.strip_prefix(',').ok_or(INVALID)?.trim_start_matches(' ');
                }
            }
        }
        let stop = if flow { input.find([',', '}', ']']) } else { input.find(" #") };
        let (plain, tail) = input.split_at(stop.unwrap_or(input.len()));
        let plain = plain.trim_end_matches(' ');
        if plain.is_empty() || plain.starts_with(['&', '*', '!', '|', '>', '%', '@', '`', '?', '-', '#'])
            || plain.contains(": ") || plain.ends_with(':') || (flow && plain.contains(['{', '[', '}', ']', '#'])) {
            return Err(INVALID);
        }
        let value = if matches!(plain, "null" | "Null" | "NULL" | "~") {
            Value::Null
        } else {
            Value::String(plain.to_owned())
        };
        Ok((value, tail))
    }

    fn sequence(body: &str) -> bool {
        body == "-" || body.starts_with("- ")
    }

    fn block(lines: &mut &[(usize, &str)], depth: usize, fields: &mut usize) -> Parsed<Value> {
        let &(indent, first) = lines.first().ok_or(INVALID)?;
        let list = sequence(first);
        let mut result = if list { json!([]) } else { json!({}) };
        while let Some(&(width, body)) = lines.first() {
            if width < indent { break; }
            if width != indent || sequence(body) != list { return Err(INVALID); }
            check(depth, fields)?;
            *lines = &lines[1..];
            let (name, value) = if list {
                (String::new(), body[1..].trim_start_matches(' '))
            } else {
                mapping_key(body, false)?
            };
            let item = if value.is_empty() || value.starts_with('#') {
                if lines.first().is_some_and(|&(n, _)| n > indent) {
                    block(lines, depth + 1, fields)?
                } else {
                    Value::Null
                }
            } else {
                let (item, tail) = inline(value, depth + 1, fields, false)?;
                if !tail.is_empty() && !(tail.starts_with(' ') && tail.trim_start_matches(' ').starts_with('#')) {
                    return Err(INVALID);
                }
                item
            };
            if let Some(obj) = result.as_object_mut() {
                if obj.insert(name, item).is_some() { return Err(INVALID); }
            } else {
                result.as_array_mut().ok_or(INVALID)?.push(item);
            }
        }
        Ok(result)
    }

    let mut rows = Vec::new();
    let mut ended = false;
    let mut started = false;
    for line in raw.strip_prefix('\u{feff}').unwrap_or(raw).lines() {
        if line.chars().any(char::is_control) || line.contains(['\u{2028}', '\u{2029}', '\u{feff}']) {
            return Err(INVALID);
        }
        let body = line.trim_matches(' ');
        if body.is_empty() || body.starts_with('#') { continue; }
        if ended { return Err(INVALID); }
        if line.trim_end() == "---" && !started && rows.is_empty() {
            started = true;
            continue;
        }
        if line.trim_end() == "..." {
            ended = true;
            continue;
        }
        let indent = line.trim_end_matches(' ').len() - body.len();
        // Treat a compact list mapping as a list marker followed by its indented fields.
        if let Some(item) = body.strip_prefix("- ") {
            let item = item.trim_start_matches(' ');
            if mapping_key(item, false).is_ok() {
                if rows.len() + 2 > OmpYaml::MAX_FIELDS { return Err(INVALID); }
                rows.push((indent, "-"));
                rows.push((indent + body.len() - item.len(), item));
                continue;
            }
        }
        rows.push((indent, body));
        if rows.len() > OmpYaml::MAX_FIELDS { return Err(INVALID); }
    }
    let mut lines = rows.as_slice();
    let mut fields = 0;
    let cfg = match lines {
        [] => json!({}),
        [(_, body)] if body.starts_with('{') => {
            let (cfg, tail) = inline(body, 0, &mut fields, false)?;
            if !tail.trim_matches(' ').is_empty() && !(tail.starts_with(' ') && tail.trim_start().starts_with('#')) {
                return Err(INVALID);
            }
            cfg
        }
        _ => {
            let cfg = block(&mut lines, 0, &mut fields)?;
            if !lines.is_empty() { return Err(INVALID); }
            cfg
        }
    };
    let provider = &cfg["providers"]["9router"];
    for obj in [&cfg, &cfg["providers"], provider, &provider["discovery"]] {
        if !obj.is_null() && !obj.is_object() { return Err(INVALID); }
    }
    for field in [&provider["baseUrl"], &provider["apiKey"], &provider["discovery"]["type"]] {
        if !field.is_null() && !field.is_string() { return Err(INVALID); }
    }
    Ok(cfg)
}

fn inspect_omp(path: &Path, record: &mut Value, menu: bool) -> Result<(), &'static str> {
    const UNSAFE: &str = "Cannot safely read OMP configuration";
    const INVALID: &str = "Invalid or unsupported OMP configuration";
    let raw = read_checked(path, OmpYaml::LIMIT, UNSAFE, INVALID)?;
    let cfg = parse_omp(&raw)?;
    let provider = &cfg["providers"]["9router"];
    if menu {
        record["configured"] = json!(provider.is_object());
        return Ok(());
    }
    let base = provider["baseUrl"].as_str();
    let key = provider["apiKey"].as_str();
    let proxy = provider["discovery"]["type"] == "proxy";
    let models = if proxy {
        json!({"main":"(all server models, via discovery)"})
    } else {
        json!({})
    };
    finish(record, base, key, models, None, &[]);
    Ok(())
}

// Keep the connect menu's stricter ownership and provider-presence checks.
pub(super) fn inspect(id: &str, files: &[PathBuf], record: &mut Value) -> Result<(), &'static str> {
    inspect_tool(id, files, record, true)
}

fn inspect_tool(id: &str, files: &[PathBuf], record: &mut Value, menu: bool) -> Result<(), &'static str> {
    if id == "codex" {
        return inspect_codex(&files[0], record, menu);
    }
    if id == "omp" {
        return inspect_omp(&files[0], record, menu);
    }
    let cfg = read(&files[0])?;
    let secrets = files
        .get(1)
        .map(|p| read(p))
        .transpose()?
        .unwrap_or_default();
    let mut models = json!({});
    let mut active = None;
    let mut extra_keys = Vec::new();
    let mut add = |name: &str, value: &Value| {
        if let Some(s) = text(value) {
            models[name] = json!(s);
        }
    };
    let (base, key) = match id {
        "claude" => {
            let e = &cfg["env"];
            add("main", &e["ANTHROPIC_MODEL"]);
            for tier in ["fable", "opus", "sonnet", "haiku"] {
                let field = format!("ANTHROPIC_DEFAULT_{}_MODEL", tier.to_uppercase());
                add(tier, &e[field.as_str()]);
            }
            (&e["ANTHROPIC_BASE_URL"], &e["ANTHROPIC_AUTH_TOKEN"])
        }
        "opencode" => {
            let p = &cfg["provider"]["9router"];
            add("main", &cfg["model"]);
            add("explorer", &cfg["agent"]["explorer"]["model"]);
            if let Some(map) = p["models"].as_object() {
                add(
                    "available",
                    &json!(map.keys().cloned().collect::<Vec<_>>().join(", ")),
                );
            }
            active = Some(text(&cfg["model"]).is_some_and(|m| m.starts_with("9router/")));
            (&p["options"]["baseURL"], &p["options"]["apiKey"])
        }
        "cline" => {
            add("act", &cfg["openAiModelId"]);
            add("plan", &cfg["planModeOpenAiModelId"]);
            active = Some(cfg["actModeApiProvider"] == "openai");
            (&cfg["openAiBaseUrl"], &secrets["openAiApiKey"])
        }
        "kilo" => {
            let p = &cfg["openai-compatible"];
            add("main", &p["model"]);
            (&p["baseUrl"], &p["apiKey"])
        }
        "droid" => {
            let rows: Vec<_> = cfg["customModels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m["id"].as_str().is_some_and(|id| {
                    if menu { is_droid_id(id) } else { id.starts_with("custom:9Router") }
                }))
                .collect();
            extra_keys.extend(rows.iter().filter_map(|m| text(&m["apiKey"])));
            let p = rows.first().copied().unwrap_or(&Value::Null);
            add("main", &p["model"]);
            if rows.len() > 1 {
                let ids: Vec<_> = rows.iter().filter_map(|m| text(&m["model"])).collect();
                add("available", &json!(ids.join(", ")));
            }
            (&p["baseUrl"], &p["apiKey"])
        }
        "pi" | "crush" => {
            let p = &cfg["providers"]["9router"];
            let ids: Vec<_> = p["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| {
                    if id == "pi" && m.is_string() {
                        text(m)
                    } else {
                        text(&m["id"])
                    }
                })
                .collect();
            if let Some(first) = ids.first() {
                add("main", &json!(first));
            }
            if id == "pi" && ids.len() > 1 {
                add("available", &json!(ids.join(", ")));
            }
            if id == "crush" {
                (&p["base_url"], &p["api_key"])
            } else {
                (&p["baseUrl"], &p["apiKey"])
            }
        }
        _ => (&Value::Null, &Value::Null),
    };
    finish(record, text(base), text(key), models, active, &extra_keys);
    Ok(())
}

fn finish(
    record: &mut Value,
    base: Option<&str>,
    key: Option<&str>,
    mut models: Value,
    active: Option<bool>,
    extra_keys: &[&str],
) {
    let key = key.filter(|s| !s.trim().is_empty());
    let safe = |s: &str| {
        !s.chars().any(char::is_control)
            && !key.is_some_and(|k| s.contains(k.trim()))
            && !extra_keys.iter().any(|k| s.contains(k.trim()))
    };
    let base = base.filter(|s| !s.trim().is_empty()).map(|s| {
        let Ok(url) = url::Url::parse(s) else {
            return "[redacted]";
        };
        if safe(s)
            && matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.path(), "/" | "/v1" | "/v1/")
            && !s.contains("..")
            && !s.contains('%')
        {
            s
        } else {
            "[redacted]"
        }
    });
    if let Some(map) = models.as_object_mut() {
        for value in map.values_mut() {
            if text(value).is_none_or(|s| !safe(s) || s.contains("://")) {
                *value = json!("[redacted]");
            }
        }
    }
    record["configured"] = json!(base.is_some() || key.is_some() || models != json!({}));
    record["baseUrl"] = json!(base);
    record["apiKey"] = json!(key.map(|_| "****"));
    record["models"] = models;
    if let Some(active) = active {
        record["active"] = json!(active);
    }
}

fn print_record(r: &Value) {
    let name = text(&r["name"]).unwrap_or_default();
    if let Some(error) = text(&r["error"]) {
        println!("\u{274c} {name}: {error}");
        return;
    }
    let files = r["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(text)
        .collect::<Vec<_>>();
    if r["configured"] != true {
        println!("• {name}: not configured for 9router ({})", files[0]);
        return;
    }
    let note = if r["active"] == false {
        "  \x1b[33m(9router present but not the active provider)\x1b[0m"
    } else {
        ""
    };
    println!("\u{2705} {name}{note}\n   File:     {}", files.join(", "));
    println!("   Base URL: {}", text(&r["baseUrl"]).unwrap_or("(none)"));
    println!("   API key:  {}", text(&r["apiKey"]).unwrap_or("(none)"));
    if let Some(map) = r["models"].as_object().filter(|m| !m.is_empty()) {
        let width = map.keys().map(String::len).max().unwrap_or_default();
        println!("   Models:");
        for (name, value) in map {
            println!("     {name:width$}  {}", text(value).unwrap_or_default());
        }
    } else {
        println!("   Models:   (none set — the tool's own default applies)");
    }
}

pub fn run() -> i32 {
    use clap::CommandFactory;

    const INVALID: &str = "Invalid show arguments. See 9router show --help";
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.iter().skip(1).any(|arg| {
        arg.to_str().is_none_or(|s| {
            s.starts_with('-') && !matches!(s, "--tools" | "--json" | "-h" | "--help")
        })
    }) {
        eprintln!("{INVALID}");
        return 1;
    }
    let Ok(opts) = Show::try_parse_from(args) else {
        eprintln!("{INVALID}");
        return 1;
    };
    if opts.help > 0 {
        if Show::command().print_help().is_err() {
            eprintln!("Cannot display show help");
            return 1;
        }
        return 0;
    }
    let mut selected = Vec::new();
    let mut all = opts.tool.is_empty() && opts.tools.is_empty();
    for raw in opts.tool.iter().chain(&opts.tools) {
        let lower = raw.trim().to_ascii_lowercase();
        let id = match lower.as_str() {
            "" => continue,
            "all" => {
                all = true;
                continue;
            }
            "claude-code" | "claudecode" => "claude",
            "factory" => "droid",
            "kilocode" => "kilo",
            "pi-coding-agent" => "pi",
            "oh-my-pi" => "omp",
            id => id,
        };
        if !TOOLS.iter().any(|t| t.0 == id) {
            let supported = TOOLS.iter().map(|t| t.0).collect::<Vec<_>>().join(", ");
            eprintln!("Unknown tool. Supported: {supported}, all");
            return 1;
        }
        selected.push(id.to_owned());
    }
    let Some(home) = env::home_dir().filter(|p| p.is_absolute()) else {
        eprintln!("Cannot resolve home directory");
        return 1;
    };
    let mut records = Vec::new();
    let mut code = 0;
    for &(id, name, relative) in TOOLS {
        if !all && !selected.iter().any(|s| s == id) {
            continue;
        }
        let files = paths(&home, id, relative);
        let names: Vec<String> = files
            .iter()
            .map(|p| {
                p.to_string_lossy()
                    .chars()
                    .filter(|c| !c.is_control())
                    .collect()
            })
            .collect();
        let mut record = json!({"id":id,"name":name,"files":names});
        if let Err(error) = inspect_tool(id, &files, &mut record, false) {
            record["error"] = json!(error);
            code = 1;
        }
        records.push(record);
    }
    if opts.json > 0 {
        println!("{:#}", Value::Array(records));
    } else {
        for (i, record) in records.iter().enumerate() {
            if i > 0 {
                println!();
            }
            print_record(record);
        }
    }
    code
}
