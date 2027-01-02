use serde_json::Value;

// JavaScript treats integral JSON numbers such as 1.0 and 1e0 as integers.
pub(super) fn safe_count(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    (n >= 0.0 && n < (1_u64 << 53) as f64 && n.fract() == 0.0).then_some(n as u64)
}
