import { BaseExecutor } from "./base.js";
import { CODEX_DEFAULT_INSTRUCTIONS } from "../config/codexInstructions.js";
import { PROVIDERS } from "../config/providers.js";
import {
  refreshProviderCredentials,
  shouldRefreshCredentials,
} from "../services/oauthCredentialManager.js";
import { normalizeResponsesInput } from "../translator/formats/responsesApi.js";
import { fetchImageAsBase64 } from "../translator/concerns/image.js";
import { getModelUpstreamId, getProviderModels } from "../config/providerModels.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { CODEX_PERSISTENT } from "../providers/registry/codex.js";
import { DEFAULT_RETRY_CONFIG, HTTP_STATUS, resolveRetryEntry } from "../config/runtimeConfig.js";
import { dbg } from "../utils/debugLog.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { stripCodexUnsupportedPatterns } from "../utils/codexToolSchema.js";
import { readResponsesJsonChunk, ResponsesJsonIdleTimeoutError } from "../utils/responsesJsonIdleTimeout.js";
import { errorResponse } from "../utils/error.js";
import { RESPONSES_ITEM } from "../translator/schema/index.js";
import { captureReasoning, prepareReasoningInput, reasoningScope, rejectReasoningInput } from "../services/codexThinkingStore.js";

const REASONING_SCOPE = Symbol("codexReasoningScope");
const ENCRYPTED_REASONING = "reasoning.encrypted_content";
const INVALID_REASONING = "invalid_encrypted_content";
const MAX_DIAGNOSTIC_CHARS = 2000;

function rejectedReasoning(error) {
  if (error?.code === INVALID_REASONING) return true;
  const message = typeof error === "string" ? error : error?.message;
  return typeof message === "string" && /encrypted[ _]content.{0,200}(?:could not be (?:verified|decrypted)|was not issued to this caller)/i.test(message.slice(0, MAX_DIAGNOSTIC_CHARS));
}

async function rejectedHttpReasoning(response) {
  try {
    const payload = await response.clone().json();
    return rejectedReasoning(payload?.error || payload);
  } catch {
    return false;
  }
}

// SSE error patterns inside 200-OK bodies. Some retry same account first; capacity rotates accounts.
const CODEX_SSE_RETRY_PATTERNS = ["server_is_overloaded", "service_unavailable_error"];
const CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS = ["selected model is at capacity", "model_at_capacity"];
// Handshake events carry no generated output. Holding them keeps the downstream response
// uncommitted so an overload rejection inside the 200 stream can fail over to another account.
// Codex sends `response.metadata` (moderation metadata) between response.in_progress and an
// in-stream server_is_overloaded error; treating it as output committed an empty 200.
const CODEX_SSE_HANDSHAKE_EVENT_TYPES = new Set([
  "response.created", "response.in_progress", "response.metadata", "codex.rate_limits", "codex.response.metadata",
]);
const CODEX_SSE_BOOTSTRAP_MAX_EVENTS = 16;
// While a request waits in Codex's queue it sends `: keep-alive` comments (about every 6s) and
// `keepalive` data events. These heartbeats carry no output and do not count toward
// CODEX_SSE_BOOTSTRAP_MAX_EVENTS: counting them released the stream after a ~79s wait, before the
// overload arrived. The hold is bounded by time instead, kept below the 5-minute request timeout
// some clients use. Past either limit the stream is released untouched.
const CODEX_SSE_HEARTBEAT_EVENT_TYPES = new Set(["keepalive"]);
const CODEX_SSE_BOOTSTRAP_MAX_WAIT_MS = 4 * 60 * 1000;
const CODEX_SSE_USER_OUTPUT_PATTERNS = [
  "event: response.output_text.delta",
  "event: response.function_call_arguments.delta",
  '"type":"response.output_text.delta"',
  '"type":"response.function_call_arguments.delta"',
];
const CODEX_SSE_PEEK_BYTES = 256 * 1024;
const CODEX_MODEL_CAPACITY_MESSAGE = "Selected model is at capacity. Please try a different model.";
function isCodexResponsesLiteModel(model) {
  const baseId = String(model || "").replace(/\([^()]+\)\s*$/, "");
  return getProviderModels("cx").some((entry) => entry.id === baseId && entry.responsesLite === true);
}

// Server-generated item id prefixes that Codex /responses cannot resolve when store=false
const SERVER_ID_PATTERN = /^(rs|fc|resp|msg)_/;

