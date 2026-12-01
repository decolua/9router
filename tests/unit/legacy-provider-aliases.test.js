import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { normalizeProviderId } from "@/lib/providerNormalization.js";

// Snapshot of the pre-dash-free provider ids (old -> canonical new id).
const map = JSON.parse(readFileSync(new URL("./legacy-provider-aliases.map.json", import.meta.url), "utf8"));

describe("legacy alias resolution", () => {
  it("every old id resolves to its new id", () => {
    const bad = [];
    for (const [oldId, newId] of Object.entries(map)) {
      const got = normalizeProviderId(oldId);
      if (got !== newId) bad.push(`${oldId} -> ${got} (want ${newId})`);
    }
    expect(bad).toEqual([]);
  });

  it("canonical ids need no rewriting", () => {
    const bad = Object.values(map).filter((id) => normalizeProviderId(id) !== id);
    expect(bad).toEqual([]);
  });
});
