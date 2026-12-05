import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  SNAPSHOT_CONFIG, classifyWindow, getQuotaSnapshot, maskLabel, normalizeQuota, normalizeUsage, resetQuotaSnapshotCache,
} from "@/shared/services/quotaSnapshot.js";

const SEC = 1000;
const T0 = Date.parse("2026-11-30T00:00:00Z");
const conn = (id, provider = "codex", name = `acct-${id}`) => ({ id, provider, name, isActive: true });
const codexUsage = {
  plan: "pro", limitReached: false,
  quotas: {
    session: { used: 40, total: 100, remaining: 60, resetAt: "2026-11-30T05:00:00.000Z", unlimited: false },
    weekly: { used: 70, total: 100, remaining: 30, resetAt: "2026-12-05T00:00:00.000Z", unlimited: false },
  },
};

function makeDeps({ conns, usage = codexUsage, clock }) {
  return {
    now: () => clock.t,
    getProviderConnections: async () => conns,
    fetchUsage: vi.fn(async (c) => (typeof usage === "function" ? usage(c) : usage)),
  };
}

beforeEach(() => resetQuotaSnapshotCache());

describe("normalizing what a provider sends", () => {
  it("gives every quota the same shape, with percentages and a window class", () => {
    expect(normalizeUsage(codexUsage)).toEqual({
      plan: "pro", limitReached: false,
      quotas: {
        session: { window: "fiveHour", used: 40, total: 100, remaining: 60, usedPercent: 40, remainingPercent: 60, unlimited: false, resetAt: "2026-11-30T05:00:00.000Z" },
        weekly: { window: "weekly", used: 70, total: 100, remaining: 30, usedPercent: 70, remainingPercent: 30, unlimited: false, resetAt: "2026-12-05T00:00:00.000Z" },
      },
    });
  });

  it("derives what a provider leaves out", () => {
    const q = normalizeQuota("monthly", { used: 25, total: 200, resetAt: Date.parse("2026-12-01T00:00:00Z") });
    expect(q).toMatchObject({ remaining: 175, usedPercent: 13, remainingPercent: 87, window: null, resetAt: "2026-12-01T00:00:00.000Z" });
    expect(normalizeQuota("session", { remainingPercentage: 30 })).toMatchObject({ usedPercent: 70, remainingPercent: 30 });
  });

  it("has no percentage for an unlimited or unstarted quota", () => {
    expect(normalizeQuota("session", { unlimited: true })).toMatchObject({ unlimited: true, usedPercent: null, remainingPercent: null });
    expect(normalizeQuota("session", { used: 0, total: 100, resetAt: null })).toMatchObject({ usedPercent: 0, resetAt: null });
  });

  it("sorts provider quota keys into the 5h and weekly windows", () => {
    for (const key of ["session", "session (5h)", "review_session", "5h limit"]) expect(classifyWindow(key), key).toBe("fiveHour");
    // weekly wins over a 5h-looking word in the same key
    for (const key of ["weekly", "weekly sonnet (7d)", "spark_weekly", "7d session"]) expect(classifyWindow(key), key).toBe("weekly");
    for (const key of ["monthly credits", "", undefined]) expect(classifyWindow(key), String(key)).toBeNull();
  });

  it("reduces an error or a message-only answer to a short explanation", () => {
    expect(normalizeUsage({ error: "Credential refresh failed: expired" })).toEqual({ error: "Credential refresh failed: expired" });
    expect(normalizeUsage({ message: "Usage not available for this connection" })).toEqual({ quotas: {}, message: "Usage not available for this connection" });
    expect(normalizeUsage(null)).toEqual({ error: "no usage answer" });
    expect(normalizeUsage({ error: "x".repeat(500) }).error).toHaveLength(SNAPSHOT_CONFIG.maxDetailLength);
  });
});

describe("account names", () => {
  it("masks an e-mail address and leaves other labels alone", () => {
    expect(maskLabel("me@x.com")).toBe("m***@x.com");
    expect(maskLabel("Work account")).toBe("Work account");
  });

  it("never returns the full address, and falls back to the id", async () => {
    const clock = { t: T0 };
    const conns = [conn("c1", "codex", "me@x.com"), { id: "abcdef123456", provider: "claude", isActive: true }];
    const snap = await getQuotaSnapshot({}, makeDeps({ conns, clock }));
    expect(JSON.stringify(snap)).not.toContain("me@x.com");
    expect(snap.accounts.map((a) => a.name).sort()).toEqual(["abcdef12…", "m***@x.com"]);
  });
});

