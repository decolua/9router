import { expect, it } from "vitest";
import { quotaBadge } from "../../src/shared/utils/providerBilling.js";

it("recognizes the Agnes no-credit response and clears it after recovery", () => {
  const conn = { provider: "agnes", testStatus: "unavailable", errorCode: "402",
    lastError: "[402]: You have no available Credits remaining." };
  expect(quotaBadge(conn)).toMatchObject({ label: "Credits exhausted", variant: "error" });
  expect(quotaBadge({ ...conn, testStatus: "active" }).variant).toBe("neutral");
});

it("links to LongCat usage without interpreting rate limits as a balance", () => {
  const conn = { provider: "longcat", testStatus: "unavailable", lastError: "[429]: Too many requests" };
  expect(quotaBadge(conn)).toMatchObject({ url: "https://longcat.ai/platform/usage", variant: "neutral" });
  expect(quotaBadge({ ...conn, lastError: "[402]: insufficient_balance" }).variant).toBe("error");
});

it("omits disabled and unrelated providers and never exposes raw errors", () => {
  expect(quotaBadge({ provider: "agnes", isActive: false })).toBeNull();
  expect(quotaBadge({ provider: "other" })).toBeNull();
  expect(JSON.stringify(quotaBadge({ provider: "agnes", lastError: "private details" }))).not.toContain("private details");
});
