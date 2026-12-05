import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { GET as keys } from "@/app/api/usage/keys/route";
import { GET as stats } from "@/app/api/usage/stats/route";

vi.mock("@/lib/usageDb", () => import("@/lib/db/repos/usageRepo.js"));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => ({ all: (sql, params = []) => db.prepare(sql).all(...params) }),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeys: () => db.prepare("SELECT * FROM apiKeys").all(),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: () => [] }));
vi.mock("@/lib/db/repos/nodesRepo.js", () => ({ getProviderNodes: () => [] }));

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());
db.exec(`
  CREATE TABLE apiKeys(id TEXT, name TEXT, key TEXT, createdAt TEXT);
  INSERT INTO apiKeys VALUES ('a','Team','secret-key-one','1'), ('b','Team','secret-key-two','2'), ('c','Idle','unused','3');
  CREATE TABLE usageHistory(id INTEGER PRIMARY KEY, apiKey TEXT, timestamp TEXT, model TEXT,
    provider TEXT, connectionId TEXT, endpoint TEXT, promptTokens INTEGER, completionTokens INTEGER,
    cost REAL, tokens TEXT, status TEXT, meta TEXT);
`);
const now = new Date().toISOString();
const insert = db.prepare(`INSERT INTO usageHistory VALUES
  (NULL, ?, ?, ?, 'provider', 'conn', '/chat', 10, 2, 0.25, '{"prompt_tokens":10,"completion_tokens":2}', 'ok', '{}')`);
insert.run("secret-key-one", now, "first");
insert.run("secret-key-one", now, "second");
insert.run("secret-key-one", "2000-01-01T00:00:00.000Z", "old");
insert.run("secret-key-two", now, "other");
insert.run(null, now, "local");

const request = (query) => new Request("http://localhost/?" + query);

it("aggregates across models and keeps unused and same-name keys distinct", async () => {
  const data = await (await keys(request(""))).json();
  expect(data.period).toBe("7d");
  expect(data.keys).toEqual([
    { keyId: "a", keyName: "Team", requests: 2, promptTokens: 20, completionTokens: 4, cost: 0.5, lastUsed: now },
    expect.objectContaining({ keyId: "b", requests: 1 }),
    expect.objectContaining({ keyId: "c", requests: 0, cost: 0, lastUsed: null }),
  ]);
  expect(JSON.stringify(data)).not.toContain("secret-key");
});

it.each(["today", "24h", "7d", "30d", "60d", "all"])("scopes summary and stats for %s", async period => {
  const req = request("keyId=a&period=" + period);
  const summary = await (await keys(req)).json();
  const data = await (await stats(req)).json();
  expect(summary.keys).toHaveLength(1);
  expect(data.totalRequests).toBe(period === "all" ? 3 : 2);
  expect(data.totalCost).toBe(summary.keys[0].cost);
  expect(data.last10Minutes.reduce((n, row) => n + row.requests, 0)).toBe(2);
  expect(data.recentRequests.length).toBeGreaterThan(0);
  expect(JSON.stringify(data)).not.toMatch(/secret-key|other|local/);
});

it("preserves unfiltered dashboard totals", async () => {
  const data = await (await stats(request("period=24h"))).json();
  expect(data.totalRequests).toBe(4);
});

it.each(["keyId=", "keyId=a&keyId=b", "period=invalid", "keyId=missing"])("rejects %s", async query => {
  for (const handler of [keys, stats]) {
    expect((await handler(request(query))).status).toBe(query === "keyId=missing" ? 404 : 400);
  }
});
