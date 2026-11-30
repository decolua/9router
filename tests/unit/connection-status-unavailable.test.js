// getUnavailableProviderIds: providers whose active connections ALL fail health checks.
import { describe, it, expect } from "vitest";
import { getDeactivatedProviderIds, getUnavailableProviderIds } from "@/shared/utils/connectionStatus";

describe("getUnavailableProviderIds", () => {
  it("all active connections unavailable → provider excluded", () => {
    const conns = [
      { provider: "a", isActive: true, testStatus: "unavailable" },
      { provider: "a", isActive: true, testStatus: "unavailable" },
    ];
    const set = getUnavailableProviderIds(conns);
    expect(set.has("a")).toBe(true);
  });

  it("one healthy connection keeps the provider selectable", () => {
    const conns = [
      { provider: "a", isActive: true, testStatus: "unavailable" },
      { provider: "a", isActive: true, testStatus: "active" },
    ];
    expect(getUnavailableProviderIds(conns).has("a")).toBe(false);
  });

  it("unknown/untested counts as healthy (no false negatives)", () => {
    const conns = [{ provider: "a", isActive: true, testStatus: "unknown" }];
    expect(getUnavailableProviderIds(conns).has("a")).toBe(false);
    const noField = [{ provider: "a", isActive: true }];
    expect(getUnavailableProviderIds(noField).has("a")).toBe(false);
  });

  it("manually deactivated connections are ignored entirely", () => {
    // isActive:false rows must not push a provider into the unavailable set —
    // that's getDeactivatedProviderIds' job, and double-flagging muddies the UI.
    const conns = [
      { provider: "a", isActive: false, testStatus: "unavailable" },
      { provider: "a", isActive: false, testStatus: "unavailable" },
    ];
    expect(getUnavailableProviderIds(conns).has("a")).toBe(false);
    expect(getDeactivatedProviderIds(conns).has("a")).toBe(true);
  });

  it("empty/zero-connection providers are not flagged", () => {
    expect(getUnavailableProviderIds([]).size).toBe(0);
    expect(getUnavailableProviderIds(null).size).toBe(0);
    expect(getUnavailableProviderIds([{ provider: "a", isActive: false, testStatus: "unavailable" }]).size).toBe(0);
  });
});
