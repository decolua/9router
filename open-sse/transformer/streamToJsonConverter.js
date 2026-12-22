/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */

import { readResponsesJsonChunk } from "../utils/responsesJsonIdleTimeout.js";
import { RESPONSES_EVENT, RESPONSES_STATUS } from "../translator/schema/index.js";

export class ResponsesStreamTerminalError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "ResponsesStreamTerminalError";
    this.reason = reason;
  }
}

/**
 * Process a single SSE message and update state accordingly.
 */
function processSSEMessage(msg, state) {
  if (state.status || !msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataMatch = msg.match(/^data:\s*(.+)$/m);
  if (!dataMatch) return;
  const dataStr = dataMatch[1].trim();
  if (dataStr === "[DONE]") return;

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }

  const eventType = eventMatch?.[1].trim() || parsed?.type;
  if (eventType === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
  } else if (eventType === RESPONSES_EVENT.OUTPUT_ITEM_DONE) {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (eventType === RESPONSES_EVENT.FAILED || eventType === "error") {
    state.status = RESPONSES_STATUS.FAILED;
    state.error = parsed.response?.error || parsed.error || parsed;
  } else if ([RESPONSES_EVENT.COMPLETED, RESPONSES_EVENT.INCOMPLETE, "response.done"].includes(eventType)) {
    const response = parsed.response;
    // A legacy response.done can carry an explicit outcome in its payload.
    const status = eventType === RESPONSES_EVENT.INCOMPLETE
      ? RESPONSES_STATUS.INCOMPLETE : response?.status || RESPONSES_STATUS.COMPLETED;
    if (!Object.values(RESPONSES_STATUS).includes(status)) return;
    state.status = status;
    state.responseId = response?.id || state.responseId;
    state.created = response?.created_at || state.created;
    state.error = response?.error;
    state.incompleteDetails = response?.incomplete_details;
    state.output = response?.output;
    if (response?.usage) state.usage = { ...state.usage, ...response.usage };
  }
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Convert Responses API SSE stream to single JSON response
 * @param {ReadableStream} stream - SSE stream from provider
 * @param {function(string): void} [onRawText] - Optional callback receiving decoded raw SSE chunks
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream, onRawText = null) {
  if (!stream || typeof stream.getReader !== "function") {
    throw new ResponsesStreamTerminalError("missing_terminal", "Upstream Responses stream has no readable body");
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: null,
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  try {
    while (true) {
      const { done, value } = await readResponsesJsonChunk(reader);
      if (done) break;

      const decoded = decoder.decode(value, { stream: true });
      if (onRawText) {
        try { onRawText(decoded); } catch { /* logging must never break conversion */ }
      }
      buffer += decoded;
      const messages = buffer.split(/\r?\n\r?\n/);
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
      }
    }

    buffer += decoder.decode();
    // Flush remaining buffer (last event may not end with \n\n)
    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } finally {
    reader.releaseLock();
  }

  if (state.status === RESPONSES_STATUS.FAILED) {
    const message = typeof state.error?.message === "string" && state.error.message;
    throw new ResponsesStreamTerminalError(RESPONSES_STATUS.FAILED, message || "Upstream Responses stream failed");
  }
  if (!state.status) {
    throw new ResponsesStreamTerminalError("missing_terminal", "Upstream Responses stream ended before a terminal event");
  }

  // Build output array from accumulated items (ordered by index)
  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  return {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status,
    ...(state.status === RESPONSES_STATUS.INCOMPLETE ? { incomplete_details: state.incompleteDetails ?? null } : {}),
    output: Array.isArray(state.output) && state.output.length > 0 ? state.output : output,
    usage: state.usage
  };
}
