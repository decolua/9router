import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));

import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getModelInfoCore } from "../../open-sse/services/model.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import * as upstream from "../../open-sse/utils/proxyFetch.js";

const chatUrl = "https://api.openai.com/v1/chat/completions";
const responsesUrl = "https://api.openai.com/v1/responses";
const apiKey = "fixture-api-key";
const tool = { name: "read_fixture", parameters: { type: "object", properties: {} } };
const call = { type: "function_call", id: "fc_fixture", call_id: "call_fixture",
  name: tool.name, arguments: "{}", status: "completed" };
const output = { type: "function_call_output", call_id: call.call_id, output: "fixture" };
const completed = { type: "message", id: "msg_fixture", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "done", annotations: [] }] };

async function send(model, sourceFormat, body, clientRawRequest, providerThinking) {
  const modelId = `openai/${model}`;
  return handleChatCore({
    modelInfo: await getModelInfoCore(modelId, {}),
    credentials: { apiKey },
    sourceFormatOverride: sourceFormat,
    clientRawRequest,
    providerThinking,
    body: { model: modelId, ...body },
  });
}

function response(model, item, stream) {
  const result = { id: "resp_fixture", object: "response", created_at: 1,
    model, status: "completed", output: [item] };
  if (!stream) return Response.json(result);
  const inProgress = { ...result, status: "in_progress", output: [] };
  const delta = item.type === "function_call"
    ? { type: "response.function_call_arguments.delta", item_id: item.id, delta: "{}" }
    : { type: "response.output_text.delta", item_id: item.id, content_index: 0, delta: item.content[0].text };
  const frames = [
    { type: "response.created", response: inProgress },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { ...delta, output_index: 0 },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: result },
  ];
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function openAIRequest(fetch) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(responsesUrl);
  expect(init.headers.Authorization).toBe(`Bearer ${apiKey}`);
  return JSON.parse(init.body);
}

afterEach(() => vi.restoreAllMocks());

