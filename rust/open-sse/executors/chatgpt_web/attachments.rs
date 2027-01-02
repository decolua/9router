// ChatGPT Web attachment extraction, validation and image sniffing
// (port of chatgpt-web/attachments.js and chatgpt-web/imageSniff.js).
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use url::Url;

pub(super) const MAX_CHATGPT_WEB_ATTACHMENTS: usize = 10;
pub(super) const MAX_CHATGPT_WEB_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub(super) const MAX_CHATGPT_WEB_FILE_BYTES: usize = 50 * 1024 * 1024;
pub(super) const MAX_CHATGPT_WEB_TOTAL_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;
const MAX_FILENAME_CHARS: usize = 180;
const MAX_IMAGE_DECODE_EDGE: u64 = 11_264;
const MAX_IMAGE_PIXELS: u64 = 40_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AttachmentKind {
    Image,
    File,
}

#[derive(Clone, Debug)]
pub(super) struct AttachmentSource {
    pub kind: AttachmentKind,
    pub reference: String,
    pub name: String,
    pub mime_type: Option<String>,
}

#[derive(Clone, Debug)]
pub(super) struct ResolvedAttachment {
    pub kind: AttachmentKind,
    pub name: String,
    pub mime_type: String,
    pub data: Vec<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

fn optional_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn nullish<'a>(primary: Option<&'a Value>, fallback: Option<&'a Value>) -> Option<&'a Value> {
    match primary {
        Some(value) if !value.is_null() => Some(value),
        _ => fallback,
    }
}

fn sanitize_filename(value: Option<&str>, fallback: &str) -> String {
    let leaf = value
        .unwrap_or("")
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|ch| !(*ch <= '\u{1f}' || *ch == '\u{7f}'))
        .collect::<String>();
    let leaf = leaf.trim();
    let safe = if leaf.is_empty() { fallback } else { leaf };
    safe.chars().take(MAX_FILENAME_CHARS).collect()
}

fn mime_from_data_url(reference: &str) -> Option<String> {
    let prefix = reference.get(..5)?;
    if !prefix.eq_ignore_ascii_case("data:") {
        return None;
    }
    let rest = &reference[5..];
    let lower = rest.to_ascii_lowercase();
    let marker = lower.find(";base64,")?;
    let mime = &rest[..marker];
    if mime.is_empty() || mime.contains(';') || mime.contains(',') {
        return None;
    }
    Some(mime.trim().to_lowercase())
}

fn image_extension(mime: &str) -> Option<&'static str> {
    match mime {
        "image/gif" => Some("gif"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

fn extension_for_image_ref(reference: &str) -> &'static str {
    if let Some(mime) = mime_from_data_url(reference)
        && let Some(extension) = image_extension(&mime)
    {
        return extension;
    }
    if let Ok(url) = Url::parse(reference) {
        let path = url.path();
        if let Some((_, extension)) = path.rsplit_once('.') {
            let valid = (2..=5).contains(&extension.len())
                && extension.bytes().all(|b| b.is_ascii_alphanumeric());
            if valid {
                let lower = extension.to_lowercase();
                if matches!(lower.as_str(), "gif" | "jpeg" | "jpg" | "png" | "webp") {
                    return lower_file_extension(&lower);
                }
            }
        }
    }
    "png"
}

fn lower_file_extension(extension: &str) -> &'static str {
    match extension {
        "jpeg" | "jpg" => "jpg",
        "gif" => "gif",
        "png" => "png",
        "webp" => "webp",
        _ => "png",
    }
}

pub(super) fn is_attachment_content_part(value: &Value) -> bool {
    if let Some(text) = value.as_str() {
        return text.to_lowercase().starts_with("data:image/");
    }
    if !value.is_object() {
        return false;
    }
    optional_string(value.get("type"))
        .map(|kind| kind.to_lowercase())
        .is_some_and(|kind| {
            matches!(
                kind.as_str(),
                "file" | "image" | "image_url" | "input_file" | "input_image"
            )
        })
}

fn file_source_from_part(part: &Value) -> Result<AttachmentSource, String> {
    let file = part.get("file").filter(|value| value.is_object()).unwrap_or(part);
    let file_data = optional_string(nullish(file.get("file_data"), part.get("file_data")));
    let mime_type = optional_string(nullish(file.get("mime_type"), part.get("mime_type")))
        .map(|mime| mime.to_lowercase());
    let mut reference = file_data
        .ok_or_else(|| "ChatGPT Web file input requires base64 file_data".to_string())?;
    if !reference.to_lowercase().starts_with("data:") {
        let mime = mime_type.clone().unwrap_or_else(|| "application/octet-stream".into());
        reference = format!("data:{mime};base64,{reference}");
    }
    let filename = optional_string(nullish(file.get("filename"), part.get("filename")));
    let name = sanitize_filename(filename.as_deref(), "attachment.bin");
    Ok(AttachmentSource {
        kind: AttachmentKind::File,
        reference,
        name,
        mime_type,
    })
}