// Hosted tool types that Codex/OpenAI Responses executes server-side
const CODEX_HOSTED_TOOL_TYPES = new Set([
  "image_generation", "web_search", "web_search_preview", "file_search",
  "computer", "computer_use_preview", "code_interpreter", "mcp", "local_shell",
  "tool_search"
]);

// Responses-native freeform tools carry a name plus format payload and must pass through intact.
const CODEX_PASSTHROUGH_TOOL_TYPES = new Set(["custom"]);

// Allowlist of fields accepted by Codex Responses API — anything else is stripped
const RESPONSES_API_ALLOWLIST = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "stream", "store",
  "reasoning", "service_tier", "include", "prompt_cache_key", "client_metadata",
  "text", "parallel_tool_calls"
]);

// Convert role=system → role=developer in body.input (keeps content in cacheable prefix)
function convertSystemToDeveloperRole(body) {
  if (!Array.isArray(body.input)) return;
  for (const item of body.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const isSystemMsg = item.role === "system" && (!item.type || item.type === "message");
    if (isSystemMsg) item.role = "developer";
  }
}

// Strip server-generated item IDs (rs_/fc_/resp_/msg_) from input — avoids 404 with store=false
function stripStoredItemReferences(body, preserveLitePrefix = false) {
  if (!Array.isArray(body.input)) return;
  body.input = body.input.filter((item) => {
    if (typeof item === "string" && SERVER_ID_PATTERN.test(item)) return false;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (item.type === "item_reference") return false;
      if (typeof item.id === "string" && SERVER_ID_PATTERN.test(item.id)
        && !(preserveLitePrefix && item.role === "developer" && item.id.startsWith("msg_"))) delete item.id;
    }
    return true;
  });
}

// Flatten Chat-Completions tool shape into Responses flat format + filter unsupported tools
function normalizeCodexTools(body) {
  if (!Array.isArray(body.tools)) return;
  const validNames = new Set();
  // Unsupported schema constraints cause a 400 on every Codex account (#3922, #6040).
  const patternStats = { removed: 0 };
  body.tools = body.tools.filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
    const type = typeof tool.type === "string" ? tool.type : "";
    if (type === "namespace") {
      if (Array.isArray(tool.tools)) {
        for (const st of tool.tools) {
          const n = typeof st?.name === "string" ? st.name.trim().slice(0, 128) : "";
          if (n) validNames.add(n);
          if (st?.parameters && typeof st.parameters === "object") {
            st.parameters = stripCodexUnsupportedPatterns(st.parameters, patternStats);
          }
        }
      }
      return true;
    }
    if (type !== "function") {
      if (CODEX_PASSTHROUGH_TOOL_TYPES.has(type)) return true;
      if (!type || tool.function || typeof tool.name === "string") return false;
      return CODEX_HOSTED_TOOL_TYPES.has(type);
    }
    const fn = tool.function && typeof tool.function === "object" && !Array.isArray(tool.function) ? tool.function : null;
    const rawName = typeof tool.name === "string" ? tool.name : (typeof fn?.name === "string" ? fn.name : "");
    const name = rawName.trim();
    if (!name) return false;
    const description = typeof tool.description === "string" ? tool.description : (typeof fn?.description === "string" ? fn.description : "");
    const parameters = (tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters))
      ? tool.parameters
      : (fn?.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters : { type: "object", properties: {} });
    const strict = typeof tool.strict === "boolean" ? tool.strict : fn?.strict;
    for (const k of Object.keys(tool)) delete tool[k];
    tool.type = "function";
    tool.name = name.slice(0, 128);
    if (description) tool.description = description;
    tool.parameters = stripCodexUnsupportedPatterns(parameters, patternStats);
    if (typeof strict === "boolean") tool.strict = strict;
    validNames.add(name);
    return true;
  });
  if (patternStats.removed > 0) {
    dbg("CODEX", `stripped ${patternStats.removed} unsupported tool schema constraint(s)`);
  }
  // Drop tool_choice if it references an unknown function name
  if (body.tool_choice && typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
    if (body.tool_choice.type === "function") {
      const n = typeof body.tool_choice.name === "string" ? body.tool_choice.name.trim() : "";
      if (!n || !validNames.has(n)) delete body.tool_choice;
    }
  }
}

// Resolve prompt-cache session id: client session → assistant-text-hash → workspaceId → connection
function resolveCacheSessionId(body, credentials) {
  return resolveSessionId({
    headers: credentials?.rawHeaders,
    body,
    connectionId: credentials?.connectionId,
    workspaceId: credentials?.providerSpecificData?.workspaceId,
    scope: "codex"
  });
}

