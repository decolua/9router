"use client";

import { useState, useEffect, useCallback } from "react";
import { getCapabilitiesForModel, getKnownLimitsForModel } from "open-sse/providers/capabilities.js";
import { ALIAS_TO_ID } from "@/shared/constants/providers";

// Module cache: one /api/models fetch shared by every useModelCaps instance.
let cache = null; // { byFull, byId, limitsByFull } | null
let inflight = null;

export function buildMaps(models) {
  const byFull = {};
  const byId = {};
  const limitsByFull = {};
  for (const m of models || []) {
    if (!m.caps) continue;
    if (m.fullModel) byFull[m.fullModel] = m.caps;
    if (m.routedModel) byFull[m.routedModel] = m.caps;
    if (m.prefixedModel) byFull[m.prefixedModel] = m.caps;
    if (m.model) byId[m.model] = m.caps;
    for (const key of [m.fullModel, m.routedModel, m.prefixedModel]) {
      if (key && m.limits) limitsByFull[key] = m.limits;
    }
  }
  return { byFull, byId, limitsByFull };
}

function loadModelCaps() {
  if (cache) return Promise.resolve(cache);
  if (inflight) return inflight;
  inflight = fetch("/api/models")
    .then(async (res) => {
      if (!res.ok) throw new Error(`models ${res.status}`);
      const data = await res.json();
      cache = buildMaps(data.models);
      return cache;
    })
    .catch(() => {
      // Keep null so a later mount can retry
      return { byFull: {}, byId: {}, limitsByFull: {} };
    })
    .finally(() => { inflight = null; });
  return inflight;
}

// Resolve caps from a "provider/model" string or a bare model id.
// The seat prefix is a UI alias (ocg, cmc, …); the capability tables are keyed
// by provider id (opencode-go, commandcode, …), so map it before the lookup —
// an unmapped alias falls through to the generic patterns and under-reports
// (e.g. any *claude*haiku* id reads as 200k regardless of the provider entry).
export function resolveCaps(byFull, byId, key) {
  if (!key) return null;
  if (byFull[key]) return byFull[key];
  const qualified = key.includes("/");
  const bare = qualified ? key.slice(key.indexOf("/") + 1) : key;
  // Do not leak custom limits from another provider with the same model ID.
  if (!qualified && byId[bare]) return byId[bare];
  const alias = qualified ? key.slice(0, key.indexOf("/")) : null;
  const provider = alias ? (ALIAS_TO_ID[alias] || alias) : null;
  const c = getCapabilitiesForModel(provider, bare);
  return {
    vision: c.vision,
    search: c.search,
    reasoning: c.reasoning,
    contextWindow: c.contextWindow,
    maxOutput: c.maxOutput,
  };
}

// Token limits of a "provider/model" string; null fields mean nothing states them
// (getCaps answers with the generic defaults there).
export function resolveLimits(limitsByFull, key) {
  if (!key) return null;
  if (limitsByFull[key]) return limitsByFull[key];
  const slash = key.indexOf("/");
  const alias = slash === -1 ? null : key.slice(0, slash);
  return getKnownLimitsForModel(alias ? (ALIAS_TO_ID[alias] || alias) : null, key.slice(slash + 1));
}

export function useModelCaps() {
  const [byFull, setByFull] = useState(() => cache?.byFull || {});
  const [byId, setById] = useState(() => cache?.byId || {});
  const [limitsByFull, setLimitsByFull] = useState(() => cache?.limitsByFull || {});

  useEffect(() => {
    let alive = true;
    const sync = (maps) => {
      if (alive) { setByFull(maps.byFull); setById(maps.byId); setLimitsByFull(maps.limitsByFull); }
    };
    if (cache) {
      sync(cache);
    } else {
      loadModelCaps().then(sync);
    }
    // Custom models change at runtime — drop the shared cache and refetch
    const invalidate = () => {
      cache = null;
      loadModelCaps().then(sync);
    };
    window.addEventListener("customModelChanged", invalidate);
    return () => {
      alive = false;
      window.removeEventListener("customModelChanged", invalidate);
    };
  }, []);

  const getCaps = useCallback(
    (key) => resolveCaps(byFull, byId, key),
    [byFull, byId],
  );

  const getLimits = useCallback((key) => resolveLimits(limitsByFull, key), [limitsByFull]);

  return { getCaps, getLimits };
}
