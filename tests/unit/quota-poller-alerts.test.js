import { describe, it, expect } from "vitest";
import { remainingPercent, evaluateQuotas } from "@/lib/quotaPoller.js";

describe("quotaPoller.remainingPercent", () => {
  it("prefers remainingPercentage, falls back to remaining/total then used/total", () => {
    expect(remainingPercent({ remainingPercentage: 12 })).toBe(12);
    expect(remainingPercent({ remaining: 3, total: 100 })).toBe(3);
    expect(remainingPercent({ used: 96, total: 100 })).toBe(4);
    expect(remainingPercent({ unlimited: true, remainingPercentage: 0 })).toBeNull();
    expect(remainingPercent({ used: 5 })).toBeNull();
  });
});

describe("quotaPoller.evaluateQuotas", () => {
  it("alerts once per window, re-arms on reset change or recovery", () => {
    const alerted = {};
    const low = { "weekly": { remainingPercentage: 3, resetAt: "2026-12-20T00:00:00Z" } };
    expect(evaluateQuotas("c1", low, 5, alerted)).toHaveLength(1);
    expect(evaluateQuotas("c1", low, 5, alerted)).toHaveLength(0); // deduped
    const nextWindow = { "weekly": { remainingPercentage: 2, resetAt: "2026-12-27T00:00:00Z" } };
    expect(evaluateQuotas("c1", nextWindow, 5, alerted)).toHaveLength(1);
    evaluateQuotas("c1", { "weekly": { remainingPercentage: 50, resetAt: "2026-12-27T00:00:00Z" } }, 5, alerted);
    expect(evaluateQuotas("c1", nextWindow, 5, alerted)).toHaveLength(1); // recovered then dropped again
    expect(evaluateQuotas("c2", { a: { remainingPercentage: 40 } }, 5, {})).toHaveLength(0);
  });
});

describe("alerts.buildWebhookBody", () => {
  it("sends Discord only its schema with mentions disabled; others get the generic body", async () => {
    const { buildWebhookBody } = await import("@/lib/alerts.js");
    const d = buildWebhookBody("https://discord.com/api/webhooks/1/abc", "cooldown", "@everyone hi", { provider: "claude" });
    expect(d).toEqual({ content: "@everyone hi", allowed_mentions: { parse: [] } });
    const s = buildWebhookBody("https://hooks.slack.com/services/x", "cooldown", "hi", { provider: "claude" });
    expect(s).toMatchObject({ text: "hi", content: "hi", event: "cooldown", provider: "claude" });
  });
});
