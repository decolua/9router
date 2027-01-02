import { describe, it, expect } from "vitest";
import { parseKiroQuotaData } from "../../open-sse/services/usage/kiro.js";

describe("parseKiroQuotaData bonus credits", () => {
  it("includes active bonus credits with displayName, precision remaining, and expiry", () => {
    const result = parseKiroQuotaData({
      subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
      nextDateReset: 1798761600,
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 0,
          usageLimitWithPrecision: 142,
          freeTrialInfo: null,
          bonuses: [
            {
              displayName: "promo-pack-1",
              status: "ACTIVE",
              currentUsage: 2724.34,
              usageLimit: 4000,
              expiresAt: 1798790400,
            },
          ],
        },
      ],
    });

    expect(result.plan).toBe("KIRO PRO");
    expect(result.quotas.credit).toEqual({
      used: 0,
      total: 142,
      remaining: 142,
      resetAt: new Date(1798761600 * 1000).toISOString(),
      unlimited: false,
    });
    expect(result.quotas["credit_bonus_promo-pack-1"]).toEqual({
      used: 2724.34,
      total: 4000,
      remaining: 1275.66,
      resetAt: new Date(1798790400 * 1000).toISOString(),
      unlimited: false,
    });
  });

  it("skips non-active bonuses and bonuses without a positive limit", () => {
    const result = parseKiroQuotaData({
      nextDateReset: 1798761600,
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 10,
          usageLimitWithPrecision: 100,
          bonuses: [
            { displayName: "expired", status: "EXPIRED", currentUsage: 50, usageLimit: 500 },
            { displayName: "zero-limit", status: "ACTIVE", currentUsage: 0, usageLimit: 0 },
            { displayName: "negative-limit", status: "ACTIVE", currentUsage: 0, usageLimit: -10 },
            null,
          ],
        },
      ],
    });

    expect(Object.keys(result.quotas)).toEqual(["credit"]);
  });

  it("prefers precision usage/limit fields over non-precision fields", () => {
    const result = parseKiroQuotaData({
      nextDateReset: 1798761600,
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 0,
          usageLimitWithPrecision: 100,
          bonuses: [
            {
              displayName: "precise",
              status: "active",
              currentUsage: 1,
              currentUsageWithPrecision: 12.3456,
              usageLimit: 50,
              usageLimitWithPrecision: 100.5,
            },
          ],
        },
      ],
    });

    expect(result.quotas.credit_bonus_precise).toEqual({
      used: 12.3456,
      total: 100.5,
      remaining: 88.1544,
      resetAt: new Date(1798761600 * 1000).toISOString(),
      unlimited: false,
    });
  });

  it("falls back when displayName is missing and disambiguates duplicate names", () => {
    const result = parseKiroQuotaData({
      nextDateReset: 1798761600,
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 0,
          usageLimitWithPrecision: 100,
          bonuses: [
            { status: "ACTIVE", currentUsage: 5, usageLimit: 50 },
            { bonusCode: "WELCOME", status: "ACTIVE", currentUsage: 10, usageLimit: 100 },
            { displayName: "WELCOME", status: "ACTIVE", currentUsage: 20, usageLimit: 200 },
          ],
        },
      ],
    });

    expect(result.quotas.credit_bonus?.remaining).toBe(45);
    expect(result.quotas.credit_bonus_WELCOME?.remaining).toBe(90);
    expect(result.quotas.credit_bonus_WELCOME_3?.remaining).toBe(180);
  });

  it("preserves existing credit and free trial parsing when bonuses are absent", () => {
    const result = parseKiroQuotaData({
      subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
      nextDateReset: 1798761600,
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          currentUsageWithPrecision: 12,
          usageLimitWithPrecision: 50,
          freeTrialInfo: {
            currentUsageWithPrecision: 100,
            usageLimitWithPrecision: 500,
            freeTrialExpiry: 1798790400,
          },
        },
      ],
    });

    expect(Object.keys(result.quotas)).toEqual(["credit", "credit_freetrial"]);
    expect(result.quotas.credit.remaining).toBe(38);
    expect(result.quotas.credit_freetrial).toEqual({
      used: 100,
      total: 500,
      remaining: 400,
      resetAt: new Date(1798790400 * 1000).toISOString(),
      unlimited: false,
    });
  });
});
