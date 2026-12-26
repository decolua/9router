import { createHash } from "node:crypto";

export const GEMINI_URL = "https://gemini.google.com/app";
export const GEMINI_ORIGIN = "https://gemini.google.com";
export const STREAM_URL = "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
export const BATCH_URL = "https://gemini.google.com/_/BardChatUi/data/batchexecute";
export const ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";

export const GEMINI_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

export const SEC_CH_UA = `"Chromium";v="146", "Google Chrome";v="146", "Not?A_Brand";v="24"`;
export const DEFAULT_BL = "boq_assistant-bard-web-server_20260315.08_p0";

export const MAX_GEMINI_WEB_PROMPT = 600_000;
export const INNER_SLOTS = 99;
export const THINKING_NORMAL = 1;
export const THINKING_EXTENDED = 2;

export const HEX = {
  flashLite: "8c46e95b1a07cecc",
  flash: "56fdd199312815e2",
  pro: "e6fa609c3fa255c0",
  argon: "95a4c0abcba24364",
};

export const LEGACY_HEX = {
  fbb127bbb056c959: "gemini-3.8-flash",
  cf41b0e0dd7d53e5: "gemini-3.5-flash-lite",
  "9d8ca3786ebdfbea": "gemini-3.1-pro",
};

export const HEX_TO_MODEL = {
  [HEX.flashLite]: "gemini-3.5-flash-lite",
  [HEX.flash]: "gemini-3.8-flash",
  [HEX.pro]: "gemini-3.1-pro",
  [HEX.argon]: "gemini-4-argon",
  ...LEGACY_HEX,
};

// 4 Carbon / Argon requires these additional inner[] slots or Google rejects the request.
export const CARBON_SLOTS = {
  6: [1],
  30: [],
  49: 40,
  68: 2,
  83: 1,
  91: 1,
  96: 1,
  98: 1,
};

export const GEMINI_WEB_MODELS = {
  "gemini-auto": { hexID: "", mode: 1, needsCookie: false },
  "gemini-3.5-flash-lite": { hexID: HEX.flashLite, mode: 6, needsCookie: false },
  "gemini-3.8-flash": { hexID: HEX.flash, mode: 1, needsCookie: true },
  "gemini-3.7-flash": { hexID: HEX.flash, mode: 1, needsCookie: true, aliasOf: "gemini-3.8-flash" },
  "gemini-3.6-flash": { hexID: HEX.flash, mode: 1, needsCookie: true, aliasOf: "gemini-3.8-flash" },
  "gemini-3.1-pro": { hexID: HEX.pro, mode: 3, needsCookie: true },
  "gemini-4-argon": { hexID: HEX.argon, mode: 8, needsCookie: true },
  "gemini-3.5-flash-lite-thinking": { hexID: HEX.flashLite, mode: 6, thinking: true, needsCookie: true },
  "gemini-3.8-flash-thinking": { hexID: HEX.flash, mode: 1, thinking: true, needsCookie: true },
  "gemini-3.7-flash-thinking": { hexID: HEX.flash, mode: 1, thinking: true, needsCookie: true, aliasOf: "gemini-3.8-flash-thinking" },
  "gemini-3.6-flash-thinking": { hexID: HEX.flash, mode: 1, thinking: true, needsCookie: true, aliasOf: "gemini-3.8-flash-thinking" },
  "gemini-3.1-pro-thinking": { hexID: HEX.pro, mode: 3, thinking: true, needsCookie: true },
  "gemini-4-argon-thinking": { hexID: HEX.argon, mode: 8, thinking: true, needsCookie: true },
};

