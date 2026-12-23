import { describe, it, expect } from "vitest";
import { parseAgyUsage } from "../../open-sse/services/usage/antigravity-acp.js";

describe("parseAgyUsage", () => {
  it("turns remaining fractions into used percentages per group and window", () => {
    const out = JSON.stringify({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.91, reset_time: "2026-12-23T04:36:54Z" }] },
      { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 1 }] },
    ] } } });
    expect(parseAgyUsage(out).quotas).toEqual({
      "Gemini 5h": { used: 9, total: 100, resetAt: "2026-12-23T04:36:54Z" },
      "Claude/GPT weekly": { used: 0, total: 100, resetAt: null },
    });
  });

  it("reports a message when there is no quota data", () => {
    expect(parseAgyUsage("{}").message).toBeDefined();
  });
});
