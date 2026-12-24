import { describe, expect, it } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { ChatGptExecutor } from "../../open-sse/executors/chatgpt.js";

const model = "gpt-6.3-astra";
const chat = () => ({ messages: [{ role: "user", content: "hello" }] });
const responses = () => ({
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
});

// Exercise the actual request translator and the executor's final wire body,
// not just a body already shaped for the ChatGPT endpoint.
function planBody(sourceFormat, body) {
  const translated = translateRequest(sourceFormat, PROVIDERS.chatgpt.format, model, body, true, null, "chatgpt");
  const wire = new ChatGptExecutor().transformRequest(model, translated);
  expect(wire).not.toHaveProperty("messages");
  expect(wire.input).toEqual(responses().input);
  expect(wire.stream).toBe(true);
  expect(wire.store).toBe(false);
  return wire;
}

describe("ChatGPT plan reasoning transport", () => {
  it.each(["low", "medium", "high", "xhigh"])("maps Chat Completions effort %s to Responses", (effort) => {
    const wire = planBody(FORMATS.OPENAI, { ...chat(), reasoning_effort: effort });
    expect(wire).not.toHaveProperty("reasoning_effort");
    expect(wire.reasoning).toEqual({ effort, summary: "auto" });
  });

  it.each(["low", "medium", "high", "xhigh"])("keeps Responses effort %s nested", (effort) => {
    const wire = planBody(FORMATS.OPENAI_RESPONSES, { ...responses(), reasoning: { effort, summary: "auto" } });
    expect(wire).not.toHaveProperty("reasoning_effort");
    expect(wire.reasoning).toEqual({ effort, summary: "auto" });
  });

  it("maps explicit Anthropic adaptive effort to Responses", () => {
    const wire = planBody(FORMATS.CLAUDE, { ...chat(), thinking: { type: "adaptive" }, output_config: { effort: "high" } });
    expect(wire.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(wire).not.toHaveProperty("reasoning_effort");
    expect(wire).not.toHaveProperty("thinking");
  });

  it.each([[FORMATS.OPENAI, chat], [FORMATS.OPENAI_RESPONSES, responses]])("does not inject effort into %s when absent", (source, makeBody) => {
    const wire = planBody(source, makeBody());
    expect(wire).not.toHaveProperty("reasoning_effort");
    expect(wire).not.toHaveProperty("reasoning");
  });

  it("uses the existing capability-aware max mapping", () => {
    const wire = planBody(FORMATS.OPENAI, { ...chat(), reasoning_effort: "max" });
    expect(wire.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(wire).not.toHaveProperty("reasoning_effort");
  });

  it("uses the existing Responses omit behavior for none", () => {
    const wire = planBody(FORMATS.OPENAI, { ...chat(), reasoning_effort: "none" });
    expect(wire).not.toHaveProperty("reasoning_effort");
    expect(wire).not.toHaveProperty("reasoning");
  });

  it("keeps a native summary-only request without inventing an effort", () => {
    const wire = planBody(FORMATS.OPENAI_RESPONSES, { ...responses(), reasoning: { summary: "concise" } });
    expect(wire.reasoning).toEqual({ summary: "concise" });
    expect(wire).not.toHaveProperty("reasoning_effort");
  });

  it("does not change ordinary OpenAI Chat Completions", () => {
    const wire = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, model, { ...chat(), reasoning_effort: "high" }, true, null, "openai");
    expect(wire.reasoning_effort).toBe("high");
    expect(wire).not.toHaveProperty("reasoning");
  });
});
