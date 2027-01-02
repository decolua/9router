"use client";

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, previewKey, keyBlocked, cliKeyFor } from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";
import { buildModelGroups, collectModelValues } from "@/shared/utils/selectableModels";
import {
  PI_CONTEXT_WINDOWS,
  PI_MAX_TOKENS,
  PI_THINKING_LEVELS,
  PI_DEFAULT_THINKING_LEVELS,
  PI_DEFAULT_CAPS,
  PI_CAP_LIMITS,
  formatTokens,
  sanitizeCap,
  capOptions,
  piModelCaps,
  capsFromModelInfo,
  buildPiModelEntry,
  readPiModels,
  piInputHasImage,
} from "@/shared/utils/piModels";

function isPiMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readPiCatalog(url) {
  try {
    const res = await fetch(url, { cache: "no-store" });
    const data = res.ok ? await res.json() : null;
    return isPiMap(data) && !data.error ? data : null;
  } catch {
    return null;
  }
}

function seedPiCaps(live, catalog, saved, id) {
  const info = { ...live, ...catalog };
  const caps = capsFromModelInfo(info);
  if (!saved || !Object.hasOwn(saved, id)) return caps;

  // An incomplete catalog must not reset a saved model when it is re-added.
  if (typeof info.vision !== "boolean" || typeof info.reasoning !== "boolean" ||
      !sanitizeCap(info.contextWindow, null, PI_CAP_LIMITS.contextWindow) ||
      !sanitizeCap(info.maxOutput, null, PI_CAP_LIMITS.maxTokens) ||
      (info.reasoning && !caps.thinkingLevels)) return saved[id];
  return caps;
}

function readableStatus(id, data) {
  if (data?.error || typeof data?.installed !== "boolean") return false;
  if (!data.installed || (id !== "pi" && id !== "crush")) return true;
  if (typeof data.has9Router !== "boolean") return false;
  if (data.config === null) return !data.has9Router;
  const providers = data.config?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return false;
  const router = providers["9router"];
  if (router === undefined) return true;
  return Array.isArray(router?.models) && router.models.every((model) => {
    const id = typeof model === "string" ? model : model?.id;
    return typeof id === "string" && id.trim();
  });
}

