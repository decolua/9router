import { createProviderConnection } from "@/models";
import { toProviderConnectionResponse } from "@/lib/providerConnectionResponse";
import { doubaoDebug, doubaoError } from "open-sse/utils/doubaoDebug.js";

export const DOUBAO_PROVIDER_ID = "doubao-work";

function sanitizeConnection(connection) {
  const sanitized = toProviderConnectionResponse(connection);
  // Device fingerprints are not dashboard response data, even though the
  // generic sanitizer retains providerSpecificData for some providers.
  if (sanitized && typeof sanitized === "object") delete sanitized.providerSpecificData;
  return sanitized;
}

// Only whitelisted session fields reach the browser. Credentials, cookies,
// CSRF/QR tokens and internal poll state stay in the server-side store.
export function toPublicSession(state) {
  if (!state || typeof state !== "object") return null;
  const payload = {
    sessionId: state.sessionId,
    status: state.status,
    message: state.message || "",
    expiresAt: state.expiresAt,
  };
  if (state.image) payload.image = state.image;
  return payload;
}

export function doubaoErrorPayload(error) {
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  return { status, body: { error: error?.message || "豆包登录失败" } };
}

// Cookie goes into accessToken so generic cleanup keeps it out of client
// responses; the device triple is persisted for the chat executor only.
export async function createDoubaoConnection(credentials, name) {
  const cookie = credentials?.cookie;
  const device = credentials?.device;
  if (typeof cookie !== "string" || !cookie.trim() || !device?.fp || !device?.deviceId || !device?.webId) {
    doubaoError("connection.create.invalid", new Error("登录凭据不完整"), { nameProvided: Boolean(name) });
    throw Object.assign(new Error("登录凭据不完整"), { statusCode: 400 });
  }

  doubaoDebug("connection.create.start", {
    nameProvided: Boolean(name),
    cookieBytes: Buffer.byteLength(cookie, "utf8"),
  });
  try {
    const connection = await createProviderConnection({
      provider: DOUBAO_PROVIDER_ID,
      authType: "oauth",
      name: name || undefined,
      accessToken: cookie,
      providerSpecificData: { fp: device.fp, deviceId: device.deviceId, webId: device.webId },
      testStatus: "active",
      isActive: true,
    });
    const sanitized = sanitizeConnection(connection);
    doubaoDebug("connection.create.ok", { connectionId: sanitized?.id, nameProvided: Boolean(name) });
    return sanitized;
  } catch (error) {
    doubaoError("connection.create.fail", error, { nameProvided: Boolean(name) });
    throw error;
  }
}

// Route bundles can be evaluated separately. Share the in-flight persistence
// per session so overlapping confirmed polls create only one connection.
const INFLIGHT_KEY = Symbol.for("9router.doubao.confirmedSessions");

function inflightMap() {
  if (!globalThis[INFLIGHT_KEY]) globalThis[INFLIGHT_KEY] = new Map();
  return globalThis[INFLIGHT_KEY];
}

export function persistConfirmedSession(store, sessionId, state, name) {
  const inflight = inflightMap();
  const pending = inflight.get(sessionId);
  if (pending) {
    doubaoDebug("qr.persist.reuse", { session: String(sessionId || "").slice(0, 8) });
    return pending;
  }

  const task = (async () => {
    try {
      doubaoDebug("qr.persist.start", { session: String(sessionId || "").slice(0, 8), nameProvided: Boolean(name) });
      const connection = await createDoubaoConnection(state.credentials, name);
      const completed = await store.complete(sessionId, connection);
      doubaoDebug("qr.persist.ok", {
        session: String(sessionId || "").slice(0, 8),
        connectionId: connection?.id,
      });
      return completed;
    } catch (error) {
      doubaoError("qr.persist.fail", error, { session: String(sessionId || "").slice(0, 8) });
      throw error;
    } finally {
      inflight.delete(sessionId);
    }
  })();
  inflight.set(sessionId, task);
  return task;
}

export { sanitizeConnection };
