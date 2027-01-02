"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, cliKeyFor } from "./ApiKeySelect";

const SETTINGS = "/api/cli-tools/kilo-settings";
const TIMEOUT_MS = 15000;
const REJECTIONS = new Map([
  [400, "Request rejected. Check the inputs and existing settings."],
  [403, "Request denied. A local administrator session is required."],
  [409, "Settings conflict. Check Kilo Code and VS Code before making changes."],
]);
const UNCERTAIN = "The change could not be confirmed. Some settings may have changed. Check both Kilo Code and VS Code before trying again.";

function endpointFor(value) {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\{}?#@]/.test(value)) return "";
  try {
    const url = new URL(value);
    if (url.username || url.password) return "";
    const base = url.href.replace(/\/+$/, "");
    return base.endsWith("/v1") ? base : `${base}/v1`;
  } catch {
    return "";
  }
}

async function readStatus() {
  try {
    const res = await fetch(SETTINGS, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.error != null) return null;
    if (data?.installed === false) return { installed: false };
    const auth = data?.settings?.auth;
    if (data?.installed !== true || typeof data.has9Router !== "boolean" || !Array.isArray(auth)
      || !auth.every(name => typeof name === "string" && name.trim()) || auth.includes("9router")) return null;
    // Custom URLs may not match the server's router-name heuristic.
    const configured = auth.includes("openai-compatible");
    if (data.has9Router && !configured) return null;
    return { installed: true, configured, has9Router: data.has9Router, configuredKey: data.configuredKey,
      baseUrl: data.settings.baseUrl || "", model: data.settings.model || "" };
  } catch {
    return null;
  }
}

export default function KiloToolCard({ tool, isExpanded, onToggle, baseUrl, apiKeys, activeProviders, cloudEnabled, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl }) {
  const [status, setStatus] = useState(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [selectedApiKey, setSelectedApiKey] = useState({});
  const [selectedModel, setSelectedModel] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");

  const [resetConfirmed, setResetConfirmed] = useState(false);
  const pending = useRef(false);
  const endpoint = endpointFor(customBaseUrl || baseUrl);
  const apiKey = cliKeyFor(apiKeys, status, endpoint, status?.baseUrl,
    selectedApiKey.endpoint === endpoint ? selectedApiKey.key : "", !customBaseUrl);
  const keyToUse = apiKey;

  const writeUncertain = message?.type === "uncertain";
  const canWrite = isExpanded && !writeUncertain && status?.installed === true && !checking && !applying && !restoring;
  const canApply = canWrite && endpoint && keyToUse && selectedModel.trim();
  const canReset = canWrite && status.configured && !resetConfirmed;
  const configStatus = !status?.installed || writeUncertain || message?.type === "error" || applying || restoring || checking
    ? null : status.has9Router ? "configured" : !status.configured ? "not_configured" : null;

  useEffect(() => {
    setSelectedApiKey({ endpoint, key: "" });
    setShowManualConfigModal(false);
    setMessage(previous => previous?.type === "success" ? null : previous);
  }, [endpoint]);

  const checkStatus = async () => {
    if (pending.current) return;
    pending.current = true;
    setChecking(true);
    setMessage(previous => previous?.type === "success" ? null : previous);
    setStatus(null);
    const latest = await readStatus();
    if (latest?.has9Router) setResetConfirmed(false);
    setSelectedApiKey({});
    setSelectedModel(latest?.model || "");
    setStatus(latest);
    setChecking(false);
    pending.current = false;
  };

  useEffect(() => {
    if (!isExpanded) return;
    checkStatus();
    fetchModelAliases();
  }, [isExpanded]);

  const fetchModelAliases = async () => {
    try {
      const res = await fetch("/api/models/alias", { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const data = await res.json();
      if (res.ok) setModelAliases(data.aliases || {});
    } catch {
      setModelAliases({});
    }
  };

  const writeSettings = async (reset) => {
    if (pending.current || !(reset ? canReset : canApply)) return;
    pending.current = true;
    const setBusy = reset ? setRestoring : setApplying;
    setBusy(true);
    setMessage(null);
    let acknowledged = false;
    let rejection;
    try {
      try {
        const res = await fetch(SETTINGS, {
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
          ...(reset ? { method: "DELETE" } : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ baseUrl: endpoint, ...keyFields(keyToUse), model: selectedModel.trim() }),
          }),
        });
        const data = await res.json();
        if (typeof data?.error === "string" && data.error.trim() && data.success == null) {
          rejection = REJECTIONS.get(res.status);
        }
        acknowledged = res.ok && data?.success === true && data.error == null;
      } catch {
        acknowledged = false;
      }
      if (rejection) setMessage({ type: "error", text: rejection });
      else if (!acknowledged) setMessage({ type: "uncertain", text: UNCERTAIN });
      setStatus(null);
      setChecking(true);
      const latest = await readStatus();
      // Reset can preserve unrelated options under openai-compatible.
      const matches = latest?.installed && (reset ? !latest.has9Router : latest.configured);
      setStatus(latest);
      if (rejection) return;
      if (!acknowledged || !matches) {
        setMessage({ type: "uncertain", text: UNCERTAIN });
        return;
      }
      setResetConfirmed(reset);
      if (reset) {
        setSelectedApiKey({});
        setSelectedModel("");
      } else {
        try {
          rememberEndpoint(endpoint, { tunnelPublicUrl, tailscaleUrl });
        } catch {
          setMessage({ type: "error", text: "Settings applied, but the endpoint preset could not be saved." });
          return;
        }
      }
      setMessage({ type: "success", text: reset ? "Settings reset successfully!" : "Settings applied successfully!" });
    } finally {
      setChecking(false);
      setBusy(false);
      pending.current = false;
    }
  };

  const getManualConfigs = () => {
    return [{
      filename: "auth.json",
      content: JSON.stringify({
        "openai-compatible": {
          type: "api-key",
          apiKey: "<API_KEY_FROM_DASHBOARD>",
          baseUrl: endpoint || "<ENDPOINT>",
          model: selectedModel || "provider/model-id",
        },
      }, null, 2),
    }];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/kilocode.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-green-500/10 text-green-600 dark:text-green-400 rounded-full">Connected</span>}
              {configStatus === "not_configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">Not configured</span>}
            </div>
            <p className="text-xs text-text-muted truncate">{tool.description}</p>
          </div>
        </div>
        <span className={`material-symbols-outlined text-text-muted text-[20px] transition-transform ${isExpanded ? "rotate-180" : ""}`}>expand_more</span>
      </div>

      {isExpanded && (
        <div className="mt-4 pt-4 border-t border-border flex flex-col gap-4">
          {message && (
            <p role="status" className={`text-xs ${message.type === "success" ? "text-green-600" : "text-red-600"}`}>
              {message.text}
            </p>
          )}
          {!checking && (!status || writeUncertain) && (
            <div className="flex items-center gap-2 text-sm text-text-muted">
              {writeUncertain
                ? "This check only reads Kilo Code, not VS Code. Changes remain disabled."
                : "Cannot verify Kilo Code settings. Changes are disabled."}
              <Button variant="outline" size="sm" onClick={checkStatus}>Check again</Button>
            </div>
          )}
          {(checking || applying || restoring) && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>{checking ? "Checking Kilo Code..." : "Updating Kilo Code..."}</span>
            </div>
          )}

          {!checking && status && !status.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Kilo Code not detected locally</p>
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
                  <p className="text-sm text-text-muted">Install Kilo Code from <a className="text-primary underline" href="https://kilocode.ai" target="_blank" rel="noreferrer">kilocode.ai</a> or VS Code extension marketplace.</p>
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
                    value={endpoint || (customBaseUrl ? "Invalid endpoint" : "")}
                    currentUrl={status?.baseUrl}
                    onChange={(value) => setCustomBaseUrl(value || "")}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                  />
                </div>

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect key={endpoint} value={apiKey} onChange={(key) => setSelectedApiKey({ endpoint, key })} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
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

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={() => writeSettings(false)} disabled={!canApply} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={() => writeSettings(true)} disabled={!canReset} loading={restoring}>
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
          title="Select Model for Kilo Code"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Kilo Code - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