function normalizeReasoningEffort(model, value) {
  const supportedLevels = getThinkingLevels("codex", model);
  if (value === CODEX_PERSISTENT.level) {
    return supportedLevels?.includes(value) ? CODEX_PERSISTENT.wireEffort : undefined;
  }
  if (supportedLevels?.includes(value)) return value;
  if (isCodexResponsesLiteModel(model) && (value === "none" || value === "minimal")) return "low";
  if (value === "ultra" && supportedLevels?.includes("max")) return "max";
  if (value === "max" || value === "ultra") return "xhigh";
  return value;
}

function findNestedMessage(value, depth = 0) {
  if (!value || depth > 6 || typeof value === "string") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNestedMessage(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  if (typeof value.message === "string" && value.message.trim()) return value.message;
  if (typeof value.error?.message === "string" && value.error.message.trim()) return value.error.message;
  if (typeof value.response?.error?.message === "string" && value.response.error.message.trim()) return value.response.error.message;
  for (const child of Object.values(value)) {
    const found = findNestedMessage(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function extractSseErrorMessage(text, fallback) {
  const exact = text?.match(/Selected model is at capacity\. Please try a different model\./i)?.[0];
  if (exact) return exact;

  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const message = findNestedMessage(JSON.parse(data));
      if (message) return message;
    } catch {
      // Ignore non-JSON SSE data lines.
    }
  }

  return fallback || CODEX_MODEL_CAPACITY_MESSAGE;
}

// Split decoded SSE text into complete frames, carrying the unfinished tail into `state.pending`.
// A trailing CR is held back so a CRLF pair split across chunks is not mistaken for a boundary.
function splitSseFrames(state, decoded) {
  state.pending += decoded;
  const tailCr = state.pending.endsWith("\r") ? "\r" : "";
  const body = tailCr ? state.pending.slice(0, -1) : state.pending;
  const parts = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n\n");
  state.pending = parts.pop() + tailCr;
  return parts;
}

function extractCodexBootstrapErrorBody(payload, eventType) {
  if (!payload || typeof payload !== "object") return null;
  if (eventType === "response.failed") return payload.response?.error || payload.error || null;
  return payload.error || (payload.type === "error" ? payload : null);
}

// Returns the matched overload pattern, or null when the error is request-scoped.
function codexOverloadPattern(errorBody) {
  const values = typeof errorBody === "string"
    ? [errorBody]
    : [errorBody?.type, errorBody?.code, errorBody?.message];
  const text = values.filter(Boolean).join(" ").toLowerCase();
  if (!text) return null;
  const type = String(errorBody?.type || "").toLowerCase();
  const code = String(errorBody?.code || "").toLowerCase();
  if (type === "service_unavailable_error" || code === "server_is_overloaded") return code || type;
  if (type === "rate_limit_error" || code === "rate_limit_exceeded") return code || type;
  return CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS.find((pattern) => text.includes(pattern))
    || CODEX_SSE_RETRY_PATTERNS.find((pattern) => text.includes(pattern))
    || null;
}

// Terminal errors before any output whose text looks transient (or that carry no
// code/message at all) fail over like an overload; a coded bad-request error is
// forwarded in-stream so one bad request is not retried on every account (#6031).
const CODEX_SSE_TRANSIENT_TERMINAL_PATTERNS = [
  "capacity", "overload", "try again", "temporary", "server_error",
  "unavailable", "busy", "rate limit",
];
function isCodexTransientTerminal(errorBody) {
  if (!errorBody || typeof errorBody !== "object") {
    const text = String(errorBody || "").toLowerCase();
    return !text || CODEX_SSE_TRANSIENT_TERMINAL_PATTERNS.some((pattern) => text.includes(pattern));
  }
  if (!errorBody.code && !errorBody.message) return true;
  const text = [errorBody.type, errorBody.code, errorBody.message].filter(Boolean).join(" ").toLowerCase();
  return CODEX_SSE_TRANSIENT_TERMINAL_PATTERNS.some((pattern) => text.includes(pattern));
}

// Classify a buffered frame: comment (no data yet), heartbeat (queue keepalive event),
// handshake (no generated output), overload (rotate account), terminal (non-overload failure,
// forwarded in-stream), or output (commit the stream).
function classifyCodexBootstrapFrame(frame) {
  const lines = frame.split("\n");
  const dataLines = lines.filter((line) => line.startsWith("data:"));
  if (dataLines.length === 0) return { kind: "comment" }; // comments/keepalives carry no output
  const data = dataLines.map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.trim()) return { kind: "comment" };
  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    return { kind: "output" }; // Forward non-JSON data to the normal stream handler.
  }
  const eventType = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || payload?.type || "";
  const errorBody = extractCodexBootstrapErrorBody(payload, eventType);
  if (errorBody || eventType === "error" || eventType === "response.failed") {
    if (rejectedReasoning(errorBody)) return { kind: INVALID_REASONING };
    const matched = codexOverloadPattern(errorBody);
    if (matched) return { kind: "overload", matched, message: extractSseErrorMessage(frame, matched) };
    if (isCodexTransientTerminal(errorBody)) {
      return { kind: "overload", matched: "empty_stream", message: extractSseErrorMessage(frame, CODEX_MODEL_CAPACITY_MESSAGE) };
    }
    return { kind: "terminal" };
  }
  if (CODEX_SSE_HEARTBEAT_EVENT_TYPES.has(eventType)) return { kind: "heartbeat" };
  if (CODEX_SSE_HANDSHAKE_EVENT_TYPES.has(eventType)) return { kind: "handshake" };
  return { kind: "output" };
}

function codexSseErrorResponse(status, message) {
  return new Response(JSON.stringify({
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      code: message === INVALID_REASONING ? INVALID_REASONING : status === HTTP_STATUS.SERVICE_UNAVAILABLE ? "service_unavailable" : "upstream_error",
    }
  }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Codex Executor - handles OpenAI Codex API (Responses API format)
 * Automatically injects default instructions if missing
 */
export class CodexExecutor extends BaseExecutor {
  constructor() {
    super("codex", PROVIDERS.codex);
    this._currentSessionId = null;
  }

  /**
   * Override headers to add codex-specific identity headers.
   * transformRequest runs BEFORE buildHeaders, sets this._currentSessionId.
   */
  buildHeaders(credentials, stream = true, _url = null, model = null, body = null) {
    const headers = super.buildHeaders(credentials, stream);
    if (isCodexResponsesLiteModel(model && getModelUpstreamId("cx", model)) && !body?.tools?.some?.(tool => tool?.type === "web_search")) {
      headers["x-openai-internal-codex-responses-lite"] = "true";
    }
    headers["session_id"] = this._currentSessionId || credentials?.connectionId || "default";
    // Identify client type to Codex backend (matches official codex CLI)
    if (!headers["originator"]) headers["originator"] = "codex_cli_rs";
    // Account/workspace binding header — required when multiple Codex accounts
    // are configured. OAuth import stores ChatGPT account ID as chatgptAccountId;
    // older/custom rows may use workspaceId/accountId. Prefer explicit workspaceId
    // but fall back to chatgptAccountId so requests don't cross-bind to the wrong
    // OpenAI account and surface as token_invalid after adding another account.
    const accountId =
      credentials?.providerSpecificData?.workspaceId ||
      credentials?.providerSpecificData?.chatgptAccountId ||
      credentials?.providerSpecificData?.accountId;
    if (typeof accountId === "string" && accountId && !headers["ChatGPT-Account-ID"]) {
      headers["ChatGPT-Account-ID"] = accountId;
    }
    return headers;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    const base = super.buildUrl(model, stream, urlIndex, credentials);
    return this._isCompact ? `${base}/compact` : base;
  }

  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken) return null;
    return refreshProviderCredentials("codex", credentials, log);
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials("codex", credentials);
  }

  /**
   * Prefetch remote image URLs and inline them as base64 data URIs.
   * Runs before execute() because Codex backend cannot fetch remote images.
   * Mutates body.input in place.
   */
  async prefetchImages(body) {
    if (!Array.isArray(body?.input)) return;
    for (const item of body.input) {
      if (!Array.isArray(item?.content)) continue;
      const pending = item.content.map(async (c) => {
        if (c?.type !== "image_url") return c;
        const url = typeof c.image_url === "string" ? c.image_url : c.image_url?.url;
        const detail = c.image_url?.detail || "auto";
        if (!url) return c;
        if (url.startsWith("data:")) return { type: "input_image", image_url: url, detail };
        const fetched = await fetchImageAsBase64(url, { timeoutMs: 15000 });
        return { type: "input_image", image_url: fetched?.url || url, detail };
      });
      item.content = await Promise.all(pending);
    }
  }

  async execute(args) {
    const scope = args.reasoningScope || reasoningScope(args);
    const body = { ...args.body };
    if (Array.isArray(body.input)) {
      body.input = body.input.map(item => item && typeof item === "object" && !Array.isArray(item) ? { ...item } : item);
    }
    const imgCount = Array.isArray(body.input) ? body.input.reduce((n, it) => n + (Array.isArray(it?.content) ? it.content.filter(c => c?.type === "image_url").length : 0), 0) : 0;
    const inputLen = Array.isArray(body.input) ? body.input.length : 0;
    dbg("CODEX", `execute start | inputItems=${inputLen} | images=${imgCount}`);
    if (imgCount > 0) {
      const t0 = Date.now();
      await this.prefetchImages(body);
      dbg("CODEX", `prefetchImages done | ${Date.now() - t0}ms`);
    } else {
      await this.prefetchImages(body);
    }

    // Retry loop for SSE-level overloaded errors (200 OK body contains event: error)
    // Reuses 503 retry config — same semantic: upstream temporarily unavailable
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };
    const { attempts, delayMs } = resolveRetryEntry(retryConfig[503]);
    // The handshake is always held so an in-stream overload is seen before the stream commits.
    // With several accounts it fails over at once. With one eligible account (often the last one
    // left after the others failed over on the same overload) it is retried on that account below:
    // forwarding it in-stream reached clients as an empty 200.
    const accountCount = args.credentials?.availableAccountCount;
    const singleAccount = accountCount != null && Number(accountCount) <= 1;
    let attempt = 0;
    let recovered = false;
    while (true) {
      const nextBody = { ...body, [REASONING_SCOPE]: recovered ? { ...scope, replay: false, allowHistory: false } : scope };
      if (Array.isArray(body.tools)) nextBody.tools = body.tools.map(tool => tool && typeof tool === "object" ? { ...tool } : tool);
      if (body.reasoning && typeof body.reasoning === "object") nextBody.reasoning = { ...body.reasoning };
      const result = await super.execute({ ...args, body: nextBody });
      const peek = await this._peekSseTransientError(result.response, args.clientRequestedStreaming === false);
      if (peek.timeoutError) {
        result.response = errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, peek.timeoutError.message);
        return result;
      }
      const rejected = result.response?.status === HTTP_STATUS.BAD_REQUEST && await rejectedHttpReasoning(result.response);
      if (peek.matched === INVALID_REASONING || rejected) {
        const input = result.transformedBody?.input || nextBody.input;
        if (!result.response.bodyUsed) {
          await result.response.body?.cancel().catch(() => args.log?.debug?.("CODEX", "Rejected response already closed"));
        }
        if (!recovered && scope.policy.recovery === "retry" && !body._compact && !args.signal?.aborted && Array.isArray(input)
          && input.some(item => item?.type === RESPONSES_ITEM.REASONING && item.encrypted_content)) {
          rejectReasoningInput(input, scope);
          recovered = true;
          args.log?.warn?.("CODEX", "Retrying once without rejected encrypted reasoning");
          continue;
        }
        result.response = codexSseErrorResponse(HTTP_STATUS.BAD_REQUEST, INVALID_REASONING);
        return result;
      }
      if (!peek.matched) {
        // Replace body with re-assembled stream (prefix bytes already read + rest)
        if (peek.replacementBody) {
          result.response = new Response(peek.replacementBody, {
            status: result.response.status,
            statusText: result.response.statusText,
            headers: result.response.headers,
          });
        }
        if (!body._compact) result.response = captureReasoning(result.response, scope);
        return result;
      }
      if (peek.startupOverload && !singleAccount) {
        args.log?.warn?.("RETRY", `CODEX | SSE startup overload "${peek.message}" → account failover`);
        result.response = codexSseErrorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, peek.message || CODEX_MODEL_CAPACITY_MESSAGE);
        return result;
      }
      if (peek.accountFallback) {
        args.log?.warn?.("RETRY", `CODEX | SSE account fallback "${peek.message}"`);
        result.response = codexSseErrorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, peek.message || CODEX_MODEL_CAPACITY_MESSAGE);
        return result;
      }
      if (attempt >= attempts) {
        args.log?.warn?.("RETRY", `CODEX | SSE overloaded "${peek.matched}" — retries exhausted (${attempt}/${attempts})`);
        result.response = codexSseErrorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, peek.message || peek.matched);
        return result;
      }
      attempt++;
      args.log?.debug?.("RETRY", `CODEX | SSE "${peek.matched}" retry ${attempt}/${attempts} after ${delayMs / 1000}s`);
      dbg("CODEX", `SSE overloaded "${peek.matched}" → retry ${attempt}/${attempts} in ${delayMs}ms`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  // Peek first N bytes of SSE body to detect upstream transient errors.
  // Returns the peek result, or { timeoutError } if a buffered JSON request stalls.
  // Caller must use replacementBody when no error matched (original body has been read).
  async _peekSseTransientError(response, buffersJson = false) {
    if (!response || !response.ok || !response.body) return { matched: null, message: null, accountFallback: false, startupOverload: false, replacementBody: null };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    const contentType = response.headers?.get?.("content-type") || "";
    // Codex always streams Responses SSE; only a JSON body (e.g. /responses/compact) skips bootstrap.
    const isSse = !contentType || contentType.includes("text/event-stream");
    const bootstrapState = { pending: "" };
    let text = "";
    let bufferedHandshakes = 0;
    let sawOutput = false;
    let released = false;
    const holdStartedAt = Date.now();
    let matched = null;
    let message = null;
    let accountFallback = false;
    let startupOverload = false;
    try {
      while (text.length < CODEX_SSE_PEEK_BYTES) {
        const { done, value } = await (isSse && buffersJson ? readResponsesJsonChunk(reader) : reader.read());
        if (done) {
          if (isSse) {
            const tail = bootstrapState.pending + decoder.decode();
            const classified = tail.trim() ? classifyCodexBootstrapFrame(tail) : null;
            if (classified?.kind === INVALID_REASONING) matched = INVALID_REASONING;
            if (classified?.kind === "overload") {
              matched = classified.matched;
              message = classified.message;
              startupOverload = true;
              accountFallback = CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS.includes(matched);
            } else if (!matched && !sawOutput && !released && classified?.kind !== "output" && classified?.kind !== "terminal") {
              // Stream ended holding only comment/handshake/terminal frames: an empty 200
              // would be counted as success (IN 0 / OUT 0) and never fail over (#6031).
              matched = "empty_stream";
              message = CODEX_MODEL_CAPACITY_MESSAGE;
              startupOverload = true;
            }
          }
          break;
        }
        chunks.push(value);
        const decoded = decoder.decode(value, { stream: true });
        text += decoded;
        if (isSse) {
          let release = false;
          for (const frame of splitSseFrames(bootstrapState, decoded)) {
            if (!frame.trim()) continue;
            const classified = classifyCodexBootstrapFrame(frame);
            if (classified.kind === INVALID_REASONING) {
              matched = INVALID_REASONING;
              release = true;
              break;
            }
            if (classified.kind === "overload") {
              matched = classified.matched;
              message = classified.message;
              startupOverload = true;
              accountFallback = CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS.includes(matched);
              release = true;
              break;
            }
            if (classified.kind === "comment" || classified.kind === "heartbeat" || classified.kind === "handshake") {
              // Bound the uncommitted window; past either limit the stream is released untouched.
              // Queue heartbeats only count against the time limit.
              if (classified.kind === "handshake" && ++bufferedHandshakes > CODEX_SSE_BOOTSTRAP_MAX_EVENTS) {
                release = true;
                break;
              }
              if (Date.now() - holdStartedAt > CODEX_SSE_BOOTSTRAP_MAX_WAIT_MS) {
                release = true;
                break;
              }
              continue;
            }
            release = true; // first output or a non-overload terminal failure
            released = true;
            if (classified.kind === "output") sawOutput = true;
            break;
          }
          if (release) break;
          continue;
        }
        const lowerText = text.toLowerCase();
        const accountHit = CODEX_SSE_ACCOUNT_FALLBACK_PATTERNS.find(p => lowerText.includes(p));
        if (accountHit) { matched = accountHit; accountFallback = true; break; }
        const retryHit = CODEX_SSE_RETRY_PATTERNS.find(p => lowerText.includes(p));
        if (retryHit) { matched = retryHit; break; }
        if (CODEX_SSE_USER_OUTPUT_PATTERNS.some(p => lowerText.includes(p))) break;
      }
    } catch (e) {
      if (e instanceof ResponsesJsonIdleTimeoutError) {
        reader.releaseLock();
        return { timeoutError: e };
      }
      dbg("CODEX", `peek read error: ${e.message}`);
    }

    if (matched) {
      try { await reader.cancel(); } catch { /* noop */ }
      try { reader.releaseLock(); } catch { /* noop */ }
      return { matched, message: message || extractSseErrorMessage(text, matched), accountFallback, startupOverload, replacementBody: null };
    }

    reader.releaseLock();

    // Re-assemble stream: prefix chunks + remaining upstream body
    const upstream = response.body;
    let upstreamReader = null;
    const replacementBody = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        upstreamReader = upstream.getReader();
      },
      async pull(controller) {
        try {
          const { done, value } = await upstreamReader.read();
          if (done) { controller.close(); return; }
          controller.enqueue(value);
        } catch (e) { controller.error(e); }
      },
      cancel(reason) {
        return upstreamReader?.cancel(reason);
      },
    });
    return { matched: null, message: null, accountFallback: false, startupOverload: false, replacementBody };
  }

  // Parse Codex usage_limit_reached to extract precise resetsAtMs; fallback to default otherwise
  parseError(response, bodyText) {
    if (response.status === 429 && bodyText) {
      try {
        const json = JSON.parse(bodyText);
        const err = json?.error;
        if (err?.type === "usage_limit_reached") {
          const now = Date.now();
          let resetsAtMs = null;
          if (typeof err.resets_at === "number" && err.resets_at > 0) {
            const ms = err.resets_at * 1000;
            if (ms > now) resetsAtMs = ms;
          }
          if (!resetsAtMs && typeof err.resets_in_seconds === "number" && err.resets_in_seconds > 0) {
            resetsAtMs = now + err.resets_in_seconds * 1000;
          }
          if (resetsAtMs) {
            return { status: 429, message: err.message || bodyText, resetsAtMs };
          }
        }
      } catch { /* fall through to default */ }
    }
    return super.parseError(response, bodyText);
  }

  /**
   * Transform request before sending - inject default instructions if missing.
   * Image fetching is handled separately in prefetchImages() so this stays sync.
   */
  transformRequest(model, body, stream, credentials) {
    this._isCompact = !!body._compact;
    delete body._compact;
    // Resolve conversation-stable session_id (priority: body → assistant-text → workspace → machine)
    this._currentSessionId = resolveCacheSessionId(body, credentials);
    // Convert string input to array format (Codex API requires input as array)
    const normalized = normalizeResponsesInput(body.input);
    if (normalized) {
      const scope = body[REASONING_SCOPE] || reasoningScope({ model, body, credentials });
      body.input = prepareReasoningInput(normalized, scope, body);
    }
    if (body.reasoning && typeof body.reasoning === "object") {
      delete body.reasoning.encrypted_content;
      delete body.reasoning.signature;
      delete body.reasoning.thoughtSignature;
    }
    const upstreamModel = getModelUpstreamId("cx", body.model || model);
    // Register hosted search before choosing transport; Lite cannot execute it.
    const autoWebSearch = body._autoCodexWebSearch === true;
    delete body._autoCodexWebSearch;
    if (autoWebSearch && !body.tools?.some?.(tool => tool?.type === "web_search")) {
      body.tools = [...(Array.isArray(body.tools) ? body.tools : []), { type: "web_search" }];
    }
    // Hosted search cannot run from a Lite input prefix. When switching to
    // regular Responses, move all prefixed tools without duplicating definitions.
    let convertedLitePrefix = false;
    if (isCodexResponsesLiteModel(upstreamModel) && Array.isArray(body.input)
      && (body.tools?.some?.(tool => tool?.type === "web_search")
        || body.input.some(item => item?.type === "additional_tools" && item.tools?.some?.(tool => tool?.type === "web_search")))) {
      const tools = Array.isArray(body.tools) ? [...body.tools] : [];
      const seen = new Set(tools.map(tool => `${tool?.type}:${tool?.name || tool?.function?.name || ""}`));
      for (const item of body.input) {
        if (item?.type !== "additional_tools" || !Array.isArray(item.tools)) continue;
        for (const tool of item.tools) {
          const name = `${tool?.type}:${tool?.name || tool?.function?.name || ""}`;
          if (!seen.has(name)) { tools.push(tool); seen.add(name); }
        }
      }
      body.tools = tools;
      convertedLitePrefix = body.input.some(item => item?.type === "additional_tools");
      body.input = body.input.filter(item => item?.type !== "additional_tools");
    }
    const responsesLite = isCodexResponsesLiteModel(upstreamModel)
      && !body.tools?.some?.(tool => tool?.type === "web_search");

    // Ensure input is present and non-empty (Codex API rejects empty input)
    if (!body.input || (Array.isArray(body.input) && body.input.length === 0)) {
      body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "..." }] }];
    }

    // Keep system prompts in body.input as role=developer so they stay in the cacheable prefix
    convertSystemToDeveloperRole(body);
    // Strip server-generated item IDs (rs_/fc_/resp_/msg_) — Codex /responses can't resolve when store=false
    stripStoredItemReferences(body, responsesLite);
    // Flatten function tools + drop unsupported types
    normalizeCodexTools(body);

    // Ensure streaming is enabled (Codex API requires it)
    body.stream = true;

    // If no instructions provided, inject default Codex instructions
    if (!responsesLite && !convertedLitePrefix && (!body.instructions || body.instructions.trim() === "")) {
      body.instructions = CODEX_DEFAULT_INSTRUCTIONS;
    }

    // Ensure store is false (Codex requirement)
    body.store = false;

    // Inject prompt_cache_key for stable Codex prompt caching
    if (!body.prompt_cache_key && this._currentSessionId) {
      body.prompt_cache_key = this._currentSessionId;
    }

    // Map virtual Codex review models to the upstream Codex model before suffix parsing.
    body.model = upstreamModel;

    if (responsesLite) {
      // Codex 0.155 carries tools and instructions as input prefix items.
      const input = Array.isArray(body.input) ? body.input : [body.input];
      const hasLitePrefix = input.some((item) => item?.type === "additional_tools");
      if (!hasLitePrefix) {
        const instructions = typeof body.instructions === "string" && body.instructions.trim()
          ? body.instructions : CODEX_DEFAULT_INSTRUCTIONS;
        const prefix = [{ type: "additional_tools", role: "developer", tools: Array.isArray(body.tools) ? body.tools : [] }];
        if (instructions) {
          prefix.push({ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] });
        }
        input.unshift(...prefix);
      }
      body.input = input;
      body.instructions = "";
      body.tools = null;
      body.tool_choice ||= "auto";
      body.parallel_tool_calls = false;
    } else {
      delete body.parallel_tool_calls;
    }

    // Extract thinking level from model name suffix
    // e.g., gpt-5.3-codex-high → high, gpt-5.3-codex → medium (default)
    const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
    let modelEffort = null;
    for (const level of effortLevels) {
      if (body.model.endsWith(`-${level}`)) {
        modelEffort = level;
        // Strip suffix from model name for actual API call
        body.model = body.model.replace(`-${level}`, '');
        break;
      }
    }

    // Priority: explicit reasoning.effort > reasoning_effort param > model suffix > default (medium)
    if (!body.reasoning) {
      const effort = normalizeReasoningEffort(body.model, body.reasoning_effort || modelEffort || (responsesLite ? 'medium' : 'low'));
      body.reasoning = responsesLite ? { effort } : { effort, summary: "auto" };
    } else {
      body.reasoning.effort = normalizeReasoningEffort(body.model, body.reasoning.effort);
      if (!responsesLite && !body.reasoning.summary) body.reasoning.summary = "auto";
    }
    if (responsesLite) body.reasoning.context = "all_turns";
    delete body.reasoning_effort;

    // Include reasoning encrypted content (required by Codex backend for reasoning models)
    if (body.reasoning && body.reasoning.effort && body.reasoning.effort !== 'none') {
      const include = Array.isArray(body.include) ? body.include : [];
      body.include = include.includes(ENCRYPTED_REASONING) ? include : [...include, ENCRYPTED_REASONING];
    }

    // Remove unsupported parameters for Codex API
    delete body.temperature;
    delete body.top_p;
    delete body.frequency_penalty;
    delete body.presence_penalty;
    delete body.logprobs;
    delete body.top_logprobs;
    delete body.n;
    delete body.seed;
    delete body.max_tokens;
    delete body.max_completion_tokens;
    delete body.max_output_tokens; // Responses API clients send this but Codex rejects it
    delete body.user; // Cursor sends this but Codex doesn't support it
    delete body.prompt_cache_retention; // Cursor sends this but Codex doesn't support it
    delete body.metadata; // Cursor sends this but Codex doesn't support it
    delete body.stream_options; // Cursor sends this but Codex doesn't support it
    delete body.safety_identifier; // Droid CLI sends this but Codex doesn't support it
    delete body.previous_response_id; // store=false → backend can't resolve previous resp; avoid 404

    if (body.service_tier === "fast") body.service_tier = "priority";
    if (body.service_tier && body.service_tier !== "priority") delete body.service_tier;

    // Final allowlist filter — strip any unknown field that could trigger upstream "routing_unsupported"
    for (const k of Object.keys(body)) {
      if (!RESPONSES_API_ALLOWLIST.has(k)) delete body[k];
    }

    return body;
  }
}
