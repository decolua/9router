// Paste-format guide for every cookie-auth provider.
//
// The connect modal used to show a single one-line authHint, which left two
// questions unanswered for a first-time user: *which* cookies does this provider
// read, and in *what* shape do I paste them (raw value, name=value, or the whole
// Cookie header)? This table answers both, per provider, and is merged with
// COOKIE_CAPTURE so the "Capture from …" button and the manual paste format
// never disagree.
//
// kind:
//   "cookie"  - one `name=value` pair (the named cookie)
//   "value"   - the bare value only; the executor wraps it into the cookie name
//   "header"  - the whole `a=1; b=2; …` Cookie header of the site
//   "storage" - a token read from Local Storage, pasted bare
//
// fields: site, names (required cookies/keys), optional, alias (extra read keys),
// valueLabel (what to copy), format (template), notes (per-provider traps).

import { COOKIE_CAPTURE } from "./cookieCapture.js";

const GUIDE = {
  cg: {
    site: "chatgpt.com",
    kind: "cookie",
    names: ["__Secure-next-auth.session-token"],
    optional: ["__cf_bm", "cf_clearance", "_puid", "oai-client-auth-session"],
    notes: [
      "Large sessions are chunked: copy __Secure-next-auth.session-token.0 and .1 (and .2) as separate pairs — the executor joins them.",
      "A full Playwright storage-state JSON is also accepted instead of a cookie; so is the bare session-token JWT value.",
    ],
  },
  dsw: {
    site: "chat.deepseek.com",
    kind: "storage",
    names: ["userToken"],
    storage: "Local Storage",
    notes: ["Paste the value only — no name=, no quotes. Email login and Google login both write userToken."],
  },
  gweb: {
    site: "gemini.google.com",
    kind: "cookie",
    names: ["__Secure-1PSID"],
    optional: ["__Secure-1PSIDTS"],
    format: "__Secure-1PSID=<value>; __Secure-1PSIDTS=<value>",
    steps: [
      "Open gemini.google.com and sign in.",
      "Press F12 → Application (Chrome/Edge) or Storage (Firefox) → Cookies → gemini.google.com.",
      "Copy the Value of “__Secure-1PSID” (required) and “__Secure-1PSIDTS” (optional, keeps the session alive).",
      "In the Gemini form paste the values into the two fields; in the generic cookie field paste them as name=value pairs joined with “; ”.",
    ],
    notes: [
      "__Secure-1PSID alone authenticates; __Secure-1PSIDTS only keeps the session alive when Google rotates it.",
      "Export from Firefox if possible: Chrome binds the session to the device, so a Chrome-exported cookie often dies within ~30 minutes.",
      "A bare PSID value still authenticates — the executor wraps it into the cookie name.",
    ],
  },
  gw: {
    site: "grok.com",
    kind: "header",
    names: ["sso"],
    optional: ["cf_clearance"],
    notes: ["cf_clearance is required for image / video generation; plain chat works with sso alone.", "Paste the entire Cookie header, not one value."],
  },
  mu: {
    site: "muse.ai",
    kind: "header",
    names: ["hatch_sess", "hatch_gw", "hatch_vml", "hatch_native_auth_device"],
    notes: ["hatch_sess is the only long-lived cookie — hatch_gw / hatch_vml rotate, so copy the jar fresh from a logged-in tab."],
  },
  pw: {
    site: "perplexity.ai",
    kind: "value",
    names: ["__Secure-next-auth.session-token"],
    notes: [
      "Paste the cookie value only — the executor prepends __Secure-next-auth.session-token= itself, so a pasted name= would break the header.",
      "If the cookie is split, paste the .0 / .1 chunks joined with nothing (no separators).",
      "Pro/Max plans only.",
    ],
  },
  uc: {
    site: "uncensored.com",
    kind: "header",
    names: ["__client"],
    notes: ["The __client cookie must be inside the header or the request is rejected.", "Image + video are unmetered on the web plan."],
  },
  arena: {
    site: "arena.ai",
    kind: "value",
    names: ["evaluation_session"],
    notes: ["Paste the bare token, or evaluation_session=<token>. Both are accepted; the executor also sets agentic_session from it."],
  },
  cw: {
    site: "claude.ai",
    kind: "cookie",
    names: ["sessionKey"],
    notes: [
      "Paste the whole pair exactly as `sessionKey=<value>` — the registry hint sends the cookie header verbatim.",
      "Cloudflare may add cf_clearance; it is not required for API calls.",
    ],
  },
  cpw: {
    site: "copilot.microsoft.com",
    kind: "cookie",
    names: ["_U"],
    notes: [
      "_U is the only cookie needed. Paste it as `_U=<value>` — the transport forwards the Cookie header verbatim.",
      "Omni/tone settings live server-side; the same cookie works for every Copilot web model.",
    ],
  },
  kweb: {
    site: "www.kimi.ai",
    kind: "storage",
    names: ["access_token"],
    storage: "Local Storage",
    notes: ["Paste the value only. The token is long-lived but dies on logout — re-copy after signing out."],
  },
  notionw: {
    site: "www.notion.so",
    kind: "cookie",
    names: ["token_v2"],
    notes: ["Token v2 is workspace-scoped: copy it from the workspace you want the connection to use."],
  },
  ybw: {
    site: "yuanbao.tencent.com",
    kind: "header",
    names: ["hy_user", "hy_token"],
    optional: ["hy_source"],
    notes: ["Paste the whole Cookie header — the login pair (hy_user / hy_token) must be present."],
  },
  zw: {
    site: "chat.z.ai",
    kind: "storage",
    names: ["token"],
    storage: "Local Storage",
    notes: ["Paste the raw token value; the executor sends it as a Bearer token."],
  },
};

