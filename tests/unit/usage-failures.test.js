// Failed upstream attempts are recorded as zero-token "error" rows and never change success totals.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({ execute: executeMock, refreshCredentials: vi.fn().mockResolvedValue(null) })),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({ logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logError: vi.fn() })),
}));

let tempDir;
let db;
let adapter;
const originalDataDir = process.env.DATA_DIR;

const ok = (extra = {}) =>
  db.saveRequestUsage({ provider: "openai", model: "gpt-4", endpoint: "/v1/chat", tokens: { prompt_tokens: 10, completion_tokens: 5 }, ...extra });
const fail = (status, extra = {}) =>
  db.saveRequestFailure({ provider: "openai", model: "gpt-4", endpoint: "/v1/chat", status, ...extra });

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-failures-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  executeMock.mockReset();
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

describe("failure rows", () => {
  it("records status, zero tokens/cost, and nothing from the error itself", async () => {
    await fail(429, { connectionId: "c1", apiKey: "sk-test-key", message: "SECRET upstream body", error: "SECRET", body: { prompt: "SECRET" } });
    const row = adapter.get(`SELECT * FROM usageHistory`);
    expect(row).toMatchObject({
      provider: "openai", model: "gpt-4", connectionId: "c1", apiKey: "sk-test-key", endpoint: "/v1/chat",
      promptTokens: 0, completionTokens: 0, cost: 0, status: "error", errorStatus: 429,
    });
    expect(JSON.stringify(row)).not.toContain("SECRET");
    // Failures never touch the rollup or the lifetime counter.
    expect(adapter.all(`SELECT * FROM usageDaily`)).toEqual([]);
    expect(adapter.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`)).toBeUndefined();
  });

  it("success totals, byModel, charts, history, logs and key quota are unchanged by failure rows", async () => {
    const key = await db.createApiKey("K", "machine1");
    await ok({ apiKey: key.key });
    const snapshot = async () => {
      const out = {};
      for (const period of ["24h", "7d", "all"]) {
        const { errorsByProvider, errorsByModel, ...rest } = await db.getUsageStats(period);
        out[period] = rest;
      }
      return JSON.stringify({
        out,
        chart: [await db.getChartData("24h"), await db.getChartData("7d")],
        history: await db.getUsageHistory(),
        logs: await db.getRecentLogs(50),
        quota: await db.getApiKeyPeriodUsage(key.key, "never"),
        recent: await db.getActiveRequests(),
      });
    };
    const before = await snapshot();
    await fail(502); await fail(429, { apiKey: key.key }); await fail(500);
    expect(await snapshot()).toBe(before);

    const stats = await db.getUsageStats("24h");
    expect(stats.byProvider.openai.requests).toBe(1); // successful requests only
    expect(stats.byModel["gpt-4 (openai)"].requests).toBe(1);
    expect(stats.totalRequests).toBe(1);
  });

  it("errorsByProvider / errorsByModel count attempts, failures and statuses", async () => {
    await ok(); await ok(); await ok();
    await fail(502); await fail(502); await fail(429);
    await db.saveRequestUsage({ provider: "anthropic", model: "claude", tokens: { prompt_tokens: 1, completion_tokens: 1 } });
    await db.saveRequestFailure({ provider: "anthropic", model: "claude", status: 500 });

    for (const period of ["24h", "7d", "all"]) {
      const s = await db.getUsageStats(period);
      expect(s.errorsByProvider.openai).toEqual({ requests: 6, failed: 3, byStatus: { 502: 2, 429: 1 } });
      expect(s.errorsByProvider.anthropic).toEqual({ requests: 2, failed: 1, byStatus: { 500: 1 } });
      expect(s.errorsByModel["gpt-4 (openai)"]).toEqual({ requests: 6, failed: 3, byStatus: { 502: 2, 429: 1 } });
    }
  });
});

describe("handleChatCore failure recording", () => {
  const options = () => {
    const body = { model: "gpt-4", messages: [{ role: "user", content: "hi" }], stream: false };
    return {
      body, modelInfo: { provider: "openai", model: "gpt-4" }, credentials: { apiKey: "sk-up" },
      clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: {} },
      connectionId: "conn-1", apiKey: "sk-client", log: { debug() {}, info() {}, warn() {}, error() {} },
    };
  };
  const rows = async () => {
    await new Promise((r) => setTimeout(r, 100));
    return adapter.all(`SELECT provider, model, connectionId, endpoint, status, errorStatus, promptTokens, cost FROM usageHistory`);
  };

  it("records a non-ok upstream response and a transport error; not a client abort", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

    executeMock.mockResolvedValueOnce({ response: new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 }), url: "u", headers: {}, transformedBody: {} });
    expect((await handleChatCore(options())).success).toBe(false);
    executeMock.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await handleChatCore(options())).status).toBe(502);
    executeMock.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    expect((await handleChatCore(options())).status).toBe(499);

    expect(await rows()).toEqual([
      { provider: "openai", model: "gpt-4", connectionId: "conn-1", endpoint: "/v1/chat/completions", status: "error", errorStatus: 429, promptTokens: 0, cost: 0 },
      { provider: "openai", model: "gpt-4", connectionId: "conn-1", endpoint: "/v1/chat/completions", status: "error", errorStatus: 502, promptTokens: 0, cost: 0 },
    ]);
  });
});
