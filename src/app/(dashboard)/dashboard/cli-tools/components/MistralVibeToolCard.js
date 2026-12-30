"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "next/image";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect from "./ApiKeySelect";
import { VIBE_API_KEY_ENV_VAR, VIBE_DEFAULT_MAX_CONTEXT_LENGTH } from "@/lib/cliTools/mistralVibeConfig";

// Mistral Vibe Code CLI: an OpenAI-compatible client. We register 9router as a
// [[providers]] entry in ~/.vibe/config.toml, add the selected model under
// [[models]] (alias = model id) and point active_model at it. The key goes to
// ~/.vibe/.env under the env var the provider entry names — never into the TOML.
export default function MistralVibeToolCard({ tool, isExpanded, onToggle, baseUrl, apiKeys, activeProviders, cloudEnabled, initialStatus, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl }) {
  const [status, setStatus] = useState(initialStatus || null);
  const [seenInitialStatus, setSeenInitialStatus] = useState(initialStatus);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [selectedApiKey, setSelectedApiKey] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [maxContextLength, setMaxContextLength] = useState(String(VIBE_DEFAULT_MAX_CONTEXT_LENGTH));
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");

  // The batch status arrives once per page load; adopt a new value during render
  // instead of syncing it from an effect.
  if (initialStatus !== seenInitialStatus) {
    setSeenInitialStatus(initialStatus);
    setStatus(initialStatus || null);
  }

  // Fall back to the first dashboard key until the user picks one.
  const effectiveApiKey = selectedApiKey || apiKeys?.[0]?.key || "";

  const fetchModelAliases = useCallback(async () => {
    try {
      const res = await fetch("/api/models/alias");
      const data = await res.json();
      return res.ok ? data.aliases || null : null;
    } catch (error) {
      console.log("Error fetching model aliases:", error);
      return null;
    }
  }, []);

  const configStatus = !status?.installed ? null : status.has9Router ? "configured" : "not_configured";

  const getEffectiveBaseUrl = () => {
    const url = customBaseUrl || `${baseUrl}/v1`;
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const getDisplayUrl = () => customBaseUrl || `${baseUrl}/v1`;

  // Fetch-only helper: the effect subscribes with .then so setState never runs
  // synchronously inside the effect body, and apply/reset reuse it via checkStatus.
  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/cli-tools/mistral-vibe-settings");
      return await res.json();
    } catch (error) {
      return { installed: false, error: error.message };
    }
  }, []);

  const checkStatus = useCallback(async () => {
    setStatus(await loadStatus());
  }, [loadStatus]);

  useEffect(() => {
    if (!isExpanded) return;
    let cancelled = false;
    // Always re-check on expand so the badge reflects the file on disk.
    loadStatus().then((data) => {
      if (!cancelled) setStatus(data);
    });
    fetchModelAliases().then((aliases) => {
      if (!cancelled && aliases) setModelAliases(aliases);
    });
    return () => {
      cancelled = true;
    };
  }, [isExpanded, loadStatus, fetchModelAliases]);

  const getKeyToUse = () => {
    if (effectiveApiKey && effectiveApiKey.trim()) return effectiveApiKey;
    return cloudEnabled ? "" : "sk_9router";
  };

  const handleApply = async () => {
    setApplying(true);
    setMessage(null);
    try {
      const res = await fetch("/api/cli-tools/mistral-vibe-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: getEffectiveBaseUrl(),
          apiKey: getKeyToUse(),
          model: selectedModel,
          maxContextLength: Number(maxContextLength) || VIBE_DEFAULT_MAX_CONTEXT_LENGTH,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        rememberEndpoint(getEffectiveBaseUrl(), { tunnelPublicUrl, tailscaleUrl });
        setMessage({ type: "success", text: "Settings applied successfully!" });
        checkStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplying(false);
    }
  };

  const handleReset = async () => {
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch("/api/cli-tools/mistral-vibe-settings", { method: "DELETE" });
      const data = await res.json();
      if (res.ok) {
        setMessage({ type: "success", text: "Settings reset successfully!" });
        setSelectedModel("");
        checkStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to reset settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setRestoring(false);
    }
  };

  const getManualConfigs = () => {
    const keyToUse = getKeyToUse() || "<API_KEY_FROM_DASHBOARD>";
    const model = selectedModel || "provider/model-id";
    const ctx = Number(maxContextLength) || VIBE_DEFAULT_MAX_CONTEXT_LENGTH;
    return [
      {
        filename: "~/.vibe/config.toml",
        content: [
          "# Merge into your existing file — keep other [[providers]]/[[models]] entries.",
          `active_model = "${model}"`,
          "",
          "[[providers]]",
          'name = "9router"',
          `api_base = "${getEffectiveBaseUrl()}"`,
          `api_key_env_var = "${VIBE_API_KEY_ENV_VAR}"`,
          'api_style = "openai"',
          'backend = "generic"',
          "",
          "[[models]]",
          `name = "${model}"`,
          'provider = "9router"',
          `alias = "${model}"`,
          `max_context_length = ${ctx}`,
          "",
        ].join("\n"),
      },
      {
        filename: "~/.vibe/.env",
        content: `${VIBE_API_KEY_ENV_VAR}=${keyToUse}\n`,
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src={tool.image} alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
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
          {!status && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Mistral Vibe...</span>
            </div>
          )}

          {status && !status.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Mistral Vibe CLI not detected locally</p>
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
                  <p className="text-sm text-text-muted">
                    Install the Vibe Code CLI from{" "}
                    <a className="text-primary underline" href="https://docs.mistral.ai/vibe/code/cli" target="_blank" rel="noreferrer">docs.mistral.ai/vibe/code/cli</a>
                    {" "}(open source:{" "}
                    <a className="text-primary underline" href="https://github.com/mistralai/mistral-vibe" target="_blank" rel="noreferrer">mistralai/mistral-vibe</a>
                    ). Run <code className="font-mono">vibe --setup</code> once so <code className="font-mono">~/.vibe/</code> exists, then apply the settings here.
                  </p>
                </div>
              )}
            </div>
          )}

          {status?.installed && (
            <>
              <div className="flex flex-col gap-2">
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || getDisplayUrl()}
                    onChange={setCustomBaseUrl}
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
                  <ApiKeySelect value={effectiveApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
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

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Context Window</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <div className="relative w-full min-w-0">
                    <input type="number" min={1024} step={1024} value={maxContextLength} onChange={(e) => setMaxContextLength(e.target.value)} placeholder={String(VIBE_DEFAULT_MAX_CONTEXT_LENGTH)} className="h-9 w-full min-w-0 rounded-full pl-3 pr-3 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25" />
                  </div>
                  <span className="text-[11px] text-text-muted sm:col-span-3 sm:pl-[9.5rem]">Vibe needs max_context_length for models it does not know. Match the real context window of the model you route to.</span>
                </div>
              </div>

              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={handleApply} disabled={(!effectiveApiKey && (cloudEnabled && apiKeys.length > 0)) || !selectedModel} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={handleReset} disabled={restoring} loading={restoring}>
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
          title="Select Model for Mistral Vibe"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Mistral Vibe - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
