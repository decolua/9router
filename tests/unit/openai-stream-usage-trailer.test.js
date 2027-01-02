import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";

const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 };
const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "gpt-6.1-terra" };
const chunks = [
  { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }], usage: null },
  { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
  { ...base, choices: [], usage },
];

describe("official OpenAI usage-only streaming trailer", () => {
  it("does not inject an estimate before the trailer, records exact upstream counts", async () => {
    const onComplete = vi.fn();
    const body = { messages: [{ role: "user", content: "Say OK" }], stream: true };
    const raw = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
    const input = new Response(raw).body;
    const stream = input.pipeThrough(createPassthroughStreamWithLogger("openai", null, "gpt-6.1-terra", "conn", body, onComplete));
    const output = await new Response(stream).text();
    const frames = output.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    expect(frames.find(frame => frame.choices[0]?.finish_reason === "stop").usage).toBeNull();
    expect(frames.find(frame => frame.choices.length === 0).usage).toEqual(usage);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][1]).toMatchObject({ prompt_tokens: 8, completion_tokens: 4 });
    expect(onComplete.mock.calls[0][1]).not.toHaveProperty("estimated");
    expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
  });
});
