// Resolver behavior for provider/model normalization. Mapping entries themselves
// are data; these cases protect the lookup paths that broke real usage rows:
//   - Codex virtual ids: covered in model-catalog-scope.test.js
//   - custom node -> catalog provider, qoder customModels name, family fallback
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-pricing-provider-"));
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");

const PRICE = (input, output, cached) => ({ input, output, reasoning: output, cached });
const prices = {
  "alibaba-cn:qwen4-35b-a3b": PRICE(0.06, 0.36, 0.003),
  "alibaba-cn:qwen4-max": PRICE(1.5, 4.5, 0.075),
  "alibaba-cn:glm-5.3-flashx": PRICE(0.3, 1.05, 0.085),
  "zai:glm-5.3-flash": PRICE(0.15, 0.5, 0.03),
  "zai:glm-5.1": PRICE(1.4, 4.4, 0.26),
  "kimi:kimi-k3.1-pro": PRICE(2, 10, 0.2),
  "tencent-tokenhub:glm-5.3-flash": PRICE(0.15, 0.5, 0.03),
  "tencent-tokenhub:deepseek-v4-pro": PRICE(1.74, 3.48, 0.145),
  "deepseek:deepseek-v4-pro": PRICE(0.66, 1.98, 0.022),
  "tencent-tokenhub:kimi-k3": PRICE(3, 15, 0.3),
  "tencent-tokenhub:hy3": PRICE(0.132, 0.528, 0.033),
  "tencent-tokenhub:hy4": PRICE(0.834, 2.501, 0.042),
  "openai:gpt-6.2-sol": PRICE(2, 10, 0.1),
};
fs.writeFileSync(catalogFile, JSON.stringify({ v: 4, models: {}, providers: {}, prices }));

let pricingRepo;
let nodesRepo;
let aliasRepo;
let db;
let adapter;

beforeAll(async () => {
  vi.resetModules();
  db = await import("@/lib/db/driver.js");
  adapter = await db.getAdapter();
  pricingRepo = await import("@/lib/db/repos/pricingRepo.js");
  nodesRepo = await import("@/lib/db/repos/nodesRepo.js");
  aliasRepo = await import("@/lib/db/repos/aliasRepo.js");
  const { invalidateCatalog } = await import("open-sse/providers/catalogOverride.js");
  invalidateCatalog();
});

afterAll(() => {
  try { adapter?.close?.(); } catch {}
  if (globalThis._dbAdapter) globalThis._dbAdapter = { instance: null, initPromise: null, logged: false };
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("provider/model pricing resolution", () => {
  it("maps an Alibaba MaaS custom node to alibaba-cn list prices", async () => {
    const id = "openai-compatible-responses-pricing-test";
    await nodesRepo.createProviderNode({
      id,
      type: "openai-compatible",
      prefix: "ali",
      apiType: "responses",
      baseUrl: "https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      name: "Alibaba key",
    });
    expect(await pricingRepo.getPricingForModel(id, "qwen4-35b-a3b"))
      .toEqual(prices["alibaba-cn:qwen4-35b-a3b"]);
    // Vendor prefix is stripped by catalog lookup: ZHIPU/GLM-5.3-FlashX -> glm-5.3-flashx.
    expect(await pricingRepo.getPricingForModel(id, "ZHIPU/GLM-5.3-FlashX"))
      .toEqual(prices["alibaba-cn:glm-5.3-flashx"]);
  });

  it("honours an explicit pricingProvider on a custom node", async () => {
    const id = "openai-compatible-responses-explicit-test";
    await nodesRepo.createProviderNode({
      id,
      type: "openai-compatible",
      prefix: "custom",
      apiType: "responses",
      baseUrl: "https://example.invalid/v1",
      name: "Explicit pricing",
      pricingProvider: "alibaba-cn",
    });
    expect(await pricingRepo.getPricingForModel(id, "qwen4-35b-a3b"))
      .toEqual(prices["alibaba-cn:qwen4-35b-a3b"]);
  });

  it("resolves qoder-cn opaque model ids through customModels display names", async () => {
    await aliasRepo.addCustomModel({
      providerAlias: "qdcn",
      id: "gfmodel",
      type: "llm",
      name: "GLM-5.3-Flash",
    });
    expect(await pricingRepo.getPricingForModel("qoder-cn", "gfmodel"))
      .toEqual(prices["zai:glm-5.3-flash"]);
  });

  it("uses exact vendor catalog prices before the stale wildcard table", async () => {
    // glm-5.3-flash previously hit PATTERN_PRICING["glm-5*"] ($1/$4/$0.50) here.
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "glm-5.3-flash"))
      .toEqual(prices["tencent-tokenhub:glm-5.3-flash"]);
    expect(await pricingRepo.getPricingForModel("qwenwork-enterprise", "qwen4-max"))
      .toEqual(prices["alibaba-cn:qwen4-max"]);
    expect(await pricingRepo.getPricingForModel("qwenwork-enterprise", "kimi-k3.1-pro"))
      .toEqual(prices["kimi:kimi-k3.1-pro"]);
  });

  it("maps codebuddy-cn to Tencent TokenHub before canonical vendor prices", async () => {
    // Both catalogs carry deepseek-v4-pro; CodeBuddy should use Tencent's list price.
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "deepseek-v4-pro"))
      .toEqual(prices["tencent-tokenhub:deepseek-v4-pro"]);
    // Tencent-only model names (hy*) and CodeBuddy's aliases.
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "hy3"))
      .toEqual(prices["tencent-tokenhub:hy3"]);
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "hy4-preview"))
      .toEqual(prices["tencent-tokenhub:hy4"]);
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "kimi-k3-1"))
      .toEqual(prices["tencent-tokenhub:kimi-k3"]);
    // Missing from TokenHub: still falls through to the canonical vendor catalog.
    expect(await pricingRepo.getPricingForModel("codebuddy-cn", "glm-5.1"))
      .toEqual(prices["zai:glm-5.1"]);
  });

  it("applies the codebuddy-cn TokenHub fallback to custom nodes inferred from baseUrl", async () => {
    const id = "openai-compatible-chat-codebuddy-test";
    await nodesRepo.createProviderNode({
      id,
      type: "openai-compatible",
      prefix: "cbtest",
      apiType: "chat",
      baseUrl: "https://copilot.tencent.com/v2",
      name: "CodeBuddy custom",
    });
    expect(await pricingRepo.getPricingForModel(id, "hy3"))
      .toEqual(prices["tencent-tokenhub:hy3"]);
  });

  it("resolves codex prices through the same provider pricing source config", async () => {
    expect(await pricingRepo.getPricingForModel("codex", "gpt-6.2-sol[1m]"))
      .toEqual(prices["openai:gpt-6.2-sol"]);
  });

  it("keeps free and unknown models on the existing fallback behavior", async () => {
    expect(await pricingRepo.getPricingForModel("openrouter", "cline-free/deepseek-v4.1-flash"))
      .toMatchObject({ input: 0, output: 0 });
    expect(await pricingRepo.getPricingForModel("unknown-provider", "does-not-exist"))
      .toBeNull();
  });
});
