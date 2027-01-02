use super::{Failure, Result};
use bytes::Bytes;

const MAX_FIELDS: usize = 128;
const MAX_HEADERS: usize = 8192;
const MAX_TEXT: usize = 1024 * 1024;

pub struct Upload {
    pub fields: Vec<(String, String)>,
    pub file: Bytes,
    pub filename: String,
    pub mime: String,
}

fn invalid() -> Failure {
    Failure(400, "Invalid multipart form data".into())
}

fn too_large() -> Failure {
    Failure(413, "Audio upload too large".into())
}

fn parameter<'a>(raw: &'a str, key: &str) -> Result<Option<&'a str>> {
    let mut found = None;
    let mut rest = raw.split_once(';').map_or("", |(_, tail)| tail);
    while !rest.is_empty() {
        let (name, tail) = rest.split_once('=').ok_or_else(invalid)?;
        let name = name.trim();
        if name.is_empty() || name.contains([';', '"']) || name.chars().any(char::is_control) {
            return Err(invalid());
        }
        let tail = tail.trim_start();
        let (value, after) = if let Some(quoted) = tail.strip_prefix('"') {
            let mut chars = quoted.char_indices();
            loop {
                match chars.next().ok_or_else(invalid)? {
                    (i, '"') => break (&quoted[..i], quoted[i + 1..].trim_start()),
                    (_, '\\') => {
                        chars.next().ok_or_else(invalid)?;
                    }
                    _ => {}
                }
            }
        } else {
            let (value, after) = tail.split_at(tail.find(';').unwrap_or(tail.len()));
            if value.contains('"') {
                return Err(invalid());
            }
            (value.trim_end(), after)
        };
        if value.chars().any(char::is_control) {
            return Err(invalid());
        }
        if name.eq_ignore_ascii_case(key) {
            if found.is_some() || (key != "filename" && value.contains('"')) {
                return Err(invalid());
            }
            found = Some(value);
        }
        if after.is_empty() {
            break;
        }
        rest = after.strip_prefix(';').filter(|s| !s.is_empty()).ok_or_else(invalid)?;
    }
    Ok(found)
}

impl Upload {
    pub fn get(&self, key: &str) -> &str {
        self.fields
            .iter()
            .find(|(k, _)| k == key)
            .map_or("", |(_, v)| v.as_str())
    }

