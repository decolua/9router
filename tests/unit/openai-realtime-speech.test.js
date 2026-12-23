import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleTtsCore } from "open-sse/handlers/ttsCore.js";

const sockets = vi.hoisted(() => []);
vi.mock("undici", () => ({
  WebSocket: class {
    constructor(url, options) { sockets.push(this); this.url = url; this.options = options; }
    send(data) { this.request = JSON.parse(data); }
    close() { this.closed = true; }
    emit(type, payload = {}) { this.onmessage({ data: JSON.stringify({ type, ...payload }) }); }
  },
}));

const model = "gpt-realtime-2.1-mini";
const run = (args = {}) => handleTtsCore({
  provider: "openai", model, input: "سلام", credentials: { apiKey: "fixture" }, ...args,
});
beforeEach(() => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
});
afterEach(() => {
  sockets.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["wav", "pcm", "json", "mp3"])("assembles a completed %s response", async responseFormat => {
  const task = run({ responseFormat, options: { voice: "marin" } });
  const [socket] = sockets;
  expect(socket.url).toBe("wss://api.openai.com/v1/realtime?model=" + model);
  expect(socket.options.headers.Authorization).toBe("Bearer fixture");
  socket.emit("session.created");
  expect(socket.request.response.audio.output.voice).toBe("marin");
  expect(socket.request.response.input[0].content[0].text).toBe("سلام");
  for (const delta of ["AQI=", "AwQ="]) socket.emit("response.output_audio.delta", { delta });
  const usage = { input_tokens: 3, output_tokens: 8 };
  socket.emit("response.done", { response: { status: "completed", usage } });
  const { response, liveUsage } = await task;
  expect(liveUsage).toEqual(usage);
  const bytes = responseFormat === "json" ? Buffer.from((await response.json()).audio, "base64")
    : Buffer.from(await response.arrayBuffer());
  if (responseFormat === "wav") {
    expect(bytes.readUInt32LE(24)).toBe(24000);
    expect(bytes.readUInt32LE(40)).toBe(4);
  }
  if (["wav", "pcm"].includes(responseFormat)) expect([...bytes.slice(-4)]).toEqual([1, 2, 3, 4]);
  else expect(bytes[0]).toBe(255);
  expect(socket.closed).toBe(true);
});

it.each(["error", "incomplete", "close", "abort", "timeout"])("discards partial audio on %s", async reason => {
  vi.useFakeTimers();
  const ac = new AbortController();
  const task = run({ model: model + "/cedar", signal: ac.signal });
  const [socket] = sockets;
  socket.emit("session.created");
  socket.emit("response.output_audio.delta", { delta: "AQI=" });
  if (reason === "abort") ac.abort();
  else if (reason === "timeout") vi.advanceTimersByTime(120001);
  else if (reason === "close") socket.onclose();
  else if (reason === "error") socket.emit("error", { error: { message: "private" } });
  else socket.emit("response.done", { response: { status: reason } });
  const result = await task;
  expect(result.success).toBe(false);
  expect(result.error).not.toContain("private");
  expect(socket.closed).toBe(true);
});

it("validates the format, voice and connection before sending text", async () => {
  for (const args of [{ responseFormat: "opus" }, { model: model + "/nova" }, { outboundProxyEnabled: true }]) {
    expect((await run(args)).status).toBe(400);
  }
  expect(sockets).toHaveLength(0);
});

it("retains explicit Speech API models", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("audio")));
  expect((await run({ model: "tts-1/nova" })).success).toBe(true);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ model: "tts-1", voice: "nova" });
});
