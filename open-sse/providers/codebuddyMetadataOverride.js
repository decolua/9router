// Server-side bridge between the live CodeBuddy product-config reader and the
// synchronous capability picker modules (which are also bundled in the
// browser and therefore cannot touch the DB/network directly).
//
// capabilities.js / thinkingLevels.js receive the source through set*Source;
// the cache lives in codebuddyModels.js on globalThis so every Next route chunk
// sees the same catalog.

import { setProviderCapsSource } from "./capabilities.js";
import { setProviderThinkingLevelsSource } from "./thinkingLevels.js";
import { CODEBUDDY_PROVIDER_IDS } from "./codebuddyCatalog.js";
import {
  getCodeBuddyModelMetadata,
  resolveCodeBuddyModels,
} from "../services/codebuddyModels.js";

const REFRESH_MS = 10 * 60 * 1000;

let lastRefreshAttempt = 0;
let refreshPromise = null;
let installed = false;

/**
 * Install the live metadata readers into the synchronous capability tables.
 * Does not hit the DB/network; call refreshCodeBuddyMetadataFromDb() to warm
 * the cache. Lookups trigger a background refresh once the cache ages out.
 */
export function installCodeBuddyMetadataSource() {
  if (installed) return;
  setProviderCapsSource({
    getCaps(provider, model) {
      maybeRefresh();
      return getCodeBuddyModelMetadata(provider, model)?.caps || null;
    },
  });
  setProviderThinkingLevelsSource({
    getLevels(provider, model) {
      maybeRefresh();
      return getCodeBuddyModelMetadata(provider, model)?.thinkingLevels || null;
    },
  });
  // Avoid an immediate DB/network fetch during install; the caller decides
  // when to warm the cache (instrumentation / /v1/models).
  lastRefreshAttempt = Date.now();
  installed = true;
}

function maybeRefresh() {
  if (Date.now() - lastRefreshAttempt < REFRESH_MS) return;
  lastRefreshAttempt = Date.now();
  refreshCodeBuddyMetadataFromDb().catch(() => {});
}

/**
 * Warm/refresh the catalog for the active CodeBuddy connections. Never rejects.
 */
export async function refreshCodeBuddyMetadataFromDb(options = {}) {
  if (refreshPromise) return refreshPromise;
  lastRefreshAttempt = Date.now();
  refreshPromise = (async () => {
    try {
      const { getProviderConnections, updateProviderConnection } = await import("@/lib/db/index.js");
      const connections = await getProviderConnections({ isActive: true });
      for (const providerId of CODEBUDDY_PROVIDER_IDS) {
        const conn = connections.find((candidate) => candidate.provider === providerId && candidate.accessToken);
        if (!conn) continue;
        await resolveCodeBuddyModels(conn, providerId, {
          ...options,
          onCredentialsRefreshed: async (refreshed) => {
            const updates = {
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken || conn.refreshToken,
            };
            if (Number.isFinite(refreshed.expiresIn)) {
              updates.expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000).toISOString();
              updates.expiresIn = refreshed.expiresIn;
            }
            await updateProviderConnection(conn.id, updates);
          },
        });
      }
    } catch (err) {
      options.log?.warn?.("CODEBUDDY_MODELS", `Metadata refresh failed: ${err?.message || err}`);
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}