export const MODEL_ALIASES = {
  "gemini-auto": "gemini-auto",
  auto: "gemini-auto",

  "gemini-3.8-flash": "gemini-3.8-flash",
  "gemini-3.7-flash": "gemini-3.8-flash",
  "gemini-3.6-flash": "gemini-3.8-flash",
  "gemini-3.5-flash": "gemini-3.8-flash",
  "gemini-3-flash": "gemini-3.8-flash",
  "gemini-3.0-flash": "gemini-3.8-flash",
  "gemini-2.5-flash": "gemini-3.8-flash",
  "gemini-2.0-flash": "gemini-3.8-flash",
  "gemini-1.5-flash": "gemini-3.8-flash",
  "gemini-flash": "gemini-3.8-flash",
  flash: "gemini-3.8-flash",
  default: "gemini-3.8-flash",

  "gemini-3.5-flash-lite": "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite": "gemini-3.5-flash-lite",
  "gemini-3-flash-lite": "gemini-3.5-flash-lite",
  "gemini-3.0-flash-lite": "gemini-3.5-flash-lite",
  "gemini-2.5-flash-lite": "gemini-3.5-flash-lite",
  "gemini-2.0-flash-lite": "gemini-3.5-flash-lite",
  "gemini-flash-lite": "gemini-3.5-flash-lite",
  "flash-lite": "gemini-3.5-flash-lite",

  "gemini-3.1-pro": "gemini-3.1-pro",
  "gemini-3.5-pro": "gemini-3.1-pro",
  "gemini-3-pro": "gemini-3.1-pro",
  "gemini-3.0-pro": "gemini-3.1-pro",
  "gemini-2.5-pro": "gemini-3.1-pro",
  "gemini-2.0-pro": "gemini-3.1-pro",
  "gemini-1.5-pro": "gemini-3.1-pro",
  "gemini-pro": "gemini-3.1-pro",
  "gemini-neon": "gemini-3.1-pro",
  neon: "gemini-3.1-pro",
  pro: "gemini-3.1-pro",

  "gemini-4-argon": "gemini-4-argon",
  "gemini-argon": "gemini-4-argon",
  "gemini-carbon": "gemini-4-argon",
  carbon: "gemini-4-argon",
  argon: "gemini-4-argon",
};

export const DEFAULT_MODEL = "gemini-3.8-flash";

const ERROR_CARD_PREFIX = "http://googleusercontent.com/card_content/";

// Canned HTTP-200 failure texts Gemini emits when generation fails upstream.
export const GEMINI_FAILURE_TEXTS = [
  "Sorry, something went wrong. Please try your request again.",
  "Something went wrong. Please try again.",
  "Something went wrong.",
  "I encountered an error doing what you asked. Could you try again?",
  "I seem to be encountering an error. Can I try something else for you?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "Normally I can help with things like this, but I don't seem to have access to that content. You can try again or ask me for something else.",
  "请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。",
  "身为一个语言模型，我没办法提供这方面的帮助。",
  "我只会生成文本，你提出的问题超出了我的程序逻辑范畴。",
  "我只是一个语言模型，理解不了这个问题，因此没法帮上忙。",
  "我是一个语言模型，这超出了我的设计用途。",
  "我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。",
  "我是一个文本 AI，这超出了我的能力范围。",
  "我无法提供这方面的帮助，因为我只是一个语言模型。",
  "我只是一个文本 AI，在这方面没法帮到你。",
  "由于程序代码的局限，我没法办到。",
  "我只是一个语言模型，无法提供这方面的帮助。",
  "我只是文字型 AI，這件事無法幫忙。",
  "我只是個語言模型，無法了解此內容，所以無法幫助你。",
  "我是語言模型，這件事恐怕幫不上忙。",
  "我幫不上忙，因為我只是個語言模型。",
  "我只是個語言模型，沒有必要的相關資訊或能力，所以幫不上忙。",
];

export const GEMINI_ERROR_CODES = {
  1013: { status: 502, code: "gemini_temporary", message: "Gemini Web temporary error (1013). Retry the request." },
  1037: { status: 429, code: "rate_limited", message: "Gemini Web usage limit reached for this model on this account (1037)." },
  1050: { status: 400, code: "gemini_model_inconsistent", message: "Gemini Web model inconsistent with conversation state (1050)." },
  1052: { status: 502, code: "gemini_model_unavailable", message: "Gemini Web selected model unavailable or model hex outdated (1052)." },
  1060: { status: 503, code: "gemini_blocked", message: "Google temporarily restricted this egress IP/proxy (1060)." },
  1095: { status: 429, code: "rate_limited", message: "Gemini Web rate limit exceeded — too many requests on this account (1095)." },
  1100: { status: 400, code: "gemini_bad_attachment", message: "Gemini Web could not read request attachment (1100)." },
};

