import { getSettings } from "@/lib/localDb";
import { KEY_ACCESS_COMBO_OWNER } from "@/shared/constants/keyAccess.js";

// Discovery only narrows advertisements. Authorization and explicit lookups
// remain independent of this preference.
export async function discoverCombosOnly(access) {
  return (access?.modelDiscovery ?? (await getSettings()).modelDiscovery) !== "all";
}

export function advertisedModels(models, combosOnly) {
  return combosOnly ? models.filter(m => m?.owned_by === KEY_ACCESS_COMBO_OWNER) : models;
}
