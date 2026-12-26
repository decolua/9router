import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, test } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createRealtimeUpgrade } from "../../src/sse/services/realtimeTransport.js";

const require = createRequire(import.meta.url);
const realtimeHook = Symbol.for("9router.realtimeUpgrade");
const geminiPath = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const openaiPath = "/v1/realtime?model=gpt-realtime";
const gatewayHeaders = { Authorization: "Bearer gateway-key", Cookie: "session=local" };
const upstreamDials = [];
const clients = new Set();
const originalCreateServer = http.createServer;
let keyActive;
let tokenActive;
let ownedSessions;
let gateway;
let upstream;
let port;

beforeAll(async () => {
  upstream = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: ({ req }, done) => {
      const model = new URL(req.url, "http://localhost").searchParams.get("model");
      if (model === "upstream-rejected") done(false, 403, "Private diagnostic from provider");
      else done(true);
    },
  });
  await once(upstream, "listening");
  globalThis[realtimeHook] = createRealtimeUpgrade({
    authenticate: (request) => keyActive && (request.headers.get("authorization") === "Bearer gateway-key" ||
      new URL(request.url).searchParams.get("key") === "gateway-key"),
    getAccess: (_, provider, model) => model === "denied" ? { status: 403 } : { apiKey: `${provider}-key`, connectionId: "fixture-connection" },
    getGeminiToken: (request) => tokenActive &&
      (new URL(request.url).searchParams.get("access_token") === "fixture-token" || request.headers.get("authorization") === "Token fixture-token")
      ? { token: "fixture-token", model: "gemini-4-live" } : null,
    getSessionAccess: (_, family, id) => ownedSessions.get(`${family}/${id}`) || { status: 404 },
    rememberSession: (_, family, id, access) => {
      if (!keyActive || !id) return false;
      ownedSessions.set(`${family}/${id}`, { ...access, apiKey: "pinned-key" });
      return true;
    },
    isEventAllowed: (_, event) => keyActive && event?.session?.delegation?.responses?.model !== "denied",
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

beforeEach(() => {
  keyActive = true;
  tokenActive = true;
  ownedSessions = new Map();
});

afterEach(() => {
  for (const ws of clients) ws.terminate();
  clients.clear();
});

afterAll(async () => {
  delete globalThis[realtimeHook];
  http.createServer = originalCreateServer;
  for (const socket of upstream.clients) socket.terminate();
  await Promise.all([new Promise((resolve) => upstream.close(resolve)), new Promise((resolve) => gateway.close(resolve))]);
});

function client(path, headers = gatewayHeaders, protocols = []) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers, handshakeTimeout: 2_000 });
  ws.on("error", () => {});
  clients.add(ws);
  ws.once("close", () => clients.delete(ws));
  return ws;
}

async function rejected(path, headers) {
  const ws = client(path, headers);
  const [, response] = await once(ws, "unexpected-response");
  response.resume();
  ws.terminate();
  return response.statusCode;
}

