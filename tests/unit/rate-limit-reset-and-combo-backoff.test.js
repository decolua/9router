import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  parseRateLimitResetMs,
  parseRetryAfterHeaderMs,
  parseUpstreamError,
  unavailableResponse,
} from "open-sse/utils/error.js";
import { handleComboChat } from "open-sse/services/combo.js";

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe("parseRateLimitResetMs / parseRetryAfterHeaderMs", () => {
  const NOW = Date.parse("2026-12-04T09:37:00.000Z");

  it("parses anthropic-ratelimit-unified-reset (Unix epoch seconds)", () => {
    const resetSec = Math.floor(Date.parse("2026-12-04T09:50:00.000Z") / 1000);
    const headers = new Headers({
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(resetSec),
      "retry-after": "300",
    });
    // Prefers exact epoch timestamp from unified-reset over delta retry-after
    expect(parseRateLimitResetMs(headers, NOW)).toBe(resetSec * 1000);
  });

  it("parses numeric retry-after seconds", () => {
    const headers = new Headers({ "retry-after": "780" });
    expect(parseRateLimitResetMs(headers, NOW)).toBe(NOW + 780 * 1000);
  });

  it("parses HTTP-date retry-after", () => {
    const target = "Fri, 04 Dec 2026 09:50:00 GMT";
    expect(parseRetryAfterHeaderMs(target, NOW)).toBe(Date.parse(target));
  });

  it("falls back to exhausted anthropic-ratelimit-*-reset headers", () => {
    const resetIso = "2026-12-04T09:50:00Z";
    const headers = new Headers({
      "anthropic-ratelimit-requests-remaining": "10",
      "anthropic-ratelimit-requests-reset": "2026-12-04T09:38:00Z",
      "anthropic-ratelimit-tokens-remaining": "0",
      "anthropic-ratelimit-tokens-reset": resetIso,
    });
    expect(parseRateLimitResetMs(headers, NOW)).toBe(Date.parse(resetIso));
  });

  it("parses x-ratelimit-reset-after (seconds and compact durations)", () => {
    expect(parseRateLimitResetMs(new Headers({ "x-ratelimit-reset-after": "90" }), NOW)).toBe(NOW + 90 * 1000);
    expect(parseRateLimitResetMs(new Headers({ "x-ratelimit-reset-after": "1m30s" }), NOW)).toBe(NOW + 90 * 1000);
  });

  it("parses x-ratelimit-reset (Unix epoch, delta seconds, and durations)", () => {
    const resetSec = Math.floor(Date.parse("2026-12-04T09:50:00.000Z") / 1000);
    expect(parseRateLimitResetMs(new Headers({ "x-ratelimit-reset": String(resetSec) }), NOW)).toBe(resetSec * 1000);
    expect(parseRateLimitResetMs(new Headers({ "x-ratelimit-reset": "45" }), NOW)).toBe(NOW + 45 * 1000);
    expect(parseRateLimitResetMs(new Headers({ "x-ratelimit-reset": "2m5s" }), NOW)).toBe(NOW + 125 * 1000);
  });

  it("ignores past or invalid timestamps", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-reset": "1000",
      "retry-after": "0",
    });
    expect(parseRateLimitResetMs(headers, NOW)).toBeNull();
  });
});

describe("parseUpstreamError", () => {
  it("extracts resetsAtMs from Anthropic 429 headers when executor has no custom reset", async () => {
    const resetSec = Math.floor((Date.now() + 13 * 60 * 1000) / 1000);
    const response = new Response(
      JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." },
      }),
      {
        status: 429,
        headers: {
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(resetSec),
          "retry-after": "780",
        },
      }
    );
    const baseLikeExecutor = {
      parseError: (res, bodyText) => ({ status: res.status, message: bodyText }),
    };

    const parsed = await parseUpstreamError(response, baseLikeExecutor);
    expect(parsed.statusCode).toBe(429);
    expect(parsed.resetsAtMs).toBe(resetSec * 1000);
  });

  it("keeps executor-supplied resetsAtMs over header fallback", async () => {
    const executorReset = Date.now() + 3600 * 1000;
    const response = new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "60" },
    });
    const customExecutor = {
      parseError: () => ({ status: 429, message: "usage_limit_reached", resetsAtMs: executorReset }),
    };

    const parsed = await parseUpstreamError(response, customExecutor);
    expect(parsed.resetsAtMs).toBe(executorReset);
  });

  it("does not attach resetsAtMs on 400 errors", async () => {
    const response = new Response("bad request", {
      status: 400,
      headers: { "retry-after": "60" },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.statusCode).toBe(400);
    expect(parsed.resetsAtMs).toBeUndefined();
  });
});

