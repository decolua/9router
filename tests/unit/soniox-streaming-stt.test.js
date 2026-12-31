import { once } from "node:events";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSonioxUpgrade } from "@/sse/handlers/soniox.js";
import { transcribeSonioxFile } from "open-sse/handlers/sonioxStt.js";
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/sse/services/auth.js", () => ({
  isValidApiKey: async key => key === "client",
  getProviderCredentials: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  extractClientApiKey: request => request.headers.get("authorization")?.slice(7),
  getKeyAccessContext: async () => ({}), enforceKeyAccessResolved: vi.fn(),
}));

const model = "stt-rt-v6";
const address = server => "ws://127.0.0.1:" + server.address().port;
const frames = [];
let server, provider, connect, client;
beforeEach(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
  getProviderCredentials.mockResolvedValue({ apiKey: "stored" });
  provider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(provider, "listening");
  provider.on("connection", peer => peer.on("message", (data, binary) => {
    frames.push(binary ? data : data.toString());
    if (!data.length) peer.send(JSON.stringify({
      tokens: [{ text: "partial", is_final: false }, { text: "سلام", is_final: true, speaker: "1" }],
      finished: true,
    }));
  }));
  connect = vi.fn(() => new WebSocket(address(provider)));
  server = createServer();
  server.on("upgrade", createSonioxUpgrade(connect));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterEach(() => {
  client?.terminate();
  for (const peer of provider.clients) peer.terminate();
  provider.close();
  server.close();
  frames.length = 0;
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
function open(key = "client") {
  client = new WebSocket(address(server) + "/v1/soniox/transcribe-websocket", {
    headers: { Authorization: "Bearer " + key },
  });
  return once(client, "open");
}

it("relays authenticated audio with Persian language hints, speakers and translation", async () => {
  expect(AI_PROVIDERS.soniox.sttConfig.format).toBe("soniox-realtime");
  await open();
  const config = { model, audio_format: "auto", language_hints: ["fa"], enable_speaker_diarization: true,
    translation: { type: "one_way", target_language: "en" } };
  client.send(JSON.stringify({ ...config, extra: "private" }));
  client.send(Buffer.from([1, 2]));
  client.send(JSON.stringify({ type: "finalize" }));
  client.send("");
  const [data] = await once(client, "message");
  expect(JSON.parse(data.toString()).tokens[1]).toMatchObject({ text: "سلام", speaker: "1" });
  expect(connect).toHaveBeenCalledWith("stored");
  expect(JSON.parse(frames[0])).toEqual(config);
  expect(frames.slice(1)).toEqual([Buffer.from([1, 2]), '{"type":"finalize"}', ""]);
});

it.each([{ model: "other" }, { model, api_key: "client" }])("refuses a second credential or model", async config => {
  await open();
  client.send(JSON.stringify(config));
  expect((await once(client, "close"))[0]).toBe(1008);
  expect(frames).toHaveLength(0);
});

it.each([401, 403, 503])("rejects unauthorized or unavailable connections with %s", async status => {
  if (status === 403) enforceKeyAccessResolved.mockResolvedValueOnce({ status });
  if (status === 503) getProviderCredentials.mockResolvedValueOnce(null);
  await expect(open(status === 401 ? "bad" : "client")).rejects.toThrow(String(status));
  expect(connect).not.toHaveBeenCalled();
});

it("returns only finalized tokens on the upload endpoint", async () => {
  const result = await transcribeSonioxFile({ file: new Blob(["wave"]), model,
    formData: new FormData(), credentials: { apiKey: "stored" } }, connect);
  expect(await result.response.json()).toEqual({ text: "سلام" });
});
