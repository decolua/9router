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

use std::fmt::Write;
use super::profile::Profile;

use super::font::{self, CELL_H, CELL_W};
use super::png::{encode_gray_png, encode_rgb_png};

pub(super) const COLS: usize = 312;
pub(super) const MAX_HEIGHT_PX: usize = 728;
pub(super) const MAX_CHARS: usize = 28_080;
pub(super) const PAD_X: usize = 4;
pub(super) const PAD_Y: usize = 4;
pub(super) const LINES_PER_IMAGE: usize = (MAX_HEIGHT_PX - 2 * PAD_Y) / CELL_H;
pub(super) const NL_SENTINEL: char = '↵';
pub(super) const SLOT_MARK_USER: char = '\x01';
pub(super) const SLOT_MARK_ASSISTANT: char = '\x02';
const TAB_WIDTH: usize = 4;
const USER_INK: [u8; 3] = [150, 20, 20];
const ASSISTANT_INK: [u8; 3] = [20, 40, 160];

pub(super) struct RenderedImage {
    pub(super) png: Vec<u8>,
    pub(super) width: usize,
    pub(super) height: usize,
    pub(super) chars_rendered: usize,
    pub(super) dropped_chars: usize,
}

pub(super) fn max_chars_per_image(cols: usize) -> usize {
    cols.max(1).saturating_mul(LINES_PER_IMAGE).min(MAX_CHARS)
}

pub(super) fn neutralize_sentinel(text: &str) -> String {
    text.replace(NL_SENTINEL, "⏎")
}

pub(super) fn slot_copy_body(text: &str) -> String {
    text.replace([SLOT_MARK_USER, SLOT_MARK_ASSISTANT], "\x03")
}

fn cells(ch: char) -> usize {
    font::glyph(ch).map_or(1, |glyph| glyph.cells)
}

fn minified_lines(text: &str) -> impl Iterator<Item = &str> {
    let mut lines = text.split('\n').peekable();
    let mut breaks = 0;
    std::iter::from_fn(move || loop {
        let line = lines.next()?.trim_end_matches([' ', '\t']);
        if !line.is_empty() {
            breaks = 0;
        }
        if lines.peek().is_none() {
            return Some(line);
        }
        breaks += 1;
        if breaks <= 3 {
            return Some(line);
        }
    })
}

