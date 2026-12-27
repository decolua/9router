import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";

// The catalog can add or remove several targets in a single action.
export function updateSelection(allow, models, selected) {
  const values = models.map((model) => model.value);
  if (selected) return normalizeAllowList([...allow, ...values]);
  const removed = new Set(values.map((value) => value.toLowerCase()));
  return allow.filter((entry) => !removed.has(entry.toLowerCase()));
}

// Keep the selection in the draft while switching modes. Save an empty
// restricted list as deny-all; do not rewrite access on metadata-only edits.
export function accessPatch(original, draft) {
  original ||= KEY_ACCESS_UNRESTRICTED;
  const access = draft.restricted ? draft : KEY_ACCESS_UNRESTRICTED;
  const unchanged = original.restricted === access.restricted
    && original.allow.length === access.allow.length
    && original.allow.every((entry, i) => entry === access.allow[i]);
  return unchanged ? {} : { access };
}

export function keyEditPatch(key, { name, note, access, limit, expiresAt, modelDiscovery }) {
  // A model-only edit must not reset a budget changed in another tab.
  const patch = accessPatch(key.access, access);
  if (modelDiscovery !== undefined && modelDiscovery !== (key.modelDiscovery ?? null)) patch.modelDiscovery = modelDiscovery;
  if (name !== (key.name || "")) patch.name = name.trim();
  if (note !== (key.note || "")) patch.note = note.trim();
  if (limit?.type !== key.limit?.type || limit?.value !== key.limit?.value || limit?.reset !== key.limit?.reset) {
    patch.limit = limit;
  }
  if (expiresAt !== (key.expiresAt || null)) patch.expiresAt = expiresAt;
  return patch;
}
