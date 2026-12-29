import { describe, expect, it } from "vitest";
import {
  STATUS_FILTER_OPTIONS,
  getConnectionStatus,
  matchesStatusFilter,
  sortProviderCards,
} from "@/app/(dashboard)/dashboard/providers/utils.js";

describe("providers status filter", () => {
  it("exposes all/active/inactive/none options", () => {
    expect(STATUS_FILTER_OPTIONS.map((o) => o.value)).toEqual([
      "all",
      "active",
      "inactive",
      "none",
    ]);
  });

  it("classifies a provider with no connections as none", () => {
    expect(getConnectionStatus({ total: 0, allDisabled: false })).toBe("none");
  });

  it("classifies a provider whose only connections are disabled as inactive", () => {
    expect(getConnectionStatus({ total: 2, allDisabled: true })).toBe(
      "inactive",
    );
  });

  it("classifies a provider with at least one enabled connection as active", () => {
    expect(getConnectionStatus({ total: 1, allDisabled: false })).toBe(
      "active",
    );
  });

  it("treats noAuth providers as active even with no stored connection, and inactive when disabled", () => {
    expect(getConnectionStatus({ total: 0, allDisabled: false }, true)).toBe(
      "active",
    );
    expect(getConnectionStatus({ total: 0, allDisabled: true }, true)).toBe(
      "inactive",
    );
    expect(matchesStatusFilter("inactive", { total: 0, allDisabled: true }, true)).toBe(true);
    expect(matchesStatusFilter("active", { total: 0, allDisabled: true }, true)).toBe(false);
  });

  it("matchesStatusFilter always passes for 'all'", () => {
    expect(matchesStatusFilter("all", { total: 0, allDisabled: false })).toBe(
      true,
    );
  });

  it("matchesStatusFilter compares against the derived status", () => {
    const disabledStats = { total: 3, allDisabled: true };
    expect(matchesStatusFilter("inactive", disabledStats)).toBe(true);
    expect(matchesStatusFilter("active", disabledStats)).toBe(false);
    expect(matchesStatusFilter("none", disabledStats)).toBe(false);
  });
});

describe("provider card order", () => {
  it("ranks connected and ready providers before disabled, unhealthy and unconfigured providers", () => {
    const card = (name, priority, stats = {}, noAuth = false) => ({ info: { name, priority, noAuth }, stats });
    const providers = [
      card("Unconfigured", 0),
      card("Disabled", 1, { allDisabled: true, connected: 1 }),
      card("Unhealthy", 1, { total: 1, connected: 1, hasActiveConnection: false }),
      card("Zulu connected", 20, { hasActiveConnection: true }),
      card("Alpha ready", 20, {}, true),
      card("Priority connected", 10, { hasActiveConnection: true }),
    ];
    expect(sortProviderCards(providers).map(({ info }) => info.name)).toEqual([
      "Priority connected", "Alpha ready", "Zulu connected", "Unconfigured", "Disabled", "Unhealthy",
    ]);
    expect(providers[0].info.name).toBe("Unconfigured");
  });
});
