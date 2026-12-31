import { describe, expect, it } from "vitest";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { liftReasoningAliases } from "../../open-sse/translator/concerns/reasoning.js";
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";

const PROVIDER = "vercel-ai-gateway";
const MODEL = "openai/gpt-6-astra";

function sseStream(events) {
  const encoder = new TextEncoder();
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
}

async function drain(stream) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function passthroughEvents(text) {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l.slice(6).trim() !== "[DONE]")
    .map((l) => JSON.parse(l.slice(6)));
}

describe("Vercel AI Gateway reasoning aliases", () => {
  const aliasDelta = {
    id: "gen-1",
    object: "chat.completion.chunk",
    created: 1,
    model: MODEL,
    choices: [
      {
        index: 0,
        finish_reason: null,
        delta: {
          role: "assistant",
          content: "",
          reasoning: "17*23 = 391",
          reasoning_details: [{ type: "reasoning.text", text: "17*23 = 391", index: 0 }],
        },
      },
    ],
  };
  const answerDelta = {
    id: "gen-1",
    object: "chat.completion.chunk",
    created: 1,
    model: MODEL,
    choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: "391" } }],
  };

  it("opts into the reasoning alias lift quirk", () => {
    expect(PROVIDERS[PROVIDER].quirks?.reasoningAliasFields).toBe(true);
  });

  it("lifts reasoning/reasoning_details into reasoning_content and keeps the aliases", () => {
    expect(liftReasoningAliases({ reasoning: "abc" })).toEqual({ reasoning: "abc", reasoning_content: "abc" });
    expect(liftReasoningAliases({ reasoning_details: [{ text: "ab" }, { content: "c" }] }).reasoning_content).toBe("abc");
    expect(liftReasoningAliases({ reasoning_content: "kept", reasoning: "other" })).toEqual({
      reasoning_content: "kept",
      reasoning: "other",
    });
  });

  it("streams reasoning_content on the OpenAI passthrough", async () => {
    let settled = null;
    const out = passthroughEvents(
      await drain(
        sseStream([aliasDelta, answerDelta]).pipeThrough(
          createPassthroughStreamWithLogger(PROVIDER, null, MODEL, null, null, (content) => {
            settled = content;
          }, null),
        ),
      ),
    );
    const first = out[0].choices[0].delta;
    expect(first.reasoning_content).toBe("17*23 = 391");
    expect(first.reasoning).toBe("17*23 = 391");
    expect(out.map((e) => e.choices[0].delta.content || "").join("")).toBe("391");
    expect(settled).toEqual({ content: "391", thinking: "17*23 = 391" });
  });
});
