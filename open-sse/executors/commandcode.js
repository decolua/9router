import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { buildCommandCodeHeaders } from "../shared/commandCodeHeaders.js";
import { commandCodeToOpenAIResponse } from "../translator/response/commandcode-to-openai.js";
import { SSE_DONE } from "../utils/sseConstants.js";

// When params.system is blank, upstream injects the Command Code CLI's own agent
// prompt (~7.5k tokens, plus config.workingDir/date/OS) into the conversation.
// Any non-blank value suppresses it; whitespace is not enough (Kimi answers 400).
export const NEUTRAL_SYSTEM_PROMPT = ".";

function isBlankSystem(system) {
  if (Array.isArray(system)) return !system.some((block) => !isBlankSystem(block?.text ?? block));
  return typeof system !== "string" || !system.trim();
}

/**
 * CommandCodeExecutor — talks to https://api.commandcode.ai/v1/generate
 *
 * Auth: Bearer <user_xxx> API key (stored as the connection's apiKey).
 * Sends the official CLI's header set (shared/commandCodeHeaders.js); `x-session-id`
 * matches the body's conversation-stable threadId.
 *
 * Upstream returns AI SDK v5 NDJSON (one JSON event per line, no `data:` prefix).
 * We translate each event to an OpenAI chat.completion.chunk and emit it as SSE so
 * both the streaming and non-streaming (forced SSE → JSON) downstream handlers in
 * 9router can consume it without further format translation.
 */
export class CommandCodeExecutor extends BaseExecutor {
  constructor() {
    super("commandcode", PROVIDERS.commandcode);
  }

  transformRequest(model, body, stream, credentials) {
    if (!body || typeof body !== "object") return body || {};
    if (body.params) {
      body.params.stream = true;
      if (isBlankSystem(body.params.system)) body.params.system = NEUTRAL_SYSTEM_PROMPT;
    } else {
      body.stream = true;
    }
    return body;
  }

  buildHeaders(credentials, stream = true, url, model, transformedBody) {
    return buildCommandCodeHeaders({
      apiKey: credentials?.apiKey || credentials?.accessToken,
      sessionId: transformedBody?.threadId,
      accept: stream ? "text/event-stream" : null,
    });
  }

  async execute(opts) {
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const result = await super.execute(opts);
      if (!result?.response?.ok || !result.response.body) return result;

      const wrappedResponse = await inspectAndWrapCommandCodeResponse(result.response, opts.model);
      if (!wrappedResponse.ok && attempt < maxRetries) {
        const isRetryableStatus = wrappedResponse.status === 502 || wrappedResponse.status === 503 || wrappedResponse.status === 504;
        if (isRetryableStatus) {
          opts.log?.debug?.("RETRY", `CommandCode upstream returned status ${wrappedResponse.status}, retrying ${attempt + 1}/${maxRetries}...`);
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
      }

      result.response = wrappedResponse;
      return result;
    }
  }

  parseError(response, bodyText) {
    let parsed = null;
    try {
      parsed = JSON.parse(bodyText || "{}");
    } catch {
      parsed = null;
    }
    const errObj = parsed?.error || parsed;
    const msg = errObj?.message || parsed?.message || bodyText || response.statusText;
    const status = Number(errObj?.code || errObj?.statusCode || response.status) || response.status;
    return {
      status,
      message: msg || `CommandCode upstream error: ${response.status}`,
    };
  }
}

export function parseCommandCodeError(event) {
  if (!event || typeof event !== "object") {
    return {
      statusCode: 503,
      message: "CommandCode upstream error",
      type: "server_error",
    };
  }

  const errVal = event.error ?? event.message ?? "unknown";
  let message = "";
  let statusCode = null;
  let type = "server_error";

  if (typeof errVal === "object" && errVal !== null) {
    message = errVal.message || errVal.error || JSON.stringify(errVal);
    if (errVal.statusCode && Number.isInteger(Number(errVal.statusCode))) {
      statusCode = Number(errVal.statusCode);
    } else if (errVal.status && Number.isInteger(Number(errVal.status))) {
      statusCode = Number(errVal.status);
    }
    if (errVal.type) type = errVal.type;
  } else if (typeof errVal === "string") {
    message = errVal;
  } else {
    message = JSON.stringify(errVal);
  }

  if (event.statusCode && Number.isInteger(Number(event.statusCode))) {
    statusCode = Number(event.statusCode);
  }

  if (!statusCode || statusCode < 400 || statusCode > 599) {
    const lower = message.toLowerCase();
    if (lower.includes("rate limit") || lower.includes("too many requests")) {
      statusCode = 429;
      type = "rate_limit_error";
    } else if (lower.includes("unauthorized") || lower.includes("invalid api key") || lower.includes("authentication")) {
      statusCode = 401;
      type = "authentication_error";
    } else if (lower.includes("payment required") || lower.includes("billing")) {
      statusCode = 402;
      type = "billing_error";
    } else if (lower.includes("quota") || lower.includes("forbidden") || lower.includes("permission")) {
      statusCode = 403;
      type = "permission_error";
    } else if (lower.includes("not found")) {
      statusCode = 404;
      type = "invalid_request_error";
    } else if (lower.includes("unavailable") || lower.includes("overloaded") || lower.includes("server error")) {
      statusCode = 503;
      type = "server_error";
    } else {
      statusCode = 503;
    }
  }

  return { statusCode, message, type };
}

