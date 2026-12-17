"use client";

import { useState, useMemo, useEffect } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import ProviderIcon from "./ProviderIcon";
import CapacityBadges from "./CapacityBadges";
import ModelTierBadge from "./ModelTierBadge";
import { Spinner } from "./Loading";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { OAUTH_PROVIDERS, DEVICE_PROVIDERS, APIKEY_PROVIDERS, FREE_PROVIDERS, WEB_COOKIE_PROVIDERS, AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, getProviderAlias } from "@/shared/constants/providers";
import { buildStudioTargetIndex } from "@/shared/utils/studioModelVisibility";
import { fetchSuggestedModels } from "@/shared/utils/providerModelsFetcher";
import { resolveProviderName, findOwningGroupId, humanizeCompatId } from "@/shared/utils/providerDisplay";
import { formatContextWindow } from "@/shared/utils/contextWindow";

// Same matching rules the server applies to allowedModels: exact name, `prefix*`
// and `*suffix`, case-insensitive. Mirrored here so a scoped session only ever sees
// the models it may hand out.
function matchesModelScope(patterns, value, id) {
  if (!patterns || patterns.length === 0) return true;
  const candidates = [value, id]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  if (candidates.length === 0) return false;
  return candidates.some((req) =>
    patterns.some((allowed) => {
      if (allowed === "*" || allowed === req) return true;
      if (allowed.endsWith("*")) return req.startsWith(allowed.slice(0, -1));
      if (allowed.startsWith("*")) return req.endsWith(allowed.slice(1));
      return false;
    })
  );
}

// A custom model whose providerAlias is a deleted compat node id must not open
// a ghost group in the picker. isOrphanCompatAlias is true only when the alias
// looks like a generated compat node id and no live node claims it.
function isOrphanCompatAlias(alias, providerNodes) {
  if (typeof alias !== "string" || !alias) return false;
  if (humanizeCompatId(alias) === "") return false;
  return !(providerNodes || []).some((n) => n?.id === alias);
}

// The window every client needs before it starts compacting, shown next to the
// model name so a 1M model is never picked as if it were a 256k one.
function ContextTag({ caps }) {
  const ctx = caps?.contextWindow;
  if (!Number.isFinite(ctx) || ctx <= 0) return null;
  return (
    <span className="text-[9px] opacity-60 font-normal" title={`${Number(ctx).toLocaleString()} tokens`}>
      {formatContextWindow(ctx)}
    </span>
  );
}

function ModelChoiceRow({ checked, onClick, title, children }) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      title={title}
      onClick={onClick}
      className={`group flex min-h-11 w-full min-w-0 items-center gap-2 border px-3 py-2 text-left text-xs font-semibold transition-[transform,box-shadow,background-color] focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)] ${
        checked
          ? "border-[var(--md-outline-variant)] bg-[var(--md-secondary-container)] text-[var(--md-on-surface)] shadow-[var(--md-elev-1)]"
          : "border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] text-[var(--md-on-surface)] shadow-[var(--md-elev-1)] hover:-translate-y-px hover:bg-[var(--md-surface-container-high)] hover:shadow-[var(--md-elev-1)]"
      }`}
    >
      <span
        aria-hidden="true"
        className={`flex size-5 shrink-0 items-center justify-center  ${checked ? "bg-[var(--md-primary)] text-[var(--md-secondary-container)]" : "bg-[var(--md-surface-container-lowest)] text-transparent"}`}
      >
        <span className="material-symbols-outlined text-[15px] leading-none">check</span>
      </span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 break-words leading-snug">{children}</span>
    </button>
  );
}

import { parseSearchQuery, matchesSearch } from "@/shared/utils/modelSearchFilter";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus";

// Same labels the provider menu uses for a service, so a provider's header reads
// the same whether it is picked from Providers or from a CLI tool's model list.
const MEDIA_KIND_LABELS = {
  llm: "Chat",
  embedding: "Embedding",
  image: "Image",
  imageToText: "Img2Text",
  tts: "TTS",
  stt: "STT",
  webSearch: "Search",
  webFetch: "Fetch",
  video: "Video",
  music: "Music",
  systemone: "S1",
};

function getServiceKinds(providerId, isCustom) {
  if (isCustom) return ["llm"]; // compatible nodes are LLM-only
  const info = AI_PROVIDERS[providerId] || WEB_COOKIE_PROVIDERS[providerId];
  const kinds = info?.serviceKinds;
  return Array.isArray(kinds) && kinds.length > 0 ? kinds : ["llm"];
}

// Provider order: OAuth first, then free/no-auth, then API Key (matches dashboard/providers)
const PROVIDER_ORDER = [
  ...Object.keys(OAUTH_PROVIDERS),
  ...Object.keys(DEVICE_PROVIDERS),
  ...Object.keys(FREE_PROVIDERS),
  ...Object.keys(APIKEY_PROVIDERS),
];

// Providers that need no auth - always show in model selector.
// Hidden entries stay out: their upstream channel is gone, but they keep
// `noAuth` so the request path still resolves if an old model id is replayed.
const NO_AUTH_PROVIDER_IDS = Object.keys(FREE_PROVIDERS).filter(
  id => FREE_PROVIDERS[id].noAuth && !FREE_PROVIDERS[id].hidden
);

// Providers with per-account live catalogs via /api/providers/[id]/models.
// Static registry stays as fallback when live fetch fails or is empty.
const LIVE_CATALOG_PROVIDERS = ["cursor", "cline", "clinepass"];

// Fetch a provider's account-scoped catalog for every active connection and merge
// the results. Entries collapse by model id on purpose: two connections of the
// same provider produce the same picker value (`alias/id`), so keeping the first
// avoids duplicate rows. There is no per-connection metadata to preserve beyond
// {id,name}. Empty array means "nothing live" so callers keep the static fallback.
function useLiveProviderModels(isOpen, connectionIds, label) {
  const [models, setModels] = useState([]);
  const idsKey = (connectionIds ?? []).join("|");

  useEffect(() => {
    const ids = idsKey ? idsKey.split("|") : [];
    if (!isOpen || ids.length === 0) {
      setModels([]);
      return undefined;
    }

    let cancelled = false;
    Promise.all(ids.map(async (connectionId) => {
      const response = await fetch(`/api/providers/${connectionId}/models`, { cache: "no-store" });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data.models) ? data.models : [];
    }))
      .then((modelLists) => {
        if (cancelled) return;
        const seen = new Set();
        setModels(modelLists.flat().filter((model) => {
          if (!model?.id || seen.has(model.id)) return false;
          seen.add(model.id);
          return true;
        }));
      })
      .catch((error) => {
        // Do not hide the static fallback when the account catalog is unavailable.
        console.warn(`Unable to load ${label} models for selector:`, error);
        if (!cancelled) setModels([]);
      });

    return () => { cancelled = true; };
  }, [isOpen, idsKey, label]);

  return models;
}

