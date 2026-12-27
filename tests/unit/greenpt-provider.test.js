import { describe, expect, it } from "vitest";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getDefaultModel, getModelType } from "../../open-sse/config/providerModels.js";
import { getEmbeddingAdapter } from "../../open-sse/handlers/embeddingProviders/index.js";
import { parseModel } from "../../open-sse/services/model.js";

describe("GreenPT", () => {
  it("routes the default chat model to the EU endpoint", () => {
    expect(PROVIDERS.greenpt).toMatchObject({
      format: "openai",
      baseUrl: "https://api.greenpt.ai/v1/chat/completions",
      validateUrl: "https://api.greenpt.ai/v1/models",
    });
    expect(parseModel("greenpt/glm-5.3-flash")).toMatchObject({
      provider: "greenpt",
      model: getDefaultModel("greenpt"),
    });
  });

  it("uses the OpenAI embeddings adapter with the GreenPT endpoint and key", () => {
    const adapter = getEmbeddingAdapter("greenpt");
    expect(adapter.buildUrl()).toBe("https://api.greenpt.ai/v1/embeddings");
    expect(adapter.buildHeaders({ apiKey: "test" }).Authorization).toBe("Bearer test");
    for (const model of ["green-embedding", "qwen3-embedding-8b"]) {
      expect(getModelType("greenpt", model)).toBe("embedding");
      expect(adapter.buildBody(model, { input: "text" })).toEqual({ model, input: "text" });
    }
  });
});