export function slugifyGeminiModel(name) {
  return (
    "gemini-" +
    String(name || "")
      .toLowerCase()
      .replace(/^gemini\s*/, "")
      .replace(/[^a-z0-9.]+/g, "-")
      .replace(/^-+|-+$/g, "")
  );
}

/**
 * Resolve requested model against live account otAQ7b catalog (when cached)
 * and the static hex registry/aliases.
 */
export function resolveGeminiWebModel(model, dynamicCatalog = null) {
  const rawId = String(model ?? "").trim();
  if (!rawId) {
    const dynDefault = dynamicCatalog?.[DEFAULT_MODEL];
    return {
      ...GEMINI_WEB_MODELS[DEFAULT_MODEL],
      ...(dynDefault ? { hexID: dynDefault.hexID, mode: dynDefault.mode } : {}),
      id: DEFAULT_MODEL,
      thinking: false,
    };
  }

  let id = rawId.includes("/") ? rawId.slice(rawId.lastIndexOf("/") + 1).trim() : rawId;
  if (!id) id = DEFAULT_MODEL;

  const lower = id.toLowerCase();
  const isThinking =
    lower.endsWith("-thinking") ||
    lower.endsWith(":thinking") ||
    lower.endsWith("-think") ||
    lower.endsWith(":think");
  const baseName = isThinking ? lower.replace(/[-:](?:thinking|think)$/, "") : lower;

  const withDynamicHex = (cfg, resolvedId, baseKey) => {
    const dyn = dynamicCatalog?.[baseKey] || dynamicCatalog?.[resolvedId];
    if (!dyn) return cfg;
    return {
      ...cfg,
      hexID: dyn.hexID ?? cfg.hexID,
      mode: Number.isInteger(dyn.mode) ? dyn.mode : cfg.mode,
    };
  };

  // 0. Exact match in live otAQ7b catalog
  if (dynamicCatalog && (dynamicCatalog[lower] || dynamicCatalog[baseName])) {
    const dyn = dynamicCatalog[lower] || dynamicCatalog[baseName];
    const staticBase = GEMINI_WEB_MODELS[baseName];
    return {
      needsCookie: true,
      ...(staticBase || {}),
      hexID: dyn.hexID,
      mode: Number.isInteger(dyn.mode) ? dyn.mode : staticBase?.mode ?? 1,
      id: isThinking ? `${baseName}-thinking` : dyn.id || baseName,
      thinking: isThinking || !!staticBase?.thinking,
      fromCatalog: true,
    };
  }

  // 1. Direct hex lookup (active or superseded)
  if (HEX_TO_MODEL[baseName] || LEGACY_HEX[baseName]) {
    const targetModel = HEX_TO_MODEL[baseName] || LEGACY_HEX[baseName];
    const targetKey = isThinking ? `${targetModel}-thinking` : targetModel;
    const cfg = GEMINI_WEB_MODELS[targetKey] || GEMINI_WEB_MODELS[targetModel];
    return withDynamicHex(
      {
        thinking: isThinking || !!cfg?.thinking,
        mode: 1,
        needsCookie: true,
        ...cfg,
        id: isThinking ? `${targetModel}-thinking` : targetModel,
      },
      targetKey,
      targetModel
    );
  }

  // 2. Direct match in GEMINI_WEB_MODELS
  const exactKey = Object.keys(GEMINI_WEB_MODELS).find((k) => k.toLowerCase() === lower);
  if (exactKey) {
    const cfg = GEMINI_WEB_MODELS[exactKey];
    const baseKey = exactKey.replace(/-thinking$/, "");
    return withDynamicHex(
      { thinking: false, mode: 1, needsCookie: false, ...cfg, id: exactKey },
      exactKey,
      baseKey
    );
  }

  // 3. Match base in GEMINI_WEB_MODELS
  const baseExactKey = Object.keys(GEMINI_WEB_MODELS).find((k) => k.toLowerCase() === baseName);
  if (baseExactKey) {
    const baseCfg = GEMINI_WEB_MODELS[baseExactKey];
    const resolvedId = isThinking ? `${baseExactKey}-thinking` : baseExactKey;
    const thinkingCfg = isThinking ? GEMINI_WEB_MODELS[resolvedId] : null;
    return withDynamicHex(
      {
        ...baseCfg,
        ...(thinkingCfg || {}),
        id: resolvedId,
        thinking: isThinking || !!baseCfg.thinking,
      },
      resolvedId,
      baseExactKey
    );
  }

  // 4. Model aliases map
  if (MODEL_ALIASES[baseName]) {
    const targetModel = MODEL_ALIASES[baseName];
    const targetKey = isThinking ? `${targetModel}-thinking` : targetModel;
    const cfg = GEMINI_WEB_MODELS[targetKey] || GEMINI_WEB_MODELS[targetModel];
    return withDynamicHex(
      {
        ...cfg,
        id: targetKey,
        thinking: isThinking || !!cfg?.thinking,
      },
      targetKey,
      targetModel
    );
  }

  // 5. Raw 16-hex ID passthrough
  if (/^[0-9a-f]{16}$/i.test(baseName)) {
    return {
      id: isThinking ? `${baseName}-thinking` : baseName,
      hexID: baseName.toLowerCase(),
      mode: 1,
      thinking: isThinking,
      needsCookie: true,
      rawHex: true,
    };
  }

  // 6. Heuristic keyword fallback for model families
  let familyModel = null;
  if (baseName.includes("argon") || baseName.includes("carbon")) {
    familyModel = "gemini-4-argon";
  } else if (baseName.includes("lite")) {
    familyModel = "gemini-3.5-flash-lite";
  } else if (baseName.includes("pro") || baseName.includes("neon")) {
    familyModel = "gemini-3.1-pro";
  } else if (baseName.includes("flash") || baseName.includes("gemini")) {
    familyModel = "gemini-3.8-flash";
  }

  if (familyModel) {
    const targetKey = isThinking ? `${familyModel}-thinking` : familyModel;
    const cfg = GEMINI_WEB_MODELS[targetKey] || GEMINI_WEB_MODELS[familyModel];
    return withDynamicHex(
      {
        ...cfg,
        id: targetKey,
        thinking: isThinking || !!cfg?.thinking,
        inferredFrom: id,
      },
      targetKey,
      familyModel
    );
  }

  // 7. Unknown model: send no header so the server picks its own default
  return { id, hexID: "", mode: 1, thinking: isThinking, needsCookie: false, unknown: true };
}

