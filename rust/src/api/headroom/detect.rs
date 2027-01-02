use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub(super) const MARKERS: [(&str, [&str; 2]); 2] = [
    ("code", ["tree-sitter", "tree-sitter-language-pack"]),
    ("ml", ["torch", "huggingface-hub"]),
];
const MAX_PROBE_BYTES: u64 = 4096;
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

pub(super) fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    cmd.env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for key in [
        "PATH",
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "SYSTEMROOT",
        "LANG",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd
}

fn dirs() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    #[cfg(unix)]
    {
        paths.extend([
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/opt/homebrew/bin"),
        ]);
        for minor in (10..=13).rev() {
            paths.push(PathBuf::from(format!(
                "/Library/Frameworks/Python.framework/Versions/3.{minor}/bin"
            )));
        }
        if let Some(home) = env::var_os("HOME") {
            paths.push(PathBuf::from(home).join(".local/bin"));
        }
    }
    #[cfg(windows)]
    if let Some(base) = env::var_os("LOCALAPPDATA") {
        for minor in (10..=13).rev() {
            let dir = Path::new(&base).join(format!("Programs/Python/Python3{minor}"));
            paths.push(dir.join("Scripts"));
            paths.push(dir);
        }
    }
    if let Some(path) = env::var_os("PATH") {
        paths.extend(env::split_paths(&path));
    }
    paths.retain(|p| p.is_absolute());
    paths
}

fn executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    metadata.is_file()
}

pub(super) fn binary() -> Option<PathBuf> {
    dirs()
        .into_iter()
        .map(|p| p.join(format!("headroom{}", env::consts::EXE_SUFFIX)))
        .find(|p| executable(p))
}

fn candidates(bin: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = dirs();
    if let Some(bin) = bin {
        for file in [Some(bin.to_owned()), bin.canonicalize().ok()]
            .into_iter()
            .flatten()
        {
            if let Some(dir) = file.parent() {
                paths.insert(0, dir.to_owned());
            }
        }
    }
    let mut result = Vec::new();
    for dir in paths {
        for name in [
            "python3.13",
            "python3.12",
            "python3.11",
            "python3.10",
            "python3",
            "python",
        ] {
            let path = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
            if executable(&path) && !result.contains(&path) {
                result.push(path);
            }
        }
    }
    result
}

pub(super) async fn packages(py: &Path) -> Option<Value> {
    // Query only known distributions, never import third-party package code.
    let script = r#"import sys, json, importlib.metadata as m
if sys.version_info < (3, 10): sys.exit(1)
versions = {}
for name in sys.argv[1:]:
    try: versions[name] = m.version(name)
    except m.PackageNotFoundError: pass
print(json.dumps(versions))"#;
    let mut cmd = command(py);
    cmd.current_dir(py.parent()?)
        .args(["-E", "-c", script, "headroom-ai"])
        .args(MARKERS.into_iter().flat_map(|(_, names)| names))
        .stdout(Stdio::piped());
    let output = timeout(PROBE_TIMEOUT, async {
        let mut child = cmd.spawn().ok()?;
        let mut bytes = Vec::new();
        child.stdout.take()?.take(MAX_PROBE_BYTES + 1).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() as u64 > MAX_PROBE_BYTES || !child.wait().await.ok()?.success() {
            return None;
        }
        Some(bytes)
    }).await.ok()??;
    let versions: Value = serde_json::from_slice(&output).ok()?;
    let version = versions["headroom-ai"].as_str().filter(|s| {
        s.len() <= 80
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_+!".contains(&c))
    });
    let mut extras = json!({});
    for (key, names) in MARKERS {
        extras[key] = json!(version.is_some() && names.iter().any(|n| versions[*n].is_string()));
    }
    Some(json!({"installed": version.is_some(), "version": version, "extras": extras}))
}

pub(super) async fn inspect(bin: Option<&Path>) -> (Option<PathBuf>, Value) {
    let mut fallback = None;
    for py in candidates(bin) {
        if let Some(data) = packages(&py).await {
            if data["installed"] == true {
                return (Some(py), data);
            }
            fallback.get_or_insert(py);
        }
    }
    (
        fallback,
        json!({"installed":false,"version":null,"extras":{"code":false,"ml":false}}),
    )
}
