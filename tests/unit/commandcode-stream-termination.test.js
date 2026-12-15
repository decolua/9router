// A CommandCode stream must always end in something the client can act on:
// the [DONE] sentinel on success, an error when upstream never sends `finish`.
import { describe, it, expect } from "vitest";
import { inspectAndWrapCommandCodeResponse } from "../../open-sse/executors/commandcode.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { createStreamController, pipeWithDisconnect } from "../../open-sse/utils/streamHandler.js";
import { buildStreamErrorBytes } from "../../open-sse/utils/streamHelpers.js";

const ndjson = (events) => new Response(
  new ReadableStream({
    async start(controller) {
      for (const e of events) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(e)}\n`));
        await new Promise((r) => setTimeout(r, 5));
      }
      controller.close();
    },
  }),
  { status: 200, headers: { "Content-Type": "text/event-stream" } },
);

async function runToClient(events, clientFormat) {
  const upstream = await inspectAndWrapCommandCodeResponse(ndjson(events), "m");
  expect(upstream.status).toBe(200);
  const transform = createSSETransformStreamWithLogger("commandcode", clientFormat, "commandcode", null, null, "m", null, { messages: [] });
  const log = { line() {}, errorLine() {} };
  const body = pipeWithDisconnect(
    upstream, transform, createStreamController({ log, provider: "commandcode", model: "m" }),
    (message) => buildStreamErrorBytes(504, message, clientFormat),
  );
  return new Response(body).text();
}

const count = (s) => s.split("data: [DONE]").length - 1;
const COMPLETE = [
  { type: "start" },
  { type: "text-delta", text: "Hello" },
  { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1 } },
];

describe("CommandCode stream termination", () => {
  it("ends an OpenAI client stream with exactly one [DONE]", async () => {
    const out = await runToClient(COMPLETE, "openai");
    expect(out).toContain('"content":"Hello"');
    expect(out).toContain('"finish_reason":"stop"');
    expect(count(out)).toBe(1);
    expect(out.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("does not send [DONE] to Claude or Responses clients", async () => {
    const claude = await runToClient(COMPLETE, "claude");
    expect(claude).toContain("message_stop");
    expect(count(claude)).toBe(0);
    const responses = await runToClient(COMPLETE, "openai-responses");
    expect(responses).toContain("response.completed");
    expect(count(responses)).toBe(0);
  });

  it.each([
    ["an empty body", []],
    ["only bookkeeping events", [{ type: "start" }, { type: "start-step" }]],
    ["an abort event", [{ type: "start" }, { type: "abort" }]],
  ])("reports %s as a retryable 502, not an empty 200", async (_name, events) => {
    const res = await inspectAndWrapCommandCodeResponse(ndjson(events), "m");
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain("CommandCode error");
  });

  it("surfaces an error frame when upstream is cut after partial output", async () => {
    const out = await runToClient(COMPLETE.slice(0, 2), "openai");
    expect(out).toContain('"content":"Hello"');
    expect(out).toContain('"error"');
    expect(count(out)).toBe(1);
  });
});