export function normalizeGeminiCookieInput(raw, cookieName = "__Secure-1PSID") {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const pairs = parsed
          .filter((c) => c && c.name && c.value)
          .map((c) => `${c.name}=${String(c.value).trim()}`);
        if (pairs.length > 0) return pairs.join("; ");
      } else {
        const cookies =
          parsed.cookies && typeof parsed.cookies === "object" && !Array.isArray(parsed.cookies)
            ? parsed.cookies
            : parsed;
        const pairs = Object.entries(cookies)
          .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
          .map(([k, v]) => `${k}=${String(v).trim()}`);
        if (pairs.length > 0) return pairs.join("; ");
      }
    } catch {}
  }
  return trimmed.includes("=") ? trimmed : `${cookieName}=${trimmed}`;
}

export function parseCookies(raw) {
  return String(raw || "")
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) return null;
      const name = part.substring(0, eq).trim();
      const value = part.substring(eq + 1).trim();
      if (!name || !value) return null;
      if (["path", "domain", "expires", "max-age", "secure", "httponly", "samesite"].includes(name.toLowerCase())) {
        return null;
      }
      return { name, value };
    })
    .filter(Boolean);
}

export function cookieValue(cookie, name) {
  for (const p of parseCookies(cookie)) {
    if (p.name === name) return p.value;
  }
  return "";
}

