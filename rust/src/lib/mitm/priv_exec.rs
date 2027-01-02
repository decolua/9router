// Privilege-escalation helpers. Port of the Unix half of
// src/mitm/dns/dnsConfig.js (`isSudoAvailable`, `canRunSudoWithoutPassword`,
// `isSudoPasswordRequired`, `execWithPassword`) and of
// src/mitm/winElevated.js for Windows.
//
// Architecture note (disclosed divergence from Node): Node re-invokes
// `sudo -S sh -c "<shell command>"` for every single privileged operation,
// piping the password to each short-lived `sudo` each time. This crate has
// no shell step at all: a one-off privileged operation re-execs *this same
// binary* as `sudo -S <exe> --mitm-priv-op <op> <args>` (see `main.rs`), and
// the re-exec'd process — now actually running as root — performs the
// filesystem/trust-store operation with ordinary Rust code, no shell string
// interpolation anywhere. Same end state (root-privileged op), smaller
// attack surface (no shell, no string-escaping to get right).
use std::io;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

#[cfg(not(windows))]
pub(crate) fn is_sudo_available() -> bool {
    std::process::Command::new("sh")
        .args(["-c", "command -v sudo"])
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(not(windows))]
pub(crate) fn can_run_sudo_without_password() -> bool {
    std::process::Command::new("sudo")
        .args(["-n", "true"])
        .status()
        .is_ok_and(|s| s.success())
}

/// Matches Node's `isSudoPasswordRequired`.
#[cfg(not(windows))]
pub(crate) fn is_sudo_password_required() -> bool {
    is_sudo_available() && !can_run_sudo_without_password()
}

#[cfg(windows)]
pub(crate) fn is_admin() -> bool {
    std::process::Command::new("net")
        .args(["session"])
        .output()
        .is_ok_and(|out| out.status.success())
}

/// Re-exec this binary as root via `sudo -S`, piping `password` on stdin,
/// running `--mitm-priv-op <args>` (see `main.rs`'s dispatch). Matches the
/// effect of Node's `execWithPassword`, minus the shell. No-op privilege
/// escalation when sudo itself isn't installed (minimal containers): the
/// child just runs unprivileged, same as Node's fallback in that case.
#[cfg(not(windows))]
pub(crate) async fn run_privileged(args: &[&str], password: &str) -> io::Result<std::process::Output> {
    let exe = std::env::current_exe()?;
    let mut child: Child = if is_sudo_available() {
        let mut cmd = Command::new("sudo");
        cmd.args(["-S", "-p", ""]).arg(&exe).arg("--mitm-priv-op").args(args);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?
    } else {
        Command::new(&exe)
            .arg("--mitm-priv-op")
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?
    };
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(format!("{password}\n").as_bytes()).await?;
        stdin.shutdown().await?;
    }
    child.wait_with_output().await
}

#[cfg(test)]
#[cfg(not(windows))]
mod tests {
    use super::*;

    #[test]
    fn sudo_probe_functions_do_not_panic() {
        // These genuinely shell out (`command -v sudo`, `sudo -n true`), but
        // only to *probe* — never to mutate anything — so they're safe to
        // run in CI/sandboxes. Just prove they return without panicking;
        // the actual boolean depends on the host's sudo configuration.
        let _ = is_sudo_available();
        let _ = can_run_sudo_without_password();
        let _ = is_sudo_password_required();
    }
}

#[cfg(windows)]
fn quote_ps(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(windows)]
pub(crate) fn run_elevated_powershell(script: &str) -> io::Result<String> {
    use base64::Engine;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let (args, input) = if is_admin() {
        (
            vec![
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-ExecutionPolicy".to_owned(),
                "Bypass".to_owned(),
                "-EncodedCommand".to_owned(),
                encoded.clone(),
            ],
            None,
        )
    } else {
        let wrapper = format!(
            "$proc = Start-Process powershell -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand','{encoded}') -Verb RunAs -Wait -PassThru -WindowStyle Hidden; if ($proc.ExitCode -ne 0) {{ throw \"Elevated command exited with code $($proc.ExitCode)\" }}"
        );
        (
            vec![
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-ExecutionPolicy".to_owned(),
                "Bypass".to_owned(),
                "-Command".to_owned(),
                quote_ps(&wrapper),
            ],
            None,
        )
    };
    let _ = input;
    let output = std::process::Command::new("powershell")
        .args(&args)
        .output()?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        Err(io::Error::other(if message.is_empty() { "Elevated PowerShell command failed".to_owned() } else { message }))
    }
}

