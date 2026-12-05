let initialized = false;

export async function ensureOutboundProxyInitialized() {
  // Cloudflare Workers do not have the host's local settings database or
  // Node.js outbound-proxy environment. This startup hook is for Node hosts only.
  if (typeof WebSocketPair !== "undefined") return false;
  if (initialized) return true;

  try {
    const [{ getSettings }, { applyOutboundProxyEnv }] = await Promise.all([
      import("@/lib/localDb"),
      import("@/lib/network/outboundProxy"),
    ]);
    const settings = await getSettings();
    applyOutboundProxyEnv(settings);
    initialized = true;
  } catch (error) {
    console.error("[ServerInit] Error initializing outbound proxy:", error);
  }

  return initialized;
}

// Defer initialization on Node.js hosts only. Avoid loading local DB modules
// or scheduling background work in the Cloudflare Workers runtime.
if (typeof WebSocketPair === "undefined") {
  setImmediate(() => {
    ensureOutboundProxyInitialized().catch(console.log);
  });
}

export default ensureOutboundProxyInitialized;
