import { describe, it, expect, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { consumeClaudeResetGrant, parseClaudeResetGrants } from "../../open-sse/services/usage/claude.js";

describe("consumeClaudeResetGrant request id", () => {
  const mockFetch = () => {
    proxyAwareFetch.mockReset();
    proxyAwareFetch
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ organization: { uuid: "org-1" } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ result: "reset", resets_left: 0 }) });
  };
  const sentRequestId = () => JSON.parse(proxyAwareFetch.mock.calls[1][1].body).request_id;

  it("sends the caller's request id so a retry can be deduped", async () => {
    mockFetch();
    const r = await consumeClaudeResetGrant("token", "g1", null, "req-fixed");
    expect(r.ok).toBe(true);
    expect(sentRequestId()).toBe("req-fixed");
  });

  it("generates a fresh request id when none is given", async () => {
    mockFetch();
    await consumeClaudeResetGrant("token", "g1");
    expect(sentRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("parseClaudeResetGrants", () => {
  it("sums usable grants and picks next_grant_id", () => {
    const r = parseClaudeResetGrants({
      eligible: true,
      next_grant_id: "g2",
      grants: [
        { id: "g1", resets_left: 1, ends_at: "2026-10-01T00:00:00Z" },
        { id: "g2", resets_left: 2, ends_at: "2026-10-22T00:00:00Z", clears: ["five_hour", "seven_day"] },
        { id: "g3", resets_left: 5, paused: true },
      ],
    });
    expect(r).toMatchObject({ availableCount: 3, nextGrantId: "g2", expiresAt: "2026-10-22T00:00:00Z" });
    expect(r.grants.map((g) => g.id)).toEqual(["g1", "g2", "g3"]); // modal lists paused too
    expect(r.grants[1].clears).toEqual(["five_hour", "seven_day"]);
  });
  it("returns null when ineligible or missing", () => {
    expect(parseClaudeResetGrants(undefined)).toBeNull();
    expect(parseClaudeResetGrants({ eligible: false, grants: [] })).toBeNull();
  });
});
