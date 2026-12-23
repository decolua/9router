// Keep transport settings separate from persisted OAuth credentials. A strict
// pool still has an id when its endpoint is temporarily unavailable.
export function codexProxyOptions(config = {}) {
  if (config?.source === "error") throw new Error("Cannot resolve the connection route");
  const pool = config?.connectionProxyPoolId ?? config?.proxyPoolId;
  return {
    connectionProxyEnabled: config?.connectionProxyEnabled === true,
    connectionProxyUrl: config?.connectionProxyUrl || "",
    connectionNoProxy: config?.connectionNoProxy || "",
    vercelRelayUrl: config?.vercelRelayUrl || "",
    proxyPoolId: pool && pool !== "__none__" ? pool : null,
    strictProxy: config?.strictProxy === true,
  };
}
