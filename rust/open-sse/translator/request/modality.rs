use super::{IMAGE, IMAGE_URL, RequestFormat, TEXT, providers::Caps, text};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Media {
    Image,
    Audio,
    File,
}

impl Media {
    fn supported(self, caps: &Caps) -> bool {
        match self {
            Self::Image => caps.vision,
            Self::Audio => caps.audio_input,
            Self::File => caps.pdf,
        }
    }

    fn placeholder(self, current: bool) -> &'static str {
        match (self, current) {
            (Self::Image, true) => "[image omitted: model has no vision support]",
            (Self::Audio, true) => "[audio omitted: model has no audio support]",
            (Self::File, true) => "[file omitted: model has no document support]",
            (Self::Image, false) => "[Previous image omitted from context.]",
            (Self::Audio, false) => "[Previous audio omitted from context.]",
            (Self::File, false) => "[Previous file omitted from context.]",
        }
    }
}

fn media(source: RequestFormat, block: &Value) -> Option<Media> {
    use RequestFormat::*;
    if source == Gemini {
        let inline = text(&block["inlineData"]["mimeType"]);
        let mime = if inline.is_empty() { text(&block["fileData"]["mimeType"]) } else { inline };
        return match mime {
            m if m.starts_with("image/") => Some(Media::Image),
            m if m.starts_with("audio/") => Some(Media::Audio),
            "application/pdf" => Some(Media::File),
            _ => None,
        };
    }
    match (source, text(&block["type"])) {
        (OpenAi, IMAGE_URL) | (OpenAi | Claude, IMAGE) | (Responses, "input_image") => Some(Media::Image),
        (OpenAi, "input_audio" | "audio_url") => Some(Media::Audio),
        (OpenAi, "file") | (Claude, "document") | (Responses, "input_file") => Some(Media::File),
        _ => None,
    }
}

fn strip_images(message: &mut Value) {
    let Some(fields) = message.as_object_mut() else { return };
    if fields.get("images").is_some_and(Value::is_array) {
        fields.remove("images");
    }
    for key in ["experimental_attachments", "attachments"] {
        if let Some(list) = fields.get_mut(key).and_then(Value::as_array_mut) {
            list.retain(|item| {
                !text(&item["contentType"]).starts_with("image/")
                    && !text(&item["url"]).starts_with("data:image/")
            });
        }
    }
}

impl RequestFormat {
    // The caller supplies the attempt-local body and decides whether to bypass translation.
    pub(crate) fn strip_unsupported_modalities(self, body: &mut Value, caps: Option<&Caps>) -> bool {
        use RequestFormat::*;
        let Some(caps) = caps.filter(|c| !c.vision || !c.audio_input || !c.pdf) else {
            return false;
        };
        let (path, key) = match self {
            OpenAi | Claude => ("/messages", "content"),
            Responses => ("/input", "content"),
            Gemini if body["userAgent"] == "antigravity" && body["request"]["contents"].is_array() => {
                ("/request/contents", "parts")
            }
            Gemini => ("/contents", "parts"),
        };
        let Some(messages) = body.pointer_mut(path).and_then(Value::as_array_mut) else {
            return true;
        };
        let count = messages.len();
        for (index, message) in messages.iter_mut().enumerate() {
            if self == OpenAi && !caps.vision {
                strip_images(message);
            }
            let Some(blocks) = message.get_mut(key).and_then(Value::as_array_mut) else {
                continue;
            };
            // Preserve first occurrence order for the notices.
            let mut removed = Vec::new();
            blocks.retain(|block| {
                let Some(kind) = media(self, block).filter(|kind| !kind.supported(caps)) else {
                    return true;
                };
                if !removed.contains(&kind) {
                    removed.push(kind);
                }
                false
            });
            for kind in removed {
                let notice = kind.placeholder(index + 1 == count);
                blocks.push(match self {
                    Gemini => json!({"text": notice}),
                    Responses => json!({"type": "input_text", "text": notice}),
                    OpenAi | Claude => json!({"type": TEXT, "text": notice}),
                });
            }
        }
        true
    }
}
