// Port of src/mitm/dns/dnsConfig.js: add/remove the 127.0.0.1 hosts-file
// entries that redirect a CLI tool's real hostnames to the local MITM proxy.
//
// This module only touches the filesystem; it assumes the calling process
// already has the privilege required to write the hosts file (root/sudo on
// Unix, Administrator on Windows). The privilege escalation itself — piping a
// sudo password or triggering a UAC prompt — lives in the manager layer that
// spawns the privileged child, matching Node's `execWithPassword` call sites.
use std::{io, path::PathBuf};

/// Per-tool hosts redirected to the local MITM proxy. Mirrors
/// `src/shared/constants/mitmToolHosts.js::TOOL_HOSTS`, duplicated here
/// (rather than imported from `crate::api::cli_tools`) because the two call
/// sites serve different purposes: this one decides what to *write*, the
/// dashboard's `INTEGRATION_HOSTS` only decides what to *display*. Keep them
/// in sync by hand if a tool's hosts ever change.
pub(crate) const TOOL_HOSTS: &[(&str, &[&str])] = &[
    (
        "antigravity",
        &[
            "daily-cloudcode-pa.googleapis.com",
            "cloudcode-pa.googleapis.com",
        ],
    ),
    ("copilot", &["api.individual.githubcopilot.com"]),
    (
        "kiro",
        &[
            "runtime.us-east-1.kiro.dev",
            "q.us-east-1.amazonaws.com",
            "codewhisperer.us-east-1.amazonaws.com",
        ],
    ),
    ("cursor", &["api2.cursor.sh"]),
];

pub(crate) fn hosts_for(tool: &str) -> Option<&'static [&'static str]> {
    TOOL_HOSTS
        .iter()
        .find(|&&(id, _)| id == tool)
        .map(|&(_, hosts)| hosts)
}

#[cfg(windows)]
pub(crate) fn hosts_file_path() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join(r"System32\drivers\etc\hosts")
}

#[cfg(not(windows))]
pub(crate) fn hosts_file_path() -> PathBuf {
    PathBuf::from("/etc/hosts")
}

fn line_ending() -> &'static str {
    if cfg!(windows) { "\r\n" } else { "\n" }
}

/// Trim trailing blank lines, ensure the file ends with exactly one newline —
/// matches Node's `normalizeHostsContent`.
fn normalize(content: &str) -> String {
    format!("{}{}", content.trim_end(), line_ending())
}

/// Naive substring presence check — matches Node's `checkDNSEntry(host)`,
/// which decides what `addDNSEntry`/`removeDNSEntry` actually touch. This is
/// deliberately looser than the dashboard's own status parser (which also
/// rejects commented/conflicting lines for *display*): Node's write path
/// never did that stricter check, so matching it here keeps add/remove
/// idempotent against whatever Node itself would have considered "present".
fn contains_host(content: &str, host: &str) -> bool {
    content.contains(host)
}

/// Append `127.0.0.1 <host>` for every host of `tool` not already present.
/// No-op (and `Ok(false)`) if every host is already there. Matches Node's
/// `addDNSEntry`.
pub(crate) fn add_entries(tool: &str, current: &str) -> io::Result<Option<String>> {
    let hosts = hosts_for(tool)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("Unknown tool: {tool}")))?;
    let missing: Vec<&str> = hosts.iter().copied().filter(|h| !contains_host(current, h)).collect();
    if missing.is_empty() {
        return Ok(None);
    }
    let eol = line_ending();
    let appended = missing.iter().map(|h| format!("127.0.0.1 {h}")).collect::<Vec<_>>().join(eol);
    Ok(Some(format!("{}{}{}{}", current.trim_end(), eol, appended, eol)))
}

/// Strip every line mentioning any host of `tool`. Matches Node's
/// `removeDNSEntry`. Returns `Ok(None)` if nothing needed removing.
pub(crate) fn remove_entries(tool: &str, current: &str) -> io::Result<Option<String>> {
    let hosts = hosts_for(tool)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("Unknown tool: {tool}")))?;
    remove_hosts(current, hosts)
}

/// Strip every line mentioning any `TOOL_HOSTS` entry, across every tool.
/// Matches Node's `removeAllDNSEntries` / `removeAllDNSEntriesSync`.
pub(crate) fn remove_all(current: &str) -> io::Result<Option<String>> {
    let all: Vec<&str> = TOOL_HOSTS.iter().flat_map(|&(_, hosts)| hosts.iter().copied()).collect();
    remove_hosts(current, &all)
}

fn remove_hosts(current: &str, hosts: &[&str]) -> io::Result<Option<String>> {
    let kept: Vec<&str> = current
        .lines()
        .filter(|line| !hosts.iter().any(|h| line.contains(h)))
        .collect();
    if kept.len() == current.lines().count() {
        return Ok(None);
    }
    Ok(Some(normalize(&kept.join(line_ending()))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_entries_appends_only_missing_hosts() {
        let current = "127.0.0.1 localhost\n127.0.0.1 cloudcode-pa.googleapis.com\n";
        let next = add_entries("antigravity", current).unwrap().unwrap();
        assert!(next.contains("daily-cloudcode-pa.googleapis.com"));
        assert_eq!(next.matches("cloudcode-pa.googleapis.com").count(), 2, "{next}");
    }

    #[test]
    fn add_entries_is_a_noop_when_already_present() {
        let current = "127.0.0.1 daily-cloudcode-pa.googleapis.com\n127.0.0.1 cloudcode-pa.googleapis.com\n";
        assert!(add_entries("antigravity", current).unwrap().is_none());
    }

    #[test]
    fn remove_entries_strips_only_that_tools_hosts() {
        let current = "127.0.0.1 localhost\n\
            127.0.0.1 api.individual.githubcopilot.com\n\
            127.0.0.1 daily-cloudcode-pa.googleapis.com\n";
        let next = remove_entries("copilot", current).unwrap().unwrap();
        assert!(!next.contains("githubcopilot.com"));
        assert!(next.contains("daily-cloudcode-pa.googleapis.com"));
        assert!(next.contains("localhost"));
    }

    #[test]
    fn remove_entries_is_a_noop_when_absent() {
        let current = "127.0.0.1 localhost\n";
        assert!(remove_entries("copilot", current).unwrap().is_none());
    }

    #[test]
    fn remove_all_strips_every_tool() {
        let current = TOOL_HOSTS
            .iter()
            .flat_map(|&(_, hosts)| hosts.iter())
            .map(|h| format!("127.0.0.1 {h}\n"))
            .collect::<String>()
            + "127.0.0.1 localhost\n";
        let next = remove_all(&current).unwrap().unwrap();
        assert_eq!(next.trim(), "127.0.0.1 localhost");
    }

    #[test]
    fn unknown_tool_is_rejected() {
        assert!(add_entries("not-a-tool", "").is_err());
        assert!(remove_entries("not-a-tool", "").is_err());
    }
}
