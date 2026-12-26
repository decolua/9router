import {
  parseToolCallReply,
  renderSpecialMessages,
} from "./deepseekWebToolBridge.js";

export const DEEPSEEK_WEB_BASE = "https://chat.deepseek.com";
export const DEEPSEEK_API_BASE = `${DEEPSEEK_WEB_BASE}/api`;
export const DEEPSEEK_COMPLETION_PATH = "/api/v0/chat/completion";
export const DEEPSEEK_CONTINUE_PATH = "/api/v0/chat/continue";
export const DEEPSEEK_RESUME_PATH = "/api/v0/chat/resume_stream";
export const DEEPSEEK_UPLOAD_PATH = "/api/v0/file/upload_file";
export const DEEPSEEK_FETCH_FILES_PATH = "/api/v0/file/fetch_files";
export const DEEPSEEK_APP_VERSION = "2.4.0";
export const MAX_DEEPSEEK_CONTINUES = 20;

const PARSE_POLL_MS = 400;
const PARSE_TIMEOUT_MS = 15_000;
const REMOTE_IMAGE_TIMEOUT_MS = 15_000;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TOOL_RUNAWAY = 65_536;
const DSML_RUNAWAY = 65_536;
const DEFAULT_AUTO_HISTORY_WINDOW = 20;

const PARSE_FAILED = new Set([
  "FAILED",
  "CONTENT_FILTER",
  "CONTENT_TOO_LONG",
  "CANCELLED",
  "CONTENT_EMPTY",
  "_CUSTOM_SYSTEM_ERROR_FAIL",
]);

const EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function extractUserToken(raw) {
  if (!raw) return null;
  let str = String(raw).trim();
  try {
    const parsed = JSON.parse(str);
    if (typeof parsed?.value === "string") return parsed.value.trim();
  } catch {}
  if (str.includes("userToken=")) {
    const m = str.match(/userToken=([^;]+)/);
    if (m) str = m[1].trim();
  }
  if (str.startsWith("Bearer ")) str = str.slice(7).trim();
  str = str.replace(/^["']|["']$/g, "").trim();
  return str || null;
}

export function buildDeepSeekHeaders(token, extra = {}) {
  const headers = {
    accept: "*/*",
    "content-type": "application/json",
    origin: DEEPSEEK_WEB_BASE,
    referer: `${DEEPSEEK_WEB_BASE}/a/chat/`,
    "x-client-platform": "web",
    "x-client-version": DEEPSEEK_APP_VERSION,
    "x-client-bundle-id": "com.deepseek.chat",
    "x-client-locale": "en_US",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  for (const [k, v] of Object.entries(extra || {})) {
    if (v === undefined || v === null) delete headers[k];
    else headers[k] = v;
  }
  return headers;
}

export function unwrapDeepSeekEnvelope(value, what = "request", { allow = [] } = {}) {
  if (!value || typeof value !== "object") {
    throw new Error(`DeepSeek ${what}: unexpected response`);
  }
  const data = value.data;
  const code = data?.biz_code ?? value.code;
  const message = data?.biz_msg || value.msg || "";
  const ok =
    code === undefined ||
    code === null ||
    code === 0 ||
    code === "0" ||
    allow.includes(Number(code));

  if (!ok) {
    const error = new Error(
      `DeepSeek ${what} refused (${code}): ${message || "no reason given"}`
    );
    error.code = Number(code);
    throw error;
  }

  return data?.biz_data ?? data ?? null;
}

export async function readDeepSeekJson(response, what = "request", options = {}) {
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    const err = new Error(`DeepSeek ${what}: HTTP ${response.status} ${text.slice(0, 200)}`);
    err.status = response.status;
    throw err;
  }
  if (response.status === 401 || response.status === 403) {
    const err = new Error("DeepSeek token invalid or expired. Get a fresh userToken from chat.deepseek.com.");
    err.status = response.status;
    err.expired = true;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`DeepSeek ${what}: HTTP ${response.status} ${text.slice(0, 200)}`);
    err.status = response.status;
    throw err;
  }
  return unwrapDeepSeekEnvelope(value, what, options);
}

export async function probeDeepSeekAccount(
  rawToken,
  { fetchFn = fetch, signal = null } = {}
) {
  const token = extractUserToken(rawToken);
  if (!token) {
    return {
      valid: false,
      token: null,
      accessToken: null,
      user: null,
      status: 400,
      error: "Invalid token format",
    };
  }

  let resp;
  try {
    resp = await fetchFn(`${DEEPSEEK_API_BASE}/v0/users/current`, {
      method: "GET",
      headers: buildDeepSeekHeaders(token),
      signal: signal ?? AbortSignal.timeout(12_000),
    });
  } catch (err) {
    return {
      valid: false,
      token,
      accessToken: null,
      user: null,
      status: 0,
      networkError: true,
      error: err?.message || "Connection failed",
    };
  }

  if (resp.status === 401 || resp.status === 403) {
    return {
      valid: false,
      token,
      accessToken: null,
      user: null,
      status: resp.status,
      expired: true,
      error: "Token invalid or expired - copy userToken from chat.deepseek.com DevTools -> Application -> Local Storage",
    };
  }

  const rawText = await resp.text().catch(() => "");
  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {}

  if (!resp.ok) {
    return {
      valid: false,
      token,
      accessToken: null,
      user: null,
      status: resp.status,
      error: payload?.msg || payload?.data?.biz_msg || `HTTP ${resp.status}`,
    };
  }

  if (!payload || typeof payload !== "object") {
    return {
      valid: false,
      token,
      accessToken: null,
      user: null,
      status: resp.status,
      error: "Invalid response from chat.deepseek.com",
    };
  }

  const code = payload.data?.biz_code ?? payload.code;
  if (code !== undefined && code !== null && code !== 0 && code !== "0") {
    return {
      valid: false,
      token,
      accessToken: null,
      user: null,
      status: Number(code) === 40003 ? 401 : resp.status,
      code: Number(code),
      expired: Number(code) === 40003,
      error: payload.data?.biz_msg || payload.msg || `DeepSeek error ${code}`,
    };
  }

  const biz = payload.data?.biz_data ?? payload.biz_data ?? payload.data ?? payload;
  const userObj = biz?.user ?? biz;
  const label =
    userObj?.email || userObj?.name || userObj?.mobile_number || userObj?.id || null;
  const accessToken =
    typeof biz?.token === "string" && biz.token.trim() ? biz.token.trim() : token;

  return {
    valid: true,
    token,
    accessToken,
    user: typeof label === "string" && label.trim() ? label.trim() : null,
    status: resp.status,
    error: null,
  };
}

export function isThinkingModel(model) {
  const m = String(model || "").toLowerCase();
  return m.includes("think") || m.includes("r1") || m.includes("reason");
}

export function isSearchModel(model) {
  const m = String(model || "").toLowerCase();
  return m.includes("search") || m.includes("fold");
}

export function resolveModelOptions(model, bodyObj, hasAttachments = false) {
  const m = String(model || "").toLowerCase();
  const effort = String(bodyObj?.reasoning_effort || "").toLowerCase();
  const wantsThinking =
    isThinkingModel(m) ||
    bodyObj?.thinking_enabled === true ||
    bodyObj?.thinking === true ||
    (effort !== "" && effort !== "none" && effort !== "off");

  let searchEnabled = isSearchModel(m);
  if (typeof bodyObj?.search_enabled === "boolean") {
    searchEnabled = bodyObj.search_enabled;
  } else if (typeof bodyObj?.search === "boolean") {
    searchEnabled = bodyObj.search;
  } else if (typeof bodyObj?.web_search === "boolean") {
    searchEnabled = bodyObj.web_search;
  }

  if (hasAttachments) {
    // DeepSeek web rejects attachment turns when thinking is enabled or model_type is expert.
    return {
      modelType: "default",
      thinkingEnabled: false,
      searchEnabled,
    };
  }

  const modelType = m.includes("pro") || m.includes("expert") ? "expert" : "default";
  return {
    modelType,
    thinkingEnabled: wantsThinking,
    searchEnabled,
  };
}

export function cleanDeepSeekToken(text) {
  let cleaned = String(text || "").replace(/^(SEARCH|WEB_SEARCH|SEARCHING)\s*/i, "");
  const FW = "[｜|]+";
  const callsRe = new RegExp(`<${FW}DSML${FW}\\s+calls>[\\s\\S]*?<\\/${FW}DSML${FW}\\s+calls>`, "gi");
  const namedRe = new RegExp(`<${FW}DSML${FW}:\\w+[^>]*>[\\s\\S]*?<\\/${FW}DSML${FW}:\\w+[^>]*>`, "gi");
  const strayRe = new RegExp(`<\\/?${FW}DSML${FW}[^>]*>|<\\/?(?:invoke|parameter)(?:\\s+[^>]*)?>`, "gi");
  const specialDelims = new RegExp(`<${FW}(?:begin of sentence|end of sentence|User|Assistant)${FW}>`, "gi");

  cleaned = cleaned
    .replace(callsRe, "")
    .replace(namedRe, "")
    .replace(strayRe, "")
    .replace(specialDelims, "");
  return cleaned;
}

export function formatStreamContent(raw, model) {
  const text = cleanDeepSeekToken(raw);
  if (!isSearchModel(model)) return text;
  if (String(model || "").toLowerCase().includes("search-silent")) {
    return text.replace(/\[citation:(\d+)\]/g, "");
  }
  return text.replace(/\[citation:(\d+)\]/g, "[$1]");
}

export function appendSearchCitations(searchResults, model) {
  if (!searchResults || searchResults.length === 0 || String(model || "").toLowerCase().includes("search-silent")) {
    return "";
  }
  return searchResults
    .filter((r) => r && r.cite_index)
    .sort((a, b) => (a.cite_index || 0) - (b.cite_index || 0))
    .map((r) => `[${r.cite_index}]: [${r.title}](${r.url})`)
    .join("\n");
}

export function mapDeepSeekFinishReason(status, hasToolCalls = false) {
  if (hasToolCalls) return "tool_calls";
  switch (String(status || "").toUpperCase()) {
    case "CONTENT_FILTER":
      return "content_filter";
    case "CONTEXT_LENGTH_EXCEEDED":
    case "INCOMPLETE":
    case "TIMEOUT":
      return "length";
    default:
      return "stop";
  }
}

export function messageSignature(message) {
  if (!message || typeof message !== "object") return "[]";
  const content = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? JSON.stringify(message.content)
      : "";
  const calls = Array.isArray(message.tool_calls)
    ? message.tool_calls
        .map((c) => `${c?.id ?? ""}:${c?.function?.name ?? ""}:${c?.function?.arguments ?? ""}`)
        .join("|")
    : "";
  return JSON.stringify([message.role ?? "", content, calls, message.tool_call_id ?? ""]);
}

function extractMessageText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c?.type === "text" || c?.type === "input_text" || typeof c?.text === "string")
      .map((c) => String(c.text || ""))
      .join("\n");
  }
  return String(content || "");
}

