// Port of src/mitm/cert/install.js: install/uninstall the root CA into each
// platform's system trust store, and check whether it is already trusted.
//
// Every function here that actually mutates system trust state (`install`,
// `uninstall`) shells out to platform tools (`security`, `certutil`,
// `update-ca-certificates`/`update-ca-trust`) and therefore must only run
// from a process that already holds the required privilege — root on
// Unix, Administrator on Windows. The manager layer is responsible for that
// escalation before calling into this module; nothing here elevates itself.
use super::ROOT_CA_SUBJECT;
use std::io;
use std::path::Path;
use std::process::Command;

pub(crate) fn fingerprint_sha1(cert_pem: &str) -> Option<String> {
    let (_, pem) = x509_parser::pem::parse_x509_pem(cert_pem.as_bytes()).ok()?;
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &pem.contents);
    Some(
        digest
            .as_ref()
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":"),
    )
}

/// Debian/Ubuntu, Arch, Fedora/RHEL, openSUSE — first existing directory wins,
/// falling back to the Debian layout. Matches Node's `getLinuxCertConfig`.
const LINUX_CERT_PATHS: &[(&str, &str)] = &[
    ("/usr/local/share/ca-certificates", "update-ca-certificates"),
    ("/etc/ca-certificates/trust-source/anchors", "update-ca-trust"),
    ("/etc/pki/ca-trust/source/anchors", "update-ca-trust"),
    ("/etc/pki/trust/anchors", "update-ca-certificates"),
];

pub(crate) struct LinuxCertConfig {
    pub(crate) dir: &'static str,
    pub(crate) update_cmd: &'static str,
}

pub(crate) fn linux_cert_config() -> LinuxCertConfig {
    let (dir, update_cmd) = LINUX_CERT_PATHS
        .iter()
        .find(|(dir, _)| Path::new(dir).is_dir())
        .copied()
        .unwrap_or(LINUX_CERT_PATHS[0]);
    LinuxCertConfig { dir, update_cmd }
}

pub(crate) fn linux_dest_file() -> std::path::PathBuf {
    Path::new(linux_cert_config().dir).join("9router-root-ca.crt")
}

/// Matches Node's `checkCertInstalled(certPath)`: reads the cert *file* to
/// fingerprint it, then re-uses the same path for the platform tool
/// (`security verify-cert -c <path>` needs a file, not inline PEM).
pub(crate) fn is_installed(cert_path: &Path) -> bool {
    let Ok(cert_pem) = std::fs::read_to_string(cert_path) else { return false };
    is_installed_inner(cert_path, &cert_pem)
}

#[cfg(target_os = "macos")]
fn is_installed_inner(cert_path: &Path, cert_pem: &str) -> bool {
    let Some(fingerprint) = fingerprint_sha1(cert_pem) else { return false };
    let Ok(output) = Command::new("security")
        .args(["find-certificate", "-a", "-c", ROOT_CA_SUBJECT, "-Z", "/Library/Keychains/System.keychain"])
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let needle = format!("SHA-1 hash: {fingerprint}");
    if !text.to_ascii_uppercase().contains(&needle.to_ascii_uppercase()) {
        return false;
    }
    // Cert is present with a matching fingerprint; confirm the trust policy too.
    Command::new("security")
        .args(["verify-cert", "-c"])
        .arg(cert_path)
        .args(["-p", "ssl", "-k", "/Library/Keychains/System.keychain"])
        .output()
        .is_ok_and(|out| out.status.success())
}

