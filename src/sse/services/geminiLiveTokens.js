import { createHash } from "node:crypto";
import { getApiKeyById, getProviderConnectionById, getSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { checkKeyLimits, enforceKeyAccessResolved } from "./keyAccess.js";
import { requiresRealtimeProxy } from "./realtimeAccess.js";

const MAX_ACTIVE_TOKENS = 4096;
const tokenRegistry = Symbol.for("9router.geminiLiveTokens");
const tokens = globalThis[tokenRegistry] ??= new Map();

const digest = (token) => createHash("sha256").update(token).digest("hex");
const isToken = (token) => typeof token === "string" && /^[A-Za-z0-9._~+\/=\-]{1,2048}$/.test(token);

// Store only the hash and the gateway authorization needed for a local upgrade.
// Google still enforces the token's usage count and locked session fields.
export function registerGeminiLiveToken(token, { keyId, connectionId, model, expiresAt }) {
  if (!isToken(token) || !keyId || !connectionId || !model || !(expiresAt > Date.now())) return false;
  if (tokens.size >= MAX_ACTIVE_TOKENS) {
    const now = Date.now();
    for (const [hash, entry] of tokens) if (entry.expiresAt <= now) tokens.delete(hash);
    if (tokens.size >= MAX_ACTIVE_TOKENS) return false;
  }
  const hash = digest(token);
  if (tokens.has(hash)) return false;
  tokens.set(hash, { keyId, connectionId, model, expiresAt });
  return true;
}

export async function getGeminiLiveToken(request) {
  const params = new URL(request.url).searchParams;
  const auth = request.headers.get("authorization");
  const tokenHeader = auth?.match(/^Token ([^\s,]+)$/i)?.[1];
  const queryTokens = params.getAll("access_token");
  if (queryTokens.length + Number(!!tokenHeader) !== 1) return null;
  const token = tokenHeader || queryTokens[0];
  if (!isToken(token)) return null;

  const hash = digest(token);
  const entry = tokens.get(hash);
  if (!entry || entry.expiresAt <= Date.now()) {
    tokens.delete(hash);
    return null;
  }
  const key = await getApiKeyById(entry.keyId);
  if (!key?.isActive) return null;
  const denied = await checkKeyLimits(key);
  if (denied) return null;
  const context = key.access?.restricted ? { keyName: key.name, restricted: true, allow: key.access.allow } : null;
  if (await enforceKeyAccessResolved(context, entry.model, "gemini", entry.model)) return null;

  const settings = await getSettings();
  if (requiresRealtimeProxy(settings)) return null;
  const connection = await getProviderConnectionById(entry.connectionId);
  if (connection?.provider !== "gemini" || !connection.isActive || !connection.apiKey) return null;
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  if (requiresRealtimeProxy(settings, { ...proxy, connectionProxyPoolId: proxy.proxyPoolId })) return null;
  return entry.expiresAt > Date.now() ? { token, model: entry.model } : null;
}
