import { describe, expect, it } from "vitest";
import { keyLimitStatus } from "@/shared/utils/keyLimits.js";
import { keyScope, keyUsage, usageAmounts } from "@/app/(dashboard)/dashboard/endpoint/components/keyPresentation.js";

const weekly = { type: "usd", value: 10, reset: "weekly" };
const now = new Date("2026-02-01T12:00:00Z");

describe("Endpoint key editor and list", () => {
  it("keeps restricted-empty closed even with a stale legacy field", () => {
    const access = { restricted: true, allow: [] };
    expect(keyScope({ access, allowedModels: ["*"] })).toEqual(access);
  });

  it("preserves exclusions and normalizes legacy rules without turning them into model counts", () => {
    expect(keyScope({ allowedModels: [" -haiku ", "-HAIKU"] }))
      .toEqual({ restricted: true, allow: ["-haiku"] });
    expect(keyScope({ allowedModels: [" "] })).toEqual({ restricted: true, allow: [] });
    expect(keyScope(null)).toEqual({ restricted: false, allow: [] });
  });

  it.each([
    [0, 0, null, null, 0],
    [100, 45, null, "total", 45],
    [0, 0, 6, "limit", 60],
    [100, 60, 9, "limit", 90],
    [100, 90, 6, "total", 90],
    [100, 50, 5, "limit", 50],
    [100, 0, 9.99, "limit", 99],
  ])("chooses a single meter for %i total cap, %i used, %s USD used", (tokenLimit, usedTokens, cost, meter, percent) => {
    const limitStatus = cost === null ? null : keyLimitStatus({ limit: weekly }, { cost }, now);
    expect(keyUsage({ tokenLimit, usedTokens, limitStatus })).toMatchObject({ meter, percent, reasons: [] });
  });

  it("does not imply an exhausted quota when compact amounts round to the same value", () => {
    expect(usageAmounts("tokens", 999999, 1000000)).toBe("999,999 / 1,000,000 tokens");
    expect(usageAmounts("usd", 9.999, 10)).toBe("$9.999 / $10.00");
    expect(usageAmounts("usd", 10.001, 10.002)).toBe("$10.001 / $10.002");
    expect(usageAmounts("usd", 0.001, 0.003)).toBe("$0.001 / $0.003");
    expect(usageAmounts("tokens", 40000, 1000000)).toBe("40K / 1M tokens");
  });

  it("does not draw a usage bar for expiry alone", () => {
    const limitStatus = keyLimitStatus({ expiresAt: "2026-01-01" }, null, now);
    expect(keyUsage({ limitStatus })).toMatchObject({ meter: null, reasons: ["Expired"] });
  });

  it("distinguishes all blocking reasons and caps the bar at 100%", () => {
    const limitStatus = keyLimitStatus({ limit: weekly, expiresAt: "2026-01-01" }, { cost: 20 }, now);
    expect(keyUsage({ tokenLimit: 100, usedTokens: 105, limitStatus })).toMatchObject({
      meter: "limit", percent: 100, reasons: ["Expired", "Total quota reached", "Weekly limit reached"],
    });
  });

  it("distinguishes a non-resetting token limit from the total token counter", () => {
    const limit = { type: "tokens", value: 50, reset: "never" };
    const limitStatus = keyLimitStatus({ limit }, { tokens: 50 }, now);
    expect(keyUsage({ tokenLimit: 100, usedTokens: 0, limitStatus }))
      .toMatchObject({ meter: "limit", reasons: ["Usage limit reached"] });
  });
});
