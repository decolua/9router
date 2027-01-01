import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseModel } from "../../open-sse/services/model.js";
import { handleEmbeddingsCore } from "../../open-sse/handlers/embeddingsCore.js";
import { getDefaultModel, getProviderModels } from "../../open-sse/config/providerModels.js";

vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({}) }));
vi.mock("../../open-sse/services/tokenRefresh.js", () => ({ refreshWithRetry: vi.fn() }));

const provider = "voyage-ai";
const models = ["voyage-4-large", "voyage-4", "voyage-4-lite"];
const input = "sample text";
const data = [{ object: "embedding", index: 0, embedding: [0.25, 0.75] }];

function embed(model, options = {}) {
  return handleEmbeddingsCore({
    modelInfo: { provider, model },
    credentials: { apiKey: "test-key" },
    body: { input, ...options },
  });
}

describe("Voyage text embeddings", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      object: "list", data, usage: { total_tokens: 2 },
    })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["voyage", "voyage-ai"])("routes %s/voyage-4-lite to the Voyage adapter", async prefix => {
    const result = await handleEmbeddingsCore({
      modelInfo: parseModel(`${prefix}/voyage-4-lite`),
      credentials: { apiKey: "test-key" },
      body: { input, dimensions: 512, encoding_format: "float" },
    });
    expect(result.success).toBe(true);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.voyageai.com/v1/embeddings");
    expect(JSON.parse(init.body)).toEqual({ model: "voyage-4-lite", input, output_dimension: 512 });
    expect(result.usage).toEqual({ prompt_tokens: 2, total_tokens: 2 });
  });

  it.each(["rerank-2.5", "rerank-2.5-lite"])("rejects %s before sending embedding input", async model => {
    expect((await embed(model)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("adds only hosted Voyage 4 IDs and keeps the existing default", () => {
    const catalog = getProviderModels(provider);
    expect(getDefaultModel(provider)).toBe("voyage-3-large");
    expect(catalog.filter(m => m.id.startsWith("voyage-4")).map(m => m.id)).toEqual(models);
    for (const id of models) {
      expect(catalog).toContainEqual(expect.objectContaining({ id, kind: "embedding", dimensions: 1024 }));
    }
  });

  it.each([...models, "voyage-3-large", "voyage-law-2"])("%s defaults to plain vectors without a retrieval prompt", async model => {
    const result = await embed(model);
    expect(result.success).toBe(true);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.voyageai.com/v1/embeddings");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(init.body)).toEqual({ model, input });
    expect(result.usage).toEqual({ prompt_tokens: 2, total_tokens: 2 });
    expect(await result.response.json()).toMatchObject({ data, usage: result.usage });
  });

  it.each([
    ["voyage-4", "query", 256], ["voyage-4-lite", "document", "512"],
    ["voyage-4-large", "query", 1024], ["voyage-code-3", "document", 2048],
  ])("maps %s %s with dimensions %s", async (model, input_type, dimensions) => {
    const texts = ["first", "second"];
    await embed(model, { input: texts, input_type, dimensions, encoding_format: "float" });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      model, input: texts, input_type, output_dimension: Number(dimensions),
    });
  });

  it("preserves base64 vectors and existing usage", async () => {
    const usage = { prompt_tokens: 3, total_tokens: 3 };
    const upstream = { data: [{ index: 0, embedding: "AACAPw==" }], usage };
    fetch.mockResolvedValueOnce(Response.json(upstream));
    const result = await embed("voyage-4", { encoding_format: "base64" });
    expect(JSON.parse(fetch.mock.calls[0][1].body).encoding_format).toBe("base64");
    expect(await result.response.json()).toEqual(upstream);
  });

  it.each([
    undefined, { total_tokens: "2" }, { total_tokens: 5, input_tokens: 3 },
    { total_tokens: 2, estimated: true }, { total_tokens: 4, output_tokens: 2 },
  ])(
    "does not infer prompt usage for missing or inconsistent counters %j", async usage => {
      fetch.mockResolvedValueOnce(Response.json({ data, usage }));
      const result = await embed("voyage-4");
      expect(result.usage).toEqual(usage ?? null);
    }
  );

  it.each([
    { dimensions: 768 }, { dimensions: [256] }, { encoding_format: "int8" },
    { input_type: "passage" }, { input: [] }, { input: ["text", 7] }, { input: Array(1001).fill("a") },
  ])("rejects unsupported options before sending data (%#)", async options => {
    const result = await embed("voyage-4", options);
    expect(result.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not pass output_dimension to a fixed-size model", async () => {
    await embed("voyage-finance-2", { dimensions: 1024 });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ model: "voyage-finance-2", input });
    expect((await embed("voyage-finance-2", { dimensions: 512 })).status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