function sanitizePromptImages(text) {
  // Strip inline data-URI markdown images so giant base64 blobs do not blow up the prompt,
  // while keeping normal text and attachments (uploaded separately) intact.
  return String(text || "").replace(/!\[[^\]]*\]\(data:[^)]+\)/gi, "").trim();
}

export function messagesToPrompt(messages, optionsOrWindow = 0) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const opts =
    typeof optionsOrWindow === "number"
      ? { historyWindow: optionsOrWindow }
      : optionsOrWindow || {};

  const from = Math.max(0, Number(opts.from) || 0);
  const historyWindow = Number(opts.historyWindow) || 0;
  const toolMode = Boolean(opts.toolMode);
  const toolPrompt = opts.toolPrompt || "";

  if (from > 0) {
    // Delta continuation inside an existing DeepSeek session: skip assistant echoes
    // already stored upstream at `from - 1`, keeping user + tool results + system reminders.
    const parts = [];
    if (toolPrompt) parts.push(toolPrompt);
    const callNameById = new Map();
    for (const m of messages) {
      if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (tc?.id && tc?.function?.name) callNameById.set(tc.id, tc.function.name);
        }
      }
    }

    let idx = from;
    while (idx < messages.length && messages[idx]?.role === "assistant") {
      idx += 1;
    }

    let spoke = false;
    for (; idx < messages.length; idx++) {
      const m = messages[idx];
      if (!m || typeof m !== "object") continue;
      const text = sanitizePromptImages(extractMessageText(m.content));
      if (m.role === "system" || m.role === "developer") {
        if (text) parts.push(text);
        continue;
      }
      if (m.role === "assistant") {
        const rendered = toolMode ? renderSpecialMessages([m]).map((t) => t.text).join("\n") : text;
        if (rendered) parts.push(`Assistant: ${rendered}`);
        continue;
      }
      if (m.role === "tool") {
        if (text) {
          const name = (m.tool_call_id && callNameById.get(m.tool_call_id)) || m.name || "tool";
          parts.push(`[Tool Result (${name})]:\n${text}`);
        }
        continue;
      }
      if (!text) continue;
      if (spoke) parts.push(`User: ${text}`);
      else parts.push(text);
      spoke = true;
    }
    return parts.join("\n\n").trim();
  }

  const effectiveList = toolMode
    ? (() => {
        const specialTurns = renderSpecialMessages(messages);
        return [
          ...(toolPrompt ? [{ role: "system", content: toolPrompt }] : []),
          ...messages.filter(
            (m) => m?.role !== "tool" && !(m?.role === "assistant" && Array.isArray(m?.tool_calls))
          ),
          ...specialTurns.map((t) => ({ role: t.role, content: t.text })),
        ];
      })()
    : messages;

  const systemParts = [];
  const conversation = [];
  let lastUserContent = "";

  for (const m of effectiveList) {
    if (!m || typeof m !== "object") continue;
    const text = extractMessageText(m.content).trim();
    if (m.role === "system" || m.role === "developer") {
      if (text) systemParts.push(text);
    } else if (m.role === "user" || m.role === "assistant") {
      if (text) conversation.push({ role: m.role, text });
      if (m.role === "user") lastUserContent = text;
    } else if (m.role === "tool") {
      if (text) conversation.push({ role: "tool", text: `(${m.name || "tool"}) ${text}` });
    }
  }

  const parts = [];
  if (systemParts.length > 0) parts.push(systemParts.join("\n\n"));

  const effectiveWindow =
    historyWindow > 0 ? historyWindow : conversation.length > 1 ? DEFAULT_AUTO_HISTORY_WINDOW : 0;

  if (effectiveWindow > 0 && conversation.length > 1) {
    const recent = conversation.slice(-effectiveWindow);
    const transcript = recent
      .map((turn) =>
        turn.role === "assistant"
          ? `Assistant: ${turn.text}`
          : turn.role === "tool"
            ? `Tool result ${turn.text}`
            : `User: ${turn.text}`
      )
      .join("\n\n");
    parts.push(transcript);
  } else if (lastUserContent) {
    parts.push(lastUserContent);
  }

  return parts.join("\n\n").replace(/!\[.*?\]\(.*?\)/g, "");
}

