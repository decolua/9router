import { getProviderAlias } from "@/shared/constants/providers";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  getCatalogModel, getLiveModelCatalog, hasLiveModelCatalog, isCompatibleCatalogProvider,
  resolveCatalogCapabilities,
} from "open-sse/services/providerModelCatalog.js";

export async function loadLiveRouteModels(connections, routes) {
  const aliases = new Map();
  const providers = new Map();
  const wanted = new Set(routes.filter((route) => typeof route === "string" && route.includes("/"))
    .map((route) => route.slice(0, route.indexOf("/"))));
  for (const conn of connections) {
    if (conn.isActive === false || !hasLiveModelCatalog(conn.provider) || providers.has(conn.provider)) continue;
    const prefix = conn.providerSpecificData?.prefix || getProviderAlias(conn.provider) || conn.provider;
    if (!wanted.has(prefix) && !wanted.has(conn.provider)) continue;
    providers.set(conn.provider, conn);
    aliases.set(prefix, conn.provider);
    aliases.set(conn.provider, conn.provider);
  }
  if (wanted.has("oc") || wanted.has("opencode")) {
    if (!providers.has("opencode")) providers.set("opencode", { provider: "opencode" });
    aliases.set("oc", "opencode");
    aliases.set("opencode", "opencode");
  }
  const catalogs = new Map(await Promise.all([...providers].map(async ([provider, conn]) => {
    const proxy = isCompatibleCatalogProvider(provider) ? await resolveConnectionProxyConfig(conn.providerSpecificData) : undefined;
    return [provider, await getLiveModelCatalog(provider, conn, proxy)];
  })));
  return (route) => {
    const slash = route.indexOf("/");
    if (slash < 1) return null;
    const alias = route.slice(0, slash);
    const model = route.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim();
    const provider = aliases.get(alias);
    const metadata = getCatalogModel(catalogs.get(provider), model);
    return metadata ? { provider, model, metadata, capabilities: resolveCatalogCapabilities(provider, model, alias, metadata) } : null;
  };
}