    pub fn parse(content: &str, raw: Bytes) -> Result<Self> {
        let (kind, _) = content.split_once(';').ok_or_else(invalid)?;
        let boundary = parameter(content, "boundary")?.ok_or_else(invalid)?;
        if !kind.trim().eq_ignore_ascii_case("multipart/form-data")
            || !(1..=70).contains(&boundary.len())
            || !boundary.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(invalid());
        }
        let marker = format!("\r\n--{boundary}");
        let mut rest = raw
            .strip_prefix(&marker.as_bytes()[2..])
            .ok_or_else(invalid)?;
        let mut fields = Vec::new();
        let mut audio = None;
        let mut text_size = 0;
        while !rest.starts_with(b"--") {
            if fields.len() >= MAX_FIELDS {
                return Err(too_large());
            }
            rest = rest.strip_prefix(b"\r\n").ok_or_else(invalid)?;
            let end = rest
                .windows(4)
                .take(MAX_HEADERS + 1)
                .position(|w| w == b"\r\n\r\n")
                .ok_or_else(|| {
                    if rest.len() > MAX_HEADERS + 4 {
                        too_large()
                    } else {
                        invalid()
                    }
                })?;
            let headers = std::str::from_utf8(&rest[..end]).map_err(|_| invalid())?;
            let mut disposition = None;
            let mut mime = None;
            for line in headers.split("\r\n") {
                let (key, value) = line.split_once(':').ok_or_else(invalid)?;
                let slot = match key.to_ascii_lowercase().as_str() {
                    "content-disposition" => &mut disposition,
                    "content-type" => &mut mime,
                    _ => continue,
                };
                if slot.replace(value.trim()).is_some() {
                    return Err(invalid());
                }
            }
            let spec = disposition.ok_or_else(invalid)?;
            if !spec
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("form-data")
            {
                return Err(invalid());
            }
            let name = parameter(spec, "name")?.ok_or_else(invalid)?;
            let filename = parameter(spec, "filename")?;
            rest = &rest[end + 4..];
            let start = raw.len() - rest.len();
            let len = rest
                .windows(marker.len() + 2)
                .position(|w| {
                    w.starts_with(marker.as_bytes()) && (w.ends_with(b"--") || w.ends_with(b"\r\n"))
                })
                .ok_or_else(invalid)?;
            let part = raw.slice(start..start + len);
            rest = &rest[len + marker.len()..];
            if name == "file" {
                if audio.is_some() {
                    return Err(invalid());
                }
                if part.is_empty() {
                    let message = if filename.is_none() {
                        "Missing required field: file"
                    } else {
                        "Expected a non-empty audio file"
                    };
                    audio = Some(Err(Failure(400, message.into())));
                    continue;
                }
                if filename.is_none() {
                    return Err(Failure(400, "Expected a non-empty audio file".into()));
                }
                // Node preserves literal \; and re-encodes quotes as %22 on the wire.
                let encoded = filename.unwrap_or("").replace("\\\"", "%22");
                let filename = encoded
                    .rmatch_indices(['/', '\\'])
                    .find(|(i, sep)| *sep == "/" || !encoded[*i + 1..].starts_with(';'))
                    .map_or(encoded.as_str(), |(i, _)| &encoded[i + 1..]);
                let raw_pcm = mime.is_some_and(|s| {
                    s.split_whitespace()
                        .collect::<String>()
                        .eq_ignore_ascii_case("audio/pcm;rate=16000")
                });
                let mime = mime.unwrap_or("").to_ascii_lowercase();
                let mut parts = mime.split(';');
                let kind = parts.next().unwrap_or("").trim_end_matches([' ', '\t']);
                let kind = if raw_pcm {
                    "audio/pcm;rate=16000".to_owned()
                } else if kind.starts_with("audio/") && kind.bytes().all(|b| b.is_ascii_graphic()) {
                    let token = |s: &str| {
                        !s.is_empty() && s.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
                        })
                    };
                    let mut resolved = kind.to_owned();
                    for param in parts {
                        let param = param.trim_matches([' ', '\t']);
                        if !param.split_once('=').is_some_and(|(k, v)| token(k) && token(v)) {
                            resolved.truncate(kind.len());
                            break;
                        }
                        resolved.push(';');
                        resolved.push_str(param);
                    }
                    resolved
                } else {
                    match filename
                        .rsplit_once('.')
                        .map_or("", |(_, ext)| ext)
                        .to_ascii_lowercase()
                        .as_str()
                    {
                        "mp3" => "audio/mpeg",
                        "m4a" | "mp4" => "audio/mp4",
                        "wav" => "audio/wav",
                        "ogg" => "audio/ogg",
                        "flac" => "audio/flac",
                        "webm" => "audio/webm",
                        "aac" => "audio/aac",
                        "opus" => "audio/opus",
                        _ => "application/octet-stream",
                    }
                    .to_owned()
                };
                let filename = if filename.is_empty() { "audio.wav" } else { filename };
                audio = Some(Ok((part, filename.to_owned(), kind)));
            } else {
                if filename.is_some() {
                    return Err(invalid());
                }
                if len > MAX_TEXT - text_size {
                    return Err(too_large());
                }
                text_size += len;
                let value = std::str::from_utf8(&part).map_err(|_| invalid())?;
                fields.push((name.to_owned(), value.to_owned()));
            }
        }
        if rest != b"--" && !rest.starts_with(b"--\r\n") {
            return Err(invalid());
        }
        if fields
            .iter()
            .find(|(key, _)| key == "model")
            .is_none_or(|(_, value)| value.trim().is_empty())
        {
            return Err(Failure(400, "Missing model".into()));
        }
        let (file, filename, mime) =
            audio.ok_or_else(|| Failure(400, "Missing required field: file".into()))??;
        Ok(Self {
            fields,
            file,
            filename,
            mime,
        })
    }
}
