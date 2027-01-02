import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { getAdapter } from "@/lib/db/driver.js";
import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { getProviderConnectionById, getSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "./keyAccess.js";
import { requiresRealtimeProxy } from "./realtimeAccess.js";

const SCOPE = "openai-voice-sessions";
const sessions = makeKv(SCOPE);
const TTL = { live: 31 * 86400_000, realtime: 24 * 3600_000 };
let lastPrune = 0;

export function isOpenAIVoiceSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(id);
}

export async function rememberOpenAIVoiceSession(request, family, id, { model = null, connectionId, pending = false } = {}) {
  if (!Object.hasOwn(TTL, family) || !isOpenAIVoiceSessionId(id) || !connectionId) return false;
  const owner = await getApiKeyByKey(extractClientApiKey(request));
  if (!owner?.isActive) return false;

  const now = Date.now();
  const key = `${family}/${id}`;
  const db = await getAdapter();
  return db.transaction(() => {
    if (now - lastPrune > 3600_000) {
      db.run(`DELETE FROM kv WHERE scope = ? AND json_extract(value, '$.expiresAt') <= ?`, [SCOPE, now]);
      lastPrune = now;
    }
    const record = { ownerId: owner.id, connectionId, model, pending, expiresAt: now + (pending ? 600_000 : TTL[family]) };
    const result = db.run(`INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)
      ON CONFLICT(scope, key) DO NOTHING`, [SCOPE, key, JSON.stringify(record)]);
    if (result?.changes > 0) return true;
    const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
    const existing = JSON.parse(row.value);
    return existing.ownerId === record.ownerId && existing.connectionId === connectionId && (pending || existing.model === model);
  });
}

export async function resolveOpenAIVoiceSession(request, family, id, { action, model } = {}) {
  const owner = await getApiKeyByKey(extractClientApiKey(request));
  if (!owner?.isActive) return { status: 401 };
  if (!Object.hasOwn(TTL, family) || !isOpenAIVoiceSessionId(id)) return { status: 404 };
  const session = await sessions.get(`${family}/${id}`);
  if (session?.ownerId !== owner.id || session.rejected || session.expiresAt <= Date.now()) return { status: 404 };

  if (session.pending) {
    if (action !== "accept" && action !== "reject") return { status: 404 };
    if (action === "accept" && !model) return { status: 400 };
  }
  const resolvedModel = session.pending ? model : session.model;
  const context = await getKeyAccessContext(request);
  if (context?.denied) return { status: context.denied.status };
  // Declining a pending invitation does not configure or use a model.
  if (!(session.pending && action === "reject")) {
    const denied = await enforceKeyAccessResolved(context, resolvedModel, "openai", resolvedModel);
    if (denied) return { status: denied.status };
  }

  const settings = await getSettings();
  if (requiresRealtimeProxy(settings)) return { status: 503 };
  const connection = await getProviderConnectionById(session.connectionId);
  if (connection?.provider !== "openai" || !connection.isActive || !connection.apiKey) return { status: 503 };
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  if (requiresRealtimeProxy(settings, { ...proxy, connectionProxyPoolId: proxy.proxyPoolId })) return { status: 503 };
  return { apiKey: connection.apiKey, model: resolvedModel, connectionId: session.connectionId, pending: session.pending === true };
}

export async function finishPendingVoiceSession(request, family, id, model, accepted) {
  const owner = await getApiKeyByKey(extractClientApiKey(request));
  if (!owner?.isActive || !Object.hasOwn(TTL, family) || !isOpenAIVoiceSessionId(id)) return;
  const db = await getAdapter();
  const key = `${family}/${id}`;
  db.transaction(() => {
    const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
    if (!row) return;
    const record = JSON.parse(row.value);
    if (!record.pending || record.ownerId !== owner.id) return;
    // Keep a rejected invite as a short-lived tombstone so a signed retry cannot re-open it.
    const updated = { ...record, model, pending: false, ...(accepted ? { expiresAt: Date.now() + TTL[family] } : { rejected: true }) };
    db.run(`UPDATE kv SET value = ? WHERE scope = ? AND key = ?`, [JSON.stringify(updated), SCOPE, key]);
  });
}
