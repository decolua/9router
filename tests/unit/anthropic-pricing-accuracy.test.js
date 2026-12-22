import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// catalogOverride reads DATA_DIR at import time.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-pricing-"));
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");

const { getPricingForModel, calculateCostFromTokens } = await import("../../open-sse/providers/pricing.js");
const { canonicalizeUsage, extractUsage, mergeUsage } = await import("../../open-sse/utils/usageTracking.js");
const { extractUsageFromResponse } = await import("../../open-sse/handlers/chatCore/requestDetail.js");

const M = 1_000_000;

describe("static Claude price table (fallback)", () => {
  it("prices Sonnet 5.5 cache reads at $0.10, not Sonnet 5's $0.20", () => {
    for (const id of ["claude-sonnet-5-5", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-max"]) {
      expect(getPricingForModel("anthropic", id)).toMatchObject({ input: 2, output: 10, cached: 0.1, cache_creation: 2.5 });
    }
    expect(getPricingForModel("anthropic", "claude-sonnet-5")).toMatchObject({ cached: 0.2 });
  });

  it("prices Fable 5.1 cache reads at $0.25 and lists Opus 5 / 4.8 / Mythos", () => {
    expect(getPricingForModel("anthropic", "claude-fable-5-1")).toMatchObject({ cached: 0.25 });
    expect(getPricingForModel("anthropic", "claude-opus-5")).toMatchObject({ input: 5, output: 25, cached: 0.5 });
    expect(getPricingForModel("anthropic", "claude-opus-4-8")).toMatchObject({ input: 5, output: 25, cached: 0.5 });
    expect(getPricingForModel("anthropic", "claude-mythos-5-2")).toMatchObject({ input: 8, output: 40, cached: 0.2 });
  });
});

describe("cost math", () => {
  const haiku = () => getPricingForModel("anthropic", "claude-haiku-5-5");

  it("bills a Haiku 5.5 prompt over 100K tokens at the 5x tier, cache included", () => {
    // 90K cache read + 20K new input = 110K prompt: over the threshold even though most is a cache hit
    const tokens = { prompt_tokens: 110_000, cached_tokens: 90_000, cache_creation_input_tokens: 0, completion_tokens: 1_000 };
    const expected = (20_000 * 0.5 + 90_000 * 0.05 + 1_000 * 2.5) / M;
    expect(calculateCostFromTokens(tokens, haiku())).toBeCloseTo(expected, 10);
  });

  it("keeps the base Haiku 5.5 rate at exactly 100K tokens", () => {
    const tokens = { prompt_tokens: 100_000, cached_tokens: 0, completion_tokens: 0 };
    expect(calculateCostFromTokens(tokens, haiku())).toBeCloseTo(100_000 * 0.1 / M, 10);
  });

  it("bills 1-hour cache writes at 2x input and the rest at the 5-minute rate", () => {
    const sonnet = getPricingForModel("anthropic", "claude-sonnet-5-5");
    const tokens = {
      prompt_tokens: 10_000, cached_tokens: 0, completion_tokens: 0,
      cache_creation_input_tokens: 10_000, cache_creation_1h_input_tokens: 4_000,
    };
    expect(calculateCostFromTokens(tokens, sonnet)).toBeCloseTo((6_000 * 2.5 + 4_000 * 4) / M, 10);
  });

  it("is unchanged for usage without a 1-hour split", () => {
    const sonnet = getPricingForModel("anthropic", "claude-sonnet-5-5");
    const tokens = { prompt_tokens: 10_000, cached_tokens: 0, completion_tokens: 0, cache_creation_input_tokens: 10_000 };
    expect(calculateCostFromTokens(tokens, sonnet)).toBeCloseTo(10_000 * 2.5 / M, 10);
  });
});

describe("1-hour cache write tracking", () => {
  const anthropicUsage = {
    input_tokens: 5, output_tokens: 7,
    cache_read_input_tokens: 100, cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
  };

  it("keeps the 1h count from a streamed message_start through merge and canonicalization", () => {
    const start = extractUsage({ type: "message_start", message: { usage: anthropicUsage } });
    const delta = extractUsage({ type: "message_delta", usage: { output_tokens: 42 } });
    const out = canonicalizeUsage(mergeUsage(start, delta));
    expect(out).toMatchObject({ prompt_tokens: 405, cached_tokens: 100, cache_creation_input_tokens: 300, cache_creation_1h_input_tokens: 200, completion_tokens: 42 });
  });

  it("keeps the 1h count from a non-streaming response", () => {
    const out = canonicalizeUsage(extractUsageFromResponse({ usage: anthropicUsage }));
    expect(out.cache_creation_1h_input_tokens).toBe(200);
  });

  it("adds no field when there are no 1-hour writes", () => {
    const out = canonicalizeUsage({ prompt_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 });
    expect(out).not.toHaveProperty("cache_creation_1h_input_tokens");
  });
});

describe("prices synced from models.dev", () => {
  let build, toPricing, getCatalogPricing, invalidateCatalog;
  let adapter;
  const upstream = {
    anthropic: { models: {
      "claude-sonnet-5-5": { cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } },
      "claude-haiku-5-5": { cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125,
        tiers: [{ input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625, tier: { type: "context", size: 100000 } }] } },
      "claude-no-cost": {},
    } },
  };
  const entries = [{ provider: "claude", model: "claude-sonnet-5-5", current: { contextWindow: 1000000, maxOutput: 128000 } }];

  beforeAll(async () => {
    ({ build, toPricing } = await import("../../src/lib/modelCatalog/sync.js"));
    ({ getCatalogPricing, invalidateCatalog } = await import("../../open-sse/providers/catalogOverride.js"));
    const { models, providers, prices } = build(upstream, entries);
    fs.writeFileSync(catalogFile, JSON.stringify({ v: 3, models, providers, prices }));
    invalidateCatalog();
  });

  afterAll(() => {
    adapter?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("maps models.dev cost, including a context tier, to the pricing shape", () => {
    expect(toPricing(upstream.anthropic.models["claude-haiku-5-5"].cost)).toEqual({
      input: 0.1, output: 0.5, reasoning: 0.5, cached: 0.01, cache_creation: 0.125,
      long_context: { threshold: 100000, input: 0.5, output: 2.5, reasoning: 2.5, cached: 0.05, cache_creation: 0.625 },
    });
    expect(toPricing(undefined)).toBeNull();
  });

  it("files prices under the upstream id and every local alias", () => {
    expect(getCatalogPricing("anthropic", "claude-sonnet-5-5")).toMatchObject({ cached: 0.1 });
    expect(getCatalogPricing("claude", "claude-sonnet-5-5")).toMatchObject({ cached: 0.1 });
    expect(getCatalogPricing("anthropic", "claude-no-cost")).toBeNull();
  });

  it("is preferred over the static tables by the pricing repo", async () => {
    const { getAdapter } = await import("../../src/lib/db/driver.js");
    adapter = await getAdapter();
    const { getPricingForModel: repoPricing } = await import("../../src/lib/db/repos/pricingRepo.js");
    const pricing = await repoPricing("anthropic", "claude-haiku-5-5");
    expect(pricing.long_context).toMatchObject({ threshold: 100000, input: 0.5 });
  });
});
