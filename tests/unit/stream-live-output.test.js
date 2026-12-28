import { describe, expect, it } from "vitest";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { countOutputChars } from "../../open-sse/utils/outputChars.js";
import { getLiveThroughput, trackPendingRequest } from "../../src/lib/db/repos/usageRepo.js";

const toolChunk = (args) => ({
  id: "c", object: "chat.completion.chunk", created: 1, model: "m",
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "write", arguments: args } }] }, finish_reason: null }],
});

async function run(transform, chunks) {
  const writer = transform.writable.getWriter();
  const drained = new Response(transform.readable).text();
  for (const chunk of chunks) await writer.write(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
  await writer.close();
  return drained;
}

describe("live output of a stream", () => {
  it.each([
    ["translated", (onOutput) => createSSETransformStreamWithLogger("openai", "claude", "openai", null, null, "m", null, {}, null, null, null, null, null, onOutput)],
    ["passthrough", (onOutput) => createPassthroughStreamWithLogger("openai", null, "m", null, {}, null, null, null, null, onOutput)],
  ])("counts tool arguments on a %s stream while the request is in flight", async (_name, create) => {
    const pending = trackPendingRequest("m", "openai", null, true);
    expect(getLiveThroughput()).toMatchObject({ active: 1, tokensPerSecond: 0 });

    await run(create((chunk) => pending.addOutput(countOutputChars(chunk))), [toolChunk("x".repeat(200)), toolChunk("y".repeat(200))]);
    // 400 chars = 100 tokens, over the one-second minimum span
    expect(getLiveThroughput()).toEqual({ active: 1, tokensPerSecond: 100, waitingMs: 0 });

    pending.finish();
    expect(getLiveThroughput().active).toBe(0);
  });
});
