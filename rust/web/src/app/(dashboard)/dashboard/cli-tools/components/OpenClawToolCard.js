"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, previewKey, cliKeyFor } from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";

export default function OpenClawToolCard({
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
  const [openclawStatus, setOpenclawStatus] = useState(initialStatus || null);
  const [checkingOpenclaw, setCheckingOpenclaw] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [chosenKey, setSelectedApiKey] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [agentDrafts, setAgentDrafts] = useState({});
  const [agentModalFor, setAgentModalFor] = useState(null); // agentId opening modal
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState(null);
  const endpointRevision = useRef(0);
  const statusRequest = useRef(0);
  const hasWritten = useRef(false);
  const editableAgents = (openclawStatus?.agents || []).filter(agent => agent.agentDir && agent.id);
  const agentModel = agent => Object.hasOwn(agentDrafts, agent.id)
    ? agentDrafts[agent.id]
    : agent.currentModel || "";
  const editAgent = (id, value) => setAgentDrafts(prev => ({ ...prev, [id]: value }));

  const currentBaseUrl = openclawStatus?.settings?.models?.providers?.["9router"]?.baseUrl || "";

  const getConfigStatus = () => {
    if (!openclawStatus?.installed) return null;
    const currentProvider = openclawStatus.settings?.models?.providers?.["9router"];
    if (!currentProvider) return "not_configured";
    return matchKnownEndpoint(currentProvider.baseUrl, { tunnelPublicUrl, tailscaleUrl }) ? "configured" : "other";
  };

  const configStatus = getConfigStatus();

  useEffect(() => {
    if (hasWritten.current) return;
    statusRequest.current++;
    setCheckingOpenclaw(false);
    setSelectedApiKey("");
    setOpenclawStatus(initialStatus || null);
  }, [initialStatus]);

  useEffect(() => {
    if (isExpanded && !initialStatus && !openclawStatus) checkOpenclawStatus();
  }, [isExpanded, initialStatus, openclawStatus]);

  useEffect(() => {
    if (isExpanded) fetchModelAliases();
  }, [isExpanded]);

  const fetchModelAliases = async () => {
    try {
      const res = await fetch("/api/models/alias");
      const data = await res.json();
      if (res.ok) setModelAliases(data.aliases || {});
    } catch {
      setModelAliases({});
    }
  };

  useEffect(() => {
    setAgentDrafts({});
    setAgentModalFor(null);
    setModalOpen(false);
    const settings = openclawStatus?.installed && openclawStatus.settings;
    const provider = settings?.models?.providers?.["9router"];
    const primary = settings?.agents?.defaults?.model?.primary;
    setSelectedModel(provider && primary ? primary.replace(/^9router\//, "") : "");
  }, [openclawStatus]);

  const checkOpenclawStatus = async (confirmedUrl = "") => {
    if (!confirmedUrl) setSelectedApiKey("");
    const request = ++statusRequest.current;
    setCheckingOpenclaw(true);
    try {
      const res = await fetch("/api/cli-tools/openclaw-settings", { cache: "no-store", redirect: "error" });
      const data = await res.json();
      const provider = data?.settings?.models?.providers?.["9router"];
      const primary = data?.settings?.agents?.defaults?.model?.primary;
      if (!res.ok || typeof data?.installed !== "boolean" || data.error
        || (data.installed && typeof data.has9Router !== "boolean")
        || (data.has9Router && (!provider || typeof provider !== "object" || Array.isArray(provider)))
        || (provider?.baseUrl != null && typeof provider.baseUrl !== "string")
        || (primary != null && typeof primary !== "string")
        || (data.agents != null && (!Array.isArray(data.agents) || data.agents.some(agent =>
          typeof agent?.id !== "string" || (agent.currentModel != null && typeof agent.currentModel !== "string"))))) {
        throw new Error("Invalid OpenClaw status");
      }
      if (request !== statusRequest.current) return;
      setOpenclawStatus(data);
      if (!data.installed || !data.has9Router || provider.baseUrl !== confirmedUrl) {
        setSelectedApiKey("");
      }
    } catch {
      if (request === statusRequest.current) {
        setSelectedApiKey("");
        setOpenclawStatus({ readFailed: true });
      }
    } finally {
      if (request === statusRequest.current) setCheckingOpenclaw(false);
    }
  };

  const normalizeLocalhost = (url) => url.replace("://localhost", "://127.0.0.1");

  const getLocalBaseUrl = () => {
    if (typeof window !== "undefined") {
      return normalizeLocalhost(window.location.origin);
    }
    return "http://127.0.0.1:20128";
  };

  const getEffectiveBaseUrl = () => {
    const url = customBaseUrl || getLocalBaseUrl();
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const handleEndpointChange = (url) => {
    if (url === (customBaseUrl || getEffectiveBaseUrl())) return;
    endpointRevision.current++;
    setSelectedApiKey("");
    setCustomBaseUrl(url);
  };

  const selectedApiKey = cliKeyFor(apiKeys, openclawStatus, getEffectiveBaseUrl(), currentBaseUrl, chosenKey, !customBaseUrl);
  const keyToUse = selectedApiKey;
  const writeSettings = async (reset) => {
    if (!reset && !keyToUse) return;
    if (applying || restoring || checkingOpenclaw || !openclawStatus?.installed) return;
    const revision = endpointRevision.current;
    const submittedUrl = getEffectiveBaseUrl();
    hasWritten.current = true;
    const setBusy = reset ? setRestoring : setApplying;
    setBusy(true);
    setMessage(null);
    let confirmed = false;
    try {
      const options = { method: reset ? "DELETE" : "POST", redirect: "error" };
      if (!reset) {
        const changes = editableAgents
          .filter(agent => Object.hasOwn(agentDrafts, agent.id)
            && agentDrafts[agent.id].trim() !== (agent.currentModel || ""))
          .map(agent => [agent.id, agentDrafts[agent.id].trim()]);
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify({
          baseUrl: submittedUrl,
          ...keyFields(keyToUse),
          model: selectedModel,
          ...(changes.length ? { agentModels: Object.fromEntries(changes) } : {}),
        });
      }
      const res = await fetch("/api/cli-tools/openclaw-settings", options);
      const data = await res.json();
      if (!res.ok && res.status >= 400 && res.status < 500 && typeof data?.error === "string" && data.error) {
        setMessage({ type: "error", text: reset ? "Failed to reset settings" : "Failed to apply settings" });
        return;
      }
      confirmed = res.ok && data?.success === true && !data.error;
    } catch {
      // A lost response does not mean the write failed.
      confirmed = false;
    } finally {
      setBusy(false);
    }

    setAgentDrafts({});
    setSelectedModel("");
    setAgentModalFor(null);
    setModalOpen(false);
    setShowManualConfigModal(false);
    if ((reset || !confirmed) && revision === endpointRevision.current) setCustomBaseUrl(null);
    setMessage(confirmed
      ? { type: "success", text: reset ? "Settings reset successfully!" : "Settings applied successfully!" }
      : { type: "error", text: "Could not confirm the change. Review the current settings before trying again." });
    await checkOpenclawStatus(confirmed && !reset ? submittedUrl : "");
    if (confirmed && !reset && revision === endpointRevision.current) {
      rememberEndpoint(submittedUrl, { tunnelPublicUrl, tailscaleUrl });
    }
  };

  const handleModelSelect = (model) => {
    if (agentModalFor) {
      editAgent(agentModalFor, model.value);
      setAgentModalFor(null);
    } else {
      setSelectedModel(model.value);
    }
    setModalOpen(false);
  };

  const getManualConfigs = () => {
    const settingsContent = {
      agents: {
        defaults: {
          model: {
            primary: `9router/${selectedModel || "provider/model-id"}`,
          },
        },
      },
      models: {
        providers: {
          "9router": {
            baseUrl: getEffectiveBaseUrl(),
            apiKey: previewKey(keyToUse) || "<API_KEY_FROM_DASHBOARD>",
            api: "openai-completions",
            models: [
              {
                id: selectedModel || "provider/model-id",
                name: (selectedModel || "provider/model-id").split("/").pop(),
              },
            ],
          },
        },
      },
    };

    return [
      {
        filename: "~/.openclaw/openclaw.json",
        content: JSON.stringify(settingsContent, null, 2),
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/openclaw.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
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
          {checkingOpenclaw && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Open Claw CLI...</span>
            </div>
          )}

          {message && (
            <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
              <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
              <span>{message.text}</span>
            </div>
          )}

          {!checkingOpenclaw && openclawStatus?.readFailed && (
            <div className="flex items-center gap-2 text-sm text-text-muted">
              Could not read current settings.
              <Button variant="secondary" size="sm" onClick={() => checkOpenclawStatus()}>Reload settings</Button>
            </div>
          )}

          {!checkingOpenclaw && openclawStatus?.installed === false && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Open Claw CLI not detected locally</p>
                    <p className="text-sm text-text-muted">Manual configuration is still available if 9router is deployed on a remote server.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 pl-9">
                  <Button variant="secondary" size="sm" onClick={() => setShowManualConfigModal(true)} className="!bg-yellow-500/20 !border-yellow-500/40 !text-yellow-700 dark:!text-yellow-300 hover:!bg-yellow-500/30">
                    <span className="material-symbols-outlined text-[18px] mr-1">content_copy</span>
                    Manual Config
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!checkingOpenclaw && openclawStatus?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {/* Endpoint (selector) */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || getEffectiveBaseUrl()}
                    onChange={handleEndpointChange}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={customBaseUrl === null ? currentBaseUrl : ""}
                  />
                </div>

                {/* Current configured */}
                {openclawStatus?.settings?.models?.providers?.["9router"]?.baseUrl && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                      {openclawStatus.settings.models.providers["9router"].baseUrl}
                    </span>
                  </div>
                )}

                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect key={getEffectiveBaseUrl()} value={selectedApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                {!keyToUse && <p className="text-xs text-text-muted">Select or enter an API key for this endpoint before applying settings.</p>}

                {/* Default Model */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Default Model</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <div className="relative w-full min-w-0">
                    <input type="text" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} placeholder="provider/model-id" className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25" />
                    {selectedModel && <button onClick={() => setSelectedModel("")} className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500" title="Clear"><span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span></button>}
                  </div>
                  <button onClick={() => { setAgentModalFor(null); setModalOpen(true); }} disabled={!hasActiveProviders} className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${hasActiveProviders ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select</button>
                </div>

                {/* Per-agent model overrides */}
                {editableAgents.map((agent) => (
                  <div key={agent.id} className="flex items-center gap-2 pl-4">
                    <span className="w-32 shrink-0 text-xs text-primary text-right truncate" title={agent.name || agent.id}>Agent {agent.name || agent.id}</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="relative w-full min-w-0">
                      <input
                        type="text"
                        value={agentModel(agent)}
                        onChange={(e) => editAgent(agent.id, e.target.value)}
                        placeholder={`default (${selectedModel || "provider/model-id"})`}
                        className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                      />
                      {agentModel(agent) && <button onClick={() => editAgent(agent.id, "")} className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500" title="Clear"><span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span></button>}
                    </div>
                    <button onClick={() => { setAgentModalFor(agent.id); setModalOpen(true); }} disabled={!hasActiveProviders} className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${hasActiveProviders ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select</button>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={() => writeSettings(false)} disabled={restoring || !selectedModel || !keyToUse} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={() => writeSettings(true)} disabled={applying || !openclawStatus?.has9Router} loading={restoring}>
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

      {modalOpen && (
        <ModelSelectModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          onSelect={handleModelSelect}
          selectedModel={selectedModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Model for Open Claw"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Open Claw - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
