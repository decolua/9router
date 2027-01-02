"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import ApiKeySelect, { keyFields, cliKeyFor } from "./ApiKeySelect";

const SETTINGS = "/api/cli-tools/cline-settings";
const TIMEOUT_MS = 15000;
const UNCERTAIN = { type: "error", text: "Cline may have saved only part of the change. Check both settings and credentials before trying again." };

function endpointOrigin(value) {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@\s\\{}]+(?:\/v1)?\/?$/i.test(value)) return "";
  try {
    const url = new URL(value);
    return ["/", "/v1", "/v1/"].includes(url.pathname) ? url.origin : "";
  } catch {
    return "";
  }
}

function configured(settings) {
  return settings?.actModeApiProvider === "openai" && settings.planModeApiProvider === "openai" &&
    !!settings.openAiModelId && !!settings.openAiBaseUrl;
}

function validStatus(data) {
  if (typeof data?.installed !== "boolean" || "error" in data) return false;
  if (!data.installed) return data.settings === null && data.has9Router === undefined;
  const { settings, has9Router } = data;
  if (typeof has9Router !== "boolean" || !settings || typeof settings !== "object" || Array.isArray(settings)) return false;
  const { openAiBaseUrl, openAiModelId, actModeApiProvider, planModeApiProvider } = settings;
  if (openAiBaseUrl !== undefined || openAiModelId !== undefined || has9Router) {
    return configured(settings) && typeof openAiModelId === "string" && !!openAiModelId.trim() &&
      endpointOrigin(openAiBaseUrl) === openAiBaseUrl;
  }
  return [actModeApiProvider, planModeApiProvider].every(provider => provider === undefined || provider === "cline");
}

