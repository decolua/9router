import { describe, expect, it } from "vitest";

import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { isOpenAIResponsesTerminalEvent } from "../../open-sse/utils/responsesStreamHelpers.js";
import { extractUsage } from "../../open-sse/utils/usageTracking.js";

async function runTransform(input) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(input));
      controller.close();
    },
  });

  const output = stream.pipeThrough(
    createSSETransformStreamWithLogger(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI_RESPONSES,
      "codex",
      null,
      null,
      "gpt-5.5",
    ),
  );

  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
}

describe("OpenAI Responses streaming termination", () => {
  it("emits a response.failed event when a Responses stream closes before a terminal event", async () => {
    const output = await runTransform([
      `event: response.created`,
      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_test", status: "in_progress" } })}`,
      "",
      `event: response.output_text.delta`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}`,
      "",
    ].join("\n"));

    expect(output).toContain("event: response.failed");
    expect(output).toContain('"type":"response.failed"');
    expect(output).not.toContain("data: null");
    expect(output).toContain("data: [DONE]");
  });

  it("does not add response.failed when a Responses stream already completed", async () => {
    const output = await runTransform([
      `event: response.completed`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_test", status: "completed" } })}`,
      "",
    ].join("\n"));

    expect(output).toContain("event: response.completed");
    expect(output).not.toContain("event: response.failed");
    expect(output).not.toContain("data: null");
    expect(output).toContain("data: [DONE]");
  });

  it("does not add response.failed when a Responses stream sends response.done", async () => {
    const output = await runTransform([
      `event: response.done`,
      `data: ${JSON.stringify({ type: "response.done", response: { id: "resp_test" } })}`,
      "",
    ].join("\n"));

    expect(output).toContain("event: response.done");
    expect(output).not.toContain("event: response.failed");
    expect(output).not.toContain("data: null");
    expect(output).toContain("data: [DONE]");
  });

  it("does not add response.failed after response.incomplete at EOF", async () => {
    const output = await runTransform([
      `event: response.incomplete`,
      `data: ${JSON.stringify({ type: "response.incomplete", response: { id: "resp_test", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } })}`,
      "",
    ].join("\n"));

    expect(output).toContain("event: response.incomplete");
    expect(output).not.toContain("event: response.failed");
    expect(output).not.toContain("stream_disconnected");
    expect(output.match(/event: response\.incomplete/g)).toHaveLength(1);
    expect(output).toContain("data: [DONE]");
  });

  it("does not add response.failed after response.incomplete before [DONE]", async () => {
    const output = await runTransform([
      `event: response.incomplete`,
      `data: ${JSON.stringify({ type: "response.incomplete", response: { id: "resp_test", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"));

    expect(output).toContain("event: response.incomplete");
    expect(output).not.toContain("event: response.failed");
    expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
  });

  it("still synthesizes response.failed when only [DONE] follows response.created", async () => {
    const output = await runTransform([
      `event: response.created`,
      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_test", status: "in_progress" } })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"));

    expect(output).toContain("event: response.failed");
    expect(output).toContain("stream_disconnected");
  });

  it("emits response.failed before DONE when a Responses stream sends DONE without a terminal event", async () => {
    const output = await runTransform([
      `event: response.created`,
      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_test", status: "in_progress" } })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"));

    expect(output.indexOf("event: response.failed")).toBeLessThan(output.indexOf("data: [DONE]"));
    expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(output).not.toContain("data: null");
  });
});

describe("isOpenAIResponsesTerminalEvent", () => {
  it("treats response.incomplete as terminal by event name and by type", () => {
    expect(isOpenAIResponsesTerminalEvent("response.incomplete", {})).toBe(true);
    expect(isOpenAIResponsesTerminalEvent(null, { type: "response.incomplete" })).toBe(true);
  });

  it("treats a chunk with response.status incomplete as terminal", () => {
    expect(isOpenAIResponsesTerminalEvent(null, { response: { status: "incomplete" } })).toBe(true);
  });

  it("does not treat non-terminal statuses as terminal", () => {
    expect(isOpenAIResponsesTerminalEvent("response.in_progress", { response: { status: "in_progress" } })).toBe(false);
    expect(isOpenAIResponsesTerminalEvent("response.created", { response: { status: "queued" } })).toBe(false);
  });
});

describe("extractUsage for response.incomplete", () => {
  it("returns usage from a response.incomplete chunk", () => {
    const usage = extractUsage({
      type: "response.incomplete",
      response: { status: "incomplete", usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } },
    });
    expect(usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 7 });
  });
});
