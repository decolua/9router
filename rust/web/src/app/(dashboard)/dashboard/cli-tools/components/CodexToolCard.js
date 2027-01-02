"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import ProviderIcon from "@/shared/components/ProviderIcon";
import BaseUrlSelect from "./BaseUrlSelect";
import ApiKeySelect, { keyFields, firstActiveKey } from "./ApiKeySelect";
import { deriveProfileNameFromModel, getCurrentCodexProviderSettings } from "./codexConfig";

const SETTINGS = "/api/cli-tools/codex-settings";

function normalizeEndpoint(value) {
  const url = String(value || "").trim().replace(/\/+$/, "");
  return url ? (url.endsWith("/v1") ? url : `${url}/v1`) : "";
}

function configState(status) {
  if (!status || status.error || typeof status.installed !== "boolean") return "unknown";
  if (!status.installed) return "missing";
  const info = status.codex;
  if (typeof status.has9Router !== "boolean" || !info ||
      [info.isActive, info.hasBaseUrl, info.hasSubagentModel].some(value => typeof value !== "boolean") ||
      [info.activeModel, info.subagentModel].some(value => value !== null && (typeof value !== "string" || !value.trim())) ||
      (!status.has9Router && (info.isActive || info.hasBaseUrl)) ||
      (!info.hasSubagentModel && info.subagentModel)) return "unknown";
  if (!status.has9Router) return "not_configured";
  return info.isActive && info.hasBaseUrl ? "configured" : "other";
}

