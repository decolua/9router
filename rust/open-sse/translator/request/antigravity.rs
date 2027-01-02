use super::*;
use base64::{Engine, alphabet, engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig}};
use encoding_rs::Encoding;

pub(super) const INLINE_LIMIT: usize = 16 * 1024 * 1024;
const LOW: u64 = 2048;
const MEDIUM: u64 = 16384;
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

pub(super) fn generation(config: &Value, out: &mut Value) {
    if let Some(k) = config.get("topK") {
        out["top_k"] = k.clone();
    }
    if let Some(budget) = config["thinkingConfig"]["thinkingBudget"].as_u64() {
        let effort = match budget {
            0 => return,
            1..=LOW => "low",
            _ if budget <= MEDIUM => "medium",
            _ => "high",
        };
        out["reasoning_effort"] = effort.into();
    }
}

pub(super) fn schema(value: &mut Value) {
    let Some(fields) = value.as_object_mut() else { return };
    fields.remove("enumDescriptions");
    if let Some(Value::String(kind)) = fields.get_mut("type") {
        kind.make_ascii_lowercase();
    }
    if let Some(Value::Object(properties)) = fields.get_mut("properties") {
        properties.values_mut().for_each(schema);
    }
    if let Some(items) = fields.get_mut("items") {
        schema(items);
    }
}

fn decode(bytes: &[u8], charset: &str) -> Option<String> {
    let encoding = Encoding::for_label_no_replacement(charset.as_bytes())?;
    // TextDecoder removes one matching BOM without switching the declared encoding.
    let bytes = match Encoding::for_bom(bytes) {
        Some((bom, len)) if bom == encoding => &bytes[len..],
        _ => bytes,
    };
    Some(encoding.decode_without_bom_handling_and_without_replacement(bytes)?.into_owned())
}

pub(super) fn inline_data(part: &Value) -> Option<&Value> {
    part.get("inlineData").filter(|v| match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    })
}

pub(super) fn inline(data: &Value, remaining: &mut usize) -> Option<Value> {
    checked_inline(data, remaining).ok()
}

// Revisit only rejected envelopes: the shared Gemini converter returns Option.
pub(super) fn inline_error(body: &Value) -> Option<&'static str> {
    let mut remaining = INLINE_LIMIT;
    for turn in items(&body["contents"]) {
        for part in items(&turn["parts"]) {
            let Some(data) = inline_data(part) else { continue };
            if (part["thought"] == true && !text(&part[TEXT]).is_empty())
                || (!text(&part["thoughtSignature"]).is_empty() && part.get(TEXT).is_some())
            {
                continue;
            }
            if let Err(reason) = checked_inline(data, &mut remaining) {
                return reason;
            }
        }
    }
    None
}

fn checked_inline(data: &Value, remaining: &mut usize) -> Result<Value, Option<&'static str>> {
    const PAYLOAD: &str = "Invalid inline data payload";
    const CHARSET: &str = "Invalid inline text data or charset";
    const MEDIA: &str = "Unsupported inline data media type";
    let raw = data["data"].as_str().ok_or(Some(PAYLOAD))?;
    *remaining = remaining.checked_sub(raw.len()).ok_or(None)?;
    let mut fields = text(&data["mimeType"]).split(';');
    let mime = fields.next().unwrap_or_default().trim().to_ascii_lowercase();
    if mime.starts_with("image/") {
        let url = format!("data:{mime};base64,{raw}");
        return Ok(json!({"type":IMAGE_URL,"image_url":{"url":url}}));
    }
    if !(mime.starts_with("text/") || mime.ends_with("+json") || mime.ends_with("+xml")
        || matches!(mime.as_str(), "application/json" | "application/xml" | "application/yaml" | "application/x-yaml"))
    {
        return Err(Some(MEDIA));
    }
    let js_space = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    let charset = fields.find_map(|field| {
        let (key, value) = field.split_once('=')?;
        if !key.trim_matches(js_space).eq_ignore_ascii_case("charset") {
            return None;
        }
        let value = value.trim_start_matches(js_space);
        let label = value.strip_prefix('"').unwrap_or(value)
            .split(|c| c == '"' || js_space(c)).next()?;
        (!label.is_empty()).then_some(label)
    }).unwrap_or("utf-8");
    let encoded: Vec<_> = raw.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if encoded.ends_with(b"=") && encoded.len() % 4 != 0 {
        return Err(Some(CHARSET));
    }
    let bytes = BASE64.decode(encoded).map_err(|_| Some(CHARSET))?;
    let decoded = decode(&bytes, charset).ok_or(Some(CHARSET))?;
    *remaining = remaining.checked_sub(decoded.len().saturating_sub(raw.len())).ok_or(None)?;
    Ok(json!({"type":TEXT,"text":decoded}))
}
