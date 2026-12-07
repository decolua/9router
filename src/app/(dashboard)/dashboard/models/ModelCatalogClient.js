"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  Card,
  CardSkeleton,
  Badge,
  Button,
  Modal,
  ConfirmModal,
  SegmentedControl,
  CapacityBadges,
} from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useNotificationStore } from "@/store/notificationStore";
import { cn } from "@/shared/utils/cn";

const KIND_LABELS = {
  llm: "Chat / LLM",
  image: "Image",
  embedding: "Embedding",
  tts: "TTS",
  stt: "STT",
  imageToText: "Vision / OCR",
  webSearch: "Web Search",
  webFetch: "Web Fetch",
};

const KIND_ORDER = ["llm", "image", "embedding", "tts", "stt", "imageToText", "webSearch", "webFetch"];

const CONTEXT_PRESETS = [
  { label: "128k", value: 128000 },
  { label: "200k", value: 200000 },
  { label: "256k", value: 262144 },
  { label: "512k", value: 512000 },
  { label: "1M", value: 1000000 },
  { label: "1,048,576", value: 1048576 },
  { label: "2M", value: 2000000 },
];

const OUTPUT_PRESETS = [
  { label: "8k", value: 8192 },
  { label: "16k", value: 16384 },
  { label: "32k", value: 32768 },
  { label: "64k", value: 65536 },
  { label: "128k", value: 131072 },
  { label: "256k", value: 262144 },
];

function formatTokenCount(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(m >= 10 ? 0 : 1)}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function parseTokenLimitInput(raw) {
  const str = String(raw ?? "").trim().replace(/,/g, "").replace(/_/g, "");
  if (!str) return { empty: true, value: null };
  const match = str.match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
  if (!match) return { empty: false, error: "Enter a positive integer (e.g. 1000000 or 1M)" };
  const num = Number(match[1]);
  const suffix = (match[2] || "").toLowerCase();
  const mult = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const value = Math.round(num * mult);
  if (!Number.isFinite(value) || value <= 0 || value > 100_000_000) {
    return { empty: false, error: "Value must be between 1 and 100,000,000" };
  }
  return { empty: false, value };
}

function findOverrideEntry(overrides, modelId) {
  if (!overrides || !modelId) return null;
  if (Object.prototype.hasOwnProperty.call(overrides, modelId)) {
    return { key: modelId, value: overrides[modelId] };
  }
  const lower = modelId.toLowerCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (k.toLowerCase() === lower) return { key: k, value: v };
  }
  return null;
}

function withUpdatedOverride(overrides, modelId, nextEntry) {
  const lower = modelId.toLowerCase();
  const next = {};
  for (const [k, v] of Object.entries(overrides || {})) {
    if (k.toLowerCase() !== lower) next[k] = v;
  }
  if (nextEntry && (Number.isFinite(nextEntry.contextWindow) || Number.isFinite(nextEntry.maxOutput))) {
    next[modelId] = nextEntry;
  }
  return next;
}

