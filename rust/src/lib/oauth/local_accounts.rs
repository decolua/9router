//! Auto-detection of credentials stored by locally installed apps, ported 1:1
//! from the Node auto-import routes (Kiro AWS SSO cache, Command Code auth.json,
//! Xiaomi MiMo auth.json + Desktop cookie store, Zed OS keyring/keychain).
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_FILE: u64 = 4 * 1024 * 1024;

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

fn read_limited(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return None;
    }
    std::fs::read(path).ok()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&read_limited(path)?).ok()
}

pub(crate) async fn commandcode() -> Option<(Value, String)> {
    let home = home()?;
    let mut paths = vec![home.join(".commandcode/auth.json")];
    if cfg!(windows) {
        let appdata = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        paths.push(appdata.join("commandcode/auth.json"));
    }
    for path in paths {
        let Some(auth) = read_json(&path) else { continue };
        let Some(key) = auth["apiKey"].as_str().map(str::trim).filter(|v| !v.is_empty()) else { continue };
        let mut data = json!({"apiKey": key});
        if !auth["userId"].is_null() {
            data["userId"] = auth["userId"].clone();
        }
        if !auth["userName"].is_null() {
            data["userName"] = auth["userName"].clone();
        }
        if !auth["keyName"].is_null() {
            data["keyName"] = auth["keyName"].clone();
        }
        return Some((data, path.to_string_lossy().into_owned()));
    }
    None
}

pub(crate) async fn xiaomi_mimo() -> Option<(Value, String)> {
    let home = home()?;
    let mut paths = vec![home.join(".local/share/mimocode/auth.json")];
    if cfg!(windows) {
        let appdata = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        paths.push(appdata.join("Xiaomi MiMo/auth.json"));
    }
    if cfg!(target_os = "macos") {
        paths.push(home.join("Library/Application Support/mimocode/auth.json"));
    }
    for path in paths {
        let Some(auth) = read_json(&path) else { continue };
        let Some(key) = auth["xiaomi"]["key"]
            .as_str()
            .map(str::trim)
            .filter(|v| v.starts_with("sk-"))
        else {
            continue;
        };
        let metadata = &auth["xiaomi"]["metadata"];
        let uid = metadata["uid"].clone();
        let base = metadata["base_url"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or("https://api.xiaomimimo.com/v1");
        let mut data = json!({"apiKey": key, "baseUrl": base});
        if !uid.is_null() {
            data["uid"] = uid;
        }
        if let Some((pass, user, cuser)) = crate::open_sse::executors::mimo_account::desktop_pass_token().await {
            data["mimoPassToken"] = json!(pass);
            if let Some(v) = user {
                data["mimoUserId"] = json!(v);
            }
            if let Some(v) = cuser {
                data["mimoCUserId"] = json!(v);
            }
        }
        return Some((data, path.to_string_lossy().into_owned()));
    }
    None
}

pub(crate) async fn kiro() -> Option<(Value, String)> {
    let home = home()?;
    let dir = home.join(".aws/sso/cache");
    let entries = std::fs::read_dir(&dir).ok()?;
    let mut files: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.ends_with(".json"))
        .collect();
    files.sort();
    let mut ordered = Vec::new();
    if files.iter().any(|f| f == "kiro-auth-token.json") {
        ordered.push("kiro-auth-token.json".to_owned());
    }
    ordered.extend(files.into_iter().filter(|f| f != "kiro-auth-token.json"));
    let mut found: Option<(String, Value)> = None;
    for name in ordered.into_iter().take(400) {
        let Some(data) = read_json(&dir.join(&name)) else { continue };
        if data["refreshToken"].as_str().is_some_and(|v| v.starts_with("aorAAAAAG")) {
            found = Some((name, data));
            break;
        }
    }
    let (found_file, token) = found?;
    let mut data = json!({"refreshToken": token["refreshToken"]});
    let region = token["region"].clone();
    if !region.is_null() {
        data["region"] = region;
    }
    let auth_method = token["authMethod"].clone();
    if !auth_method.is_null() {
        data["authMethod"] = auth_method;
    }
    if let Some(hash) = token["clientIdHash"].as_str().filter(|v| !v.is_empty() && !v.contains(['/', '\\', '.'])) {
        if let Some(client) = read_json(&dir.join(format!("{hash}.json")))
            && let (Some(id), Some(secret)) = (client["clientId"].as_str(), client["clientSecret"].as_str())
        {
            data["clientId"] = json!(id);
            data["clientSecret"] = json!(secret);
        }
    }
    let mut profile_paths = Vec::new();
    if cfg!(windows) {
        let appdata = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"));
        profile_paths.push(appdata.join("Kiro/User/globalStorage/kiro.kiroagent/profile.json"));
    }
    profile_paths.push(home.join(".config/Kiro/User/globalStorage/kiro.kiroagent/profile.json"));
    for path in profile_paths {
        if let Some(profile) = read_json(&path)
            && let Some(arn) = profile["arn"].as_str()
        {
            let normalized = regex::Regex::new(r"arn:aws:codewhisperer:[^:]+:")
                .ok()
                .map(|re| re.replace(arn, "arn:aws:codewhisperer:us-east-1:").into_owned())
                .unwrap_or_else(|| arn.to_owned());
            data["profileArn"] = json!(normalized);
            break;
        }
    }
    Some((data, found_file))
}