async function request(options = {}) {
  try {
    const res = await fetch(SETTINGS, {
      ...options, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 200) {
      const data = await res.json();
      return data && typeof data === "object" ? data : null;
    }
    // Cline maps commit_pair failures to 500, never 400 or 409.
    if (options.method && (res.status === 400 || res.status === 409)) {
      const data = await res.json();
      if (typeof data?.error === "string" && data.error.trim() && Object.keys(data).length === 1) {
        return res.status;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export default function ClineToolCard({ tool, isExpanded, onToggle, baseUrl, apiKeys, activeProviders, cloudEnabled, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl }) {
  const [status, setStatus] = useState(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [selection, setSelection] = useState(null);
  const [selectedModel, setSelectedModel] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");

  const busy = useRef(false);
  const currentBaseUrl = status?.settings?.openAiBaseUrl || "";
  const displayUrl = customBaseUrl || (endpointOrigin(baseUrl) ? `${endpointOrigin(baseUrl)}/v1` : "");
  const origin = endpointOrigin(displayUrl);
  const selectedApiKey = cliKeyFor(apiKeys, status, origin, currentBaseUrl,
    selection?.origin === origin ? selection.key : "", !customBaseUrl);
  const writeUncertain = message === UNCERTAIN;
  const canWrite = isExpanded && status?.installed && !writeUncertain && !checking && !applying && !restoring;
  const canApply = canWrite && origin && selectedApiKey && selectedModel.trim();
  const canReset = canWrite && configured(status.settings);
  const knownEndpoint = [baseUrl, tunnelEnabled && tunnelPublicUrl, tailscaleEnabled && tailscaleUrl]
    .some(url => endpointOrigin(url) === currentBaseUrl);
  const configStatus = checking || applying || restoring ? null
    : !status || message?.type === "error" ? "unknown"
    : !status.installed ? null : !configured(status.settings) ? "not_configured"
    : knownEndpoint ? "configured" : "other";

  useEffect(() => {
    setSelection(null);
  }, [origin]);

  useEffect(() => {
    if (!isExpanded) return;
    refresh();
    fetch("/api/models/alias", { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then(res => res.ok ? res.json() : null)
      .then(data => setModelAliases(data?.aliases || {}))
      .catch(() => setModelAliases({}));
  }, [isExpanded]);

  async function readStatus() {
    setChecking(true);
    setSelection(null);
    setModalOpen(false);
    setShowManualConfigModal(false);
    const data = await request();
    const next = validStatus(data) ? data : null;
    setStatus(next);
    setSelectedModel(next?.settings?.openAiModelId || "");
    setChecking(false);
    return next;
  }

  async function refresh() {
    if (busy.current) return;
    busy.current = true;
    // A status read cannot verify the credentials file.
    setMessage(previous => previous === UNCERTAIN ? previous : null);
    try {
      await readStatus();
    } finally {
      busy.current = false;
    }
  }

  async function save(reset) {
    if (busy.current || !(reset ? canReset : canApply)) return;
    busy.current = true;
    const setPending = reset ? setRestoring : setApplying;
    setPending(true);
    setMessage(null);
    const model = selectedModel.trim();
    try {
      const result = await request(reset ? { method: "DELETE" } : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: `${origin}/v1`, ...keyFields(selectedApiKey), model }),
      });
      if (result === 400 || result === 409) {
        setMessage({
          type: "error",
          text: result === 400
            ? "No changes saved. Check the endpoint, API key, model and existing settings."
            : "No changes saved. Check the existing Cline settings and credentials for conflicts.",
        });
        await readStatus();
        return;
      }
      const acknowledged = result?.success === true && !("error" in result);
      if (!acknowledged) setMessage(UNCERTAIN);
      const next = await readStatus();
      const settings = next?.settings;
      const matches = next?.installed && (reset
        ? !next.has9Router && settings.actModeApiProvider === "cline" && settings.planModeApiProvider === "cline" &&
          !settings.openAiBaseUrl && !settings.openAiModelId
        : configured(settings) && settings.openAiBaseUrl === origin && settings.openAiModelId === model);
      setMessage(acknowledged && matches
        ? { type: "success", text: reset ? "Settings reset successfully!" : "Settings applied successfully!" }
        : UNCERTAIN);
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  const getManualConfigs = () => {
    return [
      {
        filename: "globalState.json",
        content: JSON.stringify({
          actModeApiProvider: "openai",
          planModeApiProvider: "openai",
          openAiBaseUrl: origin || "<ENDPOINT>",
          openAiModelId: selectedModel || "provider/model-id",
          planModeOpenAiModelId: selectedModel || "provider/model-id",
        }, null, 2),
      },
      {
        filename: "secrets.json",
        content: JSON.stringify({ openAiApiKey: "<API_KEY_FROM_DASHBOARD>" }, null, 2),
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/cline.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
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
          {configStatus === "unknown" && <p className="text-sm text-yellow-600">Cline status is unverified.</p>}
          {configStatus === "unknown" && <Button variant="secondary" size="sm" onClick={refresh}>Recheck status</Button>}
          {message && (
            <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
              <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
              <span>{message.text}</span>
            </div>
          )}

          {(checking || applying || restoring) && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>{checking ? "Checking Cline..." : "Updating Cline..."}</span>
            </div>
          )}

          {!checking && status && !status.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Cline not detected locally</p>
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
                    <p className="text-text-muted">Install Cline VS Code extension or CLI from <a className="text-primary underline" href="https://docs.cline.bot/" target="_blank" rel="noreferrer">docs.cline.bot</a>.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {!checking && !applying && !restoring && status?.installed && (
            <>
              <div className="flex flex-col gap-2">
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={displayUrl}
                    onChange={url => {
                      setSelection(null);
                      setCustomBaseUrl(url);
                    }}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={currentBaseUrl}
                  />
                </div>

                {status?.settings?.openAiBaseUrl && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                      {status.settings.openAiBaseUrl}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect value={selectedApiKey} key={origin} onChange={key => setSelection({ origin, key })} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Model</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <div className="relative w-full min-w-0">
                    <input type="text" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} placeholder="provider/model-id" className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25" />
                    {selectedModel && <button onClick={() => setSelectedModel("")} className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500" title="Clear"><span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span></button>}
                  </div>
                  <button onClick={() => setModalOpen(true)} disabled={!activeProviders?.length} className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${activeProviders?.length ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select Model</button>
                </div>
              </div>

              {!origin && <p className="text-xs text-red-600">Use an HTTP or HTTPS origin with an optional /v1 suffix.</p>}
              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={() => save(false)} disabled={!canApply} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={() => save(true)} disabled={!canReset} loading={restoring}>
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
          onSelect={(model) => { setSelectedModel(model.value); setModalOpen(false); }}
          selectedModel={selectedModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Model for Cline"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Cline - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
