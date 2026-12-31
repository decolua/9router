import { beforeEach, expect, it, vi } from "vitest";
import { FETCH_CONNECT_TIMEOUT_MS } from "open-sse/config/runtimeConfig.js";
import { handleSttCore } from "open-sse/handlers/sttCore.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import openai from "open-sse/providers/registry/openai.js";
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

let formData;
beforeEach(() => {
  vi.resetAllMocks();
  formData = new FormData();
  formData.set("file", new Blob(["bytes"]), "test.wav");
});
const run = () => handleSttCore({ formData, provider: "openai", model: "gpt-transcribe",
  sttConfig: openai.sttConfig, credentials: { apiKey: "fixture" } });

it("preserves ordered hints, the file and only supported form fields", async () => {
  formData.set("model", "other");
  formData.set("secret", "private");
  formData.set("prompt", "A call");
  formData.append("languages", "fa");
  formData.append("languages[]", "en");
  formData.append("keywords[]", "one");
  formData.append("keywords[]", "two");
  proxyAwareFetch.mockResolvedValue(Response.json({ text: "سلام" }));
  expect(await (await run()).response.json()).toEqual({ text: "سلام" });
  const [url, { body, headers, redirect }] = proxyAwareFetch.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect(redirect).toBe("error");
  expect(headers.Authorization).toBe("Bearer fixture");
  expect(body.get("file").name).toBe("test.wav");
  expect(body.get("model")).toBe("gpt-transcribe");
  expect(body.has("secret")).toBe(false);
  expect(body.get("prompt")).toBe("A call");
  expect(body.getAll("languages[]")).toEqual(["fa", "en"]);
  expect(body.getAll("keywords[]")).toEqual(["one", "two"]);
});

it("passes through the first SSE event before EOF and propagates cancellation", async () => {
  formData.set("stream", "true");
  const cancel = vi.fn();
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")); }, cancel });
  proxyAwareFetch.mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
  const reader = (await run()).response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: {}\n\n");
  await reader.cancel();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([["stream", "yes"], ["keywords[]", ""], ["file", "not audio"]])("rejects invalid %s", async (k, v) => {
  formData.set(k, v);
  expect((await run()).status).toBe(400);
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});

it("does not apply the connection timeout to an established stream", async () => {
  vi.useFakeTimers();
  try {
    formData.set("stream", "true");
    proxyAwareFetch.mockResolvedValue(new Response("data: {}", { headers: { "content-type": "text/event-stream" } }));
    const result = await run();
    vi.advanceTimersByTime(FETCH_CONNECT_TIMEOUT_MS + 1);
    expect(proxyAwareFetch.mock.calls[0][1].signal.aborted).toBe(false);
    expect(await result.response.text()).toBe("data: {}");
  } finally {
    vi.useRealTimers();
  }
});

it("preserves provider status without forwarding diagnostics", async () => {
  proxyAwareFetch.mockResolvedValue(new Response("private", { status: 429 }));
  expect(await run()).toMatchObject({ status: 429, error: "OpenAI transcription failed" });
});
