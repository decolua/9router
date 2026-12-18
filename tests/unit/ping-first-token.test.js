// T-77 — per-model probe in Edit Combo must cost as close to zero tokens as
// possible while still reporting the provider's own error verbatim. The probe
// streams and is cut at the first token, so the model generates at most one.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/localDb", () => ({ getApiKeys: vi.fn(async () => [{ key: "test-key", isActive: true }]) }));
vi.mock("@/shared/constants/config", () => ({ UPDATER_CONFIG: { appPort: 20127 } }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "cli-token") }));

const { pingModelFirstToken } = await import("../../src/app/api/models/test/ping.js");

function sseResponse(frames) {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    }),
  };
}

describe("pingModelFirstToken (T-77)", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

  it("streams a tiny probe and stops at the first token", async () => {
    fetchMock.mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" there"}}]}\n\n',
      "data: [DONE]\n\n",
    ]));

    const r = await pingModelFirstToken("or/gpt-4o");

    expect(r.ok).toBe(true);
    expect(r.error).toBe(null);
    expect(typeof r.latencyMs).toBe("number");
    expect(sentBody().stream).toBe(true);
    expect(sentBody().messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("treats a role-only delta as not-yet-answering and a reasoning delta as an answer", async () => {
    fetchMock.mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n',
    ]));
    const r = await pingModelFirstToken("cu/deepseek-v4-pro");
    expect(r.ok).toBe(true);
    expect(r.error).toBe(null);
  });

  it("returns the provider's HTTP status and message unchanged", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: "Invalid API key provided" } }),
    });

    const r = await pingModelFirstToken("or/gpt-4o");

    expect(r.ok).toBe(false);
    expect(r.status).toBe(401);
    expect(r.error).toBe("HTTP 401: Invalid API key provided");
  });

  it("surfaces an error delivered inside a 200 stream", async () => {
    fetchMock.mockResolvedValue(sseResponse(['data: {"error":{"message":"Rate limit exceeded"}}\n\n']));

    const r = await pingModelFirstToken("or/gpt-4o");

    expect(r.ok).toBe(false);
    expect(r.error).toBe("Provider returned an error: Rate limit exceeded");
  });

  it("fails when the stream ends without a token", async () => {
    fetchMock.mockResolvedValue(sseResponse(['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n', "data: [DONE]\n\n"]));

    const r = await pingModelFirstToken("or/gpt-4o");

    expect(r.ok).toBe(false);
    expect(r.error).toContain("produced a token");
  });
});
