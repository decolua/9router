import { createHmac, timingSafeEqual } from "node:crypto";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { getProviderConnectionById } from "@/lib/localDb";
import { checkKeyLimits, extractClientApiKey } from "../services/keyAccess.js";
import { getRealtimeProviderAccess } from "../services/realtimeAccess.js";
import {
  finishPendingVoiceSession,
  isOpenAIVoiceSessionId,
  rememberOpenAIVoiceSession,
  resolveOpenAIVoiceSession,
} from "../services/realtimeSessions.js";

const OPENAI = "https://api.openai.com";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const TRANSLATION_MODEL = "gpt-realtime-translate";
const REALTIME_ACTIONS = new Set(["accept", "hangup", "refer", "reject"]);
const LIVE_ACTIONS = new Set([...REALTIME_ACTIONS, "fork"]);

const CLIENT_SECRET = { method: "POST", secret: true };
const OPERATIONS = {
  live: {
    sessions: { method: "POST", creates: "json", negotiates: true },
    sip_webhook: { method: "POST", webhook: true },
  },
  realtime: {
    calls: { method: "POST", creates: "location", negotiates: true, multipart: true },
    client_secrets: CLIENT_SECRET,
    "translations/calls": { method: "POST", translationCall: true, negotiates: true },
    "translations/client_secrets": { ...CLIENT_SECRET, model: TRANSLATION_MODEL },
    sip_webhook: { method: "POST", webhook: true },
  },
};

function error(status, message) {
  return Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } });
}

function findOperation(family, segments, method) {
  if (!Object.hasOwn(OPERATIONS, family) || !Array.isArray(segments)) return null;
  const name = segments.join("/");
  const known = OPERATIONS[family];
  if (Object.hasOwn(known, name)) return known[name].method === method ? { name, ...known[name] } : null;

  const [resource, id, action] = segments;
  if (segments.length !== 3 || !isOpenAIVoiceSessionId(id) || resource !== (family === "live" ? "sessions" : "calls")) return null;
  if (family === "live" && method === "GET" && action === "content") return { name, id, recording: true };
  const actions = family === "live" ? LIVE_ACTIONS : REALTIME_ACTIONS;
  if (method !== "POST" || !actions.has(action)) return null;
  return { name, id, action, ...(action === "fork" && { creates: "json", negotiates: true }) };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function modelId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(value) ? value : null;
}

async function readBody(request) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        // Cancel without waiting up to the client's request deadline.
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function parseBody(request, operation) {
  if (operation.recording) return {};
  const raw = await readBody(request);
  if (raw === null) return { response: error(413, "Voice request body is too large") };
  try {
    if (operation.multipart) {
      const type = request.headers.get("content-type");
      if (!type?.toLowerCase().startsWith("multipart/form-data;")) return { response: error(415, "Call creation requires multipart SDP and session configuration") };
      const data = await new Response(raw, { headers: { "Content-Type": type } }).formData();
      const sdp = data.getAll("sdp");
      const configs = data.getAll("session");
      if (sdp.length !== 1 || configs.length > 1 || [...data.keys()].some((field) => field !== "sdp" && field !== "session")) {
        return { response: error(400, "Expected one SDP offer and optional session configuration") };
      }
      const offer = typeof sdp[0] === "string" ? sdp[0] : await sdp[0].text();
      const entry = configs[0];
      const session = entry === undefined ? undefined : JSON.parse(typeof entry === "string" ? entry : await entry.text());
      if (!offer || (session !== undefined && !object(session))) return { response: error(400, "Invalid SDP or session configuration") };
      const body = new FormData();
      body.set("sdp", offer);
      if (session) body.set("session", JSON.stringify(session));
      return { session, body };
    }

    if (raw.length === 0) return { json: {} };
    const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (type !== "application/json") return { response: error(415, "Expected an application/json body") };
    const json = JSON.parse(new TextDecoder().decode(raw));
    if (!object(json) || (json.session !== undefined && !object(json.session))) return { response: error(400, "Invalid session configuration") };
    return { json, session: json.session ?? (operation.action === "accept" ? json : undefined) };
  } catch {
    return { response: error(400, "Invalid voice request body") };
  }
}

