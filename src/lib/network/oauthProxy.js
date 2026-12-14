import { getProxyPools, getSettings } from "@/lib/localDb";

function normalize(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function sameProxyEndpoint(left, right) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
  } catch {
    return false;
  }
}

function toProxyOptions(url, noProxy, { strictProxy, proxyPoolId } = {}) {
  return {
    connectionProxyEnabled: true,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy || "",
    strictProxy: strictProxy === true,
    ...(proxyPoolId ? { proxyPoolId } : {}),
  };
}

// OAuth setup has no provider connection yet, so it cannot use the pool stored on a connection.
// The dashboard global outbound proxy wins when it is on.
// Otherwise use an active HTTP pool: the one that matches the saved outbound URL, or the most recently updated active HTTP pool.
export async function resolveOAuthProxyOptions() {
  const settings = await getSettings();
  const savedUrl = normalize(settings?.outboundProxyUrl);
  const savedNoProxy = normalize(settings?.outboundNoProxy);
  const pools = await getProxyPools({ isActive: true });
  const httpPools = pools.filter((pool) => (pool.type || "http") === "http" && normalize(pool.proxyUrl));
  const matched = savedUrl
    ? httpPools.find((pool) => sameProxyEndpoint(pool.proxyUrl, savedUrl))
    : null;

  if (settings?.outboundProxyEnabled === true && savedUrl) {
    return toProxyOptions(savedUrl, savedNoProxy, {
      strictProxy: matched?.strictProxy === true,
      proxyPoolId: matched?.id,
    });
  }

  const pool = matched || httpPools[0];
  if (!pool) return null;
  return toProxyOptions(pool.proxyUrl, normalize(pool.noProxy) || savedNoProxy, {
    strictProxy: pool.strictProxy === true,
    proxyPoolId: pool.id,
  });
}
