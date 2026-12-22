// Quota Tracker for a Refuseless custom OpenAI-compatible node.
// The node keeps its existing key, model prefix and combos; only the usage
// handler and eligibility change.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import {
  isRefuselessConnection,
  parseRefuselessCredits,
} from "../../open-sse/services/usage/refuseless.js";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

const BASE = "https://api.refuseless.com/v1";
const CREDITS_URL = `${BASE}/credits`;
const NODE_ID = "openai-compatible-chat-credits-fixture";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const connection = (overrides = {}) => ({
  provider: NODE_ID,
  authType: "apikey",
  apiKey: "abl_test_key",
  providerSpecificData: { baseUrl: BASE, nodeName: "Refuseless", prefix: "refuseless" },
  ...overrides,
});

describe("Refuseless connection detection", () => {
  it("recognises the official API base URL on custom OpenAI-compatible nodes", () => {
    expect(isRefuselessConnection(connection())).toBe(true);
    expect(isRefuselessConnection(connection({ providerSpecificData: { baseUrl: BASE + "/" } }))).toBe(true);
    expect(isRefuselessConnection(connection({ providerSpecificData: { nodeName: "Refuseless" } }))).toBe(false);
    expect(isRefuselessConnection(connection({ providerSpecificData: { baseUrl: "https://example.test/v1", nodeName: "Other" } }))).toBe(false);
    expect(isRefuselessConnection(connection({ provider: "openai-compatible-chat-other", providerSpecificData: { baseUrl: "https://example.test/v1" } }))).toBe(false);
  });
});

describe("getUsageForProvider(refuseless custom node)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps /credits into one credit-balance row", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({
      balance: 45.2,
      reserved: 1.1,
      available: 44.1,
      key_limit: null,
    }));

    const usage = await getUsageForProvider(connection());

    expect(proxyAwareFetch).toHaveBeenCalledWith(
      CREDITS_URL,
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer abl_test_key" }),
      }),
      null,
    );
    expect(usage.plan).toBe("Refuseless");
    expect(usage.quotas.Credits).toMatchObject({
      used: 0,
      total: 44.1,
      remainingPercentage: 100,
      resetAt: null,
      unlimited: false,
      isCreditBalance: true,
      currency: "USD",
    });
    expect(usage.quotas.Credits.message).toContain("Balance $45.20");
    expect(usage.quotas.Credits.message).toContain("Reserved $1.10");
  });

  it("returns a message without a key and never calls the network", async () => {
    const usage = await getUsageForProvider(connection({ apiKey: null }));

    expect(usage.message).toMatch(/API key not available/i);
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("skips a custom endpoint with the same display name", async () => {
    const usage = await getUsageForProvider(connection({
      providerSpecificData: { baseUrl: "https://example.test/v1", nodeName: "Refuseless" },
    }));
    expect(usage.quotas).toBeUndefined();
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("reports an auth failure as a message", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({ error: "unauthorized" }, 401));

    const usage = await getUsageForProvider(connection());

    expect(usage.message).toMatch(/authentication failed/i);
    expect(usage.quotas).toBeUndefined();
  });

  it("keeps zero-available accounts visible", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({
      balance: 0,
      reserved: 0,
      available: 0,
      key_limit: null,
    }));

    const usage = await getUsageForProvider(connection());

    expect(usage.quotas.Credits.total).toBe(0);
    expect(usage.quotas.Credits.remainingPercentage).toBe(0);
  });
});

describe("parseRefuselessCredits", () => {
  it("keeps string amounts and rejects an incomplete payload", () => {
    expect(parseRefuselessCredits({ balance: "45.2", reserved: "1.1", available: "44.1", key_limit: "50" }))
      .toEqual({ available: 44.1, balance: 45.2, reserved: 1.1, keyLimit: 50 });
    expect(() => parseRefuselessCredits({ balance: 1 })).toThrow(/available balance/i);
  });
});

describe("parseQuotaData(custom Refuseless provider)", () => {
  it("forwards the credit flag, currency and percentage to the dashboard", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({
      balance: 45.2,
      reserved: 1.1,
      available: 44.1,
      key_limit: null,
    }));

    const usage = await getUsageForProvider(connection());
    const rows = parseQuotaData(NODE_ID, usage);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Credits",
      used: 0,
      total: 44.1,
      remainingPercentage: 100,
      isCreditBalance: true,
      currency: "USD",
      available: 44.1,
      balance: 45.2,
      reserved: 1.1,
      keyLimit: null,
    });
  });
});
