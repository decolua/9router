import { afterEach, expect, it, vi } from "vitest";
import { handleSttCore } from "open-sse/handlers/sttCore.js";
import deepgram from "open-sse/providers/registry/deepgram.js";

const words = [{ word: "hello", start: 0.1, end: 0.4, punctuated_word: "Hello!" }];
const fixture = [
  { alternatives: [{ transcript: "Hello!", confidence: 0.98, words }] },
  { alternatives: [] },
  { alternatives: [{ transcript: "Hi" }, { transcript: "unselected" }] },
];
afterEach(() => vi.unstubAllGlobals());

async function run(value, channels = fixture) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: { channels } })));
  const formData = new FormData();
  formData.set("file", new Blob(["stereo"]), "call.wav");
  formData.set("language", "en");
  if (value) formData.set("multichannel", value);
  return handleSttCore({ provider: "deepgram", model: "nova-3", formData,
    sttConfig: deepgram.sttConfig, credentials: { apiKey: "fixture" } });
}

it("retains word timing and the original index of silent channels", async () => {
  const result = await run("true");
  const [url, options] = fetch.mock.calls[0];
  expect(url.searchParams.get("multichannel")).toBe("true");
  expect(url.searchParams.get("language")).toBe("en");
  expect(options.headers.Authorization).toBe("Token fixture");
  expect(await result.response.json()).toEqual({
    text: "Hello!\nHi", channels: [
      { channel: 0, text: "Hello!", confidence: 0.98, words },
      { channel: 1, text: "" }, { channel: 2, text: "Hi" },
    ],
  });
});

it.each([undefined, "false"])("preserves the default transcript for %s", async value => {
  const result = await run(value);
  expect(fetch.mock.calls[0][0].searchParams.has("multichannel")).toBe(false);
  expect(await result.response.json()).toEqual({ text: "Hello!" });
});

it("rejects ambiguous flags before uploading", async () => {
  expect((await run("sometimes")).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});

it("flags a missing channel list", async () => {
  expect((await run("true", [])).status).toBe(502);
});
