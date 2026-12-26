import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { GET as chart } from "@/app/api/usage/chart/route";
import { GET as claudeShares } from "@/app/api/usage/claude-shares/route";

const RESET = new Date(Date.now() + 2 * 86_400_000).toISOString();
const quota = vi.hoisted(() => vi.fn());
const db = new DatabaseSync(":memory:");
afterAll(() => db.close());
vi.mock("@/lib/usageDb", () => import("@/lib/db/repos/usageRepo.js"));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: () => ({ all: (sql, params = []) => db.prepare(sql).all(...params) }),
}));
vi.mock("@/lib/db/index.js", () => ({
  getApiKeys: async () => [{ id: "a", name: "ann", key: "sk-ann" }, { id: "b", name: "bob", key: "sk-bob" }],
  getProviderConnections: async () => [{ id: "conn-secret", name: "owner@example.com" }],
}));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ GET: quota }));

const today = new Date();
const dateKey = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
db.exec(`
  CREATE TABLE usageHistory(timestamp TEXT, provider TEXT, connectionId TEXT, apiKey TEXT, promptTokens INTEGER, completionTokens INTEGER, cost REAL);
  CREATE TABLE usageDaily(dateKey TEXT, data TEXT);
`);
const insert = db.prepare("INSERT INTO usageHistory VALUES (?, ?, ?, ?, 10, 2, ?)");
insert.run(today.toISOString(), "claude", "conn-secret", "sk-ann", 3);
insert.run(today.toISOString(), "claude", "conn-secret", null, 1);
insert.run(today.toISOString(), "claude", "another-account", "sk-bob", 50);
insert.run(today.toISOString(), "openai", "conn-secret", "sk-bob", 50);
insert.run("2000-01-01T00:00:00.000Z", "claude", "conn-secret", "sk-bob", 50);
const entry = (apiKey, cost) => ({ apiKey, requests: 1, promptTokens: 10, completionTokens: 2, cost });
db.prepare("INSERT INTO usageDaily VALUES (?, ?)").run(dateKey, JSON.stringify({ cost: 54, byApiKey: { 1: entry("sk-ann", 3), 2: entry("sk-bob", 50), 3: entry(null, 1) } }));

it.each(["24h", "7d", "all"])("charts each API key on its own for %s", async (period) => {
  const text = await (await chart(new Request(`http://localhost/?groupBy=key&period=${period}`))).text();
  const cost = Object.fromEntries(JSON.parse(text).map(({ name, points }) => [name, points.reduce((sum, point) => sum + point.cost, 0)]));
  expect(cost).toEqual({ ann: 3, bob: period === "24h" ? 100 : 50 });
  expect(text).not.toContain("sk-");
});

it("divides the weekly Claude limit by what each key spent on that account this week", async () => {
  quota.mockImplementation(async () => Response.json({ plan: "secret plan", quotas: { "weekly (7d)": { used: 40, total: 100, resetAt: RESET } } }));
  const text = await (await claudeShares()).text();
  expect(JSON.parse(text)).toEqual([{ used: 40, resetAt: RESET, byKey: { a: 30, b: 0 } }]);
  expect(text).not.toMatch(/sk-|owner@|conn-secret|secret plan/);
  await claudeShares();
  expect(quota).toHaveBeenCalledTimes(1);
});