export default function ModelSelectModal({
  isOpen,
  onClose,
  onSelect,
  onDeselect,
  onSelectBatch,
  onDeselectBatch,
  selectedModel,
  activeProviders = [],
  title = "Select Model",
  size = "lg",
  modelAliases = {},
  kindFilter = null,
  capFilter = null,
  addedModelValues = [],
  closeOnSelect = true,
  showStudioTargets = false,
  allowedModelPatterns = null,
  allowProviderWildcard = false,
}) {
  // Live-fetched connections on modal open, fallback to activeProviders prop
  const [fetchedConnections, setFetchedConnections] = useState(null);
  const [connectionsLoading, setConnectionsLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");

  const fetchConnections = async () => {
    setConnectionsLoading(true);
    setCatalogError("");
    try {
      const res = await fetch("/api/providers", { cache: "no-store" });
      if (!res.ok) throw new Error(`Failed to fetch providers: ${res.status}`);
      const data = await res.json();
      setFetchedConnections(data.connections || []);
    } catch (error) {
      console.error("Error fetching providers in ModelSelectModal:", error);
      setFetchedConnections(activeProviders || []);
      setCatalogError("Connected providers could not be refreshed. Showing the available fallback list.");
    } finally {
      setConnectionsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) fetchConnections();
  }, [isOpen]);

  const effectiveConnections = useMemo(() => {
    return fetchedConnections !== null ? fetchedConnections : (activeProviders || []);
  }, [fetchedConnections, activeProviders]);

  // Filter effectiveConnections by active state and serviceKinds when kindFilter set (e.g. "webSearch", "webFetch")
  const filteredActiveProviders = useMemo(() => {
    const activeOnly = effectiveConnections.filter((p) => p && p.isActive !== false);
    if (!kindFilter) return activeOnly;
    return activeOnly.filter((p) => {
      const info = AI_PROVIDERS[p.provider];
      const kinds = info?.serviceKinds || ["llm"];
      return kinds.includes(kindFilter);
    });
  }, [effectiveConnections, kindFilter]);

  // Set of provider IDs that have connections configured, but ALL of them are deactivated (isActive === false)
  const deactivatedProviderIds = useMemo(() => {
    return getDeactivatedProviderIds(effectiveConnections);
  }, [effectiveConnections]);

  const { getCaps, getComboCaps } = useModelCaps();
  const [searchQuery, setSearchQuery] = useState("");
  const [tab, setTab] = useState("all");
  const [combos, setCombos] = useState([]);
  const [providerNodes, setProviderNodes] = useState([]);
  const [customModels, setCustomModels] = useState([]);
  const [disabledModels, setDisabledModels] = useState({});
   const [studioModels, setStudioModels] = useState([]);
  // Cursor and Cline expose the usable catalog per account, so the static catalog is
  // kept only as a fallback: it goes stale quickly and entitlements differ per account.
  // Single map driven by LIVE_CATALOG_PROVIDERS so the constant cannot drift
  // from the memos below; per-provider arrays stay referentially stable unless
  // activeProviders itself changes.
  const liveConnectionIdsByProvider = useMemo(() => {
    const map = Object.fromEntries(LIVE_CATALOG_PROVIDERS.map((id) => [id, []]));
    for (const p of filteredActiveProviders) {
      if (p?.id && Object.prototype.hasOwnProperty.call(map, p.provider)) map[p.provider].push(p.id);
    }
    return map;
  }, [filteredActiveProviders]);
  const cursorConnectionIds = liveConnectionIdsByProvider.cursor;
  const clineConnectionIds = liveConnectionIdsByProvider.cline;
  const clinepassConnectionIds = liveConnectionIdsByProvider.clinepass;

  // Free no-auth providers publish a moving public catalogue (OpenCode Free
  // changes weekly). The registry table is curated, so live entries are merged
  // in when the picker opens; a failed fetch leaves this empty and the registry
  // rows alone keep the list usable.
  const [freeCatalogModels, setFreeCatalogModels] = useState({});
  useEffect(() => {
    if (!isOpen) return undefined;
    const targets = NO_AUTH_PROVIDER_IDS
      .map((id) => [id, FREE_PROVIDERS[id]?.modelsFetcher])
      .filter(([, fetcher]) => fetcher);
    if (targets.length === 0) return undefined;
    let cancelled = false;
    Promise.all(
      targets.map(async ([id, fetcher]) => {
        const { data } = await fetchSuggestedModels(fetcher);
        // The provider panel needs the whole catalogue, but this picker only
        // offers free-tier ids: the paid ones answer 401 without a key.
        // Jev ids are free-tier but have no chat route (upstream answers
        // ModelProtocolUnsupported on /chat/completions for them), so they are
        // dropped here the same way the panel filter drops them.
        return [id, Array.isArray(data) ? data.filter((m) => (m?.isFree === true || m?.id?.endsWith("-free")) && m?.id !== "jev-1.13" && m?.id !== "jev-1.13-free" && m?.id !== "minimax-m3.1-flash-free") : []];
      })
    ).then((lists) => {
      if (cancelled) return;
      setFreeCatalogModels(Object.fromEntries(lists.filter(([, list]) => list.length)));
    }).catch(() => {
      if (!cancelled) setFreeCatalogModels({});
    });
    return () => { cancelled = true; };
  }, [isOpen]);

  const cursorModels = useLiveProviderModels(isOpen, cursorConnectionIds, "Cursor");
  const clineModels = useLiveProviderModels(isOpen, clineConnectionIds, "Cline");
  const clinepassModels = useLiveProviderModels(isOpen, clinepassConnectionIds, "ClinePass");

  const fetchCombos = async () => {
    try {
      const res = await fetch("/api/combos");
      if (!res.ok) throw new Error(`Failed to fetch combos: ${res.status}`);
      const data = await res.json();
      setCombos(data.combos || []);
    } catch (error) {
      console.error("Error fetching combos:", error);
      setCombos([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCombos();
  }, [isOpen]);

  const fetchProviderNodes = async () => {
    try {
      const res = await fetch("/api/provider-nodes");
      if (!res.ok) throw new Error(`Failed to fetch provider nodes: ${res.status}`);
      const data = await res.json();
      setProviderNodes(data.nodes || []);
    } catch (error) {
      console.error("Error fetching provider nodes:", error);
      setProviderNodes([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchProviderNodes();
  }, [isOpen]);

  const fetchCustomModels = async () => {
    try {
      const res = await fetch("/api/models/custom");
      if (!res.ok) throw new Error(`Failed to fetch custom models: ${res.status}`);
      const data = await res.json();
      setCustomModels(data.models || []);
    } catch (error) {
      console.error("Error fetching custom models:", error);
      setCustomModels([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCustomModels();
  }, [isOpen]);

  const fetchDisabledModels = async () => {
    try {
      const res = await fetch("/api/models/disabled");
      if (!res.ok) throw new Error(`Failed to fetch disabled models: ${res.status}`);
      const data = await res.json();
      setDisabledModels(data.disabled || {});
    } catch (error) {
      console.error("Error fetching disabled models:", error);
      setDisabledModels({});
    }
  };

  useEffect(() => {
    if (isOpen) fetchDisabledModels();
  }, [isOpen]);

  const fetchStudioModels = async () => {
    try {
      const res = await fetch("/api/model-editor");
      if (!res.ok) throw new Error(`Failed to fetch studio models: ${res.status}`);
      const data = await res.json();
      setStudioModels(data.models || []);
    } catch (error) {
      console.error("Error fetching model studio models:", error);
      setStudioModels([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchStudioModels();
  }, [isOpen]);

  const allProviders = useMemo(() => ({ ...OAUTH_PROVIDERS, ...DEVICE_PROVIDERS, ...FREE_PROVIDERS, ...APIKEY_PROVIDERS }), []);

  // Group models by provider with priority order
  // Component scope, not inside the memo below: the count is printed in the group
  // header at render time, and a helper closed over only the memo's locals throws a
  // ReferenceError there - which unmounts the page through the error boundary.
  const disabledCountFor = (providerId, alias) => {
    const ids = new Set([...(disabledModels[alias] || []), ...(disabledModels[providerId] || [])]);
    return ids.size;
  };

  const groupedModels = useMemo(() => {
    const groups = {};

    // Kinds where the provider IS the model (no per-model selection needed)
    const PROVIDER_AS_MODEL_KINDS = new Set(["webSearch", "webFetch"]);
    // Kinds that map directly to model.type field
    const TYPED_KINDS = new Set(["image", "tts", "stt", "embedding", "imageToText"]);
    // For these kinds, providers without hardcoded models can still be picked (provider-as-model fallback)
    const ALLOW_PROVIDER_FALLBACK_KINDS = new Set(["tts", "image", "webFetch"]);

    // Filter a models[] array by kindFilter (keep only matching kind)
    const filterByKind = (models) => {
      // No kindFilter means the LLM selector. Keep custom models visible because
      // user-added models may have typed capabilities (for example imageToText)
      // while still being valid chat/combo targets.
      if (!kindFilter) return models.filter((m) => m.isPlaceholder || m.isCustom || !getModelKind(m) || getModelKind(m) === "llm");
      if (!TYPED_KINDS.has(kindFilter)) return models;
      return models.filter((m) => m.isPlaceholder || getModelKind(m) === kindFilter);
    };

    // Get all active provider IDs from connections (filtered by kindFilter if set)
    const activeConnectionIds = filteredActiveProviders.map(p => p.provider);

    // No-auth providers: filter by kindFilter as well
    const noAuthIds = (kindFilter
      ? NO_AUTH_PROVIDER_IDS.filter((id) => (AI_PROVIDERS[id]?.serviceKinds || ["llm"]).includes(kindFilter))
      : NO_AUTH_PROVIDER_IDS).filter((id) => !deactivatedProviderIds.has(id));

    // Compatible nodes (OpenAI/Anthropic Compatible) that already have user-added
    // custom models should be selectable even without an API-key connection. Local /
    // self-hosted endpoints (Ollama, internal relays, etc.) don't always need a stored
    // key, so gating on connections hides models the user already added. These nodes
    // are LLM-only, so only surface them when no kind filter is active.
    //
    // The node itself must still exist. A custom model outlives the node it was
    // registered against, and without the node record there is no prefix, key or
    // endpoint left to route it: the group opens as a raw "OpenAI Compatible
    // (xxxxxxxx)" heading holding only dead rows. This rule mirrors
    // isOrphanCompatAlias for the ungrouped custom models below.
    // See #4177, #2113, #2119, #1988.
    const existingNodeIds = new Set((providerNodes || []).map((n) => n?.id).filter(Boolean));
    const compatibleNodeIds = kindFilter
      ? []
      : customModels
          .map((m) => m.providerAlias)
          .filter((alias) =>
            (isOpenAICompatibleProvider(alias) || isAnthropicCompatibleProvider(alias)) &&
            existingNodeIds.has(alias) &&
            !deactivatedProviderIds.has(alias)
          );

    // Only show connected providers (including both standard and custom)
    const providerIdsToShow = new Set([
      ...activeConnectionIds,  // Only connected providers
      ...noAuthIds,            // No-auth providers (kind-filtered)
      ...compatibleNodeIds,    // Compatible nodes with user-added models
    ].filter((id) => !deactivatedProviderIds.has(id)));

    // Built-in providers keyed by every alias they answer to, so a custom
    // model can be traced back to the provider that owns it.
    const registryIdByAlias = new Map();
    for (const providerId of [...Object.keys(allProviders), ...Object.keys(WEB_COOKIE_PROVIDERS)]) {
      for (const alias of [providerId, getProviderAlias(providerId)]) {
        if (alias) registryIdByAlias.set(String(alias).toLowerCase(), providerId);
      }
    }
    const registryIdForAlias = (alias) => (alias ? registryIdByAlias.get(String(alias).toLowerCase()) || null : null);

    // Sort by PROVIDER_ORDER
    const sortedProviderIds = [...providerIdsToShow].sort((a, b) => {
      const indexA = PROVIDER_ORDER.indexOf(a);
      const indexB = PROVIDER_ORDER.indexOf(b);
      return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
    });

    sortedProviderIds.forEach((providerId) => {
      const alias = getProviderAlias(providerId);
      // Web-cookie providers live in their own registry bucket; without it the
      // heading fell back to the storage alias ("gweb") and their real
      // model list never reached the picker.
      const registryInfo = allProviders[providerId] || WEB_COOKIE_PROVIDERS[providerId];
      // An unregistered compatible node used to head its group with the raw id.
      const providerInfo = registryInfo || { name: resolveProviderName(providerId) || providerId, color: "#666" };
      const isCustomProvider = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

      // For provider-as-model kinds (webSearch/webFetch): emit a single entry where value === providerId
      if (kindFilter && PROVIDER_AS_MODEL_KINDS.has(kindFilter)) {
        groups[providerId] = {
          name: providerInfo.name,
          alias,
          color: providerInfo.color,
          models: [{ id: providerId, name: providerInfo.name, value: providerId }],
        };
        return;
      }

      if (providerInfo.passthroughModels) {
        const aliasModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${alias}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${alias}/`, ""),
            name: aliasName,
            value: fullModel,
          }));
        const customRegisteredModels = customModels
          .filter((m) => m.providerAlias === alias || m.providerAlias?.toLowerCase() === alias?.toLowerCase())
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${alias}/${m.id}`,
            kind: getModelKind(m),
            isCustom: true,
          }));

        // For typed kinds, only include user-added typed models (aliases are typically LLM-only and lack type info)
        let combined = aliasModels;
        if (kindFilter && TYPED_KINDS.has(kindFilter)) {
          const registeredTyped = customRegisteredModels.filter((m) => getModelKind(m) === kindFilter);
          combined = [...registeredTyped];
          // Fallback: provider-as-model when no user-added models match (tts/image/webFetch only)
          if (combined.length === 0 && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
            const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
            if (supports) combined = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        } else {
          // LLM/null kind: only show user-added models (registered + aliases)
          const registeredLlms = customRegisteredModels.filter((m) => !getModelKind(m) || getModelKind(m) === "llm");
          combined = [...registeredLlms, ...aliasModels.filter((m) => !registeredLlms.some((registered) => registered.value === m.value))];
        }

        if (combined.length > 0) {
          // Check for custom name from providerNodes (for compatible providers)
          const matchedNode = providerNodes.find(node => node.id === providerId);
          const displayName = resolveProviderName(providerId, { node: matchedNode, registry: providerInfo });

          groups[providerId] = {
            name: displayName,
            alias: alias,
            color: providerInfo.color,
            models: combined,
          };
        }
      } else if (isCustomProvider) {
        // Custom (openai/anthropic-compatible) providers are LLM-only - skip for typed media kinds
        if (kindFilter && TYPED_KINDS.has(kindFilter)) return;
        // Find connection object to get prefix synchronously without waiting for providerNodes fetch
        const connection = filteredActiveProviders.find(p => p.provider === providerId) || effectiveConnections.find(p => p.provider === providerId);
        const matchedNode = providerNodes.find(node => node.id === providerId);
        const displayName = resolveProviderName(providerId, { node: matchedNode, connection, registry: providerInfo });
        const nodePrefix = connection?.providerSpecificData?.prefix || matchedNode?.prefix || providerId;

        // Aliases are stored using the raw providerId as key (e.g. "openai-compatible-chat-<uuid>/glm-4.7"),
        // so we must filter by providerId, not by the display prefix.
        const nodeModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${providerId}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${providerId}/`, ""),
            name: aliasName,
            value: `${nodePrefix}/${fullModel.replace(`${providerId}/`, "")}`,
          }));

        // Merge custom models registered via /api/models/custom for this provider
        // providerAlias in DB uses the raw providerId, not the display prefix
        const registeredCustom = customModels
          .filter((m) => m.providerAlias === providerId || m.providerAlias?.toLowerCase() === providerId?.toLowerCase())
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${nodePrefix}/${m.id}`,
            isCustom: true,
          }));
        const seen = new Set(nodeModels.map((m) => m.value));
        const mergedModels = [...nodeModels, ...registeredCustom.filter((m) => !seen.has(m.value))];

        // Always show compatible providers that are connected, even with no aliases.
        // When no aliases exist, show a placeholder so users know it's available.
        const modelsToShow = mergedModels.length > 0 ? mergedModels : [{
          id: `__placeholder__${providerId}`,
          name: `${nodePrefix}/model-id`,
          value: `${nodePrefix}/model-id`,
          isPlaceholder: true,
        }];

        groups[providerId] = {
          name: displayName,
          alias: nodePrefix,
          color: providerInfo.color,
          models: modelsToShow,
          isCustom: true,
          hasModels: mergedModels.length > 0,
        };
      } else {
        const liveModels = providerId === "cursor" ? cursorModels : providerId === "cline" ? clineModels : providerId === "clinepass" ? clinepassModels : [];
        // Cursor/Cline account catalogs are the actual selectable models. Keep a
        // registry fallback so a slow or unavailable live endpoint never empties
        // the group; custom aliases are still merged below.
        const providerCatalog = LIVE_CATALOG_PROVIDERS.includes(providerId)
          ? (liveModels.length > 0 ? liveModels : getModelsByProviderId(providerId))
          : [];
        const hardcodedModels = providerCatalog
          .filter((m) => m?.id)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${alias}/${m.id}`,
            kind: getModelKind(m),
            isFree: m.isFree,
          }));
        const hardcodedIds = new Set(hardcodedModels.map((m) => m.id));

        // Custom models: if no hardcoded models (e.g. openrouter), show all aliases for this provider
        // Otherwise only show aliases where aliasName === modelId ("Add Model" button pattern)
        const hasHardcoded = hardcodedModels.length > 0;
        const customAliasModels = Object.entries(modelAliases)
          .filter(([aliasName, fullModel]) =>
            fullModel.startsWith(`${alias}/`) &&
            (hasHardcoded ? aliasName === fullModel.replace(`${alias}/`, "") : true) &&
            !hardcodedIds.has(fullModel.replace(`${alias}/`, ""))
          )
          .map(([aliasName, fullModel]) => {
            const modelId = fullModel.replace(`${alias}/`, "");
            return { id: modelId, name: aliasName, value: fullModel, isCustom: true };
          });

        // Custom models registered via /api/models/custom (provider "Add Model" button)
        const customAliasIds = new Set(customAliasModels.map((m) => m.id));
        const customRegisteredModels = customModels
          .filter((m) => (m.providerAlias === alias || m.providerAlias?.toLowerCase() === alias?.toLowerCase()) && !hardcodedIds.has(m.id) && !customAliasIds.has(m.id))
          .map((m) => ({ id: m.id, name: m.name || m.id, value: `${alias}/${m.id}`, isCustom: true, isFree: m.isFree }));

        const merged = [
          ...hardcodedModels,
          ...customAliasModels,
          ...customRegisteredModels,
        ];
        // Dedupe by value (alias may equal hardcoded id, causing React key collision)
        const seen = new Set();
        let allModels = filterByKind(merged.filter((m) => {
          if (seen.has(m.value)) return false;
          seen.add(m.value);
          return true;
        }));

        // Provider-as-model fallback: providers that support the kind but have no hardcoded models
        // can still be picked (value = providerAlias). Skips embedding (always needs model).
        if (allModels.length === 0 && kindFilter && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
          const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
          if (supports) {
            allModels = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        }

        if (allModels.length > 0) {
          groups[providerId] = {
            name: providerInfo.name,
            alias: alias,
            color: providerInfo.color,
            models: allModels,
          };
        }
      }
    });

    // Fallback: custom models that did not land in any provider group yet.
    // This happens when the provider alias stored in DB does not match any
    // active provider shown above (e.g. scoped API key sessions). They are
    // grouped under the alias each model actually belongs to, which is what the
    // value has to point at anyway. The allowedModelPatterns filter still applies.
    //
    // They used to be pushed into the first provider with passthroughModels, which
    // merged unrelated models under that provider's heading and rewrote their
    // value to that provider's prefix - so picking one silently retargeted the
    // request at a provider the model never belonged to.
    const groupedModelIds = new Set(
      Object.values(groups).flatMap((g) => (g.models || []).map((m) => m.id))
    );
    const ungroupedCustom = customModels.filter((m) => {
      if (groupedModelIds.has(m.id)) return false;
      // Only surface models that pass the scope filter when it is active.
      if (allowedModelPatterns) {
        return matchesModelScope(allowedModelPatterns, `${m.providerAlias}/${m.id}`, m.id)
          || matchesModelScope(allowedModelPatterns, m.name, m.id);
      }
      return true;
    });
    if (ungroupedCustom.length > 0) {
      const CUSTOM_GROUP_COLOR = "#3f7f26";
      const aliasToGroupId = new Map(
        Object.entries(groups).map(([id, g]) => [String(g.alias).toLowerCase(), id])
      );
      const seenAlias = new Set();

      for (const m of ungroupedCustom) {
        if (groupedModelIds.has(m.id)) continue;
        const modelAlias = m.providerAlias || "";
        // An orphaned compat node id would resolve to a ghost
        // "OpenAI Compatible (xxxx)" heading via humanizeCompatId, so the
        // model is hidden instead of opening that group.
        if (isOrphanCompatAlias(modelAlias, providerNodes)) continue;
        // A custom model whose built-in provider is not connected would open a
        // group for a provider the user cannot route to: the heading names a
        // provider that is absent from the dashboard, and the rows are dead.
        // Compatible nodes are exempt - they legitimately live without a key.
        const ownerProviderId = registryIdForAlias(modelAlias);
        if (ownerProviderId && !providerIdsToShow.has(ownerProviderId)) continue;
        const entry = {
          id: m.id,
          name: m.name || m.id,
          value: modelAlias ? `${modelAlias}/${m.id}` : m.id,
          kind: getModelKind(m),
          isCustom: true,
          isFree: m.isFree,
        };

        // A group already standing in for this alias keeps ownership of the model.
        const ownerId = findOwningGroupId(groups, aliasToGroupId, modelAlias);
        if (ownerId) {
          groups[ownerId].models.push(entry);
          groupedModelIds.add(m.id);
          continue;
        }

        const groupId = modelAlias || "__custom";
        if (!groups[groupId]) {
          const node = providerNodes.find((n) => n.id === modelAlias);
          const registryEntry = ownerProviderId ? allProviders[ownerProviderId] || WEB_COOKIE_PROVIDERS[ownerProviderId] : null;
          groups[groupId] = {
            name: resolveProviderName(modelAlias, { node, registry: registryEntry }) || "Custom Models",
            alias: modelAlias || "custom",
            color: node?.color || registryEntry?.color || CUSTOM_GROUP_COLOR,
            models: [],
            isCustom: true,
          };
          if (!seenAlias.has(modelAlias.toLowerCase())) {
            aliasToGroupId.set(modelAlias.toLowerCase(), groupId);
            seenAlias.add(modelAlias.toLowerCase());
          }
        }
        groups[groupId].models.push(entry);
        groupedModelIds.add(m.id);
      }

      // A group created purely as a bucket should not keep an empty shape around.
      for (const [id, group] of Object.entries(groups)) {
        if (group.isCustom && group.models.length === 0) delete groups[id];
      }
    }

    // Filter out disabled models per provider (disabled keyed by storage alias OR providerId)
    Object.entries(groups).forEach(([providerId, group]) => {
      const aliasKey = getProviderAlias(providerId);
      const disabledIds = new Set([
        ...(disabledModels[aliasKey] || []),
        ...(disabledModels[providerId] || []),
      ]);
      if (disabledIds.size === 0) return;
      group.models = group.models.filter((m) => !disabledIds.has(m.id));
      if (group.models.length === 0) delete groups[providerId];
    });

    // Filter by enabledModels if explicitly configured on any active connection for this provider
    Object.entries(groups).forEach(([providerId, group]) => {
      const providerConns = filteredActiveProviders.filter((p) => p.provider === providerId);
      const explicitEnabled = [];
      for (const conn of providerConns) {
        if (Array.isArray(conn.providerSpecificData?.enabledModels) && conn.providerSpecificData.enabledModels.length > 0) {
          explicitEnabled.push(...conn.providerSpecificData.enabledModels);
        }
      }
      if (explicitEnabled.length > 0) {
        const enabledSet = new Set(explicitEnabled);
        const alias = group.alias || getProviderAlias(providerId) || providerId;
        group.models = group.models.filter((m) =>
          enabledSet.has(m.id) ||
          enabledSet.has(m.value) ||
          enabledSet.has(`${alias}/${m.id}`) ||
          (m.value && enabledSet.has(m.value.replace(`${alias}/`, "")))
        );
        if (group.models.length === 0) delete groups[providerId];
      }
    });


  
  // Models a studio name stands in for stay out of the picker: the studio name
    // is the one clients should use. The model editor opts out with showStudioTargets.
    if (!showStudioTargets) {
      const studioTargets = buildStudioTargetIndex(studioModels);
      Object.entries(groups).forEach(([providerId, group]) => {
        const isCustom = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
        group.models = group.models.filter((m) => !studioTargets.isStudioTarget([providerId, group.alias], m.id));
        if (group.models.length === 0) {
          if (isCustom) {
            // Keep custom provider visible by including its mapped studio models or a fallback entry
            const relatedStudio = studioModels
              .filter((sm) => sm.provider === providerId || sm.provider === group.alias)
              .map((sm) => ({
                id: sm.callName,
                name: sm.displayName || sm.callName,
                value: sm.callName,
                isCustom: true,
              }));
            group.models = relatedStudio.length > 0 ? relatedStudio : [{
              id: `__placeholder__${providerId}`,
              name: `${group.alias || "node"}/model-id`,
              value: `${group.alias || "node"}/model-id`,
              isPlaceholder: true,
            }];
          } else {
            delete groups[providerId];
          }
        }
      });
    }
    return groups;
  }, [filteredActiveProviders, modelAliases, allProviders, providerNodes, customModels, disabledModels, kindFilter, activeProviders, cursorModels, clineModels, clinepassModels, studioModels, showStudioTargets, allowedModelPatterns]);

  // Parse search query into structured query (regex, positive tokens, negative tokens)
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);

  // Filter combos by search query (and hide combos when kindFilter is set - combos are LLM-only by design)
  const filteredCombos = useMemo(() => {
    if (kindFilter || capFilter) return [];
    let list = combos;
    if (allowedModelPatterns) list = list.filter((c) => matchesModelScope(allowedModelPatterns, c.id || c.name, c.name));
    if (parsedQuery.isEmpty) return list;
    return list.filter((c) => matchesSearch(c.name, parsedQuery));
  }, [combos, parsedQuery, kindFilter, capFilter, allowedModelPatterns]);

  // Studio models are LLM-only user-defined names, so they hide for typed kinds.
  const filteredStudioModels = useMemo(() => {
    if (kindFilter || capFilter) return [];
    let list = studioModels;
    if (allowedModelPatterns) list = list.filter((m) => matchesModelScope(allowedModelPatterns, m.callName, m.callName));
    if (parsedQuery.isEmpty) return list;
    return list.filter((m) =>
      matchesSearch(m.callName, parsedQuery) ||
      (matchesSearch(m.displayName || "", parsedQuery)) ||
      matchesSearch(m.targetModel || "", parsedQuery)
    );
  }, [studioModels, parsedQuery, kindFilter, capFilter, allowedModelPatterns]);

  // Group custom models by their group name; ungrouped models keep the plain
  // "Custom Models" heading, grouped ones read "Custom Models (Group 1)".
  const studioGroups = useMemo(() => {
    const map = new Map();
    for (const m of filteredStudioModels) {
      const key = String(m.group || "").trim();
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(m);
    }
    return [...map.entries()].sort(([a], [b]) => {
      if (!a) return 1;
      if (!b) return -1;
      return a.localeCompare(b);
    });
  }, [filteredStudioModels]);

  // Sort models alphabetically, with added models floated to top
  const sortModels = (models) => {
    const added = models.filter(m => addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    const rest = models.filter(m => !addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    return [...added, ...rest];
  };

  // Filter models by search query (supports substring, regex, and negation !token / -token)
  const filteredGroups = useMemo(() => {
    const filtered = {};
    Object.entries(groupedModels).forEach(([providerId, group]) => {
      let models = group.models;
      if (allowedModelPatterns) {
        models = models.filter((m) => matchesModelScope(allowedModelPatterns, m.value, m.id));
        if (models.length === 0) return;
      }
      // Filter by input-modality capability (vision/pdf/audioInput/videoInput).
      if (capFilter) {
        models = models.filter((m) => getCaps(m.value)?.[capFilter] === true);
        if (models.length === 0) return;
      }
      if (!parsedQuery.isEmpty) {
        const providerNameMatches = matchesSearch(group.name, parsedQuery);
        const aliasMatches = allowProviderWildcard && (
          (group.alias && matchesSearch(group.alias, parsedQuery)) ||
          (providerId && matchesSearch(providerId, parsedQuery)) ||
          matchesSearch(`${group.alias}/*`, parsedQuery)
        );

        models = models.filter((m) => {
          if (matchesSearch(m, parsedQuery)) return true;
          // If provider or alias matches, but model doesn't violate negative exclusion terms
          if (providerNameMatches || aliasMatches) {
            if (parsedQuery.negativeTerms.length > 0) {
              return matchesSearch(m, { ...parsedQuery, positiveTerms: [] });
            }
            return true;
          }
          return false;
        });

        if (models.length === 0) return;
      }
      filtered[providerId] = {
        ...group,
        models: sortModels(models),
      };
    });

    // A studio callName already rendered under "Custom Models" must not
    // also appear inside a provider group. Dedupe against the raw studio
    // list so the check holds even while search or other filters narrow it.
    const studioIds = new Set(studioModels.map((s) => (s.callName || "").toLowerCase()));
    if (studioIds.size > 0) {
      Object.entries(filtered).forEach(([id, group]) => {
        const models = group.models.filter((m) => !studioIds.has((m.id || "").toLowerCase()));
        if (models.length === 0) {
          delete filtered[id];
        } else {
          filtered[id] = { ...group, models };
        }
      });
    }

    return filtered;
  }, [groupedModels, parsedQuery, addedModelValues, allowProviderWildcard, allowedModelPatterns, capFilter, getCaps, studioModels]);

  // Visible models available for batch actions (excluding placeholders)
  const visibleModels = useMemo(() => {
    const list = [];
    Object.values(filteredGroups).forEach((group) => {
      group.models.forEach((m) => {
        if (!m.isPlaceholder) {
          list.push(m);
        }
      });
    });
    return list;
  }, [filteredGroups]);

  const visibleUnadded = useMemo(() => {
    return visibleModels.filter((m) => !addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  const visibleAdded = useMemo(() => {
    return visibleModels.filter((m) => addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  const handleSelectAllVisible = () => {
    if (visibleUnadded.length === 0) return;
    if (onSelectBatch) {
      onSelectBatch(visibleUnadded);
    } else {
      visibleUnadded.forEach((model) => onSelect(model));
    }
  };

  const handleDeselectAllVisible = () => {
    if (visibleAdded.length === 0) return;
    if (onDeselectBatch) {
      onDeselectBatch(visibleAdded);
    } else if (onDeselect) {
      visibleAdded.forEach((model) => onDeselect(model));
    }
  };

  const handleSelect = (model) => {
    const value = model?.value || model?.name || model;
    const isAdded = addedModelValues.includes(value);

    if (isAdded && onDeselect) {
      onDeselect(model);
    } else {
      onSelect(model);
    }

    if (closeOnSelect) {
      onClose();
      setSearchQuery("");
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        onClose();
        setSearchQuery("");
      }}
      title={null}
      size={size}
      showTrafficLights={false}
      className="picker-v3"
      footer={null}
    >
      <div className="pk-head">
        <div className="pk-head-text">
          <p className="pk-title">{title || "Select models"}</p>
          <p className="pk-sub">
            {visibleModels.length} models{addedModelValues.length ? ` · ${addedModelValues.length} selected` : ""}
          </p>
        </div>
        <button
          type="button"
          className="pk-close"
          aria-label="Close"
          onClick={() => { onClose(); setSearchQuery(""); }}
        >
          <span className="material-symbols-outlined">close</span>
        </button>
      </div>
      {/* Info bar */}
      <div className="pk-hint">
        <span className="material-symbols-outlined text-primary shrink-0" style={{ fontSize: "14px" }}>help_outline</span>
        <span>Click a model to add it, click again to remove it, and the change is saved automatically.{showStudioTargets ? " Rows marked combo route into a fallback group; rows marked custom call another named model." : ""}{allowProviderWildcard ? " Click a provider name for wildcard (e.g. provider/*)." : ""} Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/).</span>
      </div>

      {/* Search & batch actions */}
      <div className="mb-3 space-y-2 pk-search">
        <div className="relative">
          <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
            manage_search
          </span>
          <input
            type="text"
            placeholder={
              allowProviderWildcard
                ? "Search models (e.g. claude -haiku, oc/*, /regex/)..."
                : "Search models (e.g. claude -haiku, !embed, /regex/)..."
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-11 w-full bg-[var(--md-surface-container-lowest)] py-2 pl-9 pr-20 text-sm text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-primary/10 text-primary font-mono font-medium">
                regex
              </span>
            )}
            {parsedQuery.negativeTerms.length > 0 && !parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-amber-500/10 text-amber-500 font-mono font-medium">
                !exclude
              </span>
            )}
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="flex size-8 items-center justify-center border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] text-[var(--md-on-surface)] hover:bg-[var(--md-primary)] focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
                title="Clear search"
              >
                <span className="material-symbols-outlined text-[14px] leading-none">cancel</span>
              </button>
            )}
          </div>
        </div>

        {!closeOnSelect && visibleModels.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[var(--md-on-surface)]">
            <span className="flex flex-wrap items-center gap-2">
              <span>{visibleModels.length} models</span>
              {addedModelValues.length > 0 && (
                <span className="font-bold">({addedModelValues.includes("*") ? "all selected" : `${addedModelValues.length} selected`})</span>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              {visibleUnadded.length > 0 && (
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="min-h-11 bg-[var(--md-secondary-container)] px-3 text-[11px] font-bold text-[var(--md-on-surface)] shadow-[var(--md-elev-1)] transition-transform hover:-translate-y-px active:translate-y-px focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
                  title="Select all filtered models"
                >
                  Select All ({visibleUnadded.length})
                </button>
              )}
              {visibleAdded.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="min-h-11 bg-[var(--md-surface-container-lowest)] px-3 text-[11px] font-bold text-[var(--md-on-surface)] shadow-[var(--md-elev-1)] transition-transform hover:-translate-y-px active:translate-y-px focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
                  title="Deselect all filtered models"
                >
                  Deselect All ({visibleAdded.length})
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {catalogError && (
        <div role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 bg-[var(--md-secondary-container)] px-3 py-2 text-xs font-semibold text-[var(--md-on-surface)] shadow-[var(--md-elev-1)]">
          <span>{catalogError}</span>
          <button
            type="button"
            onClick={fetchConnections}
            disabled={connectionsLoading}
            className="min-h-11 bg-[var(--md-surface-container-lowest)] px-3 font-bold hover:bg-[var(--md-primary)] disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
          >
            {connectionsLoading ? "Refreshing…" : "Retry"}
          </button>
        </div>
      )}

        <div className="pk-tabs">
          {[["all", "All"], ["providers", "Providers"], ["custom", "Custom"]].map(([id, label]) => (
            <button key={id} type="button" className={tab === id ? "is-active" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>

        {/* Model options stay as readable rows so long IDs do not disappear into tiny chips. */}
        <div className="max-h-[min(62vh,560px)] space-y-4 overflow-y-auto pr-1">
        {/* Combos section - always first */}
        {tab !== "providers" && filteredCombos.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5">
              <span className="material-symbols-outlined text-primary text-[14px]">stacks</span>
              <span className="text-xs font-medium text-primary">Combos</span>
              <span className="text-[10px] text-text-muted">({filteredCombos.length})</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {filteredCombos.map((combo) => {
                const isSelected = selectedModel === combo.name;
                const isAdded = addedModelValues.includes(combo.name);
                return (
                  <ModelChoiceRow
                    key={combo.id}
                    checked={isSelected || isAdded}
                    onClick={() => handleSelect({ id: combo.name, name: combo.name, value: combo.name })}
                  >
                    <span className="min-w-0 flex-1 break-all">{combo.name}</span>
                    <span className="border border-[var(--md-outline-variant)] px-1.5 py-0.5 text-[9px] font-bold">combo</span>
                    <ContextTag caps={getComboCaps(combo.name)} />
                    <CapacityBadges caps={getComboCaps(combo.name)} />
                  </ModelChoiceRow>
                );
              })}
            </div>
          </div>
        )}

        {/* Custom model sections, one per group */}
        {studioGroups.filter(() => tab !== "providers").map(([groupName, groupModels]) => (
          <div key={groupName || "__ungrouped"}>
            <button
              type="button"
              disabled={!allowProviderWildcard}
              onClick={() => {
                if (!allowProviderWildcard) return;
                const names = groupModels.map((m) => m.callName);
                const allIn = names.every((n) => addedModelValues.includes(n));
                if (allIn) {
                  // Remove everything in one shot when a batch handler exists —
                  // the per-model fallback re-reads stale parent state and can
                  // leave rows behind.
                  const batch = names
                    .filter((n) => addedModelValues.includes(n))
                    .map((n) => ({ id: n, name: n, value: n }));
                  if (onDeselectBatch) onDeselectBatch(batch);
                  else batch.forEach((m) => handleSelect(m));
                  return;
                }
                const batch = names
                  .filter((n) => !addedModelValues.includes(n))
                  .map((n) => ({ id: n, name: n, value: n }));
                if (batch.length === 0) return;
                if (onSelectBatch) onSelectBatch(batch);
                else batch.forEach((m) => handleSelect(m));
              }}
              className={`prov-head ${allowProviderWildcard ? "is-pickable" : ""}`}
              title={allowProviderWildcard ? "Select every custom model in this group" : undefined}
            >
              <span className="material-symbols-outlined prov-head-icon">auto_fix_high</span>
              <span className="prov-head-name">Custom Models{groupName ? ` (${groupName})` : ""}</span>
              <span className="prov-head-count">{groupModels.length}</span>
              {allowProviderWildcard && (
                <span className={`prov-check ${groupModels.every((m) => addedModelValues.includes(m.callName)) ? "is-on" : ""}`}>
                  {groupModels.every((m) => addedModelValues.includes(m.callName)) && (
                    <span className="material-symbols-outlined">check</span>
                  )}
                </span>
              )}
            </button>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {groupModels.map((studio) => {
                const isSelected = selectedModel === studio.callName;
                const isAdded = addedModelValues.includes(studio.callName);
                return (
                  <ModelChoiceRow
                    key={studio.callName}
                    checked={isSelected || isAdded}
                    onClick={() => handleSelect({ id: studio.callName, name: studio.displayName || studio.callName, value: studio.callName })}
                    title={`Calls ${studio.targetLabel || studio.targetModel}`}
                  >
                    <span className="min-w-0 flex-1 break-all">{studio.displayName || studio.callName}</span>
                    <span className="border border-[var(--md-outline-variant)] px-1.5 py-0.5 text-[9px] font-bold">custom</span>
                    <ModelTierBadge model={studio.callName} />
                    <ContextTag caps={getCaps(studio.callName)} />
                    <CapacityBadges caps={getCaps(studio.callName)} />
                  </ModelChoiceRow>
                );
              })}
            </div>
          </div>
        ))}

        {/* Provider models */}
        {Object.entries(filteredGroups).filter(() => tab !== "custom").map(([providerId, group]) => {
          const wildcardValue = `${group.alias || providerId}/*`;
          const isWildcardAdded = allowProviderWildcard && addedModelValues.includes(wildcardValue);

          return (
            <div key={providerId}>
              {/* Provider header */}
              <button
                type="button"
                disabled={!allowProviderWildcard}
                onClick={() => allowProviderWildcard && handleSelect({ value: wildcardValue, name: wildcardValue })}
                title={allowProviderWildcard ? (isWildcardAdded ? `Remove ${wildcardValue}` : `Allow all models from ${group.name} (${wildcardValue})`) : group.name}
                className={`prov-head ${allowProviderWildcard ? "is-pickable" : ""} ${isWildcardAdded ? "is-on" : ""}`}
              >
                <span className="provider-logo-frame flex size-6 shrink-0 items-center justify-center p-0.5">
                  <ProviderIcon
                    src={`/providers/v10/${providerId}.png`}
                    alt={group.name}
                    size={14}
                    fallbackText={(group.name || providerId).slice(0, 2).toUpperCase()}
                    fallbackColor={group.color} framed={false} />
                </span>
                <span className="prov-head-name">{group.name}</span>
                <span className="prov-head-count">{group.models.length}</span>
                <span className="prov-head-selected">
                  {isWildcardAdded ? "all selected" : `${group.models.filter((m) => addedModelValues.includes(m.value)).length} selected`}
                </span>
                {allowProviderWildcard && (
                  <span className={`prov-check ${isWildcardAdded ? "is-on" : ""}`}>
                    {isWildcardAdded && <span className="material-symbols-outlined">check</span>}
                  </span>
                )}
              </button>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {group.models.map((model) => {
                const isSelected = selectedModel === model.value;
                const isAdded = addedModelValues.includes(model.value);
                const isPlaceholder = model.isPlaceholder;
                return (
                  <ModelChoiceRow
                    key={model.value}
                    checked={!isPlaceholder && (isSelected || isAdded || isWildcardAdded)}
                    onClick={() => handleSelect(model)}
                    title={isPlaceholder ? "Select to pre-fill, then edit model ID in the input" : undefined}
                  >
                    <span className={`min-w-0 flex-1 break-all ${isPlaceholder ? "italic" : ""}`}>
                      {isPlaceholder ? (
                        <>
                          <span className="material-symbols-outlined mr-1 align-middle text-[14px]">edit_note</span>
                          {model.name}
                        </>
                      ) : model.isCustom ? (
                        <>
                          {model.name}
                          <ModelTierBadge model={model.id || model.value} providerId={providerId} isFree={model.isFree} />
                          <ContextTag caps={getCaps(model.value)} />
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      ) : (
                        <>
                          {model.name}
                          <ModelTierBadge model={model.id || model.value} providerId={providerId} isFree={model.isFree} />
                          <ContextTag caps={getCaps(model.value)} />
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      )}
                    </span>
                    {model.isCustom && <span className="shrink-0 border border-[var(--md-outline-variant)] px-1.5 py-0.5 text-[9px] font-bold">custom</span>}
                    {isPlaceholder && <span className="shrink-0 border border-dashed border-[var(--md-outline-variant)] px-1.5 py-0.5 text-[9px] font-bold">edit ID</span>}
                  </ModelChoiceRow>
                );
              })}
            </div>
          </div>
        );
      })}

        {Object.keys(filteredGroups).length === 0 && filteredCombos.length === 0 && filteredStudioModels.length === 0 && (
          <div className="flex min-h-32 flex-col items-center justify-center gap-2 border border-dashed border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] px-4 py-6 text-center text-[var(--md-on-surface)]">
            {connectionsLoading ? (
              <>
                <Spinner size="sm" decorative />
                <p className="text-xs font-semibold">Loading connected models…</p>
              </>
            ) : (
              <>
                <span aria-hidden="true" className="material-symbols-outlined text-2xl">{catalogError ? "warning" : "manage_search"}</span>
                <p className="text-sm font-bold">{searchQuery ? "No models match this search." : "No selectable models are available."}</p>
                {!searchQuery && !catalogError && (
                  <p className="max-w-md text-xs leading-relaxed text-[var(--md-on-surface-variant)]">Check that a provider is connected and active, then refresh the list.</p>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="pk-foot">
        <span className="pk-foot-count">{addedModelValues.length} selected</span>
        <div className="pk-foot-chips">
          {addedModelValues.slice(0, 4).map((v) => <span key={v}>{v}</span>)}
          {addedModelValues.length > 4 && <span>+{addedModelValues.length - 4}</span>}
        </div>
        <button type="button" className="pk-done" onClick={() => { onClose(); setSearchQuery(""); }}>Done</button>
      </div>

    </Modal>
  );
}

ModelSelectModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSelect: PropTypes.func.isRequired,
  onDeselect: PropTypes.func,
  onSelectBatch: PropTypes.func,
  onDeselectBatch: PropTypes.func,
  selectedModel: PropTypes.string,
  activeProviders: PropTypes.arrayOf(
    PropTypes.shape({
      provider: PropTypes.string.isRequired,
    })
  ),
  title: PropTypes.string,
  size: PropTypes.string,
  modelAliases: PropTypes.object,
  kindFilter: PropTypes.string,
  addedModelValues: PropTypes.arrayOf(PropTypes.string),
  closeOnSelect: PropTypes.bool,
  showStudioTargets: PropTypes.bool,
  allowedModelPatterns: PropTypes.arrayOf(PropTypes.string),
  allowProviderWildcard: PropTypes.bool,
};
