import { describe, it, expect, vi, beforeEach } from "vitest";

const getQuotaSnapshot = vi.fn();
const validateApiKey = vi.fn();
vi.mock("@/shared/services/quotaSnapshot", () => ({ getQuotaSnapshot: (...a) => getQuotaSnapshot(...a) }));
vi.mock("@/lib/localDb", () => ({ validateApiKey: (...a) => validateApiKey(...a) }));

const { GET } = await import("@/app/api/v1/quota/route.js");

const call = (query = "", headers = { authorization: "Bearer sk-good" }) =>
  GET(new Request(`http://localhost/v1/quota${query}`, { headers }));

beforeEach(() => {
  getQuotaSnapshot.mockReset();
  getQuotaSnapshot.mockResolvedValue({ generatedAt: "2026-11-30T00:00:00.000Z", accounts: [] });
  validateApiKey.mockReset();
  validateApiKey.mockImplementation(async (k) => k === "sk-good");
});

describe("GET /v1/quota access", () => {
  it("answers 401 without a key, and reads nothing", async () => {
    const res = await call("", {});
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(getQuotaSnapshot).not.toHaveBeenCalled();
  });

  it("answers 401 for a key that is unknown or switched off", async () => {
    expect((await call("", { authorization: "Bearer sk-bad" })).status).toBe(401);
    expect((await call("", { "x-api-key": "sk-bad" })).status).toBe(401);
    expect(getQuotaSnapshot).not.toHaveBeenCalled();
  });

  it("does not take the key from the query string", async () => {
    expect((await call("?key=sk-good&api_key=sk-good", {})).status).toBe(401);
    expect(validateApiKey).not.toHaveBeenCalled();
  });

  it("ignores a Basic or empty authorization header", async () => {
    expect((await call("", { authorization: "Basic c2stZ29vZDo=" })).status).toBe(401);
    expect((await call("", { authorization: "Bearer " })).status).toBe(401);
  });

  it("accepts a key as Bearer or as x-api-key", async () => {
    expect((await call("", { authorization: "Bearer sk-good" })).status).toBe(200);
    expect((await call("", { authorization: "bearer sk-good" })).status).toBe(200);
    expect((await call("", { "x-api-key": "sk-good" })).status).toBe(200);
  });

  it("does not turn a failing key lookup into access", async () => {
    validateApiKey.mockRejectedValue(new Error("SQLITE_BUSY"));
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("SQLITE");
    expect(getQuotaSnapshot).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("GET /v1/quota", () => {
  it("returns the snapshot uncached", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ generatedAt: "2026-11-30T00:00:00.000Z", accounts: [] });
    expect(getQuotaSnapshot).toHaveBeenCalledWith({ provider: undefined, connectionId: undefined });
  });

  it("passes the filters through and has no way to force a refresh", async () => {
    await call("?provider=codex&connection=abc-123&refresh=1");
    expect(getQuotaSnapshot).toHaveBeenCalledWith({ provider: "codex", connectionId: "abc-123" });
  });

  it.each(["provider=a%20b", "provider=../x", "connection=%3Cscript%3E", `provider=${"x".repeat(81)}`])(
    "rejects a malformed filter (%s) before reading anything", async (query) => {
      const res = await call(`?${query}`);
      expect(res.status).toBe(400);
      expect(getQuotaSnapshot).not.toHaveBeenCalled();
    },
  );

  it("does not leak the failure reason", async () => {
    getQuotaSnapshot.mockRejectedValue(new Error("SQLITE_BUSY at /home/app/.9router/db"));
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("SQLITE");
    spy.mockRestore();
  });
});
