import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("open-sse/services/usage/claude.js", () => ({
  getClaudeUsage: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
}));

vi.mock("open-sse/services/usage/codex.js", () => ({
  getCodexUsage: vi.fn(),
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
}));

const NOW = new Date("2026-01-01T12:00:00.000Z").getTime();
const HOUR = 3600000;
const at = (hours) => new Date(NOW + hours * HOUR).toISOString();

function quota(used, resetInHours) {
  return { used, total: 100, remaining: 100 - used, resetAt: resetInHours === null ? null : at(resetInHours), unlimited: false };
}

function grant(overrides = {}) {
  return {
    id: "g1",
    resetsLeft: 1,
    endsAt: at(24),
    clears: ["five_hour", "seven_day"],
    paused: false,
    usableNow: true,
    ...overrides,
  };
}

function claudeUsage({ grants = [grant()], quotas = { "session (5h)": quota(100, 4), "weekly (7d)": quota(50, 72) }, cooldownUntil = null } = {}) {
  const live = grants.filter((g) => !g.paused && g.resetsLeft > 0);
  return {
    quotas,
    resetCredits: {
      availableCount: live.reduce((sum, g) => sum + g.resetsLeft, 0),
      cooldownUntil,
      grants,
    },
  };
}

function codexCredits(credits = [{ status: "available", expiresAt: at(24) }]) {
  return { availableCount: credits.filter((c) => c.status === "available").length, credits };
}