export default function GenericCliToolCard({
  tool,
  isExpanded,
  onToggle,
  baseUrl,
  apiKeys,
  activeProviders = [],
  cloudEnabled,
  initialStatus,
  tunnelEnabled,
  tunnelPublicUrl,
  tailscaleEnabled,
  tailscaleUrl,
}) {
  const isPi = tool.id === "pi";
  const guarded = isPi || tool.id === "crush";
  const explicitKey = ["omp", "forge", "smelt", "codewhale"].includes(tool.id);
  const requiresKey = guarded || explicitKey;
  const [status, setStatus] = useState(() => readableStatus(tool.id, initialStatus) ? initialStatus : null);
  const [loadFailed, setLoadFailed] = useState(false);
  const requestId = useRef(0);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [chosenKey, setSelectedApiKey] = useState("");
  const unavailableKey = keyBlocked(chosenKey, apiKeys);
  const [selectedModel, setSelectedModel] = useState(() => {
    const cfg = status?.config;
    return cfg?.model || cfg?.openai?.model || cfg?.providers?.["9router"]?.models?.[0]?.id || "";
  });
  const initialPi = readPiModels(status?.config);
  const [selectedModels, setSelectedModels] = useState(() => initialPi?.ids || []);
  const [modelCaps, setModelCaps] = useState(() => initialPi?.caps || {});
  const catalogReady = useRef(null);
  const [addingModels, setAddingModels] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");

  const targetRevision = useRef(0);
  const target = requiresKey ? (customBaseUrl || `${baseUrl}/v1`) : null;
  useLayoutEffect(() => {
    if (!requiresKey) return;
    setChecking(false);
    setAddingModels(false);
    setSelectedApiKey("");
    setMessage(null);
    return () => {
      targetRevision.current += 1;
      catalogReady.current = null;
    };
  }, [requiresKey, target, tool.id]);

  const endpointUrl = `/api/cli-tools/${tool.id}-settings`;

  const checkStatus = useCallback(async () => {
    const request = ++requestId.current;
    const revision = targetRevision.current;
    const isCurrent = () => request === requestId.current && revision === targetRevision.current;
    setAddingModels(false);
    setChecking(true);
    try {
      const res = await fetch(endpointUrl, { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      if (!isCurrent()) return;
      if (!readableStatus(tool.id, data)) {
        setLoadFailed(true);
        return;
      }
      setLoadFailed(false);
      setStatus(data);
      if (!data.installed) return;
      const cfg = data.config;
      if (isPi) {
        const pi = readPiModels(cfg);
        setSelectedModels(pi?.ids ?? []);
        setModelCaps(pi?.caps ?? {});
      } else {
        const model = cfg?.model || cfg?.openai?.model || cfg?.providers?.["9router"]?.models?.[0]?.id;
        if (model) setSelectedModel((prev) => prev || model);
      }
    } catch {
      if (isCurrent()) setLoadFailed(true);
    } finally {
      if (isCurrent()) setChecking(false);
    }
  }, [endpointUrl, isPi, tool.id]);

  useEffect(() => {
    if (isExpanded && (guarded || !initialStatus)) checkStatus();
    return () => { requestId.current += 1; };
  }, [isExpanded, guarded, initialStatus, checkStatus]);

  const loadPiCatalog = useCallback(() => {
    const pending = readPiCatalog("/api/models").then((data) => {
      if (catalogReady.current !== pending || !Array.isArray(data?.models)) return null;
      const info = Object.create(null);
      for (const model of data.models) {
        const key = model?.routedModel || model?.fullModel;
        if (typeof key !== "string" || !key.trim() || (model.caps != null && !isPiMap(model.caps))) return null;
        info[key] = { ...model.caps, thinking_levels: model.thinking_levels };
      }
      return info;
    });
    catalogReady.current = pending;
    return pending;
  }, []);

  useEffect(() => {
    if (!isPi || !isExpanded) {
      setSelectedModels([]);
      setModelCaps({});
      return;
    }
    loadPiCatalog();
    return () => {
      catalogReady.current = null;
    };
  }, [isPi, isExpanded, loadPiCatalog]);

  const getEffectiveBaseUrl = () => {
    const url = customBaseUrl || `${baseUrl}/v1`;
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const getCurrentBaseUrl = () => {
    if (!status?.config) return "";
    const cfg = status.config;
    if (typeof cfg.baseUrl === "string") return cfg.baseUrl;
    if (typeof cfg.openai?.base_url === "string") return cfg.openai.base_url;
    if (typeof cfg.providers?.["9router"]?.base_url === "string") return cfg.providers["9router"].base_url;
    if (typeof cfg.providers?.["9router"]?.baseUrl === "string") return cfg.providers["9router"].baseUrl;
    return "";
  };

  const currentBaseUrl = getCurrentBaseUrl();
  const selectedApiKey = cliKeyFor(apiKeys, status, getEffectiveBaseUrl(), currentBaseUrl, chosenKey, false);

  const getConfigStatus = () => {
    if (loadFailed || !status?.installed) return null;
    if (!status.has9Router) return "not_configured";
    if (currentBaseUrl && matchKnownEndpoint(currentBaseUrl, { tunnelPublicUrl, tailscaleUrl })) {
      return "configured";
    }
    return "configured";
  };

  const configStatus = getConfigStatus();

  const piModelsLocked = isPi && (checking || applying || restoring);
  const blocked = checking || applying || restoring || (isPi && addingModels) || loadFailed || !status?.installed ||
    (guarded && typeof status.has9Router !== "boolean");
  const needsKey = requiresKey && (!selectedApiKey || selectedApiKey === "sk_9router");
  const cannotApply = blocked || unavailableKey || needsKey || (isPi && !selectedModels.length);
  const canRemove = status?.has9Router === true && (!guarded || !!status.config?.providers?.["9router"]);

  const handleApply = async () => {
    if (cannotApply) return;
    if (keyBlocked(chosenKey, apiKeys)) {
      setSelectedApiKey("");
      return;
    }
    const revision = targetRevision.current;
    setApplying(true);
    setMessage(null);
    try {
      const payload = {
        baseUrl: getEffectiveBaseUrl(),
        ...keyFields(selectedApiKey),
      };

      if (tool.id === "pi") {
        payload.models = selectedModels.map((id) => {
          const entry = buildPiModelEntry(id, modelCaps[id]);
          if (!initialPi || !Object.hasOwn(initialPi.caps, id)) return entry;

          // Only the server knows the original provider values behind the visible levels.
          const saved = buildPiModelEntry(id, initialPi.caps[id]);
          if (entry.reasoning && entry.thinkingLevelMap) {
            const before = initialPi.caps[id].thinkingLevels ?? PI_DEFAULT_THINKING_LEVELS;
            const changes = PI_THINKING_LEVELS.filter((level) =>
              before.includes(level) !== (entry.thinkingLevelMap[level] !== null)
            );
            if (changes.length) {
              entry.thinkingLevelPatch = Object.fromEntries(changes.map((level) => [level, entry.thinkingLevelMap[level]]));
            }
            delete entry.thinkingLevelMap;
          }
          for (const field of ["name", "contextWindow", "maxTokens", "input", "reasoning", "thinkingLevelMap"]) {
            if (JSON.stringify(entry[field]) === JSON.stringify(saved[field])) delete entry[field];
          }
          return entry;
        });
      } else {
        payload.model = selectedModel;
      }

      const res = await fetch(endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (revision !== targetRevision.current) return;
      if (res.status === 405) {
        setMessage({ type: "error", text: "This server does not support saving these settings. Your draft is still here." });
        return;
      }
      const data = res.ok ? await res.json() : null;
      if (revision !== targetRevision.current) return;
      if (data?.success !== true || data.error) {
        setMessage({ type: "error", text: "Could not confirm the save. Your draft is still here." });
        return;
      }
      rememberEndpoint(getEffectiveBaseUrl());
      setMessage({ type: "success", text: "Settings applied successfully!" });
      await checkStatus();
    } catch {
      if (revision !== targetRevision.current) return;
      setMessage({ type: "error", text: "Could not confirm the save. Your draft is still here." });
    } finally {
      setApplying(false);
    }
  };

  const handleRestore = async () => {
    if (blocked || !canRemove) return;
    const revision = targetRevision.current;
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch(endpointUrl, { method: "DELETE" });
      const data = res.ok ? await res.json() : null;
      if (revision !== targetRevision.current) return;
      if (data?.success !== true || data.error) {
        setMessage({ type: "error", text: "Could not confirm removal." });
        return;
      }
      if (isPi) {
        setSelectedModels([]);
        setModelCaps({});
      }
      setSelectedApiKey("");
      setMessage({ type: "success", text: "Settings removed successfully." });
      await checkStatus();
    } catch {
      if (revision !== targetRevision.current) return;
      setMessage({ type: "error", text: "Could not confirm removal." });
    } finally {
      setRestoring(false);
    }
  };

  const requirePiCatalog = async () => {
    const catalog = catalogReady.current ?? loadPiCatalog();
    const info = await catalog;
    if (info) return info;
    if (catalogReady.current === catalog) catalogReady.current = null;
    throw new Error("Incomplete model catalog");
  };

  const loadSingleModel = async ({ value: id, caps }) => {
    const info = await requirePiCatalog();
    return { values: [id], caps: { [id]: seedPiCaps(caps, info[id], initialPi?.caps, id) } };
  };

  // Resolve every model a user can currently route to, using the same rules as the
  // model picker (shared builder). Walking the static registry alone missed
  // anything the picker knows from other sources: no-auth free providers never own
  // a connection row (OpenCode Free), models registered through /api/models/custom
  // live outside PROVIDER_MODELS, user aliases and live per-account catalogs are
  // runtime data, and disabled models must not be re-added.
  const loadActiveModelValues = async () => {
    const [providersData, aliasData, customData, disabledData, modelInfo] = await Promise.all([
      readPiCatalog("/api/providers?include=models"),
      readPiCatalog("/api/models/alias"),
      readPiCatalog("/api/models/custom"),
      readPiCatalog("/api/models/disabled"),
      requirePiCatalog(),
    ]);

    if (!Array.isArray(providersData?.connections) ||
        !providersData.connections.every(isPiMap) || !isPiMap(aliasData?.aliases) ||
        !Array.isArray(customData?.models) || !customData.models.every(isPiMap) ||
        !isPiMap(disabledData?.disabled) || !Object.values(disabledData.disabled).every(Array.isArray) ||
        (providersData.liveModels !== undefined && (!isPiMap(providersData.liveModels) ||
          !Object.values(providersData.liveModels).every(Array.isArray)))) {
      throw new Error("Incomplete model catalog");
    }
    const allConnections = providersData.connections;
    const groups = buildModelGroups({
      connections: allConnections.filter((conn) => conn.isActive !== false),
      allConnections,
      modelAliases: aliasData.aliases,
      customModels: customData.models,
      disabledModels: disabledData.disabled,
      liveModels: providersData.liveModels,
    });

    // Seeds for every model being added: the picker's own row when it carries
    // capability fields (live catalogs), otherwise the /api/models entry. Doing it
    // here keeps "Add All" and "Add Model" from disagreeing about the same model.
    const caps = Object.create(null);
    for (const group of Object.values(groups)) {
      for (const model of group.models) {
        if (!model?.value) continue;
        caps[model.value] = seedPiCaps(model.caps, modelInfo[model.value], initialPi?.caps, model.value);
      }
    }

    return { values: collectModelValues(groups), caps };
  };

  const addPiModels = async (model) => {
    if (piModelsLocked || addingModels) return;
    const request = requestId.current;
    const revision = targetRevision.current;
    const isCurrent = () => request === requestId.current && revision === targetRevision.current;
    setAddingModels(true);
    setMessage(null);
    try {
      const { values: allModels, caps } = await (model ? loadSingleModel(model) : loadActiveModelValues());
      if (!isCurrent()) return;
      if (allModels.length === 0) {
        setMessage({ type: "error", text: "No active models found to add." });
        return;
      }
      setSelectedModels((prev) => Array.from(new Set([...prev, ...allModels])));
      setModelCaps((prev) => {
        const next = Object.assign(Object.create(null), prev);
        allModels.forEach((id) => { next[id] ||= caps[id] || capsFromModelInfo(); });
        return next;
      });
    } catch {
      if (!isCurrent()) return;
      const action = model ? "Add Model" : "Add All Active Models";
      setMessage({ type: "error", text: `Could not load active models. Your draft is unchanged. Click ${action} to retry.` });
    } finally {
      if (isCurrent()) setAddingModels(false);
    }
  };

  const handleSelectModel = (model) => {
    setModalOpen(false);
    if (!isPi) {
      setSelectedModel(model.value);
      return;
    }
    if (selectedModels.includes(model.value) && Object.hasOwn(modelCaps, model.value)) return;
    return addPiModels(model);
  };

  const handleRemoveModel = (modelToRemove) => {
    if (piModelsLocked || addingModels) return;
    setSelectedModels((prev) => prev.filter((m) => m !== modelToRemove));
    setModelCaps((prev) => {
      const next = { ...prev };
      delete next[modelToRemove];
      return next;
    });
  };

  const setModelCap = (modelId, key, value) => {
    setModelCaps((prev) => ({
      ...prev,
      [modelId]: {
        ...PI_DEFAULT_CAPS,
        ...prev[modelId],
        [key]: sanitizeCap(value, PI_DEFAULT_CAPS[key], PI_CAP_LIMITS[key]),
      },
    }));
  };

  const setModelInput = (modelId, mode) => {
    setModelCaps((prev) => ({
      ...prev,
      [modelId]: { ...piModelCaps(prev[modelId]), input: mode === "text+image" ? ["text", "image"] : ["text"] },
    }));
  };

  const setModelReasoning = (modelId, enabled) => {
    setModelCaps((prev) => ({ ...prev, [modelId]: { ...piModelCaps(prev[modelId]), reasoning: enabled } }));
  };

  // Keep at least one supported level: a model with every level nulled leaves Pi no
  // thinking state it can select.
  const toggleThinkingLevel = (modelId, level) => {
    setModelCaps((prev) => {
      const caps = piModelCaps(prev[modelId]);
      const supported = caps.thinkingLevels ?? PI_DEFAULT_THINKING_LEVELS;
      const enabled = supported.includes(level);
      const next = enabled ? supported.filter((l) => l !== level) : [...supported, level];
      if (next.length === 0) return prev;
      return { ...prev, [modelId]: { ...caps, thinkingLevels: PI_THINKING_LEVELS.filter((l) => next.includes(l)) } };
    });
  };

  const getInstallCommand = () => {
    switch (tool.id) {
      case "pi":
        return "curl -fsSL https://pi.dev/install.sh | sh  # or: npm install -g --ignore-scripts @earendil-works/pi-coding-agent";
      case "omp":
        return "npm install -g oh-my-pi";
      case "crush":
        return "brew install charmbracelet/tap/crush  # or go install github.com/charmbracelet/crush@latest";
      case "forge":
        return "cargo install forgecode";
      case "smelt":
        return "cargo install smelt";
      case "codewhale":
        return "cargo install codewhale";
      default:
        return `npm install -g ${tool.id}`;
    }
  };

  const getManualConfigContent = () => {
    const effectiveUrl = getEffectiveBaseUrl();
    const key = previewKey(selectedApiKey) || "sk_9router";
    const mod = selectedModel || "provider/model-id";

    switch (tool.id) {
      case "pi": {
        const modelsList = selectedModels;
        return [
          {
            filename: "~/.pi/agent/models.json",
            content: JSON.stringify(
              {
                providers: {
                  "9router": {
                    baseUrl: effectiveUrl,
                    apiKey: key,
                    api: "openai-completions",
                    models: modelsList.map((id) => buildPiModelEntry(id, modelCaps[id])),
                  },
                },
              },
              null,
              2
            ),
          },
        ];
      }
      case "omp":
        return [
          {
            filename: "~/.omp/agent/models.yml",
            content: `providers:\n  9router:\n    baseUrl: ${effectiveUrl}\n    apiKey: ${key}\n    api: openai-completions\n    authHeader: true\n    disableStrictTools: true\n    discovery:\n      type: proxy`,
          },
        ];
      case "crush":
        return [
          {
            filename: "~/.config/crush/crush.json",
            content: JSON.stringify(
              {
                providers: {
                  "9router": {
                    type: "openai-compat",
                    base_url: effectiveUrl,
                    api_key: key,
                    models: [{ id: mod, name: mod, context_window: 128000 }],
                  },
                },
              },
              null,
              2
            ),
          },
        ];
      case "forge":
        return [
          {
            filename: "~/.forge/config.toml",
            content: `# Forge config — managed by 9Router\n\n[openai]\napi_key = "${key}"\nbase_url = "${effectiveUrl}"\nmodel = "${mod}"`,
          },
        ];
      case "smelt":
        return [
          {
            filename: "~/.smelt/config.json",
            content: JSON.stringify({ baseUrl: effectiveUrl, apiKey: key, model: mod, _managedBy: "9router" }, null, 2),
          },
        ];
      case "codewhale":
        return [
          {
            filename: "~/.codewhale/config.toml",
            content: `# CodeWhale config — managed by 9Router\n\n[openai]\nbase_url = "${effectiveUrl}"\napi_key = "${key}"\nmodel = "${mod}"`,
          },
        ];
      default:
        return [];
    }
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      {/* Header clickable */}
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            {tool.image ? (
              <Image
                src={tool.image}
                alt={tool.name}
                width={32}
                height={32}
                className="size-8 object-contain rounded-lg"
                sizes="32px"
                onError={(e) => { e.target.style.display = "none"; }}
                loading="lazy"
                decoding="async"
              />
            ) : tool.icon ? (
              <span className="material-symbols-outlined text-[28px]" style={{ color: tool.color }}>
                {tool.icon}
              </span>
            ) : (
              <span className="material-symbols-outlined text-[28px] text-primary">terminal</span>
            )}
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "configured" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-green-500/10 text-green-600 dark:text-green-400 rounded-full">
                  Connected
                </span>
              )}
              {configStatus === "not_configured" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">
                  Not configured
                </span>
              )}
              {configStatus === "other" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full">
                  Other
                </span>
              )}
            </div>
            <p className="text-xs text-text-muted truncate">{tool.description}</p>
          </div>
        </div>
        <span className={`material-symbols-outlined text-text-muted text-[20px] transition-transform ${isExpanded ? "rotate-180" : ""}`}>
          expand_more
        </span>
      </div>

      {isExpanded && (
        <div className="mt-4 pt-4 border-t border-border flex flex-col gap-4">
          {checking && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking {tool.name}...</span>
            </div>
          )}

          {!checking && (loadFailed || (guarded && !status)) && (
            <div role="alert" className="flex items-center gap-2 text-sm text-red-500">
              Could not verify settings. Reload before making changes.
              <Button variant="outline" size="sm" onClick={checkStatus}>Retry</Button>
            </div>
          )}
          {!checking && !loadFailed && status && !status.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">{tool.name} not detected locally</p>
                    <p className="text-sm text-text-muted">Manual configuration is still available if 9router is deployed on a remote server.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 pl-9">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setShowManualConfigModal(true)}
                    className="!bg-yellow-500/20 !border-yellow-500/40 !text-yellow-700 dark:!text-yellow-300 hover:!bg-yellow-500/30"
                  >
                    <span className="material-symbols-outlined text-[18px] mr-1">content_copy</span>
                    Manual Config
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setShowInstallGuide(!showInstallGuide)}>
                    <span className="material-symbols-outlined text-[18px] mr-1">{showInstallGuide ? "expand_less" : "help"}</span>
                    {showInstallGuide ? "Hide" : "How to Install"}
                  </Button>
                </div>
              </div>
              {showInstallGuide && (
                <div className="p-4 bg-surface border border-border rounded-lg">
                  <h4 className="font-medium mb-3">Installation Guide</h4>
                  <div className="space-y-3 text-sm">
                    <div>
                      <p className="text-text-muted mb-1">Install command:</p>
                      <code className="block px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs">{getInstallCommand()}</code>
                    </div>
                    {tool.docsUrl && (
                      <p className="text-xs text-text-muted">
                        Docs: <a href={tool.docsUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">{tool.docsUrl}</a>
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {!checking && !loadFailed && status?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {/* Endpoint (selector) */}
                <fieldset
                  disabled={explicitKey && (applying || restoring)}
                  className="grid min-w-0 grid-cols-1 gap-1.5 disabled:opacity-60 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2"
                >
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || getEffectiveBaseUrl()}
                    onChange={setCustomBaseUrl}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={explicitKey && (customBaseUrl || applying || restoring) ? "" : currentBaseUrl}
                  />
                </fieldset>

                {/* Current configured */}
                {currentBaseUrl ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                      {currentBaseUrl}
                    </span>
                  </div>
                ) : null}

                {needsKey && <p className="text-xs text-text-muted">Select an API key for this endpoint before applying settings.</p>}
                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect key={target} value={selectedApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                {/* Models selector cho Pi (multi-models) */}
                {tool.id === "pi" && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Models</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <fieldset disabled={piModelsLocked} className="min-w-0 flex-1 flex flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 min-h-9 px-3 py-1.5 lg-inset rounded-[18px]">
                        {selectedModels.length === 0 ? (
                          <span className="text-xs text-text-muted italic">No models selected. Add models to use in Pi.</span>
                        ) : (
                          selectedModels.map((modelId) => {
                            const caps = piModelCaps(modelCaps[modelId]);
                            return (
                              <div
                                key={modelId}
                                className="flex w-full flex-wrap items-center gap-1.5 rounded-[14px] lg-inset px-3 py-1.5 text-xs text-text-main"
                              >
                                <span className="min-w-0 flex-1 basis-40 truncate">{modelId}</span>
                                <select
                                  value={caps.contextWindow}
                                  onChange={(e) => setModelCap(modelId, "contextWindow", e.target.value)}
                                  title="Context window"
                                  className="lg-select-compact shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-primary/50"
                                >
                                  {capOptions(PI_CONTEXT_WINDOWS, caps.contextWindow).map((n) => (
                                    <option key={n} value={n}>{formatTokens(n)} ctx</option>
                                  ))}
                                </select>
                                <select
                                  value={caps.maxTokens}
                                  onChange={(e) => setModelCap(modelId, "maxTokens", e.target.value)}
                                  title="Max output tokens"
                                  className="lg-select-compact rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-primary/50"
                                >
                                  {capOptions(PI_MAX_TOKENS, caps.maxTokens).map((n) => (
                                    <option key={n} value={n}>{formatTokens(n)} out</option>
                                  ))}
                                </select>
                                <select
                                  value={piInputHasImage(caps) ? "text+image" : "text"}
                                  onChange={(e) => setModelInput(modelId, e.target.value)}
                                  title="Model input"
                                  className="lg-select-compact rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-primary/50"
                                >
                                  <option value="text">Text</option>
                                  <option value="text+image">Text+Vision</option>
                                </select>
                                <select
                                  value={caps.reasoning ? "on" : "off"}
                                  onChange={(e) => setModelReasoning(modelId, e.target.value === "on")}
                                  title="Thinking support"
                                  className="lg-select-compact rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-primary/50"
                                >
                                  <option value="off">No thinking</option>
                                  <option value="on">Thinking</option>
                                </select>
                                <button
                                  type="button"
                                  disabled={addingModels}
                                  onClick={() => handleRemoveModel(modelId)}
                                  className="text-text-muted hover:text-red-500 rounded p-0.5"
                                >
                                  <span className="material-symbols-outlined text-[12px]">close</span>
                                </button>
                                {caps.reasoning && (
                                  <span className="flex w-full flex-wrap items-center gap-1 border-t border-border/60 pt-1">
                                    <span className="text-[10px] text-text-muted">Levels</span>
                                    {PI_THINKING_LEVELS.map((level) => {
                                      const enabled = (caps.thinkingLevels ?? PI_DEFAULT_THINKING_LEVELS).includes(level);
                                      return (
                                        <button
                                          key={level}
                                          type="button"
                                          onClick={() => toggleThinkingLevel(modelId, level)}
                                          title={enabled ? `${level}: supported` : `${level}: unsupported`}
                                          className={`rounded border px-1 py-0.5 text-[10px] ${
                                            enabled ? "border-brand-500 text-primary" : "border-border text-text-muted hover:text-text-main"
                                          }`}
                                        >
                                          {level}
                                        </button>
                                      );
                                    })}
                                  </span>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => setModalOpen(true)}
                          disabled={addingModels || !activeProviders?.length}
                        >
                          <span className="material-symbols-outlined text-[14px] mr-1">add</span>
                          Add Model
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => addPiModels()}
                          disabled={addingModels}
                          className="text-xs text-primary hover:text-primary-hover"
                        >
                          {addingModels ? "Adding..." : "+ Add All Active Models"}
                        </Button>
                        {selectedModels.length > 0 && (
                          <button
                            type="button"
                            disabled={addingModels}
                            onClick={() => {
                              setSelectedModels([]);
                              setModelCaps({});
                            }}
                            className="text-xs text-text-muted hover:text-red-500 ml-auto"
                          >
                            Clear all
                          </button>
                        )}
                      </div>
                    </fieldset>
                  </div>
                )}

                {/* Model (one model for other tools except omp) */}
                {tool.id !== "omp" && tool.id !== "pi" && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Model</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="relative w-full min-w-0">
                      <input
                        type="text"
                        value={selectedModel}
                        onChange={(e) => setSelectedModel(e.target.value)}
                        placeholder="provider/model-id"
                        className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                      />
                      {selectedModel && (
                        <button
                          onClick={() => setSelectedModel("")}
                          className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
                          title="Clear"
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                        </button>
                      )}
                    </div>
                    <button
                      onClick={() => setModalOpen(true)}
                      disabled={!activeProviders?.length}
                      className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${
                        activeProviders?.length
                          ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer"
                          : "opacity-50 cursor-not-allowed border-border"
                      }`}
                    >
                      Select Model
                    </button>
                  </div>
                )}
              </div>

              {/* Messages */}
              {message && (
                <div
                  className={`p-3 rounded-lg text-sm ${
                    message.type === "success"
                      ? "bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20"
                      : "bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20"
                  }`}
                >
                  {message.text}
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <div className="flex items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleApply}
                    disabled={cannotApply}
                  >
                    {applying ? "Applying..." : "Apply Settings"}
                  </Button>
                  {canRemove && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRestore}
                      disabled={blocked}
                      className="text-red-500 hover:text-red-600 hover:border-red-500/50"
                    >
                      {restoring ? "Removing..." : "Remove from Tool"}
                    </Button>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowManualConfigModal(true)}
                >
                  <span className="material-symbols-outlined text-[18px] mr-1">code</span>
                  Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      <ModelSelectModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onSelect={handleSelectModel}
        activeProviders={activeProviders}
      />

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title={`${tool.name} Configuration`}
        configs={getManualConfigContent()}
      />
    </Card>
  );
}

function managedError(data) {
  return typeof data?.error === "string" ? data.error : data?.error?.message;
}

export function ManagedCliToolCard({ tool, apiKeys, activeProviders, ...endpoints }) {
  const cursor = tool.id === "cursor-cli";
  const harness = tool.id === "deepseek-harness";
  const desktop = tool.id === "antigravity-desktop";
  const path = harness || desktop ? `/api/cli-tools/${tool.id}-settings` : `/api/cli-tools/managed/${tool.id}`;
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [models, setModels] = useState([]);
  const [primary, setPrimary] = useState("");
  const [open, setOpen] = useState(false);
  const [aliases, setAliases] = useState({});
  const request = useRef(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const res = await fetch(path, { cache: "no-store", redirect: "error", signal: controller.signal });
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok || typeof data?.installed !== "boolean" || (!desktop && (typeof data.revision !== "string" || !Array.isArray(data.config?.models))) ||
        (desktop && data.installed && (!Array.isArray(data.models) || !data.models.every(id => typeof id === "string") || !(data.revision === null || typeof data.revision === "string")))) {
        throw new Error(managedError(data) || "Open the dashboard on the computer running this tool.");
      }
      const savedPath = !desktop && data.privatePath && data.has9Router;
      setUrl(desktop ? data.endpoint || "" : savedPath ? null : data.privatePath ? "" : data.baseUrl || "");
      setKey(data.configuredKey?.id && (desktop || data.has9Router) ? { apiKeyId: data.configuredKey.id } : "");
      setModels(desktop ? (data.models || []).map(id => ({ id })) : data.config.models.map(({ id, ...caps }) => ({ id, caps })));
      setPrimary(desktop ? "" : data.config.model || data.config.models[0]?.id || "");
      setState(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      setState(null);
      setFailed(true);
      setMessage(err.message || "Cannot read settings.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [path, desktop]);

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  const changeUrl = useCallback((value) => {
    setUrl(value);
    setKey("");
  }, []);
  const keepEndpoint = url === null && state?.privatePath && state.has9Router;
  const displayUrl = keepEndpoint ? `Saved endpoint · ${state.baseUrl || ""}/…` : url;
  const keeping = !key && state?.has9Router && !!state.configuredKey && !state.configuredKey.id &&
    (keepEndpoint || (!state.privatePath && state.baseUrl === url));
  const overLimit = desktop && models.length > tool.maxModels;
  const desktopReady = desktop && state?.profile && !state.mitm && !state.problem && models.length > 0 && !overLimit &&
    (key?.apiKeyId ? !keyBlocked(key, apiKeys) : !state?.requiresKey && !state?.configuredKey);
  const canApply = state?.installed && (desktop ? desktopReady : cursor || ((keepEndpoint || url) && primary && models.some(m => m.id === primary) &&
    (tool.nativeKey || keeping || (key && !keyBlocked(key, apiKeys)))));
  const update = async (restore) => {
    if (busy || !state || !(restore ? state.canRestore : canApply)) return;
    const payload = { revision: state.revision };
    if (desktop) {
      const note = restore
        ? state.legacyEndpoint ? "Disable the manual Desktop endpoint and remove its private key?" : `Remove the 9Router startup block from ${state.profile} and its private Desktop key?`
        : `Configure Antigravity in ${state.profile}? Google requests will pass through local 9Router to Google. Only selected custom models use your 9Router connection.${state.legacyEndpoint ? " This replaces your manual Desktop key." : ""}`;
      if (!window.confirm(note)) return;
      if (!restore) Object.assign(payload, { profile: state.profile, models: models.map(m => m.id), keyId: key?.apiKeyId || null });
    } else if (!restore && !cursor) {
      Object.assign(payload, keepEndpoint ? { keepEndpoint: true } : { baseUrl: url }, { models, defaultModel: primary });
      if (!tool.nativeKey && !keeping) Object.assign(payload, keyFields(key));
    }
    setMessage("");
    setBusy(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const res = await fetch(path, {
        method: restore ? "DELETE" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), redirect: "error", signal: controller.signal,
      });
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok || (desktop ? data.canRestore !== !restore || (!restore && !data.has9Router) : data.success !== true)) {
        throw new Error(managedError(data) || data?.problem || "Could not confirm settings. Refresh before retrying.");
      }
      setFailed(false);
      setMessage(desktop ? (restore ? "Settings restored. Quit and reopen Antigravity." : "Quit and reopen Antigravity, then select a 9Router model in the model picker.") : data.message);
      await load();
    } catch (err) {
      if (controller.signal.aborted) return;
      setFailed(true);
      setMessage(err.message || "Could not confirm settings.");
      setBusy(false);
    }
  };
  const chooseModels = async () => {
    if (!desktop) return setOpen(true);
    const controller = new AbortController();
    request.current = controller;
    setMessage("");
    setBusy(true);
    try {
      const res = await fetch("/api/models/alias", { cache: "no-store", redirect: "error", signal: controller.signal });
      if (!res.ok) throw new Error("Could not load model aliases.");
      const data = await res.json();
      if (controller.signal.aborted) return;
      setAliases(data.aliases || {});
      setOpen(true);
    } catch (error) {
      if (controller.signal.aborted) return;
      setFailed(true);
      setMessage("Could not load model aliases. Try again.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const addModels = items => setModels(current => {
    const ids = new Set([...current.map(m => m.id), ...items.map(m => m.value).filter(Boolean)]);
    return Array.from(ids, id => ({ id }));
  });
  const removeModels = items => {
    const ids = new Set(items.map(m => m.value));
    setModels(current => current.filter(m => !ids.has(m.id)));
  };
  const add = (item) => {
    const id = item.value || item.name;
    if (!id || models.some(m => m.id === id)) return;
    setModels(previous => previous.some(m => m.id === id) || previous.length >= tool.maxModels ? previous : tool.singleModel ? [{ id }] : [...previous, { id }]);
    if (tool.singleModel || !primary) setPrimary(id);
  };
  const remove = id => {
    const next = models.filter(m => m.id !== id);
    setModels(next);
    if (primary === id) setPrimary(next[0]?.id || "");
  };
  return (
    <Card className="flex flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{busy ? "Checking settings…" : !state ? "Settings unavailable" : state.has9Router ? "Connected" : state.legacyEndpoint ? "Manual endpoint" : !state.installed ? "Not installed" : state.canRestore ? "Needs attention" : "Not configured"}</span>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { setMessage(""); load(); }}>Refresh</Button>
      </div>
      {message && <p role={failed ? "alert" : "status"} className={failed ? "text-red-500" : "text-green-600"}>{message}</p>}
      {state?.problem && <p role="alert" className="text-warning">{state.problem}</p>}
      {state?.mitm && <p role="alert" className="text-warning">Turn off Antigravity DNS in MITM Tools before applying.</p>}
      {state && !state.installed && !state.problem && <div className="flex flex-col gap-2">
        <span>Install or start {tool.name} on this computer, then refresh.</span>
        {tool.installCommand && <code className="break-all">{tool.installCommand}</code>}
        {tool.nodeRequirement && <span>{tool.nodeRequirement}</span>}
        {tool.docsUrl && <a className="text-primary" href={tool.docsUrl} target="_blank" rel="noopener noreferrer">Installation guide</a>}
      </div>}
      {state?.installed && !cursor && <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        <span className="text-xs font-medium text-text-muted">Endpoint</span>
        {desktop ? <>
          <code className="break-all text-xs">{state.endpoint}</code>
          {state.profile && !state.problem && <p className="text-xs text-text-muted">Apply adds a reversible startup block to <strong>{state.profile}</strong>. Google requests pass through local 9Router to Google. Only selected custom models use your 9Router connection. No DNS or certificate changes.</p>}
          {state.legacyEndpoint && <p className="text-xs text-warning">Apply replaces the manual Desktop key. Restore removes the manual endpoint without changing your login profile.</p>}
          <label className="flex flex-col gap-1 text-xs">9Router API key
            <select className="rounded-lg border border-border bg-surface p-2" value={key?.apiKeyId || ""} onChange={e => setKey(e.target.value ? { apiKeyId: e.target.value } : "")}>
              <option value="">{state.requiresKey || state.configuredKey ? "Select an active key" : "No key required"}</option>
              {key?.apiKeyId && !apiKeys.some(item => item.id === key.apiKeyId) && <option value={key.apiKeyId} disabled>Key unavailable</option>}
              {apiKeys.map(item => <option key={item.id} value={item.id} disabled={keyBlocked({ apiKeyId: item.id }, apiKeys)}>{item.name || item.id}</option>)}
            </select>
          </label>
          {keyBlocked(key, apiKeys) && <p role="alert" className="text-xs text-warning">Select an active 9Router key.</p>}
        </> : <BaseUrlSelect {...endpoints} value={displayUrl} onChange={changeUrl} />}
        {keepEndpoint && <p className="text-xs text-text-muted">The full saved path stays on this computer. Select a new endpoint to change it.</p>}
        {!desktop && !tool.nativeKey && <>
          <span className="text-xs font-medium text-text-muted">API key {keeping && "· Current key will be kept"}</span>
          <ApiKeySelect key={url} value={key} onChange={setKey} apiKeys={apiKeys} />
        </>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-muted">{desktop ? `${models.length} / ${tool.maxModels} models and combos` : tool.singleModel ? "Default model" : "Models · select a default"}</span>
          <Button variant="outline" size="sm" onClick={chooseModels}>{tool.singleModel ? "Select model" : "Add model or combo"}</Button>
        </div>
        {overLimit && <p role="alert" className="text-xs text-red-500">Choose at most {tool.maxModels} models and combos. Remove some to continue.</p>}
        {models.map(({ id }) => <div key={id} className="flex min-w-0 items-center gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-2">{!desktop && <input type="radio" name={`${tool.id}-default`} checked={primary === id} onChange={() => setPrimary(id)} />}<span className="break-all font-mono text-xs">{id}</span></label>
          <button type="button" className="text-xs text-text-muted hover:text-red-500" aria-label={`Remove ${id}`} onClick={() => remove(id)}>Remove</button>
        </div>)}
      </fieldset>}
      {tool.setupNote && <p className="text-xs text-text-muted">{tool.setupNote}</p>}
      {harness && <p className="text-xs text-text-muted">Applies to both Web and Headless profiles.</p>}
      {state?.command && <code className="break-all rounded-lg bg-surface-2 p-3 text-xs">{state.command}</code>}
      {state && <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !canApply} onClick={() => update(false)}>{desktop ? "Apply" : "Apply settings"}</Button>
        {state.canRestore && <Button variant="outline" size="sm" disabled={busy} onClick={() => update(true)}>{desktop ? "Restore" : "Restore original settings"}</Button>}
      </div>}
      {open && <ModelSelectModal isOpen onClose={() => setOpen(false)} activeProviders={activeProviders} addedModelValues={models.map(m => m.id)}
        {...(desktop ? {
          title: "Add models and combos", modelAliases: aliases, closeOnSelect: false,
          onSelect: model => addModels([model]), onDeselect: model => removeModels([model]),
          onSelectBatch: addModels, onDeselectBatch: removeModels,
        } : { onSelect: add, selectedModel: primary })} />}
    </Card>
  );
}
