import { getSettings } from "@/lib/localDb";
import { getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";
import { createRealtimeUpgrade } from "../services/realtimeTransport.js";

async function getAccess(request, provider, model) {
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), model, provider, model);
  if (denied) return { status: denied.status };

  const settings = await getSettings();
  if (settings.outboundProxyEnabled || process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy) return { status: 503 };

  const credentials = await getProviderCredentials(provider, null, model);
  if (!credentials?.apiKey) return { status: 503 };
  const { connectionProxyEnabled, connectionProxyPoolId, strictProxy, vercelRelayUrl } = credentials.providerSpecificData;
  if (connectionProxyEnabled || connectionProxyPoolId || strictProxy || vercelRelayUrl) return { status: 503 };
  return { apiKey: credentials.apiKey };
}

export function installRealtimeUpgrade() {
  globalThis[Symbol.for("9router.realtimeUpgrade")] = createRealtimeUpgrade({
    authenticate: (request) => isValidApiKey(extractClientApiKey(request)),
    getAccess,
  });
}