fn extract_image_sources(messages: Option<&Value>) -> Vec<AttachmentSource> {
    let mut sources = Vec::new();
    for message in messages.and_then(Value::as_array).into_iter().flatten() {
        let Some(parts) = message.get("content").and_then(Value::as_array) else {
            continue;
        };
        for part in parts {
            if !part.is_object() {
                continue;
            }
            let kind = optional_string(part.get("type"))
                .map(|value| value.to_lowercase())
                .unwrap_or_default();
            let reference = match kind.as_str() {
                "image_url" => part
                    .get("image_url")
                    .filter(|value| value.is_object())
                    .and_then(|value| optional_string(value.get("url"))),
                "input_image" => optional_string(nullish(part.get("image_url"), part.get("url"))),
                "image" => part
                    .get("source")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|source| !source.is_empty())
                    .map(str::to_string),
                _ => None,
            };
            let Some(reference) = reference else {
                continue;
            };
            let explicit_name = optional_string(nullish(part.get("filename"), part.get("name")));
            let index = sources.len() + 1;
            let fallback = format!("image-{index}.{}", extension_for_image_ref(&reference));
            let name = sanitize_filename(explicit_name.as_deref(), &fallback);
            let mime_type = mime_from_data_url(&reference);
            sources.push(AttachmentSource {
                kind: AttachmentKind::Image,
                reference,
                name,
                mime_type,
            });
        }
    }
    sources
}

fn extract_file_sources(messages: Option<&Value>) -> Result<Vec<AttachmentSource>, String> {
    let mut sources = Vec::new();
    for message in messages.and_then(Value::as_array).into_iter().flatten() {
        let Some(parts) = message.get("content").and_then(Value::as_array) else {
            continue;
        };
        for part in parts {
            if !part.is_object() {
                continue;
            }
            let kind = optional_string(part.get("type"))
                .map(|value| value.to_lowercase())
                .unwrap_or_default();
            if kind == "file" || kind == "input_file" {
                sources.push(file_source_from_part(part)?);
            }
        }
    }
    Ok(sources)
}

pub(super) fn extract_attachment_sources(
    messages: &Value,
) -> Result<Vec<AttachmentSource>, String> {
    let mut sources = extract_image_sources(Some(messages));
    sources.extend(extract_file_sources(Some(messages))?);
    if sources.len() > MAX_CHATGPT_WEB_ATTACHMENTS {
        return Err(format!(
            "ChatGPT Web accepts at most {MAX_CHATGPT_WEB_ATTACHMENTS} attachments per request"
        ));
    }
    Ok(sources)
}

fn decode_data_url(reference: &str) -> Result<(Vec<u8>, String), String> {
    let comma = reference
        .find(',')
        .ok_or_else(|| "Attachment data URL is malformed".to_string())?;
    if comma < 5 {
        return Err("Attachment data URL is malformed".into());
    }
    let header = reference.get(5..comma).unwrap_or("");
    if !header
        .split(';')
        .any(|segment| segment.eq_ignore_ascii_case("base64"))
    {
        return Err("Attachment data URL must be base64 encoded".into());
    }
    let mime_type = header
        .split(';')
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or("application/octet-stream")
        .to_lowercase();
    let raw = &reference[comma + 1..];
    if raw.len() > MAX_CHATGPT_WEB_FILE_BYTES * 2 {
        return Err("Attachment is too large".into());
    }
    let normalized: String = raw
        .chars()
        .filter(|ch| !(ch.is_whitespace() || *ch == '\u{feff}'))
        .collect();
    let invalid = || "Attachment contains invalid base64 data".to_string();
    if normalized.is_empty() || normalized.len() % 4 != 0 {
        return Err(invalid());
    }
    let trailing = normalized.len() - normalized.trim_end_matches('=').len();
    if trailing > 2 {
        return Err(invalid());
    }
    let core = &normalized[..normalized.len() - trailing];
    if core.is_empty()
        || !core
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return Err(invalid());
    }
    let bytes = STANDARD.decode(&normalized).map_err(|_| invalid())?;
    if bytes.is_empty()
        || STANDARD.encode(&bytes).trim_end_matches('=')
            != normalized.trim_end_matches('=')
    {
        return Err(invalid());
    }
    Ok((bytes, mime_type))
}

