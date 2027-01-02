/*
MIT License

Copyright (c) 2026 claude-image-proxy contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

use std::io::Write;

use flate2::{write::ZlibEncoder, Compression, Crc};

const MAX_WIDTH: usize = 1568;
const MAX_HEIGHT: usize = 728;
const MAX_COLORS: usize = 16;
const SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

pub(super) fn encode_gray_png(pixels: &[u8], width: usize, height: usize) -> Option<Vec<u8>> {
    encode(pixels, width, height, 1)
}

pub(super) fn encode_rgb_png(pixels: &[u8], width: usize, height: usize) -> Option<Vec<u8>> {
    encode(pixels, width, height, 3)
}

fn color(pixel: &[u8]) -> [u8; 3] {
    if pixel.len() == 1 {
        [pixel[0]; 3]
    } else {
        [pixel[0], pixel[1], pixel[2]]
    }
}

fn encode(pixels: &[u8], width: usize, height: usize, channels: usize) -> Option<Vec<u8>> {
    if !(1..=MAX_WIDTH).contains(&width) || !(1..=MAX_HEIGHT).contains(&height) {
        return None;
    }
    let stride = width.checked_mul(channels)?;
    if pixels.len() != stride.checked_mul(height)? {
        return None;
    }

    let mut palette = [[0u8; 3]; MAX_COLORS];
    let mut count = 0;
    for pixel in pixels.chunks_exact(channels) {
        let rgb = color(pixel);
        if palette[..count].contains(&rgb) {
            continue;
        }
        if count == MAX_COLORS {
            count = 0;
            break;
        }
        palette[count] = rgb;
        count += 1;
    }
    let (depth, kind) = match count {
        0 => (8, if channels == 1 { 0 } else { 2 }),
        1..=2 => (1, 3),
        3..=4 => (2, 3),
        _ => (4, 3),
    };
    let mut header = [0u8; 13];
    header[..4].copy_from_slice(&u32::try_from(width).ok()?.to_be_bytes());
    header[4..8].copy_from_slice(&u32::try_from(height).ok()?.to_be_bytes());
    header[8] = depth;
    header[9] = kind;

    let mut png = SIGNATURE.to_vec();
    chunk(&mut png, b"IHDR", &header)?;
    if count != 0 {
        chunk(&mut png, b"PLTE", palette[..count].as_flattened())?;
    }

    // Stream filter-None scanlines into a single zlib stream without a second framebuffer.
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    let per_byte = 8 / usize::from(depth);
    let mut packed = [0u8; MAX_WIDTH / 2];
    for row in pixels.chunks_exact(stride) {
        encoder.write_all(&[0]).ok()?;
        if count == 0 {
            encoder.write_all(row).ok()?;
            continue;
        }
        let bytes = &mut packed[..width.div_ceil(per_byte)];
        bytes.fill(0);
        for (x, pixel) in row.chunks_exact(channels).enumerate() {
            let rgb = color(pixel);
            let index = palette[..count].iter().position(|entry| *entry == rgb)?;
            let shift = (per_byte - 1 - x % per_byte) * usize::from(depth);
            bytes[x / per_byte] |= (index as u8) << shift;
        }
        encoder.write_all(bytes).ok()?;
    }
    let compressed = encoder.finish().ok()?;
    chunk(&mut png, b"IDAT", &compressed)?;
    chunk(&mut png, b"IEND", &[])?;
    Some(png)
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) -> Option<()> {
    let len = u32::try_from(data.len()).ok()?;
    let mut crc = Crc::new();
    crc.update(kind);
    crc.update(data);
    out.try_reserve_exact(data.len().checked_add(12)?).ok()?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc.sum().to_be_bytes());
    Some(())
}