describe.each(["gpt-6.2-sol", "gpt-6.2-astra"])("OpenAI API key with %s", model => {
  it("routes Chat Completions tools to OpenAI Responses and translates the tool call back", async () => {
    const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, call, true));
    const result = await send(model, FORMATS.OPENAI, { stream: true, reasoning_effort: "max",
      messages: [{ role: "user", content: "Call the tool." }], tools: [{ type: "function", function: tool }],
      tool_choice: { type: "function", function: { name: tool.name } }, parallel_tool_calls: false,
      temperature: 0.5, top_p: 0.7 });
    const request = openAIRequest(fetch);
    expect(request).toMatchObject({ model, reasoning: { effort: "max" },
      tools: [{ type: "function", name: tool.name }],
      tool_choice: { type: "function", name: tool.name }, parallel_tool_calls: false });
    expect(request).not.toHaveProperty("reasoning_effort");
    expect(request).not.toHaveProperty("messages");
    expect(request).not.toHaveProperty("temperature");
    expect(request).not.toHaveProperty("top_p");
    expect(result.success).toBe(true);
    const text = await result.response.text();
    expect(text).toContain('"tool_calls"');
    expect(text).toContain(call.call_id);
  });

  it("preserves a native Responses tool continuation and its reasoning", async () => {
    const history = { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "fixture-state" };
    const reasoning = { effort: "medium", summary: "detailed", context: "all_turns" };
    const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, false));
    const result = await send(model, FORMATS.OPENAI_RESPONSES, { stream: false, reasoning,
      input: [{ role: "user", content: "Call the tool." }, history, call, output], tools: [{ type: "function", ...tool }] });
    const request = openAIRequest(fetch);
    expect(request).toMatchObject({ model, stream: false, reasoning });
    expect(request.input).toContainEqual(output);
    expect(request.input).toContainEqual(history);
    expect(request).not.toHaveProperty("reasoning_effort");
    expect(result.success).toBe(true);
    expect(await result.response.json()).toMatchObject({ object: "response", output: [completed] });
  });

  it("converts Chat Completions tool results into a Responses continuation", async () => {
    const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, true));
    const result = await send(model, FORMATS.OPENAI, { stream: true, reasoning_effort: "xhigh",
      messages: [
        { role: "user", content: "Call the tool." },
        { role: "assistant", tool_calls: [{ id: call.call_id, type: "function",
          function: { name: call.name, arguments: call.arguments } }] },
        { role: "tool", tool_call_id: call.call_id, content: output.output },
      ], tools: [{ type: "function", function: tool }],
    });
    const request = openAIRequest(fetch);
    expect(request.reasoning?.effort).toBe("xhigh");
    expect(request.input).toContainEqual(output);
    expect(result.success).toBe(true);
    expect(await result.response.text()).toContain('"content":"done"');
  });

  it("advertises the documented OpenAI API reasoning efforts", () => {
    expect(getThinkingLevels("openai", model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

const chatWithTools = {
  stream: true,
  messages: [{ role: "user", content: "Call the tool." }],
  tools: [{ type: "function", function: tool }],
};

it.each([
  ["gpt-5.4", "high", "high"],
  ["gpt-5.4-mini", "medium", "medium"],
  ["gpt-5.5", undefined, undefined],
  ["gpt-5.6-sol-2026-09-10", "max", "max"],
  ["gpt-6-astra", "high", "high"],
  ["gpt-6.1-sol", "low", "low"],
  ["gpt-6.1-sol", "minimal", "low"],
  ["gpt-6.1-terra", "none", "none"],
  ["gpt-6-luna", "medium", "medium"],
  ["gpt-6.2-astra-2026-11-05", "none", "low"],
])("routes %s with tools and effort %s to Responses", async (model, effort, expected) => {
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, call, true));
  const result = await send(model, FORMATS.OPENAI, { ...chatWithTools, reasoning_effort: effort });
  expect(openAIRequest(fetch).reasoning?.effort).toBe(expected);
  expect(await result.response.text()).toContain('"tool_calls"');
});

it.each([
  ["gpt-5.5", "none", { mode: "medium" }, "none"],
  ["gpt-5.4", undefined, undefined, undefined],
  ["gpt-6-luna(none)", "medium", undefined, "none"],
  ["gpt-4o", undefined, undefined, undefined],
])("keeps compatible Chat tools for %s on Chat Completions", async (model, effort, providerThinking, expected) => {
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(new Response("data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  }));
  const result = await send(model, FORMATS.OPENAI, { ...chatWithTools, reasoning_effort: effort }, undefined, providerThinking);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(chatUrl);
  expect(JSON.parse(init.body).reasoning_effort).toBe(expected);
  await result.response.text();
});

it("keeps compatible plain Chat requests as JSON by default", async () => {
  const model = "gpt-6.2-sol";
  const completion = { object: "chat.completion", choices: [{ message: { content: "done" } }] };
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(Response.json(completion));
  const result = await send(model, FORMATS.OPENAI, { messages: chatWithTools.messages, reasoning_effort: "high" });
  expect(fetch.mock.calls[0][0]).toBe(chatUrl);
  expect(await result.response.json()).toMatchObject(completion);
});

it("uses the effective provider effort when deciding how to route tools", async () => {
  const model = "gpt-5.4";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, call, true));
  const result = await send(model, FORMATS.OPENAI, { ...chatWithTools, temperature: 0.6, top_p: 0.5 }, undefined, { mode: "high" });
  const request = openAIRequest(fetch);
  expect(request.reasoning.effort).toBe("high");
  expect(request).not.toHaveProperty("temperature");
  expect(request).not.toHaveProperty("top_p");
  await result.response.text();
});

it("routes a Responses-only model even for a plain Chat request", async () => {
  const model = "gpt-5.2-pro-2025-12-11";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, true));
  const result = await send(model, FORMATS.OPENAI, { stream: true, messages: chatWithTools.messages });
  expect(openAIRequest(fetch)).toHaveProperty("input");
  expect(await result.response.text()).toContain('"content":"done"');
});

