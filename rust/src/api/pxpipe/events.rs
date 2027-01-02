use axum::{
    Json,
    extract::{Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Local, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};
use tokio::sync::Semaphore;

const DAY: i64 = 86_400_000;
const DAYS: i64 = 30;
const MAX_FILE: u64 = 6 * 1024 * 1024;
const MAX_LINE: usize = 16 * 1024;
const LOG_TAIL: u64 = 256 * 1024;
const DEFAULT_LIMIT: usize = 100;
const MAX_LIMIT: usize = 500;
static READERS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
pub(super) struct Params {
    limit: Option<String>,
}

pub(super) async fn stats(State(pool): State<SqlitePool>, Query(q): Query<Params>) -> Response {
    read(pool, q, false).await
}

pub(super) async fn logs(State(pool): State<SqlitePool>, Query(q): Query<Params>) -> Response {
    read(pool, q, true).await
}

async fn read(pool: SqlitePool, q: Params, logs: bool) -> Response {
    let headers = [(header::CACHE_CONTROL, "private, no-store")];
    let Ok(permit) = READERS.try_acquire() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            headers,
            Json(json!({"error":"PXPIPE reader busy"})),
        )
            .into_response();
    };
    let limit = q
        .limit
        .and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_LIMIT)
        .min(MAX_LIMIT);
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let options = pool.connect_options();
        let db = options
            .get_filename()
            .parent()
            .ok_or(io::ErrorKind::InvalidInput)?;
        let root = db.parent().ok_or(io::ErrorKind::InvalidInput)?;
        if !db.ends_with("db") || root.as_os_str().is_empty() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        collect(&root.join("pxpipe"), limit, logs)
    })
    .await;
    match result {
        Ok(Ok(data)) => (headers, Json(data)).into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            headers,
            Json(json!({"error":"Failed to read PXPIPE history"})),
        )
            .into_response(),
    }
}

