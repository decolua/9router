// Stateful decoder for ChatGPT's compact delta_encoding v1 stream (port of deltaV1.js).
use serde_json::{Map, Value};

const UNSAFE_POINTER_SEGMENTS: [&str; 3] = ["__proto__", "constructor", "prototype"];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug)]
pub(super) struct ParsedEvent {
    pub event: String,
    pub data: String,
    pub json: Option<Value>,
    pub done: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DeltaOperation {
    Add,
    Append,
    Patch,
    Replace,
}

pub(super) struct IngestResult {
    pub events: Vec<ParsedEvent>,
    pub changed: bool,
    pub done: bool,
}

fn js_typeof(value: &Value) -> &'static str {
    match value {
        Value::Null => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => "object",
    }
}

fn js_string(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return "undefined".into();
    };
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub(super) fn parse_encoded_item(encoded_item: &str) -> Vec<ParsedEvent> {
    let normalized = encoded_item.replace("\r\n", "\n").replace('\r', "\n");
    let mut events = Vec::new();
    let mut event_name = "message".to_string();
    let mut data_lines: Vec<String> = Vec::new();
    let mut has_data = false;

    let dispatch = |event_name: &mut String,
                    data_lines: &mut Vec<String>,
                    has_data: &mut bool,
                    events: &mut Vec<ParsedEvent>| {
        if !*has_data {
            *event_name = "message".into();
            data_lines.clear();
            return;
        }
        let data = data_lines.join("\n");
        let done = data == "[DONE]";
        let json = if done {
            None
        } else {
            serde_json::from_str::<Value>(&data).ok()
        };
        events.push(ParsedEvent {
            event: event_name.clone(),
            data,
            json,
            done,
        });
        *event_name = "message".into();
        data_lines.clear();
        *has_data = false;
    };

    for line in normalized.split('\n') {
        if line.is_empty() {
            dispatch(&mut event_name, &mut data_lines, &mut has_data, &mut events);
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.find(':') {
            Some(colon) => (&line[..colon], &line[colon + 1..]),
            None => (line, ""),
        };
        let value = value.strip_prefix(' ').unwrap_or(value);
        if field == "event" {
            event_name = if value.is_empty() { "message".into() } else { value.to_string() };
        } else if field == "data" {
            data_lines.push(value.to_string());
            has_data = true;
        }
    }
    dispatch(&mut event_name, &mut data_lines, &mut has_data, &mut events);
    events
}

fn assert_safe_value(value: &Value) -> Result<(), String> {
    match value {
        Value::Array(items) => {
            for item in items {
                assert_safe_value(item)?;
            }
        }
        Value::Object(map) => {
            for (key, item) in map {
                if UNSAFE_POINTER_SEGMENTS.contains(&key.as_str()) {
                    return Err(format!("Unsafe object key in ChatGPT Web delta: {key}"));
                }
                assert_safe_value(item)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn require_operation(value: Option<&Value>) -> Result<DeltaOperation, String> {
    match value.and_then(Value::as_str) {
        Some("add") => Ok(DeltaOperation::Add),
        Some("append") => Ok(DeltaOperation::Append),
        Some("patch") => Ok(DeltaOperation::Patch),
        Some("replace") => Ok(DeltaOperation::Replace),
        _ => Err(format!("Unsupported delta operation: {}", js_string(value))),
    }
}

fn pointer_segments(pointer: &str) -> Result<Vec<String>, String> {
    if pointer.is_empty() {
        return Ok(Vec::new());
    }
    if !pointer.starts_with('/') {
        return Err(format!("Invalid ChatGPT Web JSON Pointer: {pointer}"));
    }
    let mut segments = Vec::new();
    for segment in pointer[1..].split('/') {
        let decoded = segment.replace("~1", "/").replace("~0", "~");
        if UNSAFE_POINTER_SEGMENTS.contains(&decoded.as_str()) {
            return Err(format!("Unsafe JSON Pointer segment: {decoded}"));
        }
        segments.push(decoded);
    }
    Ok(segments)
}

fn array_index(segment: &str, length: usize, allow_end: bool) -> Result<usize, String> {
    if allow_end && segment == "-" {
        return Ok(length);
    }
    let canonical = segment == "0"
        || (!segment.is_empty()
            && !segment.starts_with('0')
            && segment.bytes().all(|b| b.is_ascii_digit()));
    if !canonical {
        return Err(format!("Invalid ChatGPT Web array index: {segment}"));
    }
    let index = segment
        .parse::<u64>()
        .map_err(|_| format!("ChatGPT Web array index is out of bounds: {segment}"))?;
    if index > MAX_SAFE_INTEGER {
        return Err(format!("ChatGPT Web array index is out of bounds: {segment}"));
    }
    let upper = if allow_end {
        length as u64
    } else if length == 0 {
        return Err(format!("ChatGPT Web array index is out of bounds: {segment}"));
    } else {
        (length - 1) as u64
    };
    if index > upper {
        return Err(format!("ChatGPT Web array index is out of bounds: {segment}"));
    }
    Ok(index as usize)
}

fn append_value(current: Option<&Value>, incoming: &Value) -> Result<Value, String> {
    assert_safe_value(incoming)?;
    match current {
        None | Some(Value::Null) => Ok(incoming.clone()),
        Some(Value::String(left)) if incoming.is_string() => {
            Ok(Value::String(format!("{left}{}", incoming.as_str().unwrap_or(""))))
        }
        Some(Value::Array(items)) => {
            let mut result = items.clone();
            match incoming {
                Value::Array(next) => result.extend(next.iter().cloned()),
                other => result.push(other.clone()),
            }
            Ok(Value::Array(result))
        }
        Some(Value::Object(target)) if incoming.is_object() => {
            let mut result = target.clone();
            if let Some(incoming_map) = incoming.as_object() {
                for (key, value) in incoming_map {
                    result.insert(key.clone(), value.clone());
                }
            }
            Ok(Value::Object(result))
        }
        _ => Err(format!(
            "Cannot append ChatGPT Web delta values ({}, {})",
            current.map(js_typeof).unwrap_or("undefined"),
            js_typeof(incoming)
        )),
    }
}

fn apply_to_array(
    target: &mut Vec<Value>,
    key: &str,
    operation: DeltaOperation,
    value: &Value,
) -> Result<(), String> {
    if operation == DeltaOperation::Patch {
        return Err("Nested ChatGPT Web patch is unsupported".into());
    }
    if operation == DeltaOperation::Add {
        let index = array_index(key, target.len(), true)?;
        target.insert(index, value.clone());
        return Ok(());
    }
    let index = array_index(key, target.len(), false)?;
    if operation == DeltaOperation::Append {
        let merged = append_value(Some(&target[index]), value)?;
        target[index] = merged;
    } else {
        target[index] = value.clone();
    }
    Ok(())
}

fn apply_to_object(
    target: &mut Map<String, Value>,
    key: &str,
    operation: DeltaOperation,
    value: &Value,
) -> Result<(), String> {
    if operation == DeltaOperation::Patch {
        return Err("Nested ChatGPT Web patch is unsupported".into());
    }
    if operation != DeltaOperation::Add && !target.contains_key(key) {
        return Err(format!("ChatGPT Web delta target does not exist: {key}"));
    }
    if operation == DeltaOperation::Append {
        let merged = append_value(target.get(key), value)?;
        target.insert(key.to_string(), merged);
    } else {
        target.insert(key.to_string(), value.clone());
    }
    Ok(())
}

fn apply_nested(
    current: &mut Value,
    segments: &[String],
    path: &str,
    operation: DeltaOperation,
    value: &Value,
) -> Result<(), String> {
    if segments.len() == 1 {
        let key = &segments[0];
        return match current {
            Value::Array(items) => apply_to_array(items, key, operation, value),
            Value::Object(map) => apply_to_object(map, key, operation, value),
            _ => Err(format!("ChatGPT Web delta path is not mutable: {path}")),
        };
    }
    let segment = &segments[0];
    match current {
        Value::Array(items) => {
            let index = array_index(segment, items.len(), false)?;
            apply_nested(&mut items[index], &segments[1..], path, operation, value)
        }
        Value::Object(map) => {
            let Some(child) = map.get_mut(segment) else {
                return Err(format!("ChatGPT Web delta path does not exist: {path}"));
            };
            apply_nested(child, &segments[1..], path, operation, value)
        }
        _ => Err(format!("ChatGPT Web delta path does not exist: {path}")),
    }
}

pub(super) struct DeltaV1Decoder {
    document: Option<Value>,
    last_path: Option<String>,
    last_operation: Option<DeltaOperation>,
    stream_done: bool,
}

impl DeltaV1Decoder {
    pub(super) fn new() -> Self {
        Self {
            document: None,
            last_path: None,
            last_operation: None,
            stream_done: false,
        }
    }

    pub(super) fn snapshot(&self) -> Value {
        self.document.clone().unwrap_or(Value::Null)
    }

    fn apply_at_root(
        &mut self,
        operation: DeltaOperation,
        value: &Value,
    ) -> Result<(), String> {
        match operation {
            DeltaOperation::Add | DeltaOperation::Replace => {
                self.document = Some(value.clone());
                Ok(())
            }
            DeltaOperation::Append => {
                let merged = append_value(self.document.as_ref(), value)?;
                self.document = Some(merged);
                Ok(())
            }
            DeltaOperation::Patch => {
                let Some(entries) = value.as_array() else {
                    return Err("ChatGPT Web patch value must be an array".into());
                };
                for entry in entries {
                    let Some(map) = entry.as_object() else {
                        return Err("ChatGPT Web patch entry requires an explicit path and operation".into());
                    };
                    let Some(path) = map.get("p").and_then(Value::as_str) else {
                        return Err("ChatGPT Web patch entry requires an explicit path and operation".into());
                    };
                    let operation = require_operation(map.get("o"))?;
                    let entry_value = map.get("v").cloned().unwrap_or(Value::Null);
                    self.apply_at(path, operation, &entry_value)?;
                }
                Ok(())
            }
        }
    }

    fn apply_at(
        &mut self,
        path: &str,
        operation: DeltaOperation,
        value: &Value,
    ) -> Result<(), String> {
        assert_safe_value(value)?;
        let segments = pointer_segments(path)?;
        if segments.is_empty() {
            return self.apply_at_root(operation, value);
        }
        match self.document.as_mut() {
            Some(document) => apply_nested(document, &segments, path, operation, value),
            None => {
                let mut null = Value::Null;
                apply_nested(&mut null, &segments, path, operation, value)
            }
        }
    }

    fn apply_delta(&mut self, value: Option<&Value>) -> Result<(), String> {
        let Some(Value::Object(map)) = value else {
            return Err("ChatGPT Web delta payload must be an object".into());
        };
        let selected_path = match map.get("p") {
            Some(value) => Some(value.clone()),
            None => self.last_path.clone().map(Value::String),
        };
        let selected_operation = match map.get("o") {
            Some(value) => Some(require_operation(Some(value))?),
            None => self.last_operation,
        };
        let Some(path) = selected_path.as_ref().and_then(Value::as_str) else {
            return Err("ChatGPT Web delta requires a current or inherited path and operation".into());
        };
        let Some(operation) = selected_operation else {
            return Err("ChatGPT Web delta requires a current or inherited path and operation".into());
        };
        self.last_path = Some(path.to_string());
        self.last_operation = Some(operation);
        let delta_value = map.get("v").cloned().unwrap_or(Value::Null);
        self.apply_at(path, operation, &delta_value)
    }

    pub(super) fn ingest(&mut self, encoded_item: &str) -> Result<IngestResult, String> {
        let events = parse_encoded_item(encoded_item);
        let mut changed = false;
        for event in &events {
            if event.event == "delta_encoding" {
                if event.json.as_ref().and_then(Value::as_str) != Some("v1") {
                    return Err(format!(
                        "Unsupported ChatGPT Web delta encoding: {}",
                        js_string(event.json.as_ref())
                    ));
                }
                self.document = None;
                self.last_path = None;
                self.last_operation = None;
                self.stream_done = false;
                continue;
            }
            if event.event == "delta" {
                self.apply_delta(event.json.as_ref())?;
                changed = true;
            }
            if event.done {
                self.stream_done = true;
            }
        }
        Ok(IngestResult {
            events,
            changed,
            done: self.stream_done,
        })
    }
}
