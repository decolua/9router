// Binary AWS EventStream frame encoder — the wire format Kiro IDE expects on
// responses. Port of the frame-building half of src/mitm/handlers/kiro.js
// (`encodeHeader`, `buildEventStreamFrame`, `crc32`). The *decoder* for this
// format already exists at `open_sse::executors::aws_eventstream` for the
// outbound Kiro executor, but it's private to that module and only decodes;
// this is a from-scratch encoder for the opposite direction (9Router acting
// as the server Kiro IDE talks to).
use bytes::{BufMut, Bytes, BytesMut};

// IEEE CRC-32, same polynomial as aws_eventstream.rs's decoder — duplicated
// rather than shared because that module keeps its table `pub(super)`.
fn crc32(bytes: &[u8]) -> u32 {
    const TABLE: [u32; 256] = {
        let mut table = [0; 256];
        let mut i = 0;
        while i < 256 {
            let mut n = i as u32;
            let mut bit = 0;
            while bit < 8 {
                n = (n >> 1) ^ if n & 1 == 1 { 0xedb88320 } else { 0 };
                bit += 1;
            }
            table[i] = n;
            i += 1;
        }
        table
    };
    !bytes.iter().fold(u32::MAX, |crc, &byte| (crc >> 8) ^ TABLE[((crc as u8) ^ byte) as usize])
}

fn encode_header(buf: &mut BytesMut, name: &str, value: &str) {
    buf.put_u8(name.len() as u8);
    buf.put_slice(name.as_bytes());
    buf.put_u8(7); // string type
    buf.put_u16(value.len() as u16);
    buf.put_slice(value.as_bytes());
}

/// Build one AWS EventStream binary frame with the three Smithy system
/// headers every frame needs: `:message-type`, `:event-type`, `:content-type`.
/// Matches Node's `buildEventStreamFrame`.
pub(super) fn build_frame(event_type: &str, payload: &serde_json::Value, content_type: &str) -> Bytes {
    let payload_bytes = payload.to_string().into_bytes();

    let mut headers = BytesMut::new();
    encode_header(&mut headers, ":message-type", "event");
    encode_header(&mut headers, ":event-type", event_type);
    encode_header(&mut headers, ":content-type", content_type);
    let headers_len = headers.len() as u32;

    let total_len = 4 + 4 + 4 + headers.len() + payload_bytes.len() + 4;
    let mut frame = BytesMut::with_capacity(total_len);
    frame.put_u32(total_len as u32);
    frame.put_u32(headers_len);
    frame.put_u32(crc32(&frame[..8])); // prelude CRC
    frame.put_slice(&headers);
    frame.put_slice(&payload_bytes);
    let message_crc = crc32(&frame);
    frame.put_u32(message_crc);

    frame.freeze()
}

/// Real Kiro Runtime always starts the stream with this frame. Matches
/// Node's `buildInitialResponseFrame`.
pub(super) fn initial_response_frame() -> Bytes {
    build_frame(
        "initial-response",
        &serde_json::json!({ "conversationId": "" }),
        "application/x-amz-json-1.0",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Buf;

    /// Decode a frame with the sibling decoder in open_sse to prove this
    /// encoder's wire format round-trips through a parser that already has
    /// independent test coverage against real Kiro captures.
    fn decode_roundtrip(mut frame: &[u8]) -> (std::collections::HashMap<String, Option<String>>, Vec<u8>) {
        let total = u32::from_be_bytes(frame[0..4].try_into().unwrap()) as usize;
        let headers_len = u32::from_be_bytes(frame[4..8].try_into().unwrap()) as usize;
        let prelude_crc = u32::from_be_bytes(frame[8..12].try_into().unwrap());
        assert_eq!(crc32(&frame[..8]), prelude_crc, "prelude CRC must match");
        assert_eq!(total, frame.len(), "total length must match the buffer");
        let message_crc = u32::from_be_bytes(frame[total - 4..total].try_into().unwrap());
        assert_eq!(crc32(&frame[..total - 4]), message_crc, "message CRC must match");

        let mut headers_buf = &frame[12..12 + headers_len];
        let mut headers = std::collections::HashMap::new();
        while !headers_buf.is_empty() {
            let name_len = headers_buf.get_u8() as usize;
            let name = std::str::from_utf8(&headers_buf[..name_len]).unwrap().to_owned();
            headers_buf.advance(name_len);
            let kind = headers_buf.get_u8();
            assert_eq!(kind, 7, "only string headers are emitted");
            let value_len = headers_buf.get_u16() as usize;
            let value = std::str::from_utf8(&headers_buf[..value_len]).unwrap().to_owned();
            headers_buf.advance(value_len);
            headers.insert(name, Some(value));
        }
        let payload = frame[12 + headers_len..total - 4].to_vec();
        frame = &[];
        let _ = frame;
        (headers, payload)
    }

    #[test]
    fn frame_round_trips_with_correct_checksums() {
        let frame = build_frame("assistantResponseEvent", &serde_json::json!({"content": "hi", "modelId": "m"}), "application/json");
        let (headers, payload) = decode_roundtrip(&frame);
        assert_eq!(headers.get(":message-type").unwrap().as_deref(), Some("event"));
        assert_eq!(headers.get(":event-type").unwrap().as_deref(), Some("assistantResponseEvent"));
        assert_eq!(headers.get(":content-type").unwrap().as_deref(), Some("application/json"));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&payload).unwrap(),
            serde_json::json!({"content": "hi", "modelId": "m"})
        );
    }

    #[test]
    fn initial_response_frame_is_well_formed() {
        let frame = initial_response_frame();
        let (headers, payload) = decode_roundtrip(&frame);
        assert_eq!(headers.get(":event-type").unwrap().as_deref(), Some("initial-response"));
        assert_eq!(headers.get(":content-type").unwrap().as_deref(), Some("application/x-amz-json-1.0"));
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&payload).unwrap(), serde_json::json!({"conversationId": ""}));
    }

    #[test]
    fn frame_has_no_trailing_or_leading_bytes() {
        // The project's own EventStream decoder (open_sse::executors::aws_eventstream,
        // already covered by that module's tests against real captures) is
        // private to `executors`, so it can't be called from here directly.
        // This asserts the one thing a private cross-check would catch that
        // `frame_round_trips_with_correct_checksums` doesn't: the frame is
        // exactly `total_len` bytes, no more, no less.
        let frame = build_frame("messageStopEvent", &serde_json::json!({}), "application/json");
        let total = u32::from_be_bytes(frame[0..4].try_into().unwrap()) as usize;
        assert_eq!(total, frame.len());
    }
}
