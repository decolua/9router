import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Issue #6135: a single rejected probe (fetch timeout) must fail only that
// model, not discard every other result via the route-level 500.

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  getApiKeys: vi.fn(),
  getConsistentMachineId: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  getApiKeys: mocks.getApiKeys,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json(body, init = {}) {
      return new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  },
}));

const originalFetch = global.fetch;

function okResponse() {
  return Promise.resolve(new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "ok" } }],
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
}

async function postTestModels() {
  const { POST } = await import("../../src/app/api/providers/[id]/test-models/route.js");
  const req = new Request("http://localhost/api/providers/conn-openai/test-models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  return POST(req, { params: Promise.resolve({ id: "conn-openai" }) });
}

describe("bulk provider model test survives a rejected probe (#6135)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-openai",
      provider: "openai",
    });
    mocks.getApiKeys.mockResolvedValue([{ key: "sk-internal", isActive: true }]);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("returned per-model HTTP 429 preserves all results (control)", async () => {
    let calls = 0;
    global.fetch = vi.fn(() => {
      calls += 1;
      if (calls === 2) {
        return Promise.resolve(new Response(JSON.stringify({ error: "HTTP 429" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }));
      }
      return okResponse();
    });

    const res = await postTestModels();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.results).toHaveLength(36);
    expect(body.results[0].ok).toBe(true);
    expect(body.results[1]).toMatchObject({ ok: false, status: 429 });
    expect(body.results[2].ok).toBe(true);
  });

  it("rejected probe (timeout) fails only that model, keeps order and other results", async () => {
    let calls = 0;
    global.fetch = vi.fn(() => {
      calls += 1;
      if (calls === 2) {
        return Promise.reject(new DOMException("Injected timeout", "TimeoutError"));
      }
      return okResponse();
    });

    const res = await postTestModels();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.results).toHaveLength(36);
    expect(body.results.map((r) => r.modelId)).toEqual(
      expect.arrayContaining(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"])
    );
    expect(body.results[0].modelId).toBe("gpt-5.5");
    expect(body.results[0].ok).toBe(true);
    expect(body.results[1]).toMatchObject({ ok: false, error: expect.stringContaining("TimeoutError") });
    expect(body.results[1].latencyMs).toEqual(expect.any(Number));
    expect(body.results[2].ok).toBe(true);
    // Exactly one result carries the timeout; every probed model still reported.
    expect(body.results.filter((r) => String(r.error || "").includes("TimeoutError"))).toHaveLength(1);
  });

  it("non-Error rejection is stringified per-model", async () => {
    let calls = 0;
    global.fetch = vi.fn(() => {
      calls += 1;
      if (calls === 2) return Promise.reject("boom-string");
      return okResponse();
    });

    const res = await postTestModels();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.results).toHaveLength(36);
    expect(body.results[1]).toMatchObject({ ok: false, error: "boom-string" });
  });

  it("warm-up stays serialized: no parallel probe starts before the first settles", async () => {
    let calls = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    global.fetch = vi.fn(() => {
      calls += 1;
      return calls === 1 ? firstGate.then(okResponse) : okResponse();
    });

    const pending = postTestModels();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);

    releaseFirst();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(calls).toBe(36);
  });

  it("rejected warm-up probe fails only the first model and still tests the rest", async () => {
    let calls = 0;
    global.fetch = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return okResponse();
    });

    const res = await postTestModels();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.results).toHaveLength(36);
    expect(calls).toBe(36);
    expect(body.results[0]).toMatchObject({ ok: false, error: expect.stringContaining("fetch failed") });
    expect(body.results[1].ok).toBe(true);
  });
});
