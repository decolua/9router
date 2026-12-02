// Skip Node-host startup entirely in Cloudflare Workers. In particular, do
// not statically import initializeApp: its dependency graph uses OS processes,
// local files, tunnels, and other host-only services.
const isCloudflareWorker = typeof WebSocketPair !== "undefined";
const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build"
  || process.env.NEXT_PHASE === "phase-export"
  || process.env.NEXT_PHASE === "phase-static";

if (typeof window === "undefined" && !isCloudflareWorker && !isBuildPhase && !global.__appBootstrapped) {
  global.__appBootstrapped = true;
  import("./initializeApp.js")
    .then(({ default: initializeApp }) => initializeApp())
    .catch((e) => console.error("[Bootstrap] init failed:", e.message));
}
