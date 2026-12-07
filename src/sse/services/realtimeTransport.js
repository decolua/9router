import { STATUS_CODES } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

const GEMINI_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const OPENAI_PATH = "/v1/realtime";
const TIMEOUT_MS = 10_000;
const MAX_PAYLOAD = 16 * 1024 * 1024;
const socketOptions = { maxPayload: MAX_PAYLOAD, perMessageDeflate: false, allowSynchronousEvents: false };

function modelId(value, prefix) {
  if (typeof value !== "string") return null;
  const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(id) ? id : null;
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

function relay(client, upstream, setup) {
  const forward = (source, target) => (data, binary) => {
    if (target.readyState !== WebSocket.OPEN) return;
    if (target.bufferedAmount + data.length > MAX_PAYLOAD) {
      source.close(1013, "Peer is too slow");
      target.terminate();
      return;
    }
    target.send(data, { binary }, (error) => {
      if (error) target.terminate();
    });
  };

  const sendUpstream = forward(client, upstream);
  client.on("message", sendUpstream);
  upstream.on("message", forward(upstream, client));
  client.once("close", (code) => closePeer(upstream, code));
  upstream.once("close", (code) => closePeer(client, code));
  upstream.on("error", () => closePeer(client, 1011, "Upstream WebSocket failed"));
  upstream.once("unexpected-response", (_, response) => {
    closePeer(client, 1011, `Upstream WebSocket rejected (HTTP ${response.statusCode})`);
    upstream.terminate();
  });
  upstream.once("open", () => {
    if (client.readyState !== WebSocket.OPEN) return upstream.terminate();
    if (setup) sendUpstream(...setup);
    client.resume();
  });
}

export function createRealtimeUpgrade({ authenticate, getAccess, connect = (url, options) => new WebSocket(url, options) }) {
  const server = new WebSocketServer({ noServer: true, clientTracking: false, ...socketOptions });

  function startRelay(client, provider, model, apiKey, setup) {
    if (client.readyState !== WebSocket.OPEN) return;
    const url = provider === "gemini"
      ? new URL(GEMINI_PATH, "wss://generativelanguage.googleapis.com")
      : new URL(OPENAI_PATH, "wss://api.openai.com");
    const headers = {};
    if (provider === "gemini") url.searchParams.set("key", apiKey);
    else {
      url.searchParams.set("model", model);
      headers.Authorization = `Bearer ${apiKey}`;
    }
    relay(client, connect(url, { ...socketOptions, headers, handshakeTimeout: TIMEOUT_MS }), setup);
  }

  function waitForGeminiSetup(client, request) {
    const timeout = setTimeout(() => closePeer(client, 1008, "Gemini setup timed out"), TIMEOUT_MS);
    timeout.unref();
    client.once("close", () => clearTimeout(timeout));
    client.once("message", async (data, binary) => {
      client.pause();
      try {
        let frame;
        try { frame = JSON.parse(data.toString()); } catch { /* Invalid first message. */ }
        const model = modelId(frame?.setup?.model, "models/");
        if (!model || Object.keys(frame).length !== 1) {
          return closePeer(client, 1008, "First message must contain setup with a model");
        }

        // The key may have been revoked while the client was waiting to send setup.
        if (!await authenticate(request)) return closePeer(client, 1008, "Invalid 9Router API key");
        const access = await getAccess(request, "gemini", model);
        if (access.status === 403) return closePeer(client, 1008, "API key cannot access this model");
        if (access.status) return closePeer(client, 1011, "Gemini connection unavailable");
        frame.setup.model = `models/${model}`;
        startRelay(client, "gemini", model, access.apiKey, [Buffer.from(JSON.stringify(frame)), binary]);
      } catch {
        closePeer(client, 1011);
      } finally {
        clearTimeout(timeout);
      }
    });
  }

  async function upgrade(req, socket, head, url, provider) {
    const onSocketError = () => socket.destroy();
    socket.on("error", onSocketError);
    const timeout = setTimeout(() => socket.destroy(), TIMEOUT_MS);
    timeout.unref();
    try {
      const request = new Request(url, { headers: req.headers });
      if (!await authenticate(request)) return rejectUpgrade(socket, 401);

      let model;
      let apiKey;
      if (provider === "openai") {
        model = modelId(url.searchParams.get("model"), "openai/");
        if (!model || url.searchParams.has("call_id") || url.searchParams.has("intent")) {
          return rejectUpgrade(socket, 400);
        }
        const access = await getAccess(request, provider, model);
        if (access.status) return rejectUpgrade(socket, access.status);
        apiKey = access.apiKey;
      }
      if (socket.destroyed) return;
      server.handleUpgrade(req, socket, head, (client) => {
        client.on("error", () => client.terminate());
        if (provider === "gemini") waitForGeminiSetup(client, request);
        else {
          client.pause();
          try {
            startRelay(client, provider, model, apiKey);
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
    if (url.pathname === GEMINI_PATH) void upgrade(req, socket, head, url, "gemini");
    else if (url.pathname === OPENAI_PATH || url.pathname === `/api${OPENAI_PATH}`) {
      void upgrade(req, socket, head, url, "openai");
    } else return false;
    return true;
  };
}