function decodeDataUrl(text) {
  const comma = text.indexOf(",");
  if (comma === -1) return null;
  const meta = text.slice(5, comma);
  const mime = meta.split(";")[0]?.trim() || "application/octet-stream";
  try {
    const data = Buffer.from(
      text.slice(comma + 1),
      /base64/i.test(meta) ? "base64" : "utf8"
    );
    if (data.length > MAX_ATTACHMENT_BYTES) return null;
    return { data, mime };
  } catch {
    return null;
  }
}

function filenameForAttachment(attachment) {
  if (attachment.filename) return attachment.filename;
  const ext = EXT_BY_MIME[attachment.mime];
  return attachment.kind === "image"
    ? `image.${ext ?? "png"}`
    : ext
      ? `document.${ext}`
      : "document.bin";
}

async function attachmentFromPart(part, { fetchFn = fetch, signal = null } = {}) {
  if (!part || typeof part !== "object") return null;

  if (part.type === "image_url" || part.type === "image" || part.type === "input_image") {
    const url =
      typeof part.image_url === "string"
        ? part.image_url
        : part.image_url?.url ?? part.url ?? null;
    if (typeof url === "string" && url) {
      if (/^data:/i.test(url)) {
        const decoded = decodeDataUrl(url);
        return decoded && { kind: "image", ...decoded, filename: null };
      }
      if (/^https?:\/\//i.test(url)) {
        const resp = await fetchFn(url, {
          signal: signal ?? AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS),
        }).catch(() => null);
        if (!resp?.ok) return null;
        const cl = Number(resp.headers?.get?.("content-length") || 0);
        if (cl > MAX_ATTACHMENT_BYTES) return null;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > MAX_ATTACHMENT_BYTES) return null;
        const mime =
          (resp.headers?.get?.("content-type") ?? "").split(";")[0]?.trim() || "image/png";
        return { kind: "image", data: buf, mime, filename: null };
      }
      return null;
    }
    if (part.source?.type === "base64" && typeof part.source?.data === "string") {
      const data = Buffer.from(part.source.data, "base64");
      if (data.length > MAX_ATTACHMENT_BYTES) return null;
      return {
        kind: "image",
        data,
        mime: part.source.media_type || "image/png",
        filename: null,
      };
    }
    return null;
  }

  if (part.type === "file" || part.type === "input_file") {
    const file = typeof part.file === "object" && part.file ? part.file : part;
    const filename =
      typeof file.filename === "string" && file.filename ? file.filename : null;
    const raw =
      typeof file.file_data === "string"
        ? file.file_data
        : typeof file.data === "string"
          ? file.data
          : null;
    if (!raw) return null;
    if (/^data:/i.test(raw)) {
      const decoded = decodeDataUrl(raw);
      return (
        decoded && {
          kind: /^image\//i.test(decoded.mime) ? "image" : "file",
          ...decoded,
          filename,
        }
      );
    }
    const data = Buffer.from(raw, "base64");
    if (data.length > MAX_ATTACHMENT_BYTES) return null;
    const mime =
      typeof file.content_type === "string" && file.content_type
        ? file.content_type
        : typeof file.mime_type === "string" && file.mime_type
          ? file.mime_type
          : "application/octet-stream";
    return {
      kind: /^image\//i.test(mime) ? "image" : "file",
      data,
      mime,
      filename,
    };
  }

  return null;
}

export async function extractAttachments(
  messages,
  from = 0,
  { fetchFn = fetch, signal = null } = {}
) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  let index = Math.max(0, from);
  if (from > 0) {
    while (
      index < list.length &&
      (list[index]?.role === "assistant" || list[index]?.role === "tool")
    ) {
      index += 1;
    }
  } else {
    // Stateless request without session chaining: only inspect the latest user turn's files
    // so multi-turn unchained history does not endlessly re-upload old screenshots.
    let lastUserIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return out;
    index = lastUserIdx;
  }

  for (; index < list.length; index++) {
    const content = list[index]?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object" || part.type === "text" || part.type === "input_text") {
        continue;
      }
      try {
        const attachment = await attachmentFromPart(part, { fetchFn, signal });
        if (attachment) out.push(attachment);
      } catch {}
    }
  }
  return out;
}

async function uploadDeepSeekAttachment(
  accessToken,
  attachment,
  { fetchFn = fetch, solvePowForPath, signal = null }
) {
  const powHeader = await solvePowForPath(DEEPSEEK_UPLOAD_PATH);
  const head = buildDeepSeekHeaders(accessToken, {
    "x-ds-pow-response": powHeader,
    "x-thinking-enabled": "0",
    "x-model-type": "default",
    "x-file-size": String(attachment.data.length),
    "content-type": undefined,
  });

  const form = new FormData();
  form.append(
    "file",
    new Blob([attachment.data], { type: attachment.mime }),
    filenameForAttachment(attachment)
  );

  const resp = await fetchFn(`${DEEPSEEK_WEB_BASE}${DEEPSEEK_UPLOAD_PATH}`, {
    method: "POST",
    headers: head,
    body: form,
    signal: signal ?? undefined,
  });

  const biz = await readDeepSeekJson(resp, "file upload");
  const id = biz?.id ?? biz?.file?.id;
  if (!id) throw new Error("DeepSeek file upload: no file id returned");
  return id;
}

