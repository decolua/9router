import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { createRealtimeUpgrade } from "../../src/sse/services/realtimeTransport.js";

const require = createRequire(import.meta.url);
const geminiPath = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const openaiPath = "/v1/realtime?model=gpt-realtime";
const gatewayHeaders = { Authorization: "Bearer gateway-key", Cookie: "session=local" };
const upstreamDials = [];
let gateway;
let upstream;
let port;

before(async () => {
  upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  globalThis[Symbol.for("9router.realtimeUpgrade")] = createRealtimeUpgrade({
    authenticate: (request) => request.headers.get("authorization") === "Bearer gateway-key" ||
      new URL(request.url).searchParams.get("key") === "gateway-key",
    getAccess: (_, provider, model) => model === "denied" ? { status: 403 } : { apiKey: `${provider}-key` },
    connect: (url, options) => {
      upstreamDials.push(url.href);
      return new WebSocket(`ws://127.0.0.1:${upstream.address().port}${url.pathname}${url.search}`, options);
    },
  });
  require("../../custom-server.js");
  gateway = http.createServer((_, response) => response.end("HTTP still works"));
  gateway.on("upgrade", (_, socket) => socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"));
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  port = gateway.address().port;
});

after(async () => {
  for (const socket of upstream.clients) socket.terminate();
  await Promise.all([new Promise((resolve) => upstream.close(resolve)), new Promise((resolve) => gateway.close(resolve))]);
  delete globalThis[Symbol.for("9router.realtimeUpgrade")];
});

function client(path, headers = gatewayHeaders) {
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, handshakeTimeout: 2_000 });
}

async function rejected(path, headers) {
  const ws = client(path, headers);
  const [, response] = await once(ws, "unexpected-response");
  response.resume();
  ws.on("error", () => {});
  ws.terminate();
  return response.statusCode;
}

test("OpenAI relays the model and bidirectional events through the production upgrade hook", { timeout: 5000 }, async (t) => {
  const connected = once(upstream, "connection");
  const ws = client(openaiPath);
  t.after(() => ws.terminate());
  const firstEvent = once(ws, "message");
  await once(ws, "open");
  // Clients may send immediately on open, before the provider handshake finishes.
  const input = JSON.stringify({ type: "input_audio_buffer.append", audio: "AAAA" });
  ws.send(input);
  const [provider, request] = await connected;
  assert.equal(upstreamDials.at(-1), "wss://api.openai.com/v1/realtime?model=gpt-realtime");
  assert.equal(request.url, openaiPath);
  assert.equal(request.headers.authorization, "Bearer openai-key");
  assert.equal(request.headers.cookie, undefined);

  const providerInput = once(provider, "message");
  provider.send('{"type":"session.created"}');
  assert.equal((await firstEvent)[0].toString(), '{"type":"session.created"}');
  assert.equal((await providerInput)[0].toString(), input);
  const closed = once(provider, "close");
  ws.close(1000);
  assert.equal((await closed)[0], 1000);
});

for (const modelInput of ["models/gemini-3.8-live", "gemini-4-live"]) {
  const model = modelInput.replace(/^models\//, "");
  test(`${model} authorizes setup and relays audio in both directions`, { timeout: 5000 }, async (t) => {
    const connected = once(upstream, "connection");
    const dialsBeforeSetup = upstreamDials.length;
    const ws = client(`${geminiPath}?key=gateway-key`, {});
    t.after(() => ws.terminate());
    await once(ws, "open");
    assert.equal(upstreamDials.length, dialsBeforeSetup);

    const setup = { setup: { model: modelInput, generationConfig: { responseModalities: ["AUDIO"] } } };
    ws.send(JSON.stringify(setup));
    const [provider, request] = await connected;
    assert.equal(upstreamDials.at(-1), `wss://generativelanguage.googleapis.com${geminiPath}?key=gemini-key`);
    assert.equal(request.url, `${geminiPath}?key=gemini-key`);
    assert.equal(request.headers.authorization, undefined);
    setup.setup.model = `models/${model}`;
    assert.deepEqual(JSON.parse((await once(provider, "message"))[0]), setup);

    const handshake = once(ws, "message");
    provider.send('{"setupComplete":{}}');
    assert.deepEqual(JSON.parse((await handshake)[0]), { setupComplete: {} });
    const audio = { realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } } };
    const audioEvent = once(provider, "message");
    ws.send(JSON.stringify(audio));
    assert.deepEqual(JSON.parse((await audioEvent)[0]), audio);
    const serverEvent = once(ws, "message");
    const audioResponse = { serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAB", mimeType: "audio/pcm;rate=24000" } }] }, turnComplete: true } };
    provider.send(Buffer.from(JSON.stringify(audioResponse)));
    const [data, binary] = await serverEvent;
    assert.equal(binary, true);
    assert.deepEqual(JSON.parse(data), audioResponse);
    const closed = once(ws, "close");
    provider.close(1000);
    assert.equal((await closed)[0], 1000);
  });
}

test("rejects unauthorized or unsupported upgrades without dialing a provider", { timeout: 5000 }, async () => {
  const dials = upstreamDials.length;
  assert.equal(await rejected(openaiPath, {}), 401);
  assert.equal(await rejected(`${geminiPath}?key=bad`, {}), 401);
  assert.equal(await rejected("/v1/realtime?call_id=call_123"), 400);
  assert.equal(await rejected("/v1/realtime?model=denied"), 403);
  assert.equal(await rejected("/unrelated-websocket"), 404);
  assert.equal(upstreamDials.length, dials);
  const response = await fetch(`http://127.0.0.1:${port}/normal`);
  assert.equal(await response.text(), "HTTP still works");
});

test("rejects malformed or denied Gemini setup without opening an upstream session", { timeout: 5000 }, async (t) => {
  const dials = upstreamDials.length;
  for (const payload of ["{", '{"setup":{"model":"models/denied"}}']) {
    const ws = client(geminiPath);
    t.after(() => ws.terminate());
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.send(payload);
    assert.equal((await closed)[0], 1008);
  }
  assert.equal(upstreamDials.length, dials);
});
