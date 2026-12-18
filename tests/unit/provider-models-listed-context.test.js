// GET /api/providers/[id]/models fills a model's contextLength from the static
// capability table when the provider's listing omits it. It must not override
// a window the listing does publish: OpenAI-style catalogs use snake_case
// (context_length on OpenRouter, context_window on Groq, max_model_len on vLLM),
// so `model.contextLength ?? guess` treated every one of them as missing.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ connection: null }));

vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => (h.connection?.id === id ? h.connection : null),
}));

const { GET } = await import("@/app/api/providers/[id]/models/route.js");

const originalFetch = globalThis.fetch;
const fetchStub = vi.fn();

function listing(models) {
  fetchStub.mockResolvedValue(Response.json({ object: "list", data: models }));
}

async function getModels() {
  const res = await GET({}, { params: Promise.resolve({ id: "conn-1" }) });
  return (await res.json()).models;
}

beforeEach(() => {
  h.connection = {
    id: "conn-1",
    provider: "openai-compatible-chat-test-node",
    apiKey: "sk-x",
    providerSpecificData: { baseUrl: "http://127.0.0.1:8000/v1" },
  };
  fetchStub.mockReset();
  globalThis.fetch = fetchStub;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("provider models route keeps the listed context window", () => {
  it("reads vLLM's max_model_len on an OpenAI-compatible node", async () => {
    // The id matches the generic *deepseek* pattern (128k) on purpose.
    listing([{ id: "DeepSeek-V4-Flash-local", object: "model", owned_by: "vllm", max_model_len: 1048576 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(1048576);
  });

  it("keeps OpenRouter's context_length over the name-based guess", async () => {
    h.connection = { id: "conn-1", provider: "openrouter", apiKey: "sk-or-x", providerSpecificData: {} };
    listing([{ id: "deepseek/deepseek-custom", context_length: 163840 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(163840);
  });

  it("reads context_window too", async () => {
    listing([{ id: "deepseek-custom", context_window: 131072 }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(131072);
  });

  it("still fills the static guess when the listing reports nothing", async () => {
    listing([{ id: "deepseek-custom" }]);
    const [model] = await getModels();
    expect(model.contextLength).toBe(128000);
  });
});