#[cfg(target_os = "windows")]
fn is_installed_inner(_cert_path: &Path, cert_pem: &str) -> bool {
    let Some(fingerprint) = fingerprint_sha1(cert_pem) else { return false };
    Command::new("certutil")
        .args(["-store", "Root", &fingerprint.replace(':', "")])
        .output()
        .is_ok_and(|out| out.status.success())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn is_installed_inner(_cert_path: &Path, _cert_pem: &str) -> bool {
    linux_dest_file().is_file()
}

/// Update the *current user's* NSS certificate databases (Firefox/Chromium
/// profiles) so browser-based tools trust the root CA too. Matches Node's
/// `updateNssDatabases` — deliberately unprivileged: Node runs this without
/// `sudo` as well, since it edits per-user profile directories, not system
/// trust state. `cert_path` is `None` for the `delete` action.
///
/// This still shells out (`certutil`, the NSS CLI, isn't a library binding
/// available in Rust), but every value is passed as a positional shell
/// parameter (`$1`/`$2`), never interpolated into the script text, so a
/// cert path containing shell metacharacters cannot inject commands.
#[cfg(not(windows))]
pub(crate) fn update_nss_databases(cert_path: Option<&Path>, add: bool) {
    const SCRIPT: &str = r#"
set -u
command -v certutil >/dev/null 2>&1 || exit 0
action="$1"
cert_path="${2:-}"
cert_name="9Router MITM Root CA"
dirs="$HOME/.pki/nssdb $HOME/snap/chromium/current/.pki/nssdb"
if [ -d "$HOME/.mozilla/firefox" ]; then
  for profile in "$HOME"/.mozilla/firefox/*/; do
    if [ -f "${profile}cert9.db" ] || [ -f "${profile}cert8.db" ]; then dirs="$dirs $profile"; fi
  done
fi
if [ -d "$HOME/snap/firefox/common/.mozilla/firefox" ]; then
  for profile in "$HOME"/snap/firefox/common/.mozilla/firefox/*/; do
    if [ -f "${profile}cert9.db" ] || [ -f "${profile}cert8.db" ]; then dirs="$dirs $profile"; fi
  done
fi
for db in $dirs; do
  if [ -d "$db" ]; then
    if [ "$action" = "add" ]; then
      certutil -d sql:"$db" -A -t "C,," -n "$cert_name" -i "$cert_path" 2>/dev/null \
        || certutil -d "$db" -A -t "C,," -n "$cert_name" -i "$cert_path" 2>/dev/null || true
    else
      certutil -d sql:"$db" -D -n "$cert_name" 2>/dev/null \
        || certutil -d "$db" -D -n "$cert_name" 2>/dev/null || true
    fi
  fi
done
"#;
    let _ = Command::new("bash")
        .arg("-c")
        .arg(SCRIPT)
        .arg("--") // becomes $0 inside the script; positional params start at $1
        .arg(if add { "add" } else { "delete" })
        .arg(cert_path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
        .status();
}

/// Install into the macOS System keychain. Must run as root (the caller is
/// the `--mitm-priv-op` re-exec, already elevated). Matches Node's
/// `installCertMac`.
#[cfg(target_os = "macos")]
pub(crate) fn install_mac(cert_path: &Path) -> io::Result<()> {
    const KEYCHAIN: &str = "/Library/Keychains/System.keychain";
    // Best-effort: a stale cert with the same CN but a different key would
    // otherwise sit alongside the new one. Matches Node's "|| true".
    let _ = Command::new("security").args(["delete-certificate", "-c", ROOT_CA_SUBJECT, KEYCHAIN]).status();
    let status = Command::new("security")
        .args(["add-trusted-cert", "-d", "-r", "trustRoot", "-k", KEYCHAIN])
        .arg(cert_path)
        .status()?;
    status.success().then_some(()).ok_or_else(|| io::Error::other("security add-trusted-cert failed"))
}

#[cfg(target_os = "macos")]
pub(crate) fn uninstall_mac(cert_pem: &str) -> io::Result<()> {
    let fingerprint = fingerprint_sha1(cert_pem).ok_or_else(|| io::Error::other("Invalid certificate"))?;
    let status = Command::new("security")
        .args(["delete-certificate", "-Z", &fingerprint.replace(':', ""), "/Library/Keychains/System.keychain"])
        .status()?;
    status.success().then_some(()).ok_or_else(|| io::Error::other("security delete-certificate failed"))
}

/// Install into the Windows Root certificate store. Must run elevated.
/// Matches Node's `installCertWindows`.
#[cfg(target_os = "windows")]
pub(crate) fn install_windows(cert_path: &Path) -> io::Result<()> {
    let _ = Command::new("certutil").args(["-delstore", "Root", ROOT_CA_SUBJECT]).status();
    let status = Command::new("certutil").arg("-addstore").arg("Root").arg(cert_path).status()?;
    status.success().then_some(()).ok_or_else(|| io::Error::other("certutil -addstore failed"))
}

#[cfg(target_os = "windows")]
pub(crate) fn uninstall_windows() -> io::Result<()> {
    let status = Command::new("certutil").args(["-delstore", "Root", ROOT_CA_SUBJECT]).status()?;
    status.success().then_some(()).ok_or_else(|| io::Error::other("certutil -delstore failed"))
}

/// Copy the root CA into the distro's system trust-store directory and run
/// its update command. Must run as root. Matches Node's `installCertLinux`'s
/// system-store half (the NSS half is `update_nss_databases`, unprivileged).
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn install_linux_system_store(cert_path: &Path) -> io::Result<()> {
    let config = linux_cert_config();
    std::fs::copy(cert_path, linux_dest_file())?;
    let _ = Command::new(config.update_cmd).status(); // best effort, matches Node's "|| true"
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn uninstall_linux_system_store() -> io::Result<()> {
    let config = linux_cert_config();
    let _ = std::fs::remove_file(linux_dest_file());
    let _ = Command::new(config.update_cmd).status();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_deterministic_and_distinguishes_certs() {
        // Use real, rcgen-generated certs (already proven parseable and valid
        // in `cert::tests`) rather than a hand-written fixture, so this test
        // actually exercises the PEM→DER→SHA1 path against known-good input
        // instead of risking a silently-skipped assertion on invalid PEM.
        let dir_a = tempfile::tempdir().unwrap();
        super::super::ensure_root_ca(dir_a.path()).unwrap();
        let cert_a = super::super::root_ca_cert_pem(dir_a.path()).unwrap();

        let dir_b = tempfile::tempdir().unwrap();
        super::super::ensure_root_ca(dir_b.path()).unwrap();
        let cert_b = super::super::root_ca_cert_pem(dir_b.path()).unwrap();

        let fp_a = fingerprint_sha1(&cert_a).expect("generated cert must be parseable");
        let fp_a_again = fingerprint_sha1(&cert_a).expect("generated cert must be parseable");
        let fp_b = fingerprint_sha1(&cert_b).expect("generated cert must be parseable");

        assert_eq!(fp_a.len(), 59, "{fp_a}"); // 20 bytes, colon-separated hex
        assert_eq!(fp_a, fp_a_again, "fingerprinting the same cert twice must agree");
        assert_ne!(fp_a, fp_b, "two independently generated CAs must not collide");
    }

    #[test]
    fn fingerprint_rejects_garbage() {
        assert!(fingerprint_sha1("not a certificate").is_none());
    }

    #[test]
    fn linux_cert_config_falls_back_to_debian_when_nothing_exists() {
        // None of the real trust-store directories are guaranteed to exist in
        // a CI/sandboxed checkout; whichever branch runs, the result must
        // always be one of the four known (dir, cmd) pairs.
        let config = linux_cert_config();
        assert!(LINUX_CERT_PATHS.iter().any(|&(d, c)| d == config.dir && c == config.update_cmd));
    }
}