fn unique(mut values: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for value in values.drain(..) {
        if !value.is_empty() && !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

fn strip_url_scheme(url: &str) -> String {
    let stripped = regex::Regex::new(r"(?i)^https?://").ok().map(|re| re.replace(url, "").into_owned()).unwrap_or_else(|| url.to_owned());
    stripped.trim_end_matches('/').to_owned()
}

fn zed_settings_paths() -> Vec<PathBuf> {
    let Some(home) = home() else { return Vec::new() };
    if cfg!(target_os = "macos") {
        vec![home.join("Library/Application Support/Zed/settings.json")]
    } else if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Local"));
        vec![local.join("Zed/settings.json")]
    } else {
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        vec![xdg.join("zed/settings.json")]
    }
}

fn zed_credentials_url() -> String {
    for path in zed_settings_paths() {
        if let Some(settings) = read_json(&path) {
            for key in ["credentials_url", "server_url"] {
                if let Some(url) = settings[key].as_str().filter(|v| !v.is_empty()) {
                    return url.trim_end_matches('/').to_owned();
                }
            }
        }
    }
    "https://zed.dev".to_owned()
}

fn zed_db_paths() -> Vec<PathBuf> {
    let Some(home) = home() else { return Vec::new() };
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Zed/db")
    } else if cfg!(windows) {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Local"));
        local.join("Zed/db")
    } else {
        let xdg = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"));
        xdg.join("zed/db")
    };
    ["0-global", "0-stable", "0-preview"].iter().map(|c| base.join(c).join("db.sqlite")).collect()
}