it("keeps native Responses for an unregistered dated model and explicit reasoning off", async () => {
  const model = "gpt-5.6-luna-2026-09-10";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, false));
  const reasoning = { effort: "none", context: "all_turns" };
  const result = await send(model, FORMATS.OPENAI_RESPONSES, { input: "Hello.", reasoning }, undefined, { mode: "medium" });
  expect(openAIRequest(fetch)).toMatchObject({ model, reasoning });
  expect(await result.response.json()).toMatchObject({ output: [completed] });
});

it("keeps safe include items while dropping unsupported sampling options for an effort suffix", async () => {
  const model = "gpt-6.2-sol";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, false));
  const result = await send(`${model}(high)`, FORMATS.OPENAI_RESPONSES, {
    input: "Hello.", temperature: 0.6, include: ["message.output_text.logprobs", "reasoning.encrypted_content"],
  });
  const request = openAIRequest(fetch);
  expect(request).toMatchObject({ model, reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"] });
  expect(request).not.toHaveProperty("temperature");
  await result.response.text();
});

it("preserves structured output and tool choices on a bridged JSON request", async () => {
  const model = "gpt-5.5";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, call, true));
  const schema = { type: "object", properties: {}, additionalProperties: false };
  const result = await send(model, FORMATS.OPENAI, {
    ...chatWithTools, stream: false, reasoning_effort: "high",
    tool_choice: { type: "allowed_tools", allowed_tools: { mode: "required", tools: [{ type: "function", function: { name: tool.name } }] } },
    response_format: { type: "json_schema", json_schema: { name: "answer", schema, strict: true } },
  });
  expect(openAIRequest(fetch)).toMatchObject({
    tool_choice: { type: "allowed_tools", mode: "required", tools: [{ type: "function", name: tool.name }] },
    tools: [{ type: "function", name: tool.name, strict: false }],
    text: { format: { type: "json_schema", name: "answer", schema, strict: true } },
  });
  expect(await result.response.json()).toMatchObject({ object: "chat.completion", choices: [{
    message: { tool_calls: [expect.objectContaining({ id: call.call_id })] },
  }] });
});

it("keeps all instruction messages in order on the official Responses bridge", async () => {
  const model = "gpt-5.5";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, call, true));
  const messages = [
    { role: "system", content: "Keep the response brief." },
    ...chatWithTools.messages,
    { role: "developer", content: "Use the fixture, including its state." },
  ];
  const result = await send(model, FORMATS.OPENAI, { ...chatWithTools, messages });
  const request = openAIRequest(fetch);
  expect(request.input.map(item => item.role)).toEqual(["system", "user", "developer"]);
  expect(request.input[2].content).toBe(messages[2].content);
  await result.response.text();
});

it.each(["none", "required"])("keeps Chat tool_choice=%s on the Responses wire", async toolChoice => {
  const model = "gpt-6.2-sol";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, true));
  const result = await send(model, FORMATS.OPENAI, { stream: true, tool_choice: toolChoice,
    messages: [{ role: "user", content: "Hello." }], tools: [{ type: "function", function: tool }] });
  expect(openAIRequest(fetch).tool_choice).toBe(toolChoice);
  expect(result.success).toBe(true);
  await result.response.text();
});

it("keeps JSON Responses when the client omits stream", async () => {
  const model = "gpt-6.2-sol";
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockResolvedValue(response(model, completed, false));
  const result = await send(model, FORMATS.OPENAI_RESPONSES, { input: "Hello." },
    { headers: { accept: "*/*" } });
  openAIRequest(fetch);
  expect(result.response.headers.get("content-type")).toContain("application/json");
  expect(await result.response.json()).toMatchObject({ object: "response", output: [completed] });
});

it("keeps existing OpenAI models on their Chat Completions transport", async () => {
  const fetch = vi.spyOn(upstream, "proxyAwareFetch").mockImplementation(async (url, init) => {
    expect(url).toBe(chatUrl);
    expect(JSON.parse(init.body)).toMatchObject({ model: "gpt-4o", messages: expect.any(Array) });
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const result = await send("gpt-4o", FORMATS.OPENAI_RESPONSES, { stream: true, input: "Hello." });
  expect(result.success).toBe(true);
  await result.response.text();
  expect(fetch).toHaveBeenCalledTimes(1);
});
