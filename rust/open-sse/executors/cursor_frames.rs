//! Incremental Connect envelopes for Cursor chat responses.
use super::cursor_stream::Mode;
use serde_json::{Value, json};

const HEADER: usize = 5;
const COMPRESSED: u8 = 1;
const TRAILER: u8 = 2;
const MAX_FRAME: usize = 24 * 1024 * 1024;
const MAX_RESPONSE: usize = 64 * 1024 * 1024;
const MAX_FRAMES: usize = 65_536;
const INVALID: &str = "Invalid Cursor protobuf";
const LIMIT: &str = "Cursor response exceeds limit";
type Parsed<T> = Result<T, &'static str>;

pub(super) struct Decoder {
    mode: Mode,
    composer: bool,
    pending: Vec<u8>,
    remaining: usize,
    frames: usize,
    events: Vec<Value>,
    thinking: String,
    answer_units: Option<usize>,
    emitted_units: usize,
    emitted: bool,
    clean_empty: bool,
    ended: bool,
    failure: Option<&'static str>,
    pub(super) replies: Vec<Vec<u8>>,
}

fn put_varint(out: &mut Vec<u8>, mut n: u64) {
    while n >= 128 {
        out.push((n as u8 & 127) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}

fn field_bytes(out: &mut Vec<u8>, field: u32, bytes: &[u8]) {
    put_varint(out, u64::from(field) << 3 | 2);
    put_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn reply(kind: u32, id: u64, metadata: &[u8], field: u32, result: &[u8]) -> Parsed<Vec<u8>> {
    const MAX_METADATA: usize = 64 * 1024;
    if metadata.len() > MAX_METADATA {
        return Err(LIMIT);
    }
    let mut inner = Vec::new();
    if id != 0 {
        put_varint(&mut inner, 1 << 3);
        put_varint(&mut inner, id);
    }
    if kind == 2 {
        field_bytes(&mut inner, 15, metadata);
    }
    field_bytes(&mut inner, field, result);
    if kind == 3 && !metadata.is_empty() {
        field_bytes(&mut inner, 4, metadata);
    }
    let mut frame = vec![0; HEADER];
    field_bytes(&mut frame, kind, &inner);
    let len = (frame.len() - HEADER) as u32;
    frame[1..HEADER].copy_from_slice(&len.to_be_bytes());
    Ok(frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_agent_drains_once_at_eof_or_trailer() {
        // Agent interaction_update.thinking_delta, including a split UTF-8 character.
        let frame = b"\x00\x00\x00\x00\x0a\x0a\x08\x22\x06\x0a\x04 \xc3\xa9 ";
        let trailer = b"\x02\x00\x00\x00\x02{}";
        for end in [&[][..], &trailer[..]] {
            let bytes = [&frame[..], end].concat();
            for width in 1..=bytes.len() {
                let mut decoder = Decoder::new(Mode::Agent, "agent");
                let mut events = Vec::new();
                for chunk in bytes.chunks(width) {
                    decoder.push(chunk).unwrap();
                    events.extend(decoder.take_agent_events());
                }
                if !end.is_empty() {
                    decoder.push(frame).unwrap();
                }
                events.extend(decoder.finish().unwrap());
                assert_eq!(events, vec![json!({"type":"text","value":"é"}), json!({"type":"done"})]);
            }
        }
    }

    #[test]
    fn failed_agent_never_finishes_as_success() {
        let mut decoder = Decoder::new(Mode::Agent, "agent");
        decoder.push(b"\x00\x00\x00\x00\x07\x0a\x05\x0a\x03\x0a\x01x").unwrap();
        assert_eq!(decoder.take_agent_events(), vec![json!({"type":"text","value":"x"})]);
        assert_eq!(decoder.push(&[0, 0, 0, 0, 1, 0]), Err(INVALID));
        assert_eq!(decoder.finish(), Err(INVALID));
    }
}

impl Decoder {
    pub(super) fn new(mode: Mode, model: &str) -> Self {
        let composer = model
            .rsplit('/')
            .next()
            .and_then(|id| id.split('-').next())
            .is_some_and(|s| s.eq_ignore_ascii_case("composer"));
        Self {
            mode,
            composer,
            pending: Vec::new(),
            remaining: MAX_RESPONSE,
            frames: 0,
            events: Vec::new(),
            thinking: String::new(),
            answer_units: None,
            emitted_units: 0,
            emitted: false,
            clean_empty: true,
            ended: false,
            failure: None,
            replies: Vec::new(),
        }
    }

    pub(super) fn push(&mut self, mut chunk: &[u8]) -> Parsed<()> {
        while !chunk.is_empty() && !self.ended {
            let consumed = self.push_frame(chunk)?;
            chunk = &chunk[consumed..];
        }
        self.failure.map_or(Ok(()), Err)
    }

    pub(super) fn ended(&self) -> bool {
        self.ended
    }

    pub(super) fn next_buffer(&mut self, chunk: &mut &[u8]) -> Parsed<Option<Value>> {
        debug_assert!(self.mode == Mode::Buffer);
        let consumed = self.push_frame(chunk)?;
        *chunk = &chunk[consumed..];
        let Some(mut event) = self.events.pop() else {
            return Ok(None);
        };
        if let Some(thinking) = event.get_mut("thinking") {
            let answer = thinking.as_str()
                .filter(|s| self.composer && !s.is_empty())
                .and_then(|delta| self.composer_delta(delta));
            *thinking = answer.into();
        }
        Ok(Some(event))
    }

    fn push_frame(&mut self, chunk: &[u8]) -> Parsed<usize> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        let result = self.decode_frame(chunk);
        self.failure = result.err();
        result
    }

    fn decode_frame(&mut self, mut chunk: &[u8]) -> Parsed<usize> {
        let size = chunk.len();
        if self.pending.len() < HEADER {
            let n = chunk.len().min(HEADER - self.pending.len());
            self.pending.extend_from_slice(&chunk[..n]);
            chunk = &chunk[n..];
            if self.pending.len() < HEADER {
                return Ok(size);
            }
        }
        let flags = self.pending[0];
        if flags & !(COMPRESSED | TRAILER) != 0 {
            return Err("Invalid Cursor frame flags");
        }
        let length = u32::from_be_bytes(self.pending[1..HEADER].try_into().unwrap()) as usize;
        if length > MAX_FRAME || length + HEADER > self.remaining || self.frames >= MAX_FRAMES {
            return Err(LIMIT);
        }
        let need = HEADER + length - self.pending.len();
        let n = chunk.len().min(need);
        self.pending.extend_from_slice(&chunk[..n]);
        chunk = &chunk[n..];
        if n < need {
            return Ok(size);
        }
        let mut frame = std::mem::take(&mut self.pending);
        self.frames += 1;
        self.remaining -= HEADER;
        let raw = &frame[HEADER..];
        let trailer = flags & TRAILER != 0;
        let decoded;
        let payload = if flags != 0 && !raw.is_empty() && !is_json(raw) {
            decoded = decompress(raw, self.remaining.min(MAX_FRAME))?;
            &decoded[..]
        } else {
            raw
        };
        self.remaining -= length.max(payload.len());
        if self.mode == Mode::Agent && (trailer || payload.first() == Some(&b'{')) {
            self.clean_empty &= trailer && flags == TRAILER && !payload.is_empty();
        }
        if trailer || payload.first() == Some(&b'{') {
            if !payload.is_empty() {
                let value: Value = serde_json::from_slice(payload)
                    .map_err(|_| "Invalid Cursor response trailer")?;
                if !value.is_object() {
                    return Err("Invalid Cursor response trailer");
                }
                self.clean_empty &= value.as_object().is_some_and(|object| {
                    object.is_empty() || (object.len() == 1 && object.get("metadata").and_then(Value::as_object).is_some_and(|m| m.is_empty()))
                });
                if let Some(error) = value.get("error").filter(|v| !v.is_null()) {
                    if !error.is_object() && !error.is_string() {
                        return Err("Invalid Cursor error");
                    }
                    match self.mode {
                        Mode::Buffer => self.events.push(value),
                        Mode::Agent => self.end_agent(Some(error)),
                    }
                    self.ended = true;
                }
            }
            if trailer && !self.ended {
                match self.mode {
                    Mode::Buffer => self.ended = true,
                    Mode::Agent => self.end_agent(None),
                }
            }
        } else {
            match self.mode {
                Mode::Buffer => {
                    if let Some(event) = buffer_event(payload)? {
                        self.events.push(event);
                    }
                }
                Mode::Agent => self.agent(payload)?,
            }
        }
        frame.clear();
        self.pending = frame;
        Ok(size - chunk.len())
    }

    pub(super) fn take_agent_events(&mut self) -> Vec<Value> {
        if self.mode != Mode::Agent {
            return Vec::new();
        }
        std::mem::take(&mut self.events)
    }

    pub(super) fn finish(mut self) -> Parsed<Vec<Value>> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        if !self.pending.is_empty() || self.frames == 0 {
            return Err("Incomplete Cursor response");
        }
        if self.mode == Mode::Agent {
            if !self.ended {
                self.end_agent(None);
            }
            return Ok(self.take_agent_events());
        }
        Ok(self.events)
    }

    fn text(&mut self, text: &str) {
        if !text.is_empty() {
            self.events.push(json!({"type":"text","value":text}));
            self.emitted = true;
        }
    }

    pub(super) fn next_agent(&mut self, chunk: &mut &[u8]) -> Parsed<Vec<Value>> {
        debug_assert!(self.mode == Mode::Agent);
        let consumed = self.push_frame(chunk)?;
        *chunk = &chunk[consumed..];
        Ok(self.take_agent_events())
    }

    pub(super) fn confirmed_empty(&self) -> bool {
        self.ended && self.clean_empty && !self.emitted && self.failure.is_none()
    }

    fn agent(&mut self, payload: &[u8]) -> Parsed<()> {
        let server = Message::read(payload)?;
        let update = server.child(1)?;
        // Unknown updates, tool requests and even hidden thinking rule out replay.
        self.clean_empty &= matches!(server.0.as_slice(), [(1, Field::Bytes(_))])
            && matches!(update.0.as_slice(), [(14, Field::Bytes(bytes))] if bytes.is_empty());
        self.text(update.child(1)?.text(1)?);
        let delta = update.child(4)?.text(1)?;
        if !delta.is_empty() {
            if self.composer {
                if let Some(value) = self.composer_delta(delta) {
                    self.events.push(json!({"type":"text","value":value}));
                    self.emitted = true;
                }
            } else {
                self.thinking.push_str(delta);
            }
        }
        if update.has(14) {
            self.end_agent(None);
            return Ok(());
        }
        if server.has(4) {
            let kv = server.child(4)?;
            let metadata = kv.repeated(4).next().transpose()?.unwrap_or_default();
            let (field, result): (_, &[u8]) = match (kv.has(2), kv.has(3)) {
                (true, false) => (2, &[10, 0]),
                (false, true) => (3, &[]),
                _ => return Err(INVALID),
            };
            self.replies.push(reply(3, kv.number(1)?, metadata, field, result)?);
        }
        if server.has(2) {
            let exec = server.child(2)?;
            if !exec.has(11) {
                let mut variants = exec.0.iter().map(|f| f.0).filter(|&id| id != 1 && id != 15);
                let variant = variants.next().ok_or(INVALID)?;
                if variants.next().is_some() {
                    return Err(INVALID);
                }
                let mut rejected = Vec::new();
                let result: &[u8] = match variant {
                    10 => &[10, 2, 10, 0], // Request context: empty success, no duplicate tools.
                    9 => &[], // Diagnostics has no rejection variant.
                    2..=5 | 7 | 8 | 16 | 20 | 23 => {
                        let mut reason = Vec::new();
                        field_bytes(&mut reason, 2, b"Tool not available in this environment. Use the MCP tools provided instead.");
                        field_bytes(&mut rejected, 2, &reason);
                        &rejected
                    }
                    _ => {
                        self.events.push(json!({"type":"error","value":"Cursor AgentService requested an unsupported IDE tool"}));
                        self.ended = true;
                        return Ok(());
                    }
                };
                self.replies.push(reply(2, exec.number(1)?, exec.text(15)?.as_bytes(), variant, result)?);
                return Ok(());
            }
            let mcp = exec.child(11)?;
            let mut name = mcp.text(5)?;
            if name.is_empty() {
                name = mcp.text(1)?;
            }
            if name.is_empty() {
                self.events.push(json!({"type":"error","value":"Cursor AgentService requested an unsupported IDE tool"}));
            } else {
                let mut id = mcp.text(3)?.to_owned();
                if id.is_empty() {
                    id = format!("call_{}", uuid::Uuid::new_v4());
                }
                let args = object(&mcp, 2, 0)?.to_string();
                self.events.push(
                    json!({"type":"tool_call","value":{"id":id,"name":name,"arguments":args}}),
                );
                self.events
                    .push(json!({"type":"done","finishReason":"tool_calls"}));
            }
            self.ended = true;
        }
        Ok(())
    }

    fn composer_delta(&mut self, delta: &str) -> Option<String> {
        let mut answer = None;
        const END: &str = "</think>";
        let previous = self.thinking.len();
        self.thinking.push_str(delta);
        // Keep only enough overlap to detect a tag split across frames.
        let tail = self.thinking.len().saturating_sub(END.len() - 1);
        let tail = self.thinking.ceil_char_boundary(tail);
        let start = match self.thinking.rfind(END) {
            Some(tag) => {
                self.answer_units = Some(0);
                tag + END.len()
            }
            None => previous,
        };
        if let Some(units) = self.answer_units {
            let mut part = &self.thinking[start..];
            if units == 0 {
                part = part.trim_start_matches(Self::js_space);
            }
            let total = units + part.encode_utf16().count();
            self.answer_units = Some(total);
            // Node keeps its UTF-16 high-water mark even after another closing tag.
            if total > self.emitted_units {
                let skip = self.emitted_units - units;
                let value = if skip == 0 {
                    part.to_owned()
                } else {
                    char::decode_utf16(part.encode_utf16().skip(skip))
                        .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
                        .collect()
                };
                answer = Some(value);
                self.emitted_units = total;
            }
        }
        self.thinking.drain(..tail);
        answer
    }

    // ECMAScript whitespace includes BOM but excludes NEXT LINE.
    fn js_space(c: char) -> bool {
        c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
    }

    fn end_agent(&mut self, error: Option<&Value>) {
        self.ended = true;
        if !self.emitted && !self.composer {
            let thinking = std::mem::take(&mut self.thinking);
            self.text(thinking.trim_matches(Self::js_space));
        }
        if self.emitted {
            self.events.push(json!({"type":"done"}));
            return;
        }
        let mut message = String::new();
        let mut auth = false;
        if let Some(error) = error {
            let debug = &error["details"][0]["debug"];
            let details = &debug["details"];
            let first = |values: [&Value; 2]| {
                values
                    .into_iter()
                    .filter_map(Value::as_str)
                    .find(|v| !v.is_empty())
                    .unwrap_or_default()
                    .to_owned()
            };
            let code = first([&debug["error"], &error["code"]]);
            let detail = first([&details["detail"], &details["title"]]);
            auth = code == "ERROR_NOT_LOGGED_IN" || error["code"] == "unauthenticated";
            message = [code.as_str(), detail.as_str()]
                .into_iter()
                .filter(|s| !s.is_empty() && *s != "Error")
                .collect::<Vec<_>>()
                .join(": ");
            if message.is_empty() {
                message = first([&error["message"], error]);
                if message.is_empty() || message == "Error" {
                    message = code;
                }
            }
        }
        if message.is_empty() {
            message = "Cursor AgentService returned an empty turn".into();
        }
        self.events
            .push(json!({"type":"error","value":message,"auth":auth}));
    }
}

fn is_json(bytes: &[u8]) -> bool {
    bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{')
}

fn buffer_event(payload: &[u8]) -> Parsed<Option<Value>> {
    let root = Message::read(payload)?;
    if root.has(1) {
        let tool = root.child(1)?;
        let id = tool.text(3)?.split('\n').next().unwrap_or_default();
        let nested = tool.child(27)?.child(1)?;
        let name = if nested.has(1) {
            nested.text(1)?
        } else {
            tool.text(9)?
        };
        if !id.is_empty() && !name.is_empty() {
            let mut args = nested.text(3)?;
            if args.is_empty() {
                args = tool.text(10)?;
            }
            if args.is_empty() {
                args = "{}";
            }
            return Ok(Some(json!({"toolCall":{
                "id":id,"type":"function","function":{"name":name,"arguments":args},
                "isLast":tool.number(11)? != 0
            }})));
        }
    }
    let response = root.child(2)?;
    let text = response.text(1)?;
    let thinking = response.child(25)?.text(1)?;
    Ok(
        (!text.is_empty() || !thinking.is_empty())
            .then(|| json!({"text":text,"thinking":thinking})),
    )
}

const MAX_DEPTH: usize = 32;
const MAX_FIELDS: usize = 65_536;

fn object(message: &Message<'_>, field: u32, depth: usize) -> Parsed<Value> {
    let mut map = serde_json::Map::new();
    for entry in message.repeated(field) {
        let pair = Message::read(entry?)?;
        let key = pair.text(1)?;
        if !key.is_empty() {
            map.insert(key.to_owned(), agent_value(pair.child(2)?, depth + 1)?);
        }
    }
    Ok(Value::Object(map))
}

fn agent_value(value: Message<'_>, depth: usize) -> Parsed<Value> {
    if depth > MAX_DEPTH {
        return Err(LIMIT);
    }
    if value.has(1) {
        return Ok(Value::Null);
    }
    if value.has(4) {
        return Ok(Value::Bool(value.number(4)? != 0));
    }
    if let Some(field) = value.first(2) {
        let Field::Double(n) = field else {
            return Err(INVALID);
        };
        return Ok(json!(n));
    }
    if value.has(3) {
        return Ok(value.text(3)?.into());
    }
    if value.has(5) {
        return object(&value.child(5)?, 1, depth);
    }
    if value.has(6) {
        let mut list = Vec::new();
        for bytes in value.child(6)?.repeated(1) {
            list.push(agent_value(Message::read(bytes?)?, depth + 1)?);
        }
        return Ok(Value::Array(list));
    }
    Ok(Value::Null)
}

#[derive(Clone, Copy)]
enum Field<'a> {
    Number(u64),
    Bytes(&'a [u8]),
    Double(f64),
    Fixed32,
}

struct Message<'a>(Vec<(u32, Field<'a>)>);

impl<'a> Message<'a> {
    fn read(mut bytes: &'a [u8]) -> Parsed<Self> {
        let mut fields = Vec::new();
        while !bytes.is_empty() {
            let tag = u32::try_from(varint(&mut bytes)?).map_err(|_| INVALID)?;
            if tag < 8 || fields.len() >= MAX_FIELDS {
                return Err(INVALID);
            }
            let field = match tag & 7 {
                0 => Field::Number(varint(&mut bytes)?),
                1 => Field::Double(f64::from_le_bytes(take(&mut bytes, 8)?.try_into().unwrap())),
                2 => {
                    let len = usize::try_from(varint(&mut bytes)?).map_err(|_| INVALID)?;
                    Field::Bytes(take(&mut bytes, len)?)
                }
                5 => {
                    take(&mut bytes, 4)?;
                    Field::Fixed32
                }
                _ => return Err(INVALID),
            };
            fields.push((tag >> 3, field));
        }
        Ok(Self(fields))
    }

    fn first(&self, id: u32) -> Option<Field<'a>> {
        self.0.iter().find(|f| f.0 == id).map(|f| f.1)
    }

    fn has(&self, id: u32) -> bool {
        self.first(id).is_some()
    }

    fn repeated(&self, id: u32) -> impl Iterator<Item = Parsed<&'a [u8]>> + '_ {
        self.0.iter().filter(move |f| f.0 == id).map(|f| match f.1 {
            Field::Bytes(bytes) => Ok(bytes),
            _ => Err(INVALID),
        })
    }

    fn child(&self, id: u32) -> Parsed<Self> {
        Self::read(self.repeated(id).next().transpose()?.unwrap_or_default())
    }

    fn text(&self, id: u32) -> Parsed<&'a str> {
        let bytes = self.repeated(id).next().transpose()?.unwrap_or_default();
        std::str::from_utf8(bytes).map_err(|_| INVALID)
    }

    fn number(&self, id: u32) -> Parsed<u64> {
        match self.first(id) {
            Some(Field::Number(n)) => Ok(n),
            None => Ok(0),
            _ => Err(INVALID),
        }
    }
}

