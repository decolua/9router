import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let db;
const originalDataDir = process.env.DATA_DIR;

beforeEach(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-usage-"));
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const record = (apiKey, timestamp, prompt, completion) => db.saveRequestUsage({
  provider: "openai", model: "gpt-4", connectionId: "c1", apiKey, endpoint: "/v1/chat",
  timestamp: timestamp.toISOString(), tokens: { prompt_tokens: prompt, completion_tokens: completion },
});

describe("API key usage summaries", () => {
  it("splits usage by key and by local-midnight period boundaries", async () => {
    const now = new Date(2026, 5, 30, 12);
    const todayStart = new Date(2026, 5, 30);
    const monthStart = new Date(2026, 5, 1);
    await record("key-a", todayStart, 10, 5);
    await record("key-a", new Date(todayStart - 1), 20, 5);
    await record("key-a", monthStart, 30, 5);
    await record("key-a", new Date(monthStart - 1), 40, 5);
    await record("key-b", new Date(monthStart - 1), 7, 0);
    await record(null, todayStart, 999, 0);

    const usage = await db.getApiKeyUsageSummaries(now);

    expect([...usage.keys()].sort()).toEqual(["key-a", "key-b"]);
    const a = usage.get("key-a");
    expect(a.today).toMatchObject({ requests: 1, tokens: 15 });
    expect(a.last30d).toMatchObject({ requests: 3, tokens: 75 });
    expect(a.total).toMatchObject({ requests: 4, tokens: 120 });
    expect(a.total.cost).toBeGreaterThan(a.today.cost);
    expect(a.lastUsedAt).toBe(todayStart.toISOString());
    expect(usage.get("key-b").today).toEqual({ requests: 0, tokens: 0, cost: 0 });
  });

  it("GET /api/keys returns usage for keys without a limit, null when unused", async () => {
    const used = await db.createApiKey("used", "machine");
    const unused = await db.createApiKey("unused", "machine");
    await record(used.key, new Date(), 10, 5);

    const { GET } = await import("@/app/api/keys/route.js");
    const { keys } = await (await GET()).json();

    expect(keys.find((k) => k.id === used.id).usage.today).toMatchObject({ requests: 1, tokens: 15 });
    expect(keys.find((k) => k.id === unused.id).usage).toBeNull();
  });
});
