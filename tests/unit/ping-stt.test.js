import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({ getApiKeys: async () => [] }));
vi.mock("@/shared/constants/config", () => ({ UPDATER_CONFIG: { appPort: 20127 } }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "fixture" }));

const { pingModelByKind } = await import("../../src/app/api/models/test/ping.js");

describe("STT dashboard probe", () => {
  afterEach(() => vi.unstubAllGlobals());

  const base = "http://127.0.0.1:20127";
  const model = "selfhosted-stt/sensevoice";

  it("accepts an explicit empty transcript for the silent self-hosted probe", async () => {
    const fetchMock = vi.fn(async () => Response.json({ text: "" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await pingModelByKind(model, "stt", base);
    const [url, { body }] = fetchMock.mock.calls[0];
    expect(url).toBe(base + "/api/v1/audio/transcriptions");
    // A foreign FormData can become the string "[object FormData]" in
    // the server's patched fetch. Check the serialized payload and boundary.
    expect(body.type).toMatch(/^multipart\/form-data;\s*boundary=/);
    const form = await new Response(body).formData();
    expect(form.get("model")).toBe(model);
    const wav = new Uint8Array(await form.get("file").arrayBuffer());
    expect(wav.length).toBeGreaterThan(44);
    expect(wav.subarray(44).every((value) => value === 0)).toBe(true);
    expect(result).toMatchObject({ ok: true, status: 200 });
  });

  it.each([
    "{}",
    '{"text":null}',
    '{"text":0}',
    '{"text":"","error":{"message":"upstream failed"}}',
    '{"text":"","status":503,"msg":"unavailable"}',
    "not JSON",
  ])("rejects an invalid or failed response even on HTTP 200: %s", async (body) => {
    vi.stubGlobal("fetch", async () => new Response(body));
    expect((await pingModelByKind(model, "stt", base)).ok).toBe(false);
  });

  it("preserves HTTP failures, nonempty text, and other providers' empty-result checks", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ text: "" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ text: "hello" }))
      .mockResolvedValueOnce(Response.json({ text: "" }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await pingModelByKind(model, "stt", base)).toMatchObject({ ok: false, status: 503 });
    expect((await pingModelByKind(model, "stt", base)).ok).toBe(true);
    expect((await pingModelByKind("openai/whisper-1", "stt", base)).ok).toBe(false);
  });
});