async function waitDeepSeekAttachmentParsed(
  accessToken,
  fileId,
  { fetchFn = fetch, signal = null }
) {
  const deadline = Date.now() + PARSE_TIMEOUT_MS;
  for (;;) {
    if (signal?.aborted) throw new Error("Aborted");
    const status = await fetchFn(
      `${DEEPSEEK_WEB_BASE}${DEEPSEEK_FETCH_FILES_PATH}?file_ids=${encodeURIComponent(String(fileId))}`,
      {
        method: "GET",
        headers: buildDeepSeekHeaders(accessToken),
        signal: signal ?? undefined,
      }
    )
      .then((resp) => readDeepSeekJson(resp, "file status"))
      .then((biz) => {
        const files = Array.isArray(biz?.files) ? biz.files : [];
        const hit = files.find((f) => f?.id === fileId) ?? files[0];
        return typeof hit?.status === "string" ? hit.status.toUpperCase() : null;
      })
      .catch(() => null);

    if (status === "SUCCESS") return true;
    if (status && PARSE_FAILED.has(status)) return false;
    if (Date.now() >= deadline) return true;
    await sleep(PARSE_POLL_MS);
  }
}

export async function prepareDeepSeekFiles(
  accessToken,
  attachments,
  { fetchFn = fetch, solvePowForPath, signal = null }
) {
  const refFileIds = [];
  const notes = [];
  if (!attachments?.length) return { refFileIds, notes };

  const uploaded = [];
  for (const attachment of attachments) {
    const name = filenameForAttachment(attachment);
    try {
      const id = await uploadDeepSeekAttachment(accessToken, attachment, {
        fetchFn,
        solvePowForPath,
        signal,
      });
      uploaded.push({ id, name });
    } catch (err) {
      notes.push(
        `[Note: attachment "${name}" could not be delivered to DeepSeek: ${err?.message || err}]`
      );
    }
  }

  for (const file of uploaded) {
    if (await waitDeepSeekAttachmentParsed(accessToken, file.id, { fetchFn, signal })) {
      refFileIds.push(file.id);
    } else {
      notes.push(
        `[Note: attachment "${file.name}" was not readable by DeepSeek and was omitted.]`
      );
    }
  }

  return { refFileIds, notes };
}

