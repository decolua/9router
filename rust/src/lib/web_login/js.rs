// JavaScript-compatible helpers so Node and Rust behavior stay aligned.

use serde_json::{Number, Value};
use std::cmp::Ordering;

pub fn is_space(character: char) -> bool {
    character.is_whitespace() || character == '\u{feff}'
}

pub fn trim(value: &str) -> &str {
    value.trim_matches(is_space)
}

pub fn number_from_str(input: &str) -> f64 {
    let value = trim(input);
    if value.is_empty() {
        return 0.0;
    }
    match value {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [
        ("0x", 16u32),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(digits) = value.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut total = 0.0;
            for character in digits.chars() {
                let Some(digit) = character.to_digit(radix) else {
                    return f64::NAN;
                };
                total = total * f64::from(radix) + f64::from(digit);
            }
            return total;
        }
    }
    let numeric = value.chars().all(|character| {
        character.is_ascii_digit() || matches!(character, '+' | '-' | '.' | 'e' | 'E')
    });
    if !numeric {
        return f64::NAN;
    }
    value.parse::<f64>().unwrap_or(f64::NAN)
}

fn number_from_value(value: &Value) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => number_from_str(text),
        Value::Bool(flag) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Value::Null => 0.0,
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [single] => number_from_value(single),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

pub fn json_number(value: &Value) -> f64 {
    number_from_value(value)
}

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|number| !number.is_nan() && number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn number_to_string(number: &Number) -> String {
    if let Some(value) = number.as_i64() {
        return value.to_string();
    }
    if let Some(value) = number.as_u64() {
        return value.to_string();
    }
    let Some(value) = number.as_f64() else {
        return number.to_string();
    };
    if value == 0.0 {
        return "0".to_owned();
    }
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{value:.0}");
    }
    value.to_string()
}

pub fn string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number_to_string(number),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

pub fn string_or_empty(value: &Value) -> String {
    if truthy(value) {
        string(value)
    } else {
        String::new()
    }
}

pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

// Approximation of localeCompare for ASCII cookie names (no ICU collator in deps).
pub fn locale_compare(left: &str, right: &str) -> Ordering {
    let left_lower: Vec<char> = left.chars().flat_map(char::to_lowercase).collect();
    let right_lower: Vec<char> = right.chars().flat_map(char::to_lowercase).collect();
    match left_lower.cmp(&right_lower) {
        Ordering::Equal => {
            for (left_char, right_char) in left.chars().zip(right.chars()) {
                if left_char == right_char {
                    continue;
                }
                let left_lowercase = left_char.is_lowercase();
                let right_lowercase = right_char.is_lowercase();
                if left_lowercase != right_lowercase {
                    return if left_lowercase {
                        Ordering::Less
                    } else {
                        Ordering::Greater
                    };
                }
                return left_char.cmp(&right_char);
            }
            left.len().cmp(&right.len())
        }
        ordering => ordering,
    }
}

pub fn encode_uri_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        let byte = *byte;
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}
