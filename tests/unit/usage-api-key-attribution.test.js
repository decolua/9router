import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  vi.stubEnv("DATA_DIR", tempDir);
  vi.stubGlobal("_dbAdapter", undefined);
  vi.stubGlobal("_recentRing", undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  global._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Usage stats API key attribution", () => {
  it("keeps each image request visible without adding tokens or exposing its key", async () => {
    const entry = {
      provider: "antigravity", model: "gemini-3.1-flash-image", endpoint: "/v1/images/generations",
      timestamp: new Date().toISOString(), apiKey: "local-image-test-key", status: "success", tokens: {},
    };
    await db.saveRequestUsage({ ...entry });
    await db.getActiveRequests();
    await db.saveRequestUsage({ ...entry });
    await db.saveRequestUsage({ ...entry, endpoint: `/api${entry.endpoint}` });
    await db.saveRequestUsage({ ...entry, model: "chat", endpoint: "/v1/chat/completions" });

    const stats = await db.getUsageStats("24h");
    const live = await db.getActiveRequests();
    for (const rows of [stats.recentRequests, live.recentRequests]) {
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.model === entry.model)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(entry.apiKey);
    }
    expect(Object.values(stats.byApiKey).find((row) => row.rawModel === entry.model)).toMatchObject({
      requests: 3, promptTokens: 0, completionTokens: 0, cost: 0,
    });
    const logs = await db.getRecentLogs();
    expect(logs.filter((line) => line.includes(entry.model))).toHaveLength(3);
    expect(logs.join("\n")).not.toContain(entry.apiKey);
  });

  it("keeps API keys with the same masked prefix in separate buckets", async () => {
    const apiKeyA = "sk-machine-aaaaaa-11111111";
    const apiKeyB = "sk-machine-bbbbbb-22222222";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    const apiKeyEntries = Object.values(stats.byApiKey);

    expect(apiKeyEntries).toHaveLength(2);

    expect(
      apiKeyEntries
        .map((entry) => entry.promptTokens)
        .sort((a, b) => a - b)
    ).toEqual([10, 20]);
  });
});
