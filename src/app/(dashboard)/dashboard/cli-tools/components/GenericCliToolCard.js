"use client";

import { useState, useEffect } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "next/image";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { useCliApiKey } from "./ApiKeySelect";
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

function readSelectedModels(config, managed) {
  if (!managed) return readPiModels(config);
  const models = config?.models || [];
  return {
    ids: models.map(model => model.id),
    caps: Object.fromEntries(models.map(({ id, ...caps }) => [id, caps])),
  };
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
  const [status, setStatus] = useState(() => initialStatus || null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const managed = tool.managedSettings || tool.id === "deepseek-harness";
  const cursorCli = tool.id === "cursor-cli";
  const multiModel = tool.id === "pi" || (managed && !cursorCli);
  const config = status?.config;
  const provider = config?.providers?.["9router"];
  const configuredKey = managed ? status?.configuredKey : {
    omp: status?.configuredKey,
    pi: provider?.apiKey,
    crush: provider?.api_key,
    forge: config?.openai?.api_key,
    codewhale: config?.openai?.api_key,
    smelt: config?.apiKey,
  }[tool.id];
  const availableKeys = managed ? apiKeys.filter(key => key.isActive !== false && !key.limitStatus?.expired && !key.limitStatus?.blocked) : apiKeys;
  const { picker, keyToUse, manualKey, resetKey } = useCliApiKey(availableKeys, configuredKey, cloudEnabled);
  const [selectedModel, setSelectedModel] = useState(() => {
    const cfg = initialStatus?.config;
    return cfg?.model || cfg?.openai?.model || cfg?.providers?.["9router"]?.models?.[0]?.id || "";
  });
  const initialPi = readSelectedModels(initialStatus?.config, managed);
  const [selectedModels, setSelectedModels] = useState(() => initialPi?.ids || []);
  const [modelCaps, setModelCaps] = useState(() => initialPi?.caps || {});
  const [modelInfo, setModelInfo] = useState({});
  const [addingAll, setAddingAll] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [aliases, setAliases] = useState({});
  const defaultModel = selectedModels.includes(selectedModel) ? selectedModel : selectedModels[0];
  const busy = applying || restoring || checking || addingAll;

  const endpointUrl = tool.managedSettings ? `/api/cli-tools/managed/${tool.id}` : `/api/cli-tools/${tool.id}-settings`;

  useEffect(() => {
    let active = true;
    if (isExpanded && !initialStatus) {
      fetch(endpointUrl)
        .then((res) => res.json())
        .then((data) => {
          if (active) {
            setStatus(data);
            const cfg = data?.config;
            if (multiModel) {
              if (managed) setSelectedModel(cfg?.model || "");
              const pi = readSelectedModels(cfg, managed);
              if (pi) {
                setSelectedModels(pi.ids);
                setModelCaps(pi.caps);
              }
            } else {
              const mod = cfg?.model || cfg?.openai?.model || cfg?.providers?.["9router"]?.models?.[0]?.id;
              if (mod) setSelectedModel((prev) => prev || mod);
            }
          }
        })
        .catch((error) => {
          if (active) setStatus({ installed: false, error: error.message });
        });
    }
    return () => {
      active = false;
    };
  }, [isExpanded, initialStatus, endpointUrl, multiModel, managed]);

  // Model capability metadata from the picker's own endpoint, keyed by the routed
  // model value this card stores. Adding a model then starts from the catalog's
  // vision / reasoning / context values instead of hardcoded defaults.
  useEffect(() => {
    if (!multiModel || !isExpanded) return;
    let active = true;
    fetch("/api/models", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        const info = {};
        for (const model of data?.models || []) {
          const key = model.routedModel || model.fullModel;
          if (key) info[key] = { ...(model.caps || {}), thinking_levels: model.thinking_levels };
        }
        setModelInfo(info);
      })
      .catch(error => {
        if (active && managed) console.warn("Using local model capabilities:", error.name);
      });
    return () => {
      active = false;
    };
  }, [multiModel, managed, isExpanded]);

  useEffect(() => {
    if (!managed || !modalOpen) return;
    const controller = new AbortController();
    fetch("/api/models/alias", { cache: "no-store", signal: controller.signal })
      .then(res => res.ok ? res.json() : Promise.reject(new Error("Could not load model aliases.")))
      .then(data => setAliases(data.aliases || {}))
      .catch(error => { if (!controller.signal.aborted) setMessage({ type: "error", text: error.message }); });
    return () => controller.abort();
  }, [managed, modalOpen]);

  const checkStatus = async () => {
    setChecking(true);
    try {
      const res = await fetch(endpointUrl);
      const data = await res.json();
      setStatus(data);
      const cfg = data?.config;
      if (multiModel) {
        if (managed) {
          setSelectedModel(cfg?.model || "");
          setCustomBaseUrl(data.baseUrl || "");
          resetKey();
        }
        const pi = readSelectedModels(cfg, managed);
        if (pi) {
          setSelectedModels(pi.ids);
          setModelCaps(pi.caps);
        }
      } else {
        const mod = cfg?.model || cfg?.openai?.model || cfg?.providers?.["9router"]?.models?.[0]?.id;
        if (mod && !selectedModel) setSelectedModel(mod);
      }
    } catch (error) {
      setStatus({ installed: false, error: error.message });
    } finally {
      setChecking(false);
    }
  };

  const getEffectiveBaseUrl = () => {
    const url = customBaseUrl || `${baseUrl}/v1`;
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const getCurrentBaseUrl = () => {
    if (status?.baseUrl) return status.baseUrl;
    if (!status?.config) return "";
    const cfg = status.config;
    if (typeof cfg.baseUrl === "string") return cfg.baseUrl;
    if (typeof cfg.openai?.base_url === "string") return cfg.openai.base_url;
    if (typeof cfg.providers?.["9router"]?.base_url === "string") return cfg.providers["9router"].base_url;
    if (typeof cfg.providers?.["9router"]?.baseUrl === "string") return cfg.providers["9router"].baseUrl;
    return "";
  };

  const currentBaseUrl = getCurrentBaseUrl();

  const getConfigStatus = () => {
    if (!status?.installed) return null;
    if (!status.has9Router) return "not_configured";
    if (currentBaseUrl && matchKnownEndpoint(currentBaseUrl, { tunnelPublicUrl, tailscaleUrl })) {
      return "configured";
    }
    return "configured";
  };

  const configStatus = getConfigStatus();

  const handleApply = async () => {
    setApplying(true);
    setMessage(null);
    try {
      const payload = {
        baseUrl: getEffectiveBaseUrl(),
        ...(tool.nativeKey ? {} : { apiKey: keyToUse }),
      };

      if (managed) {
        payload.revision = status.revision;
        if (!cursorCli) {
          payload.defaultModel = defaultModel;
          payload.models = selectedModels.map(id => ({ id, caps: modelInfo[id] || modelCaps[id] }));
        } else {
          delete payload.baseUrl;
        }
      } else if (tool.id === "pi") {
        payload.models = (selectedModels.length > 0 ? selectedModels : ["provider/model-id"]).map((id) =>
          buildPiModelEntry(id, modelCaps[id])
        );
      } else {
        payload.model = selectedModel;
      }

      const res = await fetch(endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok) {
        if (!cursorCli) rememberEndpoint(getEffectiveBaseUrl(), managed ? { tunnelPublicUrl, tailscaleUrl } : undefined);
        setMessage({ type: "success", text: data.message || "Settings applied successfully!" });
        await checkStatus();
      } else {
        setMessage({ type: "error", text: data.error?.message || "Failed to apply settings." });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplying(false);
    }
  };

  const handleRestore = async () => {
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch(endpointUrl, {
        method: "DELETE",
        ...(managed && { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: status.revision }) }),
      });
      const data = await res.json();
      if (res.ok) {
        resetKey();
        setMessage({ type: "success", text: data.message || "Settings removed successfully." });
        await checkStatus();
      } else {
        setMessage({ type: "error", text: data.error?.message || "Failed to reset settings." });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setRestoring(false);
    }
  };

  const addManagedModels = (items) => {
    if (tool.singleModel) {
      setSelectedModels([items[0].value]);
      setSelectedModel(items[0].value);
      setModalOpen(false);
    } else {
      setSelectedModels(prev => [...new Set([...prev, ...items.map(item => item.value)])]);
    }
    setModelCaps(prev => {
      const next = { ...prev };
      for (const item of items) if (item.caps) next[item.value] = item.caps;
      return next;
    });
  };

  const removeManagedModels = (items) => {
    const removed = new Set(items.map(item => item.value));
    setSelectedModels(prev => prev.filter(id => !removed.has(id)));
    setSelectedModel(prev => removed.has(prev) ? "" : prev);
  };

  const handleSelectModel = (model) => {
    if (managed) return addManagedModels([model]);
    if (tool.id === "pi") {
      if (!selectedModels.includes(model.value)) {
        setSelectedModels((prev) => [...prev, model.value]);
        // /api/models knows nothing about live-catalog-only models (commandcode,
        // cursor…), so the picker hands over the caps its rows carry.
        const info = { ...model.caps, ...modelInfo[model.value] };
        setModelCaps((prev) => ({ ...prev, [model.value]: prev[model.value] || capsFromModelInfo(info) }));
      }
    } else {
      setSelectedModel(model.value);
    }
    setModalOpen(false);
  };

  // Resolve every model a user can currently route to, using the same rules as the
  // model picker (shared builder). Walking the static registry alone missed
  // anything the picker knows from other sources: no-auth free providers never own
  // a connection row (OpenCode Free), models registered through /api/models/custom
  // live outside PROVIDER_MODELS, user aliases and live per-account catalogs are
  // runtime data, and disabled models must not be re-added.
  const loadActiveModelValues = async () => {
    const readJson = async (url) => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };

    const [providersData, aliasData, customData, disabledData] = await Promise.all([
      readJson("/api/providers?include=models"),
      readJson("/api/models/alias"),
      readJson("/api/models/custom"),
      readJson("/api/models/disabled"),
    ]);

    const allConnections = providersData?.connections ?? activeProviders ?? [];
    const connections = allConnections.filter((conn) => conn && conn.isActive !== false);

    const liveModels = providersData?.liveModels || {};

    const groups = buildModelGroups({
      connections,
      allConnections,
      modelAliases: aliasData?.aliases || {},
      customModels: customData?.models || [],
      disabledModels: disabledData?.disabled || {},
      liveModels,
    });

    // Seeds for every model being added: the picker's own row when it carries
    // capability fields (live catalogs), otherwise the /api/models entry. Doing it
    // here keeps "Add All" and "Add Model" from disagreeing about the same model.
    const caps = {};
    for (const group of Object.values(groups)) {
      for (const model of group.models) {
        if (!model?.value) continue;
        if (!model.caps && !modelInfo[model.value]) continue;
        const info = { ...model.caps, ...modelInfo[model.value] };
        caps[model.value] = managed ? info : capsFromModelInfo(info);
      }
    }

    return { values: collectModelValues(groups), caps };
  };

  const handleAddAllActiveModels = async () => {
    setAddingAll(true);
    setMessage(null);
    try {
      const { values: allModels, caps } = await loadActiveModelValues();
      if (allModels.length === 0) {
        setMessage({ type: "error", text: "No active models found to add." });
        return;
      }
      setSelectedModels((prev) => Array.from(new Set([...prev, ...allModels])));
      setModelCaps((prev) => {
        const next = { ...prev };
        allModels.forEach((id) => { next[id] ||= caps[id] || (managed ? modelInfo[id] : capsFromModelInfo(modelInfo[id])); });
        return next;
      });
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setAddingAll(false);
    }
  };

  const handleRemoveModel = (modelToRemove) => {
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
    if (tool.installCommand) return tool.installCommand;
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
    const key = manualKey;
    const mod = selectedModel || "provider/model-id";

    switch (tool.id) {
      case "pi": {
        const modelsList = selectedModels.length > 0 ? selectedModels : [mod];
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
                  {managed ? "Configured" : "Connected"}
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

          {managed && (!status || status.error || !status.installed) && (
            <div className="flex flex-col items-start gap-2 text-sm">
              {!status ? <p role="status">Checking installation…</p> : status.error ? (
                <p role="alert" className="text-red-500">{status.error.message || status.error}</p>
              ) : (
                <>
                  <p>{tool.name} was not detected. {tool.nodeRequirement ? <>Install it with {tool.nodeRequirement}, or run <code>dsh web</code> once if it is already installed.</> : "Install it on this computer, then refresh."}</p>
                  {tool.installCommand && <code className="max-w-full break-all rounded-lg bg-surface-2 px-3 py-2 text-xs">{getInstallCommand()}</code>}
                  <a className="text-xs text-primary hover:underline" href={tool.docsUrl} target="_blank" rel="noopener noreferrer">Installation guide</a>
                </>
              )}
              {status && <Button variant="secondary" size="sm" icon="refresh" onClick={checkStatus} disabled={busy}>Refresh</Button>}
            </div>
          )}
          {!managed && !checking && status && !status.installed && (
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

          {!checking && status?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {cursorCli ? (
                  <div className="flex min-w-0 flex-col gap-2 text-sm">
                    <p>{tool.setupNote}</p>
                    <p>Apply enables HTTP/1.1 in the CLI settings. With your Cursor key already set, run this in a terminal:</p>
                    <code className="select-all break-all rounded-lg bg-surface-2 px-3 py-2 text-xs">{status.command}</code>
                    <a className="self-start text-xs text-primary hover:underline" href="https://cursor.com/dashboard/api" target="_blank" rel="noopener noreferrer">Manage Cursor API keys</a>
                  </div>
                ) : <>
                {/* Endpoint (selector) */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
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
                    currentUrl={currentBaseUrl}
                  />
                </div>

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

                {!tool.nativeKey && <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect {...picker} />
                </div>}

                {multiModel && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Models</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="min-w-0 flex-1 flex flex-col gap-2">
                      <div className={`flex flex-wrap items-center gap-1.5 min-h-9 px-3 py-1.5 lg-inset rounded-[18px] ${managed ? "max-h-64 overflow-y-auto" : ""}`}>
                        {selectedModels.length === 0 ? (
                          <span className="text-xs text-text-muted italic">{managed ? "Add a model or combo to get started." : "No models selected. Add models to use in Pi."}</span>
                        ) : managed ? (
                          selectedModels.map(id => (
                            <span key={id} className="inline-flex max-w-full items-center rounded-xl bg-surface px-1 text-xs">
                              <button type="button" disabled={busy} aria-pressed={id === defaultModel} title={`Set ${id} as default`}
                                className={`flex min-w-0 items-center gap-1 rounded-lg p-1 hover:text-primary ${id === defaultModel ? "text-primary" : ""}`}
                                onClick={() => setSelectedModel(id)}>
                                {id === defaultModel && <span className="material-symbols-outlined text-[14px]" aria-hidden="true">star</span>}
                                <span className="truncate">{id}</span>
                              </button>
                              <button type="button" aria-label={`Remove ${id}`} disabled={busy} className="flex size-6 shrink-0 items-center justify-center rounded-full hover:text-red-500"
                                onClick={() => removeManagedModels([{ value: id }])}>
                                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">close</span>
                              </button>
                            </span>
                          ))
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
                      {managed && !tool.singleModel && defaultModel && <p className="break-all text-xs text-text-muted">Default: <strong>{defaultModel}</strong>. Select a model to change the default for new sessions.</p>}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => setModalOpen(true)}
                          disabled={managed ? busy : !activeProviders?.length}
                        >
                          <span className="material-symbols-outlined text-[14px] mr-1">add</span>
                          {tool.singleModel && defaultModel ? "Change Model" : "Add Model"}
                        </Button>
                        {!tool.singleModel && <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={handleAddAllActiveModels}
                          disabled={managed ? busy : addingAll}
                          className="text-xs text-primary hover:text-primary-hover"
                        >
                          {addingAll ? "Adding..." : "+ Add All Active Models"}
                        </Button>}
                        {!tool.singleModel && selectedModels.length > 0 && (
                          <button
                            type="button"
                            disabled={managed && busy}
                            onClick={() => {
                              setSelectedModels([]);
                              if (managed) { setSelectedModel(""); setModelCaps({}); }
                            }}
                            className="text-xs text-text-muted hover:text-red-500 ml-auto"
                          >
                            Clear all
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* Model (one model for other tools except omp) */}
                {tool.id !== "omp" && !multiModel && (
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
                </>}
              </div>

              {managed && !cursorCli && (
                <div className="space-y-1 text-xs leading-relaxed text-text-muted">
                  {status.canRestore && !status.has9Router && <p role="alert" className="text-amber-700 dark:text-amber-300">Incomplete setup. Apply again to repair both profiles or restore the previous settings.</p>}
                  {!tool.nativeKey && !picker.value && !picker.storedLabel && <p>Select an API key to apply these settings.</p>}
                  <p>{tool.setupNote || "Web and Headless share a key in the Harness home .env file. Restart Harness after applying. Restore removes only 9Router settings."}</p>
                </div>
              )}
              {/* Messages */}
              {message && (
                <div
                  role={message.type === "error" ? "alert" : "status"}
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
                    disabled={managed ? busy || (!cursorCli && !defaultModel) || (!tool.nativeKey && !picker.value && !picker.storedLabel) : applying || checking}
                  >
                    {applying ? "Applying..." : managed ? "Apply" : "Apply Settings"}
                  </Button>
                  {(managed ? status?.canRestore : status?.has9Router) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRestore}
                      disabled={managed ? busy : restoring || checking}
                      icon={managed ? "restore" : undefined}
                      className="text-red-500 hover:text-red-600 hover:border-red-500/50"
                    >
                      {restoring ? "Removing..." : managed ? "Restore" : "Remove from Tool"}
                    </Button>
                  )}
                </div>
                {managed ? <Button variant="ghost" size="sm" icon="refresh" onClick={checkStatus} disabled={busy}>Refresh</Button> : <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowManualConfigModal(true)}
                >
                  <span className="material-symbols-outlined text-[18px] mr-1">code</span>
                  Manual Config
                </Button>}
              </div>
            </>
          )}
        </div>
      )}

      <ModelSelectModal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        onSelect={handleSelectModel}
        {...(tool.singleModel && { title: "Select a model or combo", selectedModel: defaultModel, modelAliases: aliases })}
        {...(managed && !tool.singleModel && {
          title: "Add models and combos", closeOnSelect: false, addedModelValues: selectedModels, modelAliases: aliases,
          onDeselect: item => removeManagedModels([item]), onSelectBatch: addManagedModels, onDeselectBatch: removeManagedModels,
        })}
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
