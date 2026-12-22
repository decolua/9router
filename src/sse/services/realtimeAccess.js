import { getSettings } from "@/lib/localDb";
import { getProviderCredentials, isValidApiKey } from "./auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "./keyAccess.js";

export function authenticateRealtimeRequest(request) {
  return isValidApiKey(extractClientApiKey(request));
}

export function requiresRealtimeProxy(settings, connection = {}) {
  return Boolean(settings.outboundProxyEnabled || process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || connection.connectionProxyEnabled ||
    connection.connectionProxyPoolId || connection.strictProxy || connection.vercelRelayUrl);
}

export async function isRealtimeEventAllowed(request, event) {
  if (event?.type !== "session.start" && event?.type !== "session.update") return true;
  if (!await authenticateRealtimeRequest(request)) return false;
  const context = await getKeyAccessContext(request);
  if (context?.denied) return false;
  if (!context?.restricted) return true;
  const session = event.session;
  const transcription = session?.audio?.input?.transcription?.model;
  const responses = session?.delegation?.responses;
  const selectsResponses = session?.delegation?.type === "responses";
  if (transcription === undefined && responses?.model === undefined && !selectsResponses) return true;
  if (selectsResponses && typeof responses?.model !== "string") return false;
  for (const model of [transcription, responses?.model]) {
    if (model === undefined) continue;
    if (typeof model !== "string" || !model || await enforceKeyAccessResolved(context, model, "openai", model)) return false;
  }
  return true;
}

export async function getRealtimeProviderAccess(request, provider, model) {
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), model, provider, model);
  if (denied) return { status: denied.status };

  const settings = await getSettings();
  if (requiresRealtimeProxy(settings)) return { status: 503 };

  const credentials = await getProviderCredentials(provider, null, model);
  if (!credentials?.apiKey || requiresRealtimeProxy(settings, credentials.providerSpecificData)) return { status: 503 };
  return { apiKey: credentials.apiKey, connectionId: credentials.connectionId };
}