// Same verdict as the official CLI: a stream without a `finish` event is a
// truncated response (retryable 502), never a successful empty one.
const TRUNCATED_STREAM_MESSAGE = "Stream ended unexpectedly before completion (no finish event)";

const truncatedStreamEvent = (message = TRUNCATED_STREAM_MESSAGE) => ({
  type: "error",
  error: { message, statusCode: 502 },
});

const OUTPUT_EVENT_TYPES = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-start",
  "tool-call",
  "finish",
  "finish-step",
]);

export async function inspectAndWrapCommandCodeResponse(originalResponse, model) {
  const reader = originalResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const rawChunks = [];
  let detectedError = null;
  let sawOutput = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        const trimmed = buffer.trim();
        if (trimmed) {
          try {
            const jsonStr = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
            const parsed = JSON.parse(jsonStr);
            if (parsed?.type === "error") {
              detectedError = parsed;
            } else if (OUTPUT_EVENT_TYPES.has(parsed?.type)) {
              sawOutput = true;
            }
          } catch {
            /* ignore */
          }
        }
        // Closed before producing anything: nothing reached the client yet, so
        // report a real error that retry / account fallback can act on.
        if (!detectedError && !sawOutput) detectedError = truncatedStreamEvent();
        break;
      }

      rawChunks.push(value);
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      let stopLoop = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const jsonStr = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
        if (!jsonStr || jsonStr === "[DONE]") {
          stopLoop = true;
          break;
        }

        let event;
        try {
          event = JSON.parse(jsonStr);
        } catch {
          continue;
        }

        if (event?.type === "error") {
          detectedError = event;
          stopLoop = true;
          break;
        }

        if (event?.type === "abort") {
          detectedError = truncatedStreamEvent("upstream aborted the stream");
          stopLoop = true;
          break;
        }

        if (OUTPUT_EVENT_TYPES.has(event?.type)) {
          sawOutput = true;
          stopLoop = true;
          break;
        }
      }

      if (stopLoop) break;
    }
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    // The body is already consumed and errored, so it cannot be handed on as a 200.
    detectedError = truncatedStreamEvent(`Stream connection failed: ${err?.message || err}`);
  }

  if (detectedError) {
    try { await reader.cancel(); } catch { /* ignore */ }
    const { statusCode, message, type } = parseCommandCodeError(detectedError);
    return new Response(
      JSON.stringify({
        error: {
          message: `[CommandCode error: ${message}]`,
          type,
          code: statusCode,
        },
      }),
      {
        status: statusCode,
        statusText: statusCode === 503 ? "Service Unavailable" : (statusCode === 429 ? "Too Many Requests" : "Bad Gateway"),
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  }

  const combinedStream = createRawReplayedStream(rawChunks, reader);
  return wrapNdjsonAsOpenAISse(combinedStream, model, originalResponse);
}

function createRawReplayedStream(rawChunks, reader) {
  let chunkIndex = 0;

  return new ReadableStream({
    async pull(controller) {
      if (chunkIndex < rawChunks.length) {
        controller.enqueue(rawChunks[chunkIndex++]);
        return;
      }

      try {
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        /* ignore */
      }
    },
  });
}

function wrapNdjsonAsOpenAISse(streamBody, model, originalResponse = null) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const state = { model };

  const emitChunks = (chunks, controller) => {
    if (!chunks) return;
    const list = Array.isArray(chunks) ? chunks : [chunks];
    for (const c of list) {
      if (c == null) continue;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
    }
  };

  const transform = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        emitChunks(commandCodeToOpenAIResponse(trimmed, state), controller);
      }
    },
    flush(controller) {
      const trimmed = buffer.trim();
      if (trimmed) {
        emitChunks(commandCodeToOpenAIResponse(trimmed, state), controller);
      }
      // Part of the answer is already out: error the stream so the client gets an
      // error frame instead of a silently cut reply.
      if (!state.finishSeen) throw new Error(`[CommandCode error: ${TRUNCATED_STREAM_MESSAGE}]`);
      controller.enqueue(encoder.encode(SSE_DONE));
    },
  });

  const newBody = streamBody.pipeThrough(transform);
  return new Response(newBody, {
    status: originalResponse?.status || 200,
    statusText: originalResponse?.statusText || "OK",
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      ...(originalResponse?.headers ? Object.fromEntries(originalResponse.headers.entries()) : {}),
      "content-type": "text/event-stream",
    },
  });
}

export default CommandCodeExecutor;