fn take<'a>(bytes: &mut &'a [u8], n: usize) -> Parsed<&'a [u8]> {
    let (field, rest) = bytes.split_at_checked(n).ok_or(INVALID)?;
    *bytes = rest;
    Ok(field)
}

fn varint(bytes: &mut &[u8]) -> Parsed<u64> {
    let mut value = 0;
    for shift in (0..=63).step_by(7) {
        let byte = take(bytes, 1)?[0];
        if shift == 63 && byte > 1 {
            return Err(INVALID);
        }
        value |= u64::from(byte & 127) << shift;
        if byte < 128 {
            return Ok(value);
        }
    }
    Err(INVALID)
}

fn decompress(input: &[u8], limit: usize) -> Parsed<Vec<u8>> {
    use flate2::bufread::{DeflateDecoder, GzDecoder, ZlibDecoder};
    use std::io::{ErrorKind, Read};

    const FAILED: &str = "Invalid compressed Cursor frame";
    let mut output = Vec::new();
    let mut remaining = input;
    let cap = limit as u64 + 1;
    let result = if input.starts_with(&[0x1f, 0x8b]) {
        GzDecoder::new(&mut remaining).take(cap).read_to_end(&mut output)
    } else {
        ZlibDecoder::new(&mut remaining).take(cap).read_to_end(&mut output)
    };
    if let Err(error) = result {
        // Retry raw deflate only on a format error before any output.
        if !output.is_empty() || !matches!(error.kind(), ErrorKind::InvalidInput | ErrorKind::InvalidData) {
            return Err(FAILED);
        }
        remaining = input;
        DeflateDecoder::new(&mut remaining)
            .take(cap)
            .read_to_end(&mut output)
            .map_err(|_| FAILED)?;
    }
    if output.len() > limit {
        return Err(LIMIT);
    }
    if !remaining.is_empty() {
        return Err(FAILED);
    }
    Ok(output)
}
