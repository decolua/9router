"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Card, Button, Input, Modal, CardSkeleton, Toggle, ConfirmModal, ModelSelectModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import {
  TUNNEL_BENEFITS,
  TUNNEL_PING_INTERVAL_MS,
  TUNNEL_PING_MAX_MS,
  STATUS_POLL_FAST_MS,
  REACHABLE_MISS_THRESHOLD,
  CLIENT_PING_FAST_MS,
} from "./endpointConstants";
import { clientPingUrl, clientPingAny } from "./endpointPing";
import useSettingsStore from "@/store/settingsStore";
import EndpointRow from "./components/EndpointRow";
import StatusAlert from "./components/StatusAlert";
import Tooltip from "./components/Tooltip";
import SecurityWarning from "./components/SecurityWarning";
import KeyLimitFields, { limitFormFromKey, limitFormError, limitPayloadFromForm } from "./components/KeyLimitFields";
import { KeyLimitBadge, KeyLimitMeter } from "./components/KeyLimitStatus";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";

export default function APIPageClient({ machineId }) {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyTokenLimit, setNewKeyTokenLimit] = useState("");
  const [newKeyModelMode, setNewKeyModelMode] = useState("all"); // "all" | "custom"
  const [newKeyAllowedModels, setNewKeyAllowedModels] = useState([]);
  const [newKeyCustomPattern, setNewKeyCustomPattern] = useState("");
  const [showModelSelectForCreate, setShowModelSelectForCreate] = useState(false);

  // Edit Key state
  const [editingKey, setEditingKey] = useState(null);
  const [editKeyName, setEditKeyName] = useState("");
  const [editKeyTokenLimit, setEditKeyTokenLimit] = useState("");
  const [editKeyUsedTokens, setEditKeyUsedTokens] = useState(0);
  const [resetKeyUsage, setResetKeyUsage] = useState(false);
  const [editKeyModelMode, setEditKeyModelMode] = useState("all");
  const [editKeyAllowedModels, setEditKeyAllowedModels] = useState([]);
  const [editKeyCustomPattern, setEditKeyCustomPattern] = useState("");
  const [showModelSelectForEdit, setShowModelSelectForEdit] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  const [activeProvidersList, setActiveProvidersList] = useState([]);
  const [newKeyLimits, setNewKeyLimits] = useState(() => limitFormFromKey(null));
  const [createError, setCreateError] = useState("");
  const [createdKey, setCreatedKey] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState("");
  const [editLimits, setEditLimits] = useState(() => limitFormFromKey(null));

  const [requireApiKey, setRequireApiKey] = useState(false);
  const [requireLogin, setRequireLogin] = useState(true);
  const [hasPassword, setHasPassword] = useState(true);
 const [tunnelDashboardAccess, setTunnelDashboardAccess] = useState(false);

 // Cloudflare Tunnel state
  const [tunnelChecking, setTunnelChecking] = useState(true);
  const [tunnelEnabled, setTunnelEnabled] = useState(false);
  const [tunnelReachable, setTunnelReachable] = useState(false);
  const [tunnelUrl, setTunnelUrl] = useState("");
  const [tunnelPublicUrl, setTunnelPublicUrl] = useState("");
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelProgress, setTunnelProgress] = useState("");
  const [tunnelStatus, setTunnelStatus] = useState(null);
  const [showEnableTunnelModal, setShowEnableTunnelModal] = useState(false);
  const [showDisableTunnelModal, setShowDisableTunnelModal] = useState(false);

  // Tailscale state
  const [tsEnabled, setTsEnabled] = useState(false);
  const [tsReachable, setTsReachable] = useState(false);
  const [tsUrl, setTsUrl] = useState("");
  const [tsLoading, setTsLoading] = useState(false);
  const [tsProgress, setTsProgress] = useState("");
  const [tsStatus, setTsStatus] = useState(null);
  const [tsAuthUrl, setTsAuthUrl] = useState("");
  const [tsAuthLabel, setTsAuthLabel] = useState("");
  const [tsInstalled, setTsInstalled] = useState(null); // null=checking, true/false
  const [tsInstalling, setTsInstalling] = useState(false);
  const [tsInstallLog, setTsInstallLog] = useState([]);
  const [tsSudoPassword, setTsSudoPassword] = useState("");
  const [tsConnecting, setTsConnecting] = useState(false);
  const [showTsModal, setShowTsModal] = useState(false);
  const [showDisableTsModal, setShowDisableTsModal] = useState(false);
  const tsLogRef = useRef(null);

  // Debounce reachable=false: server may briefly return false during background refresh.
  // Only flip UI to "reconnecting" after N consecutive misses to avoid spinner flicker.
  const tunnelMissRef = useRef(0);
  const tsMissRef = useRef(0);
  // Browser-side reachable cache (independent of backend DNS quirks)
  const tunnelClientReachableRef = useRef(false);
  const tsClientReachableRef = useRef(false);
  // Track whether reachable=true was ever observed in this session.
  // Distinguishes "Checking..." (initial cold cache) from "Reconnecting..." (lost connection).
  const tunnelEverReachableRef = useRef(false);
  const tsEverReachableRef = useRef(false);
  const [tunnelEverReachable, setTunnelEverReachable] = useState(false);
  const [tsEverReachable, setTsEverReachable] = useState(false);

  // API key visibility toggle state
  const [visibleKeys, setVisibleKeys] = useState(new Set());

  // Client-side local/remote detection (UI hint only, not a security gate)
  const [isRemoteHost, setIsRemoteHost] = useState(false);
  useEffect(() => {
    if (typeof window !== "undefined")
      setIsRemoteHost(!["localhost", "127.0.0.1", "::1"].includes(window.location.hostname));
  }, []);

  const { copied, copy } = useCopyToClipboard();

  // Security gate: block remote exposure while dashboard uses default password or login is off.
  const isLoginUnsafe = !requireLogin || !hasPassword;
  const unsafeReason = !requireLogin
    ? "Enable \"Require login\" and set a custom password before activating the tunnel."
    : "Change the default dashboard password before activating the tunnel.";

  // Auto-scroll install log
  useEffect(() => {
    if (tsLogRef.current) tsLogRef.current.scrollTop = tsLogRef.current.scrollHeight;
  }, [tsInstallLog]);

  useEffect(() => {
    fetchData();
    loadSettings();
  }, []);

  // Status poll: only while degraded (not yet reachable). Stop once healthy to avoid spam.
  // Visibility re-check: refresh once when tab becomes visible.
  useEffect(() => {
    const anyEnabled = tunnelEnabled || tsEnabled;
    if (!anyEnabled) return;
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    const allHealthy = tunnelHealthy && tsHealthy;
    const onVisible = () => { if (!document.hidden) syncTunnelStatus(); };
    document.addEventListener("visibilitychange", onVisible);
    if (allHealthy) return () => document.removeEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => { if (!document.hidden) syncTunnelStatus(); }, STATUS_POLL_FAST_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tunnelEnabled, tsEnabled, tunnelReachable, tsReachable]);

  // Browser-side periodic ping: probes tunnel/tailscale URLs directly so UI stays
  // "reachable" even when backend DNS (1.1.1.1) hiccups on *.ts.net or *.trycloudflare.com.
  // Adaptive: slow when healthy, fast when degraded; pause when tab hidden.
  useEffect(() => {
    const probeBoth = async () => {
      if (document.hidden) return;
      if (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) {
        const ok = await clientPingAny(tunnelPublicUrl, tunnelUrl);
        tunnelClientReachableRef.current = ok;
        if (ok) { tunnelMissRef.current = 0; setTunnelReachable(true); if (!tunnelEverReachableRef.current) { tunnelEverReachableRef.current = true; setTunnelEverReachable(true); } }
        else { tunnelMissRef.current += 1; if (tunnelMissRef.current >= REACHABLE_MISS_THRESHOLD) setTunnelReachable(false); }
      } else {
        tunnelClientReachableRef.current = false;
      }
      if (tsEnabled && tsUrl) {
        const ok = await clientPingUrl(tsUrl);
        tsClientReachableRef.current = ok;
        if (ok) { tsMissRef.current = 0; setTsReachable(true); if (!tsEverReachableRef.current) { tsEverReachableRef.current = true; setTsEverReachable(true); } }
        else { tsMissRef.current += 1; if (tsMissRef.current >= REACHABLE_MISS_THRESHOLD) setTsReachable(false); }
      } else {
        tsClientReachableRef.current = false;
      }
    };
    const anyEnabled = (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) || (tsEnabled && tsUrl);
    if (!anyEnabled) return;
    probeBoth();
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    if (tunnelHealthy && tsHealthy) return;
    const id = setInterval(probeBoth, CLIENT_PING_FAST_MS);
    return () => clearInterval(id);
  }, [tunnelEnabled, tunnelUrl, tunnelPublicUrl, tsEnabled, tsUrl, tunnelReachable, tsReachable]);

  // Client-side reachable only (server no longer probes; watchdog handles backend health).
  // Miss-debounce: only flip to false after N consecutive misses.
  const updateReachable = useCallback((_unused, clientRef, missRef, setter, everRef, everSetter) => {
    const reachable = clientRef.current;
    if (reachable) {
      missRef.current = 0;
      setter(true);
      if (!everRef.current) {
        everRef.current = true;
        everSetter(true);
      }
    } else {
      missRef.current += 1;
      if (missRef.current >= REACHABLE_MISS_THRESHOLD) setter(false);
    }
  }, []);

  // Trust user intent (settingsEnabled): UI stays "enabled" while watchdog restarts process
  const syncTunnelStatus = async () => {
    try {
      const statusRes = await fetch("/api/tunnel/status", { cache: "no-store" });
      if (!statusRes.ok) return;
      const data = await statusRes.json();
      const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
      const tUrl = data.tunnel?.tunnelUrl || "";
      setTunnelUrl(tUrl);
      setTunnelPublicUrl(data.tunnel?.publicUrl || "");
      setTunnelEnabled(tEnabled);
      updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

      const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
      const tsUrlVal = data.tailscale?.tunnelUrl || "";
      setTsUrl(tsUrlVal);
      setTsEnabled(tsEn);
      updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
    } catch { /* ignore poll errors */ }
  };

  const loadSettings = async () => {
    setTunnelChecking(true);
    try {
      const [settingsData, statusRes] = await Promise.all([
        useSettingsStore.getState().fetchSettings(),
        fetch("/api/tunnel/status", { cache: "no-store" })
      ]);
      if (settingsData) {
        setRequireApiKey(settingsData.requireApiKey || false);
        setRequireLogin(settingsData.requireLogin !== false);
        setHasPassword(settingsData.hasPassword || false);
        setTunnelDashboardAccess(settingsData.tunnelDashboardAccess || false);
      }
      if (statusRes.ok) {
        const data = await statusRes.json();
        const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
        const tUrl = data.tunnel?.tunnelUrl || "";
        setTunnelUrl(tUrl);
        setTunnelPublicUrl(data.tunnel?.publicUrl || "");
        setTunnelEnabled(tEnabled);
        updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

        const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
        const tsUrlVal = data.tailscale?.tunnelUrl || "";
        setTsUrl(tsUrlVal);
        setTsEnabled(tsEn);
        updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
      }
    } catch (error) {
      console.log("Error loading settings:", error);
    } finally {
      setTunnelChecking(false);
    }
  };

  const handleTunnelDashboardAccess = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ tunnelDashboardAccess: value });
      if (updated) setTunnelDashboardAccess(value);
    } catch (error) {
      console.log("Error updating tunnelDashboardAccess:", error);
    }
  };

  const handleRequireApiKey = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ requireApiKey: value });
      if (updated) setRequireApiKey(value);
    } catch (error) {
      console.log("Error updating requireApiKey:", error);
    }
  };

  const fetchData = async () => {
    try {
      const fetchKeys = async () => {
        const res = await fetch("/api/keys");
        if (!res.ok) return [];
        const data = await res.json();
        return data.keys || [];
      };

      const fetchProviders = async () => {
        try {
          const res = await fetch("/api/providers");
          if (!res.ok) return [];
          const data = await res.json();
          return data.connections || [];
        } catch { return []; }
      };

      let [existing, providers] = await Promise.all([fetchKeys(), fetchProviders()]);
      setActiveProvidersList(providers);

      // Auto-provision a default key for first-time users so the endpoint works out of the box.
      if (existing.length === 0) {
        try {
          const createRes = await fetch("/api/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Default Key" }),
          });
          if (createRes.ok) existing = await fetchKeys();
        } catch { /* fall through to empty render */ }
      }
      setKeys(existing);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  // u2500u2500u2500 Cloudflare Tunnel handlers
  // Ping tunnel health until reachable. Race multiple URLs (shortlink + direct) — 1 OK is enough.
  const pingTunnelHealth = async (...urls) => {
    setTunnelLoading(true);
    setTunnelProgress("Waiting for tunnel ready...");
    const targets = urls.filter(Boolean).map((u) => `${u}/api/health`);
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      const ok = await Promise.any(targets.map(async (h) => {
        const p = await fetch(h, { mode: "cors", cache: "no-store" });
        if (p.ok) return true;
        throw new Error("not ready");
      })).catch(() => false);
      if (ok) {
        setTunnelEnabled(true);
        setTunnelLoading(false);
        setTunnelProgress("");
        return true;
      }
      // Every 5 pings (~10s), check if backend process still alive
      if ((Date.now() - start) % 10000 < TUNNEL_PING_INTERVAL_MS) {
        try {
          const statusRes = await fetch("/api/tunnel/status");
          if (statusRes.ok) {
            const status = await statusRes.json();
            if (!status.tunnel?.enabled) {
              setTunnelStatus({ type: "error", message: "Tunnel process stopped unexpectedly." });
              setTunnelLoading(false);
              setTunnelProgress("");
              return false;
            }
          }
        } catch { /* ignore */ }
      }
    }
    setTunnelStatus({ type: "error", message: "Tunnel created but not reachable. Please try again." });
    setTunnelLoading(false);
    setTunnelProgress("");
    return false;
  };

  const handleEnableTunnel = async () => {
    setShowEnableTunnelModal(false);
    setTunnelLoading(true);
    setTunnelStatus(null);
    setTunnelProgress("Creating tunnel...");

    // Poll download progress while enable request is pending
    let polling = true;
    const pollProgress = async () => {
      while (polling) {
        try {
          const r = await fetch("/api/tunnel/status");
          if (r.ok) {
            const s = await r.json();
            if (s.download?.downloading) {
              setTunnelProgress(`Downloading cloudflared... ${s.download.progress}%`);
            } else if (polling) {
              setTunnelProgress("Creating tunnel...");
            }
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    pollProgress();

    try {
      const res = await fetch("/api/tunnel/enable", { method: "POST" });
      polling = false;
      const data = await res.json();
      if (!res.ok) {
        setTunnelStatus({ type: "error", message: data.error || "Failed to enable tunnel" });
        return;
      }

      const url = data.tunnelUrl;
      if (!url) {
        setTunnelStatus({ type: "error", message: "No tunnel URL returned" });
        return;
      }

      setTunnelUrl(url);
      setTunnelPublicUrl(data.publicUrl || "");
      await pingTunnelHealth(data.publicUrl, url);
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      polling = false;
      setTunnelLoading(false);
      setTunnelProgress("");
    }
  };

  const handleDisableTunnel = async () => {
    setTunnelLoading(true);
    setTunnelStatus(null);
    try {
      const res = await fetch("/api/tunnel/disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTunnelEnabled(false);
        setTunnelUrl("");
        setShowDisableTunnelModal(false);
        setTunnelStatus({ type: "success", message: "Tunnel disabled" });
      } else {
        setTunnelStatus({ type: "error", message: data.error || "Failed to disable tunnel" });
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      setTunnelLoading(false);
    }
  };

  // u2500u2500u2500 Tailscale handlers
  const checkTailscaleInstalled = async () => {
    setTsInstalled(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-check");
      if (res.ok) {
        const data = await res.json();
        setTsInstalled(data.installed);
        return data;
      }
    } catch { /* ignore */ }
    setTsInstalled(false);
    return { installed: false };
  };

  const handleInstallTailscale = async () => {
    setTsInstalling(true);
    setTsStatus(null);
    setTsInstallLog([]);
    try {
      const res = await fetch("/api/tunnel/tailscale-install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sudoPassword: tsSudoPassword }),
      });
      setTsSudoPassword("");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const lines = part.split("\n");
          let event = "progress";
          let data = null;
          for (const line of lines) {
            if (line.startsWith("event: ")) event = line.slice(7).trim();
            if (line.startsWith("data: ")) {
              try { data = JSON.parse(line.slice(6)); } catch { /* skip */ }
            }
          }
          if (!data) continue;
          if (event === "progress") {
            setTsInstallLog((prev) => [...prev.slice(-50), data.message]);
          } else if (event === "done") {
            setTsInstalled(true);
            setTsInstalling(false);
            setShowTsModal(false);
            handleConnectTailscale();
            return;
          } else if (event === "error") {
            setTsStatus({ type: "error", message: data.error || "Install failed" });
          }
        }
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsInstalling(false);
    }
  };

  // Ping Tailscale health until reachable
  const pingTsHealth = async (url) => {
    setTsProgress("Waiting for Tailscale ready...");
    const healthUrl = `${url}/api/health`;
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      try {
        const ping = await fetch(healthUrl, { mode: "no-cors", cache: "no-store" });
        if (ping.ok || ping.type === "opaque") return true;
      } catch { /* not ready yet */ }
    }
    return false;
  };

  // Show inline login button instead of auto-opening popup (browsers block popups
  // opened after async work because the user gesture is lost).
  const requestUserAuth = (url, label) => {
    setTsAuthUrl(url);
    setTsAuthLabel(label);
  };

  const clearUserAuth = () => {
    setTsAuthUrl("");
    setTsAuthLabel("");
  };

  const handleConnectTailscale = async () => {
    setShowTsModal(false);
    setTsConnecting(true);
    setTsLoading(true);
    setTsStatus(null);
    setTsProgress("Connecting...");
    clearUserAuth();
    try {
      const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
      const data = await res.json();

      if (res.ok && data.success) {
        setTsUrl(data.tunnelUrl || "");
        const reachable = await pingTsHealth(data.tunnelUrl);
        setTsEnabled(true);
        setTsStatus(reachable ? null : { type: "warning", message: "Connected but not reachable yet." });
        return;
      }

      if (data.needsLogin && data.authUrl) {
        requestUserAuth(data.authUrl, "Open Login Page");
        setTsProgress("Login required — click \"Open Login Page\" to continue");
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const r2 = await fetch("/api/tunnel/tailscale-check");
            if (r2.ok) {
              const check = await r2.json();
              if (check.loggedIn) {
                clearUserAuth();
                setTsProgress("Starting funnel...");
                const res2 = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
                const data2 = await res2.json();
                if (res2.ok && data2.success) {
                  setTsUrl(data2.tunnelUrl || "");
                  const ok2 = await pingTsHealth(data2.tunnelUrl);
                  setTsEnabled(true);
                  setTsStatus(ok2 ? null : { type: "warning", message: "Connected but not reachable yet." });
                } else if (data2.funnelNotEnabled && data2.enableUrl) {
                  await pollFunnelEnable(data2.enableUrl);
                } else {
                  setTsStatus({ type: "error", message: data2.error || "Failed to start funnel" });
                }
                return;
              }
            }
          } catch { /* retry */ }
        }
        clearUserAuth();
        setTsStatus({ type: "error", message: "Login timed out. Please try again." });
        return;
      }

      if (data.funnelNotEnabled && data.enableUrl) {
        await pollFunnelEnable(data.enableUrl);
        return;
      }

      setTsStatus({ type: "error", message: data.error || "Failed to connect" });
    } catch (error) {
      setTsStatus({ type: "error", message: error.message });
    } finally {
      setTsLoading(false);
      setTsConnecting(false);
      setTsProgress("");
      clearUserAuth();
    }
  };

  const pollFunnelEnable = async (enableUrl) => {
    requestUserAuth(enableUrl, "Open Funnel Settings");
    setTsProgress("Click \"Open Funnel Settings\" to enable Funnel...");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
        const data = await res.json();
        if (res.ok && data.success) {
          clearUserAuth();
          setTsUrl(data.tunnelUrl || "");
          const ok3 = await pingTsHealth(data.tunnelUrl);
          setTsEnabled(true);
          setTsStatus(ok3 ? null : { type: "warning", message: "Connected but not reachable yet." });
          return;
        }
        if (data.funnelNotEnabled) continue;
        if (data.error) {
          clearUserAuth();
          setTsStatus({ type: "error", message: data.error });
          return;
        }
      } catch { /* retry */ }
    }
    clearUserAuth();
    setTsStatus({ type: "error", message: "Timed out waiting for Funnel to be enabled." });
  };

  const handleDisableTailscale = async () => {
    setTsLoading(true);
    setTsStatus(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTsEnabled(false);
        setTsUrl("");
        setShowDisableTsModal(false);
        setTsStatus({ type: "success", message: "Tailscale disabled" });
      } else {
        setTsStatus({ type: "error", message: data.error || "Failed to disable Tailscale" });
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsLoading(false);
    }
  };

  const handleOpenTsModal = async () => {
    setTsStatus(null);
    setTsInstallLog([]);
    const data = await checkTailscaleInstalled();
    if (data?.installed && data?.hasCachedPassword) {
      handleConnectTailscale();
    } else {
      setShowTsModal(true);
    }
  };

  const formatTokens = (n) => {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(num);
  };

  const closeAddModal = () => {
    setShowAddModal(false);
    setNewKeyName("");
    setNewKeyTokenLimit("");
    setNewKeyModelMode("all");
    setNewKeyAllowedModels([]);
    setNewKeyCustomPattern("");
    setNewKeyLimits(limitFormFromKey(null));
    setCreateError("");
  };

  const handleCreateKey = async () => {
    if (!newKeyName.trim()) return;
    const invalid = limitFormError(newKeyLimits);
    if (invalid) return setCreateError(invalid);

    try {
      const tokenLimit = Number(newKeyTokenLimit);
      if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 0) {
        return setCreateError("Total token quota must be a non-negative whole number.");
      }
      const access = {
        restricted: newKeyModelMode === "custom",
        allow: newKeyModelMode === "custom" ? newKeyAllowedModels : [],
      };

      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newKeyName.trim(),
          tokenLimit,
          ...limitPayloadFromForm(newKeyLimits),
          access,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        setCreatedKey(data.key);
        await fetchData();
        closeAddModal();
      } else {
        setCreateError(data.error || "Failed to create key");
      }
    } catch (error) {
      console.log("Error creating key:", error);
      setCreateError("Failed to create key");
    }
  };

  const handleOpenEditModal = (key) => {
    setEditingKey(key);
    setEditNote(key.note || "");
    setEditLimits(limitFormFromKey(key));
    setEditError("");
    setEditKeyName(key.name || "");
    setEditKeyTokenLimit(key.tokenLimit ? String(key.tokenLimit) : "");
    setEditKeyUsedTokens(key.usedTokens || 0);
    setResetKeyUsage(false);
    const hasRestrictions = (Array.isArray(key.allowedModels) && key.allowedModels.length > 0) || (key.access?.restricted);
    setEditKeyModelMode(hasRestrictions ? "custom" : "all");
    const initialModels = Array.isArray(key.allowedModels) && key.allowedModels.length > 0
      ? [...key.allowedModels]
      : (Array.isArray(key.access?.allow) ? [...key.access.allow] : []);
    setEditKeyAllowedModels(initialModels);
    setEditKeyCustomPattern("");
  };

  const handleUpdateKey = async () => {
    if (!editingKey || !editKeyName.trim() || savingEdit) return;
    const invalid = limitFormError(editLimits);
    if (invalid) return setEditError(invalid);
    setSavingEdit(true);
    try {
      const tokenLimit = Number(editKeyTokenLimit);
      if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 0) {
        return setEditError("Total token quota must be a non-negative whole number.");
      }
      const access = {
        restricted: editKeyModelMode === "custom",
        allow: editKeyModelMode === "custom" ? editKeyAllowedModels : [],
      };

      const res = await fetch(`/api/keys/${editingKey.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editKeyName.trim(),
          note: editNote.trim(),
          ...limitPayloadFromForm(editLimits),
          tokenLimit,
          ...(resetKeyUsage ? { usedTokens: 0 } : {}),
          access,
        }),
      });
      if (res.ok) {
        await fetchData();
        setEditingKey(null);
      } else {
        const data = await res.json().catch(() => ({}));
        setEditError(data.error || "Failed to save key");
      }
    } catch (error) {
      setEditError("Failed to save key");
      console.log("Error updating key:", error);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleResetKeyTokens = () => {
    setConfirmState({
      title: "Reset Token Usage",
      message: `Reset used tokens counter for "${editingKey?.name}" to 0?`,
      onConfirm: async () => {
        setConfirmState(null);
        setEditKeyUsedTokens(0);
        setResetKeyUsage(true);
      }
    });
  };

  const handleDeleteKey = async (id) => {
    setConfirmState({
      title: "Delete API Key",
      message: "Delete this API key?",
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/keys/${id}`, { method: "DELETE" });
          if (res.ok) {
            setKeys(keys.filter((k) => k.id !== id));
            setVisibleKeys(prev => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }
        } catch (error) {
          console.log("Error deleting key:", error);
        }
      }
    });
  };

  const handleToggleKey = async (id, isActive) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (res.ok) {
        setKeys(prev => prev.map(k => k.id === id ? { ...k, isActive } : k));
      }
    } catch (error) {
      console.log("Error toggling key:", error);
    }
  };

  const maskKey = (fullKey) => {
    if (!fullKey || fullKey.length <= 10) return fullKey || "";
    return fullKey.slice(0, 6) + "•".repeat(fullKey.length - 10) + fullKey.slice(-4);
  };

  const toggleKeyVisibility = (keyId) => {
    setVisibleKeys(prev => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const [baseUrl, setBaseUrl] = useState("/v1");

  // Hydration fix: Only access window on client side
  useEffect(() => {
    if (typeof window !== "undefined") {
      setBaseUrl(`${window.location.origin}/v1`);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const currentEndpoint = baseUrl;

  return (
    <div className="flex flex-col gap-8">
      {/* Endpoint Card */}
      <Card className="lg-pane">
        <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">api</span>
          API Endpoint
        </h2>

        {/* Endpoint rows */}
        <div className="flex flex-col gap-2.5">
          {/* Local */}
          <EndpointRow
            label="Local"
            url={currentEndpoint}
            copyId="local_url"
            copied={copied}
            onCopy={copy}
          />
          {/* Cloudflare Tunnel */}
          <div className="flex items-center gap-2">
            <span className={`flex h-9 shrink-0 items-center text-xs font-mono min-w-[88px] ${
              tunnelEnabled ? "text-primary" : "text-text-muted"
            }`}>Tunnel</span>
            {tunnelEnabled && !tunnelLoading && tunnelReachable ? (
              <>
                <Input value={`${tunnelPublicUrl || tunnelUrl}/v1`} readOnly aria-label="Tunnel endpoint URL" className="flex-1 font-mono text-sm" inputClassName="h-9 py-0" />
                <button
                  type="button"
                  aria-label="Copy tunnel URL"
                  onClick={() => copy(`${tunnelPublicUrl || tunnelUrl}/v1`, "tunnel_url")}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "tunnel_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tunnel" aria-label="Disable tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelEnabled && !tunnelLoading && !tunnelReachable ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-amber-300 bg-amber-500/5 px-3 text-sm text-amber-600 dark:border-amber-800 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelEverReachable ? "Tunnel reconnecting..." : "Tunnel checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tunnel" aria-label="Disable tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelLoading ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelProgress || "Creating tunnel..."}
                </div>
                <button
                  onClick={() => { setTunnelLoading(false); setTunnelProgress(""); }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelStatus?.type === "error" ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-red-300 bg-red-500/5 px-3 text-sm text-red-600 dark:border-red-800 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tunnelStatus.message}
                </div>
                <Button size="md" variant="primary" icon="cloud_upload" className="lg-btn-compact" onClick={() => setShowEnableTunnelModal(true)}>Enable</Button>
              </>
            ) : tunnelChecking ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  Checking...
                </div>
                <button
                  onClick={() => setTunnelChecking(false)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (
              <Button
                size="md"
                variant="primary"
                icon="cloud_upload"
                className="lg-btn-compact"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTunnelStatus({ type: "error", message: `Security required: ${unsafeReason}` });
                    return;
                  }
                  if (!requireApiKey) {
                    setTunnelStatus({ type: "error", message: "Security required: Enable \"Require API key\" before activating the tunnel." });
                    return;
                  }
                  setShowEnableTunnelModal(true);
                }}
              >
                Enable
              </Button>
            )}
          </div>
          {/* Tailscale */}
          <div className="flex items-center gap-2">
            <span className={`flex h-9 shrink-0 items-center text-xs font-mono min-w-[88px] ${
              tsEnabled ? "text-primary" : "text-text-muted"
            }`}>Tailscale</span>
            {tsEnabled && !tsLoading && tsReachable ? (
              <>
                <Input value={`${tsUrl}/v1`} readOnly aria-label="Tailscale endpoint URL" className="flex-1 font-mono text-sm" inputClassName="h-9 py-0" />
                <button
                  type="button"
                  aria-label="Copy Tailscale URL"
                  onClick={() => copy(`${tsUrl}/v1`, "ts_url")}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "ts_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tailscale" aria-label="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsEnabled && !tsLoading && !tsReachable ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-amber-300 bg-amber-500/5 px-3 text-sm text-amber-600 dark:border-amber-800 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsEverReachable ? "Tailscale reconnecting..." : "Tailscale checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Disable Tailscale" aria-label="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (tsLoading || tsConnecting) ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsProgress || "Connecting..."}
                </div>
                {tsAuthUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="open_in_new"
                    onClick={() => window.open(tsAuthUrl, "tailscale_auth", "width=600,height=700,noopener,noreferrer")}
                  >
                    {tsAuthLabel || "Open"}
                  </Button>
                )}
                <button
                  onClick={() => { setTsLoading(false); setTsConnecting(false); setTsProgress(""); clearUserAuth(); }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg text-red-500 transition-colors hover:bg-red-500/10"
                  title="Stop" aria-label="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsStatus?.type === "error" ? (
              <>
                <div className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-red-300 bg-red-500/5 px-3 text-sm text-red-600 dark:border-red-800 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tsStatus.message}
                </div>
                <Button size="md" variant="primary" icon="vpn_lock" className="lg-btn-compact" onClick={handleOpenTsModal}>Enable</Button>
              </>
            ) : (
              <Button
                size="md"
                variant="primary"
                icon="vpn_lock"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTsStatus({ type: "error", message: `Security required: ${unsafeReason}` });
                    return;
                  }
                  handleOpenTsModal();
                }}
                className="lg-btn-compact bg-linear-to-r from-indigo-500 to-purple-500 hover:from-indigo-600 hover:to-purple-600 text-white!"
              >
                Enable
              </Button>
            )}
          </div>
        </div>

        {/* Pre-enable security gate banner */}
        {isLoginUnsafe && !tunnelEnabled && !tsEnabled && (
          <div className="mt-4">
            <SecurityWarning
              message={unsafeReason}
              action={{ label: "Open settings", href: "/dashboard/profile" }}
            />
          </div>
        )}

        {/* Security warnings when tunnel or tailscale is active */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 flex flex-col gap-2">
            {!requireApiKey && (
              <SecurityWarning
                message="Require API key is disabled — your endpoint is publicly accessible without authentication."
                action={{ label: "Enable", href: "#require-api-key" }}
              />
            )}
            {(!requireLogin || !hasPassword) && (
              <SecurityWarning
                message={
                  !requireLogin
                    ? "Require login is disabled — anyone can access your dashboard via tunnel."
                    : "Dashboard uses the default password — change it in Profile settings."
                }
                action={{
                  label: !requireLogin ? "Enable" : "Change password",
                  href: "/dashboard/profile",
                }}
              />
            )}
          </div>
        )}

        {/* Tunnel dashboard access option */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 pt-4 border-t border-border flex items-center gap-3">
            <Toggle
              checked={tunnelDashboardAccess}
              onChange={() => handleTunnelDashboardAccess(!tunnelDashboardAccess)}
            />
            <div className="flex items-center gap-1.5">
              <p className="font-medium text-sm">Allow dashboard access via tunnel</p>
              <Tooltip text="When enabled, the dashboard can be accessed through your tunnel or Tailscale URL (login still required). When disabled, dashboard access via tunnel/Tailscale is completely blocked." />
            </div>
          </div>
        )}
      </Card>

      {/* API Keys */}
      <Card id="require-api-key" className="lg-pane">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">vpn_key</span>
            API Keys
          </h2>
          {keys.length > 0 && (
            <Button icon="add" onClick={() => setShowAddModal(true)}>
              Create Key
            </Button>
          )}
        </div>

        <div className="flex items-center justify-between pb-4 mb-4 border-b border-border">
          <div>
            <p className="font-medium">Require API key</p>
            <p className="text-sm text-text-muted">
              Requests without a valid key will be rejected
            </p>
          </div>
          <Toggle
            checked={requireApiKey}
            onChange={() => handleRequireApiKey(!requireApiKey)}
          />
        </div>

        {isRemoteHost && !requireApiKey && (
          <div className="mb-4 -mt-2">
            <SecurityWarning message="Endpoint is exposed without an API key." />
          </div>
        )}

        {keys.length === 0 ? (
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">vpn_key</span>
            </div>
            <p className="text-text-main font-medium mb-1">No API keys yet</p>
            <p className="text-sm text-text-muted mb-4">Create your first API key to get started</p>
            <Button icon="add" onClick={() => setShowAddModal(true)}>
              Create Key
            </Button>
          </div>
        ) : (
          <div className="flex flex-col">
            {keys.map((key) => (
              <div
                key={key.id}
                className={`group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 py-3.5 border-b border-black/[0.03] dark:border-white/[0.03] last:border-b-0 ${key.isActive === false ? "opacity-60" : ""}`}
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-sm font-medium">{key.name}</p>
                    {key.isActive === false && (
                      <span className="rounded-full bg-orange-500/10 px-2 py-0.5 text-[10px] font-medium text-orange-600 dark:text-orange-400">Paused</span>
                    )}
                    {key.tokenLimit > 0 && (key.usedTokens || 0) >= key.tokenLimit && (
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-red-500/10 text-red-600 dark:text-red-400 font-medium">
                        Quota Exceeded
                      </span>
                    )}
                    <KeyLimitBadge status={key.limitStatus} />
                  </div>
                  <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
                    <code className="min-w-0 break-all font-mono text-xs text-text-muted">
                      {visibleKeys.has(key.id) ? key.key : maskKey(key.key)}
                    </code>
                    <div className="flex shrink-0 items-center">
                      <button
                        type="button"
                        aria-label={visibleKeys.has(key.id) ? "Hide key" : "Show key"}
                        onClick={() => toggleKeyVisibility(key.id)}
                        className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                        title={visibleKeys.has(key.id) ? "Hide key" : "Show key"}
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {visibleKeys.has(key.id) ? "visibility_off" : "visibility"}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="Copy API key"
                        onClick={() => copy(key.key, key.id)}
                        className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {copied === key.id ? "check" : "content_copy"}
                        </span>
                      </button>
                    </div>
                  </div>
                  {key.note && (
                    <p className="mt-1.5 truncate text-xs text-text-muted" title={key.note}>{key.note}</p>
                  )}

                  {/* Token usage and allowed models badges */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-xs text-text-muted">
                    <div className="flex items-center gap-1">
                      <span className="material-symbols-outlined text-[13px] text-text-muted">toll</span>
                      <span>
                        Total tokens: <strong className="text-text-main font-medium">{formatTokens(key.usedTokens || 0)}</strong>
                        {key.tokenLimit > 0 ? (
                          <> / {formatTokens(key.tokenLimit)} ({Math.min(100, Math.round(((key.usedTokens || 0) / key.tokenLimit) * 100))}%)</>
                        ) : (
                          <span className="text-text-muted font-normal"> (no total cap)</span>
                        )}
                      </span>
                    </div>

                    <div className="flex items-center gap-1">
                      <span className="material-symbols-outlined text-[13px] text-text-muted">view_in_ar</span>
                      <span>
                        Models:{" "}
                        {((Array.isArray(key.allowedModels) && key.allowedModels.length > 0) || (key.access?.restricted && Array.isArray(key.access?.allow) && key.access.allow.length > 0)) ? (
                          <button
                            type="button"
                            onClick={() => handleOpenEditModal(key)}
                            className="text-primary font-medium hover:underline cursor-pointer"
                            title={(key.allowedModels || key.access?.allow || []).join(", ")}
                          >
                            {(key.allowedModels?.length || key.access?.allow?.length)} restricted
                          </button>
                        ) : key.access?.restricted ? (
                          <button
                            type="button"
                            onClick={() => handleOpenEditModal(key)}
                            className="text-red-500 font-medium hover:underline cursor-pointer"
                          >
                            Blocked (0 allowed)
                          </button>
                        ) : (
                          <span className="text-text-main">All</span>
                        )}
                      </span>
                    </div>

                  </div>

                  {key.tokenLimit > 0 && (
                    <div className="w-full max-w-xs mt-1.5 h-1.5 bg-black/5 dark:bg-white/5 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          (key.usedTokens || 0) >= key.tokenLimit
                            ? "bg-red-500"
                            : ((key.usedTokens || 0) / key.tokenLimit) > 0.8
                            ? "bg-amber-500"
                            : "bg-primary"
                        }`}
                        style={{ width: `${Math.min(100, Math.round(((key.usedTokens || 0) / key.tokenLimit) * 100))}%` }}
                      />
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Edit API key ${key.name}`}
                    onClick={() => handleOpenEditModal(key)}
                    title="Edit key"
                    className="flex size-8 items-center justify-center rounded-full text-text-muted opacity-100 transition-all hover:bg-black/5 hover:text-primary sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 dark:hover:bg-white/5"
                  >
                    <span className="material-symbols-outlined text-[18px]">edit</span>
                  </button>
                  <Toggle
                    size="sm"
                    checked={key.isActive ?? true}
                    onChange={(checked) => {
                      if (key.isActive && !checked) {
                        setConfirmState({
                          title: "Pause API Key",
                          message: `Pause API key "${key.name}"?\n\nThis key will stop working immediately but can be resumed later.`,
                          onConfirm: async () => {
                            setConfirmState(null);
                            handleToggleKey(key.id, checked);
                          }
                        });
                      } else {
                        handleToggleKey(key.id, checked);
                      }
                    }}
                    title={key.isActive ? "Pause key" : "Resume key"}
                  />
                  <button
                    type="button"
                    aria-label={`Delete API key ${key.name}`}
                    onClick={() => handleDeleteKey(key.id)}
                    className="flex size-8 items-center justify-center rounded-full text-red-500 opacity-100 transition-all hover:bg-red-500/10 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                  >
                    <span className="material-symbols-outlined text-[18px]">delete</span>
                  </button>
                </div>
                <div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  <span className="text-xs text-text-muted">
                    Created {new Date(key.createdAt).toLocaleDateString()}
                  </span>
                  <KeyLimitMeter status={key.limitStatus} />
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Add Key Modal */}
      <Modal
        isOpen={showAddModal}
        size="lg"
        title="Create API Key"
        onClose={closeAddModal}
      >
        <div className="flex flex-col gap-4">
          <Input
            label="Key Name"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            required
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder="e.g. Production Key, Alice, Dev Agent"
          />

          <div>
            <label htmlFor="new-key-quota" className="text-xs text-text-muted block font-medium">Total token quota</label>
            <Input
              type="number"
              id="new-key-quota"
              name="tokenLimit"
              inputMode="numeric"
              step="1"
              value={newKeyTokenLimit}
              onChange={(e) => { setNewKeyTokenLimit(e.target.value); setCreateError(""); }}
              placeholder="Leave empty or 0 for unlimited tokens"
              min="0"
            />
            <p className="text-[11px] text-text-muted mt-1">
              Independent of the usage limit below. A reset clears only this total counter.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <label className="text-xs text-text-muted font-medium block">Model Access Permissions</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setNewKeyModelMode("all")}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  newKeyModelMode === "all"
                    ? "border-primary bg-primary/8 text-primary shadow-xs"
                    : "border-border bg-surface hover:bg-surface-2 text-text-muted hover:text-text-main"
                }`}
              >
                <span className="material-symbols-outlined text-[18px]">public</span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">All Models</div>
                  <div className="text-[10px] opacity-75 truncate">Full access, no restrictions</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setNewKeyModelMode("custom")}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  newKeyModelMode === "custom"
                    ? "border-primary bg-primary/8 text-primary shadow-xs"
                    : "border-border bg-surface hover:bg-surface-2 text-text-muted hover:text-text-main"
                }`}
              >
                <span className="material-symbols-outlined text-[18px]">checklist</span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">Specific Models</div>
                  <div className="text-[10px] opacity-75 truncate">Whitelist / rule restricted</div>
                </div>
              </button>
            </div>

            {newKeyModelMode === "custom" && (
              <div className="flex flex-col gap-2.5 p-3 rounded-xl bg-surface-2/60 border border-border mt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  icon="checklist"
                  onClick={async () => {
                    await fetchData();
                    setShowModelSelectForCreate(true);
                  }}
                  fullWidth
                  className="justify-center h-9 font-medium text-xs rounded-lg shadow-2xs"
                >
                  Select Models from Catalog
                </Button>

                <div>
                  <div className="flex items-center gap-1.5">
                    <div className="relative flex-1">
                      <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted pointer-events-none">filter_alt</span>
                      <input
                        type="text"
                        placeholder="Add ID, wildcard, exclusion, or regex (e.g. oc/*, gpt-4o, -haiku)"
                        value={newKeyCustomPattern}
                        onChange={(e) => setNewKeyCustomPattern(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && newKeyCustomPattern.trim()) {
                            e.preventDefault();
                            const p = newKeyCustomPattern.trim();
                            setNewKeyAllowedModels((prev) => (prev.includes(p) ? prev : [...prev, p]));
                            setNewKeyCustomPattern("");
                          }
                        }}
                        className="w-full h-9 pl-8 pr-3 text-xs bg-surface border border-border rounded-lg placeholder:text-text-muted/60 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary/40 font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (newKeyCustomPattern.trim()) {
                          const p = newKeyCustomPattern.trim();
                          setNewKeyAllowedModels((prev) => (prev.includes(p) ? prev : [...prev, p]));
                          setNewKeyCustomPattern("");
                        }
                      }}
                      disabled={!newKeyCustomPattern.trim()}
                      className="h-9 px-3.5 text-xs font-medium rounded-lg bg-primary text-white hover:bg-primary/90 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer shadow-2xs whitespace-nowrap shrink-0"
                    >
                      Add
                    </button>
                  </div>
                  <p className="text-[11px] text-text-muted mt-1 px-0.5">
                    Supports exact ID (gpt-4o), wildcard (oc/*, *claude*), exclusion (-haiku, !opus), or RegEx (/^claude/i).
                  </p>
                </div>

                <div className="flex items-center justify-between text-xs px-0.5">
                  <span className="text-[11px] font-medium text-text-muted">
                    Allowed items ({newKeyAllowedModels.length}):
                  </span>
                  {newKeyAllowedModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setNewKeyAllowedModels([])}
                      className="text-[11px] text-text-muted hover:text-red-500 transition-colors cursor-pointer"
                    >
                      Clear all
                    </button>
                  )}
                </div>

                {newKeyAllowedModels.length === 0 ? (
                  <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-400">
                    <span className="material-symbols-outlined text-[15px] mt-0.5 shrink-0">warning</span>
                    <span className="text-[11px] leading-tight">
                      No models selected yet. All requests with this key will be rejected until you add at least one model or pattern.
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-1.5 bg-surface rounded-lg border border-border/70">
                    {newKeyAllowedModels.map((m) => (
                      <span
                        key={m}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-primary/10 border border-primary/20 rounded-md text-xs font-mono text-primary"
                      >
                        <span>{m}</span>
                        <button
                          type="button"
                          onClick={() => setNewKeyAllowedModels(newKeyAllowedModels.filter((x) => x !== m))}
                          className="text-primary/60 hover:text-red-500 transition-colors cursor-pointer flex items-center justify-center w-3.5 h-3.5"
                          title="Remove"
                        >
                          <span className="material-symbols-outlined text-[13px]">close</span>
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <p className="text-[10px] text-text-muted">
                  Tip: Supports exact model IDs (<code>gpt-4o</code>), wildcards (<code>oc/*</code>), or sub-patterns (<code>*claude*</code>).
                </p>
              </div>
            )}
          </div>

          <div className="border-t border-black/5 pt-4 dark:border-white/10">
            <KeyLimitFields idPrefix="new-key" value={newKeyLimits} onChange={(v) => { setNewKeyLimits(v); setCreateError(""); }} />
          </div>
          {createError && <p role="alert" className="text-xs text-red-500">{createError}</p>}
          <div className="flex gap-2">
            <Button onClick={handleCreateKey} fullWidth disabled={!newKeyName.trim()}>
              Create
            </Button>
            <Button onClick={closeAddModal} variant="ghost" fullWidth>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      {/* Edit Key Modal */}
      <Modal
        isOpen={!!editingKey}
        size="lg"
        title={`Edit API Key: ${editingKey?.name || ""}`}
        onClose={() => !savingEdit && setEditingKey(null)}
      >
        <div className="flex flex-col gap-4">
          <Input
            label="Key Name"
            maxLength={API_KEY_NAME_MAX_LENGTH}
            required
            value={editKeyName}
            onChange={(e) => setEditKeyName(e.target.value)}
            placeholder="Key Name"
          />

          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="edit-key-quota" className="text-xs text-text-muted block font-medium">Total token quota</label>
              <div className="flex items-center gap-2">
                <span className="text-xs text-text-muted">
                  Used: <strong className="text-text-main font-semibold">{editKeyUsedTokens.toLocaleString()}</strong> tokens
                </span>
                {editKeyUsedTokens > 0 && (
                  <button
                    type="button"
                    onClick={handleResetKeyTokens}
                    className="text-[11px] text-primary hover:underline font-medium cursor-pointer"
                  >
                    Reset Usage
                  </button>
                )}
              </div>
            </div>
            <Input
              type="number"
              id="edit-key-quota"
              name="tokenLimit"
              inputMode="numeric"
              step="1"
              value={editKeyTokenLimit}
              onChange={(e) => { setEditKeyTokenLimit(e.target.value); setEditError(""); }}
              placeholder="0 or empty for unlimited"
              min="0"
            />
            <p className="text-[11px] text-text-muted mt-1">
              Independent of the usage limit below. A reset clears only this total counter.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <label className="text-xs text-text-muted font-medium block">Model Access Permissions</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setEditKeyModelMode("all")}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  editKeyModelMode === "all"
                    ? "border-primary bg-primary/8 text-primary shadow-xs"
                    : "border-border bg-surface hover:bg-surface-2 text-text-muted hover:text-text-main"
                }`}
              >
                <span className="material-symbols-outlined text-[18px]">public</span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">All Models</div>
                  <div className="text-[10px] opacity-75 truncate">Full access, no restrictions</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setEditKeyModelMode("custom")}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  editKeyModelMode === "custom"
                    ? "border-primary bg-primary/8 text-primary shadow-xs"
                    : "border-border bg-surface hover:bg-surface-2 text-text-muted hover:text-text-main"
                }`}
              >
                <span className="material-symbols-outlined text-[18px]">checklist</span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">Specific Models</div>
                  <div className="text-[10px] opacity-75 truncate">Whitelist / rule restricted</div>
                </div>
              </button>
            </div>

            {editKeyModelMode === "custom" && (
              <div className="flex flex-col gap-2.5 p-3 rounded-xl bg-surface-2/60 border border-border mt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  icon="checklist"
                  onClick={async () => {
                    await fetchData();
                    setShowModelSelectForEdit(true);
                  }}
                  fullWidth
                  className="justify-center h-9 font-medium text-xs rounded-lg shadow-2xs"
                >
                  Select Models from Catalog
                </Button>

                <div>
                  <div className="flex items-center gap-1.5">
                    <div className="relative flex-1">
                      <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted pointer-events-none">filter_alt</span>
                      <input
                        type="text"
                        placeholder="Add ID, wildcard, exclusion, or regex (e.g. oc/*, gpt-4o, -haiku)"
                        value={editKeyCustomPattern}
                        onChange={(e) => setEditKeyCustomPattern(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && editKeyCustomPattern.trim()) {
                            e.preventDefault();
                            const p = editKeyCustomPattern.trim();
                            setEditKeyAllowedModels((prev) => (prev.includes(p) ? prev : [...prev, p]));
                            setEditKeyCustomPattern("");
                          }
                        }}
                        className="w-full h-9 pl-8 pr-3 text-xs bg-surface border border-border rounded-lg placeholder:text-text-muted/60 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary/40 font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (editKeyCustomPattern.trim()) {
                          const p = editKeyCustomPattern.trim();
                          setEditKeyAllowedModels((prev) => (prev.includes(p) ? prev : [...prev, p]));
                          setEditKeyCustomPattern("");
                        }
                      }}
                      disabled={!editKeyCustomPattern.trim()}
                      className="h-9 px-3.5 text-xs font-medium rounded-lg bg-primary text-white hover:bg-primary/90 disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer shadow-2xs whitespace-nowrap shrink-0"
                    >
                      Add
                    </button>
                  </div>
                  <p className="text-[11px] text-text-muted mt-1 px-0.5">
                    Supports exact ID (gpt-4o), wildcard (oc/*, *claude*), exclusion (-haiku, !opus), or RegEx (/^claude/i).
                  </p>
                </div>

                <div className="flex items-center justify-between text-xs px-0.5">
                  <span className="text-[11px] font-medium text-text-muted">
                    Allowed items ({editKeyAllowedModels.length}):
                  </span>
                  {editKeyAllowedModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setEditKeyAllowedModels([])}
                      className="text-[11px] text-text-muted hover:text-red-500 transition-colors cursor-pointer"
                    >
                      Clear all
                    </button>
                  )}
                </div>

                {editKeyAllowedModels.length === 0 ? (
                  <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-400">
                    <span className="material-symbols-outlined text-[15px] mt-0.5 shrink-0">warning</span>
                    <span className="text-[11px] leading-tight">
                      No models restricted yet. All models will be blocked unless you add at least one model or choose &quot;All Models&quot;.
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-1.5 bg-surface rounded-lg border border-border/70">
                    {editKeyAllowedModels.map((m) => (
                      <span
                        key={m}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-primary/10 border border-primary/20 rounded-md text-xs font-mono text-primary"
                      >
                        <span>{m}</span>
                        <button
                          type="button"
                          onClick={() => setEditKeyAllowedModels(editKeyAllowedModels.filter((x) => x !== m))}
                          className="text-primary/60 hover:text-red-500 transition-colors cursor-pointer flex items-center justify-center w-3.5 h-3.5"
                          title="Remove"
                        >
                          <span className="material-symbols-outlined text-[13px]">close</span>
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <p className="text-[10px] text-text-muted">
                  Tip: Supports exact model IDs (<code>gpt-4o</code>), wildcards (<code>oc/*</code>), or sub-patterns (<code>*claude*</code>).
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="key-note" className="text-sm font-medium text-text-main">Note</label>
            <textarea
              id="key-note"
              rows={3}
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
              placeholder="What is this key used for?"
              maxLength={API_KEY_NOTE_MAX_LENGTH}
              className="w-full resize-y rounded-[14px] lg-inset px-3.5 py-2.5 text-sm text-text-main placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/25 focus:border-brand-500/40 transition-all duration-200 ease-out"
            />
            <p className="text-xs text-text-muted">{editNote.length}/{API_KEY_NOTE_MAX_LENGTH}</p>
          </div>
          <div className="border-t border-black/5 pt-4 dark:border-white/10">
            <KeyLimitFields idPrefix="edit-key" value={editLimits} onChange={(v) => { setEditLimits(v); setEditError(""); }} />
          </div>
          {editError && <p role="alert" className="text-xs text-red-500">{editError}</p>}
          <div className="flex gap-2 pt-2 border-t border-border">
            <Button onClick={handleUpdateKey} fullWidth disabled={savingEdit || !editKeyName.trim()}>
              {savingEdit ? "Saving..." : "Save Changes"}
            </Button>
            <Button
              onClick={() => setEditingKey(null)}
              variant="ghost"
              fullWidth
              disabled={savingEdit}
            >
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      {/* ModelSelectModal for Create Key */}
      <ModelSelectModal
        isOpen={showModelSelectForCreate}
        onClose={() => setShowModelSelectForCreate(false)}
        activeProviders={activeProvidersList}
        title="Select Allowed Models for Key"
        closeOnSelect={false}
        allowProviderWildcard={true}
        addedModelValues={newKeyAllowedModels}
        onSelect={(model) => {
          const val = model?.value || model?.name || model;
          if (val) {
            setNewKeyAllowedModels((prev) => (prev.includes(val) ? prev : [...prev, val]));
          }
        }}
        onDeselect={(model) => {
          const val = model?.value || model?.name || model;
          setNewKeyAllowedModels((prev) => prev.filter((x) => x !== val));
        }}
        onSelectBatch={(models) => {
          const vals = models.map((m) => m?.value || m?.name || m).filter(Boolean);
          setNewKeyAllowedModels((prev) => [...new Set([...prev, ...vals])]);
        }}
        onDeselectBatch={(models) => {
          const vals = new Set(models.map((m) => m?.value || m?.name || m).filter(Boolean));
          setNewKeyAllowedModels((prev) => prev.filter((x) => !vals.has(x)));
        }}
      />

      {/* ModelSelectModal for Edit Key */}
      <ModelSelectModal
        isOpen={showModelSelectForEdit}
        onClose={() => setShowModelSelectForEdit(false)}
        activeProviders={activeProvidersList}
        title="Select Allowed Models for Key"
        closeOnSelect={false}
        allowProviderWildcard={true}
        addedModelValues={editKeyAllowedModels}
        onSelect={(model) => {
          const val = model?.value || model?.name || model;
          if (val) {
            setEditKeyAllowedModels((prev) => (prev.includes(val) ? prev : [...prev, val]));
          }
        }}
        onDeselect={(model) => {
          const val = model?.value || model?.name || model;
          setEditKeyAllowedModels((prev) => prev.filter((x) => x !== val));
        }}
        onSelectBatch={(models) => {
          const vals = models.map((m) => m?.value || m?.name || m).filter(Boolean);
          setEditKeyAllowedModels((prev) => [...new Set([...prev, ...vals])]);
        }}
        onDeselectBatch={(models) => {
          const vals = new Set(models.map((m) => m?.value || m?.name || m).filter(Boolean));
          setEditKeyAllowedModels((prev) => prev.filter((x) => !vals.has(x)));
        }}
      />

      {/* Created Key Modal */}
      <Modal
        isOpen={!!createdKey}
        title="API Key Created"
        onClose={() => setCreatedKey(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <p className="text-sm text-yellow-800 dark:text-yellow-200 mb-2 font-medium">
              Save this key now!
            </p>
            <p className="text-sm text-yellow-600 dark:text-yellow-300">
              Store this key securely. You can view or copy it later from the API Keys list.
            </p>
          </div>
          <div className="flex gap-2">
            <Input
              value={createdKey || ""}
              readOnly
              className="flex-1 font-mono text-sm"
            />
            <Button
              variant="secondary"
              icon={copied === "created_key" ? "check" : "content_copy"}
              onClick={() => copy(createdKey, "created_key")}
            >
              {copied === "created_key" ? "Copied!" : "Copy"}
            </Button>
          </div>
          <Button onClick={() => setCreatedKey(null)} fullWidth>
            Done
          </Button>
        </div>
      </Modal>

      {/* Enable Tunnel Modal */}
      <Modal
        isOpen={showEnableTunnelModal}
        title="Enable Tunnel"
        onClose={() => setShowEnableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg p-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-primary">cloud_upload</span>
              <div>
                <p className="text-sm text-text-main font-medium mb-1">
                  Cloudflare Tunnel
                </p>
                <p className="text-sm text-text-muted">
                  Expose your local 9Router to the internet. No port forwarding, no static IP needed. Share endpoint URL with your team or use it in Cursor, Cline, and other AI tools from anywhere.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {TUNNEL_BENEFITS.map((benefit) => (
              <div key={benefit.title} className="flex flex-col items-center text-center p-3 rounded-lg bg-sidebar/50">
                <span className="material-symbols-outlined text-xl text-primary mb-1">{benefit.icon}</span>
                <p className="text-xs font-semibold">{benefit.title}</p>
                <p className="text-xs text-text-muted">{benefit.desc}</p>
              </div>
            ))}
          </div>

          <p className="text-xs text-text-muted">
            Requires outbound port 7844 (TCP/UDP). Connection may take 10-30s.
          </p>

          <div className="flex gap-2">
            <Button onClick={handleEnableTunnel} fullWidth>
              Start Tunnel
            </Button>
            <Button onClick={() => setShowEnableTunnelModal(false)} variant="ghost" fullWidth>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Disable Cloudflare Tunnel Modal */}
      <Modal
        isOpen={showDisableTunnelModal}
        title="Disable Tunnel" aria-label="Disable tunnel"
        onClose={() => !tunnelLoading && setShowDisableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">The Cloudflare tunnel will be disconnected. Remote access via tunnel URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTunnel} fullWidth disabled={tunnelLoading} variant="danger">
              {tunnelLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTunnelModal(false)} variant="ghost" fullWidth disabled={tunnelLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Tailscale Modal */}
      <Modal
        isOpen={showTsModal}
        title="Tailscale Funnel"
        onClose={() => { if (!tsInstalling) { setShowTsModal(false); setTsSudoPassword(""); setTsStatus(null); } }}
      >
        <div className="flex flex-col gap-4">
          {/* Checking state */}
          {tsInstalled === null && (
            <p className="text-sm text-text-muted flex items-center gap-2">
              <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
              Checking...
            </p>
          )}

          {/* Not installed */}
          {tsInstalled === false && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-text-muted">Tailscale is not installed. Install it to enable Funnel.</p>
              <div className="flex gap-2">
                <Button onClick={handleInstallTailscale} fullWidth>
                  Install Tailscale
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {/* Installing with progress log */}
          {tsInstalling && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                Installing Tailscale...
              </div>
              {tsInstallLog.length > 0 && (
                <div ref={tsLogRef} className="bg-black/5 dark:bg-white/5 rounded p-2 max-h-40 overflow-y-auto font-mono text-xs text-text-muted">
                  {tsInstallLog.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Installed: show Connect button */}
          {tsInstalled === true && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                <span className="material-symbols-outlined text-[16px]">check_circle</span>
                Tailscale installed
              </div>
              <div className="flex gap-2">
                <Button
                  onClick={() => handleConnectTailscale()}
                  fullWidth
                >
                  Connect
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {tsStatus && <StatusAlert status={tsStatus} />}
        </div>
      </Modal>

      {/* Disable Tailscale Modal */}
      <Modal
        isOpen={showDisableTsModal}
        title="Disable Tailscale" aria-label="Disable Tailscale"
        onClose={() => !tsLoading && setShowDisableTsModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">Tailscale Funnel will be stopped. Remote access via Tailscale URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTailscale} fullWidth disabled={tsLoading} variant="danger">
              {tsLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTsModal(false)} variant="ghost" fullWidth disabled={tsLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />
    </div>
  );
}


APIPageClient.propTypes = {
  machineId: PropTypes.string.isRequired,
};
