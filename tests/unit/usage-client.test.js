// Usage rows carry the detected client tool name, and stats expose byClient.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;
let adapter;
const originalDataDir = process.env.DATA_DIR;

const save = (client, prompt_tokens = 10, model = "gpt-4") =>
  db.saveRequestUsage({ provider: "openai", model, client, tokens: { prompt_tokens, completion_tokens: 5 }, endpoint: "/v1/chat" });

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-client-"));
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

describe("usage by client", () => {
  it("stores the client name on the row; undetected stays NULL", async () => {
    await save("claude");
    await save(undefined, 20);
    expect(adapter.all(`SELECT client FROM usageHistory ORDER BY id`)).toEqual([{ client: "claude" }, { client: null }]);
  });

  it("saveUsageStats passes the detected client through", async () => {
    const { saveUsageStats } = await import("open-sse/handlers/chatCore/requestDetail.js");
    saveUsageStats({ provider: "openai", model: "gpt-4", tokens: { prompt_tokens: 3, completion_tokens: 2 }, client: "codex", silent: true });
    for (let i = 0; i < 50 && !adapter.get(`SELECT 1 AS x FROM usageHistory`); i++) await new Promise((r) => setTimeout(r, 20));
    expect(adapter.get(`SELECT client FROM usageHistory`).client).toBe("codex");
  });

  it("byClient sums per client and groups NULL rows as unknown (24h and daily)", async () => {
    await save("claude", 10);
    await save("claude", 20);
    await save("codex", 5);
    await save(undefined, 7);

    for (const period of ["24h", "7d"]) {
      const { byClient } = await db.getUsageStats(period);
      const sum = (c) => Object.values(byClient).filter((e) => e.client === c).reduce((a, e) => ({ requests: a.requests + e.requests, prompt: a.prompt + e.promptTokens }), { requests: 0, prompt: 0 });
      expect(sum("claude")).toEqual({ requests: 2, prompt: 30 });
      expect(sum("codex")).toEqual({ requests: 1, prompt: 5 });
      expect(sum("unknown")).toEqual({ requests: 1, prompt: 7 });
      expect(Object.keys(byClient).every((k) => /^(claude|codex|unknown)\|gpt-4\|openai$/.test(k))).toBe(true);
    }
  });

  it("days written before the column existed count as unknown, and a half-split day gets its remainder", async () => {
    const model = (n, p) => ({ requests: n, promptTokens: p, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: "gpt-4", provider: "openai" });
    // Legacy day: byModel only.
    adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES('2026-01-01', ?)`, [JSON.stringify({ byModel: { "gpt-4|openai": model(4, 40) } })]);
    // Day with 3 requests, only 1 of them split by client.
    adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES('2026-01-02', ?)`, [JSON.stringify({
      byModel: { "gpt-4|openai": model(3, 30) },
      byClient: { "claude|gpt-4|openai": { ...model(1, 10), client: "claude" } },
    })]);

    const { byClient } = await db.getUsageStats("all");
    expect(byClient["unknown|gpt-4|openai"]).toMatchObject({ client: "unknown", requests: 6, promptTokens: 60 });
    expect(byClient["claude|gpt-4|openai"]).toMatchObject({ requests: 1, promptTokens: 10 });
  });
});
