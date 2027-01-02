import { afterEach, expect, it, vi } from "vitest";
import { discoverSelfHostedSttModels } from "@/shared/utils/selfHostedSttModels.js";

const connection = { id: "local", provider: "selfhosted-stt", isActive: true };
const stt = (id) => ({ id, kind: "stt" });

afterEach(() => vi.unstubAllGlobals());

it("reads the only enabled transcription server and returns distinct STT IDs", async () => {
  const { signal } = new AbortController();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ connections: [
      { ...connection, id: "other", provider: "selfhosted-tts" },
      { ...connection, id: "disabled", isActive: false },
      connection,
    ] }))
    .mockResolvedValueOnce(Response.json({ models: [
      stt("sensevoice"), stt("fun-asr-nano"), stt("sensevoice"),
      { id: "chat", kind: "llm" }, stt(" "), stt(42), null,
    ] }));
  vi.stubGlobal("fetch", fetch);
  expect(await discoverSelfHostedSttModels(signal)).toEqual(["sensevoice", "fun-asr-nano"]);
  expect(fetch.mock.calls).toEqual([
    ["/api/providers", { cache: "no-store", signal }],
    ["/api/providers/local/models", { cache: "no-store", signal }],
  ]);
});

it.each([
  { connections: [] },
  { connections: [{ ...connection, isActive: false }] },
  { connections: [connection, { ...connection, id: "second" }] },
])("does not query a server for $connections", async ({ connections }) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ connections }));
  vi.stubGlobal("fetch", fetch);
  expect(await discoverSelfHostedSttModels(new AbortController().signal)).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not start discovery after the dialog closes", async () => {
  const controller = new AbortController();
  const fetch = vi.fn().mockResolvedValue(Response.json({ connections: [connection] }));
  vi.stubGlobal("fetch", fetch);
  const result = discoverSelfHostedSttModels(controller.signal);
  controller.abort();
  expect(await result).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  () => new Response(null, { status: 404 }),
  () => Response.json({ models: [] }),
  () => new Response("not JSON"),
  () => Promise.reject(new Error("offline")),
])("keeps discovery optional when no catalog is available", async (reply) => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ connections: [connection] }))
    .mockImplementationOnce(reply);
  vi.stubGlobal("fetch", fetch);
  expect(await discoverSelfHostedSttModels(new AbortController().signal)).toEqual([]);
});
