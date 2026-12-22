import { describe, expect, it } from "vitest";
import { classifyClaudeError } from "../../open-sse/utils/claudeCloaking.js";
import { parseUpstreamError } from "../../open-sse/utils/error.js";

describe("Claude model quota fallback", () => {
  it.each([
    { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." },
    { type: "rate_limit_error", message: "Usage credits are required for this model" },
    { type: "credits_required", message: "Please try again later." },
    { type: "rate_limit_error", code: "out_of_credits", message: "Please try again later." },
  ])("allows another account for quota rejection %j", async (error) => {
    const upstream = Response.json({ error }, { status: 429 });
    const result = await parseUpstreamError(upstream);
    expect(result.message).toBe(error.message);
    expect(classifyClaudeError(result.statusCode, result.message, upstream.headers, result.errorCode))
      .toMatchObject({ requestScoped: false, errorScope: "model_quota" });
  });

  it.each([
    ["Model temporarily rate limited", "rate_limit_error", "model"],
    ["Fast request rejected because usage credits are required for this model", "credits_required", "entitlement"],
  ])("keeps ambiguous and fast-mode rejections scoped to the request", (message, code, scope) => {
    expect(classifyClaudeError(429, message, new Headers(), code))
      .toMatchObject({ requestScoped: true, errorScope: scope });
  });

  it("preserves shared quota reset handling", () => {
    const headers = new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "60" });
    expect(classifyClaudeError(429, "Rate limited", headers, "out_of_credits"))
      .toMatchObject({ requestScoped: false, errorScope: "quota", resetsAtMs: expect.any(Number) });
  });
});