describe("how often providers are asked", () => {
  it("refreshes an account once every ten minutes, however often it is requested", async () => {
    expect(SNAPSHOT_CONFIG.ttlMs).toBe(10 * 60 * 1000);
    const clock = { t: T0 };
    const deps = makeDeps({ conns: [conn("c1")], clock });
    await getQuotaSnapshot({}, deps);
    for (let i = 0; i < 50; i += 1) {            // a poller hitting it every 11 s for 9 min
      clock.t += 11 * SEC;
      await getQuotaSnapshot({}, deps);
    }
    expect(deps.fetchUsage).toHaveBeenCalledTimes(1);

    clock.t = T0 + SNAPSHOT_CONFIG.ttlMs - SEC;
    const cached = await getQuotaSnapshot({}, deps);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(1);
    expect(cached.accounts[0].fetchedAt).toBe(new Date(T0).toISOString());

    clock.t = T0 + SNAPSHOT_CONFIG.ttlMs + SEC;
    const renewed = await getQuotaSnapshot({}, deps);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(2);
    expect(renewed.accounts[0].fetchedAt).toBe(new Date(clock.t).toISOString());
  });

  it("does not let a request name its own freshness", async () => {
    const clock = { t: T0 };
    const deps = makeDeps({ conns: [conn("c1")], clock });
    await getQuotaSnapshot({}, deps);
    clock.t += 5 * SEC;
    await getQuotaSnapshot({ refresh: true }, deps);   // an unknown option is ignored
    expect(deps.fetchUsage).toHaveBeenCalledTimes(1);
  });

  it("shares one upstream call between requests that arrive together", async () => {
    const clock = { t: T0 };
    const deps = makeDeps({ conns: [conn("c1")], clock });
    await Promise.all([getQuotaSnapshot({}, deps), getQuotaSnapshot({}, deps), getQuotaSnapshot({}, deps)]);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(1);
  });

  it("reads only a few accounts at a time", async () => {
    const clock = { t: T0 };
    const conns = Array.from({ length: 10 }, (_, i) => conn(`c${i}`));
    let active = 0;
    let peak = 0;
    const deps = makeDeps({
      conns, clock,
      usage: async () => {
        active += 1; peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return codexUsage;
      },
    });
    const snap = await getQuotaSnapshot({}, deps);
    expect(snap.accounts).toHaveLength(10);
    expect(peak).toBeLessThanOrEqual(SNAPSHOT_CONFIG.concurrency);
  });

  it("forgets an account that was removed", async () => {
    const clock = { t: T0 };
    const conns = [conn("c1")];
    const deps = makeDeps({ conns, clock });
    await getQuotaSnapshot({}, deps);
    conns.length = 0;
    await getQuotaSnapshot({}, deps);
    conns.push(conn("c1"));
    await getQuotaSnapshot({}, deps);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(2);
  });
});

describe("a provider that stops answering", () => {
  it("serves the last good figures, marked stale, without asking on every request", async () => {
    const clock = { t: T0 };
    let fail = false;
    const deps = makeDeps({
      conns: [conn("c1")], clock,
      usage: () => { if (fail) throw new Error("upstream 503"); return codexUsage; },
    });
    await getQuotaSnapshot({}, deps);

    fail = true;
    clock.t += SNAPSHOT_CONFIG.ttlMs + SEC;
    const stale = (await getQuotaSnapshot({}, deps)).accounts[0];
    expect(stale).toMatchObject({ stale: true, error: "upstream 503", fetchedAt: new Date(T0).toISOString() });
    expect(stale.quotas.session.usedPercent).toBe(40);

    clock.t += SEC;                             // the failed attempt counts: do not hammer the provider
    await getQuotaSnapshot({}, deps);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(2);

    clock.t += SNAPSHOT_CONFIG.errorTtlMs + SEC; // a second failure still keeps the last good figures
    const again = (await getQuotaSnapshot({}, deps)).accounts[0];
    expect(deps.fetchUsage).toHaveBeenCalledTimes(3);
    expect(again.quotas.session.usedPercent).toBe(40);

    fail = false;
    clock.t += SNAPSHOT_CONFIG.errorTtlMs + SEC;
    const recovered = (await getQuotaSnapshot({}, deps)).accounts[0];
    expect(recovered.stale).toBeUndefined();
    expect(recovered.error).toBeUndefined();
  });

  it("reports an error for an account that never answered, and retries it soon", async () => {
    const clock = { t: T0 };
    const deps = makeDeps({ conns: [conn("c1")], clock, usage: { error: "Credential refresh failed" } });
    const first = (await getQuotaSnapshot({}, deps)).accounts[0];
    expect(first).toMatchObject({ error: "Credential refresh failed" });
    expect(first.quotas).toBeUndefined();

    clock.t += SNAPSHOT_CONFIG.errorTtlMs + SEC;
    await getQuotaSnapshot({}, deps);
    expect(deps.fetchUsage).toHaveBeenCalledTimes(2);
  });
});

describe("filtering", () => {
  it("narrows by provider or by account, and sorts the rest", async () => {
    const clock = { t: T0 };
    const conns = [conn("c1", "codex", "b"), conn("c2", "claude", "a"), conn("c3", "codex", "a")];
    const deps = makeDeps({ conns, clock });
    expect((await getQuotaSnapshot({}, deps)).accounts.map((a) => a.id)).toEqual(["c2", "c3", "c1"]);
    expect((await getQuotaSnapshot({ provider: "codex" }, deps)).accounts.map((a) => a.id)).toEqual(["c3", "c1"]);
    expect((await getQuotaSnapshot({ connectionId: "c2" }, deps)).accounts.map((a) => a.id)).toEqual(["c2"]);
    expect((await getQuotaSnapshot({ provider: "nope" }, deps)).accounts).toEqual([]);
  });
});
