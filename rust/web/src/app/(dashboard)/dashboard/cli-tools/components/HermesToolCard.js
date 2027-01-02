"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "@/image.jsx";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint, readPresets } from "./cliEndpointPresets";
import ApiKeySelect, { keyFields, previewKey, cliKeyFor } from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";
import { CLI_TOOLS } from "@/shared/constants/cliTools";

const ENDPOINT = "/api/cli-tools/hermes-settings";
const HERMES_ROLES = CLI_TOOLS.hermes?.roles || [];

export default function HermesToolCard({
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
  const [hermesStatus, setHermesStatus] = useState(initialStatus?.installed === false ? initialStatus : null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [chosenKey, setSelectedApiKey] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [roleModels, setRoleModels] = useState({});
  const [modalTarget, setModalTarget] = useState("default");
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [profiles, setProfiles] = useState([]);
  const [activeProfile, setActiveProfile] = useState("default");
  const [applyingAll, setApplyingAll] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState("");
  // Audio transcription via 9router: stt.provider "openai" + base_url override points
  // Hermes' speech-to-text at /v1/audio/transcriptions (per-profile, saved with Apply).
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [sttModel, setSttModel] = useState("");
  const requestId = useRef(0);
  const profilesRequestId = useRef(0);
  const draftProfile = useRef(null);
  const busy = applying || applyingAll || restoring;
  const ready = !checking && hermesStatus?.installed && hermesStatus.profile?.name === activeProfile;

  const currentBaseUrl = hermesStatus?.settings?.model?.base_url || "";

  const getConfigStatus = () => {
    if (!hermesStatus?.installed) return null;
    const cfg = hermesStatus.settings?.model;
    if (!cfg?.base_url) return "not_configured";
    if (matchKnownEndpoint(cfg.base_url, { tunnelPublicUrl, tailscaleUrl })) return "configured";
    return "other";
  };

  const configStatus = getConfigStatus();

  // Same three-state rule as the header badge, evaluated per profile from the list payload.
  const profileStatus = (p) => {
    if (p.has9Router || (p.baseUrl && matchKnownEndpoint(p.baseUrl, { tunnelPublicUrl, tailscaleUrl }))) return "configured";
    if (p.baseUrl) return "other";
    return "not_configured";
  };

  const STATUS_DOT = {
    configured: "bg-green-500",
    other: "bg-blue-500",
    not_configured: "bg-yellow-500",
  };
  const STATUS_LABEL = {
    configured: "Connected",
    other: "Other endpoint",
    not_configured: "Not configured",
  };

  useEffect(() => {
    if (!requestId.current && !draftProfile.current && initialStatus &&
        (initialStatus.installed === false || initialStatus.profile?.name === "default")) {
      loadProfile("default", initialStatus);
    }
  }, [initialStatus]);

  const fetchProfiles = async () => {
    const id = ++profilesRequestId.current;
    try {
      const res = await fetch("/api/cli-tools/hermes-profiles");
      const data = await res.json();
      if (res.ok && id === profilesRequestId.current) setProfiles(data.profiles || []);
    } catch (error) {
      console.log("Error fetching hermes profiles:", error);
    }
  };

  useEffect(() => {
    if (isExpanded) {
      fetchModelAliases();
      if (busy) return;
      const initialized = requestId.current === 0 && draftProfile.current === activeProfile;
      if (!hermesStatus && !checking && !initialized) checkStatus();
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

  const loadProfile = (profile, status) => {
    if (draftProfile.current !== profile) {
      const settings = status.settings;
      setSelectedModel(settings?.model?.default || "");
      const initial = {};
      if (settings?.delegation?.model) initial.delegation = settings.delegation.model;
      for (const [role, rcfg] of Object.entries(settings?.auxiliary || {})) {
        if (rcfg?.model) initial[role] = rcfg.model;
      }
      setRoleModels(initial);
      setAudioEnabled(!!status.has9RouterStt);
      setSttModel(status.has9RouterStt ? settings?.stt?.model || "" : "");
      setCustomBaseUrl("");
      setSelectedApiKey("");
      draftProfile.current = profile;
    }
    setHermesStatus(status);
  };

  const selectProfile = (name) => {
    if (busy || name === activeProfile) return;
    setMessage(null);
    checkStatus(name);
  };

  const copyCommand = async (cmd) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCommand(cmd);
      setTimeout(() => setCopiedCommand(""), 2000);
    } catch (error) {
      console.log("Copy failed", error);
    }
  };

  const checkStatus = async (profile = activeProfile) => {
    const id = ++requestId.current;
    if (profile !== activeProfile) setSelectedApiKey("");
    setActiveProfile(profile);
    setHermesStatus(null);
    setModalOpen(false);
    setShowManualConfigModal(false);
    setChecking(true);
    try {
      const res = await fetch(`${ENDPOINT}?profile=${encodeURIComponent(profile)}`);
      if (id !== requestId.current) return;
      if (res.status === 404 && profile !== "default") {
        if (draftProfile.current === profile) draftProfile.current = null;
        setMessage({ type: "error", text: "Profile not found. Switched to default." });
        await Promise.all([fetchProfiles(), checkStatus("default")]);
        return;
      }
      const data = res.ok ? await res.json() : null;
      if (id !== requestId.current) return;
      if (data?.installed === false || (data?.installed === true && data.profile?.name === profile)) {
        loadProfile(profile, data);
      } else {
        setMessage({ type: "error", text: "Failed to load Hermes settings" });
      }
    } catch {
      if (id === requestId.current) setMessage({ type: "error", text: "Failed to load Hermes settings" });
    } finally {
      if (id === requestId.current) setChecking(false);
    }
  };

  const normalizeLocalhost = (url) => url.replace("://localhost", "://127.0.0.1");

  const getLocalBaseUrl = () => {
    if (typeof window !== "undefined") {
      return normalizeLocalhost(window.location.origin);
    }
    return "http://127.0.0.1:20128";
  };

  const getEffectiveBaseUrl = (value = customBaseUrl) => {
    const url = value || getLocalBaseUrl();
    return url.endsWith("/v1") ? url : `${url}/v1`;
  };

  const canEdit = () => ready && !busy && draftProfile.current === activeProfile;

  const handleBaseUrlChange = (value) => {
    if (!canEdit()) return;
    if (getEffectiveBaseUrl(value) !== getEffectiveBaseUrl()) setSelectedApiKey("");
    setCustomBaseUrl(value);
  };

  const selectedApiKey = ready ? cliKeyFor(apiKeys, hermesStatus, getEffectiveBaseUrl(), currentBaseUrl, chosenKey, !customBaseUrl) : "";
  const apiKey = selectedApiKey;
  const canApply = ready && !busy && !!apiKey;

  const profileLabel = (name) => (name === "default" ? "default profile" : `profile "${name}"`);

  const refreshAfterWrite = async () => {
    const list = fetchProfiles();
    const listId = profilesRequestId.current;
    await checkStatus(activeProfile);
    // A 404 already waits for the replacement list and the default profile.
    if (listId === profilesRequestId.current) await list;
  };

  const handleApply = async () => {
    if (!canApply || draftProfile.current !== activeProfile) return;
    const id = requestId.current;
    setApplying(true);
    setMessage(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profile: activeProfile,
          baseUrl: getEffectiveBaseUrl(),
          ...keyFields(apiKey),
          selections: [
            { role: "default", model: selectedModel },
            ...Object.entries(roleModels)
              .filter(([, model]) => model?.trim())
              .map(([role, model]) => ({ role, model: model.trim() })),
          ],
          // Always sent: Apply is also how the stt wiring gets turned off.
          audio: { enabled: audioEnabled, model: sttModel.trim() },
        }),
      });
      const data = await res.json();
      if (id !== requestId.current) return;
      if (res.ok && data?.success === true && data.profile?.name === activeProfile) {
        // Remember the endpoint so it stays selectable next time
        rememberEndpoint(getEffectiveBaseUrl(), { tunnelPublicUrl, tailscaleUrl });
        setMessage({ type: "success", text: `Settings applied to ${profileLabel(activeProfile)}!` });
        await refreshAfterWrite();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error) {
      if (id !== requestId.current) return;
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplying(false);
    }
  };

  // Endpoint + API key across every profile. Each profile keeps its own model — only
  // profiles already routed through 9router are refreshed, the rest are reported.
  // The endpoint field mirrors whatever the active profile currently points at, so it can
  // hold a foreign provider URL (openrouter, ...) — propagating that to every profile would
  // be a mistake, hence the known-endpoint guard.
  const handleApplyAll = async () => {
    if (!canApply || apiKey.keepConfiguredKey || draftProfile.current !== activeProfile) return;
    const id = requestId.current;
    const endpoint = getEffectiveBaseUrl();
    const isKnown =
      matchKnownEndpoint(endpoint, { tunnelPublicUrl, tailscaleUrl })
      || readPresets().some((p) => (p.baseUrl || "").replace(/\/+$/, "") === endpoint.replace(/\/+$/, ""));
    if (!isKnown) {
      setMessage({
        type: "error",
        text: `"${endpoint}" is not a 9router endpoint. Select the local, tunnel, Tailscale or a saved 9router endpoint before applying to all profiles.`,
      });
      return;
    }

    setApplyingAll(true);
    setMessage(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          applyToAll: true,
          baseUrl: endpoint,
          ...keyFields(apiKey),
          model: selectedModel,
        }),
      });
      const data = await res.json();
      if (id !== requestId.current) return;
      if (res.ok && data.bulk) {
        rememberEndpoint(endpoint, { tunnelPublicUrl, tailscaleUrl });
        const skipped = (data.results || []).filter((r) => r.status !== "updated");
        if (skipped.length === 0) {
          setMessage({ type: "success", text: `Endpoint and API key applied to ${data.updated} profile(s).` });
        } else {
          const detail = skipped.map((r) => `${r.profile} — ${r.reason || r.status}`).join("; ");
          setMessage({
            type: data.updated > 0 ? "success" : "error",
            text: `Updated ${data.updated} profile(s), skipped ${skipped.length}: ${detail}`,
          });
        }
        await refreshAfterWrite();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error) {
      if (id !== requestId.current) return;
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplyingAll(false);
    }
  };

  const handleReset = async () => {
    if (!ready || busy || draftProfile.current !== activeProfile) return;
    const id = requestId.current;
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: activeProfile }),
      });
      const data = await res.json();
      if (id !== requestId.current) return;
      if (res.ok && data?.success === true && data.profile === activeProfile) {
        setMessage({ type: "success", text: `Settings reset for ${profileLabel(activeProfile)}!` });
        draftProfile.current = null;
        await refreshAfterWrite();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to reset settings" });
      }
    } catch (error) {
      if (id !== requestId.current) return;
      setMessage({ type: "error", text: error.message });
    } finally {
      setRestoring(false);
    }
  };

  const handleModelSelect = (model) => {
    if (!canEdit()) return;
    if (modalTarget === "stt") {
      setSttModel(model.value);
    } else if (modalTarget === "default") {
      setSelectedModel(model.value);
    } else {
      setRoleModels((prev) => ({ ...prev, [modalTarget]: model.value }));
    }
    setModalOpen(false);
  };

  const openModelModal = (target) => {
    if (!canEdit()) return;
    setModalTarget(target);
    setModalOpen(true);
  };

  const getManualConfigs = () => {
    const keyToUse = previewKey(apiKey) || "<API_KEY_FROM_DASHBOARD>";

    const base = getEffectiveBaseUrl();
    const homeDir = activeProfile === "default" ? "~/.hermes" : `~/.hermes/profiles/${activeProfile}`;
    const runHint = profiles.find((p) => p.name === activeProfile)?.command || "hermes";
    let yamlContent = `# Run this profile: ${runHint}\nmodel:\n  default: "${selectedModel || "provider/model-id"}"\n  provider: "custom"\n  base_url: "${base}"\n  api_key: \${OPENAI_API_KEY}\n`;
    if (roleModels.delegation?.trim()) {
      yamlContent += `delegation:\n  model: "${roleModels.delegation.trim()}"\n  provider: "custom"\n  base_url: "${base}"\n  api_key: \${OPENAI_API_KEY}\n`;
    }
    const auxRoles = Object.entries(roleModels).filter(([role, model]) => role !== "delegation" && model?.trim());
    if (auxRoles.length > 0) {
      yamlContent += `auxiliary:\n${auxRoles.map(([role, model]) =>
        `  ${role}:\n    provider: "custom"\n    model: "${model.trim()}"\n    base_url: "${base}"\n    api_key: \${OPENAI_API_KEY}\n`
      ).join("")}`;
    }
    if (audioEnabled && sttModel.trim()) {
      yamlContent += `stt:\n  enabled: true\n  provider: "openai"\n  openai:\n    model: "${sttModel.trim()}"\n    base_url: "${base}"\n    api_key: \${OPENAI_API_KEY}\n`;
    }
    const envContent = `OPENAI_API_KEY=${keyToUse}\n`;

    return [
      { filename: `${homeDir}/config.yaml`, content: yamlContent },
      { filename: `${homeDir}/.env`, content: envContent },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src="/providers/hermes.png" alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-lg" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-green-500/10 text-green-600 dark:text-green-400 rounded-full">Connected</span>}
              {configStatus === "not_configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">Not configured</span>}
              {configStatus === "other" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full">Other</span>}
              {activeProfile !== "default" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-brand-500/10 text-primary rounded-full font-mono" title="Hermes profile shown below">{activeProfile}</span>
              )}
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
              <span>Checking Hermes Agent...</span>
            </div>
          )}

          {!checking && hermesStatus && !hermesStatus.installed && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-yellow-500">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-yellow-600 dark:text-yellow-400">Hermes Agent not detected locally</p>
                    <p className="text-sm text-text-muted">Install: curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash</p>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row sm:items-center gap-2 pl-0 sm:pl-9">
                  <Button variant="secondary" size="sm" onClick={() => setShowManualConfigModal(true)} className="w-full sm:w-auto !bg-yellow-500/20 !border-yellow-500/40 !text-yellow-700 dark:!text-yellow-300 hover:!bg-yellow-500/30">
                    <span className="material-symbols-outlined text-[18px] mr-1">content_copy</span>
                    Manual Config
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!checking && !hermesStatus && message && (
            <div className="flex items-center gap-2 text-xs text-red-600">
              {message.text}
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setMessage(null); checkStatus(); }}>Retry</Button>
            </div>
          )}

          {ready && (
            <>
              {profiles.length > 1 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-text-main mr-1">Profile</span>
                    {profiles.map((p) => {
                      const active = p.name === activeProfile;
                      const status = profileStatus(p);
                      return (
                        <button
                          key={p.name}
                          disabled={busy}
                          onClick={() => selectProfile(p.name)}
                          title={p.isDefault ? `Default profile — ${STATUS_LABEL[status]}` : `${p.command} — ${STATUS_LABEL[status]}`}
                          className={`flex items-center gap-1.5 h-9 rounded-full px-3 border text-xs transition-colors ${
                            active
                              ? "border-brand-500 bg-brand-500/10 text-primary cursor-pointer"
                              : "bg-surface border-border text-text-muted hover:text-text-main hover:border-border-hover cursor-pointer"
                          }`}
                        >
                          <span className={`size-1.5 rounded-full shrink-0 ${STATUS_DOT[status]}`} />
                          <span className="font-medium">{p.displayName || p.name}</span>
                          {p.displayName && !p.isDefault && <span className="font-mono text-[10px] opacity-60">{p.name}</span>}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-text-muted">
                    <span className="material-symbols-outlined text-[14px]">terminal</span>
                    <code className="px-1.5 py-0.5 bg-surface/60 rounded font-mono text-[11px]">
                      {profiles.find((p) => p.name === activeProfile)?.command || "hermes"}
                    </code>
                    <button
                      onClick={() => copyCommand(profiles.find((p) => p.name === activeProfile)?.command || "hermes")}
                      className={`p-0.5 rounded transition-colors ${
                        copiedCommand === (profiles.find((p) => p.name === activeProfile)?.command || "hermes")
                          ? "text-green-600"
                          : "text-text-muted hover:text-text-main"
                      }`}
                      title="Copy command"
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {copiedCommand === (profiles.find((p) => p.name === activeProfile)?.command || "hermes") ? "check" : "content_copy"}
                      </span>
                    </button>
                    <span className="hidden sm:inline">— every profile runs as its own agent with its own model.</span>
                  </div>
                </div>
              )}

              <fieldset disabled={busy} inert={busy} className="flex min-w-0 flex-col gap-2 disabled:opacity-60">
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || getEffectiveBaseUrl()}
                    onChange={handleBaseUrlChange}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={busy ? "" : currentBaseUrl}
                  />
                </div>

                {hermesStatus?.settings?.model?.base_url && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <span className="flex h-9 min-w-0 items-center truncate rounded-full px-3 text-xs text-text-muted lg-inset">
                      {hermesStatus.settings.model.base_url}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <ApiKeySelect key={`${activeProfile}:${getEffectiveBaseUrl()}`} value={selectedApiKey} onChange={(value) => { if (canEdit()) setSelectedApiKey(value); }} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Default Model</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <div className="relative w-full min-w-0">
                    <input type="text" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} placeholder="provider/model-id" className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25" />
                    {selectedModel && <button onClick={() => setSelectedModel("")} className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500" title="Clear"><span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span></button>}
                  </div>
                  <button onClick={() => openModelModal("default")} disabled={!hasActiveProviders} className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${hasActiveProviders ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select</button>
                </div>

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-xs font-medium text-text-muted sm:text-right">Audio STT</span>
                  <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                  <label className="flex items-center gap-2 text-xs text-text-muted cursor-pointer" title="Route Hermes voice & audio transcription through 9router's /v1/audio/transcriptions — usage is tracked on this instance">
                    <input type="checkbox" checked={audioEnabled} onChange={(e) => setAudioEnabled(e.target.checked)} className="w-3.5 h-3.5 accent-primary cursor-pointer shrink-0" />
                    <span>Transcribe voice &amp; audio via 9router (per-profile)</span>
                  </label>
                  <span />
                </div>

                {audioEnabled && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                    <span className="text-xs font-medium text-text-muted sm:text-right">STT Model</span>
                    <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                    <div className="relative w-full min-w-0">
                      <input type="text" value={sttModel} onChange={(e) => setSttModel(e.target.value)} placeholder="provider/whisper-model-id" className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25" />
                      {sttModel && <button onClick={() => setSttModel("")} className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500" title="Clear"><span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span></button>}
                    </div>
                    <button onClick={() => openModelModal("stt")} disabled={!hasActiveProviders} className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${hasActiveProviders ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select</button>
                  </div>
                )}

                <details className="group">
                  <summary className="cursor-pointer select-none text-xs font-semibold text-text-main hover:text-primary transition-colors">
                    <span className="material-symbols-outlined align-middle text-[16px] text-text-muted group-open:rotate-90 transition-transform">chevron_right</span>
                    Model Roles (optional)
                  </summary>
                  <div className="mt-2 flex flex-col gap-1.5">
                    {HERMES_ROLES.map((role) => (
                      <div key={role.id} className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                        <span className="truncate text-xs font-medium text-text-muted sm:text-right" title={role.label}>{role.label}</span>
                        <span className="material-symbols-outlined hidden text-text-muted sm:inline" style={{ fontSize: "14px" }}>arrow_forward</span>
                        <div className="relative w-full min-w-0">
                          <input
                            type="text"
                            value={roleModels[role.id] || ""}
                            onChange={(e) => setRoleModels((prev) => ({ ...prev, [role.id]: e.target.value }))}
                            placeholder="inherit default"
                            className="h-9 w-full min-w-0 rounded-full pl-3 pr-8 text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                          />
                          {roleModels[role.id] && (
                            <button
                              onClick={() => setRoleModels((prev) => ({ ...prev, [role.id]: "" }))}
                              className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
                              title="Clear"
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: "14px" }}>close</span>
                            </button>
                          )}
                        </div>
                        <button
                          onClick={() => openModelModal(role.id)}
                          disabled={!hasActiveProviders}
                          className={`h-9 w-full whitespace-nowrap rounded-full px-3 text-xs transition-colors sm:w-auto sm:shrink-0 ${hasActiveProviders ? "lg-inset text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}
                        >
                          Select
                        </button>
                      </div>
                    ))}
                    <p className="text-xs text-text-muted">Empty roles inherit the default model.</p>
                  </div>
                </details>
              </fieldset>

              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <Button variant="primary" size="md" onClick={handleApply} disabled={!canApply || !selectedModel || (audioEnabled && !sttModel.trim())} title={audioEnabled && !sttModel.trim() ? "Select an STT model first" : undefined} loading={applying} className="w-full sm:w-auto">
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                {profiles.length > 1 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleApplyAll}
                    disabled={!canApply || !!apiKey?.keepConfiguredKey}
                    loading={applyingAll}
                    title="Set the endpoint and API key on every profile that routes through 9router. Each profile keeps its own model."
                    className="w-full sm:w-auto"
                  >
                    <span className="material-symbols-outlined text-[14px] mr-1">groups</span>Apply to All Profiles
                  </Button>
                )}
                <Button variant="secondary" size="md" onClick={handleReset} disabled={busy || (!hermesStatus?.has9Router && !hermesStatus?.has9RouterStt)} loading={restoring} className="w-full sm:w-auto">
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="md" onClick={() => setShowManualConfigModal(true)} className="w-full sm:w-auto">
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
          selectedModel={modalTarget === "stt" ? sttModel : modalTarget === "default" ? selectedModel : roleModels[modalTarget] || ""}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          kindFilter={modalTarget === "stt" ? "stt" : undefined}
          title={modalTarget === "stt" ? "Select STT Model — audio transcription via 9router" : `Select Model for Hermes Agent${modalTarget !== "default" ? ` — ${HERMES_ROLES.find((r) => r.id === modalTarget)?.label || modalTarget}` : ""}`}
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Hermes Agent - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
