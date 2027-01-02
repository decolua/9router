//! Incremental AWS EventStream framing; providers interpret the verified payload.
use bytes::{Buf, Bytes};
use std::collections::HashMap;

const PRELUDE: usize = 12;
const OVERHEAD: usize = PRELUDE + 4;
const MAX_FRAME: usize = 24 * 1024 * 1024;
const MAX_HEADERS: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Error {
    Limit,
    Corrupt,
    Truncated,
}

type Headers = HashMap<String, Option<String>>;

pub(super) struct Frame {
    headers: Headers,
    pub(super) payload: Bytes,
}

impl Frame {
    pub(super) fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name)?.as_deref()
    }
}

// IEEE CRC-32 is a wire checksum, not an authentication mechanism.
fn checksum(bytes: &[u8]) -> u32 {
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
    !bytes.iter().fold(u32::MAX, |crc, &byte| {
        (crc >> 8) ^ TABLE[((crc as u8) ^ byte) as usize]
    })
}

fn take<'a>(src: &mut &'a [u8], len: usize) -> Result<&'a [u8], Error> {
    let (value, rest) = src.split_at_checked(len).ok_or(Error::Corrupt)?;
    *src = rest;
    Ok(value)
}

fn parse_headers(mut src: &[u8]) -> Result<Headers, Error> {
    let mut headers = Headers::new();
    while !src.is_empty() {
        let len = take(&mut src, 1)?[0] as usize;
        let name = std::str::from_utf8(take(&mut src, len)?).map_err(|_| Error::Corrupt)?;
        if name.is_empty() || headers.contains_key(name) {
            return Err(Error::Corrupt);
        }
        let kind = take(&mut src, 1)?[0];
        let size = match kind {
            0 | 1 => 0,
            2 => 1,
            3 => 2,
            4 => 4,
            5 | 8 => 8,
            6 | 7 => take(&mut src, 2)?.get_u16() as usize,
            9 => 16,
            _ => return Err(Error::Corrupt),
        };
        let bytes = take(&mut src, size)?;
        let value = match kind {
            7 => Some(std::str::from_utf8(bytes).map_err(|_| Error::Corrupt)?.to_owned()),
            _ if matches!(
                name,
                ":message-type" | ":event-type" | ":exception-type" | ":error-code"
            ) => return Err(Error::Corrupt),
            _ => None,
        };
        headers.insert(name.to_owned(), value);
    }
    Ok(headers)
}

#[derive(Default)]
pub(super) struct Decoder {
    prelude: [u8; PRELUDE],
    filled: usize,
    target: usize,
    headers: usize,
    frame: Vec<u8>,
}

impl Decoder {
    // Consume at most one frame. Discard the decoder on any error.
    pub(super) fn feed(&mut self, input: &mut &[u8]) -> Result<Option<Frame>, Error> {
        if self.target == 0 {
            let count = (PRELUDE - self.filled).min(input.len());
            self.prelude[self.filled..self.filled + count].copy_from_slice(take(input, count)?);
            self.filled += count;
            if self.filled < PRELUDE {
                return Ok(None);
            }
            let mut src = self.prelude.as_slice();
            let total = src.get_u32() as usize;
            let headers = src.get_u32() as usize;
            if checksum(&self.prelude[..8]) != src.get_u32() {
                return Err(Error::Corrupt);
            }
            if total > MAX_FRAME || headers > MAX_HEADERS {
                return Err(Error::Limit);
            }
            if total < OVERHEAD || headers > total - OVERHEAD {
                return Err(Error::Corrupt);
            }
            self.target = total;
            self.headers = headers;
            self.frame.extend_from_slice(&self.prelude);
        }
        let count = (self.target - self.frame.len()).min(input.len());
        self.frame.extend_from_slice(take(input, count)?);
        if self.frame.len() < self.target {
            return Ok(None);
        }
        let end = self.target - 4;
        let (body, mut trailer) = self.frame.split_at(end);
        if checksum(body) != trailer.get_u32() {
            return Err(Error::Corrupt);
        }
        let start = PRELUDE + self.headers;
        let headers = parse_headers(&body[PRELUDE..start])?;
        let payload = Bytes::from(std::mem::take(&mut self.frame)).slice(start..end);
        self.filled = 0;
        self.target = 0;
        Ok(Some(Frame { headers, payload }))
    }

    pub(super) fn finish(&self) -> Result<(), Error> {
        if self.filled != 0 {
            return Err(Error::Truncated);
        }
        Ok(())
    }
}