// ── Image sniffing (imageSniff.js) ──────────────────────────────────────────

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..offset + 4)
        .map(|slice| u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..offset + 2)
        .map(|slice| u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..offset + 2)
        .map(|slice| u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..offset + 4)
        .map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn sniff_image_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && read_u32_be(bytes, 0) == Some(0x89504e47) {
        return Some("png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        return Some("jpeg");
    }
    if bytes.len() >= 3 && &bytes[..3] == b"GIF" {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut offset = 2usize;
    while offset + 9 < bytes.len() {
        if bytes[offset] != 0xff {
            offset += 1;
            continue;
        }
        let marker = bytes[offset + 1];
        let is_sof = (0xc0..=0xc3).contains(&marker)
            || (0xc5..=0xc7).contains(&marker)
            || (0xc9..=0xcb).contains(&marker)
            || (0xcd..=0xcf).contains(&marker);
        if is_sof {
            let height = read_u16_be(bytes, offset + 5)? as u32;
            let width = read_u16_be(bytes, offset + 7)? as u32;
            return Some((width, height));
        }
        if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            offset += 2;
            continue;
        }
        let length = read_u16_be(bytes, offset + 2)? as usize;
        offset += 2 + length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let chunk = &bytes[12..16];
    if chunk == b"VP8X" {
        let raw_width = (bytes[24] as u32)
            | ((bytes[25] as u32) << 8)
            | ((bytes[26] as u32) << 16);
        let raw_height = (bytes[27] as u32)
            | ((bytes[28] as u32) << 8)
            | ((bytes[29] as u32) << 16);
        return Some((1 + (raw_width & 0xff_ffff), 1 + (raw_height & 0xff_ffff)));
    }
    if chunk == b"VP8 " {
        let width = (read_u16_le(bytes, 26)? as u32) & 0x3fff;
        let height = (read_u16_le(bytes, 28)? as u32) & 0x3fff;
        return Some((width, height));
    }
    if chunk == b"VP8L" {
        if bytes.len() < 25 {
            return None;
        }
        let packed = read_u32_le(bytes, 21)?;
        let width = (packed & 0x3fff) + 1;
        let height = ((packed >> 14) & 0x3fff) + 1;
        return Some((width, height));
    }
    None
}

fn sniff_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && read_u32_be(bytes, 0) == Some(0x89504e47) {
        let width = read_u32_be(bytes, 16)?;
        let height = read_u32_be(bytes, 20)?;
        return Some((width, height));
    }
    if let Some(dimensions) = jpeg_dimensions(bytes) {
        return Some(dimensions);
    }
    if bytes.len() >= 10 && &bytes[..3] == b"GIF" {
        let width = read_u16_le(bytes, 6)? as u32;
        let height = read_u16_le(bytes, 8)? as u32;
        return Some((width, height));
    }
    webp_dimensions(bytes)
}

fn validate_image(bytes: &[u8], declared_mime: &str) -> Result<(String, u32, u32), String> {
    let format = sniff_image_format(bytes);
    let dimensions = sniff_image_dimensions(bytes);
    let detected = match format {
        Some("jpeg") => Some("image/jpeg".to_string()),
        Some(other) => Some(format!("image/{other}")),
        None => None,
    };
    let (Some(detected), Some((width, height))) = (detected, dimensions) else {
        return Err("Image attachment is undecodable or unsupported".into());
    };
    if declared_mime.starts_with("image/") && declared_mime != detected.as_str() {
        let jpeg_alias = declared_mime == "image/jpg" && detected == "image/jpeg";
        if !jpeg_alias {
            return Err("Image attachment type does not match its data".into());
        }
    }
    if u64::from(width.max(height)) > MAX_IMAGE_DECODE_EDGE
        || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS
    {
        return Err("Image attachment dimensions are too large".into());
    }
    Ok((detected, width, height))
}

pub(super) fn resolve_attachments(
    sources: &[AttachmentSource],
) -> Result<Vec<ResolvedAttachment>, String> {
    if sources.len() > MAX_CHATGPT_WEB_ATTACHMENTS {
        return Err(format!(
            "ChatGPT Web accepts at most {MAX_CHATGPT_WEB_ATTACHMENTS} attachments per request"
        ));
    }
    let mut resolved = Vec::new();
    let mut total_bytes = 0usize;
    for source in sources {
        let cap = if source.kind == AttachmentKind::Image {
            MAX_CHATGPT_WEB_IMAGE_BYTES
        } else {
            MAX_CHATGPT_WEB_FILE_BYTES
        };
        if !source.reference.to_lowercase().starts_with("data:") {
            return Err("ChatGPT Web attachments must be data URLs".into());
        }
        let (bytes, loaded_mime) = decode_data_url(&source.reference)?;
        if bytes.is_empty() {
            return Err("Attachment is empty".into());
        }
        if bytes.len() > cap {
            return Err("Attachment is too large".into());
        }
        total_bytes += bytes.len();
        if total_bytes > MAX_CHATGPT_WEB_TOTAL_ATTACHMENT_BYTES {
            return Err("Combined ChatGPT Web attachments are too large".into());
        }
        if source.kind == AttachmentKind::Image {
            let declared = source.mime_type.clone().unwrap_or_else(|| loaded_mime.clone());
            let (mime_type, width, height) = validate_image(&bytes, &declared)?;
            resolved.push(ResolvedAttachment {
                kind: AttachmentKind::Image,
                name: source.name.clone(),
                mime_type,
                data: bytes,
                width: Some(width),
                height: Some(height),
            });
            continue;
        }
        resolved.push(ResolvedAttachment {
            kind: AttachmentKind::File,
            name: source.name.clone(),
            mime_type: source.mime_type.clone().unwrap_or(loaded_mime),
            data: bytes,
            width: None,
            height: None,
        });
    }
    Ok(resolved)
}