export function extractSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    try {
      const list = headers.getSetCookie();
      if (Array.isArray(list)) return list;
    } catch {}
  }
  const single = typeof headers.get === "function" ? headers.get("set-cookie") : null;
  if (!single) return [];
  return String(single)
    .split(/,(?=\s*[^;=,\s]+=[^;,]+)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Merge google.com Set-Cookie headers back into a cookie string.
 * Returns { cookieString, changed }.
 */
export function mergeSetCookieHeaders(existingCookieStr, setCookies = []) {
  const list = Array.isArray(setCookies) ? setCookies : [];
  if (!list.length) return { cookieString: existingCookieStr, changed: false };

  const ordered = parseCookies(existingCookieStr);
  const map = new Map(ordered.map((p) => [p.name, p.value]));
  let changed = false;

  for (const sc of list) {
    const first = String(sc).split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    const attrs = String(sc).toLowerCase();
    if (/domain=/.test(attrs) && !/domain=\.?(gemini\.)?google\.com(;|$)/.test(attrs)) continue;
    if (/max-age=0|expires=thu, 01 jan 1970/.test(attrs) || value === "EXPIRED") continue;
    if (!name || !value) continue;
    if (map.get(name) !== value) {
      map.set(name, value);
      changed = true;
    }
  }

  if (!changed) return { cookieString: existingCookieStr, changed: false };
  const cookieString = Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return { cookieString, changed: true };
}

export function buildModelHeader(hexID, mode, think, uuid) {
  if (!hexID) return "";
  if (!uuid) return `[1,null,null,null,"${hexID}"]`;
  return `[1,null,null,null,"${hexID}",null,null,0,[4,5,6,8],null,null,1,null,null,${mode},${think},"${uuid}"]`;
}

export function buildInnerPayload(
  prompt,
  { mode = 1, thinking = false, uuid = "", temporaryChat = false, hexID = "" } = {}
) {
  const inner = new Array(INNER_SLOTS).fill(null);
  inner[0] = [prompt, 0, null, null, null, null, 0];
  inner[1] = ["en"];
  inner[2] = ["", "", "", null, null, null, null, null, null, ""];
  inner[6] = [0];
  inner[7] = 1;
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[0]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4];
  inner[41] = [1];
  if (temporaryChat) inner[45] = 1;
  inner[53] = 0;
  inner[59] = uuid;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = mode;
  inner[80] = thinking ? THINKING_EXTENDED : THINKING_NORMAL;
  inner[91] = 0;
  inner[96] = thinking ? 1 : 0;

  if (hexID === HEX.argon) {
    for (const [k, v] of Object.entries(CARBON_SLOTS)) {
      inner[Number(k)] = v;
    }
  }

  return JSON.stringify(inner);
}

const CODE_ARTIFACT_RE =
  /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g;
const CODE_MARKER_RE =
  /```(python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+/g;
const UNCLOSED_CODE_ARTIFACT_RE =
  /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+/;

export function cleanGeminiText(text) {
  const raw = String(text ?? "");
  const cleaned = raw.replace(CODE_ARTIFACT_RE, "").trim();
  if (!cleaned && raw.trim()) {
    return raw.replace(CODE_MARKER_RE, "```$1").trim();
  }
  return cleaned;
}

function cleanGeminiStreamChunk(text) {
  const raw = String(text ?? "");
  const stripped = raw.replace(CODE_ARTIFACT_RE, "");
  if (!stripped.trim() && raw.trim()) {
    return raw.replace(CODE_MARKER_RE, "```$1");
  }
  return stripped;
}

/**
 * Find index where an unclosed internal code_reference/code_stdout artifact starts,
 * so incremental streaming does not flash internal markers before closing.
 */
export function heldFromCodeArtifact(text) {
  const s = String(text ?? "");
  const stripped = s.replace(CODE_ARTIFACT_RE, "");
  if (stripped === s) return s.length;
  const idx = s.search(UNCLOSED_CODE_ARTIFACT_RE);
  return idx >= 0 ? idx : s.length;
}

