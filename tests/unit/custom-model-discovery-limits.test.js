// Importing from a provider's /models must save only what the provider said.
// The route also fills contextLength from the local tables for the pickers;
// that guess must not reach `caps`, which the import stores as the real limit.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getProviderConnectionById: vi.fn() }));
vi.mock("@/models", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));

const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");

const discover = async (provider, data) => {
  mocks.getProviderConnectionById.mockResolvedValue({
    id: "conn", provider, apiKey: "test", providerSpecificData: { baseUrl: "https://upstream.test/v1" },
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data })));
  const response = await GET(new Request("http://localhost/api/providers/conn/models"), {
    params: Promise.resolve({ id: "conn" }),
  });
  return (await response.json()).models;
};

describe.each(["openai-compatible-chat-1", "anthropic-compatible-1"])("discovered limits from %s", (provider) => {
  beforeEach(() => mocks.getProviderConnectionById.mockReset());
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["OpenRouter", { context_length: 262144 }],
    ["vLLM", { max_model_len: 262144 }],
    ["models.dev", { limit: { context: 262144 } }],
  ])("keeps the window reported in %s format", async (_, fields) => {
    const [model] = await discover(provider, [{ id: "m", ...fields }]);
    expect(model.caps).toEqual({ contextWindow: 262144 });
  });

  it("does not turn the picker's guess into a saved limit", async () => {
    const [model] = await discover(provider, [{ id: "unknown-model" }]);
    expect(model.contextLength).toBe(200000);
    expect(model.caps).toBeUndefined();
  });
});