export async function* iterDeepSeekSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  const pending = [];

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line) {
          if (pending.length) {
            const rawData = pending.join("\n");
            pending.length = 0;
            if (rawData.trim() !== "[DONE]") {
              try {
                yield { event, data: JSON.parse(rawData) };
              } catch {}
            } else {
              yield { event: "done", data: "[DONE]" };
            }
          }
          event = "message";
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const field = line.slice(0, colon);
        let val = line.slice(colon + 1);
        if (val.startsWith(" ")) val = val.slice(1);
        if (field === "event") event = val || "message";
        else if (field === "data") pending.push(val);
      }
    }

    if (buffer.trim()) {
      const line = buffer.trim();
      if (line.startsWith("data:")) {
        const val = line.slice(5).trim();
        if (val && val !== "[DONE]") pending.push(val);
      }
    }
    if (pending.length) {
      const rawData = pending.join("\n");
      if (rawData.trim() !== "[DONE]") {
        try {
          yield { event, data: JSON.parse(rawData) };
        } catch {}
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

const DSML_TAG_PREFIX_RE = /^<[｜|]*(?:d(?:s(?:m(?:l)?)?)?)?$/i;
const SPECIAL_OPEN_MARKERS = ["<tool>", "<tool_call", "<<TOOL_CALL>>"];
const DSML_OPEN_RE = /<[｜|]+DSML/i;
const DSML_SHUT_RE = /<\/[｜|]+DSML/i;

function computePlainTailHold(s, tools) {
  const lt = s.lastIndexOf("<");
  if (lt === -1) return 0;
  const tail = s.slice(lt);
  if (tail.length > 24 || tail.includes(">")) return 0;
  if (DSML_TAG_PREFIX_RE.test(tail) || /^<[｜|]+dsml/i.test(tail)) return tail.length;
  if (tools) {
    const lower = tail.toLowerCase();
    for (const marker of SPECIAL_OPEN_MARKERS) {
      if (marker.toLowerCase().startsWith(lower)) return tail.length;
    }
  }
  return 0;
}

function findNextOpener(buffer, tools) {
  const hits = [];
  const dsmlMatch = buffer.match(DSML_OPEN_RE);
  if (dsmlMatch && dsmlMatch.index !== undefined) {
    hits.push({ index: dsmlMatch.index, kind: tools ? "dsmltool" : "dsml" });
  }
  if (tools) {
    const toolIdx = buffer.indexOf("<tool>");
    if (toolIdx !== -1) hits.push({ index: toolIdx, kind: "tool", close: "</tool>", openLen: 6 });

    const tcMatch = buffer.match(/<tool_call(?:\s[^<>]*)?>/);
    if (tcMatch && tcMatch.index !== undefined) {
      hits.push({ index: tcMatch.index, kind: "tool", close: "</tool_call>", openLen: 0 });
    }

    const legacyIdx = buffer.indexOf("<<TOOL_CALL>>");
    if (legacyIdx !== -1) {
      hits.push({
        index: legacyIdx,
        kind: "tool",
        close: "<<TOOL_CALL>>",
        openLen: 13,
      });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.index - b.index);
  return hits[0];
}

export class DeepSeekPatchReader {
  constructor({ model = "deepseek-web", tools = false, requestedTools = null } = {}) {
    this.model = model;
    this.tools = Boolean(tools);
    this.requestedTools = requestedTools;
    this.text = "";
    this.reasoning = "";
    this.rawContent = "";
    this.messageId = null;
    this.status = null;
    this.closed = false;
    this.usage = null;
    this.searchResults = [];
    this.toolCalls = [];
    this.lastKind = "RESPONSE";
    this.thinkingFallback = isThinkingModel(model);

    // Streaming markup hold state
    this.block = null; // null | "dsml" | "dsmltool" | "tool"
    this.mid = false;
    this.hold = "";
    this.dsmlDepth = 0;
    this.dsmlSeen = 0;
    this.dsmlBuf = "";
    this.dsmlNamedClose = null;
    this.toolBuf = "";
    this.toolCloseMarker = "";
    this.toolOpenMarker = "";

    // Cursor tracking for true incremental SSE emission
    this.textCursor = 0;
    this.reasoningCursor = 0;
  }

  consumeDeltas() {
    let textDelta = "";
    let reasoningDelta = "";
    if (this.reasoning.length > this.reasoningCursor) {
      reasoningDelta = this.reasoning.slice(this.reasoningCursor);
      this.reasoningCursor = this.reasoning.length;
    }
    if (this.text.length > this.textCursor) {
      textDelta = this.text.slice(this.textCursor);
      this.textCursor = this.text.length;
    }
    return { textDelta, reasoningDelta };
  }

  apply(frame) {
    if (!frame || typeof frame !== "object") return;
    if (frame.p && typeof frame.p === "string") {
      this.patch(frame.p, frame.o, frame.v);
      return;
    }
    if (typeof frame.v === "string") {
      this.append(this.lastKind, frame.v);
      return;
    }
    if (frame.v && typeof frame.v === "object") {
      this.tree(frame.v);
    }
  }

  tree(value) {
    const response = value.response ?? value.v?.response;
    if (response && typeof response === "object") {
      if (typeof response.message_id === "number") this.messageId = response.message_id;
      if (typeof response.status === "string") this.status = response.status;
      if (typeof response.accumulated_token_usage === "number") {
        this.usage = response.accumulated_token_usage;
      }
      if (response.thinking_enabled === true && !response.fragments) {
        this.lastKind = "THINK";
      } else if (response.thinking_enabled === false && !response.fragments) {
        this.lastKind = "RESPONSE";
      }
      if (Array.isArray(response.search_results)) {
        this.searchResults = [...response.search_results];
      }
      this.fragments(response.fragments);
    }

    for (const [k, v] of Object.entries(value)) {
      if (k === "response") continue;
      if (k === "status" && typeof v === "string") this.status = v;
      if (k === "message_id" && typeof v === "number") this.messageId = v;
      if (k === "accumulated_token_usage" && typeof v === "number") this.usage = v;
    }
  }

  fragments(list) {
    if (!Array.isArray(list)) return;
    for (const frag of list) {
      if (!frag || typeof frag !== "object") continue;
      if (frag.type) this.lastKind = frag.type;
      if (typeof frag.content === "string" && frag.content.length > 0) {
        this.append(frag.type || this.lastKind, frag.content);
      }
    }
  }

  patch(path, op, value) {
    if (path === "response/search_status") return;

    if (path === "response/search_results" && Array.isArray(value)) {
      if (op !== "BATCH") {
        this.searchResults.length = 0;
        this.searchResults.push(...value);
      } else {
        for (const item of value) {
          const match = String(item?.p || "").match(/^(\d+)\/cite_index$/);
          if (match) {
            const idx = parseInt(match[1], 10);
            if (this.searchResults[idx]) this.searchResults[idx].cite_index = item.v;
          }
        }
      }
      return;
    }

    if (/^response\/status$/.test(path) && typeof value === "string") {
      this.status = value;
      return;
    }
    if (/^response\/message_id$/.test(path) && typeof value === "number") {
      this.messageId = value;
      return;
    }
    if (/accumulated_token_usage/.test(path) && typeof value === "number") {
      this.usage = value;
      return;
    }

    if (/^response\/fragments$/.test(path)) {
      if (Array.isArray(value)) this.fragments(value);
      else if (value && typeof value === "object") this.fragments([value]);
      return;
    }

    if (
      /^response\/fragments\/-?\d+\//.test(path) &&
      typeof value === "string" &&
      (op === "APPEND" || op === "SET" || op === undefined)
    ) {
      if (/\/type$/.test(path)) {
        this.lastKind = value;
      } else {
        this.append(this.lastKind, value);
      }
      return;
    }

    if (op === "BATCH" && Array.isArray(value)) {
      for (const item of value) this.apply(item);
      return;
    }

    // Legacy XRouter shape: p === "response" & Array.isArray(v)
    if (path === "response" && Array.isArray(value)) {
      for (const entry of value) {
        if (entry?.p === "response" && entry?.v?.thinking_enabled === true) {
          this.lastKind = "THINK";
        } else if (entry?.p === "fragments" && Array.isArray(entry?.v)) {
          this.fragments(entry.v);
        } else if (Array.isArray(entry?.v)) {
          this.fragments(entry.v);
        } else if (entry && typeof entry === "object" && entry.p) {
          this.apply(entry);
        }
      }
      return;
    }

    if (value && typeof value === "object" && Array.isArray(value.fragments)) {
      this.fragments(value.fragments);
    }
  }

  append(type, content) {
    if (!content) return;
    const rawKind = String(type ?? "").toUpperCase();
    const kind = rawKind || (this.thinkingFallback ? "THINK" : "RESPONSE");
    if (
      kind === "THINK" ||
      kind === "THINKING" ||
      kind === "REASONING" ||
      kind === "SEARCH" ||
      kind === "TOOL_SEARCH" ||
      kind === "TOOL_OPEN" ||
      kind === "TOOL_FIND"
    ) {
      this.reasoning += cleanDeepSeekToken(content);
      return;
    }

    if (kind === "RESPONSE" || kind === "TEMPLATE_RESPONSE" || kind === "ANSWER") {
      this.rawContent += content;
      this.emitText(content);
    }
  }

  appendPlainText(str) {
    if (!str) return;
    const formatted = formatStreamContent(str, this.model);
    if (formatted) this.text += formatted;
  }

  emitText(content) {
    let buffer = this.hold + content;
    this.hold = "";

    for (;;) {
      if (this.block === "dsml") {
        if (this.mid) {
          const end = buffer.indexOf(">");
          if (end === -1) {
            this.hold = buffer;
            return;
          }
          const tag = buffer.slice(0, end + 1);
          this.reasoning += tag;
          this.dsmlSeen += tag.length;
          buffer = buffer.slice(end + 1);
          this.mid = false;

          if (this.dsmlNamedClose && this.dsmlNamedClose.test(tag)) {
            this.block = null;
            this.dsmlSeen = 0;
            this.dsmlDepth = 0;
            this.dsmlNamedClose = null;
          } else {
            const isClose = DSML_SHUT_RE.test(tag);
            const namedMatch = !isClose && tag.match(/^<[｜|]+DSML[｜|]+:(\w+)\b/i);
            if (namedMatch && !this.dsmlNamedClose) {
              this.dsmlNamedClose = new RegExp(`^<\\/[｜|]+DSML[｜|]+:${namedMatch[1]}\\s*>`, "i");
            }
            this.dsmlDepth = Math.max(0, this.dsmlDepth + (isClose ? -1 : 1));
            if (this.dsmlDepth === 0) {
              this.block = null;
              this.dsmlSeen = 0;
              this.dsmlNamedClose = null;
            } else if (this.dsmlSeen > DSML_RUNAWAY) {
              this.block = null;
              this.dsmlDepth = 0;
              this.dsmlSeen = 0;
              this.dsmlNamedClose = null;
            }
          }
          continue;
        }

        const open = buffer.search(DSML_OPEN_RE);
        const shut = buffer.search(DSML_SHUT_RE);
        const at = shut === -1 ? open : open === -1 ? shut : Math.min(open, shut);
        if (at === -1) {
          const lt = buffer.lastIndexOf("<");
          if (lt !== -1 && buffer.length - lt <= 24 && !buffer.slice(lt).includes(">")) {
            this.reasoning += buffer.slice(0, lt);
            this.dsmlSeen += lt;
            this.hold = buffer.slice(lt);
          } else {
            this.reasoning += buffer;
            this.dsmlSeen += buffer.length;
          }
          return;
        }
        if (at > 0) {
          this.reasoning += buffer.slice(0, at);
          this.dsmlSeen += at;
          buffer = buffer.slice(at);
        }
        this.mid = true;
        continue;
      }

      if (this.block === "dsmltool") {
        if (this.mid) {
          const end = buffer.indexOf(">");
          if (end === -1) {
            this.hold = buffer;
            return;
          }
          const tag = buffer.slice(0, end + 1);
          this.dsmlBuf += tag;
          buffer = buffer.slice(end + 1);
          this.mid = false;

          const isClose = DSML_SHUT_RE.test(tag);
          const namedMatch = !isClose && tag.match(/^<[｜|]+DSML[｜|]+:(\w+)\b/i);
          if (namedMatch && !this.dsmlNamedClose && this.dsmlDepth === 0) {
            this.dsmlNamedClose = new RegExp(`^<\\/[｜|]+DSML[｜|]+:${namedMatch[1]}\\s*>`, "i");
          }

          if (this.dsmlNamedClose && this.dsmlNamedClose.test(tag)) {
            this.dsmlDepth = 0;
          } else {
            this.dsmlDepth += isClose ? -1 : 1;
          }

          if (this.dsmlDepth <= 0) {
            this.block = null;
            this.dsmlNamedClose = null;
            const raw = this.dsmlBuf;
            this.dsmlBuf = "";
            const parsed = parseToolCallReply(raw, this.requestedTools);
            if (parsed.calls.length > 0) {
              this.toolCalls.push(...parsed.calls);
            } else {
              this.reasoning += raw;
            }
          } else if (this.dsmlBuf.length > DSML_RUNAWAY) {
            this.reasoning += this.dsmlBuf;
            this.dsmlBuf = "";
            this.block = null;
            this.dsmlDepth = 0;
            this.dsmlNamedClose = null;
          }
          continue;
        }

        const open = buffer.search(DSML_OPEN_RE);
        const shut = buffer.search(DSML_SHUT_RE);
        const at = shut === -1 ? open : open === -1 ? shut : Math.min(open, shut);
        if (at === -1) {
          const lt = buffer.lastIndexOf("<");
          if (lt !== -1 && buffer.length - lt <= 24 && !buffer.slice(lt).includes(">")) {
            this.dsmlBuf += buffer.slice(0, lt);
            this.hold = buffer.slice(lt);
          } else {
            this.dsmlBuf += buffer;
          }
          return;
        }
        if (at > 0) {
          this.dsmlBuf += buffer.slice(0, at);
          buffer = buffer.slice(at);
        }
        this.mid = true;
        continue;
      }

      if (this.block === "tool") {
        this.toolBuf += buffer;
        buffer = "";
        const shutIdx = this.toolBuf.indexOf(this.toolCloseMarker);
        if (shutIdx === -1) {
          if (this.toolBuf.length > TOOL_RUNAWAY) {
            this.reasoning += this.toolOpenMarker + this.toolBuf;
            this.toolBuf = "";
            this.block = null;
          }
          return;
        }

        const fullBlock =
          this.toolOpenMarker + this.toolBuf.slice(0, shutIdx + this.toolCloseMarker.length);
        buffer = this.toolBuf.slice(shutIdx + this.toolCloseMarker.length);
        this.toolBuf = "";
        this.block = null;

        const parsed = parseToolCallReply(fullBlock, this.requestedTools);
        if (parsed.calls.length > 0) {
          this.toolCalls.push(...parsed.calls);
          if (parsed.content) this.appendPlainText(parsed.content);
        } else {
          this.reasoning += fullBlock;
        }
        continue;
      }

      const next = findNextOpener(buffer, this.tools);
      if (!next) {
        const keep = computePlainTailHold(buffer, this.tools);
        if (keep) {
          this.hold = buffer.slice(buffer.length - keep);
          this.appendPlainText(buffer.slice(0, buffer.length - keep));
        } else {
          this.appendPlainText(buffer);
        }
        return;
      }

      if (next.index > 0) {
        this.appendPlainText(buffer.slice(0, next.index));
      }
      buffer = buffer.slice(next.index);

      if (next.kind === "tool") {
        this.block = "tool";
        this.toolCloseMarker = next.close;
        if (next.openLen > 0) {
          this.toolOpenMarker = buffer.slice(0, next.openLen);
          buffer = buffer.slice(next.openLen);
        } else {
          const endAngle = buffer.indexOf(">");
          this.toolOpenMarker = endAngle !== -1 ? buffer.slice(0, endAngle + 1) : "";
          if (endAngle !== -1) buffer = buffer.slice(endAngle + 1);
        }
        this.toolBuf = "";
        continue;
      }

      this.block = next.kind;
      this.dsmlDepth = 0;
      this.dsmlSeen = 0;
      this.dsmlBuf = "";
      this.dsmlNamedClose = null;
      this.mid = true;
    }
  }

  flushHold() {
    if (this.block === "tool" && (this.toolBuf || this.toolOpenMarker)) {
      this.reasoning += `${this.toolOpenMarker}${this.toolBuf}`;
      this.toolBuf = "";
      this.toolOpenMarker = "";
      this.block = null;
    }
    if (this.block === "dsmltool" && (this.dsmlBuf || this.hold)) {
      this.reasoning += `${this.dsmlBuf}${this.hold}`;
      this.dsmlBuf = "";
      this.hold = "";
      this.block = null;
    }
    if (!this.hold) return;
    const held = this.hold;
    this.hold = "";
    if (this.block === "dsml" || this.mid) this.reasoning += held;
    else this.appendPlainText(held);
  }
}
