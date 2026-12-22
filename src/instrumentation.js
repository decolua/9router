export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // The standalone HTTP wrapper owns upgrades; the bundled app owns DB access.
    const { installRealtimeUpgrade } = await import("@/sse/handlers/realtime.js");
    installRealtimeUpgrade();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    // Server-only: live CodeBuddy model metadata from /v3/config overlays the
    // static capabilities/levels tables; warm it in the background so chat
    // requests (which never hit /v1/models) see current limits too.
    const { installCodeBuddyMetadataSource } =
      await import("open-sse/providers/codebuddyMetadataOverride.js");
    installCodeBuddyMetadataSource();

    const { startModelCatalogSync, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
    startProviderModelSync();
  }
}