fn history(path: &Path, tail: bool) -> io::Result<Vec<u8>> {
    let meta = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        result => result?,
    };
    if !meta.is_file() || (!tail && meta.len() > MAX_FILE) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut file = File::open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.nlink() != 1 || opened.ino() != meta.ino() || opened.dev() != meta.dev() {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    if tail {
        file.seek(SeekFrom::Start(opened.len().saturating_sub(LOG_TAIL)))?;
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

// Only installer-generated timestamps are safe; npm output can contain credentials.
fn install_log(dir: &Path) -> io::Result<String> {
    let bytes = history(&dir.join("install.log"), true)?;
    let lines = String::from_utf8_lossy(&bytes);
    let mut markers: Vec<_> = lines
        .lines()
        .rev()
        .filter(|line| !line.is_empty())
        .take(200)
        .filter_map(|line| {
            let stamp = line
                .strip_prefix('[')?
                .strip_suffix("] npm install pxpipe-proxy@latest")?;
            let time = DateTime::parse_from_rfc3339(stamp).ok()?;
            Some(format!(
                "[{}] npm install pxpipe-proxy@latest",
                time.to_utc().format("%FT%T%.3fZ")
            ))
        })
        .collect();
    markers.reverse();
    Ok(markers.join("\n"))
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Totals {
    requests: u64,
    compressed: u64,
    bypassed: u64,
    errors: u64,
    tokens_before_est: u64,
    tokens_after_est: u64,
    tokens_saved_est: u64,
    saved_pct: f64,
    images_generated: u64,
    compression_time_ms: u64,
    avg_compression_ms: u64,
}

impl Totals {
    fn add(&mut self, ev: &Value) {
        self.requests += 1;
        if ev["applied"] == true {
            self.compressed += 1;
            let count = |key: &str| ev[key].as_u64().unwrap_or_default();
            self.tokens_before_est += count("tokensBeforeEst");
            self.tokens_after_est += count("tokensAfterEst");
            self.tokens_saved_est += count("tokensSavedEst");
            self.images_generated += count("imageCount");
            self.compression_time_ms += count("durationMs");
        } else if matches!(ev["reason"].as_str(), Some("transform_error" | "timeout")) {
            self.errors += 1;
        } else {
            self.bypassed += 1;
        }
    }

    fn finish(&mut self) {
        if self.tokens_before_est > 0 {
            let ratio = self.tokens_saved_est as f64 / self.tokens_before_est as f64;
            self.saved_pct = (ratio * 10000.0).round() / 100.0;
        }
        if self.compressed > 0 {
            self.avg_compression_ms =
                (self.compression_time_ms + self.compressed / 2) / self.compressed;
        }
    }
}

fn event(line: &[u8]) -> Option<(i64, Value)> {
    if line.is_empty() || line.len() > MAX_LINE {
        return None;
    }
    let raw: Value = serde_json::from_slice(line).ok()?;
    let ts = raw["ts"].as_i64()?;
    DateTime::<Utc>::from_timestamp_millis(ts)?;
    let mut safe = json!({"ts":ts, "applied":raw["applied"].as_bool()?});
    if matches!(
        raw["reason"].as_str(),
        Some(
            "applied"
                | "disabled"
                | "not_installed"
                | "missing_body"
                | "unsupported_format"
                | "unsupported_model"
                | "image_budget"
                | "below_threshold"
                | "below_min_chars"
                | "not_profitable"
                | "timeout"
                | "passthrough"
                | "transform_error"
        )
    ) {
        safe["reason"] = raw["reason"].clone();
    }
    for key in [
        "originalChars",
        "threshold",
        "compressedBodyChars",
        "imagedChars",
        "imageCount",
        "imageBytes",
        "tokensBeforeEst",
        "tokensAfterEst",
        "tokensSavedEst",
        "durationMs",
    ] {
        if let Some(n) = raw[key].as_u64().filter(|n| *n <= u32::MAX as u64) {
            safe[key] = json!(n);
        }
    }
    if raw["savedPct"].is_number() {
        safe["savedPct"] = raw["savedPct"].clone();
    }
    if raw["cacheOwnsControl"].is_boolean() {
        safe["cacheOwnsControl"] = raw["cacheOwnsControl"].clone();
    }
    Some((ts, safe))
}

fn collect(dir: &Path, limit: usize, logs: bool) -> io::Result<Value> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() => (),
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    let now = Local::now();
    let midnight = now.date_naive().and_time(chrono::NaiveTime::MIN);
    let today = midnight
        .and_local_timezone(Local)
        .earliest()
        .ok_or(io::ErrorKind::InvalidData)?
        .timestamp_millis();
    let now = now.timestamp_millis();
    // Node anchors the window locally but labels each timeline bucket in UTC.
    let mut days = BTreeMap::<NaiveDate, Totals>::new();
    for i in 0..DAYS {
        let date = DateTime::<Utc>::from_timestamp_millis(today - i * DAY)
            .ok_or(io::ErrorKind::InvalidData)?;
        days.insert(date.date_naive(), Totals::default());
    }
    let mut windows: [Totals; 5] = Default::default();
    let mut recent = BTreeMap::new();
    for name in ["events.jsonl.1", "events.jsonl"] {
        let bytes = history(&dir.join(name), false)?;
        for (ts, ev) in bytes.split(|b| *b == b'\n').filter_map(event) {
            windows[0].add(&ev);
            if !logs {
                if ts >= today {
                    windows[1].add(&ev);
                } else if ts >= today - DAY {
                    windows[2].add(&ev);
                }
                if ts >= now - 7 * DAY {
                    windows[3].add(&ev);
                }
                if ts >= now - DAYS * DAY {
                    windows[4].add(&ev);
                }
                if let Some(date) = DateTime::<Utc>::from_timestamp_millis(ts)
                    && let Some(day) = days.get_mut(&date.date_naive())
                {
                    day.add(&ev);
                }
            }
            recent.insert((ts, windows[0].requests), ev);
            if recent.len() > limit {
                recent.pop_first();
            }
        }
    }
    let recent: Vec<_> = recent.into_values().rev().collect();
    if logs {
        return Ok(json!({"installLog":install_log(dir)?, "events":recent}));
    }
    for window in &mut windows {
        window.finish();
    }
    let [all, today, yesterday, week, month] = windows;
    let timeline: Vec<_> = days
        .into_iter()
        .map(|(date, day)| {
            json!({
                "date": date.to_string(), "tokensSavedEst": day.tokens_saved_est,
                "compressed": day.compressed, "requests": day.requests,
            })
        })
        .collect();
    Ok(json!({
        "windows": {"all":all, "today":today, "yesterday":yesterday, "last7d":week, "last30d":month},
        "timeline":timeline, "recent":recent,
    }))
}