fn expand_tabs(line: &str) -> String {
    if !line.contains('\t') {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    let mut col = 0;
    for ch in line.chars() {
        if ch == '\t' {
            let span = TAB_WIDTH - col % TAB_WIDTH;
            out.push('→');
            out.extend(std::iter::repeat_n(' ', span - 1));
            col += span;
        } else {
            out.push(ch);
            col += cells(ch);
        }
    }
    out
}

pub(super) fn reflow(text: &str) -> Option<String> {
    if text.contains(NL_SENTINEL) {
        return None;
    }
    let mut out = String::with_capacity(text.len());
    for (index, line) in minified_lines(text).enumerate() {
        if index > 0 {
            out.push(NL_SENTINEL);
        }
        out.push_str(&expand_tabs(line));
    }
    Some(out)
}

fn escape_exempt(ch: char) -> bool {
    matches!(ch as u32, 0..=0x1f | 0x7f..=0x9f | 0x300..=0x36f | 0x200b..=0x200d
        | 0x2060 | 0xfeff | 0xfe00..=0xfe0f | 0xe0100..=0xe01ef)
}

fn prepare_line(line: &str, pad: bool) -> String {
    let expanded = expand_tabs(line);
    let mut out = String::with_capacity(expanded.len());
    for ch in expanded.chars() {
        let marker = pad && ch == NL_SENTINEL;
        if marker {
            out.push(' ');
        }
        if !escape_exempt(ch) && font::glyph(ch).is_none() {
            let _ = write!(out, "[U+{:X}]", ch as u32);
        } else {
            out.push(ch);
        }
        if marker {
            out.push(' ');
        }
    }
    out
}

pub(super) fn shrink_cols_to_content(text: &str, cols: usize) -> usize {
    let cap = cols.max(1);
    let mut widest = 1;
    for line in text.split('\n') {
        widest = widest.max(prepare_line(line, true).chars().map(cells).sum());
        if widest >= cap {
            return cap;
        }
    }
    widest
}

fn wrap_lines(text: &str, cols: usize, pad: bool) -> Vec<String> {
    let mut lines = Vec::new();
    for line in minified_lines(text) {
        let mut row = String::new();
        let mut used = 0;
        for ch in prepare_line(line, pad).chars() {
            let advance = cells(ch);
            if used + advance > cols {
                lines.push(std::mem::take(&mut row));
                used = 0;
            }
            row.push(ch);
            used += advance;
        }
        lines.push(row);
    }
    lines
}

fn page_len(lines: &[String], cols: usize, max_chars: usize, profile: Profile) -> usize {
    let limit = profile.lines().min((max_chars / cols).max(1));
    let mut used = 0;
    for (index, line) in lines.iter().take(limit).enumerate() {
        // The page budget uses UTF-16 units, including separators between rows.
        used += line.encode_utf16().count() + usize::from(index > 0);
        if index > 0 && used > max_chars {
            return index;
        }
    }
    lines.len().min(limit)
}

fn render_page(text: &str, cols: usize, slots: Option<&str>, profile: Profile) -> Option<RenderedImage> {
    // Rewrap the sliced page after trimming, without padding newline markers twice.
    let lines = wrap_lines(text, cols, false);
    let slot_lines = slots.map(|s| wrap_lines(s, cols, false));
    let rows = lines.len().min(profile.lines());
    let width = 2 * PAD_X + cols * CELL_W;
    let height = 2 * PAD_Y + rows * profile.height();
    let channels = if slots.is_some() { 3 } else { 1 };
    let mut pixels = vec![255u8; width * height * channels];
    let mut dropped_chars = 0;
    for (row, line) in lines.iter().take(rows).enumerate() {
        let mut marks = slot_lines.as_ref().and_then(|s| s.get(row)).into_iter().flat_map(|s| s.chars());
        let mut col = 0;
        for ch in line.chars() {
            if col >= cols {
                break;
            }
            let ink = match marks.next() {
                Some(SLOT_MARK_USER) => USER_INK,
                Some(SLOT_MARK_ASSISTANT) => ASSISTANT_INK,
                _ => [0; 3],
            };
            let Some(glyph) = font::glyph(ch) else {
                dropped_chars += 1;
                col += 1;
                continue;
            };
            for y in 0..CELL_H {
                let start = (PAD_Y + row * profile.height() + y) * width + PAD_X + col * CELL_W;
                for x in 0..glyph.cells * CELL_W {
                    let coverage = u16::from(glyph.pixel(x, y));
                    if coverage == 0 {
                        continue;
                    }
                    let offset = (start + x) * channels;
                    for channel in 0..channels {
                        let value = 255 - (coverage * (255 - u16::from(ink[channel])) + 127) / 255;
                        let pixel = pixels.get_mut(offset + channel)?;
                        *pixel = (*pixel).min(value as u8);
                    }
                }
            }
            col += glyph.cells;
        }
    }
    let png = if slots.is_some() {
        encode_rgb_png(&pixels, width, height)?
    } else {
        encode_gray_png(&pixels, width, height)?
    };
    let chars_rendered = if rows == lines.len() {
        text.chars().count()
    } else {
        lines[..rows].iter().map(|line| line.chars().count()).sum::<usize>() + rows.saturating_sub(1)
    };
    Some(RenderedImage { png, width, height, chars_rendered, dropped_chars })
}

pub(super) fn render_text_to_pngs(
    text: &str,
    cols: usize,
    max_chars: usize,
    slot_text: Option<&str>,
    profile: Profile,
) -> Option<Vec<RenderedImage>> {
    if !font::font_available() || !(1..=COLS).contains(&cols) || max_chars == 0 {
        return None;
    }
    if text.len() > super::runtime::MAX_FRAME || !super::runtime::live() { return None; }
    // Every page covers at most MAX_CHARS UTF-16 units before escaping.
    if text.encode_utf16().count() > super::messages::MAX_IMAGES * MAX_CHARS { return None; }
    let lines = wrap_lines(text, cols, true);
    let slots = slot_text.map(|s| wrap_lines(s, cols, true));
    let mut images = Vec::new();
    let mut start = 0;
    while start < lines.len() {
        if !super::runtime::live() || images.len() >= super::messages::MAX_IMAGES { return None; }
        let end = start + page_len(&lines[start..], cols, max_chars.min(MAX_CHARS), profile);
        let chunk = lines[start..end].join("\n");
        let marks = slots.as_ref().map(|s| s[start.min(s.len())..end.min(s.len())].join("\n"));
        images.push(render_page(&chunk, cols, marks.as_deref(), profile)?);
        start = end;
    }
    Some(images)
}
