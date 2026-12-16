// Usage rows carry per-request timing; stats expose median/p90 per provider and model.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;
let adapter;
const originalDataDir = process.env.DATA_DIR;

const save = (extra = {}) =>
  db.saveRequestUsage({ provider: "openai", model: "gpt-4", tokens: { prompt_tokens: 10, completion_tokens: 5 }, ...extra });

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-latency-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("usage latency", () => {
  it("stores total latency and ttft; non-streaming keeps ttft NULL; no timing keeps both NULL", async () => {
    await save({ latencyMs: 1200, ttftMs: 300 });
    await save({ latencyMs: 800, tokens: { prompt_tokens: 1, completion_tokens: 1 } });
    await save({ tokens: { prompt_tokens: 2, completion_tokens: 2 } });
    expect(adapter.all(`SELECT latencyMs, ttftMs FROM usageHistory ORDER BY id`)).toEqual([
      { latencyMs: 1200, ttftMs: 300 },
      { latencyMs: 800, ttftMs: null },
      { latencyMs: null, ttftMs: null },
    ]);
  });

  it("saveUsageStats passes the timings through", async () => {
    const { saveUsageStats } = await import("open-sse/handlers/chatCore/requestDetail.js");
    saveUsageStats({ provider: "openai", model: "gpt-4", tokens: { prompt_tokens: 3, completion_tokens: 2 }, latencyMs: 450, ttftMs: 90, silent: true });
    for (let i = 0; i < 50 && !adapter.get(`SELECT 1 AS x FROM usageHistory`); i++) await new Promise((r) => setTimeout(r, 20));
    expect(adapter.get(`SELECT latencyMs, ttftMs FROM usageHistory`)).toEqual({ latencyMs: 450, ttftMs: 90 });
  });

  it("computes median and p90 per provider and model, ignoring NULL rows", async () => {
    // 5 timed rows (100..500), one row with ttft only, two rows without timings.
    for (const [i, ms] of [100, 200, 300, 400, 500].entries()) {
      await save({ latencyMs: ms, ttftMs: ms / 10, tokens: { prompt_tokens: 10 + i, completion_tokens: 5 } });
    }
    await save({ ttftMs: 5, tokens: { prompt_tokens: 50, completion_tokens: 5 } });
    await save({ tokens: { prompt_tokens: 60, completion_tokens: 5 } });
    await save({ model: "other", latencyMs: 40, tokens: { prompt_tokens: 70, completion_tokens: 5 } });
    await save({ provider: "anthropic", model: "claude", latencyMs: 10, ttftMs: 2, tokens: { prompt_tokens: 80, completion_tokens: 5 } });

    for (const period of ["24h", "7d", "all"]) {
      const s = await db.getUsageStats(period);
      // openai/gpt-4: latency 100..500 -> p50 300, p90 460 (interpolated); ttft 5,10,20,30,40,50 -> p50 25, p90 45
      expect(s.latencyByModel["gpt-4 (openai)"]).toEqual({
        latencyRequests: 5, latencyP50: 300, latencyP90: 460,
        ttftRequests: 6, ttftP50: 25, ttftP90: 45,
      });
      expect(s.latencyByModel["other (openai)"]).toEqual({
        latencyRequests: 1, latencyP50: 40, latencyP90: 40, ttftRequests: 0, ttftP50: null, ttftP90: null,
      });
      // provider openai: latency 40,100..500 (6 rows) -> p50 250, p90 450
      expect(s.latencyByProvider.openai).toMatchObject({ latencyRequests: 6, latencyP50: 250, latencyP90: 450 });
      expect(s.latencyByProvider.anthropic).toMatchObject({ latencyRequests: 1, latencyP50: 10, ttftP50: 2 });
    }
  });
});
