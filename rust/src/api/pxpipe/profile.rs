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
use super::{font, render};

#[derive(Clone, Copy)]
pub(super) enum Profile { Dense, Spaced, Gemini }

impl Profile {
    pub(super) fn resolve(model: &str) -> Option<Self> {
        let mut id = model.to_ascii_lowercase();
        let mut base = String::new();
        let mut rest = id.as_str();
        while let Some((prefix, tag)) = rest.split_once('[') {
            let Some((_, tail)) = tag.split_once(']') else { break };
            base.push_str(prefix);
            rest = tail;
        }
        base.push_str(rest);
        id = base;
        let name = id.rsplit('/').next()?;
        let matches = |target: &str| name == target || name.strip_prefix(target).is_some_and(|s| s.starts_with('-'));
        if id.contains("grok") || id.contains("qwen") { return None; }
        if matches("gemini") {
            let version = name.strip_prefix("gemini-").unwrap_or_default();
            if version.is_empty() && name != "gemini" { return None; }
            let number = |s: &str| s.split(|c: char| !c.is_ascii_digit()).next()?.parse::<u64>().ok();
            let major = number(version).unwrap_or(0);
            let minor = version.split_once('.').filter(|(v,_)| v.bytes().all(|b| b.is_ascii_digit())).and_then(|(_, s)| number(s)).unwrap_or(0);
            return (matches!(version, "" | "pro" | "flash" | "3.6-flash" | "3.7-flash" | "3.1-flash" | "3.1-flash-lite")
                || major > 3 || major == 3 && minor >= 8).then_some(Self::Gemini);
        }
        if id.contains("gemini") { return None; }
        if matches("claude-opus-5-5") { return Some(Self::Spaced); }
        if !matches("claude-fable-5") { return None; }
        let suffix = name.strip_prefix("claude-fable-5-").unwrap_or_default();
        let minor = suffix.split(|c: char| !c.is_ascii_digit()).next()?;
        Some(if minor.len() <= 2 && minor.parse::<u8>().unwrap_or(0) > 0 { Self::Spaced } else { Self::Dense })
    }

    pub(super) fn height(self) -> usize {
        font::CELL_H + if matches!(self, Self::Spaced) { 2 } else { 0 }
    }

    pub(super) fn lines(self) -> usize {
        (render::MAX_HEIGHT_PX - 2 * render::PAD_Y) / self.height()
    }

    pub(super) fn tokens(self, cols: usize, rows: usize) -> usize {
        let width = 2 * render::PAD_X + cols * font::CELL_W;
        let height = 2 * render::PAD_Y + rows * self.height();
        match self {
            Self::Gemini if (width, height) == (1568, 728) => 1078,
            Self::Gemini => 1120,
            _ => width.div_ceil(28) * height.div_ceil(28),
        }
    }
}
