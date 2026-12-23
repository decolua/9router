import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";

export async function resolveEnterpriseCatalog(connection, options = {}) {
  try {
    const catalog = await resolveCopilotModels(connection, {
      enterprise: true,
      forceRefresh: options.forceRefresh === true,
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        const saved = await updateProviderCredentials(connection.id, {
          ...refreshed,
          existingProviderSpecificData: connection.providerSpecificData || {},
        });
        if (!saved) throw new Error("Could not save refreshed Enterprise credentials");
      },
    });
    if (!catalog) {
      console.warn("[modelCatalog] Enterprise catalog unavailable", connection.id);
      return null;
    }
    const enabled = connection.providerSpecificData?.enabledModels;
    if (!Array.isArray(enabled) || !enabled.length) return catalog;
    return { ...catalog, models: catalog.models.filter((model) => enabled.includes(model.id)) };
  } catch (error) {
    console.warn("[modelCatalog] Enterprise discovery failed", error.name);
    return null;
  }
}

export async function enterpriseCatalogs(connections, options = {}) {
  const active = connections.filter((connection) =>
    connection.provider === "github-enterprise" && connection.isActive !== false);
  return Promise.all(active.map(async (connection) => ({
    connection,
    catalog: await resolveEnterpriseCatalog(connection, options),
  })));
}

export function unionEnterpriseModels(catalogs) {
  const models = new Map();
  for (const { catalog } of catalogs) {
    for (const model of catalog?.models || []) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
  }
  return [...models.values()];
}
