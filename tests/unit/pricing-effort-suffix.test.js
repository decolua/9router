// Regression: usage rows keep effort/thinking-annotated ids ("gpt-6.1-sol(xhigh)").
// They must price at the base model's exact entry instead of falling through to a
// broader glob or null ($0).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let pricingRepo;
let usageRepo;
let constPricing;
let adapter;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pricing-suffix-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
  pricingRepo = await import("@/lib/db/repos/pricingRepo.js");
  usageRepo = await import("@/lib/db/repos/usageRepo.js");
  constPricing = await import("open-sse/providers/pricing.js");
});

afterAll(() => {
  try { adapter?.close?.(); } catch {}
  if (globalThis._dbAdapter) globalThis._dbAdapter = { instance: null, initPromise: null, logged: false };
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("getPricingForModel effort-suffix resolution", () => {
  it("prices an annotated model at its exact base rate, not a broader glob", async () => {
    const base = await pricingRepo.getPricingForModel("codex", "gpt-5.6-sol");
    const annotated = await pricingRepo.getPricingForModel("codex", "gpt-5.6-sol(xhigh)");
    expect(annotated).not.toBeNull();
    expect(annotated).toEqual(base);
    expect(annotated.input).toBe(5.00);
  });

  it("applies a base user override to annotated variants but keeps exact override priority", async () => {
    const baseOverride = { input: 8.88, output: 88.88 };
    const exactOverride = { input: 1.11, output: 11.11 };
    await pricingRepo.updatePricing({ codex: { "gpt-6-sol": baseOverride, "gpt-6-sol(max)": exactOverride } });
    expect(await pricingRepo.getPricingForModel("codex", "gpt-6-sol(xhigh)")).toEqual(baseOverride);
    expect(await pricingRepo.getPricingForModel("codex", "gpt-6-sol(max)")).toEqual(exactOverride);
  });

  it("resolves unannotated ids identically to the constants table", async () => {
    for (const model of ["gpt-5.6-sol", "claude-sonnet-4-5", "gpt-6-luna"]) {
      expect(await pricingRepo.getPricingForModel("codex", model))
        .toEqual(constPricing.getPricingForModel("codex", model));
    }
    // Registry upstreamModelId: gpt-5.6-sol-review -> gpt-5.6-sol
    expect(await pricingRepo.getPricingForModel("codex", "gpt-5.6-sol-review"))
      .toEqual(await pricingRepo.getPricingForModel("codex", "gpt-5.6-sol"));
  });

  it("stores the base model cost for annotated ids in usage", async () => {
    const tokens = { prompt_tokens: 1000, completion_tokens: 500 };
    await usageRepo.saveRequestUsage({
      timestamp: "2026-10-07T00:00:00.000Z",
      provider: "codex", model: "gpt-6-luna", tokens, status: "ok",
    });
    await usageRepo.saveRequestUsage({
      timestamp: "2026-10-07T00:00:01.000Z",
      provider: "codex", model: "gpt-6-luna(max)", tokens, status: "ok",
    });
    const rows = await usageRepo.getUsageHistory();
    const baseRow = rows.find((r) => r.model === "gpt-6-luna");
    const annotatedRow = rows.find((r) => r.model === "gpt-6-luna(max)");
    expect(baseRow).toBeTruthy();
    expect(annotatedRow).toBeTruthy();
    expect(annotatedRow.cost).toBeGreaterThan(0);
    expect(annotatedRow.cost).toBeCloseTo(baseRow.cost, 10);
  });
});