const DEFAULTS = {
  cookie: { format: "name=<value>" },
  value: { format: "<value> only" },
  header: { format: "a=1; b=2; …" },
  storage: { format: "<value> only", storage: "Local Storage" },
};

const STEPS = {
  cookie: (g) => [
    `Open ${g.site} and sign in.`,
    "Press F12 → Application (Chrome/Edge) or Storage (Firefox) → Cookies.",
    `Find ${g.names.map((n) => `“${n}”`).join(" / ")} and copy its Value.`,
    `Paste as ${g.names[0]}=<value>.`,
  ],
  value: (g) => [
    `Open ${g.site} and sign in.`,
    "Press F12 → Application (Chrome/Edge) or Storage (Firefox) → Cookies.",
    `Copy the Value of “${g.names[0]}”.`,
    "Paste the value only — no name=, no quotes.",
  ],
  storage: (g) => [
    `Open ${g.site} and sign in.`,
    `Press F12 → Application (Chrome/Edge) or Storage (Firefox) → ${g.storage || "Local Storage"}.`,
    `Copy the Value of the “${g.names[0]}” key.`,
    "Paste the value only — no quotes, no JSON wrapper.",
  ],
  header: (g) => [
    `Open ${g.site} and sign in.`,
    "Press F12 → Network, then reload the page.",
    "Click any request to the site → Headers → Request Headers → Cookie.",
    "Copy the entire line (every a=1; b=2 pair) and paste it here.",
  ],
};

function fromCapture(id, cfg) {
  if (!cfg) return null;
  if (cfg.authorization) {
    return {
      site: cfg.domains?.[0] || "",
      kind: "value",
      names: ["Authorization"],
      notes: ["Copy the Authorization request header value from the site's own API calls (Network tab)."],
    };
  }
  if (cfg.localStorage?.length) {
    return { site: cfg.domains?.[0] || "", kind: "storage", names: cfg.localStorage, storage: "Local Storage" };
  }
  if (cfg.fullCookieHeader) {
    return { site: cfg.domains?.[0] || "", kind: "header", names: cfg.cookies || [], notes: ["Paste the whole Cookie header, not a single value."] };
  }
  if (cfg.mode === "bare") {
    return { site: cfg.domains?.[0] || "", kind: "value", names: cfg.cookies || [] };
  }
  return { site: cfg.domains?.[0] || "", kind: "cookie", names: cfg.cookies || [] };
}

/**
 * Guide for one provider: explicit table entry first, COOKIE_CAPTURE merged in
 * for anything not covered (and for providers whose capture adds cookie names).
 */
export function getCookieGuide(providerId) {
  const base = GUIDE[providerId] || null;
  const capture = COOKIE_CAPTURE[providerId] || null;
  const derived = fromCapture(providerId, capture);
  const merged = base || derived;
  if (!merged) {
    return {
      site: "",
      kind: "header",
      names: [],
      steps: [
        "Sign in to the provider in your browser.",
        "Press F12 → Network, reload, open any request to the provider.",
        "Copy Request Headers → Cookie.",
        "Paste the entire cookie string here.",
      ],
      format: "a=1; b=2; …",
      notes: ["Paste the full Cookie header taken from a logged-in session."],
      captureLabel: capture?.label || null,
    };
  }
  const kind = merged.kind || "header";
  const steps = merged.steps || STEPS[kind](merged);
  return {
    ...DEFAULTS[kind],
    ...merged,
    kind,
    steps,
    format: merged.format || DEFAULTS[kind].format,
    captureLabel: capture?.label || null,
    autoCapture: !!capture,
  };
}

export const COOKIE_GUIDE_IDS = Object.keys(GUIDE);
