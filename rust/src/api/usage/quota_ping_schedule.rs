use super::{MINUTE, Value};
use chrono::{DateTime, NaiveTime, Utc};
use jiff::{Timestamp, tz::TimeZone};

const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
const GRACE: i64 = 30 * MINUTE;
const DEFAULT_ANCHOR: &str = "09:30";
const DEFAULT_HOURS: f64 = 5.0;
const DEFAULT_SLOTS: u32 = 3;

pub(crate) fn fill_ping_defaults(schedule: &mut Value) {
    if schedule["enabled"] != true { return; }
    if schedule.get("anchor").is_none() {
        schedule["anchor"] = Value::from(DEFAULT_ANCHOR);
    }
    schedule["timezone"] = Value::String(super::ping_timezone(&schedule["timezone"]));
    if schedule.get("windowHours").is_none() {
        schedule["windowHours"] = Value::from(DEFAULT_HOURS);
    }
    if schedule.get("slotsPerDay").is_none() {
        let hours = number(schedule.get("windowHours"), DEFAULT_HOURS).clamp(0.5, 24.0);
        schedule["slotsPerDay"] = Value::from(DEFAULT_SLOTS.min((24.0 / hours).floor() as u32));
    }
}

fn anchor(value: &Value) -> Option<NaiveTime> {
    let (hour, minute) = value.as_str()?.trim().split_once(':')?;
    if !(1..=2).contains(&hour.len()) || minute.len() != 2
        || !hour.bytes().chain(minute.bytes()).all(|b| b.is_ascii_digit())
    { return None; }
    NaiveTime::from_hms_opt(hour.parse().ok()?, minute.parse().ok()?, 0)
}

fn number(value: Option<&Value>, default: f64) -> f64 {
    match value {
        Some(Value::Null | Value::Bool(false)) => 0.0,
        Some(Value::Bool(true)) => 1.0,
        Some(Value::String(s)) if s.trim().is_empty() => 0.0,
        Some(v) => v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())
            .filter(|n| n.is_finite()).unwrap_or(default),
        None => default,
    }
}

pub(super) fn timezone(value: &Value) -> TimeZone {
    value.as_str().filter(|name| {
        name.len() <= 128 && name.split('/').all(|part| !part.is_empty() && part.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+')))
    }).and_then(|name| TimeZone::get(name).ok())
        .unwrap_or_else(|| TimeZone::try_system().unwrap_or(TimeZone::UTC))
}

pub(super) fn due_slot(schedule: &Value, now: i64) -> Option<String> {
    if schedule["enabled"] != true { return None; }
    let anchor = anchor(&schedule["anchor"]).or_else(|| anchor(&Value::from(DEFAULT_ANCHOR)))?;
    let zone = timezone(&schedule["timezone"]);
    let hours = number(schedule.get("windowHours"), DEFAULT_HOURS).clamp(0.5, 24.0);
    let slots = number(schedule.get("slotsPerDay"), f64::from(DEFAULT_SLOTS)).clamp(1.0, (24.0 / hours).floor()).round() as u32;
    let offset = |ms| -> Option<i64> {
        let timestamp = Timestamp::from_millisecond(ms).ok()?;
        Some(i64::from(zone.to_offset(timestamp).seconds()) * 1000)
    };
    let mut latest: Option<(f64, String)> = None;
    for day in [now.checked_sub(DAY)?, now, now.checked_add(DAY)?] {
        let date = DateTime::<Utc>::from_timestamp_millis(day + offset(day)?)?.date_naive();
        let wall = date.and_time(anchor).and_utc().timestamp_millis();
        // Match the two offset lookups used by JS for DST gaps and folds.
        let first = wall - offset(wall - offset(wall)?)?;
        for index in 0..slots {
            let at = first as f64 + f64::from(index) * hours * HOUR as f64;
            if (0.0..=GRACE as f64).contains(&(now as f64 - at))
                && latest.as_ref().is_none_or(|&(previous, _)| at >= previous)
            {
                latest = Some((at, format!("{date}#{index}")));
            }
        }
    }
    latest.map(|(_, key)| key)
}
