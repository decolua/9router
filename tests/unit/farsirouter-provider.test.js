import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("FarsiRouter provider", () => {
  const entry = REGISTRY.find((e) => e.id === "farsirouter");

  it("is registered as an OpenAI-compatible apikey provider", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.authType).toBe("apikey");
    expect(entry.alias).toBe("farsirouter");
    expect(entry.aliases).toContain("farsi-router");
  });

  it("points at the FarsiRouter chat completions URL", () => {
    expect(PROVIDERS.farsirouter.baseUrl).toBe("https://farsirouter.ir/v1/chat/completions");
    // transport.format defaults to "openai" via the shared provider default
    expect(PROVIDERS.farsirouter.format).toBe("openai");
  });

  it("sends the reasoning level as reasoning_effort for every model", () => {
    // FarsiRouter maps reasoning_effort to each upstream's own format and
    // ignores thinking/output_config on /v1/chat/completions.
    expect(PROVIDERS.farsirouter.thinkingFormat).toBe("openai");
  });

  it("declares no validateUrl, because GET /v1/models is public", () => {
    expect(PROVIDERS.farsirouter.validateUrl).toBeUndefined();
  });

  it("fetches the catalogue live and hardcodes no model ids", () => {
    expect(entry.passthroughModels).toBe(true);
    expect(entry.modelsFetcher).toMatchObject({
      url: "https://farsirouter.ir/v1/models",
      type: "openai",
    });
    expect(entry.models).toBeUndefined();
    expect(PROVIDER_MODELS.farsirouter).toBeUndefined();
  });

  it("routes through the shared DefaultExecutor (no custom adapter)", () => {
    expect(getExecutor("farsirouter")).toBeInstanceOf(DefaultExecutor);
  });

  it("keeps every registry id unique after adding farsirouter", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
