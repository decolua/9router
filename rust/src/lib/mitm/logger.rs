// Port of src/mitm/logger.js: development-only request/response dumps.
use std::io::Write;
use std::path::PathBuf;

const BLACKLIST: [&str; 5] = [
    "recordCodeAssistMetrics",
    "recordTrajectoryAnalytics",
    "fetchAdminControls",
    "listExperiments",
    "fetchUserInfo",
];

pub(crate) fn is_dev() -> bool {
    std::env::var("NODE_ENV").is_ok_and(|v| v == "development")
}

fn dump_dir() -> PathBuf {
    crate::cli::data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("logs")
        .join("mitm")
}

pub(crate) fn clear_dump_dir() {
    let dir = dump_dir();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn blacklisted(url: &str) -> bool {
    BLACKLIST.iter().any(|part| url.contains(part))
}

fn slugify(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(80)
        .collect()
}

fn stamp() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string()
}

pub(crate) struct Dumper {
    path: PathBuf,
    status: u16,
    headers: Vec<(String, String)>,
    chunks: Vec<u8>,
}

impl Dumper {
    pub(crate) fn new(url: &str, host: &str, tag: &str) -> Option<Self> {
        if !is_dev() || blacklisted(url) {
            return None;
        }
        let dir = dump_dir();
        let _ = std::fs::create_dir_all(&dir);
        let file = format!("{}_{}_{}.res.txt", stamp(), tag, slugify(&format!("{host}{url}")));
        Some(Self { path: dir.join(file), status: 0, headers: Vec::new(), chunks: Vec::new() })
    }

    pub(crate) fn write_header(&mut self, status: u16, headers: &axum::http::HeaderMap) {
        self.status = status;
        self.headers = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_owned()))
            .collect();
    }

    pub(crate) fn write_chunk(&mut self, chunk: &[u8]) {
        self.chunks.extend_from_slice(chunk);
    }

    pub(crate) fn end(mut self) {
        use flate2::read::{DeflateDecoder, GzDecoder};
        use std::io::Read;
        let encoding = self
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
            .map(|(_, v)| v.to_ascii_lowercase())
            .unwrap_or_default();
        let mut decoded = Vec::new();
        let body = if encoding.contains("gzip") {
            GzDecoder::new(self.chunks.as_slice()).read_to_end(&mut decoded).map(|_| decoded.clone()).ok().map_or_else(|| self.chunks.clone(), |_| decoded)
        } else if encoding.contains("deflate") {
            DeflateDecoder::new(self.chunks.as_slice()).read_to_end(&mut decoded).map(|_| decoded.clone()).ok().map_or_else(|| self.chunks.clone(), |_| decoded)
        } else {
            self.chunks.clone()
        };
        let text = String::from_utf8_lossy(&body);
        let trimmed = text.trim();
        if matches!(trimmed, "" | "{}" | "[]" | "null") {
            return;
        }
        self.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-encoding"));
        let headers_json = serde_json::to_string_pretty(&serde_json::Value::Object(
            self.headers.iter().map(|(k, v)| (k.clone(), serde_json::json!(v))).collect(),
        ))
        .unwrap_or_default();
        let out = format!("STATUS: {}\nHEADERS: {}\n---BODY---\n{}", self.status, headers_json, text);
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&self.path, out);
    }
}

pub(crate) fn dump_request(
    method: &str,
    url: &str,
    host: &str,
    headers: &axum::http::HeaderMap,
    body: &[u8],
) {
    if !is_dev() || blacklisted(url) {
        return;
    }
    let dir = dump_dir();
    let _ = std::fs::create_dir_all(&dir);
    let file = format!("{}_{}_{}.req.json", stamp(), "raw", slugify(&format!("{host}{url}")));
    let headers_value: serde_json::Value = serde_json::Value::Object(
        headers
            .iter()
            .map(|(k, v)| (k.to_string(), serde_json::json!(v.to_str().unwrap_or(""))))
            .collect(),
    );
    let body_value = serde_json::from_slice::<serde_json::Value>(body)
        .unwrap_or_else(|_| serde_json::Value::String(String::from_utf8_lossy(body).into_owned()));
    let payload = serde_json::json!({
        "method": method,
        "url": url,
        "host": host,
        "headers": headers_value,
        "body": body_value,
    });
    if let Ok(mut file) = std::fs::File::create(dir.join(file)) {
        let _ = writeln!(file, "{}", serde_json::to_string_pretty(&payload).unwrap_or_default());
    }
}
