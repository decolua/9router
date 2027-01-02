import { describe, expect, it } from "vitest";
import { sortVisibleConnections } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("Codex quota sorting", () => {
  const loading = { id: "loading", name: "Zoe", provider: "codex" };
  const unavailable = { id: "error", name: "Amy", provider: "codex" };
  const empty = { id: "empty", name: "Bob", provider: "codex" };
  const high = { id: "high", name: "Dev", provider: "codex" };
  const tied = { id: "tied", name: "Cal", provider: "codex" };
  const connections = Object.freeze([loading, high, unavailable, empty, tied]);
  const quotaData = {
    error: { quotas: [] },
    empty: { quotas: [{ remaining: 0, resetAt: "2026-10-02T00:00:00Z" }] },
    high: { quotas: [{ remaining: 90, resetAt: "2026-10-01T00:00:00Z" }] },
    tied: { quotas: [{ remaining: 90 }] },
  };

  it.each([
    ["remaining-asc", [empty, tied, high]],
    ["remaining-desc", [tied, high, empty]],
  ])("puts unknowns last and breaks ties by label in %s", (mode, measured) => {
    expect(sortVisibleConnections(connections, quotaData, false, "codex", mode))
      .toEqual([...measured, unavailable, loading]);
  });

  it("keeps reset sorting stable for undated accounts in default mode", () => {
    expect(sortVisibleConnections(connections, quotaData, true, "codex", "default"))
      .toEqual([high, empty, loading, unavailable, tied]);
  });
});
