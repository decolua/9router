import { STATUS_CODES } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { getSettings } from "@/lib/localDb";
import { getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";
import { connectSoniox, requiresProxy, socketOptions, sonioxModel } from "open-sse/handlers/sonioxStt.js";

const path = "/v1/soniox/transcribe-websocket";
const allowedFields = ["audio_format", "sample_rate", "num_channels", "language_hints", "language_hints_strict",
  "enable_speaker_diarization", "enable_language_identification", "enable_endpoint_detection",
  "max_endpoint_delay_ms", "context", "translation"];

function relay(client, upstream) {
  let started = false;
  const stop = (code = 1011) => {
    clearTimeout(timer);
    for (const peer of [client, upstream]) {
      if (peer.readyState === WebSocket.CONNECTING) peer.terminate();
      else if (peer.readyState === WebSocket.OPEN) {
        peer.resume();
        peer.close(code);
      }
    }
  };
  const timer = setTimeout(() => stop(1008), 10000);
  client.pause();
  upstream.once("open", () => client.resume());
  for (const peer of [client, upstream]) {
    peer.on("error", () => stop());
    peer.on("close", code => stop(code === 1000 ? 1000 : 1011));
  }
  function forward(peer, data, binary) {
    if (peer.readyState !== WebSocket.OPEN || peer.bufferedAmount + data.length > socketOptions.maxPayload) {
      return stop(1013);
    }
    peer.send(data, { binary });
  }
  client.on("message", (data, binary) => {
    try {
      if (!started) {
        if (binary || data.length > 65536) return stop(1008);
        const config = JSON.parse(data.toString());
        if (config.model !== sonioxModel || config.api_key != null) return stop(1008);
        const payload = { model: sonioxModel, audio_format: "auto" };
        for (const field of allowedFields) if (Object.hasOwn(config, field)) payload[field] = config[field];
        started = true;
        clearTimeout(timer);
        return forward(upstream, JSON.stringify(payload), false);
      }
      if (binary || !data.length) return forward(upstream, data, binary);
      const { type } = JSON.parse(data.toString());
      if (!["keepalive", "finalize"].includes(type)) return stop(1008);
      forward(upstream, JSON.stringify({ type }), false);
    } catch {
      stop(1008);
    }
  });
  upstream.on("message", data => {
    try {
      const event = JSON.parse(data.toString());
      if (event.error_code || event.error_message) return stop();
      forward(client, data, false);
    } catch {
      stop();
    }
  });
}

function reject(socket, status) {
  if (!socket.destroyed) socket.end("HTTP/1.1 " + status + " " + STATUS_CODES[status] + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

export function createSonioxUpgrade(connect = connectSoniox) {
  const server = new WebSocketServer({ noServer: true, ...socketOptions, handleProtocols: () => false });
  async function upgrade(req, socket, head) {
    const request = new Request("http://localhost" + path, { headers: req.headers });
    const key = extractClientApiKey(request);
    if (!key || !await isValidApiKey(key)) return reject(socket, 401);
    const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), sonioxModel, "soniox", sonioxModel);
    if (denied) return reject(socket, denied.status);
    const settings = await getSettings();
    const account = await getProviderCredentials("soniox", new Set(), sonioxModel);
    if (!account?.apiKey || requiresProxy(settings.outboundProxyEnabled, account.providerSpecificData)) {
      return reject(socket, 503);
    }
    if (socket.destroyed) return;
    server.handleUpgrade(req, socket, head, client => {
      try { relay(client, connect(account.apiKey)); } catch { client.terminate(); }
    });
  }
  return (req, socket, head) => {
    if (req.url !== path && req.url !== "/api" + path) return false;
    socket.once("error", () => socket.destroy());
    void upgrade(req, socket, head).catch(() => reject(socket, 500));
    return true;
  };
}

export function installSonioxUpgrade() {
  globalThis[Symbol.for("9router.sonioxUpgrade")] = createSonioxUpgrade();
}