describe("unavailableResponse", () => {
  it("returns structured rate_limit_error body and x-should-retry: false on 429", async () => {
    const retryAt = new Date(Date.now() + 780 * 1000).toISOString();
    const res = unavailableResponse(429, "[claude/claude-opus-5-5] rate limited", retryAt, "reset after 13m");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(779);
    expect(res.headers.get("x-should-retry")).toBe("false");
    const body = await res.json();
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.message).toBe("[claude/claude-opus-5-5] rate limited (reset after 13m)");
  });

  it("does not inject x-should-retry on 503", () => {
    const retryAt = new Date(Date.now() + 30 * 1000).toISOString();
    const res = unavailableResponse(503, "[claude/claude-opus-5-5] unavailable", retryAt, "reset after 30s");
    expect(res.status).toBe(503);
    expect(res.headers.get("x-should-retry")).toBeNull();
  });
});

describe("handleComboChat rate-limit backoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the single member's 429 response and headers verbatim for a 1-model combo", async () => {
    const retryAt = new Date(Date.now() + 780 * 1000).toISOString();
    const memberRes = unavailableResponse(
      429,
      "[claude/claude-opus-5-5] rate limit reached",
      retryAt,
      "reset after 13m",
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": "1796377800",
        "x-should-retry": "false",
      }
    );

    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["cc/claude-opus-5-5"],
      handleSingleModel: vi.fn().mockResolvedValue(memberRes),
      log: noopLog,
      comboName: "claude-opus-5-5",
      comboStrategy: "fallback",
    });

    expect(res).toBe(memberRes);
    expect(res.status).toBe(429);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe("1796377800");
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(779);
  });

  it("backs off to the earliest-opening member when all models in a combo are rate-limited", async () => {
    const longRetryAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const shortRetryAt = new Date(Date.now() + 13 * 60 * 1000).toISOString();

    const longRes = unavailableResponse(
      429,
      "[codex/gpt-6.2-sol] usage limit reached",
      longRetryAt,
      "reset after 2h 0m",
      { "x-should-retry": "false" }
    );
    const shortRes = unavailableResponse(
      429,
      "[claude/claude-opus-5-5] rate limit reached",
      shortRetryAt,
      "reset after 13m",
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": "1796377800",
      }
    );

    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(longRes)
      .mockResolvedValueOnce(shortRes);

    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["cx/gpt-6.2-sol", "cc/claude-opus-5-5"],
      handleSingleModel,
      log: noopLog,
      comboName: "best",
      comboStrategy: "fallback",
    });

    expect(res.status).toBe(429);
    const retryAfterSec = Number(res.headers.get("retry-after"));
    expect(retryAfterSec).toBeGreaterThan(700);
    expect(retryAfterSec).toBeLessThanOrEqual(785);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe("1796377800");

    const body = await res.json();
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).toContain("[claude/claude-opus-5-5]");
    // Must not duplicate "(reset after ...)"
    expect(body.error.message.match(/reset after/g)?.length).toBe(1);
  });

  it("skips transient 503 cooldown sleep on the last candidate", async () => {
    const start = Date.now();
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["p1/m1", "p2/m2"],
      handleSingleModel: vi.fn()
        .mockResolvedValueOnce(Response.json({ error: { message: "bad gateway" } }, { status: 429 }))
        .mockResolvedValueOnce(Response.json({ error: { message: "overloaded" } }, { status: 503 })),
      log: noopLog,
      comboName: "two-models",
      comboStrategy: "fallback",
    });
    expect(res.status).toBe(429);
    expect(Date.now() - start).toBeLessThan(1500);
  });
});