export function isGeminiFailureText(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (s.startsWith(ERROR_CARD_PREFIX) && /^\d+$/.test(s.slice(ERROR_CARD_PREFIX.length))) return true;
  return GEMINI_FAILURE_TEXTS.includes(s);
}

export function mayBeGeminiFailureText(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (
    ERROR_CARD_PREFIX.startsWith(s) ||
    (s.startsWith(ERROR_CARD_PREFIX) && /^\d*$/.test(s.slice(ERROR_CARD_PREFIX.length)))
  ) {
    return true;
  }
  return GEMINI_FAILURE_TEXTS.some((x) => x.startsWith(s));
}

export function extractGeminiErrorCode(entry) {
  const code = Array.isArray(entry?.[5]) ? entry[5]?.[2]?.[0]?.[1]?.[0] : undefined;
  return Number.isInteger(code) ? code : null;
}

export function extractPageTokens(html) {
  const src = String(html || "");
  const get = (k) => {
    const m1 = src.match(new RegExp(`"${k}":"([^"]*)"`));
    if (m1) return m1[1];
    const m2 = src.match(new RegExp(`${k}\\\\?":\\\\?"([^"\\\\]*)`));
    return m2 ? m2[1] : "";
  };
  return {
    at: get("SNlM0e"),
    bl: get("cfb2h"),
    sid: get("FdrFJe"),
    email: get("oPEP7c"),
  };
}

/**
 * Incremental frame reader for Google StreamGenerate chunked NDJSON responses.
 */
export class GeminiStreamFrames {
  constructor() {
    this.buf = "";
    this.text = "";
    this.reasoning = "";
    this.servedModel = "";
    this.frames = 0;
    this.hasContent = false;
    this.refusal = null;
    this.errorCode = null;
    this.done = false;
  }

  push(chunk) {
    this.buf += chunk;
    let idx;
    let changed = false;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (this.processLine(line)) changed = true;
    }
    return changed;
  }

  end() {
    const changed = this.buf ? this.processLine(this.buf) : false;
    this.buf = "";
    return changed;
  }

  processLine(rawLine) {
    const line = String(rawLine || "").trim();
    if (!line || line === ")]}'" || /^\d+$/.test(line) || !line.startsWith("[")) return false;
    let rows;
    try {
      rows = JSON.parse(line);
    } catch {
      return false;
    }
    let changed = false;
    for (const entry of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(entry)) continue;
      if (entry[0] === "e") {
        this.done = true;
        continue;
      }
      if (entry[0] !== "wrb.fr") continue;
      this.frames++;
      const code = extractGeminiErrorCode(entry);
      if (code != null) this.errorCode = code;

      if (typeof entry[2] !== "string") {
        if (Array.isArray(entry[5])) this.refusal = entry[5][0] ?? "unknown";
        continue;
      }

      let inner;
      try {
        inner = JSON.parse(entry[2]);
      } catch {
        continue;
      }
      if (typeof inner?.[42] === "string" && inner[42]) this.servedModel = inner[42];
      const meta = inner?.[2];
      if (meta && typeof meta === "object" && !Array.isArray(meta) && meta["46"]) {
        this.done = true;
      }

      const candidate = inner?.[4]?.[0];
      if (!Array.isArray(candidate)) continue;

      const respParts = candidate[1];
      if (Array.isArray(respParts)) {
        const joined = respParts.filter((c) => typeof c === "string").join("");
        if (joined) {
          this.hasContent = true;
          const cleaned = cleanGeminiStreamChunk(joined) || joined;
          if (cleaned.length >= this.text.length && cleaned !== this.text) {
            this.text = cleaned;
            changed = true;
          }
        }
      }

      const thought = candidate[37]?.[0]?.[0];
      if (typeof thought === "string") {
        const cleanedThought = cleanGeminiStreamChunk(thought);
        if (cleanedThought.length > this.reasoning.length) {
          this.reasoning = cleanedThought;
          changed = true;
        }
      }
    }
    return changed;
  }

  evaluateOutcome(modelId = "") {
    if (this.errorCode != null) {
      const mapped = GEMINI_ERROR_CODES[this.errorCode] ?? {
        status: 502,
        code: "gemini_error",
        message: `Gemini Web returned error code ${this.errorCode}`,
      };
      return { ok: false, ...mapped };
    }
    if (!this.hasContent || !this.text) {
      if (this.refusal != null) {
        return {
          ok: false,
          status: 502,
          code: "gemini_refused",
          message: `Gemini Web refused the request (code ${JSON.stringify(this.refusal)}). Common causes: context too long, model not included in account plan, or rate limit.`,
        };
      }
      return {
        ok: false,
        status: 502,
        code: "no_content",
        message: `Gemini returned no content for ${modelId || "model"} (${this.frames} frames received).`,
      };
    }
    if (isGeminiFailureText(this.text)) {
      return {
        ok: false,
        status: 502,
        code: "gemini_failed",
        message: `Gemini Web failed to generate an answer and returned fallback error text: "${this.text.trim()}"`,
      };
    }
    return {
      ok: true,
      text: this.text,
      reasoning: this.reasoning,
      servedModel: this.servedModel,
    };
  }
}

