//! DOM selectors and in-page scripts for the muse.ai web client.

pub(super) const INPUT: &str = "textarea";
pub(super) const AGENT_BUBBLE: &str = "div[class*=\"hatch-agent-bubble-bg\"]";
pub(super) const ATTACHMENT: &str = "[data-testid^=\"hatch-chat-attachment-presentation-\"]";
pub(super) const STOP_BUTTON: &str = "button[aria-label*=\"Stop\" i]";
pub(super) const APPROVAL_CARD: &str = "[data-testid=\"hatch-inline-approval-card\"]";
pub(super) const FILE_INPUT: &str = "input[type=\"file\"]";

pub(super) const LOGIN_HINTS: [&str; 4] = [
    "log in",
    "sign in",
    "create an account",
    "use another account",
];
pub(super) const QUOTA_HINTS: [&str; 4] = [
    "out of credits",
    "usage limit",
    "limit reached",
    "token limit",
];

/// JSON-quote a JS string for safe interpolation into an in-page script.
fn q(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

pub(super) fn page_state() -> String {
    let input = q(INPUT);
    [
        r#"(() => {
  const body = document.body ? document.body.innerText : '';
  const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
  return {
    ready: document.readyState === 'complete' && !!document.querySelector("#,
        &input,
        r#" )
           && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated')
           && !body.includes('Connecting...'),
    hasInput: !!document.querySelector("#,
        &input,
        r#" ),
    path: location.pathname,
    head: body.slice(0, 800),
  };
})()"#,
    ]
    .concat()
}

pub(super) fn chat_state() -> String {
    let bubble = q(AGENT_BUBBLE);
    let attachment = q(ATTACHMENT);
    let stop = q(STOP_BUTTON);
    let approval = q(APPROVAL_CARD);
    [
        r#"(() => {
  const scrollers = [...document.querySelectorAll('*')].filter(e => {
    const s = getComputedStyle(e);
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 50;
  });
  scrollers.forEach(e => { e.scrollTop = e.scrollHeight; });
  const bubbles = [...document.querySelectorAll("#,
        &bubble,
        r#")];
  const last = bubbles.length ? (bubbles[bubbles.length - 1].innerText || '').trim() : '';
  const atts = [...document.querySelectorAll("#,
        &attachment,
        r#")].map(a => {
    const v = a.querySelector('video'), i = a.querySelector('img');
    const m = v || i;
    return {
      tid: a.getAttribute('data-testid') || '',
      kind: v ? 'video' : (i ? 'image' : 'unknown'),
      src: m ? (m.currentSrc || m.src || '') : '',
      w: m ? (m.videoWidth || m.naturalWidth || 0) : 0,
      h: m ? (m.videoHeight || m.naturalHeight || 0) : 0,
    };
  });
  const tail = document.body ? document.body.innerText.slice(-600) : '';
  return { agentCount: bubbles.length, lastText: last,
            generating: !!document.querySelector("#,
        &stop,
        r#"),
            approval: !!document.querySelector("#,
        &approval,
        r#"),
            attachments: atts, tail };
})()"#,
    ]
    .concat()
}

pub(super) fn deny_approvals() -> String {
    let approval = q(APPROVAL_CARD);
    [
        r#"(() => {
  const denied = [];
  for (const card of document.querySelectorAll("#,
        &approval,
        r#")) {
    const btn = [...card.querySelectorAll('button,[role=button]')]
      .find(b => /^(deny|decline|reject|don.t allow)$/i.test((b.innerText || '').trim()));
    if (btn && !btn.disabled) {
      btn.click();
      denied.push(card.getAttribute('aria-label') || 'approval request');
    }
  }
  return denied;
})()"#,
    ]
    .concat()
}

pub(super) fn last_bubble_media() -> String {
    let bubble = q(AGENT_BUBBLE);
    [
        r#"(() => {
  const bubbles = [...document.querySelectorAll("#,
        &bubble,
        r#")];
  const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!b) return { links: [], html: '' };
  const urls = [];
  const push = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  b.querySelectorAll('video, source').forEach(m => push(m.currentSrc || m.src || ''));
  b.querySelectorAll('a[href]').forEach(a => push(a.href || ''));
  b.querySelectorAll('img').forEach(m => push(m.currentSrc || m.src || ''));
  const text = b.innerText || '';
  const re = /https?:\/\/[^\s)<>"']+/g;
  let mm; while ((mm = re.exec(text))) push(mm[0]);
  return { links: urls, html: (b.outerHTML || '').slice(0, 2000) };
})()"#,
    ]
    .concat()
}

pub(super) fn fill_input_script(text: &str) -> String {
    let input = q(INPUT);
    let value = q(text);
    [
        r#"(() => {
  const ta = document.querySelector("#,
        &input,
        r#");
  if (!ta) return { ok: false, err: 'no-input' };
  ta.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, "#,
        &value,
        r#");
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return { ok: true, len: ta.value.length };
})()"#,
    ]
    .concat()
}

pub(super) fn click_send() -> &'static str {
    r#"(() => {
  const btn = [...document.querySelectorAll('button,[role=button]')]
    .filter(b => b.offsetParent !== null)
    .find(b => /send|发送/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '')));
  if (!btn) return 'missing';
  if (btn.disabled) return 'disabled';
  btn.click();
  return 'clicked';
})()"#
}

pub(super) fn input_empty() -> String {
    let input = q(INPUT);
    [
        r#"!(document.querySelector("#,
        &input,
        r#") || { value: '' }).value"#,
    ]
    .concat()
}

pub(super) fn attach_file_script(b64: &str, mime: &str, filename: &str) -> String {
    let file_input = q(FILE_INPUT);
    let b64 = q(b64);
    let filename = q(filename);
    let mime = q(mime);
    [
        r#"(() => {
  try {
    const input = document.querySelector("#,
        &file_input,
        r#");
    if (!input) return { ok: false, err: 'no-file-input' };
    const bin = atob("#,
        &b64,
        r#");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "#,
        &filename,
        r#", { type: "#,
        &mime,
        r#" }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  } catch (e) { return { ok: false, err: String(e) }; }
})()"#,
    ]
    .concat()
}

pub(super) fn fetch_as_base64_script(url: &str) -> String {
    let url = q(url);
    [
        r#"(async () => {
  try {
    const r = await fetch("#,
        &url,
        r#");
    const b = await r.blob();
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { ok: true, mime: b.type || '', b64: btoa(s) };
  } catch (e) { return { ok: false, err: String(e) }; }
})()"#,
    ]
    .concat()
}
