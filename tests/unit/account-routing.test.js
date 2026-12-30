import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readRouting, validateRouting } from "@/shared/utils/accountRouting.js";
import { invalidateQuota, kiroRoutingQuota, quotaForModel, quotaSnapshot } from "@/sse/services/routingQuota.js";
import { getProviderCredentials, markAccountUnavailable } from "@/sse/services/auth.js";
import { BaseExecutor } from "open-sse/executors/base.js";
import { CodexExecutor } from "open-sse/executors/codex.js";
import { errorResponse, parseUpstreamError } from "open-sse/utils/error.js";

const db = vi.hoisted(() => ({ accounts: [], usage: {}, keys: [] }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async ({ provider, isActive }) => db.accounts.filter(c => c.provider === provider && (!isActive || c.isActive)),
  getProviderConnectionById: async id => db.accounts.find(c => c.id === id),
  updateProviderConnection: async (id, changes) => Object.assign(db.accounts.find(c => c.id === id), changes),
  getSettings: async () => ({ fallbackStrategy: "round-robin" }),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeys: async () => db.keys }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: async connection => ({ connection }) }));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: vi.fn(async id => db.usage[id]),
  getUsageForProvider: vi.fn(async connection => db.usage[connection.accessToken]),
}));

const model = "gpt-5";
const at = hours => new Date(Date.now() + hours * 3600000).toISOString();
const usage = (remaining, hours) => ({ quotas: { weekly: { used: 100 - remaining, total: 100, resetAt: at(hours) } } });
const smart = { provider: "codex", mode: "smart", primary: ["A"], pool: "shared" };
const policy = rule => ({ mode: "restricted", providers: [rule] });
const context = rule => ({ keyId: "bryan", routing: policy(rule), borrowed: new Set() });
const select = (rule = smart, options = {}, exclude = new Set()) => getProviderCredentials("cx", exclude, model,
  { preferredConnectionId: "B", keyAccess: context(rule), ...options });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  db.accounts = [..."ABCDE"].map(id => ({ id, provider: "codex", accessToken: id, isActive: true, sharing: { mode: "shared" } }));
  db.usage = { A: usage(0, 96), B: usage(80, 72), C: usage(90, 48), D: usage(50, 36), E: usage(50, 18) };
  db.keys = [];
});
afterEach(() => {
  for (const id of "ABCDE") invalidateQuota(id);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("account routing through real credential selection", () => {
  it("Bryan uses A despite reserve and preferred B, borrows C or E, and returns after reset", async () => {
    db.usage.A = usage(1, 1);
    expect((await select()).connectionId).toBe("A");
    await markAccountUnavailable("A", 429, "usage limit", "codex", model, Date.parse(at(1)), true);
    expect(await select({ ...smart, strategy: "quota" })).toMatchObject({ connectionId: "C", routing: { path: "fallback" } });
    expect((await select()).connectionId).toBe("E");
    vi.setSystemTime(Date.parse(at(1.1)));
    db.usage.A = usage(75, 12);
    expect((await select()).connectionId).toBe("A");
  });

  it("Kobas follows D, E before the external pool; a missing assignment does not authorize loans", async () => {
    const rule = { ...smart, primary: ["D", "E"] };
    expect((await select(rule)).connectionId).toBe("D");
    db.usage.D = usage(0, 36);
    invalidateQuota("D");
    expect((await select(rule)).connectionId).toBe("E");
    db.usage.E = usage(0, 18);
    invalidateQuota("E");
    expect((await select(rule)).connectionId).toBe("C");
    db.accounts.pop();
    expect(await select(rule)).toBeNull();
  });

  it("uses startup stream quota errors to advance through both primaries before borrowing", async () => {
    const rule = { ...smart, primary: ["D", "E"], pool: "unassigned" };
    db.keys = [{ routing: policy({ ...smart, primary: ["C"] }) }];
    const keyAccess = context(rule);
    const excluded = new Set();
    const codex = new CodexExecutor();
    const upstream = vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => ({
      response: new Response('data: {"type":"error","error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      }),
    }));

    for (const id of rule.primary) {
      const credentials = await select(rule, { keyAccess }, excluded);
      expect(credentials).toMatchObject({ connectionId: id, routing: { path: "primary" } });
      const { response } = await codex.execute({ body: { input: "hi" }, stream: true, credentials });
      const failure = await parseUpstreamError(response, codex);
      expect(failure.usageExhausted).toBe(true);
      const lock = await markAccountUnavailable(id, failure.statusCode, failure.message, "codex", model,
        failure.resetsAtMs, failure.usageExhausted);
      expect(lock.shouldFallback).toBe(true);
      excluded.add(id);
    }

    expect(await select(rule, { keyAccess }, excluded)).toMatchObject({ connectionId: "B", routing: { path: "fallback" } });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("strict returns 429 with reliable recovery; transient 429 and unknown quota never authorize fallback", async () => {
    const result = await select({ mode: "strict", provider: "codex", primary: ["A"] });
    expect(result.denied.status).toBe(429);
    expect(result.denied.headers.get("retry-after")).toBe(String(96 * 3600));
    db.usage.A = null;
    await markAccountUnavailable("A", 429, "slow down", "codex", model);
    expect(await select(smart, {}, new Set(["A"]))).toBeNull();
  });

  it("intersects explicit pools, sharing permissions, locks, reserve and model availability", async () => {
    const rule = { ...smart, pool: "selected", accounts: ["B", "D", "E"] };
    db.accounts[4].sharing = { mode: "selected", keyIds: ["aby"] };
    db.accounts[3].sharing.reserve = 50;
    expect((await select(rule)).connectionId).toBe("B");
    db.accounts[1].providerSpecificData = { enabledModels: ["other"] };
    expect((await select(rule)).denied.status).toBe(429);
    db.accounts[4].sharing.keyIds.push("bryan");
    db.accounts[4][`modelLock_${model}`] = at(1);
    expect((await select(rule)).denied.status).toBe(429);
  });

  it("excludes unverified, already borrowed and assigned accounts, caps attempts", async () => {
    db.usage.B = null;
    db.keys = [{ routing: policy({ ...smart, primary: ["C", "D"] }) }];
    const keyAccess = context({ ...smart, pool: "unassigned" });
    expect((await select(smart, { keyAccess })).connectionId).toBe("E");
    expect((await select(smart, { keyAccess })).denied.status).toBe(429);
    keyAccess.borrowed = new Set(["x", "y", "z", "w"]);
    expect((await select(smart, { keyAccess })).denied.status).toBe(429);
  });

  it("protects private accounts even on inherited routes; enforces provider and key limits on retry", async () => {
    db.accounts.forEach(c => { c.sharing = { mode: "private" }; });
    expect(await getProviderCredentials("codex", null, model, { preferredConnectionId: "C" })).toBeNull();
    expect((await getProviderCredentials("openai", null, model, { keyAccess: context(smart) })).denied.status).toBe(403);
    const keyAccess = { ...context(smart), revalidate: async () => new Response(null, { status: 429 }) };
    expect((await select(smart, { keyAccess }, new Set(["A"]))).denied.status).toBe(429);
  });
});

describe("quota windows and freshness", () => {
  it("uses the tightest applicable window, skips bad reset dates and waits for all blocking windows", () => {
    const q = usage(90, 12);
    q.quotas.session = { remainingPercentage: 3, resetAt: at(2) };
    q.quotas.spark_session = { remainingPercentage: 0, resetAt: at(4) };
    expect(quotaForModel(q, model, "weekly")).toEqual({ remaining: 3, reset: Date.parse(at(12)) });
    expect(quotaForModel(q, "codex-spark").remaining).toBe(0);
    q.quotas.session.remainingPercentage = 0;
    q.quotas.weekly.used = 100;
    expect(quotaForModel(q, model).recovery).toBe(Date.parse(at(12)));
    expect(quotaForModel(usage(80, -1), model)).toBeNull();
  });

  it("coalesces concurrent probes, expires at reset before TTL, and invalidates in-flight measurements", async () => {
    const read = vi.fn(async () => usage(90, 0.01));
    const get = () => quotaSnapshot(db.accounts[0], 60, read);
    await Promise.all([get(), get(), get()]);
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 37000);
    await get();
    expect(read).toHaveBeenCalledTimes(2);
    invalidateQuota("A");
    const pending = get();
    invalidateQuota("A");
    expect(await pending).toBeNull();
  });

  it("fails closed on broken policies, duplicate primaries and wrong provider ownership", () => {
    expect(readRouting(null).mode).toBe("inherit");
    for (const raw of ["{", "null", "{}", JSON.stringify(policy({ ...smart, primary: [] }))]) expect(readRouting(raw).mode).toBe("invalid");
    expect(() => validateRouting(policy({ ...smart, primary: ["A", "A"] }))).toThrow();
    expect(() => validateRouting(policy(smart), () => false)).toThrow();
  });
});

describe("Kiro Smart Fallback", () => {
  const kiro = { provider: "kiro", mode: "smart", primary: ["A", "B"], pool: "unassigned" };
  const kiroUsage = (used, total, hours) => ({ quotas: { agentic_request: { used, total, resetAt: hours == null ? null : at(hours) } } });
  const getKiro = (rule = kiro, keyAccess = context(rule), excluded = new Set()) => getProviderCredentials("kiro", excluded, model, { keyAccess });

  beforeEach(() => {
    db.accounts.forEach(c => Object.assign(c, { provider: "kiro", authType: "api_key" }));
    db.usage = { A: kiroUsage(1, 5, 5), B: kiroUsage(1, 5, 4), C: kiroUsage(1, 10, 1), D: kiroUsage(5, 10, 2), E: kiroUsage(1, 10, 3) };
  });

  it("validates supported rules and rejects Codex-only windows and unsupported providers", () => {
    expect(validateRouting(policy(kiro))).toEqual(policy(kiro));
    expect(() => validateRouting(policy({ ...kiro, resetWindow: "weekly" }))).toThrow(/reset window/i);
    expect(() => validateRouting(policy({ ...kiro, provider: "openai", strategy: "quota" }))).toThrow(/strategy/i);
  });

  it("uses ordered primaries, excludes Kiro assignments, then ranks verified unassigned accounts", async () => {
    db.keys = [
      { routing: policy({ ...kiro, primary: ["C"] }) },
      { routing: policy({ ...smart, primary: ["D"] }) },
    ];
    expect((await getKiro()).connectionId).toBe("A");
    db.usage.A = kiroUsage(6, 5, 5); // Metered usage can overshoot a limit.
    invalidateQuota("A");
    expect((await getKiro()).connectionId).toBe("B");
    db.usage.B = kiroUsage(5, 5, 4);
    invalidateQuota("B");
    expect(await getKiro()).toMatchObject({ connectionId: "D", routing: { path: "fallback" } });
    expect((await getKiro({ ...kiro, strategy: "quota" })).connectionId).toBe("E");
    vi.setSystemTime(Date.parse(at(6)));
    db.usage.A = kiroUsage(1, 5, 5);
    expect((await getKiro()).connectionId).toBe("A");
  });

  it("refreshes quota evidence on a Kiro rejection and never borrows on temporary throttling alone", async () => {
    const rule = { ...kiro, primary: ["A"] };
    const keyAccess = context(rule);
    const tried = new Set(["A"]);
    expect((await getKiro(rule, keyAccess)).connectionId).toBe("A");
    expect(await markAccountUnavailable("A", 429, "slow down", "kiro", model, null, false, true)).not.toHaveProperty("usageExhausted");
    expect(await getKiro(rule, keyAccess, tried)).toBeNull();
    db.usage.A = kiroUsage(5, 5, 5);
    expect(await markAccountUnavailable("A", 429, "limit", "kiro", model, null, false, true)).toMatchObject({ usageExhausted: true });
    expect(await getKiro(rule, keyAccess, tried)).toMatchObject({ connectionId: "C", routing: { path: "fallback" } });
  });

  it("does not borrow against malformed, stale, or ambiguous trial quota", () => {
    expect(kiroRoutingQuota(kiroUsage(undefined, 5, 5))).toBeNull();
    expect(kiroRoutingQuota(kiroUsage(1, 5, -1))).toBeNull();
    const usage = kiroUsage(5, 5, 2);
    usage.quotas.agentic_request_freetrial = { used: 1, total: 2, resetAt: at(1) };
    expect(kiroRoutingQuota(usage)).toBeNull();
    usage.quotas.agentic_request_freetrial.used = 2;
    expect(kiroRoutingQuota(usage)).toEqual({ remaining: 0, recovery: Date.parse(at(2)) });
    expect(kiroRoutingQuota(kiroUsage(1, 5, null))).toEqual({ remaining: 80, reset: Infinity });
  });
});

describe("manual Smart Fallback for providers without quota ranking", () => {
  const rule = { provider: "openai", mode: "smart", primary: ["A", "B"], pool: "selected", accounts: ["E", "C", "D"] };
  const selectManual = (keyAccess, excluded, exhaustedConnectionIds) =>
    getProviderCredentials("openai", excluded, model, { keyAccess, exhaustedConnectionIds });

  beforeEach(() => {
    db.accounts.forEach(c => { c.provider = "openai"; });
    db.accounts[4].sharing = { mode: "private" };
  });

  it("needs explicit exhaustion from every primary before selecting ordered, authorized backups", async () => {
    expect(validateRouting(policy(rule))).toEqual(policy(rule));
    const key = context(rule);
    const excluded = new Set();
    const exhausted = new Set();
    const failQuota = async id => {
      const upstream = Response.json({ error: { code: "insufficient_quota", message: "No quota left" } }, { status: 429 });
      const failure = await parseUpstreamError(upstream, new BaseExecutor("openai"));
      expect(await markAccountUnavailable(id, failure.statusCode, failure.message, "openai", model, null,
        failure.usageExhausted, true)).toMatchObject({ usageExhausted: true });
      excluded.add(id);
      exhausted.add(id);
    };
    expect((await selectManual(key, excluded)).connectionId).toBe("A");
    await failQuota("A");
    expect((await selectManual(key, excluded)).connectionId).toBe("B");
    vi.setSystemTime(Date.now() + 60_000); // A's temporary retry cooldown expires while B is running.
    await failQuota("B");
    expect(await selectManual(key, excluded, exhausted)).toMatchObject({ connectionId: "C", routing: { path: "fallback" } });
    await failQuota("C");
    expect((await selectManual(key, excluded, exhausted)).connectionId).toBe("D");
    expect((await selectManual(key, excluded, exhausted)).denied.status).toBe(429);

    vi.setSystemTime(Date.now() + 60_000);
    expect((await selectManual(context(rule), new Set())).connectionId).toBe("A");
  });

  it("uses configured order instead of upstream priority for selected backups", async () => {
    const selected = { ...rule, primary: ["A"], accounts: ["D", "C"] };
    await markAccountUnavailable("A", 402, "confirmed quota", "openai", model, null, true, true);
    expect((await selectManual(context(selected), new Set(["A"]))).connectionId).toBe("D");
  });

  it("does not treat throttling, synthesized permissions errors, outages, or request errors as quota exhaustion", async () => {
    for (const response of [
      Response.json({ error: { code: "rate_limit_exceeded", message: "Quota exhausted" } }, { status: 429 }),
      Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 429 }),
      errorResponse(403, "Forbidden"),
      Response.json({ error: { code: "insufficient_quota" } }, { status: 503 }),
    ]) expect(await parseUpstreamError(response)).not.toHaveProperty("usageExhausted");
    const key = context({ ...rule, primary: ["A"] });
    await markAccountUnavailable("A", 429, "Slow down", "openai", model, null, false, true);
    expect(await selectManual(key, new Set(["A"]))).toBeNull();
  });
});
