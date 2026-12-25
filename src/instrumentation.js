export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Model catalog sync is manual now: the dashboard's model page has a
    // "Sync catalog" button that POSTs /api/models/catalog-sync. Auto-sync
    // forced a full-file reparse every 24h for data most servers never ask.
    const { startAutoPrune } = await import("@/lib/autoPrune.js");
    startAutoPrune();

    // Daily, budgeted discovery of new models for web-cookie, OAuth and
    // API-key providers (public catalogues + active connections).
    const { startDailyModelSync } = await import("@/lib/modelSync/liveSync.js");
    startDailyModelSync();
  }
}
