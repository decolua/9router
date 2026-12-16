import { afterEach, describe, expect, it, vi } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDER_MEDIA } from "../../open-sse/providers/index.js";
import { handleSystemoneCore } from "../../open-sse/handlers/systemoneCore.js";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("handleSystemoneCore hardening", () => {
  it("fails closed when strictProxy=true and configured proxy is unreachable", async () => {
    const result = await handleSystemoneCore({
      body: {
        state: "Pick a route",
        questions: { route: { type: "choice", criteria: { a: null, b: null } } },
      },
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
      credentials: {
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: true,
          connectionProxyUrl: "http://127.0.0.1:1",
          strictProxy: true,
        },
      },
    });

    expect(result.success).toBe(false);
    expect(result.errorType).toBe("SOCKET_ERROR");
    expect(result.error).toMatch(/Proxy required/i);
  });

  it("aborts and returns 504 TIMEOUT when response body reading stalls past timeoutMs", async () => {
    const fetchImpl = vi.fn(async (_url, init) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: () =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        }),
    }));

    const result = await handleSystemoneCore({
      body: {
        state: "Pick a route",
        questions: { route: { type: "choice", criteria: { a: null, b: null } } },
      },
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
      credentials: { accessToken: "public" },
      timeoutMs: 25,
      fetchImpl,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(504);
    expect(result.errorType).toBe("TIMEOUT");
  });

  it("uses redirect: 'manual', cancels redirect body, and returns REDIRECT_302", async () => {
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe("manual");
      return {
        ok: false,
        status: 302,
        headers: new Headers({ location: "https://evil.example/steal" }),
        body: { cancel },
      };
    });

    const result = await handleSystemoneCore({
      body: {
        state: "Pick a route",
        questions: { route: { type: "choice", criteria: { a: null, b: null } } },
      },
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
      credentials: { accessToken: "public" },
      fetchImpl,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(302);
    expect(result.errorType).toBe("REDIRECT_302");
    expect(result.location).toBe("https://evil.example/steal");
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("OpenCode System One registry & model catalog", () => {
  it("declares serviceKinds: ['llm', 'systemone'] and updated baseUrl on opencode & opencode-zen", () => {
    for (const id of ["opencode", "opencode-zen"]) {
      const entry = REGISTRY.find((e) => e.id === id);
      expect(entry?.serviceKinds).toEqual(["llm", "systemone"]);
      expect(PROVIDER_MEDIA[id]?.systemoneConfig?.baseUrl).toBe(
        "https://opencode.ai/inference/systemone/v1/systemone"
      );
    }
  });

  it("includes oc/jev-1.13-free in systemone catalog and excludes it from llm catalog", async () => {
    const systemone = await buildModelsList(["systemone"], { skipDynamicFetch: true });
    const llm = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(systemone).toEqual(expect.arrayContaining([expect.objectContaining({ id: "oc/jev-1.13-free" })]));
    expect(llm.map((m) => m.id)).not.toContain("oc/jev-1.13-free");
  });
});