describe("quota auto-redeem", () => {
  let decideAutoRedeem;
  let runAutoRedeemForConnection;
  let cfg;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    ({ decideAutoRedeem, runAutoRedeemForConnection } = await import("../../src/shared/services/quotaAutoRedeem.js"));
    ({ QUOTA_AUTOPING_CONFIG: { autoRedeem: cfg } } = await import("../../src/shared/constants/config.js"));
  });

  it("ships the documented thresholds", () => {
    expect(cfg).toMatchObject({
      leadMs: 48 * HOUR,
      blockedPct: 95,
      minNaturalResetMs: 3 * HOUR,
      lastCallMs: 3 * HOUR,
      lastCallMinUsedPct: 10,
      minRedeemIntervalMs: 6 * HOUR,
      checkIntervalMs: 15 * 60000,
    });
  });

  describe("decision", () => {
    const decide = (args) => decideAutoRedeem({ provider: "claude", nowMs: NOW, cfg, ...args });

    it("redeems when a cleared window is blocked and its natural reset is far", () => {
      const r = decide({ usage: claudeUsage() });
      expect(r).toMatchObject({ redeem: true, reason: "blocked", candidate: { grantId: "g1" } });
    });

    it("waits when the blocked window resets naturally soon", () => {
      const r = decide({ usage: claudeUsage({ quotas: { "session (5h)": quota(100, 2), "weekly (7d)": quota(50, 72) } }) });
      expect(r.redeem).toBe(false);
    });

    it("treats a blocked window without resetAt as far", () => {
      const r = decide({ usage: claudeUsage({ quotas: { "session (5h)": quota(97, null) } }) });
      expect(r).toMatchObject({ redeem: true, reason: "blocked" });
    });

    it("waits when the reset expires outside the lead window", () => {
      const r = decide({ usage: claudeUsage({ grants: [grant({ endsAt: at(49) })] }) });
      expect(r.redeem).toBe(false);
    });

    it("skips a grant that is not usable now", () => {
      const r = decide({ usage: claudeUsage({ grants: [grant({ usableNow: false })] }) });
      expect(r.redeem).toBe(false);
    });

    it("skips a grant whose clears map to no known window", () => {
      const r = decide({ usage: claudeUsage({ grants: [grant({ clears: ["seven_day_overage_included", "seven_day_cowork"] })] }) });
      expect(r.redeem).toBe(false);
    });

    it("maps seven_day_<model> to the model weekly window", () => {
      const quotas = { "session (5h)": quota(10, 4), "weekly sonnet (7d)": quota(100, 48) };
      expect(decide({ usage: claudeUsage({ quotas, grants: [grant({ clears: ["seven_day_sonnet"] })] }) }))
        .toMatchObject({ redeem: true, reason: "blocked" });
      // five_hour alone is not blocked here, so the sonnet window must be what counted
      expect(decide({ usage: claudeUsage({ quotas, grants: [grant({ clears: ["five_hour"] })] }) }).redeem).toBe(false);
    });

    it("redeems at the last call with enough usage", () => {
      const quotas = { "session (5h)": quota(40, 4), "weekly (7d)": quota(20, 72) };
      expect(decide({ usage: claudeUsage({ quotas, grants: [grant({ endsAt: at(2) })] }) }))
        .toMatchObject({ redeem: true, reason: "last-call" });
    });

    it("does not redeem at the last call without enough usage", () => {
      const quotas = { "session (5h)": quota(5, 4), "weekly (7d)": quota(9, 72) };
      expect(decide({ usage: claudeUsage({ quotas, grants: [grant({ endsAt: at(2) })] }) }).redeem).toBe(false);
    });

    it("does not use the last call outside its window", () => {
      const quotas = { "session (5h)": quota(40, 4), "weekly (7d)": quota(20, 72) };
      expect(decide({ usage: claudeUsage({ quotas, grants: [grant({ endsAt: at(4) })] }) }).redeem).toBe(false);
    });

    it("blocks a second redeem inside the minimum interval", () => {
      const usage = claudeUsage();
      expect(decide({ usage, connection: { lastAutoRedeemAt: at(-5) } })).toMatchObject({ redeem: false, reason: "recently-redeemed" });
      expect(decide({ usage, connection: { lastAutoRedeemAt: at(-7) } }).redeem).toBe(true);
    });

    it("picks the earliest-expiring qualifying reset", () => {
      const grants = [grant({ id: "late", endsAt: at(40) }), grant({ id: "early", endsAt: at(10) })];
      expect(decide({ usage: claudeUsage({ grants }) }).candidate.grantId).toBe("early");
    });

    it("ignores paused, exhausted and expired grants", () => {
      const grants = [
        grant({ id: "paused", paused: true }),
        grant({ id: "empty", resetsLeft: 0 }),
        grant({ id: "expired", endsAt: at(-1) }),
      ];
      expect(decide({ usage: claudeUsage({ grants }) })).toMatchObject({ redeem: false, reason: "no-candidate" });
    });

    it("waits while the grant cooldown is active", () => {
      expect(decide({ usage: claudeUsage({ cooldownUntil: at(1) }) })).toMatchObject({ redeem: false, reason: "cooldown" });
      expect(decide({ usage: claudeUsage({ cooldownUntil: at(-1) }) }).redeem).toBe(true);
    });

    it("counts every Codex window for a credit", () => {
      const usage = { quotas: { session: quota(10, 4), weekly: quota(20, 100), review_session: quota(99, 5) } };
      expect(decideAutoRedeem({ provider: "codex", usage, credits: codexCredits(), nowMs: NOW, cfg }))
        .toMatchObject({ redeem: true, reason: "blocked", candidate: { grantId: null } });
    });

    it("ignores Codex credits that are not available or already expired", () => {
      const usage = { quotas: { session: quota(100, 10) } };
      const credits = codexCredits([
        { status: "redeemed", expiresAt: at(10) },
        { status: "available", expiresAt: at(-1) },
      ]);
      expect(decideAutoRedeem({ provider: "codex", usage, credits, nowMs: NOW, cfg }))
        .toMatchObject({ redeem: false, reason: "no-candidate" });
    });
  });

  describe("flow", () => {
    let deps;
    let state;

    beforeEach(() => {
      deps = {
        updateProviderConnection: vi.fn().mockResolvedValue({}),
        resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
        refreshAndUpdateCredentials: vi.fn(async (connection) => ({ connection })),
        getClaudeUsage: vi.fn().mockResolvedValue(claudeUsage()),
        getCodexUsage: vi.fn().mockResolvedValue({ quotas: { session: quota(100, 4), weekly: quota(50, 100) } }),
        getCodexRateLimitResetCredits: vi.fn().mockResolvedValue(codexCredits()),
        consumeClaudeResetGrant: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
        consumeCodexRateLimitResetCredit: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
        randomUUID: vi.fn(() => "req-1"),
      };
      state = { failureCache: {}, redeemCheckCache: {} };
    });

    const claudeConn = (extra = {}) => ({
      id: "claude-1",
      provider: "claude",
      authType: "oauth",
      accessToken: "token",
      modelLock_claude_opus: at(3),
      ...extra,
    });
    const codexConn = (extra = {}) => ({ id: "codex-1", provider: "codex", authType: "oauth", accessToken: "token", ...extra });
    const updates = () => deps.updateProviderConnection.mock.calls.map(([, data]) => data);

    it("persists the marker before consuming, then clears it on success", async () => {
      const order = [];
      deps.updateProviderConnection.mockImplementation(async (_id, data) => { order.push(data.autoRedeemPending ? "marker" : "update"); });
      deps.consumeClaudeResetGrant.mockImplementation(async () => { order.push("consume"); return { ok: true, status: 200 }; });

      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);

      expect(order).toEqual(["marker", "consume", "update"]);
      const [marker, done] = updates();
      expect(marker.autoRedeemPending).toMatchObject({ grantId: "g1", countBefore: 1, requestId: "req-1", expiresAt: at(24) });
      expect(done).toMatchObject({
        autoRedeemPending: null,
        lastAutoRedeemAt: new Date(NOW).toISOString(),
        testStatus: "active",
        modelLock_claude_opus: null,
      });
    });

    it("passes the stored request id to the Claude consume", async () => {
      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      expect(deps.consumeClaudeResetGrant).toHaveBeenCalledWith("token", "g1", expect.any(Object), "req-1");
    });

    it("passes the stored request id to the Codex consume", async () => {
      await runAutoRedeemForConnection(codexConn(), "codex", deps, state);
      expect(deps.consumeCodexRateLimitResetCredit).toHaveBeenCalledWith("token", "req-1", expect.any(Object));
      expect(updates()[0].autoRedeemPending).toMatchObject({ grantId: null, countBefore: 1, requestId: "req-1" });
    });

    it("clears the marker on a definitive 4xx rejection", async () => {
      deps.consumeClaudeResetGrant.mockResolvedValue({ ok: false, status: 409, reason: "not_usable" });

      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);

      expect(updates()).toEqual([expect.objectContaining({ autoRedeemPending: expect.any(Object) }), { autoRedeemPending: null }]);
      expect(state.failureCache["redeem:claude:claude-1"]).toBeDefined();
    });

    it("clears the marker when Codex reports no credit", async () => {
      deps.consumeCodexRateLimitResetCredit.mockResolvedValue({ ok: false, noCredit: true, status: 200 });
      await runAutoRedeemForConnection(codexConn(), "codex", deps, state);
      expect(updates().at(-1)).toEqual({ autoRedeemPending: null });
    });

    it("keeps the marker on a 5xx result", async () => {
      deps.consumeCodexRateLimitResetCredit.mockResolvedValue({ ok: false, status: 502 });
      await runAutoRedeemForConnection(codexConn(), "codex", deps, state);
      expect(updates()).toHaveLength(1);
      expect(updates()[0].autoRedeemPending).toBeTruthy();
    });

    it("keeps the marker when consume throws and never re-consumes on later ticks", async () => {
      deps.consumeClaudeResetGrant.mockRejectedValue(new Error("socket hang up"));

      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      expect(updates()).toHaveLength(1);
      const marker = updates()[0].autoRedeemPending;

      // Later tick: past cooldown and throttle, connection now carries the marker, count unchanged.
      vi.setSystemTime(new Date(NOW + HOUR));
      await runAutoRedeemForConnection(claudeConn({ autoRedeemPending: marker }), "claude", deps, state);

      expect(deps.consumeClaudeResetGrant).toHaveBeenCalledTimes(1);
      expect(updates()).toHaveLength(1);
    });

    it("confirms a pending redeem when the readback count dropped", async () => {
      const marker = { at: at(-1), grantId: "g1", countBefore: 2, requestId: "req-0", expiresAt: at(24) };
      deps.getClaudeUsage.mockResolvedValue(claudeUsage({ grants: [grant({ resetsLeft: 1 })] }));

      await runAutoRedeemForConnection(claudeConn({ autoRedeemPending: marker }), "claude", deps, state);

      expect(deps.consumeClaudeResetGrant).not.toHaveBeenCalled();
      expect(updates()).toEqual([expect.objectContaining({ autoRedeemPending: null, lastAutoRedeemAt: new Date(NOW).toISOString() })]);
    });

    it("confirms a pending Codex redeem by the credit count", async () => {
      const marker = { at: at(-1), grantId: null, countBefore: 1, requestId: "req-0", expiresAt: at(24) };
      deps.getCodexRateLimitResetCredits.mockResolvedValue(codexCredits([]));

      await runAutoRedeemForConnection(codexConn({ autoRedeemPending: marker }), "codex", deps, state);

      expect(deps.consumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
      expect(updates()[0]).toMatchObject({ autoRedeemPending: null, lastAutoRedeemAt: expect.any(String) });
    });

    it("clears a pending marker whose reset already expired", async () => {
      const marker = { at: at(-30), grantId: "g0", countBefore: 1, requestId: "req-0", expiresAt: at(-1) };
      deps.getClaudeUsage.mockResolvedValue(claudeUsage({ grants: [grant({ id: "g2" })] }));

      await runAutoRedeemForConnection(claudeConn({ autoRedeemPending: marker }), "claude", deps, state);

      expect(deps.consumeClaudeResetGrant).not.toHaveBeenCalled();
      expect(updates()).toEqual([{ autoRedeemPending: null }]);
    });

    it("throttles checks per connection", async () => {
      deps.getClaudeUsage.mockResolvedValue(claudeUsage({ grants: [grant({ endsAt: at(47) })], quotas: { "session (5h)": quota(1, 4) } }));
      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      vi.setSystemTime(new Date(NOW + 10 * 60000));
      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      expect(deps.getClaudeUsage).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(NOW + 16 * 60000));
      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      expect(deps.getClaudeUsage).toHaveBeenCalledTimes(2);
    });

    it("does not consume when the decision says wait", async () => {
      deps.getClaudeUsage.mockResolvedValue(claudeUsage({ grants: [grant({ usableNow: false })] }));
      await runAutoRedeemForConnection(claudeConn(), "claude", deps, state);
      expect(deps.updateProviderConnection).not.toHaveBeenCalled();
      expect(deps.consumeClaudeResetGrant).not.toHaveBeenCalled();
    });
  });
});
