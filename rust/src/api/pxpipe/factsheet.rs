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
use super::{messages::len, render::MAX_CHARS};
use std::collections::{HashMap, HashSet};

const MAX_SCAN: usize = 262_144;
const MAX_SEEN: usize = 2048;
const MAX_TOKENS: usize = 96;
const MAX_URLS: usize = 8;
const MAX_CHUNK: usize = 512;
const MAX_LEN: usize = 120;

type Counts = HashMap<String, usize>;
fn word(c: u8) -> bool { c.is_ascii_alphanumeric() || c == b'_' }
fn upper(c: u8) -> bool { c.is_ascii_uppercase() || c.is_ascii_digit() }
fn path(c: u8) -> bool { word(c) || b".@+-".contains(&c) }
fn run(s: &[u8], f: impl Fn(u8) -> bool) -> usize { s.iter().take_while(|&&c| f(c)).count() }
fn boundary(s: &[u8], n: usize) -> bool { !s.get(n).is_some_and(|&c| word(c)) }
fn digit(s: &[u8]) -> bool { s.iter().any(u8::is_ascii_digit) }
fn number(s: &[u8]) -> usize { run(s, |c| c.is_ascii_digit()) }
fn opaque(s: &[u8]) -> usize { run(s, |c| !b")\"'<>".contains(&c)) }

fn email(s: &[u8]) -> usize {
    let at = run(s, |c| word(c) || b".!#$%&'*+/=?^`{|}~-".contains(&c));
    if at == 0 || s.get(at) != Some(&b'@') { return 0; }
    let mut i = at + 1;
    let mut end = 0;
    while s.get(i).is_some_and(u8::is_ascii_alphanumeric) {
        let mut size = run(&s[i..], |c| c.is_ascii_alphanumeric() || c == b'-').min(63);
        while s[i+size-1] == b'-' { size -= 1; }
        i += size;
        if i - size > at + 1 && boundary(s,i) { end = i; }
        if s.get(i) != Some(&b'.') { break; }
        i += 1;
    }
    end
}

fn currency(s: &[u8]) -> usize {
    let Some(start) = ["$","€","£","¥","USD","EUR","GBP","CAD","AUD","CHF","JPY"].iter()
        .find(|v| s.starts_with(v.as_bytes())).map(|v| v.len()) else { return 0 };
    if !s.get(start).is_some_and(u8::is_ascii_digit) { return 0; }
    let mut i = start + run(&s[start..], |c| c.is_ascii_digit() || b",_".contains(&c));
    while i > start {
        if s[i-1].is_ascii_digit() {
            if s.get(i) == Some(&b'.') && number(&s[i+1..]) == 2 && boundary(s,i+3) { return i+3; }
            if boundary(s,i) { return i; }
        }
        i -= 1;
    }
    0
}

fn version(s: &[u8], decimal: bool) -> usize {
    let start = usize::from(!decimal && s[0] == b'v');
    let mut i = start + number(&s[start..]);
    if i == start { return 0; }
    let mut end = 0;
    for _ in 0..(if decimal { 1 } else { 2 }) {
        if s.get(i) != Some(&b'.') || !s.get(i+1).is_some_and(u8::is_ascii_digit) { break; }
        i += 1 + number(&s[i+1..]);
        if boundary(s,i) { end = i; }
        if !decimal && matches!(s.get(i),Some(b'-' | b'+')) {
            let mut k = i+1+run(&s[i+1..], |c| word(c) || c == b'.');
            while k > i+1 && s[k-1] == b'.' && boundary(s,k) { k -= 1; }
            if k > i+1 { return k; }
        }
    }
    end
}

fn file(s: &[u8], dir: bool) -> usize {
    let mut i = if dir { 0 } else { run(s, |c| word(c) || b"@~+-".contains(&c)) };
    let mut end = 0;
    let mut n = 0;
    while s.get(i) == Some(&b'/') {
        i += 1;
        let size = run(&s[i..],path);
        if size == 0 { break; }
        n += 1;
        if dir && n >= 2 { end = i+size+usize::from(s.get(i+size)==Some(&b'/')); }
        if !dir {
            for k in i+1..i+size {
                if s[k] == b'.' && s.get(k+1).is_some_and(u8::is_ascii_alphabetic) {
                    let j = k+1+run(&s[k+1..],word);
                    if j-k <= 10 { end = j; }
                }
            }
        }
        i += size;
    }
    end
}

fn groups(s: &[u8], sep: u8) -> usize {
    let mut i = run(s,upper);
    if i < (if sep == b'_' { 3 } else { 2 }) { return 0; }
    let mut end = 0;
    while s.get(i) == Some(&sep) && s.get(i+1).is_some_and(|&v| upper(v)) {
        i += 1 + run(&s[i+1..],upper);
        if boundary(s,i) { end = i; }
    }
    if sep == b'-' && !digit(&s[..end]) { return 0; }
    end
}

