import { createHash } from "node:crypto";
import { makeKv } from "../helpers/kvStore.js";

const store = makeKv("comboMetadata");

// One replaceable snapshot per database. Never persist a caller's filtered view.
// Bump the format version when changing aggregation semantics.
export async function chatComboMetadata(combos, capabilities, build) {
  const members = new Set(combos.flatMap(c => Array.isArray(c.models) ? c.models.filter(m => typeof m === "string") : []));
  const signature = createHash("sha256").update(JSON.stringify([
    1,
    combos.map(c => [c.name, c.kind, c.models]),
    Array.from(members, capabilities),
  ])).digest("hex");

  try {
    const saved = await store.get("chat");
    if (saved?.signature === signature && Array.isArray(saved.models) &&
        saved.models.every(m => m?.owned_by === "combo" && typeof m.id === "string")) {
      return saved.models;
    }
  } catch {
    // Metadata storage is optional on read-only or partially migrated databases.
    return build();
  }
  const models = build();
  try {
    await store.set("chat", { signature, models });
  } catch {
    // A failed cache write must not interrupt discovery.
  }
  return models;
}