async fn zed_system_id() -> Option<String> {
    use sqlx::sqlite::SqliteConnectOptions;
    use sqlx::Connection;
    for path in zed_db_paths() {
        if !path.is_file() {
            continue;
        }
        let options = SqliteConnectOptions::new().filename(&path).read_only(true);
        let connected = tokio::time::timeout(Duration::from_secs(5), sqlx::SqliteConnection::connect_with(&options))
            .await
            .ok()
            .and_then(Result::ok);
        let Some(mut db) = connected else { continue };
        let value = sqlx::query_scalar::<_, String>("SELECT value FROM kv_store WHERE key = ? LIMIT 1")
            .bind("system_id")
            .fetch_optional(&mut db)
            .await
            .ok()
            .flatten();
        let _ = db.close().await;
        if let Some(value) = value {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

async fn run_tool(program: &str, args: &[&str], timeout: Duration) -> Option<(bool, String, String)> {
    let child = tokio::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(timeout, child).await.ok()?.ok()?;
    Some((
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

async fn zed_pair(credentials_url: &str) -> Option<(String, String)> {
    #[cfg(target_os = "macos")]
    {
        let servers = unique(vec![
            credentials_url.to_owned(),
            strip_url_scheme(credentials_url),
            "zed.dev".to_owned(),
        ]);
        for server in servers {
            let Some((ok, stdout, stderr)) = run_tool(
                "security",
                &["find-internet-password", "-s", &server, "-g"],
                Duration::from_secs(8),
            ).await else { continue };
            if !ok {
                continue;
            }
            let combined = format!("{stdout}\n{stderr}");
            let password = regex::Regex::new(r#"(?m)password:\s*"(.*)"\s*$"#)
                .ok()
                .and_then(|re| re.captures(&combined))
                .map(|c| c[1].replace("\\\"", "\"").replace("\\\\", "\\"));
            let account = regex::Regex::new(r#""acct"<blob>="([^"]*)""#)
                .ok()
                .and_then(|re| re.captures(&combined))
                .map(|c| c[1].to_owned())
                .or_else(|| {
                    regex::Regex::new(r#""acct"<blob>=0x[0-9A-Fa-f]+\s+"([^"]*)""#)
                        .ok()
                        .and_then(|re| re.captures(&combined))
                        .map(|c| c[1].to_owned())
                });
            if let (Some(password), Some(account)) = (password, account) {
                if !password.is_empty() && !account.is_empty() {
                    return Some((account, password));
                }
            }
        }
        None
    }
    #[cfg(target_os = "linux")]
    {
        let search = run_tool("secret-tool", &["search", "--all", "url", credentials_url], Duration::from_secs(8)).await;
        let mut items = Vec::new();
        if let Some((_, stdout, stderr)) = search {
            let text = format!("{stderr}\n{stdout}");
            let username = regex::Regex::new(r"attribute\.username\s*=\s*(\S+)").ok().and_then(|re| re.captures(&text)).map(|c| c[1].to_owned());
            let label = regex::Regex::new(r"(?m)^\s*label\s*=\s*(.+)$").ok().and_then(|re| re.captures(&text)).map(|c| c[1].trim().to_owned());
            let secret = regex::Regex::new(r"(?m)^\s*secret\s*=\s*(.*)$").ok().and_then(|re| re.captures(&text)).map(|c| c[1].trim().to_owned());
            if username.is_some() || secret.is_some() || label.is_some() {
                items.push((label.unwrap_or_default(), username.unwrap_or_default(), secret.unwrap_or_default()));
            }
        }
        if let Some((_, username, secret)) = items.iter().find(|(l, u, s)| l == "zed-github-account" && !u.is_empty() && !s.is_empty())
            .or_else(|| items.iter().find(|(_, u, s)| !u.is_empty() && !s.is_empty()))
        {
            return Some((username.clone(), secret.clone()));
        }
        let lookup = run_tool("secret-tool", &["lookup", "url", credentials_url], Duration::from_secs(8)).await;
        let access = lookup.filter(|(ok, _, _)| *ok).map(|(_, out, _)| out.trim().to_owned()).filter(|s| !s.is_empty())?;
        let username = items.into_iter().find(|(_, u, _)| !u.is_empty()).map(|(_, u, _)| u)?;
        Some((username, access))
    }
    #[cfg(target_os = "windows")]
    {
        let target = format!("zed:url={credentials_url}");
        let script = format!(r#"
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class ZedCred {{
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {{
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }}
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);
  public static string Read(string target) {{
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {{
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string secret = "";
      if (c.CredentialBlob != IntPtr.Zero && c.CredentialBlobSize > 0) {{
        byte[] bytes = new byte[c.CredentialBlobSize];
        Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
        secret = Encoding.UTF8.GetString(bytes);
      }}
      return (c.UserName ?? "") + "\n" + secret;
    }} finally {{ CredFree(p); }}
  }}
}}
"@
$r = [ZedCred]::Read({target_json})
if ($null -eq $r) {{ exit 2 }}
Write-Output $r
"#, target_json = serde_json::to_string(&target).ok()?);
        let (ok, stdout, _) = run_tool("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", &script], Duration::from_secs(15)).await?;
        if !ok {
            return None;
        }
        let text = stdout.trim_start_matches('\u{feff}');
        let (user, token) = text.split_once('\n')?;
        let user = user.trim();
        let token = token.trim_end_matches(['\r', '\n']);
        (!user.is_empty() && !token.is_empty()).then(|| (user.to_owned(), token.to_owned()))
    }
}

pub(crate) async fn zed() -> Option<(Value, String)> {
    let credentials_url = zed_credentials_url();
    let (user_id, access_token) = zed_pair(&credentials_url).await?;
    let system_id = zed_system_id().await.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    Some((
        json!({"userId": user_id, "accessToken": access_token, "systemId": system_id}),
        credentials_url,
    ))
}
