"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal, Tooltip } from "@/shared/components";
import Image from "next/image";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { claudeCompactConfig, isValidClaudeCompactModel } from "@/shared/constants/cliTools";

const CLOUD_URL = process.env.NEXT_PUBLIC_CLOUD_URL;
const COMPACT_MODEL = { alias: "compact", name: "Compact Model", placeholder: "Default (same as chat)" };

// Auto-compact window presets (CLAUDE_CODE_AUTO_COMPACT_WINDOW, valid 100K–1M).
// UI shows the round number; the value written is nudged down 2K to stay safely
// under the upstream hard cap.
const CONTEXT_OPTIONS = [
  { label: "Default", value: "" },
  { label: "200K", value: "198000" },
  { label: "300K", value: "298000" },
  { label: "500K", value: "498000" },
  { label: "700K", value: "698000" },
];

// Claude Code assumes a model's window is 200K unless the name carries the `[1m]`
// marker, which is why the 1M auto-compact preset only takes effect once the
// marker is applied.

export default function ClaudeToolCard({
  tool,
  isExpanded,
  onToggle,
  activeProviders,
  modelMappings,
  onModelMappingChange,
  baseUrl,
  hasActiveProviders,
  apiKeys,
  cloudEnabled,
  initialStatus,
  tunnelEnabled,
  tunnelPublicUrl,
  tailscaleEnabled,
  tailscaleUrl,
}) {
  const [claudeStatus, setClaudeStatus] = useState(initialStatus || null);
  const [checkingClaude, setCheckingClaude] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [currentEditingAlias, setCurrentEditingAlias] = useState(null);
  const [selectedApiKey, setSelectedApiKey] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [ccFilterNaming, setCcFilterNaming] = useState(false);
  const [exaMcpEnabled, setExaMcpEnabled] = useState(false);
  const [claudeClassifierCompat, setClaudeClassifierCompat] = useState("off");
  const [claudeClassifierCompatLoading, setClaudeClassifierCompatLoading] = useState(false);
  const [autoCompactWindow, setAutoCompactWindow] = useState("");
  const [oneMContext, setOneMContext] = useState(false);
  const hasInitializedModels = useRef(false);

  // Claude Code only string-matches the marker against the model name, so it
  // applies to any id — the user decides which models are worth declaring as 1M.
  // Stripping first keeps repeated toggles from stacking `[1m][1m]`.
  const withContextMarker = (value, enabled) => {
    const { model } = stripModelContextMarker(value);
    return enabled ? `${model}[1m]` : model;
  };

  // Rewrite the mappings in place on toggle, so the inputs show what will be
  // written without waiting for Apply.
  const handleOneMContextToggle = (enabled) => {
    setOneMContext(enabled);
    tool.defaultModels.forEach((model) => {
      const current = modelMappings[model.alias];
      if (current) onModelMappingChange(model.alias, withContextMarker(current, enabled));
    });
  };

  const currentBaseUrl = claudeStatus?.settings?.env?.ANTHROPIC_BASE_URL || "";

  const getConfigStatus = () => {
    if (!claudeStatus?.installed) return null;
    const currentUrl = claudeStatus.settings?.env?.ANTHROPIC_BASE_URL;
    if (!currentUrl) return "not_configured";
    if (matchKnownEndpoint(currentUrl, { tunnelPublicUrl, tailscaleUrl, cloudUrl: cloudEnabled ? CLOUD_URL : null })) return "configured";
    return "other";
  };

  const configStatus = getConfigStatus();

  useEffect(() => {
    if (apiKeys?.length > 0 && !selectedApiKey) {
      setSelectedApiKey(apiKeys[0].key);
    }
  }, [apiKeys, selectedApiKey]);

  useEffect(() => {
    if (initialStatus) {
      setClaudeStatus(initialStatus);
      setExaMcpEnabled(!!initialStatus.exaMcpEnabled);
    }
  }, [initialStatus]);

  useEffect(() => {
    const v = claudeStatus?.settings?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    setAutoCompactWindow(v || "");
  }, [claudeStatus?.settings?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW]);

  useEffect(() => {
    const env = claudeStatus?.settings?.env;
    if (!env) return;
    setOneMContext(tool.defaultModels.some((model) => env[model.envKey]?.endsWith("[1m]")));
  }, [claudeStatus?.settings?.env, tool.defaultModels]);

  useEffect(() => {
    if (isExpanded) {
      if (!claudeStatus) checkClaudeStatus();
      fetchModelAliases();
    }
  }, [isExpanded]);

  useEffect(() => {
    fetch("/api/settings").then(r => r.json()).then(data => {
      setCcFilterNaming(!!data.ccFilterNaming);
    }).catch(() => {});
  }, []);

  const handleCcFilterNamingToggle = async (e) => {
    const value = e.target.checked;
    setCcFilterNaming(value);
    await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ccFilterNaming: value }),
    }).catch(() => {});
  };

  useEffect(() => {
    fetch("/api/settings").then(r => r.json()).then(data => {
      const v = data?.claudeClassifierCompat;
      setClaudeClassifierCompat(v === "auto" || v === "always" ? v : "off");
    }).catch(() => {});
  }, []);

  const CLASSIFIER_COMPAT_MODES = ["off", "auto", "always"];
  const CLASSIFIER_COMPAT_STYLES = {
    off: "bg-black/5 dark:bg-white/5 text-text-muted border-border",
    auto: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 border-yellow-500/40",
    always: "bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/40",
  };

  const handleClassifierCompatCycle = async () => {
    const next = CLASSIFIER_COMPAT_MODES[(CLASSIFIER_COMPAT_MODES.indexOf(claudeClassifierCompat) + 1) % CLASSIFIER_COMPAT_MODES.length];
    const previous = claudeClassifierCompat;
    setClaudeClassifierCompat(next);
    setClaudeClassifierCompatLoading(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeClassifierCompat: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      setClaudeClassifierCompat(previous);
    } finally {
      setClaudeClassifierCompatLoading(false);
    }
  };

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
    if (claudeStatus?.installed && !hasInitializedModels.current) {
      hasInitializedModels.current = true;
      const env = claudeStatus.settings?.env || {};

      tool.defaultModels.forEach((model) => {
        if (model.envKey) {
          // Kept verbatim (marker included) so the input matches what is on disk;
          // withContextMarker strips before appending, so re-applying cannot double it.
          const value = env[model.envKey] || model.defaultValue || "";
          // Only sync initial values from file once
          if (value) {
            onModelMappingChange(model.alias, value);
          }
        }
      });
      onModelMappingChange(COMPACT_MODEL.alias, claudeStatus.compactModel || "");
      // Restore key from settings.json; ApiKeySelect matches it against saved presets
      const tokenFromFile = env.ANTHROPIC_AUTH_TOKEN;
      if (tokenFromFile) {
        setSelectedApiKey(tokenFromFile);
      }
    }
  }, [claudeStatus, apiKeys, tool.defaultModels, onModelMappingChange]);

  const checkClaudeStatus = async () => {
    setCheckingClaude(true);
    try {
      const res = await fetch("/api/cli-tools/claude-settings");
      const data = await res.json();
      setClaudeStatus(data);
      setExaMcpEnabled(!!data.exaMcpEnabled);
    } catch (error) {
      setClaudeStatus({ installed: false, error: error.message });
    } finally {
      setCheckingClaude(false);
    }
  };

  const getEffectiveBaseUrl = () => {
    const url = customBaseUrl || baseUrl;
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const getDisplayUrl = () => {
    const url = customBaseUrl || baseUrl;
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const compactModel = modelMappings[COMPACT_MODEL.alias]?.trim() || "";
  const invalidCompactModel = compactModel !== "" && !isValidClaudeCompactModel(compactModel);

  const buildEnv = (key) => {
    const env = { ANTHROPIC_BASE_URL: getEffectiveBaseUrl() };
    if (key) env.ANTHROPIC_AUTH_TOKEN = key;
    tool.defaultModels.forEach((model) => {
      const targetModel = modelMappings[model.alias];
      if (targetModel && model.envKey) env[model.envKey] = targetModel;
    });
    if (autoCompactWindow) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = autoCompactWindow;
    return env;
  };

  const handleApplySettings = async () => {
    setApplying(true);
    setMessage(null);
    try {
      const keyToUse = selectedApiKey?.trim()
        || (apiKeys?.length > 0 ? apiKeys[0].key : null)
        || (!cloudEnabled ? "sk_9router" : null);
      const env = buildEnv(keyToUse);
      const res = await fetch("/api/cli-tools/claude-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env, exaMcpEnabled, autoCompactWindow, compactModel }),
      });
      const data = await res.json();
      if (res.ok) {
        rememberEndpoint(getEffectiveBaseUrl(), { tunnelPublicUrl, tailscaleUrl });
        const restart = compactModel !== (claudeStatus?.compactModel || "");
        setMessage({ type: "success", text: restart ? "Settings applied. Restart Claude Code for the Compact Model change." : "Settings applied successfully!" });
        await checkClaudeStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplying(false);
    }
  };

  const handleResetSettings = async () => {
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch("/api/cli-tools/claude-settings", { method: "DELETE" });
      const data = await res.json();
      if (res.ok) {
        setMessage({ type: "success", text: "Settings reset successfully!" });
        tool.defaultModels.forEach((model) => onModelMappingChange(model.alias, model.defaultValue || ""));
        onModelMappingChange(COMPACT_MODEL.alias, "");
        await checkClaudeStatus();
        setSelectedApiKey("");
        setExaMcpEnabled(false);
        setAutoCompactWindow("");
        setOneMContext(false);
      } else {
        setMessage({ type: "error", text: data.error || "Failed to reset settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setRestoring(false);
    }
  };

  const openModelSelector = (alias) => {
    setCurrentEditingAlias(alias);
    setModalOpen(true);
  };

  const handleModelSelect = (model) => {
    if (currentEditingAlias) onModelMappingChange(currentEditingAlias, model.value);
  };

  // Generate settings.json content for manual copy
  const getManualConfigs = () => {
    const keyToUse = (selectedApiKey && selectedApiKey.trim())
      ? selectedApiKey
      : (!cloudEnabled ? "sk_9router" : "<API_KEY_FROM_DASHBOARD>");
    const compact = compactModel && !invalidCompactModel
      ? claudeCompactConfig(compactModel, claudeStatus?.settings || {})
      : {};
    const env = { ...buildEnv(keyToUse), ...compact.env };

    return [
      {
        filename: "~/.claude/settings.json",
        content: JSON.stringify({ hasCompletedOnboarding: true, ...compact, env }, null, 2),
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/claude.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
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
          {checkingClaude && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Claude CLI...</span>
            </div>
          )}

          {!checkingClaude && claudeStatus && !claudeStatus.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Claude CLI not detected locally</p>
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
                      <code className="block px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs">npm install -g @anthropic-ai/claude-code</code>
                    </div>
                    <p className="text-text-muted">After installation, run <code className="px-1 bg-black/5 dark:bg-white/5 rounded">claude</code> to verify.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {!checkingClaude && claudeStatus?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {/* Endpoint (selector) */}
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
                    currentUrl={currentBaseUrl}
                  />
                </div>

                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect value={selectedApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                {/* Model Mappings */}
                {[...tool.defaultModels, COMPACT_MODEL].map((model) => (
                  <div key={model.alias} className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <label htmlFor={`claude-${model.alias}`} className="text-xs font-medium text-text-muted sm:text-right">{model.name}</label>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="relative flex-1 min-w-0">
                        <input
                          id={`claude-${model.alias}`}
                          type="text"
                          value={modelMappings[model.alias] || ""}
                          onChange={(e) => onModelMappingChange(model.alias, e.target.value)}
                          placeholder={model.placeholder || "provider/model-id"}
                          aria-invalid={model === COMPACT_MODEL && invalidCompactModel}
                          className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                        />
                        {modelMappings[model.alias] && (
                          <button
                            onClick={() => onModelMappingChange(model.alias, "")}
                            className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
                            title="Clear"
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                          </button>
                        )}
                      </div>
                      <button
                        onClick={() => openModelSelector(model.alias)}
                        disabled={!hasActiveProviders}
                        className={`h-9 rounded-full px-3 text-xs transition-colors whitespace-nowrap shrink-0 ${
                          hasActiveProviders
                            ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer"
                            : "lg-inset opacity-50 cursor-not-allowed"
                        }`}
                      >
                        Select
                      </button>
                    </div>
                  </div>
                ))}

                {compactModel && (
                  <p className={`text-xs sm:pl-[10rem] ${invalidCompactModel ? "text-red-500" : "text-text-muted"}`} role={invalidCompactModel ? "alert" : undefined}>
                    {invalidCompactModel
                      ? "Enter a valid model ID or combo name."
                      : "Claude Code 2.1.273+ sends the conversation to this model for compaction. Choose a trusted model with enough context. Background precomputation will be disabled."}
                  </p>
                )}

                {/* Auto-compact window */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Auto-compact</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <select value={autoCompactWindow} onChange={(e) => setAutoCompactWindow(e.target.value)} className="h-9 w-full min-w-0 rounded-full px-3 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25">
                    {CONTEXT_OPTIONS.map((opt) => (
                      <option key={opt.label} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>

                {/* 1M context */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 sm:grid sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">1M context</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" checked={oneMContext} onChange={(e) => handleOneMContextToggle(e.target.checked)} className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0" />
                    <span className="text-xs text-text-muted">Append [1m] to the model name</span>
                    <Tooltip text="Claude Code otherwise assumes a 200K window, which clamps the auto-compact window above. Applied to every mapped model — only enable it for models that really accept 1M.">
                      <span className="material-symbols-outlined text-text-muted cursor-help" style={{ fontSize: "14px" }}>info</span>
                    </Tooltip>
                  </label>
                </div>

                {/* CC Filter Naming */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 sm:grid sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Filter naming</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" checked={ccFilterNaming} onChange={handleCcFilterNamingToggle} className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0" />
                    <span className="text-xs text-text-muted">Filter naming requests</span>
                    <Tooltip text="Intercepts Claude Code's topic-naming requests and returns a fake response locally, saving API tokens.">
                      <span className="material-symbols-outlined text-text-muted cursor-help" style={{ fontSize: "14px" }}>info</span>
                    </Tooltip>
                  </label>
                </div>

                {/* Exa MCP — ~/.claude.json mcpServers (not settings.json) */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 sm:grid sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Web Search</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" checked={exaMcpEnabled} onChange={(e) => setExaMcpEnabled(e.target.checked)} className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0" />
                    <span className="text-xs text-text-muted">Exa MCP</span>
                    <Tooltip text="Injects Exa MCP into ~/.claude.json so non-Claude models gain web search. Restart Claude Code after Apply.">
                      <span className="material-symbols-outlined text-text-muted cursor-help" style={{ fontSize: "14px" }}>info</span>
                    </Tooltip>
                  </label>
                </div>

                {/* Claude Code auto-permission classifier compat */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-xs font-semibold text-text-main sm:text-right sm:text-sm">Classifier</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-text-muted">Auto-allow classifier</span>
                    <Tooltip text="Claude Code --permission-mode auto sends an internal security-classifier request. When routed to a cheap model that returns empty content, every gated action (Bash, Edit, WebFetch) fails closed. auto and always detect the security-monitor marker and answer that request locally with a synthetic ALLOW, without calling upstream. off never mutates traffic.">
                      <span className="material-symbols-outlined text-text-muted text-[14px] cursor-help">info</span>
                    </Tooltip>
                  </div>
                  <button
                    type="button"
                    onClick={handleClassifierCompatCycle}
                    disabled={claudeClassifierCompatLoading}
                    className={`shrink-0 rounded border px-2 py-1 text-[10px] font-medium uppercase tracking-wide transition-colors disabled:opacity-50 ${CLASSIFIER_COMPAT_STYLES[claudeClassifierCompat]}`}
                  >
                    {claudeClassifierCompat}
                  </button>
                </div>
              </div>

              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="md" onClick={handleApplySettings} disabled={!hasActiveProviders || invalidCompactModel || restoring} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="secondary" size="md" onClick={handleResetSettings} disabled={!claudeStatus?.has9Router || applying} loading={restoring}>
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="md" disabled={invalidCompactModel} onClick={() => setShowManualConfigModal(true)}>
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {modalOpen && (
        <ModelSelectModal isOpen={modalOpen} onClose={() => setModalOpen(false)} onSelect={handleModelSelect} selectedModel={currentEditingAlias ? modelMappings[currentEditingAlias] : null} activeProviders={activeProviders} modelAliases={modelAliases} title={`Select model for ${currentEditingAlias}`} />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Claude CLI - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