/**
 * Parse batchexecute?rpcids=otAQ7b live model picker catalog.
 * Returns normalized model objects sorted in picker order.
 */
export function parseGeminiModelsFromBatch(raw) {
  const models = [];
  const seen = new Set();

  for (const rawLine of String(raw || "").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    let rows;
    try {
      rows = JSON.parse(line);
    } catch {
      continue;
    }
    for (const entry of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== "otAQ7b" || typeof entry[2] !== "string") {
        continue;
      }
      let payload;
      try {
        payload = JSON.parse(entry[2]);
      } catch {
        continue;
      }
      for (const item of Array.isArray(payload?.[15]) ? payload[15] : []) {
        const [hex, name, description] = item ?? [];
        if (typeof hex !== "string" || !/^[0-9a-f]{16}$/i.test(hex) || typeof name !== "string" || !name.trim()) {
          continue;
        }
        const canonicalStatic = HEX_TO_MODEL[hex.toLowerCase()];
        const id = canonicalStatic || slugifyGeminiModel(name);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const mode = Number.isInteger(item?.[17]) ? item[17] : 1;
        models.push({
          id,
          name: description ? `${name.trim()} (${id})` : name.trim(),
          rawName: name.trim(),
          hexID: hex.toLowerCase(),
          mode,
        });
      }
    }
  }
  return models;
}

export function diagnoseNoGeminiModels(raw) {
  const notes = [`${String(raw || "").length} bytes`];
  for (const rawLine of String(raw || "").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    let rows;
    try {
      rows = JSON.parse(line);
    } catch {
      continue;
    }
    for (const entry of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== "otAQ7b") continue;
      if (typeof entry[2] !== "string") {
        notes.push(`empty payload, status=${JSON.stringify(entry[5] ?? null)}`);
        continue;
      }
      try {
        const b = JSON.parse(entry[2]);
        const s15 = Array.isArray(b?.[15]) ? `${b[15].length} items` : JSON.stringify(b?.[15] ?? null);
        notes.push(`accountStatus=${JSON.stringify(b?.[14] ?? null)}, slot15=${s15}`);
      } catch {
        notes.push("non-JSON otAQ7b payload");
      }
    }
  }
  if (notes.length === 1) notes.push("no otAQ7b frame");
  return notes.join(", ");
}

export function makeSapisidHash(timestampSeconds, sapisid) {
  const input = `${timestampSeconds} ${sapisid} ${GEMINI_ORIGIN}`;
  const digest = createHash("sha1").update(input, "utf8").digest("hex");
  return `SAPISIDHASH ${timestampSeconds}_${digest}`;
}

export function cookieCacheKey(cookie, connectionId = "") {
  if (connectionId) return `conn:${connectionId}`;
  return "ck:" + createHash("sha256").update(String(cookie || "")).digest("hex").slice(0, 24);
}
