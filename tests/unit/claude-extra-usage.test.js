import { describe, expect, it } from "vitest";
import { ClaudeExecutor } from "../../open-sse/executors/claude.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { errorResponse, parseUpstreamError } from "../../open-sse/utils/error.js";

describe("Claude OAuth extra usage errors", () => {
  const executor = new ClaudeExecutor();
  const message = "Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.";

  it("reports the billing error and permits account fallback", async () => {
    const upstream = Response.json({
      type: "error",
      error: { type: "invalid_request_error", message },
    }, { status: 400 });

    const parsed = await parseUpstreamError(upstream, executor);
    expect(parsed).toMatchObject({ statusCode: 402, message });
    expect(checkFallbackError(parsed.statusCode, parsed.message, 0, "claude"))
      .toMatchObject({ shouldFallback: true });

    const response = errorResponse(parsed.statusCode, parsed.message);
    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toEqual({
      error: { message, type: "billing_error", code: "payment_required" },
    });
  });

  it.each([
    JSON.stringify({ error: { type: "invalid_request_error", message: "messages: Field required" } }),
    "Bad request",
  ])("preserves unrelated 400 responses: %s", async (body) => {
    const parsed = await parseUpstreamError(new Response(body, { status: 400 }), executor);
    expect(parsed).toMatchObject({ statusCode: 400, message: body });
    expect(checkFallbackError(parsed.statusCode, parsed.message, 0, "claude"))
      .toMatchObject({ shouldFallback: false, requestScoped: true });
  });
});
