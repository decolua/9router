// Usage data must never hold a raw client API key: rows reference apiKeys.id.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

const RAW_A = "sk-machine-aaaaaa-11111111"; // key that still exists
const RAW_B = "sk-machine-bbbbbb-22222222"; // key that was deleted
const MASK_A = "sk-machi***1111";
const MASK_B = "sk-machi***2222";
const TOKENS = { prompt_tokens: 10, completion_tokens: 5 };

async function boot() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  await db.initDb();
  return { db, adapter: await getAdapter() };
}

function dumpUsage(adapter) {
  return JSON.stringify([adapter.all(`SELECT * FROM usageHistory`), adapter.all(`SELECT * FROM usageDaily`)]);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-id-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("usage rows reference api keys by id", () => {
  it("migration 002 backfills apiKeyId, clears raw keys, masks deleted-key rows, is idempotent", async () => {
    // Boot once, then rewind to the pre-002 shape: raw keys, no apiKeyId column.
    let { adapter } = await boot();
    adapter.run(`INSERT INTO apiKeys(id, key, name, createdAt) VALUES('kid-a', ?, 'Team A', '2026-01-01T00:00:00Z')`, [RAW_A]);
    adapter.exec(`DROP INDEX IF EXISTS idx_uh_keyid_ts`);
    adapter.exec(`ALTER TABLE usageHistory DROP COLUMN apiKeyId`);
    adapter.exec(`CREATE INDEX idx_uh_key_ts ON usageHistory(apiKey, timestamp)`);
    const ins = (key) => adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, apiKey, promptTokens, completionTokens, tokens) VALUES(?, 'openai', 'gpt-4', ?, 10, 5, '{}')`,
      [new Date().toISOString(), key]);
    ins(RAW_A); ins(RAW_A); ins(RAW_B); ins(null);
    const day = {
      requests: 4,
      byApiKey: {
        [`${RAW_A}|gpt-4|openai`]: { requests: 2, promptTokens: 20, completionTokens: 10, cachedTokens: 0, cost: 0, rawModel: "gpt-4", provider: "openai", apiKey: RAW_A },
        [`${RAW_B}|gpt-4|openai`]: { requests: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 0, cost: 0, rawModel: "gpt-4", provider: "openai", apiKey: RAW_B },
        "local-no-key|gpt-4|openai": { requests: 1, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: "gpt-4", provider: "openai", apiKey: null },
      },
    };
    adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES('2026-01-01', ?)`, [JSON.stringify(day)]);
    adapter.run(`UPDATE _meta SET value = '1' WHERE key = 'schemaVersion'`);

    ({ adapter } = await boot());

    const rows = adapter.all(`SELECT apiKeyId, apiKey FROM usageHistory ORDER BY id`);
    expect(rows).toEqual([
      { apiKeyId: "kid-a", apiKey: MASK_A },
      { apiKeyId: "kid-a", apiKey: MASK_A },
      { apiKeyId: null, apiKey: MASK_B }, // deleted key: masked label, no id
      { apiKeyId: null, apiKey: null },
    ]);
    const daily = JSON.parse(adapter.get(`SELECT data FROM usageDaily`).data);
    expect(Object.keys(daily.byApiKey).sort()).toEqual([
      "kid-a|gpt-4|openai", `${MASK_B}|gpt-4|openai`, "local-no-key|gpt-4|openai",
    ].sort());
    expect(daily.byApiKey["kid-a|gpt-4|openai"]).toMatchObject({ requests: 2, apiKeyId: "kid-a", apiKeyLabel: MASK_A });
    expect(daily.byApiKey["kid-a|gpt-4|openai"].apiKey).toBeUndefined();

    const dump = dumpUsage(adapter);
    expect(dump).not.toContain(RAW_A);
    expect(dump).not.toContain(RAW_B);

    const idx = adapter.all(`PRAGMA index_list(usageHistory)`).map((i) => i.name);
    expect(idx).toContain("idx_uh_keyid_ts");
    expect(idx).not.toContain("idx_uh_key_ts");

    // Running it again changes nothing.
    const before = dumpUsage(adapter);
    (await import("@/lib/db/migrations/002-usage-api-key-id.js")).default.up(adapter);
    expect(dumpUsage(adapter)).toBe(before);
  });

  it("migration 002 sums usageDaily buckets of different deleted keys that mask to the same label", async () => {
    const RAW_C = "sk-machine-cccccc-1111"; // same first 8 and last 4 chars as RAW_A
    let { adapter } = await boot();
    const bucket = (raw, requests, promptTokens, cost) => ({
      requests, promptTokens, completionTokens: 1, cachedTokens: 2, cost, rawModel: "gpt-4", provider: "openai", apiKey: raw,
    });
    adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES('2026-01-01', ?)`, [JSON.stringify({
      byApiKey: {
        [`${RAW_A}|gpt-4|openai`]: bucket(RAW_A, 2, 20, 0.5),
        [`${RAW_C}|gpt-4|openai`]: bucket(RAW_C, 3, 30, 0.25),
      },
    })]);
    adapter.run(`UPDATE _meta SET value = '1' WHERE key = 'schemaVersion'`);

    ({ adapter } = await boot());

    const { byApiKey } = JSON.parse(adapter.get(`SELECT data FROM usageDaily`).data);
    expect(Object.keys(byApiKey)).toEqual([`${MASK_A}|gpt-4|openai`]);
    expect(byApiKey[`${MASK_A}|gpt-4|openai`]).toMatchObject({
      requests: 5, promptTokens: 50, completionTokens: 2, cachedTokens: 4, cost: 0.75, apiKeyId: null, apiKeyLabel: MASK_A,
    });
    expect(dumpUsage(adapter)).not.toContain(RAW_C);
  });

  it("saveRequestUsage stores the key id and a masked label, never the raw key", async () => {
    const { db, adapter } = await boot();
    const key = await db.createApiKey("Team A", "machine1");
    const save = (apiKey) => db.saveRequestUsage({ provider: "openai", model: "gpt-4", connectionId: "c1", apiKey, tokens: TOKENS, endpoint: "/v1/chat" });

    await save(key.key);
    await save(RAW_B); // presented key unknown to apiKeys
    await save(undefined); // no key: unchanged "local-no-key" behaviour

    const rows = adapter.all(`SELECT apiKeyId, apiKey FROM usageHistory ORDER BY id`);
    expect(rows[0].apiKeyId).toBe(key.id);
    expect(rows[0].apiKey).not.toBe(key.key);
    expect(rows[1]).toEqual({ apiKeyId: null, apiKey: MASK_B });
    expect(rows[2]).toEqual({ apiKeyId: null, apiKey: null });

    const dump = dumpUsage(adapter);
    expect(dump).not.toContain(key.key);
    expect(dump).not.toContain(RAW_B);
    expect(Object.keys(JSON.parse(adapter.get(`SELECT data FROM usageDaily`).data).byApiKey)).toContain("local-no-key|gpt-4|openai");
  });

  it("stats group by key id and keep naming the key, also after it is deleted", async () => {
    const { db } = await boot();
    const key = await db.createApiKey("Team A", "machine1");
    for (let i = 0; i < 2; i++) {
      await db.saveRequestUsage({ provider: "openai", model: "gpt-4", apiKey: key.key, tokens: { prompt_tokens: 10 + i, completion_tokens: 5 }, endpoint: "/v1/chat" });
    }

    for (const period of ["24h", "7d"]) {
      const entries = Object.entries((await db.getUsageStats(period)).byApiKey);
      expect(entries).toHaveLength(1);
      const [groupKey, e] = entries[0];
      expect(groupKey.startsWith(`${key.id}|`)).toBe(true);
      expect(e).toMatchObject({ requests: 2, keyName: "Team A" });
      expect(e.apiKeyMasked).toBe(`${key.key.slice(0, 8)}***${key.key.slice(-4)}`);
    }

    await db.deleteApiKey(key.id);
    for (const period of ["24h", "7d"]) {
      const [e] = Object.values((await db.getUsageStats(period)).byApiKey);
      expect(e.requests).toBe(2);
      expect(e.keyName).toBe(e.apiKeyMasked); // deleted key: masked label, still one group
      expect(e.keyName).not.toContain(key.key);
    }
  });

  it("getApiKeyPeriodUsage sums usage by key id", async () => {
    const { db } = await boot();
    const a = await db.createApiKey("A", "machine1");
    const b = await db.createApiKey("B", "machine1");
    await db.saveRequestUsage({ provider: "openai", model: "gpt-4", apiKey: a.key, tokens: TOKENS });
    await db.saveRequestUsage({ provider: "openai", model: "gpt-4", apiKey: b.key, tokens: { prompt_tokens: 1, completion_tokens: 1 } });

    expect((await db.getApiKeyPeriodUsage(a.id, "never")).tokens).toBe(15);
    expect((await db.getApiKeyPeriodUsage(b.id, "never")).tokens).toBe(2);
  });
});
