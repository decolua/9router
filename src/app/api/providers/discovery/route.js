import { matcher, parseFilter } from "open-sse/services/discoveryFilter.js";
import { discoveryFilters } from "@/lib/modelCatalog/filters";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";
import { LIVE_CATALOG_PROVIDERS } from "@/shared/utils/selectableModels";

// Dashboard-authenticated operations. Preview never changes the saved policy.
async function catalog(request, save) {
  const params = new URL(request.url).searchParams;
  const provider = params.get("provider");
  if (!LIVE_CATALOG_PROVIDERS.includes(provider)) {
    return Response.json({ error: "Unknown live catalog provider" }, { status: 400 });
  }
  let filter;
  if (save && request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return Response.json({ error: "Expected JSON" }, { status: 415 });
  }
  const saved = await discoveryFilters.get(provider, {});
  try {
    const input = save ? await request.json() : Object.fromEntries(params);
    const explicit = ["mode", "include", "exclude", "marker"].some(k => Object.hasOwn(input, k));
    if (save && (!explicit || Array.isArray(input))) throw new TypeError();
    filter = parseFilter(explicit ? input : saved);
  } catch {
    return Response.json({ error: "Invalid discovery filter" }, { status: 400 });
  }
  const result = await getProviderCatalog(provider, save);
  if (result.error || result.warning || !result.models?.length || result.unsaved) {
    return Response.json({ error: "Provider catalog unavailable. Filter unchanged." }, { status: 502 });
  }
  const models = result.models.filter(matcher(filter));
  if (save) await discoveryFilters.set(provider, filter);
  return Response.json({ provider, filter, models });
}

export function GET(request) {
  return catalog(request, false);
}

export function PUT(request) {
  return catalog(request, true);
}
