"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, previewKey, cliKeyFor } from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";

const CLOUD_URL = import.meta.env.ROUTER_PUBLIC_CLOUD_URL;

export default function DroidToolCard({
  tool,
  isExpanded,
  onToggle,
  baseUrl,
  hasActiveProviders,
  apiKeys,
  activeProviders,
  cloudEnabled,
  initialStatus,
  tunnelEnabled,
  tunnelPublicUrl,
  tailscaleEnabled,
  tailscaleUrl,
}) {
  function validStatus(data) {
    if (typeof data?.installed !== "boolean" || "error" in data) return false;
    if (!data.installed) return data.settings === null && data.has9Router === undefined;
    if (data.settings === null) return data.has9Router === false;
    const models = data.settings?.customModels;
    return Array.isArray(models) && data.has9Router === (models.length > 0) && models.every((m) =>
      typeof m?.id === "string" && /^custom:9Router-(0|[1-9]\d*)$/.test(m.id) &&
      (m.model === null || typeof m.model === "string") &&
      (m.baseUrl === null || typeof m.baseUrl === "string") &&
      (m.index === null || (Number.isSafeInteger(m.index) && m.index >= 0))
    );
  }

  const [droidStatus, setDroidStatus] = useState(() => validStatus(initialStatus) ? initialStatus : null);
  const [checkingDroid, setCheckingDroid] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [keySelection, setKeySelection] = useState(null);
  const [modelList, setModelList] = useState([]);
  const [modelInput, setModelInput] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const checkingRef = useRef(false);

  const endpoint = customBaseUrl || baseUrl || "";
  const target = !endpoint || endpoint.endsWith("/v1") ? endpoint : `${endpoint}/v1`;
  const currentBaseUrl = droidStatus?.settings?.customModels?.find((m) => m.id?.startsWith("custom:9Router"))?.baseUrl || "";
  const selectedApiKey = cliKeyFor(apiKeys, droidStatus, target, currentBaseUrl,
    keySelection?.target === target ? keySelection.key : "", !customBaseUrl);
  const hasUnknownModel = droidStatus?.settings?.customModels?.some((m) => !m.model?.trim());
  const canConfigure = !!selectedApiKey && selectedApiKey !== "sk_9router" && !!droidStatus && !hasUnknownModel && !restoring && !applying && !checkingDroid;
  const canApply = canConfigure && droidStatus.installed && modelList.length > 0;

  const getConfigStatus = () => {
    if (!droidStatus || hasUnknownModel) return "unknown";
    if (!droidStatus.installed) return null;
    // Check for any 9Router model entry (support multi-model: custom:9Router-0, custom:9Router-1, ...)
    const currentConfig = droidStatus.settings?.customModels?.find(m => m.id?.startsWith("custom:9Router"));
    if (!currentConfig) return "not_configured";
    return matchKnownEndpoint(currentConfig.baseUrl, { tunnelPublicUrl, tailscaleUrl, cloudUrl: cloudEnabled ? CLOUD_URL : null }) ? "configured" : "other";
  };

  const configStatus = getConfigStatus();

  useEffect(() => {
    setKeySelection(null);
    setShowManualConfigModal(false);
  }, [target]);

  useEffect(() => {
    if (isExpanded) {
      if (!droidStatus) checkDroidStatus();
      fetchModelAliases();
    }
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

  useEffect(() => {
    const models = droidStatus?.settings?.customModels;
    setModelList(!models || hasUnknownModel ? [] : [...models]
      .sort((a, b) => (a.index || 0) - (b.index || 0))
      .map(m => m.model));
  }, [droidStatus, hasUnknownModel]);

  const checkDroidStatus = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setCheckingDroid(true);
    setShowManualConfigModal(false);
    setModalOpen(false);
    try {
      const res = await fetch("/api/cli-tools/droid-settings", { cache: "no-store", redirect: "error" });
      const data = res.status === 200 ? await res.json() : null;
      const valid = validStatus(data);
      setDroidStatus(valid ? data : null);
      return valid ? data : null;
    } catch {
      setDroidStatus(null);
    } finally {
      checkingRef.current = false;
      setCheckingDroid(false);
    }
  };

  const addModel = () => {
    const val = modelInput.trim();
    if (!val || modelList.includes(val)) return;
    setModelList((prev) => [...prev, val]);
    setModelInput("");
  };

  const removeModel = (id) => setModelList((prev) => prev.filter((m) => m !== id));

  const handleModelSelect = (model) => {
    if (!model.value || modelList.includes(model.value)) return;
    setModelList((prev) => [...prev, model.value]);
    setModalOpen(false);
  };

  const canReset = droidStatus?.has9Router && !checkingDroid && !applying && !restoring;

  const writeSettings = async (reset) => {
    if (checkingRef.current || !(reset ? canReset : canApply)) return;
    if (reset && !window.confirm("Remove all 9Router models from Factory Droid, including any hidden models?")) return;
    checkingRef.current = true;
    const setPending = reset ? setRestoring : setApplying;
    setPending(true);
    setMessage(null);
    setShowManualConfigModal(false);
    setModalOpen(false);
    try {
      const options = reset ? { method: "DELETE" } : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: target,
          ...keyFields(selectedApiKey),
          models: modelList,
          activeModel: modelList[0],
        }),
      };
      const res = await fetch("/api/cli-tools/droid-settings", { ...options, redirect: "error" });
      const data = res.status === 200 ? await res.json() : null;
      if (data?.success !== true || "error" in data) {
        setDroidStatus(null);
        return;
      }
      checkingRef.current = false;
      const status = await checkDroidStatus();
      if (!status?.installed) {
        setDroidStatus(null);
        return;
      }
      const models = status.settings?.customModels;
      // GET omits external models but preserves their positions in the global index.
      const matches = reset ? status.has9Router === false : models?.length === modelList.length &&
        new Set(modelList).size === modelList.length &&
        models.every((m, i) => m.id === `custom:9Router-${i}` && m.model?.trim() &&
          m.model === modelList[i] && m.index !== null && (i === 0 || m.index > models[i - 1].index));
      if (!matches) {
        setMessage({ type: "error", text: "Could not verify the requested model list. Review the current Droid settings before making another change." });
        return;
      }
      if (!reset) rememberEndpoint(target, { tunnelPublicUrl, tailscaleUrl });
      setMessage({ type: "success", text: reset ? "Settings reset successfully!" : "9Router models saved successfully!" });
    } catch {
      setDroidStatus(null);
    } finally {
      checkingRef.current = false;
      setPending(false);
    }
  };

  const handleApplySettings = () => writeSettings(false);
  const handleResetSettings = () => writeSettings(true);

  const getManualConfigs = () => {
    const settingsContent = {
      customModels: modelList.map((m, i) => ({
        model: m,
        id: `custom:9Router-${i}`,
        index: i,
        baseUrl: target,
        apiKey: previewKey(selectedApiKey),
        displayName: m,
        maxOutputTokens: 131072,
        noImageSupport: false,
        provider: "openai",
      })),
    };

    const platform = typeof navigator !== "undefined" && navigator.platform;
    const isWindows = platform?.toLowerCase().includes("win");
    const settingsPath = isWindows
      ? "%USERPROFILE%\\.factory\\settings.json"
      : "~/.factory/settings.json";

    return [
      {
        filename: settingsPath,
        content: JSON.stringify(settingsContent, null, 2),
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/droid.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "unknown" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">Unknown</span>}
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
          {hasUnknownModel && (
            <p role="status" className="text-xs text-yellow-600 dark:text-yellow-400">
              Some model IDs are hidden. Apply and Manual Config are disabled to avoid overwriting them. Review your Droid settings or reset all 9Router models.
            </p>
          )}
          {checkingDroid && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Factory Droid CLI...</span>
            </div>
          )}

          {!checkingDroid && !droidStatus && (
            <div className="flex items-center gap-2">
              <p role="status" className="text-xs text-yellow-600 dark:text-yellow-400">
                Factory Droid settings are unknown. Retry reads the current settings before you can make changes. It does not resend a change.
              </p>
              <Button variant="outline" size="sm" onClick={checkDroidStatus}>Retry</Button>
            </div>
          )}

          {!checkingDroid && droidStatus?.installed === false && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Factory Droid CLI not detected locally</p>
                    <p className="text-sm text-text-muted">Manual configuration is still available if 9router is deployed on a remote server.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 pl-9">
                  <Button variant="secondary" size="sm" disabled={!canConfigure} onClick={() => setShowManualConfigModal(true)} className="!bg-yellow-500/20 !border-yellow-500/40 !text-yellow-700 dark:!text-yellow-300 hover:!bg-yellow-500/30">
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
                      <p className="text-text-muted mb-1">macOS / Linux / Windows:</p>
                      <code className="block px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs">curl -fsSL https://app.factory.ai/cli | sh</code>
                    </div>
                    <p className="text-text-muted">After installation, run <code className="px-1 bg-black/5 dark:bg-white/5 rounded">droid</code> to verify.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {!checkingDroid && droidStatus && (
            <fieldset disabled={applying || restoring} className="flex min-w-0 flex-col gap-2">
              {/* Endpoint (selector) */}
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                <BaseUrlSelect
                  value={customBaseUrl || target}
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
              {droidStatus?.settings?.customModels?.find(m => m.id?.startsWith("custom:9Router"))?.baseUrl && (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                    {droidStatus.settings.customModels.find(m => m.id?.startsWith("custom:9Router")).baseUrl}
                  </span>
                </div>
              )}
              {/* API Key */}
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                <ApiKeySelect
                  key={target}
                  value={selectedApiKey}
                  onChange={(key) => setKeySelection({ target, key })}
                  apiKeys={apiKeys}
                />
              </div>
              {/* Models */}
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                <span className="text-xs font-medium text-text-muted sm:text-right">
                  Models {modelList.length > 0 && <span className="text-primary">({modelList.length})</span>}
                </span>
                <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                <div className="flex-1 flex flex-col gap-1">
                  {/* Model list */}
                  {modelList.length > 0 && (
                    <div className="flex flex-col gap-0.5 mb-1">
                      {modelList.map((id) => (
                        <div key={id} className="flex items-center gap-1.5 px-2 py-1 bg-bg-secondary rounded border border-border">
                          <span className="flex-1 text-xs font-mono truncate">{id}</span>
                          <button onClick={() => removeModel(id)} className="text-text-muted hover:text-red-500 transition-colors shrink-0" title="Remove">
                            <span className="material-symbols-outlined text-[12px]">close</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {/* Model input row */}
                  <fieldset disabled={hasUnknownModel} className="flex min-w-0 items-center gap-1.5">
                    <input
                      type="text"
                      value={modelInput}
                      onChange={(e) => setModelInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addModel(); } }}
                      placeholder="provider/model-id"
                      className="h-9 w-full min-w-0 rounded-full px-3 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                    />
                    <button
                      onClick={() => setModalOpen(true)}
                      disabled={!hasActiveProviders}
                      className={`h-9 rounded-full px-3 border text-xs shrink-0 ${hasActiveProviders ? "bg-surface border-border hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}
                    >
                      Select
                    </button>
                    <button onClick={addModel} disabled={!modelInput.trim()} className="h-9 rounded-full px-3 border lg-inset hover:border-brand-500 text-xs shrink-0 disabled:opacity-50" title="Add model">
                      <span className="material-symbols-outlined text-[14px]">add</span>
                    </button>
                  </fieldset>
                </div>
              </div>
            </fieldset>
          )}

          {!checkingDroid && droidStatus?.installed && (
            <>
              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={handleApplySettings} disabled={!canApply} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={handleResetSettings} disabled={!canReset} loading={restoring}>
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="md" disabled={!canConfigure} onClick={() => setShowManualConfigModal(true)}>
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {modalOpen && (
        <ModelSelectModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          onSelect={handleModelSelect}
          selectedModel={null}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Model for Factory Droid"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal && canConfigure}
        onClose={() => setShowManualConfigModal(false)}
        title="Factory Droid - Manual Configuration"
        configs={showManualConfigModal && canConfigure ? getManualConfigs() : []}
      />
    </Card>
  );
}