export default function CodexToolCard({ tool, isExpanded, onToggle, baseUrl, apiKeys, activeProviders, initialStatus, tunnelEnabled, tunnelPublicUrl, tailscaleEnabled, tailscaleUrl }) {
  const [codexStatus, setCodexStatus] = useState(initialStatus || null);
  const [checkingCodex, setCheckingCodex] = useState(true);
  const busy = useRef(false);
  const requested = useRef(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [selectedApiKey, setSelectedApiKey] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [subagentModel, setSubagentModel] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [subagentModalOpen, setSubagentModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [profiles, setProfiles] = useState([]);
  const [aliasInput, setAliasInput] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [deletingProfile, setDeletingProfile] = useState(null);
  const [copiedCommand, setCopiedCommand] = useState("");

  useEffect(() => {
    if (!requested.current && initialStatus) setCodexStatus(initialStatus);
  }, [initialStatus]);

  useEffect(() => {
    if (isExpanded) {
      if (!requested.current) checkCodexStatus();
      fetchModelAliases();
      fetchProfiles();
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

  const fetchProfiles = async () => {
    try {
      const res = await fetch("/api/cli-tools/codex-profiles");
      const data = await res.json();
      if (res.ok) setProfiles(data.profiles || []);
    } catch (error) {
      console.log("Error fetching codex profiles:", error);
    }
  };

  const handleModelSelectForAlias = (model) => {
    setProfileModalOpen(false);
    const selectedModelId = model?.value || model?.id;
    if (!selectedModelId) return;

    setModelInput(selectedModelId);
    const providerName = model?.provider || (selectedModelId.includes("/") ? selectedModelId.split("/")[0] : selectedModelId);
    const existingNames = profiles.map((p) => p.name);
    setAliasInput(deriveProfileNameFromModel(providerName, existingNames));
  };

  const handleAddProfileWithAlias = async () => {
    const cleanAlias = aliasInput.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    const cleanModel = modelInput.trim();
    if (!cleanAlias || !cleanModel) return;

    setCreatingProfile(true);
    try {
      const res = await fetch("/api/cli-tools/codex-profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cleanAlias,
          model: cleanModel,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setAliasInput("");
        setModelInput("");
        fetchProfiles();
      } else {
        setMessage({ type: "error", text: "Failed to add model" });
      }
    } catch {
      setMessage({ type: "error", text: "Failed to add model" });
    } finally {
      setCreatingProfile(false);
    }
  };

  const handleDeleteProfile = async (name) => {
    setDeletingProfile(name);
    try {
      const res = await fetch("/api/cli-tools/codex-profiles", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (res.ok) fetchProfiles();
    } catch (error) {
      console.log("Error deleting codex profile:", error);
    } finally {
      setDeletingProfile(null);
    }
  };

  const handleCopyCommand = async (cmd) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCommand(cmd);
      setTimeout(() => setCopiedCommand(""), 2000);
    } catch (e) {
      console.log("Copy failed", e);
    }
  };

  const configStatus = configState(codexStatus);
  const info = codexStatus?.codex;
  const currentBaseUrl = getCurrentCodexProviderSettings(codexStatus?.config).baseUrl;
  const endpoint = normalizeEndpoint(customBaseUrl || currentBaseUrl || baseUrl);
  const saveEndpoint = normalizeEndpoint(currentBaseUrl);
  const keepExistingKey = !!saveEndpoint && endpoint === saveEndpoint && !selectedApiKey;
  const mainModel = selectedModel.trim();
  const subagentOverride = subagentModel.trim() === mainModel ? "" : subagentModel.trim();
  const hiddenSubagent = info?.hasSubagentModel && !info.subagentModel;
  const changes = {};
  if (mainModel !== (info?.activeModel || "")) changes.model = mainModel;
  if (subagentOverride !== (info?.subagentModel || "")) changes.subagentModel = subagentOverride;
  const subagentOnly = info?.activeModel === null && !mainModel && changes.subagentModel !== undefined;
  const canApply = !checkingCodex && !applying && !restoring &&
    ["configured", "other", "not_configured"].includes(configStatus) && !!endpoint &&
    (selectedApiKey ? !!mainModel && (!hiddenSubagent || !!subagentOverride)
      : keepExistingKey && (!!mainModel || subagentOnly));

  useEffect(() => {
    setCustomBaseUrl(getCurrentCodexProviderSettings(codexStatus?.config).baseUrl || "");
  }, [codexStatus?.config]);

  useEffect(() => {
    if (configStatus !== "not_configured" || selectedApiKey || customBaseUrl) return;
    const key = firstActiveKey(apiKeys);
    if (key) setSelectedApiKey(key);
  }, [configStatus, apiKeys, selectedApiKey, customBaseUrl]);

  const checkCodexStatus = async () => {
    requested.current = true;
    setCheckingCodex(true);
    try {
      const res = await fetch(SETTINGS, { cache: "no-store", redirect: "error" });
      const data = res.ok ? await res.json() : null;
      if (configState(data) === "unknown") throw new Error();
      setCodexStatus(data);
      setSelectedModel(data.codex?.activeModel || "");
      setSubagentModel(data.codex?.subagentModel === data.codex?.activeModel ? "" : data.codex?.subagentModel || "");
    } catch {
      setCodexStatus(null);
    } finally {
      setCheckingCodex(false);
    }
  };

  const saveSettings = async (reset) => {
    if (busy.current || checkingCodex || (reset ? !codexStatus?.has9Router : !canApply)) return;
    if (reset && !window.confirm("Restore the previous Codex settings?")) return;
    busy.current = true;
    const setPending = reset ? setRestoring : setApplying;
    setPending(true);
    setMessage(null);
    try {
      const options = { method: reset ? "DELETE" : "POST", redirect: "error", headers: { "Content-Type": "application/json" } };
      if (reset) {
        options.body = JSON.stringify({ confirm: true });
      } else {
        options.body = JSON.stringify(selectedApiKey ? {
          baseUrl: endpoint,
          ...keyFields(selectedApiKey),
          model: mainModel,
          subagentModel: subagentOverride,
        } : {
          updateModelsOnly: true,
          ...(mainModel ? { model: mainModel } : {}),
          ...(changes.subagentModel !== undefined ? { subagentModel: changes.subagentModel } : {}),
        });
      }
      const res = await fetch(SETTINGS, options);
      if (reset && res.status === 409) {
        setMessage({ type: "error", text: "Reset refused. No settings were changed by this request." });
        return;
      }
      if (!res.ok || (await res.json())?.success !== true) throw new Error();
      setMessage({ type: "success", text: reset ? "Reset completed. Restoring model settings can leave 9Router configured. Check the current status." : "Settings applied successfully!" });
    } catch {
      setMessage({ type: "error", text: "Could not confirm the change. Check the current settings before trying again." });
    } finally {
      await checkCodexStatus();
      setPending(false);
      busy.current = false;
    }
  };

  const handleModelSelect = (model) => {
    setSelectedModel(model.value);
    setModalOpen(false);
  };

  const getManualConfigs = () => {
    let configContent = `# 9Router Configuration for Codex CLI
model = ${JSON.stringify(mainModel || "<MODEL>")}
model_provider = "9router"

[model_providers.9router]
name = "9Router"
base_url = "<ENDPOINT>/v1"
wire_api = "responses"

[model_providers.9router.http_headers]
Authorization = "Bearer <API_KEY_FROM_DASHBOARD>"
`;
    if (subagentOverride) {
      configContent += `
[agents]
default_subagent_model = ${JSON.stringify(subagentOverride)}
`;
    }

    return [
      {
        filename: "~/.codex/config.toml",
        content: configContent,
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/codex.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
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
          {message && (
            <div role="status" className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
              <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
              <span>{message.text}</span>
            </div>
          )}

          {checkingCodex && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Codex CLI...</span>
            </div>
          )}

          {!checkingCodex && configStatus === "missing" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Codex CLI not detected locally</p>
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
                      <p className="text-text-muted mb-1">macOS / Linux / Windows:</p>
                      <code className="block px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs">npm install -g @openai/codex</code>
                    </div>
                    <p className="text-text-muted">After installation, run <code className="px-1 bg-black/5 dark:bg-white/5 rounded">codex</code> to verify.</p>
                    <div className="pt-2 border-t border-border">
                      <p className="text-text-muted text-xs">
                        Codex reads custom providers from <code className="px-1 bg-black/5 dark:bg-white/5 rounded">~/.codex/config.toml</code>.
                        Click &quot;Apply&quot; to auto-configure.
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {!checkingCodex && configStatus === "unknown" && (
            <div role="alert" className="text-sm text-red-600">
              Cannot verify Codex settings. Changes are disabled.
              <Button variant="secondary" size="sm" onClick={checkCodexStatus}>Retry</Button>
            </div>
          )}

          {!checkingCodex && configStatus !== "unknown" && codexStatus?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {/* Endpoint (selector) */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || currentBaseUrl || normalizeEndpoint(baseUrl)}
                    onChange={url => {
                      setCustomBaseUrl(url);
                      if (normalizeEndpoint(url) !== endpoint) setSelectedApiKey("");
                    }}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={currentBaseUrl}
                  />
                </div>

                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect value={selectedApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} />
                </div>
                {keepExistingKey && <p className="text-xs text-text-muted sm:pl-[10rem]">Leave blank to keep the current token for this endpoint.</p>}
                {hiddenSubagent && (
                  <p role="status" className="text-xs text-text-muted">
                    The saved subagent model is hidden. Select a replacement before changing models.
                  </p>
                )}
                {[
                  { label: "Model", value: selectedModel, onChange: setSelectedModel, open: setModalOpen, placeholder: info?.activeModel === null ? "Leave blank to keep current model" : "provider/model-id" },
                  { label: "Subagent Model", value: subagentModel, onChange: setSubagentModel, open: setSubagentModalOpen, placeholder: hiddenSubagent ? "Saved model hidden" : "Use main model" },
                ].map(({ label, value, onChange, open, placeholder }) => (
                  <div key={label} className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">{label}</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="relative min-w-0 flex-1">
                        <input
                          type="text"
                          aria-label={label}
                          value={value}
                          onChange={(e) => onChange(e.target.value)}
                          placeholder={placeholder}
                          className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                        />
                        {value && (
                          <button
                            onClick={() => onChange("")}
                            className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
                            title={`Clear ${label}`}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                          </button>
                        )}
                      </div>
                      <button
                        onClick={() => open(true)}
                        disabled={!activeProviders?.length}
                        className={`h-9 shrink-0 whitespace-nowrap rounded-full px-3 text-xs transition-colors lg-inset ${activeProviders?.length ? "text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed"}`}
                      >
                        Select Model
                      </button>
                    </div>
                  </div>
                ))}
                {subagentOverride.includes("/") && (
                  <p className="text-xs text-yellow-600 dark:text-yellow-400 sm:pl-[10rem]" role="status">
                    Codex may reject a prefixed subagent model. Clear this field to use the main model.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="md" onClick={() => saveSettings(false)} disabled={!canApply} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={() => saveSettings(true)} disabled={!codexStatus.has9Router || restoring || applying} loading={restoring}>
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="md" onClick={() => setShowManualConfigModal(true)}>
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>Manual Config
                </Button>
              </div>

              {/* Additional Models */}
              <div className="mt-4 pt-4 border-t border-border flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-text-main flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-[16px] text-primary">layers</span>
                      Additional Models
                    </span>
                    {profiles.length > 0 && (
                      <span className="px-1.5 py-0.2 bg-brand-500/10 text-primary text-[10px] font-medium rounded-full">
                        {profiles.length}
                      </span>
                    )}
                  </div>
                </div>

                {/* Quick Add Model bar */}
                <div className="flex flex-col gap-1.5 p-2.5 bg-surface/40 border border-border rounded-lg">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[10rem_1fr_auto_auto] sm:items-center">
                    <input
                      type="text"
                      value={aliasInput}
                      onChange={(e) => setAliasInput(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}
                      placeholder="Alias (e.g. claude)"
                      className="h-9 w-full min-w-0 rounded-full px-3 font-mono text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                      onKeyDown={(e) => e.key === "Enter" && handleAddProfileWithAlias()}
                    />
                    <div className="relative w-full min-w-0">
                      <input
                        type="text"
                        value={modelInput}
                        onChange={(e) => {
                          const val = e.target.value;
                          setModelInput(val);
                          const provider = val.includes("/") ? val.split("/")[0] : val;
                          setAliasInput(deriveProfileNameFromModel(provider, profiles.map((p) => p.name)));
                        }}
                        placeholder="provider/model-id"
                        className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                        onKeyDown={(e) => e.key === "Enter" && handleAddProfileWithAlias()}
                      />
                      {modelInput && (
                        <button
                          onClick={() => setModelInput("")}
                          className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
                          title="Clear"
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                        </button>
                      )}
                    </div>
                    <button
                      onClick={() => setProfileModalOpen(true)}
                      disabled={!activeProviders?.length}
                      className={`w-full sm:w-auto h-9 rounded-full px-3 text-xs transition-colors whitespace-nowrap sm:shrink-0 ${
                        activeProviders?.length
                          ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer"
                          : "opacity-50 cursor-not-allowed border-border"
                      }`}
                    >
                      Select Model
                    </button>
                    <Button
                      variant="primary"
                      size="md"
                      onClick={handleAddProfileWithAlias}
                      disabled={!aliasInput.trim() || !modelInput.trim() || creatingProfile}
                      loading={creatingProfile}
                      className="whitespace-nowrap"
                    >
                      <span className="material-symbols-outlined text-[15px] mr-1">add</span>
                      Add
                    </Button>
                  </div>
                </div>

                {profiles.length === 0 ? (
                  <div className="flex flex-col items-center justify-center p-4 border border-dashed border-border rounded-lg text-center bg-surface/30">
                    <span className="material-symbols-outlined text-[20px] text-text-muted mb-1 opacity-60">
                      terminal
                    </span>
                    <p className="text-xs text-text-muted">
                      Only the main model is active. Add an alias above to configure more models for Codex CLI.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {profiles.map((p) => {
                      const providerId = p.model.includes("/") ? p.model.split("/")[0] : p.name;
                      const isCopied = copiedCommand === p.command;
                      return (
                        <div
                          key={p.name}
                          className="flex items-center justify-between gap-2 p-2.5 bg-surface/50 border border-border hover:border-border-hover rounded-lg transition-colors group"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="size-6 flex items-center justify-center shrink-0 rounded bg-black/5 dark:bg-white/5 p-0.5">
                              <ProviderIcon providerId={providerId} size={18} fallbackText={p.name.slice(0, 2).toUpperCase()} />
                            </div>
                            <div className="min-w-0 flex flex-col">
                              <span className="font-medium text-xs text-text-main truncate">
                                {p.name}
                              </span>
                              <span className="text-[11px] text-text-muted truncate font-mono">
                                {p.model}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => handleCopyCommand(p.command)}
                              className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-mono border transition-all ${
                                isCopied
                                  ? "bg-green-500/10 border-green-500/30 text-green-600 dark:text-green-400"
                                  : "bg-surface border-border text-text-muted hover:text-text-main hover:border-brand-500/50 cursor-pointer"
                              }`}
                              title="Click to copy command"
                            >
                              <span className="material-symbols-outlined text-[13px]">
                                {isCopied ? "check" : "terminal"}
                              </span>
                              <span className="hidden md:inline">{p.command}</span>
                              <span className="md:hidden">copy</span>
                            </button>

                            <button
                              type="button"
                              aria-label={`Delete profile ${p.name}`}
                              onClick={() => handleDeleteProfile(p.name)}
                              disabled={deletingProfile === p.name}
                              className="p-1 text-text-muted hover:text-red-500 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity rounded"
                              title="Delete model"
                            >
                              <span className="material-symbols-outlined text-[15px]">close</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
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
          title="Select Model for Codex"
        />
      )}

      {subagentModalOpen && (
        <ModelSelectModal
          isOpen={subagentModalOpen}
          onClose={() => setSubagentModalOpen(false)}
          onSelect={(model) => { setSubagentModel(model.value); setSubagentModalOpen(false); }}
          selectedModel={subagentModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Subagent Model for Codex"
        />
      )}

      {profileModalOpen && (
        <ModelSelectModal
          isOpen={profileModalOpen}
          onClose={() => setProfileModalOpen(false)}
          onSelect={handleModelSelectForAlias}
          selectedModel={modelInput}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Model for Codex CLI"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Codex CLI - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
