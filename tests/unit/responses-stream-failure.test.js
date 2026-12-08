// OpenAI reports an exhausted key on the Responses wire as HTTP 200 followed by
// an in-stream failure. It must become an HTTP error so the next key is tried.
import { describe, expect, it } from "vitest";
import { failOnResponsesStreamError, statusFromResponsesError } from "../../open-sse/utils/responsesStreamHelpers.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

const sse = (chunks) => new Response(
  new ReadableStream({
    start(c) { const e = new TextEncoder(); chunks.forEach((x) => c.enqueue(e.encode(x))); c.close(); },
  }),
  { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
);
const created = 'event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n';
const message = "You have no credits remaining. Add credits to continue using the API.";

describe("failOnResponsesStreamError", () => {
  it("turns an in-stream error event into a 429 that rotates keys", async () => {
    const failed = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "insufficient_quota", code: "credit_balance_exhausted", message } })}\n\n`;
    const res = await failOnResponsesStreamError(sse([created, failed]));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.message).toBe(message);
    expect(checkFallbackError(res.status, body.error.message).shouldFallback).toBe(true);
  });

  it("handles response.failed split across chunks", async () => {
    const failed = `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { code: "insufficient_quota", message } } })}\n\n`;
    const res = await failOnResponsesStreamError(sse([created, failed.slice(0, 30), failed.slice(30)]));
    expect(res.status).toBe(429);
  });

  it("replays a healthy stream byte for byte", async () => {
    const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n';
    const done = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
    const res = await failOnResponsesStreamError(sse([created, delta, done]));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(created + delta + done);
  });

  it("leaves non-SSE responses untouched", async () => {
    const res = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    expect(await failOnResponsesStreamError(res)).toBe(res);
  });

  it("classifies a failure that carries only a message", async () => {
    const failed = `event: error\ndata: ${JSON.stringify({ type: "error", error: { message } })}\n\n`;
    const res = await failOnResponsesStreamError(sse([created, failed]));
    expect(res.status).toBe(429);
  });

  it("skips response.queued before the failure", async () => {
    const queued = 'event: response.queued\ndata: {"type":"response.queued"}\n\n';
    const failed = `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "slow down" } } })}\n\n`;
    const res = await failOnResponsesStreamError(sse([created, queued, failed]));
    expect(res.status).toBe(429);
  });

  it("keeps a request-scoped failure in-stream, byte for byte", async () => {
    const failed = `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window." } } })}\n\n`;
    const res = await failOnResponsesStreamError(sse([created, failed]));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(created + failed);
  });

  it("keeps upstream rate-limit headers on the converted error", async () => {
    const failed = `event: error\ndata: ${JSON.stringify({ type: "error", code: "rate_limit_exceeded", message: "slow down" })}\n\n`;
    const upstream = sse([created, failed]);
    upstream.headers.set("retry-after", "12");
    const res = await failOnResponsesStreamError(upstream);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("12");
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("stops holding a slow stream back after the timeout without losing bytes", async () => {
    const enc = new TextEncoder();
    const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n';
    let push;
    const upstream = new Response(
      new ReadableStream({ start(c) { c.enqueue(enc.encode(created)); push = c; } }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const res = await failOnResponsesStreamError(upstream, { timeoutMs: 20 });
    expect(res.status).toBe(200);
    push.enqueue(enc.encode(delta));
    push.close();
    expect(await res.text()).toBe(created + delta);
  });

  it("replays what was read, then surfaces a read error", async () => {
    const enc = new TextEncoder();
    let pulls = 0;
    const upstream = new Response(
      new ReadableStream({
        pull(c) { if (pulls++ === 0) c.enqueue(enc.encode(created)); else c.error(new Error("socket reset")); },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const res = await failOnResponsesStreamError(upstream);
    expect(res.status).toBe(200);
    const reader = res.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(created);
    await expect(reader.read()).rejects.toThrow("socket reset");
  });
});

describe("statusFromResponsesError", () => {
  it("maps account-scoped failures and leaves request-scoped ones alone", () => {
    expect(statusFromResponsesError({ code: "insufficient_quota" })).toBe(429);
    expect(statusFromResponsesError({ code: "invalid_api_key" })).toBe(401);
    expect(statusFromResponsesError({ code: "server_is_overloaded" })).toBe(503);
    expect(statusFromResponsesError({ code: "model_not_available" })).toBeNull();
    expect(statusFromResponsesError({ code: "context_length_exceeded", message: "too long" })).toBeNull();
    expect(statusFromResponsesError({})).toBeNull();
  });
});