test("OpenAI relays the model and bidirectional events through the production upgrade hook", async () => {
  const connected = once(upstream, "connection");
  const ws = client(openaiPath);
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

test("OpenAI accepts the doubled-version path used by SDK base URLs", async () => {
  const connected = once(upstream, "connection");
  const ws = client(`/v1${openaiPath}`);
  const [provider, request] = await connected;
  assert.equal(request.url, openaiPath);
  const delivered = once(ws, "message");
  provider.send('{"type":"session.created"}');
  assert.equal((await delivered)[0].toString(), '{"type":"session.created"}');
});

for (const modelInput of ["models/gemini-3.8-live", "gemini-4-live"]) {
  const model = modelInput.replace(/^models\//, "");
  test(`${model} authorizes setup and relays audio in both directions`, async () => {
    const connected = once(upstream, "connection");
    const dialsBeforeSetup = upstreamDials.length;
    const ws = client(`${geminiPath}?key=gateway-key`, {});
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

test("rejects unauthorized or unsupported upgrades without dialing a provider", async () => {
  const dials = upstreamDials.length;
  assert.equal(await rejected(openaiPath, {}), 401);
  assert.equal(await rejected(`${geminiPath}?key=bad`, {}), 401);
  assert.equal(await rejected("/v1/realtime?model=gemini%2Fgemini-4-live"), 400);
  assert.equal(await rejected("/v1/realtime?call_id=call_123"), 404);
  assert.equal(await rejected("/v1/realtime?call_id=call_123&model=gpt-realtime"), 400);
  assert.equal(await rejected("/v1/realtime?model=denied"), 403);
  assert.equal(await rejected("/unrelated-websocket"), 404);
  assert.equal(upstreamDials.length, dials);
  const response = await fetch(`http://127.0.0.1:${port}/normal`);
  assert.equal(await response.text(), "HTTP still works");
});

test("rejects malformed or denied Gemini setup without opening an upstream session", async () => {
  const dials = upstreamDials.length;
  for (const payload of ["{", '{"setup":{"model":"models/denied"}}']) {
    const ws = client(geminiPath);
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.send(payload);
    assert.equal((await closed)[0], 1008);
  }
  assert.equal(upstreamDials.length, dials);
});

test("rejects Gemini setup when the gateway key was revoked after the upgrade", async () => {
  const dials = upstreamDials.length;
  const ws = client(geminiPath);
  await once(ws, "open");
  keyActive = false;
  const closed = once(ws, "close");
  ws.send('{"setup":{"model":"models/gemini-4-live"}}');
  const [code, reason] = await closed;
  assert.equal(code, 1008);
  assert.equal(reason.toString(), "Invalid 9Router API key");
  assert.equal(upstreamDials.length, dials);
});

test("exposes the upstream HTTP status without relaying private handshake details", async () => {
  const ws = client("/api/v1/realtime?model=upstream-rejected");
  const [code, reason] = await once(ws, "close");
  assert.equal(code, 1011);
  assert.equal(reason.toString(), "Upstream WebSocket rejected (HTTP 403)");
});

test("GPT-Live waits for session.start and registers the session before delivering its acknowledgement", async () => {
  const connected = once(upstream, "connection");
  const dials = upstreamDials.length;
  const ws = client("/v1/live/sessions");
  await once(ws, "open");
  assert.equal(upstreamDials.length, dials);
  ws.send('{"type":"session.start","session":{"model":"openai/gpt-live-1.1"}}');
  const [provider, request] = await connected;
  assert.equal(request.url, "/v1/live/sessions");
  assert.equal(request.headers.authorization, "Bearer openai-key");
  assert.deepEqual(JSON.parse((await once(provider, "message"))[0]), { type: "session.start", session: { model: "gpt-live-1.1" } });

  const acknowledged = once(ws, "message");
  provider.send('{"type":"session.started","session":{"id":"live_fixture"}}');
  assert.equal(JSON.parse((await acknowledged)[0]).session.id, "live_fixture");
  assert.deepEqual(ownedSessions.get("live/live_fixture"), { model: "gpt-live-1.1", connectionId: "fixture-connection", apiKey: "pinned-key" });

  const sidebandConnected = once(upstream, "connection");
  client("/v1/live/sessions/live_fixture/attach");
  const [, sideband] = await sidebandConnected;
  assert.equal(sideband.url, "/v1/live/sessions/live_fixture/attach");
  assert.equal(sideband.headers.authorization, "Bearer pinned-key");
  assert.equal(await rejected("/v1/live/sessions/unknown/attach"), 404);
});

test("GPT-Live does not acknowledge a session if the owning key was revoked during setup", async () => {
  const connected = once(upstream, "connection");
  const ws = client("/v1/live/sessions");
  await once(ws, "open");
  ws.send('{"type":"session.start","session":{"model":"gpt-live-1.1"}}');
  const [provider] = await connected;
  await once(provider, "message");
  keyActive = false;
  const result = Promise.race([once(ws, "close"), once(ws, "message")]);
  provider.send('{"type":"session.started","session":{"id":"live_revoked"}}');
  assert.equal((await result)[0], 1011);
  assert.equal(ownedSessions.size, 0);
});

test("GPT-Live rejects unauthorized delegation at setup without dialing upstream", async () => {
  const dials = upstreamDials.length;
  const ws = client("/v1/live/sessions");
  await once(ws, "open");
  const closed = once(ws, "close");
  ws.send(JSON.stringify({ type: "session.start", session: { model: "gpt-live-1.1", delegation: { type: "responses", responses: { model: "denied" } } } }));
  assert.equal((await closed)[0], 1008);
  assert.equal(upstreamDials.length, dials);
});

test("Realtime call attachments use the credential pinned to the owned call", async () => {
  ownedSessions.set("realtime/call_fixture", { apiKey: "pinned-key" });
  const connected = once(upstream, "connection");
  client("/v1/realtime?call_id=call_fixture");
  const [, request] = await connected;
  assert.equal(request.url, "/v1/realtime?call_id=call_fixture");
  assert.equal(request.headers.authorization, "Bearer pinned-key");
});

test("Realtime translation preserves the native path and does not echo the browser credential", async () => {
  const connected = once(upstream, "connection");
  const ws = client("/v1/realtime/translations?model=gpt-realtime-translate", {}, ["realtime", "openai-insecure-api-key.gateway-key"]);
  await once(ws, "open");
  assert.equal(ws.protocol, "realtime");
  const [, request] = await connected;
  assert.equal(request.url, "/v1/realtime/translations?model=gpt-realtime-translate");
  assert.equal(request.headers.authorization, "Bearer openai-key");
  assert.equal(request.headers["sec-websocket-protocol"], undefined);
});

test("Realtime transcription pins the chosen model on the native intent-only upstream and rejects model changes", async () => {
  const connected = once(upstream, "connection");
  const ws = client("/v1/realtime?intent=transcription");
  const created = once(ws, "message");
  const [provider, request] = await connected;
  assert.equal(request.url, "/v1/realtime?intent=transcription");
  provider.send('{"type":"session.created"}');
  await created;
  const update = once(provider, "message");
  ws.send('{"type":"session.update","session":{"type":"transcription"}}');
  assert.equal(JSON.parse((await update)[0]).session.audio.input.transcription.model, "gpt-live-transcribe");

  const received = [];
  provider.on("message", (data) => received.push(data));
  const closed = once(ws, "close");
  ws.send('{"type":"session.update","session":{"type":"transcription","audio":{"input":{"transcription":{"model":"denied"}}}}}');
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(received, []);
});

test("Realtime transcription checks the current session policy before forwarding a normalized update", async () => {
  const connected = once(upstream, "connection");
  const ws = client("/v1/realtime?intent=transcription");
  const created = once(ws, "message");
  const [provider] = await connected;
  provider.send('{"type":"session.created"}');
  await created;

  const received = [];
  provider.on("message", (data) => received.push(data));
  keyActive = false;
  const closed = once(ws, "close");
  ws.send('{"type":"session.update","session":{"type":"transcription"}}');
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(received, []);
});

test("Gemini constrained sessions forward only a recognized ephemeral token", async () => {
  const route = `${geminiPath}Constrained`;
  assert.equal(await rejected(`${route}?access_token=unknown`, {}), 401);
  const connected = once(upstream, "connection");
  const ws = client(route, { Authorization: "Token fixture-token" });
  await once(ws, "open");
  ws.send('{"setup":{}}');
  const [provider, request] = await connected;
  assert.equal(request.url, `${route}?access_token=fixture-token`);
  assert.equal(request.headers.authorization, undefined);
  assert.equal((await once(provider, "message"))[0].toString(), '{"setup":{}}');
});

test("Gemini constrained sessions reject a model override or revoked token before opening upstream", async () => {
  const route = `${geminiPath}Constrained?access_token=fixture-token`;
  const dials = upstreamDials.length;
  const ws = client(route, {});
  await once(ws, "open");
  const denied = once(ws, "close");
  ws.send('{"setup":{"model":"models/gemini-3.8-live"}}');
  assert.equal((await denied)[0], 1008);
  const revoked = client(route, {});
  await once(revoked, "open");
  tokenActive = false;
  const closed = once(revoked, "close");
  revoked.send('{"setup":{}}');
  assert.equal((await closed)[0], 1008);
  assert.equal(upstreamDials.length, dials);
});