fn shape(k: usize, s: &[u8]) -> usize {
    let c = s[0];
    let n = match k {
        0 | 1 if c.is_ascii_alphabetic() => {
            let i = run(s, |x| if k == 0 { upper(x) || x == b'_' } else { word(x) });
            if i < 3 || s.get(i) != Some(&b'=') { return 0; }
            let tail = &s[i+1..];
            let size = if k == 0 { opaque(tail) } else { run(tail, |v| word(v) || b".:/+-".contains(&v)).min(64) };
            return if size > 0 { i+1+size } else { 0 };
        }
        2 if s.starts_with(b"http://") || s.starts_with(b"https://") => {
            let size = opaque(s);
            return if size > 7+usize::from(s[4]==b's') { size } else { 0 };
        }
        3 => return email(s),
        4 if s.len() >= 36 && s[..36].iter().enumerate().all(|(i,b)| if matches!(i,8|13|18|23) { *b == b'-' } else { b.is_ascii_hexdigit() }) => 36,
        5 if s.len() >= 12 && s[..2].iter().all(u8::is_ascii_uppercase) && s[2..4].iter().all(u8::is_ascii_digit) => {
            let n = run(s, upper);
            if !(12..=34).contains(&n) { return 0; }
            n
        }
        6 => return currency(s),
        7 | 8 => return file(s,k==8),
        9 => {
            let i = run(s, |x| x.is_ascii_hexdigit() && !x.is_ascii_uppercase());
            if !(7..=40).contains(&i) || !digit(&s[..i]) { return 0; }
            i
        }
        10 | 13 => return version(s,k==13),
        11 if c == b'-' => {
            let start = if s.get(1) == Some(&b'-') { 2 } else { 1 };
            let size = run(&s[start..], |x| word(x) || x == b'-');
            return if size >= 2 && s[start].is_ascii_alphabetic() { start+size } else { 0 };
        }
        12 if c.is_ascii_digit() => {
            let i = run(s, |v| v.is_ascii_digit() || b",_".contains(&v));
            if i < 4 { return 0; }
            i
        }
        14 | 16 if c.is_ascii_uppercase() => return groups(s, if k==14 { b'_' } else { b'-' }),
        15 if c.is_ascii_alphabetic() => {
            let i = run(s, |v| v.is_ascii_alphanumeric());
            let j = if c.is_ascii_uppercase() { 1+run(&s[1..i], |v| v.is_ascii_lowercase() || v.is_ascii_digit()) } else { run(s, |v| v.is_ascii_lowercase()) };
            if j == i || j == 1 && c.is_ascii_uppercase() || !s[j].is_ascii_uppercase() { return 0; }
            i
        }
        _ => return 0,
    };
    if boundary(s,n) { n } else { 0 }
}

fn tier(t: &str) -> u8 {
    let s = t.as_bytes();
    if [0,3,4,5,6,9,11,13,14,16].iter().any(|&k| shape(k,s)==s.len())
        || s.len() >= 8 && shape(15,s)==s.len()
        || s[0].is_ascii_digit() && s.iter().all(|v| v.is_ascii_digit() || b",_".contains(v)) { return 0; }
    if t.starts_with("https://") || t.starts_with("http://") { 2 } else { 1 }
}

fn rank(counts: Counts, collapse: bool) -> Vec<(String,usize)> {
    let mut entries: Vec<_> = counts.into_iter().collect();
    entries.sort_unstable_by(|(a,_),(b,_)| len(b).cmp(&len(a)).then_with(|| a.encode_utf16().cmp(b.encode_utf16())));
    if collapse {
        let mut specific: Vec<(String,usize)> = Vec::new();
        for entry in entries {
            if !super::runtime::live() { return Vec::new(); }
            if !specific.iter().any(|(k,_)| k.contains(entry.0.as_str())) { specific.push(entry); }
        }
        entries = specific;
    }
    entries.sort_by_cached_key(|(t,_)| tier(t));
    let mut urls = 0;
    entries.into_iter().filter(|(t,_)| {
        if tier(t) != 2 { return true; }
        urls += 1;
        urls <= MAX_URLS
    }).take(MAX_TOKENS).collect()
}

fn extract(source: &str) -> Vec<(String,usize)> {
    let mut counts = Counts::new();
    for chunk in source.split(|c: char| c.is_whitespace() || c == '\u{feff}') {
        if !super::runtime::live() { return Vec::new(); }
        if !(3..=MAX_CHUNK).contains(&len(chunk)) { continue; }
        let s = chunk.as_bytes();
        let mut seen = HashSet::new();
        for k in 0..17 {
            let mut i = 0;
            while i < s.len() {
                let left = i > 0 && word(s[i-1]);
                if match k {
                    6 => false,
                    7 => left || i > 0 && b"@~+-".contains(&s[i-1]),
                    8 => s[i] != b'/',
                    11 => left || i > 0 && s[i-1]==b'-',
                    _ => left == word(s[i]),
                } { i += 1; continue; }
                let size = shape(k,&s[i..]);
                if size == 0 { i += 1; continue; }
                if let Some(t) = chunk.get(i..i+size) {
                    let token = t.trim_end_matches(['.',',',';',':','!','?']);
                    if (3..=MAX_LEN).contains(&len(token)) && seen.insert((i,token)) {
                        *counts.entry(token.to_owned()).or_default() += 1;
                    }
                }
                i += size;
            }
        }
        if counts.len() >= MAX_SEEN { break; }
    }
    rank(counts,true)
}

pub(super) fn sheet(source: &str) -> String {
    let entries = if len(source) <= MAX_SCAN { extract(source) } else {
        let mut merged = Counts::new();
        let units: Vec<_> = source.encode_utf16().collect();
        for page in units.chunks(MAX_CHARS) {
            if !super::runtime::live() { return String::new(); }
            for (key,n) in extract(&String::from_utf16_lossy(page)) { *merged.entry(key).or_default() += n; }
        }
        rank(merged,false)
    };
    if entries.is_empty() { return String::new(); }
    let note = if entries.iter().any(|(_,n)| *n >= 2) { "; ×N marks a token that occurs N times within the imaged content" } else { "" };
    let tokens = entries.into_iter().map(|(t,n)| if n >= 2 { format!("{t} ×{n}") } else { t }).collect::<Vec<_>>().join(" · ");
    format!("[Exact identifiers from the rendered context above (paths, ids, versions, numbers) — quote these verbatim instead of transcribing them from the image{note}: {tokens}]")
}