#[cfg(windows)]
pub(crate) fn windows_install_cert(cert_file: &std::path::Path) -> io::Result<()> {
    let script = format!(
        "$ErrorActionPreference = 'Stop'\ncertutil -delstore Root {} 2>$null | Out-Null\n$out = & certutil -addstore Root {} 2>&1\nif ($LASTEXITCODE -ne 0) {{ throw \"certutil exit $LASTEXITCODE\" }}",
        quote_ps(crate::lib::mitm::cert::ROOT_CA_SUBJECT),
        quote_ps(&cert_file.to_string_lossy())
    );
    run_elevated_powershell(&script).map(|_| ())
}

#[cfg(windows)]
pub(crate) fn windows_uninstall_cert() -> io::Result<()> {
    let script = format!(
        "certutil -delstore Root {}",
        quote_ps(crate::lib::mitm::cert::ROOT_CA_SUBJECT)
    );
    run_elevated_powershell(&script).map(|_| ())
}

#[cfg(windows)]
pub(crate) fn windows_write_hosts(remove: bool, tool: &str) -> io::Result<bool> {
    let hosts = super::dns::hosts_for(tool)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("Unknown tool: {tool}")))?;
    let hosts = hosts.iter().map(|h| quote_ps(h)).collect::<Vec<_>>().join(",");
    let path = quote_ps(&super::dns::hosts_file_path().to_string_lossy());
    let prefix = r#"$ErrorActionPreference = 'Stop'
$hosts = @(__HOSTS__)
$path = __PATH__
$lines = @(Get-Content -LiteralPath $path)
$targets = @($hosts | ForEach-Object { $_.ToLowerInvariant() })
$updated = foreach ($line in $lines) {
  $text = [string]$line
  $trim = $text.Trim()
  if ($trim -eq '' -or $trim.StartsWith('#')) { $text; continue }
  $body = ($trim -split '#', 2)[0].Trim()
  if ($body -eq '') { $text; continue }
  $parts = @($body -split '\s+')
  if ($parts.Count -lt 2) { $text; continue }
  $names = @($parts[1..($parts.Count - 1)] | ForEach-Object { $_.ToLowerInvariant() })
  if (@($names | Where-Object { $targets -contains $_ }).Count -gt 0) { continue }
  $text
}
$lines = @($updated)"#;
    let add = r#"
foreach ($h in $hosts) {
  $key = $h.ToLowerInvariant()
  $found = $false
  foreach ($line in $lines) {
    $trim = ([string]$line).Trim()
    if ($trim -eq '' -or $trim.StartsWith('#')) { continue }
    $body = ($trim -split '#', 2)[0].Trim()
    if ($body -eq '') { continue }
    $parts = @($body -split '\s+')
    if ($parts.Count -lt 2) { continue }
    $names = @($parts[1..($parts.Count - 1)] | ForEach-Object { $_.ToLowerInvariant() })
    if ($names -contains $key) {
      if ($parts[0] -eq '127.0.0.1') { $found = $true } else { throw "Hosts entry for $h points to another IP" }
    }
  }
  if (-not $found) { $lines += ('127.0.0.1 ' + $h) }
}"#;
    let script = format!(
        "{prefix}\n{add}\nSet-Content -LiteralPath $path -Value $lines\nipconfig /flushdns | Out-Null",
        prefix = prefix,
        add = if remove { "" } else { add },
    ).replace("__HOSTS__", &hosts).replace("__PATH__", &path);
    run_elevated_powershell(&script).map(|_| true)
}
