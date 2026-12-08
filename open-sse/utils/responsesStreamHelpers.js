// Helpers for OpenAI Responses API streaming termination + event framing
import { FORMATS } from "../translator/formats.js";
import { formatSSE } from "./streamHelpers.js";

// Responses API events that signal the stream has reached a terminal state
const OPENAI_RESPONSES_TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.done",
  "response.failed",
  "error"
]);

export function getOpenAIResponsesEventName(eventName, chunk) {
  if (eventName) return eventName;
  if (chunk && typeof chunk.type === "string") return chunk.type;
  return null;
}

export function isOpenAIResponsesTerminalEvent(eventName, chunk) {
  const type = getOpenAIResponsesEventName(eventName, chunk);
  if (OPENAI_RESPONSES_TERMINAL_EVENTS.has(type)) return true;
  const status = chunk?.response?.status;
  return status === "completed" || status === "failed";
}

const sharedEncoder = new TextEncoder();

// Encoded response.failed + [DONE] payload for aborted/stalled Responses passthrough streams
export function buildAbortedResponsesTerminalBytes() {
  return sharedEncoder.encode(`${formatIncompleteOpenAIResponsesStreamFailure()}data: [DONE]\n\n`);
}

// Synthesize a response.failed event for streams that close without a terminal event
export function formatIncompleteOpenAIResponsesStreamFailure() {
  return formatSSE({
    event: "response.failed",
    data: {
      type: "response.failed",
      response: {
        id: `resp_${Date.now()}`,
        status: "failed",
        error: {
          type: "stream_error",
          code: "stream_disconnected",
          message: "stream closed before response.completed"
        }
      }
    }
  }, FORMATS.OPENAI_RESPONSES);
}

// OpenAI answers a Responses request that it cannot serve (no credits, quota,
// bad key) with HTTP 200 and an `error` / `response.failed` event right after
// `response.created`. Left alone, that reads as a successful call, so neither
// key rotation nor combo fallback runs and the message reaches the client as
// assistant text. Convert an account-scoped failure into the HTTP error it
// stands for before any byte is released. Request-scoped failures (context too
// long, bad parameter) stay in-stream: another key would fail the same way.
const RESPONSES_LIFECYCLE_EVENTS = new Set(["response.created", "response.in_progress", "response.queued"]);
const RESPONSES_FAILURE_PEEK_MAX_BYTES = 256 * 1024;
// Failures arrive right after the lifecycle events; a model that is still thinking
// past this point is healthy, so stop holding its stream back.
const RESPONSES_FAILURE_PEEK_TIMEOUT_MS = 5000;
const PEEK_TIMED_OUT = Symbol("peek-timed-out");
// Headers that describe the SSE body and must not travel with the JSON error body.
const BODY_HEADERS = new Set(["content-type", "content-length", "content-encoding", "transfer-encoding"]);

const RESPONSES_FAILURE_STATUS_RULES = [
  { status: 429, pattern: /quota|credit|rate[ _-]?limit|billing|too many requests|usage[ _-]?limit/ },
  { status: 401, pattern: /invalid[ _-]?api[ _-]?key|incorrect api key|authentication|unauthorized/ },
  { status: 503, pattern: /server[ _-]?error|overloaded|capacity|service[ _-]?unavailable/ },
];

/**
 * Map an in-stream Responses failure to the HTTP status it stands for.
 * @returns {number|null} 429/401/503 for account-scoped failures, null when the
 *   failure belongs to the request and should stay in-stream.
 */
export function statusFromResponsesError(error) {
  const text = typeof error === "string"
    ? error
    : [error?.code, error?.type, error?.message].filter(Boolean).join(" ");
  const lower = text.toLowerCase();
  if (!lower) return null;
  return RESPONSES_FAILURE_STATUS_RULES.find(({ pattern }) => pattern.test(lower))?.status ?? null;
}

function parseResponsesEvent(block) {
  let name = null;
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return { name, data: null };
  try { return { name, data: JSON.parse(dataLines.join("\n")) }; } catch { return { name, data: null }; }
}

function responsesFailureBody(type, data) {
  if (type !== "error" && type !== "response.failed") return null;
  return data?.error || data?.response?.error || data || { message: "Upstream stream failed" };
}

/**
 * @param {Response} response upstream Responses-wire response (already ok)
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Response>} the same stream (replayed) or a JSON error response
 */
export async function failOnResponsesStreamError(response, { timeoutMs = RESPONSES_FAILURE_PEEK_TIMEOUT_MS } = {}) {
  const contentType = response?.headers?.get?.("content-type") || "";
  if (!response?.body || !contentType.includes("text/event-stream")) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const buffered = [];
  let text = "";
  let size = 0;
  let failure = null;
  let readError = null;
  // A read still in flight when the peek times out is handed to the replay, so no chunk is lost.
  let pendingRead = null;
  const nextRead = () => {
    const read = pendingRead || reader.read();
    pendingRead = null;
    return read;
  };

  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(PEEK_TIMED_OUT), timeoutMs); });

  try {
    peek: while (size < RESPONSES_FAILURE_PEEK_MAX_BYTES) {
      const read = nextRead();
      const result = await Promise.race([read, timedOut]);
      if (result === PEEK_TIMED_OUT) { pendingRead = read; break; }
      const { done, value } = result;
      if (done) break;
      buffered.push(value);
      size += value.byteLength;
      text += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let sep;
      while ((sep = text.indexOf("\n\n")) !== -1) {
        const block = text.slice(0, sep);
        text = text.slice(sep + 2);
        const { name, data } = parseResponsesEvent(block);
        const type = name || data?.type;
        if (!type || RESPONSES_LIFECYCLE_EVENTS.has(type)) continue;
        failure = responsesFailureBody(type, data);
        break peek;
      }
    }
  } catch (error) {
    // Replay what was read, then deliver the same error the stream handler would have seen.
    readError = error;
  } finally {
    clearTimeout(timer);
  }

  const status = failure ? statusFromResponsesError(failure) : null;
  if (status) {
    reader.cancel().catch(() => {});
    const message = failure.message || (typeof failure === "string" ? failure : JSON.stringify(failure));
    const headers = new Headers();
    response.headers.forEach((value, key) => { if (!BODY_HEADERS.has(key.toLowerCase())) headers.set(key, value); });
    headers.set("Content-Type", "application/json");
    return new Response(
      JSON.stringify({ error: { message, type: failure.type || null, code: failure.code || null } }),
      { status, headers }
    );
  }

  const replay = new ReadableStream({
    async pull(controller) {
      if (buffered.length) { controller.enqueue(buffered.shift()); return; }
      if (readError) { controller.error(readError); return; }
      try {
        const { done, value } = await nextRead();
        if (done) controller.close(); else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(replay, { status: response.status, statusText: response.statusText, headers: response.headers });
}
