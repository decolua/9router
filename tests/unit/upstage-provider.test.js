import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultModel, getProviderModels } from "../../open-sse/config/providerModels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { parseModel } from "../../open-sse/services/model.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const model = "solar-mini-4-5";
const url = "https://api.upstage.ai/v1/chat/completions";
const usage = { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 };
const tool = { type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } };

function execute(body = {}) {
  const request = { model, messages: [{ role: "user", content: "Time?" }], stream: false, ...body };
  return getExecutor("upstage").execute({
    model: request.model, body: request, stream: request.stream,
    credentials: { apiKey: "test-key", providerSpecificData: { baseUrl: "https://untrusted.invalid" } },
  });
}

describe("Upstage Solar chat", () => {
  beforeEach(() => { proxyAwareFetch.mockReset(); });

  it("exposes the regular Solar aliases without opting into contributor mode", () => {
    expect(getProviderModels("upstage").map(m => m.id)).toEqual([model, "solar-pro-4"]);
    expect(getDefaultModel("upstage")).toBe(model);
    expect(getExecutor("upstage")).toBeInstanceOf(DefaultExecutor);
    for (const id of [model, "solar-pro-4"]) {
      expect(parseModel(`upstage/${id}`)).toMatchObject({ provider: "upstage", model: id });
      expect(getCapabilitiesForModel("upstage", id)).toMatchObject({
        contextWindow: 524288, maxOutput: 131072, tools: true, reasoning: true, thinkingFormat: "openai",
      });
    }
  });

  it("preserves structured output on a non-streaming request", async () => {
    const format = { type: "json_object" };
    const result = { choices: [{ message: { role: "assistant", content: '{"hour":9}' }, finish_reason: "stop" }], usage };
    proxyAwareFetch.mockResolvedValueOnce(Response.json(result));
    const { response } = await execute({ response_format: format });
    const [target, init] = proxyAwareFetch.mock.calls[0];
    expect(target).toBe(url);
    expect(JSON.parse(init.body)).toMatchObject({ model, stream: false, response_format: format });
    expect(await response.json()).toEqual(result);
  });

  it("authenticates at Upstage directly and preserves tool calls and usage", async () => {
    const call = { id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } };
    const result = { choices: [{ message: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }], usage };
    proxyAwareFetch.mockResolvedValueOnce(Response.json(result));
    const { response } = await execute({
      tools: [tool], tool_choice: "required", reasoning_effort: "high",
      client_metadata: { session: "private" }, stream_options: { include_usage: true },
    });
    const [target, init] = proxyAwareFetch.mock.calls[0];
    expect(target).toBe(url);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-key");
    const payload = JSON.parse(init.body);
    expect(payload).toMatchObject({ model, tools: [tool], tool_choice: "required", reasoning_effort: "high" });
    expect(payload).not.toHaveProperty("client_metadata");
    expect(payload).not.toHaveProperty("stream_options");
    expect(await response.json()).toEqual(result);
  });

  it("passes through Solar Pro SSE including the usage chunk and terminator", async () => {
    const events = [{ choices: [{ delta: { content: "Hello" } }] }, { choices: [], usage }];
    const stream = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    proxyAwareFetch.mockResolvedValueOnce(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    const body = { model: "solar-pro-4", stream: true, stream_options: { include_usage: true } };
    const { response } = await execute(body);
    const [target, init] = proxyAwareFetch.mock.calls[0];
    expect(target).toBe(url);
    expect(JSON.parse(init.body)).toMatchObject(body);
    expect(await response.text()).toBe(stream);
  });

  it("uses the documented list prices for input, output and cached tokens", () => {
    expect(getPricingForModel("upstage", model)).toMatchObject({ input: 0.1, output: 0.4, cached: 0.01 });
    expect(getPricingForModel("upstage", "solar-pro-4")).toMatchObject({ input: 0.3, output: 1.2, cached: 0.06 });
  });

  it.each([400, 401, 429])("returns upstream HTTP %i with its error body", async (status) => {
    const error = { error: { message: "Rejected" } };
    proxyAwareFetch.mockResolvedValueOnce(Response.json(error, { status }));
    const { response } = await execute();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(error);
  });
});
