import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";

function streamFromChunks(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sseResponse(...chunks) {
  return new Response(streamFromChunks(chunks), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseFrame(event, data, eol = "\n") {
  return `event: ${event}${eol}data: ${JSON.stringify(data)}${eol}${eol}`;
}

const created = sseFrame("response.created", { type: "response.created", response: { id: "resp_1" } });
const inProgress = sseFrame("response.in_progress", { type: "response.in_progress", response: { id: "resp_1" } });
const outputAdded = sseFrame("response.output_item.added", {
  type: "response.output_item.added",
  item: { id: "msg_1", type: "message", role: "assistant", content: [] },
  output_index: 0,
});
const completed = sseFrame("response.completed", { type: "response.completed", response: { id: "resp_1", output: [] } });
const overload = sseFrame("error", {
  type: "error",
  error: { type: "service_unavailable_error", code: "server_is_overloaded", message: "Our servers are currently overloaded. Please try again later." },
});
const rateLimited = sseFrame("error", {
  type: "error",
  error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit reached for this model." },
});
const invalid = sseFrame("error", {
  type: "error",
  error: { type: "invalid_request_error", code: "invalid_value", message: "Invalid input." },
});
const failedOverload = sseFrame("response.failed", {
  type: "response.failed",
  response: { error: { type: "service_unavailable_error", code: "server_is_overloaded", message: "Overloaded" } },
});

const ARGS = { body: { input: "hi" }, stream: true, credentials: {} };
const SINGLE_ACCOUNT_ARGS = { ...ARGS, credentials: { availableAccountCount: 1 } };

function mockUpstream(response) {
  return vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValueOnce({ response });
}

// Streams one chunk per read and moves the fake clock to the chunk's offset first, so a test can
// replay a Codex queue wait. highWaterMark 0 keeps the stream from pulling ahead of the reader.
function timedSseResponse(timeline) {
  const encoder = new TextEncoder();
  const t0 = Date.now();
  let i = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (i >= timeline.length) { controller.close(); return; }
      const [offsetMs, chunk] = timeline[i++];
      vi.setSystemTime(t0 + offsetMs);
      controller.enqueue(encoder.encode(chunk));
    },
  }, { highWaterMark: 0 }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Codex SSE bootstrap buffering", () => {
  it("returns 503 after one attempt when overload precedes any output", async () => {
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 3, delayMs: 0 } } };
    const base = mockUpstream(sseResponse(created + inProgress, overload));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("fails over when the overload follows response.created", async () => {
    const executor = new CodexExecutor();
    const base = mockUpstream(sseResponse(created, inProgress, overload));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  // Wire order captured from chatgpt.com/backend-api/codex/responses on 2026-12-10: Codex sends a
  // response.metadata event before the in-stream overload. Committing the stream on it handed
  // clients an empty 200 instead of failing over.
  it("fails over when the overload follows response.metadata", async () => {
    const executor = new CodexExecutor();
    const metadata = sseFrame("response.metadata", {
      type: "response.metadata",
      sequence_number: 2,
      response_id: "resp_1",
      metadata: { openai_chatgpt_moderation_metadata: { prompt: {}, generation: {}, tool_call: {}, tool_response: {} } },
    });
    const base = mockUpstream(sseResponse(created, inProgress, metadata, overload, failedOverload));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  // Wire order captured on 2026-12-11 when Codex queued the request for ~30s: SSE keep-alive comments,
  // then a `keepalive` data event, then response.metadata and the in-stream overload. Treating the
  // keepalive event as output committed an empty 200 after the wait.
  it("fails over when keep-alive comments and a keepalive event precede the overload", async () => {
    const executor = new CodexExecutor();
    const keepAliveComment = ": keep-alive\n\n";
    const keepaliveEvent = sseFrame("keepalive", { type: "keepalive", sequence_number: 2 });
    const metadata = sseFrame("response.metadata", {
      type: "response.metadata",
      sequence_number: 3,
      response_id: "resp_1",
      metadata: { openai_chatgpt_moderation_metadata: { prompt: {}, generation: {}, tool_call: {}, tool_response: {} } },
    });
    const base = mockUpstream(sseResponse(
      created, inProgress,
      keepAliveComment, keepAliveComment, keepAliveComment, keepAliveComment, keepAliveComment,
      keepaliveEvent, metadata, overload, failedOverload,
    ));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  // A long Codex queue sends a keep-alive comment about every 6s plus `keepalive` events. On
  // 2026-12-12 a ~79s wait used up the 16-frame limit with them, the stream was released and the
  // overload reached the client as an empty 200. Heartbeats must not count toward that limit.
  it("fails over after a long queue wait of keep-alive heartbeats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const executor = new CodexExecutor();
    const heartbeats = [];
    for (let i = 0; i < 25; i++) {
      heartbeats.push(": keep-alive\n\n");
      if (i % 5 === 4) heartbeats.push(sseFrame("keepalive", { type: "keepalive", sequence_number: 2 + i }));
    }
    const metadata = sseFrame("response.metadata", { type: "response.metadata", response_id: "resp_1", metadata: {} });
    const base = mockUpstream(timedSseResponse([
      [0, created], [0, inProgress],
      ...heartbeats.map((frame, i) => [(i + 1) * 5000, frame]),
      [151000, metadata], [151000, overload], [151000, failedOverload],
    ]));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("releases a held stream untouched once the queue wait passes the time limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const executor = new CodexExecutor();
    const halfHour = 30 * 60 * 1000;
    mockUpstream(timedSseResponse([
      [0, created], [5000, ": keep-alive\n\n"], [halfHour, ": keep-alive\n\n"], [halfHour, overload],
    ]));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("response.created");
    expect(body).toContain("server_is_overloaded");
  });

  it("recognizes an overload that shares a chunk with response.created", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created + overload));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("recognizes a response.failed overload with nested response.error", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created, failedOverload));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("rotates accounts on a startup rate-limit rejection", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created, rateLimited));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("keeps a non-overload terminal failure in the stream after the handshake", async () => {
    const executor = new CodexExecutor();
    const base = mockUpstream(sseResponse(created + inProgress, invalid));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("response.created");
    expect(body).toContain("invalid_value");
    expect(body.indexOf("response.created")).toBeLessThan(body.indexOf("invalid_value"));
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("releases the buffered handshake in wire order at the first output event", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created, inProgress + outputAdded, completed));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body.indexOf("response.created")).toBeGreaterThanOrEqual(0);
    expect(body.indexOf("response.in_progress")).toBeGreaterThan(body.indexOf("response.created"));
    expect(body.indexOf("response.output_item.added")).toBeGreaterThan(body.indexOf("response.in_progress"));
    expect(body.indexOf("response.completed")).toBeGreaterThan(body.indexOf("response.output_item.added"));
  });

  it("stops probing at the buffer limit and forwards a later overload in-stream", async () => {
    const executor = new CodexExecutor();
    const handshakes = Array.from({ length: 17 }, (_, i) => sseFrame("response.in_progress", {
      type: "response.in_progress",
      response: { id: `resp_${i}` },
    })).join("");
    mockUpstream(sseResponse(handshakes + overload));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("server_is_overloaded");
  });

  // #6031: a 200 stream that ends after only handshake events carries no output; forwarding it
  // counted as success (IN 0 / OUT 0) and never failed over to the next account.
  it("fails over when the stream ends after only handshake events", async () => {
    const executor = new CodexExecutor();
    const base = mockUpstream(sseResponse(created));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("fails over when the stream ends with no events at all", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse());

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("fails over when the stream ends after only keep-alive comments", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(": keep-alive\n\n", ": keep-alive\n\n"));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("fails over on a pre-output terminal error with capacity-like text", async () => {
    const executor = new CodexExecutor();
    const capacityFailed = sseFrame("response.failed", {
      type: "response.failed",
      response: { error: { message: "Service is temporarily unavailable, please try again later." } },
    });
    mockUpstream(sseResponse(created, capacityFailed));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("fails over on a pre-output terminal error with no code and no message", async () => {
    const executor = new CodexExecutor();
    const bareFailed = sseFrame("response.failed", { type: "response.failed", response: {} });
    mockUpstream(sseResponse(created, bareFailed));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("fails over on a bare error event with no code and no message", async () => {
    const executor = new CodexExecutor();
    const bareError = sseFrame("error", { type: "error" });
    mockUpstream(sseResponse(created, bareError));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("keeps a coded bad-request terminal failure in the stream", async () => {
    const executor = new CodexExecutor();
    const badRequest = sseFrame("response.failed", {
      type: "response.failed",
      response: { error: { type: "invalid_request_error", code: "invalid_value", message: "Invalid input." } },
    });
    mockUpstream(sseResponse(created, inProgress, badRequest));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("invalid_value");
  });

  it("still forwards a normal stream that ends after output", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created, inProgress + outputAdded, completed));

    const { response } = await executor.execute(ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("response.output_item.added");
  });

  it("handles a keepalive and CRLF frames split across network chunks", async () => {
    const executor = new CodexExecutor();
    const full = `: keepalive\r\n\r\n${sseFrame("response.created", { type: "response.created" }, "\r\n")}${sseFrame("error", {
      type: "error",
      error: { type: "service_unavailable_error", code: "server_is_overloaded", message: "Overloaded" },
    }, "\r\n")}`;
    const crIndex = full.indexOf("\r") + 1; // split the CRLF pair across chunks
    mockUpstream(sseResponse(full.slice(0, crIndex), full.slice(crIndex, crIndex + 32), full.slice(crIndex + 32)));

    const { response } = await executor.execute(ARGS);

    expect(response.status).toBe(503);
  });

  it("leaves a JSON body untouched (non-SSE endpoint)", async () => {
    const executor = new CodexExecutor();
    const response = new Response('{"ok":true}', {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const peek = await executor._peekSseTransientError(response);

    expect(peek.matched).toBeNull();
    expect(peek.startupOverload).toBe(false);
    await expect(new Response(peek.replacementBody).text()).resolves.toBe('{"ok":true}');
  });

  it("still reports capacity errors as account fallback", async () => {
    const executor = new CodexExecutor();
    const capacity = sseFrame("error", {
      type: "error",
      error: { message: "Selected model is at capacity. Please try a different model." },
    });

    const peek = await executor._peekSseTransientError(sseResponse(created, capacity));

    expect(peek.startupOverload).toBe(true);
    expect(peek.accountFallback).toBe(true);
  });
});

// With one eligible account (often the last one left after the others failed over on the same
// overload), forwarding the overload in-stream reached clients as an empty 200. The handshake is
// held here too, and an overload is retried on the same account before a 503 is returned.
describe("Codex stream release with a single eligible account", () => {
  it("retries the same account on an overload after the handshake and returns the retry's stream", async () => {
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 2, delayMs: 0 } } };
    const base = vi.spyOn(BaseExecutor.prototype, "execute")
      .mockResolvedValueOnce({ response: sseResponse(created, inProgress, overload) })
      .mockResolvedValueOnce({ response: sseResponse(created, inProgress, outputAdded, completed) });

    const { response } = await executor.execute(SINGLE_ACCOUNT_ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("response.output_item.added");
    expect(body).not.toContain("server_is_overloaded");
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("returns 503, not an empty 200 stream, when every same-account retry is overloaded", async () => {
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 1, delayMs: 0 } } };
    const base = vi.spyOn(BaseExecutor.prototype, "execute")
      .mockResolvedValueOnce({ response: sseResponse(created, inProgress, overload) })
      .mockResolvedValueOnce({ response: sseResponse(created, inProgress, failedOverload) });

    const { response } = await executor.execute(SINGLE_ACCOUNT_ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("still fails over when the overload is the first event", async () => {
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 0, delayMs: 0 } } };
    const base = mockUpstream(sseResponse(overload));

    const { response } = await executor.execute(SINGLE_ACCOUNT_ARGS);

    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("forwards the handshake and the error in wire order", async () => {
    const executor = new CodexExecutor();
    mockUpstream(sseResponse(created, inProgress + invalid));

    const { response } = await executor.execute(SINGLE_ACCOUNT_ARGS);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body.indexOf("response.created")).toBeGreaterThanOrEqual(0);
    expect(body.indexOf("invalid_value")).toBeGreaterThan(body.indexOf("response.created"));
  });
});
