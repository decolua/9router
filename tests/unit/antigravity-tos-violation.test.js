// Antigravity 403 TOS_VIOLATION bans (#6296): Google disables the account
// server-side; every model on the connection keeps answering 403 with an
// appeal_url. The router must (1) classify the ban from the error body,
// (2) surface the ban message + appeal_url through parseUpstreamError, and
// (3) park the whole account via checkFallbackError's provider rules instead
// of the generic 2-minute 403 cooldown, which just restarts the 403 loop.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { AntigravityExecutor, parseAntigravityTosViolation } = await import("../../open-sse/executors/antigravity.js");
const { parseUpstreamError } = await import("../../open-sse/utils/error.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");

// Exact upstream shape from the report: 403 PERMISSION_DENIED, ErrorInfo with
// reason TOS_VIOLATION and an appeal_url in metadata.
const TOS_BODY = JSON.stringify({
  error: {
    code: 403,
    message: "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
    status: "PERMISSION_DENIED",
    details: [{
      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
      reason: "TOS_VIOLATION",
      domain: "cloudcode-pa.googleapis.com",
      metadata: { uiMessage: "true", appeal_url: "https://antigravity.google.com/appeal" },
    }],
  },
});

const response = (status, body) => new Response(body, { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  fetchMock.mockReset();
});

describe("parseAntigravityTosViolation", () => {
  it("extracts the ban reason and appeal_url from the upstream 403 body", () => {
    const ban = parseAntigravityTosViolation(TOS_BODY);
    expect(ban).toEqual({
      message: "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
      appealUrl: "https://antigravity.google.com/appeal",
    });
  });

  it("returns null for a plain 403 and for quota errors", () => {
    expect(parseAntigravityTosViolation(JSON.stringify({ error: { code: 403, message: "Permission denied" } }))).toBeNull();
    expect(parseAntigravityTosViolation(JSON.stringify({
      error: { code: 429, message: "Individual quota reached.", status: "RESOURCE_EXHAUSTED", details: [{ reason: "QUOTA_EXHAUSTED" }] },
    }))).toBeNull();
    expect(parseAntigravityTosViolation("not json")).toBeNull();
    expect(parseAntigravityTosViolation("")).toBeNull();
  });

  it("keeps a TOS_VIOLATION without appeal_url parsable", () => {
    const body = JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "disabled", details: [{ reason: "TOS_VIOLATION" }] } });
    expect(parseAntigravityTosViolation(body)).toEqual({ message: "disabled", appealUrl: null });
  });
});

describe("executor.parseError surfaces the ban", () => {
  it("maps a 403 TOS_VIOLATION to ban fields", async () => {
    const executor = new AntigravityExecutor("antigravity");
    const parsed = await parseUpstreamError(response(403, TOS_BODY), executor);
    expect(parsed.statusCode).toBe(403);
    expect(parsed.banReason).toBe("TOS_VIOLATION");
    expect(parsed.appealUrl).toBe("https://antigravity.google.com/appeal");
    expect(parsed.message).toContain("violation of Terms of Service");
  });

  it("does not touch a 403 without TOS details", async () => {
    const executor = new AntigravityExecutor("antigravity");
    const parsed = await parseUpstreamError(
      response(403, JSON.stringify({ error: { code: 403, message: "API not enabled" } })),
      executor
    );
    expect(parsed.banReason).toBeNull();
    // No executor rule matched, so the default parser returns the raw body text.
    expect(parsed.message).toContain("API not enabled");
  });
});

describe("checkFallbackError parks a banned antigravity account", () => {
  it("locks the account for a year, not the generic 2-minute 403 cooldown", () => {
    const ban = checkFallbackError(403, "This service has been disabled in this account for violation of Terms of Service.", 0, "antigravity");
    expect(ban.shouldFallback).toBe(true);
    expect(ban.cooldownMs).toBeGreaterThanOrEqual(365 * 24 * 60 * 60 * 1000);
  });

  it("still applies the generic 403 rule to other providers", () => {
    const other = checkFallbackError(403, "This service has been disabled in this account for violation of Terms of Service.", 0, "claude");
    expect(other.shouldFallback).toBe(true);
    expect(other.cooldownMs).toBe(2 * 60 * 1000);
  });
});
