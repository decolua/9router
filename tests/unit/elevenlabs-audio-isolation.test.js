import { beforeEach, expect, it, vi } from "vitest";
import { POST, OPTIONS } from "@/app/api/v1/audio-isolation/route.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey, markAccountUnavailable } from "@/sse/services/auth.js";
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";


vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: true }) }));
vi.mock("@/sse/services/auth.js", () => ({
  isValidApiKey: vi.fn(), getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(), clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}), enforceKeyAccessResolved: vi.fn(),
  extractClientApiKey: req => req.headers.get("x-api-key"),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const model = "audio-isolation";
beforeEach(() => {
  vi.resetAllMocks();
  getProviderCredentials.mockResolvedValue({ apiKey: "upstream", connectionId: "a" });
  isValidApiKey.mockResolvedValue(true);
});

function request(body) {
  return new Request("http://localhost/api/fixture?key=private", {
    method: "POST", headers: { "x-api-key": "client" }, body: body instanceof FormData ? body : JSON.stringify(body),
  });
}

it("allows CORS preflight", async () => {
  expect((await OPTIONS()).headers.get("access-control-allow-methods")).toContain("POST");
});

it("checks authentication and resolved access before selecting a connection", async () => {
  isValidApiKey.mockResolvedValueOnce(false);
  expect((await run()).status).toBe(401);
  enforceKeyAccessResolved.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await run()).status).toBe(403);
  expect(enforceKeyAccessResolved).toHaveBeenCalledWith({}, expect.any(String), "elevenlabs", model);
  expect(getProviderCredentials).not.toHaveBeenCalled();
});

it("keeps retry timing and drops private diagnostics", async () => {
  proxyAwareFetch.mockResolvedValue(new Response("private", { status: 429, headers: { "Retry-After": "9" } }));
  markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  const result = await run();
  expect(result.status).toBe(429);
  expect(result.headers.get("retry-after")).toBe("9");
  expect(await result.text()).not.toContain("private");
});

it("rejects unexpected successful payloads", async () => {
  proxyAwareFetch.mockResolvedValue(new Response("<html>login</html>"));
  expect((await run()).status).toBe(502);
});

import { POST as stream } from "@/app/api/v1/audio-isolation/stream/route.js";

function run(format = "other", audio = new Blob(["wave"]), post = POST) {
  const body = new FormData();
  body.set("audio", audio);
  body.set("file_format", format);
  body.set("api_key", "private");
  return post(request(body));
}

it.each([false, true])("sends a clean multipart upload and relays audio (stream=%s)", async streamed => {
  const cancel = vi.fn();
  const body = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1, 2)); }, cancel });
  proxyAwareFetch.mockResolvedValue(new Response(body, { headers: { "content-type": "audio/mpeg" } }));
  const result = await run("pcm_s16le_16", undefined, streamed ? stream : POST);
  const [url, options] = proxyAwareFetch.mock.calls[0];
  expect(url).toBe("https://api.elevenlabs.io/v1/audio-isolation" + (streamed ? "/stream" : ""));
  expect(options.headers).toEqual({ "xi-api-key": "upstream" });
  expect(options.body.get("file_format")).toBe("pcm_s16le_16");
  expect(await options.body.get("audio").text()).toBe("wave");
  expect(options.body.has("api_key")).toBe(false);
  const reader = result.body.getReader();
  expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2));
  await reader.cancel();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([["other", "text"], ["other", new Blob()], ["pcm_s16le_16", new Blob(["x"])], ["invalid"]])(
  "rejects bad audio or file format", async (format, value) => {
    expect((await run(format, value)).status).toBe(400);
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });
