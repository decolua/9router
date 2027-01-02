import { STATUS_CODES } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

const GEMINI_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const LIVE_PATH = "/v1/live/sessions";
const REALTIME_PATH = "/v1/realtime";
const TRANSLATION_PATH = REALTIME_PATH + "/translations";
const TOKEN_PROTOCOL_PREFIX = "openai-insecure-api-key.";
const TIMEOUT_MS = 10_000;
const MAX_PAYLOAD = 16 * 1024 * 1024;
const socketOptions = { maxPayload: MAX_PAYLOAD, perMessageDeflate: false, allowSynchronousEvents: false };

function modelId(value, prefix) {
  if (typeof value !== "string") return null;
  const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(id) ? id : null;
}

function readEvent(data) {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function resolveRoute(url) {
  if (url.pathname === GEMINI_PATH) return { kind: "gemini", path: GEMINI_PATH };
  if (url.pathname === GEMINI_PATH + "Constrained") return { kind: "gemini-token", path: url.pathname };

  // Match the HTTP gateway's normal, internal and doubled-version rewrites.
  const path = url.pathname.replace(/^\/(?:api|v1)(?=\/v1\/)/, "");
  if (path === LIVE_PATH) return { kind: "live", path };
  const attached = path.match(/^\/v1\/live\/sessions\/([a-zA-Z0-9_-]{1,200})\/attach$/);
  if (attached) return { kind: "sideband", path, family: "live", id: attached[1] };

  if (path === TRANSLATION_PATH) {
    return { kind: "translation", path, model: modelId(url.searchParams.get("model"), "openai/") };
  }
  if (path !== REALTIME_PATH) return null;
  const callId = url.searchParams.get("call_id");
  const model = url.searchParams.get("model");
  const intent = url.searchParams.get("intent");
  if (url.searchParams.has("call_id")) {
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(callId || "") || model !== null || intent !== null) {
      return { kind: "invalid" };
    }
    return { kind: "sideband", path, family: "realtime", id: callId };
  }
  if (intent === "transcription") {
    return { kind: "transcription", path, model: modelId(model ?? "gpt-live-transcribe", "openai/") };
  }
  if (intent !== null) return { kind: "invalid" };
  return { kind: "realtime", path, model: modelId(model, "openai/") };
}

function requestForUpgrade(url, req, route) {
  const headers = new Headers(req.headers);
  if (route.kind.startsWith("gemini") || headers.has("authorization")) return new Request(url, { headers });
  const protocols = (headers.get("sec-websocket-protocol") || "").split(",").map(value => value.trim());
  const apiProtocol = protocols.find(value => value.startsWith(TOKEN_PROTOCOL_PREFIX));
  if (apiProtocol) headers.set("authorization", "Bearer " + apiProtocol.slice(TOKEN_PROTOCOL_PREFIX.length));
  return new Request(url, { headers });
}

function rejectUpgrade(socket, status) {
  if (!socket.destroyed) {
    socket.once("error", () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function closePeer(peer, code, reason) {
  if (peer.readyState === WebSocket.CONNECTING) peer.terminate();
  if (peer.readyState !== WebSocket.OPEN) return;
  peer.resume();
  if (code === 1005) peer.close();
  else peer.close(code === 1006 ? 1011 : code, reason);
}

function forwardFrames(source, target, inspect) {
  let queue = Promise.resolve();
  let pendingBytes = 0;
  function send(data, binary) {
    if (target.readyState !== WebSocket.OPEN || source.readyState !== WebSocket.OPEN) return;
    if (target.bufferedAmount + data.length > MAX_PAYLOAD) {
      closePeer(source, 1013, "Peer is too slow");
      target.terminate();
      return;
    }
    target.send(data, { binary }, (error) => {
      if (error) target.terminate();
    });
  }

  return (data, binary) => {
    if (!inspect) return send(data, binary);
    pendingBytes += data.length;
    if (pendingBytes > MAX_PAYLOAD) {
      closePeer(source, 1013, "Too much pending audio or data");
      target.terminate();
      return;
    }
    queue = queue.then(async () => {
      if (source.readyState !== WebSocket.OPEN || target.readyState !== WebSocket.OPEN) return;
      const decision = await inspect(data);
      if (decision?.denied) return closePeer(source, 1008, "API key cannot access this model");
      send(decision?.data ?? data, binary);
    }).catch(() => {
      closePeer(source, 1011, "Could not validate session event");
    }).finally(() => { pendingBytes -= data.length; });
  };
}

function relay(client, upstream, { setup, inspectClient, inspectUpstream }) {
  const toUpstream = forwardFrames(client, upstream, inspectClient);
  client.on("message", toUpstream);
  upstream.on("message", forwardFrames(upstream, client, inspectUpstream));
  client.once("close", (code) => closePeer(upstream, code));
  upstream.once("close", (code) => closePeer(client, code));
  upstream.on("error", () => closePeer(client, 1011, "Upstream WebSocket failed"));
  upstream.once("unexpected-response", (_, response) => {
    closePeer(client, 1011, `Upstream WebSocket rejected (HTTP ${response.statusCode})`);
    upstream.terminate();
  });
  upstream.once("open", () => {
    if (client.readyState !== WebSocket.OPEN) return upstream.terminate();
    if (setup) toUpstream(...setup);
    client.resume();
  });
}

function openAIHeaders(request, apiKey) {
  const headers = { Authorization: "Bearer " + apiKey };
  const safetyId = request.headers.get("openai-safety-identifier");
  if (safetyId && safetyId.length <= 128) headers["OpenAI-Safety-Identifier"] = safetyId;
  return headers;
}

export function createRealtimeUpgrade({
  authenticate,
  getAccess,
  getSessionAccess,
  rememberSession,
  getGeminiToken,
  isEventAllowed = async () => true,
  connect = (url, options) => new WebSocket(url, options),
}) {
  const server = new WebSocketServer({
    noServer: true, clientTracking: false, ...socketOptions,
    // Browser clients offer their gateway credential in a subprotocol. Never echo it.
    handleProtocols: (protocols) => protocols.has("realtime") ? "realtime" : false,
  });

  function startRelay(client, request, route, access, setup) {
    if (client.readyState !== WebSocket.OPEN) return;
    const gemini = route.kind.startsWith("gemini");
    const upstreamUrl = new URL(route.path, gemini ? "wss://generativelanguage.googleapis.com" : "wss://api.openai.com");
    const headers = gemini ? {} : openAIHeaders(request, access.apiKey);
    if (route.kind === "gemini") upstreamUrl.searchParams.set("key", access.apiKey);
    if (route.kind === "gemini-token") upstreamUrl.searchParams.set("access_token", access.token);
    if (route.kind === "realtime" || route.kind === "translation") upstreamUrl.searchParams.set("model", route.model);
    if (route.kind === "transcription") upstreamUrl.searchParams.set("intent", "transcription");
    if (route.kind === "sideband" && route.family === "realtime") upstreamUrl.searchParams.set("call_id", route.id);

    let started = false;
    const inspectClient = gemini ? undefined : async (data) => {
      const event = readEvent(data);
      if (event?.type === "session.start") {
        if (route.kind !== "live" || started) return { denied: true };
        started = true;
      }
      if (route.kind === "transcription" &&
          (event?.type === "session.update" || event?.type === "transcription_session.update")) {
        // The gateway's query model is authorized before connecting. OpenAI
        // selects it from the update on this endpoint, so keep the two in sync.
        if (event.type !== "session.update" || event.session?.type !== "transcription") return { denied: true };
        const audio = event.session.audio;
        const input = audio?.input;
        const transcription = input?.transcription;
        if (transcription !== undefined && (!transcription || typeof transcription !== "object" || Array.isArray(transcription))) return { denied: true };
        if (transcription?.model !== undefined && transcription.model !== route.model) return { denied: true };
        event.session.audio = { ...audio, input: { ...input, transcription: { ...transcription, model: route.model } } };
        if (!await isEventAllowed(request, event)) return { denied: true };
        started = true;
        return { data: Buffer.from(JSON.stringify(event)) };
      }
      if (route.kind === "transcription" && !started) return { denied: true };
      if (!await isEventAllowed(request, event)) return { denied: true };
    };
    const inspectUpstream = route.kind === "live" && rememberSession ? async (data) => {
      const event = readEvent(data);
      if (event?.type === "session.started") {
        const saved = await rememberSession(request, "live", event.session?.id, { model: route.model, connectionId: access.connectionId });
        if (!saved) throw new Error("Could not register live session ownership");
      }
    } : undefined;
    relay(client, connect(upstreamUrl, { ...socketOptions, headers, handshakeTimeout: TIMEOUT_MS }), {
      setup, inspectClient, inspectUpstream,
    });
  }

  function waitForSetup(client, request, route, tokenAccess) {
    const timeout = setTimeout(() => closePeer(client, 1008, "Session setup timed out"), TIMEOUT_MS);
    timeout.unref();
    client.once("close", () => clearTimeout(timeout));
    client.once("message", async (data, binary) => {
      client.pause();
      try {
        const event = readEvent(data);
        if (route.kind === "gemini-token") {
          const access = await getGeminiToken(request);
          if (!access || access.model !== tokenAccess.model) return closePeer(client, 1008, "Invalid Gemini Live token");
          if (!event?.setup || typeof event.setup !== "object" || Array.isArray(event.setup) ||
              Object.keys(event).length !== 1) return closePeer(client, 1008, "First message must contain setup");
          const model = event.setup.model;
          if (model !== undefined && modelId(model, "models/") !== access.model) {
            return closePeer(client, 1008, "Token cannot access this model");
          }
          return startRelay(client, request, route, access, [data, binary]);
        }

        const gemini = route.kind === "gemini";
        const model = gemini ? modelId(event?.setup?.model, "models/") : modelId(event?.session?.model, "openai/");
        const validSetup = gemini ? event?.setup && Object.keys(event).length === 1 : event?.type === "session.start";
        if (!model || !validSetup) return closePeer(client, 1008, "First message must select a model");
        if (!await authenticate(request)) return closePeer(client, 1008, "Invalid 9Router API key");
        if (!gemini && !await isEventAllowed(request, event)) {
          return closePeer(client, 1008, "API key cannot access this model");
        }
        const access = await getAccess(request, gemini ? "gemini" : "openai", model);
        if (access.status === 403) return closePeer(client, 1008, "API key cannot access this model");
        if (access.status) return closePeer(client, 1011, "Provider connection unavailable");
        if (gemini) event.setup.model = "models/" + model;
        else event.session.model = model;
        startRelay(client, request, { ...route, model }, access, [Buffer.from(JSON.stringify(event)), binary]);
      } catch {
        closePeer(client, 1011);
      } finally {
        clearTimeout(timeout);
      }
    });
  }

  async function upgrade(req, socket, head, url, route) {
    const onSocketError = () => socket.destroy();
    socket.on("error", onSocketError);
    const timeout = setTimeout(() => socket.destroy(), TIMEOUT_MS);
    timeout.unref();
    try {
      const request = requestForUpgrade(url, req, route);
      const tokenAccess = route.kind === "gemini-token" ? await getGeminiToken(request) : null;
      if (!(route.kind === "gemini-token" ? tokenAccess : await authenticate(request))) {
        return rejectUpgrade(socket, 401);
      }

      const needsSetup = route.kind === "gemini" || route.kind === "gemini-token" || route.kind === "live";
      let access;
      if (!needsSetup) {
        if (route.kind === "sideband") access = await getSessionAccess(request, route.family, route.id);
        else if (route.model) access = await getAccess(request, "openai", route.model);
        else return rejectUpgrade(socket, 400);
        if (access.status) return rejectUpgrade(socket, access.status);
      }

      if (socket.destroyed) return;
      server.handleUpgrade(req, socket, head, (client) => {
        client.on("error", () => client.terminate());
        if (needsSetup) waitForSetup(client, request, route, tokenAccess);
        else {
          client.pause();
          try {
            startRelay(client, request, route, access);
          } catch {
            closePeer(client, 1011);
          }
        }
      });
    } catch {
      rejectUpgrade(socket, 500);
    } finally {
      clearTimeout(timeout);
      socket.off("error", onSocketError);
    }
  }

  return (req, socket, head) => {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { return false; }
    const route = resolveRoute(url);
    if (!route) return false;
    void upgrade(req, socket, head, url, route);
    return true;
  };
}
