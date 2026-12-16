import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { getUsageSnapshot, resetQuotaSnapshots } from "../../open-sse/services/quotaGate.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetQuotaSnapshots();
});

describe("getUsageForProvider records quota snapshots", () => {
  it("stores the measured GLM quota windows for the connection", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      data: {
        level: "pro",
        limits: [
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 100, nextResetTime: Date.parse("2026-09-01T00:00:00Z") },
          { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 40, nextResetTime: Date.parse("2026-09-05T00:00:00Z") },
        ],
      },
    }));

    const usage = await getUsageForProvider({
      id: "glm-conn",
      provider: "glm",
      authType: "apikey",
      apiKey: "glm-key",
    });

    expect(usage.quotas["Session (5h)"]).toMatchObject({ remainingPercentage: 0 });
    expect(getUsageSnapshot("glm-conn")).toMatchObject({
      quotas: {
        "Session (5h)": expect.objectContaining({ remainingPercentage: 0 }),
        "Weekly (7d)": expect.objectContaining({ remainingPercentage: 60 }),
      },
    });
  });

  it("does not replace a snapshot with a failed message-only read", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({ message: "boom" }, 500));

    await getUsageForProvider({
      id: "glm-conn",
      provider: "glm",
      authType: "apikey",
      apiKey: "glm-key",
    });

    expect(getUsageSnapshot("glm-conn")).toBeNull();
  });
});
