// Claude subscription requests billed to an exhausted extra-usage balance come
// back as HTTP 400 invalid_request_error. Without a rule the 400 looked like a
// malformed request: no backoff, no account rotation, so every retry failed the
// same way. The rule is scoped to the claude provider.
import { describe, expect, it } from "vitest";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

// Exact message shape 9router produces (formatProviderError wraps the body).
const CLAUDE_EXTRA_USAGE_400 = `[400]: {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. Add more at claude.ai/settings/usage and keep going."},"request_id":"req_011CiEhuMQ2KSTHCaPQE99kD"}`;

describe("checkFallbackError — Claude extra usage exhausted", () => {
  it("backs the claude account off like a rate limit", () => {
    const result = checkFallbackError(400, CLAUDE_EXTRA_USAGE_400, 0, "claude");

    expect(result.shouldFallback).toBe(true);
    expect(result.requestScoped).toBeUndefined();
    expect(result.newBackoffLevel).toBe(1);
    expect(checkFallbackError(400, CLAUDE_EXTRA_USAGE_400, 1, "claude").newBackoffLevel).toBe(2);
  });

  it("leaves other providers' 400s untouched", () => {
    const claude = checkFallbackError(400, CLAUDE_EXTRA_USAGE_400, 0, "claude");
    const other = checkFallbackError(400, CLAUDE_EXTRA_USAGE_400, 0, "openai");

    expect(other).not.toEqual(claude);
    expect(other.newBackoffLevel).toBeUndefined();
  });
});