function normalizeList(ids) {
  const seen = new Set();
  const out = [];
  for (const raw of ids || []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export default function ModelCatalogClient() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState(null);
  const [config, setConfig] = useState({ mode: "all", models: [], overrides: {} });
  const [models, setModels] = useState([]);
  const [providers, setProviders] = useState([]);

  const [searchQuery, setSearchQuery] = useState("");
  const [kindFilter, setKindFilter] = useState("llm");
  const [statusFilter, setStatusFilter] = useState("all"); // "all" | "advertised" | "hidden"
  const [collapsedGroups, setCollapsedGroups] = useState({});
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editingLimitsModel, setEditingLimitsModel] = useState(null);
  const [editCtxInput, setEditCtxInput] = useState("");
  const [editOutInput, setEditOutInput] = useState("");
  const [editLimitsError, setEditLimitsError] = useState("");
  const [confirmState, setConfirmState] = useState(null);

  const notifyError = useNotificationStore((s) => s.error);
  const { copied, copy } = useCopyToClipboard(2000);
  const saveSeqRef = useRef(0);
  const saveChainRef = useRef(Promise.resolve());

  const loadCatalogData = useCallback(async () => {
    const res = await fetch("/api/models/catalog", { cache: "no-store" });
    if (!res.ok) throw new Error("Failed to load model catalog");
    return res.json();
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadCatalogData()
      .then((data) => {
        if (cancelled) return;
        setConfig({
          mode: data.config?.mode || "all",
          models: data.config?.models || [],
          overrides: data.config?.overrides || {},
        });
        setModels(Array.isArray(data.models) ? data.models : []);
        setProviders(Array.isArray(data.providers) ? data.providers : []);
      })
      .catch((error) => {
        if (!cancelled) notifyError(error?.message || "Failed to load model catalog");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadCatalogData, notifyError]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const data = await loadCatalogData();
      setConfig({
          mode: data.config?.mode || "all",
          models: data.config?.models || [],
          overrides: data.config?.overrides || {},
        });
      setModels(Array.isArray(data.models) ? data.models : []);
      setProviders(Array.isArray(data.providers) ? data.providers : []);
    } catch (error) {
      notifyError(error?.message || "Failed to load model catalog");
    } finally {
      setRefreshing(false);
    }
  }, [loadCatalogData, notifyError]);

  const persistConfig = useCallback((nextConfig, prevConfig) => {
    const seq = ++saveSeqRef.current;
    setConfig(nextConfig);
    setSaving(true);

    saveChainRef.current = saveChainRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const res = await fetch("/api/models/catalog", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(nextConfig),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data?.error || "Failed to save catalog settings");
          }
          if (seq === saveSeqRef.current) {
            setConfig(data.config || nextConfig);
            setLastSavedAt(Date.now());
          }
        } catch (error) {
          if (seq === saveSeqRef.current) {
            setConfig(prevConfig);
            notifyError(error?.message || "Failed to save catalog settings");
          }
        } finally {
          if (seq === saveSeqRef.current) {
            setSaving(false);
          }
        }
      });
  }, [notifyError]);

  const isAllowlist = config.mode === "allowlist";

  const allowSet = useMemo(
    () => new Set((config.models || []).map((id) => id.toLowerCase())),
    [config.models],
  );

  const isModelAdvertised = useCallback(
    (modelId) => !isAllowlist || allowSet.has(String(modelId).toLowerCase()),
    [isAllowlist, allowSet],
  );

  const availableIdSet = useMemo(
    () => new Set(models.map((m) => m.id.toLowerCase())),
    [models],
  );

  const staleIds = useMemo(
    () => (config.models || []).filter((id) => !availableIdSet.has(id.toLowerCase())),
    [config.models, availableIdSet],
  );

  const availableKinds = useMemo(() => {
    const present = new Set(models.map((m) => m.kind || "llm"));
    return KIND_ORDER.filter((k) => present.has(k));
  }, [models]);

  // If the current kindFilter has no models (e.g. only non-LLM providers), fall back to "all"
  const effectiveKindFilter = useMemo(() => {
    if (kindFilter === "all") return "all";
    if (availableKinds.includes(kindFilter)) return kindFilter;
    return availableKinds.includes("llm") ? "llm" : "all";
  }, [kindFilter, availableKinds]);

  const llmStats = useMemo(() => {
    const llm = models.filter((m) => (m.kind || "llm") === "llm");
    const advertised = llm.filter((m) => isModelAdvertised(m.id)).length;
    return { total: llm.length, advertised };
  }, [models, isModelAdvertised]);

  const totalStats = useMemo(() => {
    const advertised = models.filter((m) => isModelAdvertised(m.id)).length;
    return { total: models.length, advertised };
  }, [models, isModelAdvertised]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  // Group models into Combos, Connected Providers, and Free / No-Auth Providers
  const groupedSections = useMemo(() => {
    const providerMetaById = new Map(providers.map((p) => [p.id, p]));
    const byGroupKey = new Map();

    for (const model of models) {
      const kind = model.kind || "llm";
      if (effectiveKindFilter !== "all" && kind !== effectiveKindFilter) continue;

      const advertised = isModelAdvertised(model.id);
      const groupKey = model.isCombo ? "__combos__" : model.providerId;
      const meta = providerMetaById.get(model.providerId) || {};

      if (!byGroupKey.has(groupKey)) {
        byGroupKey.set(groupKey, {
          key: groupKey,
          providerId: model.providerId,
          name: model.isCombo ? "Combos" : (model.providerName || meta.name || model.owned_by || model.providerId),
          alias: model.isCombo ? "combo" : (meta.alias || model.owned_by || model.providerId),
          isCombo: Boolean(model.isCombo),
          isFreeNoAuth: Boolean(model.isFreeNoAuth || meta.isFreeNoAuth),
          allModels: [],
          visibleModels: [],
          advertisedCount: 0,
        });
      }

      const group = byGroupKey.get(groupKey);
      group.allModels.push(model);
      if (advertised) group.advertisedCount += 1;

      if (isAllowlist && statusFilter === "advertised" && !advertised) continue;
      if (isAllowlist && statusFilter === "hidden" && advertised) continue;

      if (normalizedQuery) {
        const hay = `${model.id} ${model.name || ""} ${group.name} ${group.alias} ${model.providerId}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }

      group.visibleModels.push(model);
    }

    const groups = Array.from(byGroupKey.values()).filter((g) => g.visibleModels.length > 0);
    const combos = groups.filter((g) => g.isCombo);
    const connected = groups
      .filter((g) => !g.isCombo && !g.isFreeNoAuth)
      .sort((a, b) => a.name.localeCompare(b.name));
    const freeNoAuth = groups
      .filter((g) => !g.isCombo && g.isFreeNoAuth)
      .sort((a, b) => a.name.localeCompare(b.name));

    return { combos, connected, freeNoAuth, allGroups: [...combos, ...connected, ...freeNoAuth] };
  }, [models, providers, effectiveKindFilter, isModelAdvertised, isAllowlist, statusFilter, normalizedQuery]);

  const getEffectiveLimits = useCallback(
    (model) => {
      const ov = findOverrideEntry(config.overrides, model.id)?.value || null;
      const defaultCtx = Number.isFinite(model.default_context_length)
        ? model.default_context_length
        : (Number.isFinite(model.context_length) ? model.context_length : null);
      const defaultOut = Number.isFinite(model.default_max_completion_tokens)
        ? model.default_max_completion_tokens
        : (Number.isFinite(model.max_completion_tokens) ? model.max_completion_tokens : null);
      const contextLength = Number.isFinite(ov?.contextWindow) ? ov.contextWindow : defaultCtx;
      const maxOutput = Number.isFinite(ov?.maxOutput) ? ov.maxOutput : defaultOut;
      return {
        contextLength,
        maxOutput,
        defaultCtx,
        defaultOut,
        override: ov,
        hasOverride: Boolean(ov && (Number.isFinite(ov.contextWindow) || Number.isFinite(ov.maxOutput))),
      };
    },
    [config.overrides],
  );

  // Live preview of GET /v1/models (LLM catalog only, matching the real endpoint shape)
  const v1ModelsPreview = useMemo(() => {
    const data = models
      .filter((m) => (m.kind || "llm") === "llm" && isModelAdvertised(m.id))
      .map((m) => {
        const { contextLength, maxOutput } = getEffectiveLimits(m);
        const out = { id: m.id, object: m.object || "model", owned_by: m.owned_by };
        if (m.capabilities || Number.isFinite(contextLength) || Number.isFinite(maxOutput)) {
          out.capabilities = {
            ...(m.capabilities || {}),
            ...(Number.isFinite(contextLength) ? { contextWindow: contextLength } : {}),
            ...(Number.isFinite(maxOutput) ? { maxOutput } : {}),
          };
        }
        if (Number.isFinite(contextLength)) out.context_length = contextLength;
        if (Number.isFinite(maxOutput)) out.max_completion_tokens = maxOutput;
        if (Array.isArray(m.thinking_levels) && m.thinking_levels.length > 0) {
          out.thinking_levels = m.thinking_levels;
        }
        return out;
      });
    return { object: "list", data };
  }, [models, isModelAdvertised, getEffectiveLimits]);

  const handleModeChange = (nextMode) => {
    if (nextMode === config.mode) return;
    if (nextMode === "all") setStatusFilter("all");
    persistConfig({ ...config, mode: nextMode, models: config.models || [] }, config);
  };

  const handleToggleModel = (modelId) => {
    if (!isAllowlist) return;
    const key = modelId.toLowerCase();
    const exists = allowSet.has(key);
    const nextModels = exists
      ? (config.models || []).filter((id) => id.toLowerCase() !== key)
      : normalizeList([...(config.models || []), modelId]);
    persistConfig({ ...config, mode: "allowlist", models: nextModels }, config);
  };

  const handleSelectGroup = (group) => {
    if (!isAllowlist) return;
    const toAdd = group.visibleModels.map((m) => m.id);
    const nextModels = normalizeList([...(config.models || []), ...toAdd]);
    persistConfig({ ...config, mode: "allowlist", models: nextModels }, config);
  };

  const handleClearGroup = (group) => {
    if (!isAllowlist) return;
    const removeSet = new Set(group.allModels.map((m) => m.id.toLowerCase()));
    const nextModels = (config.models || []).filter((id) => !removeSet.has(id.toLowerCase()));
    persistConfig({ ...config, mode: "allowlist", models: nextModels }, config);
  };

  const handleRemoveStaleId = (staleId) => {
    const key = staleId.toLowerCase();
    const nextModels = (config.models || []).filter((id) => id.toLowerCase() !== key);
    persistConfig({ ...config, models: nextModels }, config);
  };

  const handleClearAllStale = () => {
    const staleSet = new Set(staleIds.map((id) => id.toLowerCase()));
    const nextModels = (config.models || []).filter((id) => !staleSet.has(id.toLowerCase()));
    persistConfig({ ...config, models: nextModels }, config);
  };

  const handleClearAllSelected = () => {
    setConfirmState({
      title: "Clear all advertised models?",
      message: "This will uncheck every model and combo. While in Selected Only mode, /v1/models will return an empty list until you select models again.",
      confirmText: "Clear All",
      variant: "danger",
      onConfirm: () => {
        setConfirmState(null);
        persistConfig({ ...config, mode: "allowlist", models: [] }, config);
      },
    });
  };

  const openLimitsModal = (model) => {
    const { override } = getEffectiveLimits(model);
    setEditingLimitsModel(model);
    setEditCtxInput(Number.isFinite(override?.contextWindow) ? String(override.contextWindow) : "");
    setEditOutInput(Number.isFinite(override?.maxOutput) ? String(override.maxOutput) : "");
    setEditLimitsError("");
  };

  const handleSaveLimits = (e) => {
    e?.preventDefault();
    if (!editingLimitsModel) return;
    const ctxParsed = parseTokenLimitInput(editCtxInput);
    if (ctxParsed.error) {
      setEditLimitsError(`Max Context: ${ctxParsed.error}`);
      return;
    }
    const outParsed = parseTokenLimitInput(editOutInput);
    if (outParsed.error) {
      setEditLimitsError(`Max Output: ${outParsed.error}`);
      return;
    }

    const nextEntry = {};
    if (!ctxParsed.empty) nextEntry.contextWindow = ctxParsed.value;
    if (!outParsed.empty) nextEntry.maxOutput = outParsed.value;

    const nextOverrides = withUpdatedOverride(
      config.overrides,
      editingLimitsModel.id,
      Object.keys(nextEntry).length > 0 ? nextEntry : null,
    );
    persistConfig({ ...config, overrides: nextOverrides }, config);
    setEditingLimitsModel(null);
  };

  const handleResetLimits = () => {
    if (!editingLimitsModel) return;
    const nextOverrides = withUpdatedOverride(config.overrides, editingLimitsModel.id, null);
    persistConfig({ ...config, overrides: nextOverrides }, config);
    setEditingLimitsModel(null);
  };

  const toggleGroupCollapsed = (groupKey) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

  const allCollapsed = groupedSections.allGroups.length > 0 &&
    groupedSections.allGroups.every((g) => collapsedGroups[g.key]);

  const handleToggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsedGroups({});
    } else {
      const next = {};
      for (const g of groupedSections.allGroups) next[g.key] = true;
      setCollapsedGroups(next);
    }
  };

  const renderGroupCard = (group) => {
    const isCollapsed = Boolean(collapsedGroups[group.key]);
    const allVisibleSelected = isAllowlist &&
      group.visibleModels.length > 0 &&
      group.visibleModels.every((m) => allowSet.has(m.id.toLowerCase()));

    return (
      <Card key={group.key} padding="none" className="overflow-hidden">
        {/* Group Header */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => toggleGroupCollapsed(group.key)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleGroupCollapsed(group.key);
            }
          }}
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 cursor-pointer hover:bg-surface-2/50 transition-colors select-none"
        >
          <div className="flex items-center gap-3 min-w-0">
            <span
              className="material-symbols-outlined text-[18px] text-text-muted transition-transform shrink-0"
              style={{ transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)" }}
            >
              expand_more
            </span>
            {group.isCombo ? (
              <div className="size-7 rounded-lg bg-brand-500/10 text-brand-500 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[18px]">layers</span>
              </div>
            ) : (
              <ProviderIcon
                providerId={group.providerId}
                alt={group.name}
                size={28}
                className="rounded-lg shrink-0 object-contain"
                fallbackText={(group.alias || group.name || "?").slice(0, 2).toUpperCase()}
              />
            )}
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="font-semibold text-sm text-text-main truncate">{group.name}</span>
              {!group.isCombo && (
                <code className="px-1.5 py-0.5 rounded bg-surface-2 text-[11px] font-mono text-text-muted">
                  {group.alias}
                </code>
              )}
              {group.isFreeNoAuth && (
                <Badge variant="info" size="sm">No-Auth Free</Badge>
              )}
            </div>
          </div>

          <div
            className="flex items-center gap-2 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            {isAllowlist ? (
              <Badge
                variant={group.advertisedCount > 0 ? "success" : "default"}
                size="sm"
                dot={group.advertisedCount > 0}
              >
                {group.advertisedCount} / {group.allModels.length} advertised
              </Badge>
            ) : (
              <Badge variant="default" size="sm">
                {group.allModels.length} {group.allModels.length === 1 ? "model" : "models"}
              </Badge>
            )}

            {isAllowlist && (
              <div className="flex items-center gap-1 ml-1">
                {!allVisibleSelected && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => handleSelectGroup(group)}
                    title="Advertise all visible models from this provider"
                  >
                    Select all
                  </Button>
                )}
                {group.advertisedCount > 0 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => handleClearGroup(group)}
                    title="Hide all models from this provider"
                  >
                    Clear
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Models Grid */}
        {!isCollapsed && (
          <div className="border-t border-border-subtle p-3 grid grid-cols-1 md:grid-cols-2 gap-2">
            {group.visibleModels.map((model) => {
              const checked = isModelAdvertised(model.id);
              const isLlm = (model.kind || "llm") === "llm";
              const { contextLength, maxOutput, defaultCtx, defaultOut, hasOverride } = getEffectiveLimits(model);
              const ctxLabel = formatTokenCount(contextLength);
              const outLabel = formatTokenCount(maxOutput);
              const limitsLabel = ctxLabel && outLabel
                ? `${ctxLabel} / ${outLabel}`
                : (ctxLabel || outLabel || "Set limits");
              const limitsTitle = [
                `Click to edit max context & max output`,
                Number.isFinite(contextLength) ? `Context: ${contextLength.toLocaleString()}` : null,
                Number.isFinite(maxOutput) ? `Max output: ${maxOutput.toLocaleString()}` : null,
                hasOverride && (Number.isFinite(defaultCtx) || Number.isFinite(defaultOut))
                  ? `Default: ${Number.isFinite(defaultCtx) ? defaultCtx.toLocaleString() : "—"} / ${Number.isFinite(defaultOut) ? defaultOut.toLocaleString() : "—"}`
                  : null,
              ].filter(Boolean).join(" • ");
              const isCopied = copied === model.id;

              return (
                <div
                  key={model.id}
                  role={isAllowlist ? "checkbox" : undefined}
                  aria-checked={isAllowlist ? checked : undefined}
                  tabIndex={isAllowlist ? 0 : undefined}
                  onClick={() => isAllowlist && handleToggleModel(model.id)}
                  onKeyDown={(e) => {
                    if (isAllowlist && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      handleToggleModel(model.id);
                    }
                  }}
                  className={cn(
                    "group flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] border transition-all",
                    isAllowlist ? "cursor-pointer select-none" : "cursor-default",
                    checked && isAllowlist
                      ? "border-brand-500/40 bg-brand-500/[0.06] hover:bg-brand-500/[0.1]"
                      : "border-border-subtle bg-bg/50 hover:bg-surface-2/60",
                  )}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span
                      className={cn(
                        "material-symbols-outlined text-[20px] shrink-0 transition-colors",
                        checked
                          ? (isAllowlist ? "text-brand-500" : "text-green-600/70 dark:text-green-400/70")
                          : "text-text-muted/50",
                      )}
                    >
                      {checked ? "check_box" : "check_box_outline_blank"}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <code className="text-xs font-mono text-text-main truncate" title={model.id}>
                          {model.id}
                        </code>
                        {effectiveKindFilter === "all" && model.kind && model.kind !== "llm" && (
                          <Badge variant="default" size="sm" className="shrink-0">
                            {KIND_LABELS[model.kind] || model.kind}
                          </Badge>
                        )}
                      </div>
                      {model.name && model.name !== model.id && !model.id.endsWith(`/${model.name}`) && (
                        <p className="text-[11px] text-text-muted truncate" title={model.name}>
                          {model.name}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {model.capabilities && (
                      <CapacityBadges caps={model.capabilities} size={14} />
                    )}
                    {isLlm && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openLimitsModal(model);
                        }}
                        title={limitsTitle}
                        className={cn(
                          "inline-flex items-center gap-1 text-[11px] font-mono px-1.5 py-0.5 rounded border transition-colors cursor-pointer",
                          hasOverride
                            ? "border-brand-500/40 bg-brand-500/15 text-brand-600 dark:text-brand-300 hover:bg-brand-500/25"
                            : "border-transparent bg-surface-2 text-text-muted hover:text-text-main hover:border-border",
                        )}
                      >
                        <span>{limitsLabel}</span>
                        <span className="material-symbols-outlined text-[12px] opacity-75">edit</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        copy(model.id, model.id);
                      }}
                      title="Copy model ID"
                      className="p-1 rounded text-text-muted hover:text-text-main hover:bg-surface-2 opacity-60 group-hover:opacity-100 transition-opacity cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {isCopied ? "check" : "content_copy"}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    );
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <CardSkeleton />
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Mode & Summary Card */}
      <Card>
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="text-base font-semibold text-text-main">
                Model Endpoint Advertisement
              </h2>
              <Badge
                variant={isAllowlist && llmStats.advertised === 0 ? "warning" : "primary"}
                size="md"
                dot
              >
                {llmStats.advertised} / {llmStats.total} chat models advertised
              </Badge>
              {totalStats.total > llmStats.total && (
                <Badge variant="default" size="sm">
                  {totalStats.advertised} / {totalStats.total} all kinds
                </Badge>
              )}
              {saving && (
                <span className="text-xs text-text-muted inline-flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px] animate-spin">progress_activity</span>
                  Saving...
                </span>
              )}
              {!saving && lastSavedAt && (
                <span className="text-xs text-green-600 dark:text-green-400 inline-flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px]">check_circle</span>
                  Saved
                </span>
              )}
            </div>
            <p className="text-xs text-text-muted max-w-2xl">
              Control which models <code className="font-mono text-text-main">/v1/models</code> advertises to clients
              (including requests without an API key). Direct inference calls and combos remain unaffected, and restricted
              API keys still enforce their own allowlists.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <SegmentedControl
              size="sm"
              value={config.mode}
              onChange={handleModeChange}
              options={[
                { value: "all", label: "All Models", icon: "select_all" },
                { value: "allowlist", label: "Selected Only", icon: "checklist" },
              ]}
            />
            <Button
              variant="secondary"
              size="sm"
              icon="code"
              onClick={() => setPreviewOpen(true)}
            >
              Preview JSON
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon="refresh"
              loading={refreshing}
              onClick={handleRefresh}
              title="Refresh live provider catalogs"
            >
              Refresh
            </Button>
          </div>
        </div>

        {/* Mode-specific contextual banner */}
        {!isAllowlist ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-[10px] bg-bg border border-border-subtle">
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <span className="material-symbols-outlined text-[18px] text-brand-500">info</span>
              <span>
                Advertising all models from connected providers, combos, and free no-auth providers. Switch to{" "}
                <strong className="text-text-main">Selected Only</strong> to curate a lean catalog (e.g. 2–3 models per provider).
              </span>
            </div>
            <Button
              variant="primary"
              size="xs"
              icon="checklist"
              onClick={() => handleModeChange("allowlist")}
            >
              Switch to Selected Only
            </Button>
          </div>
        ) : llmStats.advertised === 0 ? (
          <div className="mt-4 flex items-center gap-2 px-3.5 py-2.5 rounded-[10px] bg-yellow-500/10 border border-yellow-500/30 text-xs text-yellow-700 dark:text-yellow-300">
            <span className="material-symbols-outlined text-[18px] shrink-0">warning</span>
            <span>
              No chat models selected yet — <code className="font-mono">/v1/models</code> will currently return an empty list.
              Check the models you want to advertise below.
            </span>
          </div>
        ) : null}
      </Card>

      {/* Stale / unavailable IDs banner (allowlist mode only) */}
      {isAllowlist && staleIds.length > 0 && (
        <Card padding="sm" className="border-yellow-500/30 bg-yellow-500/[0.04]">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2 text-xs font-medium text-text-main">
              <span className="material-symbols-outlined text-[16px] text-yellow-600 dark:text-yellow-400">
                link_off
              </span>
              <span>
                {staleIds.length} saved {staleIds.length === 1 ? "model is" : "models are"} not in any active provider or combo
              </span>
            </div>
            <Button variant="ghost" size="xs" onClick={handleClearAllStale}>
              Remove unavailable
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {staleIds.map((id) => (
              <span
                key={id}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-0.5 font-mono text-[11px] text-text-muted"
              >
                {id}
                <button
                  type="button"
                  onClick={() => handleRemoveStaleId(id)}
                  className="hover:text-red-500 cursor-pointer inline-flex"
                  title={`Remove ${id}`}
                  aria-label={`Remove ${id}`}
                >
                  <span className="material-symbols-outlined text-[13px]">close</span>
                </button>
              </span>
            ))}
          </div>
        </Card>
      )}

      {/* Search, Kind & Status Filter Toolbar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <span className="material-symbols-outlined text-[18px] text-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none">
            search
          </span>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search models, providers, or combos..."
            className="w-full h-9 pl-9 pr-8 rounded-[10px] bg-surface border border-border-subtle text-sm text-text-main placeholder:text-text-muted focus:outline-none focus:border-brand-500/60"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main cursor-pointer"
              aria-label="Clear search"
            >
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {availableKinds.length > 1 && (
            <div className="inline-flex items-center gap-1 p-1 rounded-[10px] bg-surface-2 overflow-x-auto">
              {[...availableKinds, "all"].map((k) => {
                const label = k === "all" ? "All Kinds" : (KIND_LABELS[k] || k);
                const active = effectiveKindFilter === k;
                return (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKindFilter(k)}
                    className={cn(
                      "px-2.5 h-7 rounded-[7px] text-xs font-medium transition-all cursor-pointer shrink-0",
                      active
                        ? "bg-surface text-text-main shadow-sm"
                        : "text-text-muted hover:text-text-main",
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {isAllowlist && (
            <SegmentedControl
              size="sm"
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { value: "all", label: "All" },
                { value: "advertised", label: "Advertised" },
                { value: "hidden", label: "Hidden" },
              ]}
            />
          )}

          {groupedSections.allGroups.length > 1 && (
            <Button
              variant="ghost"
              size="sm"
              icon={allCollapsed ? "unfold_more" : "unfold_less"}
              onClick={handleToggleCollapseAll}
            >
              {allCollapsed ? "Expand All" : "Collapse All"}
            </Button>
          )}

          {isAllowlist && (config.models || []).length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              icon="delete_sweep"
              onClick={handleClearAllSelected}
              className="text-red-500 hover:text-red-600"
            >
              Clear All
            </Button>
          )}
        </div>
      </div>

      {/* Empty State */}
      {groupedSections.allGroups.length === 0 ? (
        <Card className="text-center py-10">
          <span className="material-symbols-outlined text-[36px] text-text-muted/50 mb-2">
            filter_list_off
          </span>
          <p className="text-sm font-medium text-text-main">
            {models.length === 0
              ? "No active models found"
              : "No models match your current filter"}
          </p>
          <p className="text-xs text-text-muted mt-1">
            {models.length === 0
              ? "Connect a provider or create a combo to manage advertised models."
              : "Try clearing your search or switching the status/kind filter."}
          </p>
          {(searchQuery || statusFilter !== "all") && (
            <div className="mt-4">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearchQuery("");
                  setStatusFilter("all");
                }}
              >
                Reset Filters
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <div className="space-y-6">
          {/* Combos Section */}
          {groupedSections.combos.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted px-1">
                Combos
              </h3>
              {groupedSections.combos.map(renderGroupCard)}
            </div>
          )}

          {/* Connected Providers Section */}
          {groupedSections.connected.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted px-1">
                Connected Providers ({groupedSections.connected.length})
              </h3>
              <div className="space-y-3">
                {groupedSections.connected.map(renderGroupCard)}
              </div>
            </div>
          )}

          {/* Free / No-Auth Providers Section */}
          {groupedSections.freeNoAuth.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 px-1">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                  Free / No-Auth Providers ({groupedSections.freeNoAuth.length})
                </h3>
                <span className="text-[11px] text-text-muted">
                  — included automatically in All Models mode
                </span>
              </div>
              <div className="space-y-3">
                {groupedSections.freeNoAuth.map(renderGroupCard)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Edit Token Limits Modal */}
      {editingLimitsModel && (() => {
        const { defaultCtx, defaultOut, hasOverride } = getEffectiveLimits(editingLimitsModel);
        return (
          <Modal
            isOpen={true}
            onClose={() => setEditingLimitsModel(null)}
            title="Edit Token Limits"
            size="md"
            footer={
              <div className="flex items-center justify-between w-full gap-2">
                <div>
                  {hasOverride && (
                    <Button variant="ghost" size="sm" onClick={handleResetLimits}>
                      Reset to Default
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setEditingLimitsModel(null)}>
                    Cancel
                  </Button>
                  <Button variant="primary" size="sm" onClick={handleSaveLimits}>
                    Save Limits
                  </Button>
                </div>
              </div>
            }
          >
            <form onSubmit={handleSaveLimits} className="space-y-4">
              <div className="px-3 py-2 rounded-[10px] bg-bg border border-border-subtle">
                <div className="text-xs font-mono text-text-main font-semibold break-all">
                  {editingLimitsModel.id}
                </div>
                <div className="text-[11px] text-text-muted mt-0.5">
                  Detected default:{" "}
                  <span className="font-mono text-text-main">
                    {Number.isFinite(defaultCtx) ? defaultCtx.toLocaleString() : "—"}
                  </span>{" "}
                  context ·{" "}
                  <span className="font-mono text-text-main">
                    {Number.isFinite(defaultOut) ? defaultOut.toLocaleString() : "—"}
                  </span>{" "}
                  max output
                </div>
              </div>

              {/* Max Context */}
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-text-main">
                  Max Context (<code className="font-mono text-text-muted">context_length</code>)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={editCtxInput}
                  onChange={(e) => {
                    setEditCtxInput(e.target.value);
                    setEditLimitsError("");
                  }}
                  placeholder={Number.isFinite(defaultCtx) ? `${defaultCtx} (default)` : "Leave blank for default"}
                  className="w-full h-9 px-3 rounded-[10px] bg-surface border border-border-subtle text-sm font-mono text-text-main placeholder:text-text-muted focus:outline-none focus:border-brand-500/60"
                />
                <div className="flex flex-wrap gap-1.5">
                  {CONTEXT_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      onClick={() => {
                        setEditCtxInput(String(p.value));
                        setEditLimitsError("");
                      }}
                      className={cn(
                        "px-2 py-0.5 rounded-md text-[11px] font-mono border transition-colors cursor-pointer",
                        editCtxInput === String(p.value)
                          ? "border-brand-500 bg-brand-500/15 text-brand-600 dark:text-brand-300"
                          : "border-border-subtle bg-surface-2 text-text-muted hover:text-text-main",
                      )}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Max Output */}
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-text-main">
                  Max Output (<code className="font-mono text-text-muted">max_completion_tokens</code>)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={editOutInput}
                  onChange={(e) => {
                    setEditOutInput(e.target.value);
                    setEditLimitsError("");
                  }}
                  placeholder={Number.isFinite(defaultOut) ? `${defaultOut} (default)` : "Leave blank for default"}
                  className="w-full h-9 px-3 rounded-[10px] bg-surface border border-border-subtle text-sm font-mono text-text-main placeholder:text-text-muted focus:outline-none focus:border-brand-500/60"
                />
                <div className="flex flex-wrap gap-1.5">
                  {OUTPUT_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      onClick={() => {
                        setEditOutInput(String(p.value));
                        setEditLimitsError("");
                      }}
                      className={cn(
                        "px-2 py-0.5 rounded-md text-[11px] font-mono border transition-colors cursor-pointer",
                        editOutInput === String(p.value)
                          ? "border-brand-500 bg-brand-500/15 text-brand-600 dark:text-brand-300"
                          : "border-border-subtle bg-surface-2 text-text-muted hover:text-text-main",
                      )}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <p className="text-[11px] text-text-muted">
                Accepts exact token counts or shorthand (e.g. <code className="font-mono">1000000</code>,{" "}
                <code className="font-mono">1M</code>, <code className="font-mono">128k</code>). Leave a field blank to
                keep the detected default. Overrides apply in both All Models and Selected Only modes.
              </p>

              {editLimitsError && (
                <div className="px-3 py-2 rounded-[8px] bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-400">
                  {editLimitsError}
                </div>
              )}
            </form>
          </Modal>
        );
      })()}

      {/* Preview /v1/models JSON Modal */}
      <Modal
        isOpen={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="GET /v1/models Preview"
        size="lg"
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-text-muted">
              Showing <strong className="text-text-main">{v1ModelsPreview.data.length}</strong>{" "}
              {v1ModelsPreview.data.length === 1 ? "model" : "models"} returned by{" "}
              <code className="font-mono text-text-main">GET /v1/models</code> (unrestricted / no API key).
            </p>
            <Button
              variant="secondary"
              size="xs"
              icon={copied === "__preview_json__" ? "check" : "content_copy"}
              onClick={() => copy(JSON.stringify(v1ModelsPreview, null, 2), "__preview_json__")}
            >
              {copied === "__preview_json__" ? "Copied" : "Copy JSON"}
            </Button>
          </div>
          <pre className="p-3 rounded-[10px] bg-bg border border-border-subtle text-xs font-mono text-text-main overflow-auto max-h-[60vh] custom-scrollbar">
            {JSON.stringify(v1ModelsPreview, null, 2)}
          </pre>
        </div>
      </Modal>

      {/* Confirm Modal */}
      {confirmState && (
        <ConfirmModal
          isOpen={true}
          onClose={() => setConfirmState(null)}
          onConfirm={confirmState.onConfirm}
          title={confirmState.title}
          message={confirmState.message}
          confirmText={confirmState.confirmText}
          variant={confirmState.variant}
        />
      )}
    </div>
  );
}
