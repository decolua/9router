"use client";

import { useState, useLayoutEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, previewKey, keyBlocked, cliKeyFor } from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";

export default function OpenCodeToolCard({ tool, isExpanded, onToggle, baseUrl, apiKeys, activeProviders, cloudEnabled, initialStatus, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl }) {
  const [status, setStatus] = useState(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [selection, setSelection] = useState(null);
  const liveSelection = useRef(null);
  const [subagentModel, setSubagentModel] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [subagentModalOpen, setSubagentModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [selectedModels, setSelectedModels] = useState([]);
  const [activeModel, setActiveModel] = useState("");
  const [keepMainUnset, setKeepMainUnset] = useState(false);
  const statusRequest = useRef(0);
  const pendingWrite = useRef(null);
  const opened = useRef(false);
  const modelDraft = useRef(null);
  const known = typeof status?.has9Router === "boolean";
  const canWrite = isExpanded && status?.installed === true && known && !checking && !applying && !restoring;

  const syncStatus = (data) => {
    const models = data?.opencode?.models;
    const active = data?.opencode?.activeModel;
    const explorer = data?.config?.agent?.explorer?.model;
    const valid = data?.installed === true && typeof data.has9Router === "boolean"
      && Array.isArray(models) && models.every(id => typeof id === "string" && id.length > 0)
      && (active === null || typeof active === "string")
      && (explorer == null || (typeof explorer === "string" && explorer.startsWith("9router/") && explorer !== "9router/"));

    setStatus(valid ? data : { installed: data?.installed !== false });
    modelDraft.current = null;
    setSelectedModels(valid ? [...new Set(models)] : []);
    if (valid && (active || models.length || data.has9Router)) setKeepMainUnset(!active);
    setActiveModel(valid ? active || "" : "");
    setSubagentModel(valid && explorer ? explorer.slice("9router/".length) : "");
    setModalOpen(false);
    setSubagentModalOpen(false);
  };

  const currentBaseUrl = status?.config?.provider?.["9router"]?.options?.baseURL || "";
  const url = (customBaseUrl || currentBaseUrl || baseUrl || "").replace(/\/+$/, "");
  const endpoint = url && !url.endsWith("/v1") ? `${url}/v1` : url;
  const selectedApiKey = selection?.endpoint === endpoint && !keyBlocked(selection.key, apiKeys) ? selection.key : "";
  const hasKey = !!selectedApiKey && selectedApiKey !== "sk_9router";
  const confirmed = hasKey && selection.applied && endpoint === currentBaseUrl;

  useLayoutEffect(() => {
    liveSelection.current = null;
    setSelection(null);
    setShowManualConfigModal(false);
    setMessage(null);
  }, [endpoint]);

  const selectKey = (value) => {
    const next = { endpoint, key: value, applied: false, manual: true };
    liveSelection.current = next;
    setSelection(next);
  };

  useEffect(() => {
    if (!isExpanded || checking || !endpoint || selection?.manual) return;
    const key = cliKeyFor(apiKeys, status, endpoint, currentBaseUrl, "", !customBaseUrl);
    const next = key ? { endpoint, key, applied: !!status?.configuredKey?.id && endpoint === currentBaseUrl } : null;
    liveSelection.current = next;
    setSelection(next);
  }, [isExpanded, checking, endpoint, status, apiKeys, currentBaseUrl, customBaseUrl, selection?.manual]);

  useLayoutEffect(() => {
    if (!isExpanded) return;
    const request = ++statusRequest.current;
    setApplying(false);
    setRestoring(false);
    setMessage(null);
    setModalOpen(false);
    setSubagentModalOpen(false);
    // Only seed the first opening; a late snapshot cannot supersede a live read.
    if (!opened.current && initialStatus?.opencode) {
      syncStatus(initialStatus);
      setChecking(false);
    } else if (pendingWrite.current) {
      setChecking(true);
      pendingWrite.current.then(() => {
        if (request === statusRequest.current) checkStatus();
      });
    } else {
      checkStatus();
    }
    opened.current = true;
    fetchModelAliases();
    return () => {
      statusRequest.current += 1;
      modelDraft.current = null;
    };
  }, [isExpanded]);

  const fetchModelAliases = async () => {
    try {
      const res = await fetch("/api/models/alias");
      const data = await res.json();
      if (res.ok) setModelAliases(data.aliases || {});
    } catch (error) {
      console.log("Error fetching model aliases:", error);
    }
  };

  const openModelPicker = () => {
    if (!canWrite) return;
    modelDraft.current = { initial: selectedModels, models: selectedModels, request: statusRequest.current };
    setModalOpen(true);
  };

  const updateModels = (items, add) => {
    const draft = modelDraft.current;
    if (!canWrite || !draft || draft.request !== statusRequest.current) return;
    const models = new Set(draft.models);
    for (const item of items) {
      const id = item?.value;
      if (typeof id !== "string" || !id.trim()) continue;
      if (add) models.add(id);
      else models.delete(id);
    }
    draft.models = [...models];
    setSelectedModels(draft.models);
  };

  const closeModelPicker = async () => {
    const draft = modelDraft.current;
    modelDraft.current = null;
    setModalOpen(false);
    if (!canWrite || !draft || draft.request !== statusRequest.current) return;
    const { initial, models } = draft;
    if (models.length === initial.length && models.every((id, i) => id === initial[i])) return;

    const keepEmpty = !activeModel && (initial.length > 0 || status.has9Router || keepMainUnset);
    const nextActive = keepEmpty || models.includes(activeModel) ? activeModel : (models[0] || "");
    const nextExplorer = initial.includes(subagentModel) && !models.includes(subagentModel)
      ? nextActive : subagentModel;
    setActiveModel(nextActive);
    setSubagentModel(nextExplorer);
    if (!models.length) return;
    await saveModels(models, nextActive, nextExplorer, false);
  };

  const getConfigStatus = () => {
    if (!status?.installed || !known) return null;
    if (!status.has9Router) return "not_configured";
    const url = status.config?.provider?.["9router"]?.options?.baseURL || "";
    return matchKnownEndpoint(url, { tunnelPublicUrl, tailscaleUrl }) ? "configured" : "other";
  };

  const configStatus = getConfigStatus();

  const checkStatus = async () => {
    const request = ++statusRequest.current;
    setChecking(true);
    try {
      const res = await fetch("/api/cli-tools/opencode-settings");
      const data = res.ok ? await res.json() : null;
      if (request === statusRequest.current) syncStatus(data);
    } catch {
      if (request === statusRequest.current) syncStatus(null);
    } finally {
      if (request === statusRequest.current) setChecking(false);
    }
  };

  const writeSettings = async (options, failure, { query = "", reset = false, success } = {}) => {
    if (!canWrite || pendingWrite.current) return;
    const request = ++statusRequest.current;
    const setBusy = reset ? setRestoring : setApplying;
    setBusy(true);
    setMessage(null);
    const operation = (async () => {
      try {
        const res = await fetch(`/api/cli-tools/opencode-settings${query}`, options);
        const data = await res.json();
        if (reset && res.ok && data?.success === true) setKeepMainUnset(false);
        if (request !== statusRequest.current) return;
        if (!res.ok || data?.success !== true) {
          setMessage({ type: "error", text: typeof data?.error === "string" ? data.error : failure });
          setStatus({ installed: true });
          return;
        }
        if (reset) {
          liveSelection.current = null;
          setSelection(null);
        }
        if (success && (reset || liveSelection.current === selection)) {
          if (!reset) {
            const applied = { ...selection, applied: true };
            liveSelection.current = applied;
            setSelection(applied);
            rememberEndpoint(endpoint, { tunnelPublicUrl, tailscaleUrl });
          }
          setMessage({ type: "success", text: success });
        }
        setBusy(false);
        checkStatus();
      } catch {
        if (request !== statusRequest.current) return;
        setMessage({ type: "error", text: failure });
        setStatus({ installed: true });
      } finally {
        if (request === statusRequest.current) setBusy(false);
      }
    })();
    pendingWrite.current = operation;
    await operation;
    if (pendingWrite.current === operation) pendingWrite.current = null;
  };

  const saveModels = (models, active, explorer, explicit) => {
    // A model POST also replaces the endpoint and key.
    if (!models.length || !endpoint || !hasKey || liveSelection.current !== selection) return;
    return writeSettings({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseUrl: endpoint, ...keyFields(selectedApiKey), models, activeModel: active, subagentModel: explorer,
      }),
    }, explicit ? "Failed to apply settings" : "Failed to save models", {
      success: explicit ? "Settings applied successfully!" : null,
    });
  };

  const handleApply = () => saveModels(selectedModels, activeModel, subagentModel, true);

  const handleReset = () => {
    if (!status?.has9Router) return;
    return writeSettings({ method: "DELETE" }, "Failed to reset settings", {
      reset: true, success: "Settings reset successfully!",
    });
  };

  const getManualConfigs = () => {
    const keyToUse = selectedApiKey
      ? previewKey(selectedApiKey)
      : (!cloudEnabled ? "sk_9router" : "<API_KEY_FROM_DASHBOARD>");

    const modelsToShow = selectedModels.length > 0 ? selectedModels : ["provider/model-id"];
    const activeModelToShow = activeModel || selectedModels[0] || modelsToShow[0];
    const effectiveSubagentModel = subagentModel || activeModelToShow;

    const modelsObj = {};
    modelsToShow.forEach(m => {
      modelsObj[m] = { name: m, modalities: { input: ["text", "image"], output: ["text"] } };
    });

    return [{
      filename: "~/.config/opencode/opencode.json",
      content: JSON.stringify({
        provider: {
          "9router": {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: endpoint, apiKey: keyToUse },
            models: modelsObj,
          },
        },
        model: !activeModel && (selectedModels.length || status?.has9Router || keepMainUnset) ? "" : `9router/${activeModelToShow}`,
        agent: {
          explorer: {
            description: "Fast explorer subagent for codebase exploration",
            mode: "subagent",
            model: `9router/${effectiveSubagentModel}`
          }
        }
      }, null, 2),
    }];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/opencode.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-green-500/10 text-green-600 dark:text-green-400 rounded-full">Connected</span>}
              {configStatus === "not_configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">Not configured</span>}
              {configStatus === "other" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full">Other</span>}
            </div>
            <p className="text-xs text-text-muted truncate">{tool.description}</p>
          </div>
        </div>
        <span className={`material-symbols-outlined text-text-muted text-[20px] transition-transform ${isExpanded ? "rotate-180" : ""}`}>expand_more</span>
      </div>

      {isExpanded && (
        <div className="mt-4 pt-4 border-t border-border flex flex-col gap-4">
          {checking && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking OpenCode CLI...</span>
            </div>
          )}

          {!checking && status && !status.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">OpenCode CLI not detected locally</p>
                    <p className="text-sm text-text-muted">Manual configuration is still available if 9router is deployed on a remote server.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 pl-9">
                  <Button variant="secondary" size="sm" onClick={() => setShowManualConfigModal(true)} className="!bg-yellow-500/20 !border-yellow-500/40 !text-yellow-700 dark:!text-yellow-300 hover:!bg-yellow-500/30">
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
                      <p className="text-text-muted mb-1">macOS / Linux:</p>
                      <code className="block px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs">npm install -g opencode-ai</code>
                    </div>
                    <p className="text-text-muted">After installation, run <code className="px-1 bg-black/5 dark:bg-white/5 rounded">opencode</code> to verify.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {!checking && status?.installed && !known && (
            <div role="alert" className="flex items-center gap-2 text-sm text-yellow-600">
              Unable to verify OpenCode settings. Changes are disabled.
              <Button variant="secondary" size="sm" onClick={checkStatus}>Retry</Button>
            </div>
          )}

          {!checking && status?.installed && known && (
            <>
              <div className="flex flex-col gap-2">
                {/* Current base URL */}
                {/* Endpoint (selector) */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={endpoint}
                    onChange={setCustomBaseUrl}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={customBaseUrl ? "" : currentBaseUrl}
                  />
                </div>

                {/* Current configured */}
                {status?.config?.provider?.["9router"]?.options?.baseURL && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                      {status.config.provider["9router"].options.baseURL}
                    </span>
                  </div>
                )}

                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect key={endpoint} value={selectedApiKey} onChange={selectKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                {/* Models */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Models</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <div className="flex-1 flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-h-9 px-3 py-1.5 lg-inset rounded-[18px]">
                      {selectedModels.length === 0 ? (
                        <span className="text-xs text-text-muted">No models selected</span>
                      ) : (
                        selectedModels.map((model) => (
                          <span
                            key={model}
                            onClick={async () => {
                              if (!canWrite) return;
                              if (model === activeModel) {
                                if (!confirmed && !status.opencode.models.includes(model)) {
                                  setKeepMainUnset(true);
                                  setActiveModel("");
                                  return;
                                }
                                await writeSettings({
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ clearActiveModel: true }),
                                }, "Failed to clear active model");
                              } else {
                                setKeepMainUnset(false);
                                setActiveModel(model);
                              }
                            }}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs cursor-pointer transition-colors ${
                              model === activeModel
                                ? "bg-brand-500/10 text-primary border border-brand-500"
                                : "bg-black/5 dark:bg-white/5 text-text-muted border border-transparent hover:border-border"
                            }`}
                            title={model === activeModel ? "Click to clear active model" : "Click to set as active"}
                          >
                            {model === activeModel && <span className="material-symbols-outlined text-[10px]">star</span>}
                            {model}
                            <button
                              onClick={async (e) => {
                                e.stopPropagation();
                                if (!canWrite) return;
                                if (!status.opencode.models.includes(model)) {
                                  const remaining = selectedModels.filter(id => id !== model);
                                  const next = activeModel === model ? remaining[0] || "" : activeModel;
                                  setSelectedModels(remaining);
                                  setActiveModel(next);
                                  if (subagentModel === model) setSubagentModel(next);
                                  return;
                                }
                                await writeSettings({ method: "DELETE" }, "Failed to remove model", {
                                  query: `?model=${encodeURIComponent(model)}`,
                                });
                              }}
                              className="ml-0.5 hover:text-red-500"
                            >
                              <span className="material-symbols-outlined text-[12px]">close</span>
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                      <button onClick={openModelPicker} disabled={!canWrite || !activeProviders?.length} className={`h-9 rounded-full px-3 border text-xs transition-colors ${activeProviders?.length ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Add Model</button>
                      <span className="text-xs text-text-muted">
                        {selectedModels.length > 0 && activeModel ? (
                          <>Active: <span className="text-primary">{activeModel}</span></>
                        ) : selectedModels.length > 0 ? (
                          <span className="text-yellow-500">Click a model to set/clear active</span>
                        ) : (
                          "Select models to add"
                        )}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Subagent Model */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Subagent Model</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <input
                    type="text"
                    disabled={!canWrite}
                    value={subagentModel}
                    onChange={(e) => setSubagentModel(e.target.value)}
                    placeholder="provider/model-id (defaults to main model)"
                    className="h-9 w-full min-w-0 rounded-full px-3 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                  />
                  <button
                    onClick={() => setSubagentModalOpen(true)}
                    disabled={!canWrite || !activeProviders?.length}
                    className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${activeProviders?.length ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}
                  >
                    Select Model
                  </button>
                  {subagentModel && (
                    <button
                      disabled={!canWrite}
                      onClick={() => setSubagentModel("")}
                      className="p-1 text-text-muted hover:text-red-500 rounded transition-colors"
                      title="Clear (will use main model)"
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                    </button>
                  )}
                </div>
              </div>

              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={handleApply} disabled={!canWrite || !endpoint || !hasKey || selectedModels.length === 0} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={handleReset} disabled={!canWrite || !status.has9Router} loading={restoring}>
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="md" onClick={() => setShowManualConfigModal(true)}>
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {canWrite && modalOpen && (
        <ModelSelectModal
          isOpen={modalOpen}
          onClose={closeModelPicker}
          onSelect={(model) => updateModels([model], true)}
          onDeselect={(model) => updateModels([model], false)}
          onSelectBatch={(models) => updateModels(models, true)}
          onDeselectBatch={(models) => updateModels(models, false)}
          selectedModel={null}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          addedModelValues={selectedModels}
          closeOnSelect={false}
          title="Add Model for OpenCode"
        />
      )}

      {canWrite && subagentModalOpen && (
        <ModelSelectModal
          isOpen={subagentModalOpen}
          onClose={() => setSubagentModalOpen(false)}
          onSelect={(model) => { setSubagentModel(model.value); setSubagentModalOpen(false); }}
          selectedModel={subagentModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Subagent Model for OpenCode"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="OpenCode - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