function callerResponse(response, location) {
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {});
    return error(response.status, "OpenAI denied the voice request");
  }
  const headers = new Headers({ "Cache-Control": "no-store" });
  for (const name of ["content-type", "content-disposition", "x-request-id", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (location) headers.set("Location", location);
  return new Response(response.body, { status: response.status, headers });
}

function callIdFromLocation(location) {
  if (!location) return null;
  try {
    const url = new URL(location, OPENAI);
    if (url.origin !== OPENAI) return null;
    const id = /^\/v1\/realtime\/calls\/([^/]+)$/.exec(url.pathname)?.[1];
    return isOpenAIVoiceSessionId(id) ? id : null;
  } catch {
    return null;
  }
}

async function callUpstream(request, name, apiKey, body, type, dcid) {
  const headers = new Headers({ Authorization: `Bearer ${apiKey}` });
  const safetyId = request.headers.get("OpenAI-Safety-Identifier");
  if (safetyId) headers.set("OpenAI-Safety-Identifier", safetyId);
  if (type) headers.set("Content-Type", type);
  const url = new URL(`/v1/${name}`, OPENAI);
  if (dcid !== undefined) url.searchParams.set("dcid", dcid);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), UPSTREAM_TIMEOUT_MS);
  timer.unref();
  try {
    return await fetch(url.href, {
      method: request.method,
      headers,
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([request.signal, deadline.signal]),
    });
  } catch (cause) {
    if (deadline.signal.aborted) return error(504, "OpenAI voice request timed out");
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

async function openTranslationCall(request, connection, payload) {
  const { sdp, session } = payload.json;
  if (typeof sdp !== "string" || !sdp.trim() || !session?.audio?.output?.language) {
    return error(400, "Supply an SDP offer and session.audio.output.language");
  }
  const secretResponse = await callUpstream(request, "realtime/translations/client_secrets", connection.apiKey,
    JSON.stringify({ session: { ...session, model: TRANSLATION_MODEL } }), "application/json");
  if (!secretResponse.ok) return callerResponse(secretResponse);
  const { value } = await secretResponse.json();
  if (typeof value !== "string" || !value) return error(502, "OpenAI returned an invalid translation client secret");
  return callerResponse(await callUpstream(request, "realtime/translations/calls", value, sdp, "application/sdp"));
}

async function registerSipInvite(request, family, key) {
  const secret = process.env.OPENAI_VOICE_SIP_WEBHOOK_SECRET;
  const connectionId = process.env.OPENAI_VOICE_SIP_CONNECTION_ID;
  if (!secret?.startsWith("whsec_") || !connectionId || family !== process.env.OPENAI_VOICE_SIP_FAMILY ||
      key.id !== process.env.OPENAI_VOICE_SIP_ROUTER_KEY_ID) return error(404, "SIP webhook is not configured");

  const id = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const signature = request.headers.get("webhook-signature");
  if (!id || !/^\d{1,12}$/.test(timestamp || "") || !signature || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) {
    return error(401, "Invalid OpenAI webhook signature");
  }

  const body = await readBody(request);
  if (body === null) return error(413, "Voice request body is too large");
  const secretBytes = Buffer.from(secret.slice(6), "base64");
  if (secretBytes.length < 16) return error(404, "SIP webhook is not configured");
  const mac = createHmac("sha256", secretBytes).update(`${id}.${timestamp}.`).update(body).digest();
  const verified = signature.split(/\s+/).some((part) => {
    if (!part.startsWith("v1,")) return false;
    const candidate = Buffer.from(part.slice(3), "base64");
    return candidate.length === mac.length && timingSafeEqual(candidate, mac);
  });
  if (!verified) return error(401, "Invalid OpenAI webhook signature");

  let event;
  try { event = JSON.parse(body.toString()); } catch { return error(400, "Invalid OpenAI webhook body"); }
  const liveInvite = event?.type === "live.call.incoming" ||
    (event?.type === "live.transport.incoming" && event.data?.type === "sip");
  const sipId = family === "live"
    ? liveInvite && event.data?.session_id
    : event?.type === "realtime.call.incoming" && event.data?.call_id;
  if (!sipId) return new Response(null, { status: 204 });
  if (!isOpenAIVoiceSessionId(sipId)) return error(400, "Invalid OpenAI voice session ID");
  const connection = await getProviderConnectionById(connectionId);
  if (connection?.provider !== "openai" || !connection.isActive || !connection.apiKey) return error(503, "OpenAI voice connection unavailable");
  const saved = await rememberOpenAIVoiceSession(request, family, sipId, { connectionId, pending: true });
  return saved ? new Response(null, { status: 204 }) : error(409, "OpenAI voice session is already registered");
}

async function handleAuthorized(request, family, operation, key) {
  if (operation.webhook) return registerSipInvite(request, family, key);
  const payload = await parseBody(request, operation);
  if (payload.response) return payload.response;
  const { session, json } = payload;
  const model = session?.model ?? operation.model ?? (operation.translationCall ? TRANSLATION_MODEL : null);
  if ((model !== null && !modelId(model)) || (operation.model && operation.model !== model) ||
      (operation.translationCall && model !== TRANSLATION_MODEL)) return error(400, "Invalid OpenAI voice model");

  const usesWebRtc = operation.negotiates && (family === "realtime" || json?.transport?.type === "webrtc" || operation.action === "fork");
  if (key.access?.restricted && (operation.secret || usesWebRtc)) {
    return error(403, "This voice method requires an unrestricted 9Router API key");
  }

  if (key.access?.restricted && (session?.delegation?.type === "responses" || session?.audio?.input?.transcription)) {
    return error(403, "Auxiliary models are not supported with restricted keys on this voice method");
  }

  const connection = operation.id
    ? await resolveOpenAIVoiceSession(request, family, operation.id, { action: operation.action, model })
    : await getRealtimeProviderAccess(request, "openai", model);
  if (connection.status) return error(connection.status, connection.status === 404 ? "Unknown voice session" : "OpenAI voice session unavailable");
  if (operation.id && model && model !== connection.model) return error(400, "An existing voice session cannot change models");
  if (operation.translationCall) return openTranslationCall(request, connection, payload);

  const dcids = operation.multipart ? new URL(request.url).searchParams.getAll("dcid") : [];
  if (dcids.length > 1 || (dcids.length && (!/^\d{1,5}$/.test(dcids[0]) || Number(dcids[0]) > 65534))) {
    return error(400, "Invalid WebRTC data channel ID");
  }

  const body = payload.body ?? (json && (Object.keys(json).length || operation.secret) ? JSON.stringify(json) : undefined);
  const response = await callUpstream(request, `${family}/${operation.name}`, connection.apiKey, body,
    typeof body === "string" ? "application/json" : undefined, dcids[0]);
  if (response.ok && connection.pending) await finishPendingVoiceSession(request, family, operation.id, model, operation.action === "accept");
  if (!response.ok || !operation.creates) return callerResponse(response);

  const id = operation.creates === "json"
    ? (await response.clone().json()).session?.id
    : callIdFromLocation(response.headers.get("Location"));
  const saved = await rememberOpenAIVoiceSession(request, family, id, { model: connection.model ?? model, connectionId: connection.connectionId });
  if (!saved) {
    void response.body?.cancel().catch(() => {});
    return error(502, "OpenAI returned a voice session that could not be registered");
  }
  return callerResponse(response, operation.creates === "location" ? `/v1/realtime/calls/${id}` : undefined);
}

export async function handleOpenAIVoiceHttp(request, family, segments) {
  const operation = findOperation(family, segments, request.method);
  if (!operation) return error(404, "Unknown OpenAI voice method");
  try {
    const key = await getApiKeyByKey(extractClientApiKey(request));
    if (!key?.isActive) return error(401, "An active 9Router API key is required");
    const denied = await checkKeyLimits(key);
    if (denied) {
      denied.headers.set("Cache-Control", "no-store");
      return denied;
    }
    return await handleAuthorized(request, family, operation, key);
  } catch {
    return error(502, "OpenAI voice request failed");
  }
}
