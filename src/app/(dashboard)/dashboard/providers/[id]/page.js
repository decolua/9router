"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { buildProviderNotice } from "@/shared/constants/providerNotices";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";
import { getCustomLogo } from "@/shared/utils/providerLogo";
import { buildStudioTargetIndex } from "@/shared/utils/studioModelVisibility";
import { Card, Button, Badge, Input, Modal, CardSkeleton, OAuthModal, KiroOAuthWrapper, CursorAuthModal, ZedAuthModal, XiaomiMimoAuthModal, IFlowCookieModal, GitLabAuthModal, Toggle, Select, EditConnectionModal, NoAuthProxyCard, ConfirmModal, ModelTierBadge } from "@/shared/components";
import { OAUTH_PROVIDERS, APIKEY_PROVIDERS, FREE_PROVIDERS, WEB_COOKIE_PROVIDERS, getProviderAlias, resolveProviderId, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useTaskStore } from "@/store/taskStore";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { resolveRouterOrigin } from "@/shared/utils/publicOrigin";
import { translate } from "@/i18n/runtime";
import { fetchSuggestedModels } from "@/shared/utils/providerModelsFetcher";
import { getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";
import ModelRow from "./ModelRow";
import PassthroughModelsSection from "./PassthroughModelsSection";
import CompatibleModelsSection from "./CompatibleModelsSection";
import ConnectionRow from "./ConnectionRow";
import AddApiKeyModal from "./AddApiKeyModal";
import EditCompatibleNodeModal from "./EditCompatibleNodeModal";
import AddCustomModelModal from "./AddCustomModelModal";
import BulkImportCodexModal from "./BulkImportCodexModal";
import BulkImportGrokCliModal from "./BulkImportGrokCliModal";
import CustomConfigCard from "./CustomConfigCard";
import AutoPingScheduleModal from "./AutoPingScheduleModal";
import MinimaxLeaseButton from "../components/MinimaxLeaseButton.js";
import { getScheduleSlotLabels } from "@/shared/services/quotaPingSchedule";

const ONE_BY_ONE_DELAY_MS = 1000;

const MCODE_LEASE_PROVIDERS = new Set(["mm", "mmg"]);

const AUTO_PING_SETTINGS_KEYS = {
  claude: "claudeAutoPing",
  codex: "codexAutoPing",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function ProviderDetailPage() {
  const params = useParams();
  const router = useRouter();
  const providerId = resolveProviderId(params.id);
  const isOpenCode = providerId === "opencode";
  const { getCaps } = useModelCaps();
  const [connections, setConnections] = useState([]);
  const [showQuickRequest, setShowQuickRequest] = useState(false);
  const [loading, setLoading] = useState(true);
  // Snippet host for this instance. Empty during SSR, filled on the client so the
  // copy-paste cURL always targets this router, never the upstream provider.
  const [routerOrigin, setRouterOrigin] = useState("");
  useEffect(() => {
    setRouterOrigin(resolveRouterOrigin(""));
  }, []);
  const [providerNode, setProviderNode] = useState(null);
  const [proxyPools, setProxyPools] = useState([]);
  const [showOAuthModal, setShowOAuthModal] = useState(false);
  const [showXiaomiMimoModal, setShowXiaomiMimoModal] = useState(false);
  const [showIFlowCookieModal, setShowIFlowCookieModal] = useState(false);
  const [showAddApiKeyModal, setShowAddApiKeyModal] = useState(false);
  const [addConnectionError, setAddConnectionError] = useState("");
  const [showBulkImportCodex, setShowBulkImportCodex] = useState(false);
  const [showBulkImportGrokCli, setShowBulkImportGrokCli] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showEditNodeModal, setShowEditNodeModal] = useState(false);
  const [showBulkProxyModal, setShowBulkProxyModal] = useState(false);
  const [selectedConnection, setSelectedConnection] = useState(null);
  const [modelAliases, setModelAliases] = useState({});
  const [customModels, setCustomModels] = useState([]);
  const [studioModels, setStudioModels] = useState([]);
  const [headerImgError, setHeaderImgError] = useState(false);
  const [opencodeInstalled, setOpencodeInstalled] = useState(true);
  const [zcodeBonuses, setZcodeBonuses] = useState([]);
  const [zcodeClaiming, setZcodeClaiming] = useState(false);
  const [zcodeClaimMessage, setZcodeClaimMessage] = useState(null);
  const [zcodeCaptchaParam, setZcodeCaptchaParam] = useState("");
  const [zcodeVerifyRequired, setZcodeVerifyRequired] = useState(false);
  const [zcodeVerifyUrl, setZcodeVerifyUrl] = useState("https://zcode.z.ai");
  const [zcodeAppDeepLink, setZcodeAppDeepLink] = useState("zcode://");
  const [modelTestResults, setModelTestResults] = useState({});
  const [modelsTestError, setModelsTestError] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [testingModelIds, setTestingModelIds] = useState(() => new Set());
  const [showAddCustomModel, setShowAddCustomModel] = useState(false);
  const [selectedConnectionIds, setSelectedConnectionIds] = useState([]);
  const [bulkProxyPoolId, setBulkProxyPoolId] = useState("__none__");
  const [bulkUpdatingProxy, setBulkUpdatingProxy] = useState(false);
  const [providerStrategy, setProviderStrategy] = useState(null);
  // OpenCode Free's lane switch: false = direct request, true = local CLI.
  const [opencodeCliMode, setOpencodeCliMode] = useState(false);
  const [selectedLaneMode, setSelectedLaneMode] = useState(false);
  const [switchingLane, setSwitchingLane] = useState(false);
  const [laneBannerOpen, setLaneBannerOpen] = useState(false);
  const [providerStickyLimit, setProviderStickyLimit] = useState("");
  const [thinkingMode, setThinkingMode] = useState("auto");
  const [autoPing, setAutoPing] = useState({ enabled: false, connections: {}, schedules: {} });
  const [scheduleConnection, setScheduleConnection] = useState(null);
  const [suggestedModels, setSuggestedModels] = useState([]);
  const [suggestedModelsError, setSuggestedModelsError] = useState(null);
  const [liveModels, setLiveModels] = useState([]);
  // Live-catalog fetch warning/error (surfaced for zed only; cursor behavior unchanged).
  const [liveModelsError, setLiveModelsError] = useState(null);
  const [kiloFreeModels, setKiloFreeModels] = useState([]);
  const [disabledModelIds, setDisabledModelIds] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const [showAgRiskModal, setShowAgRiskModal] = useState(false);
  const [oneByOneRunning, setOneByOneRunning] = useState(false);
  const [oneByOneStopping, setOneByOneStopping] = useState(false);
  const [oneByOneCurrentConnectionId, setOneByOneCurrentConnectionId] = useState(null);
  const [oneByOneResults, setOneByOneResults] = useState({});
  const [oneByOneSummary, setOneByOneSummary] = useState(null);
  const stopOneByOneRef = useRef(false);
  const [importingQoderModels, setImportingQoderModels] = useState(false);
  const [importingClineModels, setImportingClineModels] = useState(false);
  const { copied, copy } = useCopyToClipboard();

  // The hammer on the OpenCode Free header flips the lane the executor uses.
  const applyOpencodeCliMode = async (targetMode) => {
    if (switchingLane) return;
    setSwitchingLane(true);
    setOpencodeCliMode(targetMode);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ opencodeCliMode: targetMode }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      setOpencodeCliMode(!targetMode);
      setSelectedLaneMode(!targetMode);
    } finally {
      setSwitchingLane(false);
    }
  };

  const AG_RISK_STORAGE_KEY = "ag_risk_confirmed";

  const openOAuthConnection = () => {
    setShowOAuthModal(true);
  };

  const triggerOAuthConnection = () => {
    if (providerId === "antigravity" && typeof window !== "undefined") {
      const confirmed = window.localStorage.getItem(AG_RISK_STORAGE_KEY) === "true";
      if (!confirmed) {
        setShowAgRiskModal(true);
        return;
      }
    }
    // Xiaomi Desktop: auto-import local credentials first, OAuth as fallback
    if (providerId === "mimo") {
      setShowXiaomiMimoModal(true);
      return;
    }
    if (isOAuth) {
      openOAuthConnection();
      return;
    }
    setAddConnectionError("");
    setShowAddApiKeyModal(true);
  };

  const triggerApiKeyConnection = () => {
    setAddConnectionError("");
    setShowAddApiKeyModal(true);
  };

  const triggerAddConnection = () => {
    if (isOAuth) {
      triggerOAuthConnection();
      return;
    }
    triggerApiKeyConnection();
  };

  const handleAgRiskConfirm = () => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(AG_RISK_STORAGE_KEY, "true");
    }
    setShowAgRiskModal(false);
    if (isOAuth) {
      openOAuthConnection();
      return;
    }
    triggerApiKeyConnection();
  };

  const providerInfo = providerNode
    ? {
        id: providerNode.id,
        brand: providerNode.brand,
        name: providerNode.name || (providerNode.type === "anthropic-compatible" ? "Anthropic Compatible" : "OpenAI Compatible"),
        color: providerNode.type === "anthropic-compatible" ? "#9ba3b1" : "#10A37F",
        textIcon: providerNode.type === "anthropic-compatible" ? "AC" : "OC",
        apiType: providerNode.apiType,
        baseUrl: providerNode.baseUrl,
        type: providerNode.type,
        logo: providerNode.logo,
      }
    : (OAUTH_PROVIDERS[providerId] || APIKEY_PROVIDERS[providerId] || FREE_PROVIDERS[providerId] || WEB_COOKIE_PROVIDERS[providerId]);
  const authModes = providerInfo?.authModes || [];
  const isOAuth = !!OAUTH_PROVIDERS[providerId] || !!FREE_PROVIDERS[providerId] || authModes.includes("oauth");
  const supportsApiKeyAuth = !!APIKEY_PROVIDERS[providerId] || authModes.includes("apikey");
  const isFreeNoAuth = !!FREE_PROVIDERS[providerId]?.noAuth;
  const isWebCookie = !!WEB_COOKIE_PROVIDERS[providerId] || providerInfo?.category === "webCookie" || providerInfo?.authType === "cookie";
  const staticModels = getModelsByProviderId(providerId);
  const models = (providerId === "cursor" || providerId === "zed") && liveModels.length > 0
    ? liveModels
    : staticModels;
  const providerAlias = getProviderAlias(providerId);
  
  const isOpenAICompatible = isOpenAICompatibleProvider(providerId);
  const isAnthropicCompatible = isAnthropicCompatibleProvider(providerId);
  const isCompatible = isOpenAICompatible || isAnthropicCompatible;
  const hasDualAuthModes = !isCompatible && isOAuth && supportsApiKeyAuth;
  const oauthConnectionLabel =
    providerId === "xai" ? "Grok Build OAuth"
    : providerId === "gcli" ? "Grok CLI Device Login"
    : providerId === "kimi" ? "Kimi Coding OAuth"
    : "OAuth";
  const apiKeyConnectionLabel =
    providerId === "xai" ? "xAI API Key"
    : providerId === "kimi" ? "Kimi API Key"
    : (providerId === "qoder" || providerId === "qdcn") ? "PAT"
    : "API Key";
  // Resolve suffix "(level)" for a model when a thinking level is picked and the model supports it.
  const resolveThinkingSuffix = (modelId) => {
    if (!thinkingMode || thinkingMode === "auto") return null;
    const levels = getThinkingLevels(providerId, modelId);
    return levels && levels.includes(thinkingMode) ? thinkingMode : null;
  };
  const providerStorageAlias = isCompatible ? providerId : providerAlias;
  // Studio names replace the model they point at: those models leave the list below.
  const studioTargetIndex = buildStudioTargetIndex(studioModels);
  // Union of levels across this provider's reasoning models - drives the level picker options.
  // Include custom models too (e.g. manually added gpt-5.6-sol → max).
  const providerThinkingLevels = (() => {
    const set = new Set();
    const seen = new Set();
    const addLevels = (modelId) => {
      if (!modelId || seen.has(modelId)) return;
      seen.add(modelId);
      const lv = getThinkingLevels(providerId, modelId);
      if (lv) lv.forEach((l) => { if (l !== "none") set.add(l); });
    };
    for (const m of models) { if (m && m.id) addLevels(m.id); }
    for (const m of kiloFreeModels) { if (m && m.id) addLevels(m.id); }
    for (const entry of customModels) {
      if (entry.providerAlias !== providerStorageAlias) continue;
      if ((entry.kind || entry.type || "llm") !== "llm") continue;
      addLevels(entry.id);
    }
    return set.size ? ["auto", ...[...set]] : null;
  })();
  const providerDisplayAlias = isCompatible
    ? (providerNode?.prefix || providerId)
    : providerAlias;

  const fetchDisabledModels = useCallback(async () => {
    try {
      const res = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`, { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setDisabledModelIds(data.ids || []);
    } catch (error) {
      console.log("Error fetching disabled models:", error);
    }
  }, [providerStorageAlias]);

  const handleDisableModel = async (modelId) => {
    try {
      const res = await fetch("/api/models/disabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias: providerStorageAlias, ids: [modelId] }),
      });
      if (res.ok) await fetchDisabledModels();
    } catch (error) {
      console.log("Error disabling model:", error);
    }
  };

  const handleEnableModel = async (modelId) => {
    try {
      const res = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}&id=${encodeURIComponent(modelId)}`, { method: "DELETE" });
      if (res.ok) await fetchDisabledModels();
    } catch (error) {
      console.log("Error enabling model:", error);
    }
  };

  const handleDisableAll = async (ids) => {
    if (!ids.length) return;
    setConfirmState({
      title: "Disable All Models",
      message: `Disable all ${ids.length} model(s)?`,
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch("/api/models/disabled", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ providerAlias: providerStorageAlias, ids }),
          });
          if (res.ok) await fetchDisabledModels();
        } catch (error) {
          console.log("Error disabling all models:", error);
        }
      }
    });
  };

  const handleEnableAll = async () => {
    try {
      const res = await fetch(`/api/models/disabled?providerAlias=${encodeURIComponent(providerStorageAlias)}`, { method: "DELETE" });
      if (res.ok) await fetchDisabledModels();
    } catch (error) {
      console.log("Error enabling all models:", error);
    }
  };

  // Define callbacks BEFORE the useEffect that uses them
  const fetchAliases = useCallback(async () => {
    try {
      const res = await fetch("/api/models/alias");
      const data = await res.json();
      if (res.ok) {
        setModelAliases(data.aliases || {});
      }
    } catch (error) {
      console.log("Error fetching aliases:", error);
    }
  }, []);

  const fetchCustomModels = useCallback(async () => {
    try {
      const res = await fetch("/api/models/custom", { cache: "no-store" });
      const data = await res.json();
      if (res.ok) {
        setCustomModels(data.models || []);
      }
    } catch (error) {
      console.log("Error fetching custom models:", error);
    }
  }, []);

  const fetchStudioModels = useCallback(async () => {
    try {
      const res = await fetch("/api/model-editor", { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setStudioModels(data.models || []);
    } catch (error) {
      console.log("Error fetching model studio models:", error);
    }
  }, []);

  // Fetch free models from Kilo API for kilocode provider
  useEffect(() => {
    if (providerId !== "kilocode") return;
    fetch("/api/providers/kilo/free-models")
      .then((res) => res.json())
      .then((data) => { if (data.models?.length) setKiloFreeModels(data.models); })
      .catch(() => {});
  }, [providerId]);

  // Check for claimable promotional bonuses for ZCode / GLM
  useEffect(() => {
    if (providerId !== "glm" && providerId !== "zcode" && providerId !== "zc") return;
    fetch("/api/providers/glm/bonus")
      .then((res) => res.json())
      .then((data) => {
        if (data.ok && Array.isArray(data.available) && data.available.length > 0) {
          const list = [];
          for (const item of data.available) {
            for (const plan of item.plans || []) {
              list.push({ ...plan, connectionId: item.connectionId, accountName: item.accountName });
            }
          }
          setZcodeBonuses(list);
        } else {
          setZcodeBonuses([]);
        }
      })
      .catch(() => {});
  }, [providerId, connections]);

  const handleClaimZCodeBonus = async (bonus) => {
    setZcodeClaiming(true);
    setZcodeClaimMessage(null);
    setZcodeVerifyRequired(false);
    try {
      const res = await fetch("/api/providers/glm/bonus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectionId: bonus.connectionId,
          planId: bonus.planId,
          captchaParam: zcodeCaptchaParam || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        setZcodeVerifyRequired(false);
        setZcodeCaptchaParam("");
        setZcodeClaimMessage({ type: "success", text: data.message || "Bonus successfully claimed!" });
        // Refresh bonuses list after 2 seconds
        setTimeout(() => {
          fetch("/api/providers/glm/bonus")
            .then((r) => r.json())
            .then((d) => {
              if (d.ok && Array.isArray(d.available)) {
                const list = [];
                for (const item of d.available) {
                  for (const p of item.plans || []) list.push({ ...p, connectionId: item.connectionId });
                }
                setZcodeBonuses(list);
              }
            })
            .catch(() => {});
        }, 2000);
      } else if (data.verifyRequired) {
        // Aliyun NoCaptcha can only be completed inside the ZCode app, store
        // the verify links and show the verify panel. Auto-opening from an
        // async handler gets blocked by popup blockers, so the panel button
        // carries the real user gesture.
        setZcodeVerifyRequired(true);
        setZcodeVerifyUrl(data.verifyUrl || "https://zcode.z.ai");
        setZcodeAppDeepLink(data.appDeepLink || "zcode://");
        setZcodeClaimMessage({
          type: "error",
          text:
            data.message ||
            "Aliyun verification is required. Open the ZCode app, complete verification, copy the verification parameter, then try claiming again.",
        });
      } else {
        setZcodeClaimMessage({ type: "error", text: data.error || "Failed to claim bonus." });
      }
    } catch (e) {
      setZcodeClaimMessage({ type: "error", text: e.message || "Network error while claiming." });
    } finally {
      setZcodeClaiming(false);
    }
  };

  const fetchConnections = useCallback(async () => {
    try {
      const [connectionsRes, nodesRes, proxyPoolsRes, settingsRes] = await Promise.all([
        fetch("/api/providers", { cache: "no-store" }),
        fetch("/api/provider-nodes", { cache: "no-store" }),
        fetch("/api/proxy-pools?isActive=true", { cache: "no-store" }),
        fetch("/api/settings", { cache: "no-store" }),
      ]);
      const connectionsData = await connectionsRes.json();
      const nodesData = await nodesRes.json();
      const proxyPoolsData = await proxyPoolsRes.json();
      const settingsData = settingsRes.ok ? await settingsRes.json() : {};
      if (connectionsRes.ok) {
        const filtered = (connectionsData.connections || []).filter(c => c.provider === providerId);
        setConnections(filtered);
        if (connectionsData.opencodeInstalled !== undefined) {
          setOpencodeInstalled(Boolean(connectionsData.opencodeInstalled));
        }
      }
      if (proxyPoolsRes.ok) {
        setProxyPools(proxyPoolsData.proxyPools || []);
      }
      // Load per-provider strategy override
      const override = (settingsData.providerStrategies || {})[providerId] || {};
      const isCli = settingsData.opencodeCliMode === true;
      setOpencodeCliMode(isCli);
      setSelectedLaneMode(isCli);
      setProviderStrategy(override.fallbackStrategy || null);
      setProviderStickyLimit(override.stickyRoundRobinLimit != null ? String(override.stickyRoundRobinLimit) : "1");
      // Load per-provider thinking config
      const thinkingCfg = (settingsData.providerThinking || {})[providerId] || {};
      setThinkingMode(thinkingCfg.mode || "auto");
      const autoPingSettingsKey = AUTO_PING_SETTINGS_KEYS[providerId];
      const apCfg = autoPingSettingsKey ? settingsData[autoPingSettingsKey] || {} : {};
      setAutoPing({ enabled: apCfg.enabled === true, connections: apCfg.connections || {}, schedules: apCfg.schedules || {} });
      if (nodesRes.ok) {
        let node = (nodesData.nodes || []).find((entry) => entry.id === providerId) || null;

        // Newly created compatible nodes can be briefly unavailable on one worker.
        // Retry a few times before showing "Provider not found".
        if (!node && isCompatible) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            const retryRes = await fetch("/api/provider-nodes", { cache: "no-store" });
            if (!retryRes.ok) continue;
            const retryData = await retryRes.json();
            node = (retryData.nodes || []).find((entry) => entry.id === providerId) || null;
            if (node) break;
          }
        }

        setProviderNode(node);
      }
    } catch (error) {
      console.log("Error fetching connections:", error);
    } finally {
      setLoading(false);
    }
  }, [providerId, isCompatible]);

  const handleUpdateNode = async (formData) => {
    try {
      const res = await fetch(`/api/provider-nodes/${providerId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      const data = await res.json();
      if (res.ok) {
        setProviderNode(data.node);
        await fetchConnections();
        setShowEditNodeModal(false);
        return { ok: true };
      }
      return { error: data.error || "Failed to update provider node." };
    } catch (error) {
      console.log("Error updating provider node:", error);
      return { error: "Unable to update the provider node. Please try again." };
    }
  };

  const saveProviderStrategy = async (strategy, stickyLimit) => {
    try {
      const settingsRes = await fetch("/api/settings", { cache: "no-store" });
      const settingsData = settingsRes.ok ? await settingsRes.json() : {};
      const current = settingsData.providerStrategies || {};

      // Build override: null strategy means remove override, use global
      const override = {};
      if (strategy) override.fallbackStrategy = strategy;
      if (strategy === "round-robin" && stickyLimit !== "") {
        override.stickyRoundRobinLimit = Number(stickyLimit) || 3;
      }

      const updated = { ...current };
      if (Object.keys(override).length === 0) {
        delete updated[providerId];
      } else {
        updated[providerId] = override;
      }

      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerStrategies: updated }),
      });
    } catch (error) {
      console.log("Error saving provider strategy:", error);
    }
  };

  const handleRoundRobinToggle = (enabled) => {
    const strategy = enabled ? "round-robin" : null;
    const sticky = enabled ? (providerStickyLimit || "1") : providerStickyLimit;
    if (enabled && !providerStickyLimit) setProviderStickyLimit("1");
    setProviderStrategy(strategy);
    saveProviderStrategy(strategy, sticky);
  };

  const handleStickyLimitChange = (value) => {
    setProviderStickyLimit(value);
    saveProviderStrategy("round-robin", value);
  };

  const saveThinkingConfig = async (mode) => {
    try {
      const settingsRes = await fetch("/api/settings", { cache: "no-store" });
      const settingsData = settingsRes.ok ? await settingsRes.json() : {};
      const current = settingsData.providerThinking || {};
      const updated = { ...current };
      if (!mode || mode === "auto") {
        delete updated[providerId];
      } else {
        updated[providerId] = { mode };
      }
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerThinking: updated }),
      });
    } catch (error) {
      console.log("Error saving thinking config:", error);
    }
  };

  const handleThinkingModeChange = (mode) => {
    setThinkingMode(mode);
    saveThinkingConfig(mode);
  };

  const saveAutoPing = async (next) => {
    const autoPingSettingsKey = AUTO_PING_SETTINGS_KEYS[providerId];
    if (!autoPingSettingsKey) return;

    setAutoPing(next);
    try {
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [autoPingSettingsKey]: next }),
      });
    } catch (error) {
      console.log("Error saving auto-ping config:", error);
    }
  };

  const handleSaveAutoPing = (connectionId, { reactive, schedule }) => {
    saveAutoPing({
      ...autoPing,
      connections: { ...autoPing.connections, [connectionId]: reactive },
      schedules: { ...autoPing.schedules, [connectionId]: schedule },
    });
  };

  useEffect(() => {
    fetchConnections();
    fetchAliases();
    fetchCustomModels();
    fetchStudioModels();
    fetchDisabledModels();
  }, [fetchConnections, fetchAliases, fetchCustomModels, fetchDisabledModels]);

  // Live per-connection catalogs (cursor, zed): the static registry carries
  // no usable list, so resolve from the active connection. Fires only when
  // the provider id or connection list changes - no polling, no loop.
  // Cursor path is statement-identical to before; zed adds error surfacing.
  useEffect(() => {
    const isLiveCatalog = providerId === "cursor" || providerId === "zed";
    if (!isLiveCatalog) {
      setLiveModels([]);
      return;
    }

    const connection = connections.find((item) => item.isActive !== false);
    if (!connection?.id) {
      setLiveModels([]);
      if (providerId === "zed") setLiveModelsError(null);
      return;
    }

    let cancelled = false;
    if (providerId === "zed") setLiveModelsError(null);
    fetch(`/api/providers/${connection.id}/models`, { cache: "no-store" })
      .then(async (res) => ({ ok: res.ok, data: await res.json().catch(() => null) }))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (ok && Array.isArray(data?.models) && data.models.length > 0) {
          setLiveModels(data.models);
          if (providerId === "zed" && data?.warning) setLiveModelsError(data.warning);
          return;
        }
        if (providerId === "zed") {
          setLiveModels([]);
          setLiveModelsError(data?.warning || data?.error || "Zed returned no live models.");
        }
      })
      .catch(() => {
        if (!cancelled && providerId === "zed") {
          setLiveModels([]);
          setLiveModelsError("Failed to reach the Zed model catalog.");
        }
      });

    return () => { cancelled = true; };
  }, [providerId, connections]);

  // Fetch suggested models from provider's public API (if configured).
  // Resolve aliases (e.g. "oc") to the registry id so the lookup hits even
  // when the URL carries an alias instead of the registry key.
  useEffect(() => {
    const resolvedId = resolveProviderId(providerId);
    const fetcher = (OAUTH_PROVIDERS[resolvedId] || APIKEY_PROVIDERS[resolvedId] || FREE_PROVIDERS[resolvedId] || WEB_COOKIE_PROVIDERS[resolvedId])?.modelsFetcher;
    if (!fetcher) {
      setSuggestedModels([]);
      setSuggestedModelsError(null);
      return;
    }
    let cancelled = false;
    fetchSuggestedModels(fetcher).then(({ data, error }) => {
      if (cancelled) return;
      setSuggestedModels(data);
      setSuggestedModelsError(error);
    });
    return () => { cancelled = true; };
  }, [providerId]);

  const handleSetAlias = async (modelId, alias, providerAliasOverride = providerAlias) => {
    const fullModel = `${providerAliasOverride}/${modelId}`;
    try {
      const res = await fetch("/api/models/alias", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: fullModel, alias }),
      });
      if (res.ok) {
        await fetchAliases();
      } else {
        const data = await res.json();
        alert(data.error || "Failed to set alias");
      }
    } catch (error) {
      console.log("Error setting alias:", error);
    }
  };

  const handleDeleteAlias = async (alias) => {
    try {
      const res = await fetch(`/api/models/alias?alias=${encodeURIComponent(alias)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        await fetchAliases();
      }
    } catch (error) {
      console.log("Error deleting alias:", error);
    }
  };

  // `transport` pins a realtime STT dispatch marker (shared whitelist
  // STT_TRANSPORT_META); the API only honours it on type "stt" records.
  const handleAddCustomModel = async (modelId, type = "llm", providerAliasOverride = providerStorageAlias, caps, transport, ownedBy = "", multipliers = {}) => {
    try {
      const res = await fetch("/api/models/custom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerAlias: providerAliasOverride,
          id: modelId,
          type,
          ...(caps ? { caps } : {}),
          ...(transport ? { transport } : {}),
          ...(ownedBy ? { ownedBy } : {}),
          ...(multipliers.inputMultiplier ? { inputMultiplier: multipliers.inputMultiplier } : {}),
          ...(multipliers.outputMultiplier ? { outputMultiplier: multipliers.outputMultiplier } : {}),
          ...(multipliers.antiProbe !== undefined ? { antiProbe: multipliers.antiProbe } : {}),
        }),
      });
      if (res.ok) {
        await fetchCustomModels();
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("customModelChanged"));
      } else {
        const data = await res.json();
        alert(data.error || "Failed to add custom model");
      }
    } catch (error) {
      console.log("Error adding custom model:", error);
    }
  };

  const handleDeleteCustomModel = async (modelId, type = "llm", providerAliasOverride = providerStorageAlias) => {
    try {
      const params = new URLSearchParams({ providerAlias: providerAliasOverride, id: modelId, type });
      const res = await fetch(`/api/models/custom?${params}`, { method: "DELETE" });
      if (res.ok) {
        await fetchCustomModels();
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("customModelChanged"));
      }
    } catch (error) {
      console.log("Error deleting custom model:", error);
    }
  };

  // Long model imports report into the task store so the bell carries -
  // mirroring how Setup / proxy-pools / token-saver long runs do it.
  const startImportTask = (taskId, title) => {
    useTaskStore.getState().start({
      id: taskId,
      title,
      message: "Fetching model list...",
      progress: 0,
      href: typeof window !== "undefined" ? window.location.pathname : null,
    });
  };
  const finishImportTask = (taskId, message) => {
    useTaskStore.getState().update(taskId, {
      message,
      progress: 100,
      state: "done",
    });
    useTaskStore.getState().finish(taskId);
  };

  // Fetch Qoder model list and automatically add to available models
  const handleImportQoderModels = async () => {
    if (importingQoderModels) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) {
      alert(translate("Please add an active Qoder connection first"));
      return;
    }

    const taskId = `import-qoder-models-${Date.now()}`;
    setImportingQoderModels(true);
    startImportTask(taskId, "Importing Qoder models");
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`);
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || translate("Failed to fetch models"));
        finishImportTask(taskId, data.error || "Fetch failed");
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        alert(translate("No models returned"));
        finishImportTask(taskId, "No models returned");
        return;
      }
      useTaskStore.getState().update(taskId, { message: `Adding ${models.length} models...`, progress: 0 });

      let importedCount = 0;
      for (const [index, model] of models.entries()) {
        const modelId = model.id || model.name;
        if (!modelId) continue;
        useTaskStore.getState().update(taskId, {
          message: `Checking ${modelId} (${index + 1}/${models.length})...`,
          progress: Math.round(((index + 1) / models.length) * 100),
        });
        
        // Qoder model ID format may be "qoder/auto", "qdcn/auto" or "auto",
        // need to remove the provider prefix before storing.
        const cleanModelId = modelId.replace(/^(qdcn|qoder)\//, "");
        const alreadyExists = customModels.some(
          (entry) => entry.providerAlias === providerStorageAlias && entry.id === cleanModelId && (entry.kind || entry.type || "llm") === "llm"
        ) || Object.values(modelAliases).includes(`${providerStorageAlias}/${cleanModelId}`);
        if (alreadyExists) {
          continue;
        }

        await handleAddCustomModel(cleanModelId, "llm", providerStorageAlias);
        importedCount += 1;
      }
      
      if (importedCount === 0) {
        finishImportTask(taskId, "All models already exist");
      } else {
        finishImportTask(taskId, `Added ${importedCount} models`);
      }
    } catch (error) {
      console.log("Error importing Qoder models:", error);
      finishImportTask(taskId, "Fetch failed");
    } finally {
      setImportingQoderModels(false);
    }
  };
  // Fetch the live Cline /models catalog and add every model not yet present.
  // Cline and ClinePass share the same catalog endpoint (api.cline.bot/api/v1/models).
  const handleImportClineModels = async () => {
    if (importingClineModels) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) {
      alert(translate("Please add an active Cline connection first"));
      return;
    }
    const taskId = `import-cline-models-${Date.now()}`;
    setImportingClineModels(true);
    startImportTask(taskId, "Importing Cline models");
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`);
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || translate("Failed to fetch models"));
        finishImportTask(taskId, data.error || "Fetch failed");
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        alert(translate("No models returned"));
        finishImportTask(taskId, "No models returned");
        return;
      }
      useTaskStore.getState().update(taskId, { message: `Adding ${models.length} models...`, progress: 0 });
      let importedCount = 0;
      for (const [index, model] of models.entries()) {
        const modelId = model.id || model.name;
        if (!modelId) continue;
        useTaskStore.getState().update(taskId, {
          message: `Checking ${modelId} (${index + 1}/${models.length})...`,
          progress: Math.round(((index + 1) / models.length) * 100),
        });
        const alreadyExists = customModels.some(
          (entry) => entry.providerAlias === providerStorageAlias && entry.id === modelId && (entry.kind || entry.type || "llm") === "llm"
        ) || Object.values(modelAliases).includes(`${providerStorageAlias}/${modelId}`);
        if (alreadyExists) {
          continue;
        }
        await handleAddCustomModel(modelId, "llm", providerStorageAlias);
        importedCount += 1;
      }
      if (importedCount === 0) {
        finishImportTask(taskId, "All models already exist");
      } else {
        finishImportTask(taskId, `Added ${importedCount} models`);
      }
    } catch (error) {
      console.log("Error importing Cline models:", error);
      finishImportTask(taskId, "Fetch failed");
    } finally {
      setImportingClineModels(false);
    }
  };

  const handleRunOneByOneTest = async () => {
    if (oneByOneRunning || connections.length === 0) return;

    const queuedState = Object.fromEntries(
      connections.map((connection) => [connection.id, { state: "queued", error: null }]),
    );

    stopOneByOneRef.current = false;
    setOneByOneRunning(true);
    setOneByOneStopping(false);
    setOneByOneCurrentConnectionId(null);
    setOneByOneResults(queuedState);
    setOneByOneSummary({ total: connections.length, completed: 0, passed: 0, failed: 0, stopped: false });

    let passed = 0;
    let failed = 0;

    try {
      for (let index = 0; index < connections.length; index += 1) {
        if (stopOneByOneRef.current) {
          setOneByOneSummary({
            total: connections.length,
            completed: index,
            passed,
            failed,
            stopped: true,
          });
          break;
        }

        const connection = connections[index];
        setOneByOneCurrentConnectionId(connection.id);
        setOneByOneResults((prev) => ({
          ...prev,
          [connection.id]: { state: "testing", error: null },
        }));

        try {
          const res = await fetch(`/api/providers/${connection.id}/test`, { method: "POST" });
          const data = await res.json();
          const valid = !!data.valid;

          if (valid) {
            passed += 1;
          } else {
            failed += 1;
          }

          setOneByOneResults((prev) => ({
            ...prev,
            [connection.id]: {
              state: valid ? "success" : "failed",
              error: valid ? null : (data.error || null),
            },
          }));
        } catch (error) {
          failed += 1;
          setOneByOneResults((prev) => ({
            ...prev,
            [connection.id]: {
              state: "failed",
              error: error.message || "Test failed",
            },
          }));
        }

        setOneByOneSummary({
          total: connections.length,
          completed: index + 1,
          passed,
          failed,
          stopped: false,
        });

        if (index < connections.length - 1) {
          await sleep(ONE_BY_ONE_DELAY_MS);
        }
      }
    } finally {
      setOneByOneCurrentConnectionId(null);
      setOneByOneRunning(false);
      setOneByOneStopping(false);
      stopOneByOneRef.current = false;
    }
  };

  const handleStopOneByOneTest = () => {
    if (!oneByOneRunning) return;
    stopOneByOneRef.current = true;
    setOneByOneStopping(true);
  };

  const handleDelete = async (id) => {
    setConfirmState({
      title: "Delete Connection",
      message: "Delete this connection?",
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
          if (res.ok) {
            setConnections(prev => prev.filter(c => c.id !== id));
          }
        } catch (error) {
          console.log("Error deleting connection:", error);
        }
      }
    });
  };

  const handleBulkDelete = () => {
    const count = selectedConnectionIds.length;
    if (count === 0) return;
    setConfirmState({
      title: `Delete ${count} Connection${count > 1 ? "s" : ""}`,
      message: `Delete ${count} connection${count > 1 ? "s" : ""}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmState(null);
        let failed = 0;
        const idsToDelete = [...selectedConnectionIds];
        for (const id of idsToDelete) {
          try {
            const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
            if (!res.ok) failed += 1;
          } catch (error) {
            console.log("Error deleting connection:", error);
            failed += 1;
          }
        }
        setConnections(prev => prev.filter(c => !idsToDelete.includes(c.id)));
        setSelectedConnectionIds([]);
        if (failed > 0) alert(`Deleted ${idsToDelete.length - failed} connection(s), ${failed} failed.`);
      }
    });
  };

  const handleOAuthSuccess = () => {
    fetchConnections();
    setShowOAuthModal(false);
  };

  const handleIFlowCookieSuccess = () => {
    fetchConnections();
    setShowIFlowCookieModal(false);
  };

  const handleSaveApiKey = async (formData) => {
    setAddConnectionError("");
    try {
      const res = await fetch("/api/providers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId, ...formData }),
      });

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (res.ok) {
        await fetchConnections();
        setShowAddApiKeyModal(false);
        return;
      }

      setAddConnectionError(data?.error || "Failed to save connection");
    } catch (error) {
      console.log("Error saving connection:", error);
      setAddConnectionError("Failed to save connection");
    }
  };

  const handleUpdateConnection = async (formData) => {
    try {
      const res = await fetch(`/api/providers/${selectedConnection.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      });
      if (res.ok) {
        await fetchConnections();
        setShowEditModal(false);
      }
    } catch (error) {
      console.log("Error updating connection:", error);
    }
  };

  const handleUpdateConnectionStatus = async (id, isActive) => {
    try {
      const res = await fetch(`/api/providers/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (res.ok) {
        setConnections(prev => prev.map(c => c.id === id ? { ...c, isActive } : c));
      }
    } catch (error) {
      console.log("Error updating connection status:", error);
    }
  };

  const handleSwapPriority = async (index1, index2) => {
    // Optimistic update state
    const newConnections = [...connections];
    [newConnections[index1], newConnections[index2]] = [newConnections[index2], newConnections[index1]];
    setConnections(newConnections);

    try {
      await Promise.all([
        fetch(`/api/providers/${newConnections[index1].id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ priority: index1 }),
        }),
        fetch(`/api/providers/${newConnections[index2].id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ priority: index2 }),
        }),
      ]);
    } catch (error) {
      console.log("Error swapping priority:", error);
      await fetchConnections();
    }
  };

  const selectedConnections = connections.filter((conn) => selectedConnectionIds.includes(conn.id));
  const allSelected = connections.length > 0 && selectedConnectionIds.length === connections.length;

  const toggleSelectConnection = (connectionId) => {
    setSelectedConnectionIds((prev) => (
      prev.includes(connectionId)
        ? prev.filter((id) => id !== connectionId)
        : [...prev, connectionId]
    ));
  };

  const toggleSelectAllConnections = () => {
    if (allSelected) {
      setSelectedConnectionIds([]);
      return;
    }
    setSelectedConnectionIds(connections.map((conn) => conn.id));
  };

  const clearSelection = () => {
    setSelectedConnectionIds([]);
    setBulkProxyPoolId("__none__");
  };

  useEffect(() => {
    setSelectedConnectionIds((prev) => prev.filter((id) => connections.some((conn) => conn.id === id)));
  }, [connections]);

  const selectedProxySummary = (() => {
    if (selectedConnections.length === 0) return "";
    const poolIds = new Set(selectedConnections.map((conn) => conn.providerSpecificData?.proxyPoolId || "__none__"));
    if (poolIds.size === 1) {
      const onlyId = [...poolIds][0];
      if (onlyId === "__none__") return "All selected currently unbound";
      const pool = proxyPools.find((p) => p.id === onlyId);
      return `All selected currently bound to ${pool?.name || onlyId}`;
    }
    return "Selected connections have mixed proxy bindings";
  })();

  const openBulkProxyModal = () => {
    if (selectedConnections.length === 0) return;
    const uniquePoolIds = [...new Set(selectedConnections.map((conn) => conn.providerSpecificData?.proxyPoolId || "__none__"))];
    setBulkProxyPoolId(uniquePoolIds.length === 1 ? uniquePoolIds[0] : "__none__");
    setShowBulkProxyModal(true);
  };

  const closeBulkProxyModal = () => {
    if (bulkUpdatingProxy) return;
    setShowBulkProxyModal(false);
  };

  const applyProxyAssignments = async (assignments) => {
    setBulkUpdatingProxy(true);
    try {
      let failed = 0;
      for (const { connectionId, proxyPoolId } of assignments) {
        try {
          const res = await fetch(`/api/providers/${connectionId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ proxyPoolId }),
          });
          if (!res.ok) failed += 1;
        } catch (e) {
          console.log("Error applying proxy for", connectionId, e);
          failed += 1;
        }
      }
      if (failed > 0) alert(`Updated with ${failed} failed request(s).`);
      await fetchConnections();
      setShowBulkProxyModal(false);
    } finally {
      setBulkUpdatingProxy(false);
    }
  };

  const handleApplySinglePool = (proxyPoolId) => {
    const targets = connections.map((c) => ({ connectionId: c.id, proxyPoolId }));
    return applyProxyAssignments(targets);
  };

  const handleApplyOneToOne = () => {
    const activePools = proxyPools.filter((p) => p.isActive === true);
    if (activePools.length === 0) {
      alert("No active proxy pools available.");
      return;
    }
    const targets = connections.map((c, i) => ({
      connectionId: c.id,
      proxyPoolId: activePools[i % activePools.length].id,
    }));
    return applyProxyAssignments(targets);
  };


  const isSelected = (connectionId) => selectedConnectionIds.includes(connectionId);

  const connectionsList = (
    <div className="flex min-w-0 flex-col divide-y divide-black/[0.03] dark:divide-white/[0.03] max-h-[500px] overflow-y-auto pr-1">
      {connections
        .map((conn, index) => (
          <div key={conn.id} className="flex min-w-0 items-stretch">
            <div className="flex shrink-0 items-center pl-1 sm:pl-2">
              <input
                type="checkbox"
                checked={isSelected(conn.id)}
                onChange={() => toggleSelectConnection(conn.id)}
                className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
              />
            </div>
            <div className="flex-1 min-w-0">
              <ConnectionRow
                connection={conn}
                proxyPools={proxyPools}
                isOAuth={isOAuth}
                isFirst={index === 0}
                isLast={index === connections.length - 1}
                onMoveUp={() => handleSwapPriority(index, index - 1)}
                onMoveDown={() => handleSwapPriority(index, index + 1)}
                onToggleActive={(isActive) => handleUpdateConnectionStatus(conn.id, isActive)}
                autoPing={AUTO_PING_SETTINGS_KEYS[providerId] && conn.authType === "oauth" ? {
                  isActive: autoPing.connections[conn.id] === true || autoPing.schedules?.[conn.id]?.enabled === true,
                  reactiveOn: autoPing.connections[conn.id] === true,
                  provider: providerId,
                  scheduleOn: autoPing.schedules?.[conn.id]?.enabled === true,
                  scheduleSummary: getScheduleSlotLabels(autoPing.schedules?.[conn.id]).join(" / "),
                  onConfigure: () => setScheduleConnection(conn),
                } : null}
                onUpdateProxy={async (proxyPoolId) => {
                  try {
                    const res = await fetch(`/api/providers/${conn.id}`, {
                      method: "PUT",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ proxyPoolId: proxyPoolId || null }),
                    });
                    if (res.ok) {
                      setConnections(prev => prev.map(c =>
                        c.id === conn.id
                          ? { ...c, providerSpecificData: { ...c.providerSpecificData, proxyPoolId: proxyPoolId || null } }
                          : c
                      ));
                    }
                  } catch (error) {
                    console.log("Error updating proxy:", error);
                  }
                }}
                onEdit={() => {
                  setSelectedConnection(conn);
                  setShowEditModal(true);
                }}
                onDelete={() => handleDelete(conn.id)}
                oneByOneStatus={oneByOneResults[conn.id] || null}
              />
            </div>
          </div>
        ))}
    </div>
  );

  const activePools = proxyPools.filter((p) => p.isActive === true);

  const bulkActionModal = (
    <Modal
      isOpen={showBulkProxyModal}
      onClose={closeBulkProxyModal}
      title={`Apply Proxy (${connections.length} connections)`}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col">
          <button
            onClick={handleApplyOneToOne}
            disabled={bulkUpdatingProxy || activePools.length === 0}
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-text-muted text-[18px]">sync_saved_locally</span>
            <span className="text-sm text-text-main">One-to-one (rotate)</span>
          </button>
          <button
            onClick={() => handleApplySinglePool(null)}
            disabled={bulkUpdatingProxy}
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-text-muted text-[18px]">do_not_disturb_on</span>
            <span className="text-sm text-text-main">None (unbind all)</span>
          </button>
          {proxyPools.map((pool) => (
            <button
              key={pool.id}
              onClick={() => handleApplySinglePool(pool.id)}
              disabled={bulkUpdatingProxy || pool.isActive !== true}
              className="flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-text-muted text-[18px]">hub</span>
              <span className="truncate text-sm text-text-main">{pool.name}</span>
              {pool.isActive !== true && (
                <span className="text-[10px] text-text-muted">(inactive)</span>
              )}
            </button>
          ))}
        </div>

        {bulkUpdatingProxy && <p className="text-xs text-text-muted">Applying...</p>}

        <Button onClick={closeBulkProxyModal} variant="ghost" fullWidth disabled={bulkUpdatingProxy}>
          Cancel
        </Button>
      </div>
    </Modal>
  );

  const handleTestModel = async (modelId) => {
    if (testingModelIds.has(modelId)) return;
    setTestingModelIds((prev) => new Set(prev).add(modelId));
    try {
      const res = await fetch("/api/models/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: `${providerStorageAlias}/${modelId}` }),
      });
      const data = await res.json();
      setModelTestResults((prev) => ({ ...prev, [modelId]: data.ok ? "ok" : "error" }));
      setModelsTestError(data.ok ? "" : (data.error || "Model not reachable"));
    } catch {
      setModelTestResults((prev) => ({ ...prev, [modelId]: "error" }));
      setModelsTestError("Network error");
    } finally {
      setTestingModelIds((prev) => { const n = new Set(prev); n.delete(modelId); return n; });
    }
  };

  const renderModelsSection = () => {
    if (isCompatible) {
      return (
        <CompatibleModelsSection
          providerStorageAlias={providerStorageAlias}
          providerDisplayAlias={providerDisplayAlias}
          modelAliases={modelAliases}
          customModels={customModels}
          copied={copied}
          onCopy={copy}
          onSetAlias={handleSetAlias}
          onDeleteAlias={handleDeleteAlias}
          onAddCustomModel={(modelId) => handleAddCustomModel(modelId, "llm", providerStorageAlias)}
          onDeleteCustomModel={(modelId) => handleDeleteCustomModel(modelId, "llm", providerStorageAlias)}
          connections={connections}
          isAnthropic={isAnthropicCompatible}
        />
      );
    }
    // Combine hardcoded models with Kilo free models (deduplicated)
    // Exclude non-llm models (embedding, tts, etc.) - they have dedicated pages under media-providers.
    // System One stays: its lane is routable inside normal chat routing, the model
    // picker lists it, and hiding it here made the two screens disagree.
    // For all providers, built-in catalog models start in "Suggested models"
    // and only rise to the active list when explicitly added with (+).
    // Disabled/removed models return to suggestions.
    const allModels = [];
    const disabledSet = new Set(disabledModelIds);
    const displayModels = [];
    const disabledDisplayModels = [];
    const customModelRows = getProviderCustomModelRows({
      customModels,
      modelAliases,
      providerAlias: providerStorageAlias,
      builtInModels: [],
      type: "llm",
    }).filter((row) => !studioTargetIndex.isStudioTarget(providerStorageAlias, row.id));
    return (
      <div className="flex flex-wrap gap-3">
        {/* Custom models first */}
        {customModelRows.map((model) => {
          const suggested = suggestedModels.find((s) => s.id === model.id);
          const effectiveIsFree = suggested?.isFree !== undefined ? suggested.isFree : (model.isFree !== undefined ? model.isFree : (isFreeNoAuth));
          return (
            <ModelRow
              key={`${model.source}-${model.fullModel}`}
              model={{ id: model.id, name: model.name }}
              fullModel={`${providerDisplayAlias}/${model.id}`}
              alias={model.alias}
              copied={copied}
              onCopy={copy}
              onSetAlias={() => {}}
              onDeleteAlias={() => {
                if (model.source === "custom") {
                  handleDeleteCustomModel(model.id, "llm", providerStorageAlias);
                } else {
                  handleDeleteAlias(model.alias);
                }
              }}
              testStatus={modelTestResults[model.id]}
              onTest={connections.length > 0 || isFreeNoAuth ? () => handleTestModel(model.id) : undefined}
              isTesting={testingModelIds.has(model.id)}
              isCustom
              isFree={effectiveIsFree}
              caps={getCaps(`${providerId}/${model.id}`)}
              thinkingSuffix={resolveThinkingSuffix(model.id)}
            />
          );
        })}

        {displayModels.map((model) => {
          const suggested = suggestedModels.find((s) => s.id === model.id);
          const effectiveIsFree = suggested?.isFree !== undefined ? suggested.isFree : (model.isFree !== undefined ? model.isFree : (isFreeNoAuth));
          const fullModel = `${providerStorageAlias}/${model.id}`;
          const oldFormatModel = `${providerId}/${model.id}`;
          const existingAlias = Object.entries(modelAliases).find(
            ([, m]) => m === fullModel || m === oldFormatModel
          )?.[0];
          return (
            <ModelRow
              key={model.id}
              model={model}
              fullModel={`${providerDisplayAlias}/${model.id}`}
              alias={existingAlias}
              copied={copied}
              onCopy={copy}
              onSetAlias={(alias) => handleSetAlias(model.id, alias, providerStorageAlias)}
              onDeleteAlias={() => handleDeleteAlias(existingAlias)}
              testStatus={modelTestResults[model.id]}
              onTest={connections.length > 0 || isFreeNoAuth ? () => handleTestModel(model.id) : undefined}
              isTesting={testingModelIds.has(model.id)}
              isFree={effectiveIsFree}
              onDisable={() => handleDisableModel(model.id)}
              caps={getCaps(`${providerId}/${model.id}`)}
              thinkingSuffix={resolveThinkingSuffix(model.id)}
            />
          );
        })}

        {/* Add model button - inline, same style as model chips */}
        <button
          onClick={() => setShowAddCustomModel(true)}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-primary/40 px-3 py-2 text-xs text-primary transition-colors hover:border-primary hover:bg-primary/5 sm:w-auto"
        >
          <span className="material-symbols-outlined text-sm">add_circle</span>
          Add Model
        </button>

        {/* Import Qoder models button - only show for qoder/qdcn provider */}
        {(providerId === "qoder" || providerId === "qdcn") && connections.some((conn) => conn.isActive !== false) && (
          <button
            onClick={handleImportQoderModels}
            disabled={importingQoderModels}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-blue-500/40 px-3 py-2 text-xs text-blue-600 dark:text-blue-400 transition-colors hover:border-blue-500 hover:bg-blue-500/5 sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-sm" style={importingQoderModels ? { animation: "spin 1s linear infinite" } : undefined}>
              {importingQoderModels ? "progress_activity" : "download"}
            </span>
            {importingQoderModels ? translate("Fetching...") : translate("Fetch Qoder Models")}
          </button>
        )}

        {/* Import Cline /models catalog button - only show for cline and clinepass providers */}
        {(providerId === "cline" || providerId === "clinepass") && connections.some((conn) => conn.isActive !== false) && (
          <button
            onClick={handleImportClineModels}
            disabled={importingClineModels}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-blue-500/40 px-3 py-2 text-xs text-blue-600 dark:text-blue-400 transition-colors hover:border-blue-500 hover:bg-blue-500/5 sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-sm" style={importingClineModels ? { animation: "spin 1s linear infinite" } : undefined}>
              {importingClineModels ? "progress_activity" : "download"}
            </span>
            {importingClineModels ? translate("Fetching...") : translate("Import from /models")}
          </button>
        )}

        {/* Suggested models from provider API or built-in catalog - show only models not yet added. */}
        {(() => {
          const addedFullModels = new Set([
            ...Object.values(modelAliases),
            ...customModelRows.map((model) => model.fullModel),
          ]);
          // Combine suggestedModels from API and built-in models
          const combinedAvailable = [
            ...suggestedModels,
            ...models.filter(Boolean).map((m) => ({ id: m.id, name: m.name || m.id, isFree: m.isFree })),
            ...kiloFreeModels.filter(Boolean).map((m) => ({ id: m.id, name: m.name || m.id, isFree: true })),
          ];
          // Deduplicate by ID
          const seenIds = new Set();
          const uniqueAvailable = [];
          for (const m of combinedAvailable) {
            if (!m?.id || seenIds.has(m.id)) continue;
            seenIds.add(m.id);
            uniqueAvailable.push(m);
          }

          const notAdded = uniqueAvailable.filter(
            (m) => !addedFullModels.has(`${providerStorageAlias}/${m.id}`) && !addedFullModels.has(m.id)
          );
          const freeSuggested = notAdded.filter((m) => m.isFree === true || m.id.endsWith("-free"));
          const paidSuggested = notAdded.filter((m) => m.isFree !== true && !m.id.endsWith("-free"));

          if (notAdded.length === 0 && !suggestedModelsError) return null;
          return (
            <div className="w-full mt-2">
              {freeSuggested.length > 0 && (
                <>
                  <p className="text-xs text-text-muted mb-2">Suggested free models ({freeSuggested.length}):</p>
                  <div className="flex flex-wrap gap-2 mb-3">
                    {freeSuggested.map((m) => (
                      <button
                        key={m.id}
                        onClick={async () => {
                          await handleAddCustomModel(m.id, "llm", providerStorageAlias);
                          if (disabledSet.has(m.id)) {
                            await handleEnableModel(m.id);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-green-500/30 dark:border-green-500/25 text-xs text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors"
                        title={m.contextLength != null ? `${m.name} · ${(m.contextLength / 1000).toFixed(0)}k ctx` : m.name}
                      >
                        <span className="material-symbols-outlined text-[13px] leading-none">add_circle</span>
                        <span>{m.id.split("/").pop()}</span>
                        <ModelTierBadge model={m.id} providerId={providerStorageAlias} isFree={m.isFree} />
                      </button>
                    ))}
                  </div>
                </>
              )}
              {suggestedModelsError && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 mb-2">{suggestedModelsError}</p>
              )}
              {paidSuggested.length > 0 && (
                <>
                  <p className="text-xs text-text-muted mb-2">Other models ({paidSuggested.length}):</p>
                  <div className="flex flex-wrap gap-2">
                    {paidSuggested.map((m) => (
                      <button
                        key={m.id}
                        onClick={async () => {
                          await handleAddCustomModel(m.id, "llm", providerStorageAlias);
                          if (disabledSet.has(m.id)) {
                            await handleEnableModel(m.id);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-black/10 dark:border-white/10 text-xs text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors"
                        title={m.contextLength != null ? `${m.name} · ${(m.contextLength / 1000).toFixed(0)}k ctx` : m.name}
                      >
                        <span className="material-symbols-outlined text-[13px] leading-none">add_circle</span>
                        <span>{m.id.split("/").pop()}</span>
                        <ModelTierBadge model={m.id} providerId={providerStorageAlias} isFree={m.isFree} />
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          );
        })()}

        {/* Disabled models - restorable (not shown for OpenCode V1 and V2 since models return to suggestions) */}
        {disabledDisplayModels.length > 0 && !isOpenCode && (
          <div className="w-full mt-2">
            <p className="text-xs text-text-muted mb-2">Disabled models ({disabledDisplayModels.length}):</p>
            <div className="flex flex-wrap gap-2">
              {disabledDisplayModels.map((m) => (
                <button
                  key={m.id}
                  onClick={() => handleEnableModel(m.id)}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-dashed border-black/10 dark:border-white/10 text-xs text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors"
                  title="Restore model"
                >
                  <span className="material-symbols-outlined text-[13px]">add_circle</span>
                  {m.id}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
}

  if (!providerInfo) {
    return (
      <div className="text-center py-20">
        <p className="text-text-muted">Provider not found</p>
        <Link href="/dashboard/providers" className="text-primary mt-4 inline-block">
          Back to Providers
        </Link>
      </div>
    );
  }

  // Determine icon path: OpenAI Compatible providers use specialized icons
  const getHeaderIconPath = () => {
    if (getCustomLogo(providerInfo)) return getCustomLogo(providerInfo);
    if (isOpenAICompatible && (providerInfo.brand === "moonshot" || /moonshot|kimi/i.test(providerInfo.name || ""))) {
      return "/providers/v10/moonshot-ai.png";
    }
    if (isOpenAICompatible && providerInfo.apiType) {
      return "/providers/v10/openai.png";
    }
    if (isAnthropicCompatible) {
      return "/providers/v10/claude.png";
    }
    return getProviderIconSrc(providerInfo.id);
  };

  const consoleModels = Array.isArray(models)
    ? models.filter(Boolean).filter((m) => { const k = getModelKind(m); return !k || k === "llm"; })
    : [];
  const consoleModelTotal = consoleModels.length;
  const finderRows = modelFilter.trim()
    ? consoleModels.filter((m) => `${m.id} ${m.name || ""}`.toLowerCase().includes(modelFilter.trim().toLowerCase()))
    : consoleModels;
  // Snippet always points at THIS 9router instance, never the upstream provider.
  // The host comes from NEXT_PUBLIC_BASE_URL when set, otherwise from the browser
  // origin (already the public tunnel host when the dashboard is opened remotely).
  const snippetPath = isAnthropicCompatible
    ? "/v1/messages"
    : providerNode?.apiType === "responses"
      ? "/v1/responses"
      : "/v1/chat/completions";
  const snippetModel = (consoleModels[0] && consoleModels[0].id) || "your-model";
  const endpointUrl = `${routerOrigin || "https://your-9router-host"}${snippetPath}`;
  const endpointBody = isAnthropicCompatible
    ? `{"model":"${snippetModel}","max_tokens":64,"messages":[{"role":"user","content":"ping"}]}`
    : providerNode?.apiType === "responses"
      ? `{"model":"${snippetModel}","input":"ping"}`
      : `{"model":"${snippetModel}","messages":[{"role":"user","content":"ping"}]}`;
  const providerNoticeText = buildProviderNotice(providerId, providerInfo, "");
  const endpointSnippet = [
    `curl -X POST ${endpointUrl}`,
    `  -H "Authorization: Bearer ***"`,
    `  -H "Content-Type: application/json"`,
    `  -d '${endpointBody}'`,
  ].join("\n");

  return (
    <div className="provider-surface provider-console px-1 sm:px-0">
      <header className="pc-rail">
        <Link
          href="/dashboard/providers"
          title="Back to Providers"
          className="pc-rail-back"
        >
          <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        </Link>

        <div className="pc-logo">
          {headerImgError || !getHeaderIconPath() ? (
            <span style={{ color: providerInfo.color }}>
              {providerInfo.textIcon || providerInfo.id.slice(0, 2).toUpperCase()}
            </span>
          ) : (
            <Image
              src={getHeaderIconPath()}
              alt={providerInfo.name}
              width={22}
              height={22}
              onError={() => {
                markProviderIconMissing(providerInfo.id);
                setHeaderImgError(true);
              }}
              loading="lazy"
              decoding="async"
            />
          )}
        </div>

        <div className="pc-id">
          <div className="pc-name" title={providerInfo.name}>{providerInfo.name}</div>
          <div className="pc-chips">
            <span className="pc-chip">{providerId}</span>
            <span className={`pc-chip ${connections.length > 0 ? "pc-chip--live" : "pc-chip--idle"}`}>
              {connections.length} conn{connections.length === 1 ? "" : "s"}
            </span>
            {providerInfo.category && <span className="pc-chip">{providerInfo.category}</span>}
            {providerInfo.authType && <span className="pc-chip">{providerInfo.authType}</span>}
          </div>
        </div>

        <div className="pc-rail-actions">
          {providerId === "opencode" && (
            <button
              type="button"
              onClick={() => {
                setSelectedLaneMode(opencodeCliMode);
                setLaneBannerOpen(true);
              }}
              disabled={switchingLane}
              title={opencodeCliMode ? "Lane: CLI (click to switch)" : "Lane: Direct (click to switch)"}
              className={`flex size-7 shrink-0 items-center justify-center rounded-lg border transition-all ${
                opencodeCliMode
                  ? "border-brand-500/50 bg-brand-500/15 text-brand-500 hover:bg-brand-500/25"
                  : "border-border/60 bg-surface text-text-muted hover:text-text-main hover:border-border"
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">build_circle</span>
            </button>
          )}
          {(providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website) && (
            <a
              href={providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website}
              target="_blank"
              rel="noopener noreferrer"
              className="pc-tab"
            >
              <span className="material-symbols-outlined text-[13px]">launch</span>
              {isWebCookie ? "Open Web" : providerInfo.notice?.apiKeyUrl ? "Get API Key" : "Learn more"}
            </a>
          )}
        </div>
      </header>
      {providerNoticeText && !providerInfo?.deprecated && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2">
          <span className="material-symbols-outlined text-[16px] text-blue-500 shrink-0">help</span>
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-info">{providerNoticeText}</p>
        </div>
      )}


      <section className="pv-stats">
        <div className="pv-stat"><span>Connections</span><strong>{connections.length}</strong></div>
        <div className="pv-stat"><span>Catalog models</span><strong>{providerInfo.modelNames?.length || consoleModelTotal || "—"}</strong></div>
        <div className="pv-stat"><span>Custom routes</span><strong>{studioModels.length + customModels.length}</strong></div>
        <div className="pv-stat"><span>State</span><strong className={connections.length ? "pv-ok" : ""}>{connections.length ? "Ready" : "Idle"}</strong></div>
      </section>

      <nav className="pc-tabs">
        <a className="pc-tab" href="#pc-connections">
          <span className="material-symbols-outlined text-[13px]">key</span> Connections
        </a>
        <a className="pc-tab" href="#pc-models">
          <span className="material-symbols-outlined text-[13px]">deployed_code</span> Models
        </a>
        <a className="pc-tab" href="#pc-endpoint">
          <span className="material-symbols-outlined text-[13px]">terminal</span> Endpoint
        </a>
        <a className="pc-tab" href="/dashboard/usage">
          <span className="material-symbols-outlined text-[13px]">monitoring</span> Usage
        </a>
      </nav>

      <div className="pc-grid">
        <aside className="pc-side">
          <div className="pc-card">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">badge</span> Provider
            </div>
            <dl className="m-0">
              <div className="pc-kv"><dt>ID</dt><dd>{providerId}</dd></div>
              <div className="pc-kv"><dt>Auth</dt><dd>{providerInfo.authType || "apiKey"}</dd></div>
              <div className="pc-kv"><dt>Category</dt><dd className="capitalize">{providerInfo.category || ","}</dd></div>
              <div className="pc-kv"><dt>Models</dt><dd>{consoleModelTotal}</dd></div>
              <div className="pc-kv"><dt>Live</dt><dd>{connections.length}</dd></div>
            </dl>
          </div>

          <div className="pc-card" id="pc-endpoint">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">terminal</span> Quick Request
            </div>
            <button
              type="button"
              className="pc-tab w-full justify-center"
              onClick={() => setShowQuickRequest((v) => !v)}
            >
              <span className="material-symbols-outlined text-[13px]">{showQuickRequest ? "visibility_off" : "visibility"}</span>
              {showQuickRequest ? "Hide cURL" : "Show cURL"}
            </button>
            {showQuickRequest && (
              <>
                <code className="pc-code mt-2">{endpointSnippet}</code>
                <button
                  type="button"
                  className="pc-tab mt-2 w-full justify-center"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(endpointSnippet).catch(() => {});
                    }
                  }}
                >
                  <span className="material-symbols-outlined text-[13px]">content_copy</span> Copy cURL
                </button>
              </>
            )}
          </div>

          <div className="pc-card">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">travel_explore</span> Model Finder
              <span className="pc-finder-count ml-auto">{finderRows.length}/{consoleModelTotal}</span>
            </div>
            <input
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder="Filter models…"
              className="pc-finder-input"
            />
            <div className="pc-finder-list">
              {finderRows.filter(Boolean).slice(0, 60).map((m) => (
                <button
                  key={String(m && m.id)}
                  type="button"
                  title={`Copy ${m && m.id}`}
                  className="pc-finder-row"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(m && m.id || "").catch(() => {});
                    }
                  }}
                >
                  <span>{m && m.id}</span>
                  <span className="material-symbols-outlined text-[12px]">content_copy</span>
                </button>
              ))}
              {finderRows.length === 0 && (
                <p className="text-[10px] text-text-muted m-0 py-1">No model matches “{modelFilter}”.</p>
              )}
            </div>
          </div>
        </aside>

        <div className="pc-main">

      {providerInfo.deprecated && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-yellow-500/10 border border-yellow-500/30 xl:col-span-2">
          <span className="material-symbols-outlined text-[16px] text-yellow-500 mt-0.5 shrink-0">warning_amber</span>
          <p className="text-xs text-red-600 dark:text-yellow-400 leading-relaxed">{providerInfo.deprecationNotice}</p>
        </div>
      )}

      {providerInfo.notice?.text && !providerInfo.deprecated && (
        <div className="provider-notice flex flex-col gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 sm:flex-row sm:items-center xl:col-span-2">
          <span className="material-symbols-outlined text-[16px] text-blue-500 shrink-0">help_outline</span>
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-blue-600 dark:text-blue-400">{providerInfo.notice.text}</p>
          {providerInfo.notice.apiKeyUrl && (
            <a
              href={providerInfo.notice.apiKeyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex justify-center rounded bg-blue-500 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-600 sm:py-0.5"
            >
              {isWebCookie ? "Open Web →" : "Get API Key →"}
            </a>
          )}
        </div>
      )}

      {/* ZCode Claimable Bonus Banner */}
      {(providerId === "glm" || providerId === "zcode" || providerId === "zc") && (zcodeBonuses.length > 0 || zcodeClaimMessage) && (
        <div className="flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 xl:col-span-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px] text-amber-500">redeem</span>
              <h3 className="text-sm font-semibold text-text-main">ZCode Promotional Plan Available</h3>
            </div>
            <Badge variant="warning" size="sm">Bonus</Badge>
          </div>

          {zcodeClaimMessage && (
            <div className={`text-xs px-3 py-2 rounded-lg ${zcodeClaimMessage.type === "success" ? "bg-success/15 text-success border border-success/30" : "bg-danger/15 text-danger border border-danger/30"}`}>
              {zcodeClaimMessage.text}
            </div>
          )}

          {zcodeVerifyRequired && (
            <div className="flex flex-col gap-2 rounded-lg bg-surface/60 border border-border-subtle p-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-amber-500">verified</span>
                <span className="text-xs font-medium text-text-main">Aliyun Verification (X-Aliyun-Captcha-Verify-Param)</span>
              </div>
              <p className="text-xs text-text-muted">
                Complete the Aliyun CAPTCHA in the ZCode app, copy the header value{" "}
                <code className="text-amber-400">X-Aliyun-Captcha-Verify-Param</code> from the app request or DevTools into the field below, then select Claim again.
              </p>
              <div className="flex flex-col sm:flex-row gap-2">
                <a
                  href={zcodeAppDeepLink}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 px-3 py-2 text-xs font-medium text-amber-400 hover:bg-amber-500/30 transition-colors"
                >
                  <span className="material-symbols-outlined text-[16px]">launch</span>
                  Buka Aplikasi ZCode
                </a>
                <a
                  href={zcodeVerifyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-surface border border-border-subtle px-3 py-2 text-xs font-medium text-text-muted hover:text-text-main hover:border-border transition-colors"
                >
                  <span className="material-symbols-outlined text-[16px]">translate</span>
                  Buka zcode.z.ai
                </a>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={zcodeCaptchaParam}
                  onChange={(e) => setZcodeCaptchaParam(e.target.value)}
                  placeholder="Paste X-Aliyun-Captcha-Verify-Param here..."
                  className="flex-1 min-w-0 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs text-text-main placeholder:text-text-subtle outline-none focus:border-amber-500/50"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    if (zcodeCaptchaParam.trim()) {
                      // Re-run claim for the first bonus with the pasted param
                      if (zcodeBonuses[0]) handleClaimZCodeBonus(zcodeBonuses[0]);
                    }
                  }}
                  disabled={zcodeClaiming || !zcodeCaptchaParam.trim()}
                  className="shrink-0"
                >
                  {zcodeClaiming ? "Claiming..." : "Claim with Verification"}
                </Button>
              </div>
            </div>
          )}

          {zcodeBonuses.map((bonus) => (
            <div key={bonus.planId} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-surface/80 rounded-lg p-3 border border-border-subtle">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-text-main">{bonus.name}</span>
                  {bonus.grants ? (
                    <span className="text-xs text-amber-400 font-mono bg-amber-500/15 px-2 py-0.5 rounded">
                      {typeof bonus.grants === "number" ? `${(bonus.grants / 1000000).toFixed(0)}M Tokens` : bonus.grants}
                    </span>
                  ) : null}
                </div>
                {bonus.description && (
                  <p className="text-xs text-text-muted mt-0.5">{bonus.description}</p>
                )}
                {bonus.accountName && (
                  <p className="text-xs text-text-subtle mt-0.5">Account: {bonus.accountName}</p>
                )}
              </div>
              <Button
                variant="primary"
                size="sm"
                disabled={zcodeClaiming}
                onClick={() => handleClaimZCodeBonus(bonus)}
                className="shrink-0"
              >
                {zcodeClaiming ? "Claiming..." : "Claim Bonus"}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Web Cookie Provider Tool Calling Banner */}
      {isCompatible && providerNode && (
        <Card className="xl:col-span-2">
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">{isAnthropicCompatible ? "Anthropic Compatible Details" : (providerNode?.brand === "moonshot" || /(moonshot|kimi)/i.test(providerNode?.name || "")) ? "MoonshotAI Compatible Details" : "OpenAI Compatible Details"}</h2>
              <p className="break-all text-sm text-text-muted">
                {isAnthropicCompatible ? "Messages API" : (providerNode?.brand === "moonshot" || /(moonshot|kimi)/i.test(providerNode?.name || "")) ? "Chat Completions (Kimi)" : (providerNode.apiType === "responses" ? "Responses API" : "Chat Completions")} · {(providerNode.baseUrl || "").replace(/\/$/, "")}/
                {isAnthropicCompatible ? "messages" : (providerNode.apiType === "responses" ? "responses" : "chat/completions")}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
              <Button
                size="sm"
                icon="add_circle"
                onClick={() => {
                  setAddConnectionError("");
                  setShowAddApiKeyModal(true);
                }}
                className="w-full sm:w-auto"
              >
                Add API Key
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="edit_square"
                onClick={() => setShowEditNodeModal(true)}
                className="w-full sm:w-auto"
              >
                Edit
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="delete_sweep"
                onClick={async () => {
                  setConfirmState({
                    title: "Delete Compatible Node",
                    message: `Delete this ${isAnthropicCompatible ? "Anthropic" : "OpenAI"} Compatible node?`,
                    onConfirm: async () => {
                      setConfirmState(null);
                      try {
                        const res = await fetch(`/api/provider-nodes/${providerId}`, { method: "DELETE" });
                        if (res.ok) {
                          router.push("/dashboard/providers");
                        }
                      } catch (error) {
                        console.log("Error deleting provider node:", error);
                      }
                    }
                  });
                }}
                className="w-full sm:w-auto"
              >
                Delete
              </Button>
            </div>
          </div>
        </Card>
      )}

      <div id="pc-connections" className="scroll-mt-4" />

      {/* Connections */}
      {isFreeNoAuth ? (
        <NoAuthProxyCard providerId={providerId} />
      ) : (
        <Card className="xl:col-span-2">
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-lg font-semibold">Connections</h2>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
              {connections.length > 0 && proxyPools.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon="hub"
                  onClick={() => setShowBulkProxyModal(true)}
                >
                  Apply Proxy
                </Button>
              )}
              {connections.length > 0 && (
                <>
                  {selectedConnectionIds.length > 0 && (
                    <Button
                      size="sm"
                      variant="danger"
                      icon="delete_sweep"
                      onClick={handleBulkDelete}
                    >
                      Delete Selected ({selectedConnectionIds.length})
                    </Button>
                  )}
                </>
              )}
              {/* Round Robin toggle */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-text-muted font-medium">Round Robin</span>
                <Toggle
                  checked={providerStrategy === "round-robin"}
                  onChange={handleRoundRobinToggle}
                />
                {providerStrategy === "round-robin" && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-text-muted">Sticky:</span>
                    <input
                      type="number"
                      min={1}
                      value={providerStickyLimit}
                      onChange={(e) => handleStickyLimitChange(e.target.value)}
                      placeholder="1"
                      className="w-14 px-2 py-1 text-xs border border-border rounded-md bg-background focus:outline-none focus:border-primary"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>

          {connections.length === 0 ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3">
                <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-primary/10 text-primary shrink-0">
                  <span className="material-symbols-outlined text-[18px]">{isOAuth ? "lock" : "key"}</span>
                </div>
                <div className="min-w-0">
                  <p className="text-sm text-text-muted">No connections yet</p>
                  {hasDualAuthModes && (
                    <p className="text-xs text-text-muted">
                      Choose {oauthConnectionLabel} or {apiKeyConnectionLabel}.
                    </p>
                  )}
                </div>
              </div>
              <div className="flex gap-2">
                {hasDualAuthModes ? (
                  <>
                    <Button size="sm" icon="lock_person" variant="secondary" onClick={triggerOAuthConnection}>
                      {oauthConnectionLabel}
                    </Button>
                    <Button size="sm" icon="key_vertical" onClick={triggerApiKeyConnection}>
                      {apiKeyConnectionLabel}
                    </Button>
                  </>
                ) : (
                  <>
                    {!isCompatible && MCODE_LEASE_PROVIDERS.has(providerId) && (
                      <MinimaxLeaseButton providerId={providerId} onConnected={fetchConnections} />
                    )}
                    {!isCompatible && providerId === "iflow" && (
                      <Button size="sm" icon="database" variant="secondary" onClick={() => setShowIFlowCookieModal(true)}>
                        Cookie
                      </Button>
                    )}
                    {providerId === "codex" && (
                      <Button size="sm" icon="playlist_add_check" variant="secondary" onClick={() => setShowBulkImportCodex(true)}>
                        {translate("Bulk Add")}
                      </Button>
                    )}
                    {providerId === "gcli" && (
                      <Button size="sm" icon="playlist_add_check" variant="secondary" onClick={() => setShowBulkImportGrokCli(true)}>
                        {translate("Bulk Add")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      icon="add_circle"
                      onClick={triggerAddConnection}
                    >
                      {isCompatible ? "Add API Key" : (providerId === "iflow" ? "OAuth" : "Add Connection")}
                    </Button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              {oneByOneSummary && (
                <div className="mb-4 rounded-lg border border-border-subtle bg-surface-2 px-3 py-2 text-xs text-text-muted">
                  <div className="flex flex-wrap items-center gap-3">
                    <span>Total: {oneByOneSummary.total}</span>
                    <span>Completed: {oneByOneSummary.completed}</span>
                    <span>Passed: {oneByOneSummary.passed}</span>
                    <span>Failed: {oneByOneSummary.failed}</span>
                    {oneByOneSummary.stopped && (
                      <span className="text-warning">Stopped</span>
                    )}
                    {oneByOneRunning && oneByOneCurrentConnectionId && (
                      <span>Running: {connections.find((conn) => conn.id === oneByOneCurrentConnectionId)?.name || oneByOneCurrentConnectionId}</span>
                    )}
                  </div>
                </div>
              )}
              {connections.length > 0 && (
                <div className="mb-3 flex items-center gap-2 border-b border-black/[0.03] pb-2 dark:border-white/[0.03]">
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-text-muted hover:text-primary">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAllConnections}
                      className="h-3.5 w-3.5 rounded border-border text-primary focus:ring-primary"
                    />
                    Select All
                  </label>
                </div>
              )}
              {connectionsList}
              {!isCompatible && (
                <div className="mt-4 grid grid-cols-1 gap-2 sm:flex">
                  {MCODE_LEASE_PROVIDERS.has(providerId) && (
                    <MinimaxLeaseButton providerId={providerId} onConnected={fetchConnections} />
                  )}
                  {providerId === "iflow" && (
                    <Button
                      size="sm"
                      icon="database"
                      variant="secondary"
                      onClick={() => setShowIFlowCookieModal(true)}
                      title="Add connection using browser cookie"
                      className="w-full sm:w-auto"
                    >
                      Cookie
                    </Button>
                  )}
                  {providerId === "codex" && (
                    <Button
                      size="sm"
                      icon="playlist_add_check"
                      variant="secondary"
                      onClick={() => setShowBulkImportCodex(true)}
                      title={translate("Bulk import codex accounts from JSON")}
                      className="w-full sm:w-auto"
                    >
                      {translate("Bulk Add")}
                    </Button>
                  )}
                  {providerId === "gcli" && (
                    <Button
                      size="sm"
                      icon="playlist_add_check"
                      variant="secondary"
                      onClick={() => setShowBulkImportGrokCli(true)}
                      title={translate("Bulk import Grok CLI accounts from JSON")}
                      className="w-full sm:w-auto"
                    >
                      {translate("Bulk Add")}
                    </Button>
                  )}
                  {hasDualAuthModes ? (
                    <>
                      <Button
                        size="sm"
                        icon="lock_person"
                        variant="secondary"
                        onClick={triggerOAuthConnection}
                        className="w-full sm:w-auto"
                      >
                        {oauthConnectionLabel}
                      </Button>
                      <Button
                        size="sm"
                        icon="key_vertical"
                        onClick={triggerApiKeyConnection}
                        className="w-full sm:w-auto"
                      >
                        {apiKeyConnectionLabel}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      icon="add_circle"
                      onClick={triggerAddConnection}
                      className="w-full sm:w-auto"
                    >
                      Add
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </Card>
      )}

      {/* Per-provider user overrides (custom headers / connect timeout) */}
      <CustomConfigCard providerId={providerId} />

      <div id="pc-models" className="scroll-mt-4" />

      {/* Models */}
      <Card className="xl:col-span-2">
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold">
              {"Available Models"}
            </h2>
            {providerThinkingLevels && (
              <select
                value={thinkingMode}
                onChange={(e) => handleThinkingModeChange(e.target.value)}
                title="Appends (level) suffix to copied model names"
                className="rounded-md border border-border bg-background px-2 py-1 text-xs focus:border-primary focus:outline-none"
              >
                {providerThinkingLevels.map((opt) => (
                  <option key={opt} value={opt}>{`Thinking: ${opt.charAt(0).toUpperCase() + opt.slice(1)}`}</option>
                ))}
              </select>
            )}
          </div>
          {!isCompatible && !isOpenCode && (() => {
            const allIds = [
              ...models.filter(Boolean),
              ...kiloFreeModels.filter(Boolean).filter((fm) => !models.some((m) => m && m.id === fm.id)),
            ].filter((m) => { const k = getModelKind(m); return !k || k === "llm"; }).map((m) => m.id);
            const activeIds = allIds.filter((id) => !disabledModelIds.includes(id));
            return (
              <div className="flex gap-2">
                {disabledModelIds.length > 0 && (
                  <Button size="sm" variant="secondary" icon="replay" onClick={handleEnableAll}>
                    Active All
                  </Button>
                )}
                {activeIds.length > 0 && (
                  <Button size="sm" variant="secondary" icon="do_not_disturb_on" onClick={() => handleDisableAll(activeIds)}>
                    Disable All
                  </Button>
                )}
              </div>
            );
          })()}
        </div>
        {!!modelsTestError && (
          <div className="mb-3">
            <p className="text-xs text-red-500 break-words">{modelsTestError}</p>
            {/RegionError|hosted in China|regionNotAllowed/i.test(modelsTestError) && (() => {
              const str = typeof modelsTestError === "string" ? modelsTestError : JSON.stringify(modelsTestError);
              const linkMatch = str.match(/https:\/\/opencode\.ai\/workspace\/[^\s"')]+/);
              const wrkMatch = str.match(/wrk_[0-9A-Za-z]+/);
              const targetUrl = linkMatch
                ? (linkMatch[0].endsWith("/go") ? linkMatch[0] : `${linkMatch[0]}/go`)
                : wrkMatch
                  ? `https://opencode.ai/workspace/${wrkMatch[0]}/go`
                  : "https://opencode.ai";

              return (
                <div className="mt-1.5">
                  <a
                    href={targetUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600 hover:bg-amber-500/20 dark:text-amber-400 transition-colors"
                  >
                    <span>Allow China-hosted models</span>
                    <span className="material-symbols-outlined text-[13px]">launch</span>
                  </a>
                </div>
              );
            })()}
          </div>
        )}
        {providerId === "zed" && !!liveModelsError && (
          <p className="text-xs text-red-500 mb-3 break-words">{liveModelsError}</p>
        )}
        {renderModelsSection()}
      </Card>

        </div>{/* /pc-main */}
      </div>{/* /pc-grid */}

      {bulkActionModal}

      {/* Modals */}
      {providerId === "kiro" ? (
        <KiroOAuthWrapper
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "cursor" ? (
        <CursorAuthModal
          isOpen={showOAuthModal}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "zed" ? (
        <ZedAuthModal
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : providerId === "gitlab" ? (
        <GitLabAuthModal
          isOpen={showOAuthModal}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      ) : (
        <OAuthModal
          isOpen={showOAuthModal}
          provider={providerId}
          providerInfo={providerInfo}
          onSuccess={handleOAuthSuccess}
          onClose={() => setShowOAuthModal(false)}
        />
      )}

      {/* Xiaomi Desktop: auto-import local credentials modal */}
      <XiaomiMimoAuthModal
        isOpen={showXiaomiMimoModal}
        onSuccess={handleOAuthSuccess}
        onClose={() => setShowXiaomiMimoModal(false)}
      />
      {providerId === "iflow" && (
        <IFlowCookieModal
          isOpen={showIFlowCookieModal}
          onSuccess={handleIFlowCookieSuccess}
          onClose={() => setShowIFlowCookieModal(false)}
        />
      )}
      <AddApiKeyModal
        isOpen={showAddApiKeyModal}
        provider={providerId}
        providerName={providerInfo.name}
        isCompatible={isCompatible}
        isAnthropic={isAnthropicCompatible}
        authType={providerInfo?.authType}
        authHint={providerInfo?.authHint}
        website={providerInfo?.website}
        proxyPools={proxyPools}
        error={addConnectionError}
        existingNames={connections.map((c) => c.name).filter(Boolean)}
        onSave={handleSaveApiKey}
        onBulkDone={fetchConnections}
        onClose={() => {
          setAddConnectionError("");
          setShowAddApiKeyModal(false);
        }}
      />
      {/* OpenCode Free Lane Switch Banner Modal */}
      <Modal
        isOpen={laneBannerOpen}
        onClose={() => setLaneBannerOpen(false)}
        title="Switch OpenCode Free Lane"
        size="md"
      >
        <div className="flex flex-col gap-4 text-sm text-text-muted">
          <div className="flex items-center gap-2 p-3 rounded-lg border border-border-subtle bg-surface-2">
            <span className="material-symbols-outlined text-[20px] text-brand-500">build_circle</span>
            <div>
              <p className="text-xs text-text-muted">Current Active Lane</p>
              <p className="text-sm font-semibold text-text-main">
                {opencodeCliMode ? "CLI Lane (Using Local CLI)" : "Direct Lane (No CLI / Fast TLS)"}
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <button
              type="button"
              onClick={() => setSelectedLaneMode(false)}
              className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${!selectedLaneMode ? "border-brand-500 bg-brand-500/10 ring-1 ring-brand-500/30" : "border-border-subtle bg-surface-2/40 hover:bg-surface-2/70"}`}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <div className="flex items-center gap-2 font-medium text-text-main">
                  <span className="material-symbols-outlined text-[18px] text-success">electric_bolt</span>
                  <span>Direct Lane (Default / Recommended)</span>
                </div>
                {!selectedLaneMode && (
                  <span className="material-symbols-outlined text-[18px] text-brand-500">task_alt</span>
                )}
              </div>
              <p className="text-xs text-text-muted leading-relaxed">
                Requests are sent directly to upstream via impersonated TLS (Bun-shaped ClientHello). Fast (~400ms), lightweight, and requires no local OpenCode CLI or Bun runtime installed on the host.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setSelectedLaneMode(true)}
              className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${selectedLaneMode ? "border-brand-500 bg-brand-500/10 ring-1 ring-brand-500/30" : "border-border-subtle bg-surface-2/40 hover:bg-surface-2/70"}`}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <div className="flex items-center gap-2 font-medium text-text-main">
                  <span className="material-symbols-outlined text-[18px] text-warning">code</span>
                  <span>CLI Lane</span>
                </div>
                {selectedLaneMode && (
                  <span className="material-symbols-outlined text-[18px] text-brand-500">task_alt</span>
                )}
              </div>
              <p className="text-xs text-text-muted leading-relaxed">
                Spawns the local <code className="text-[11px] bg-surface px-1 py-0.5 rounded">opencode</code> binary and Bun sidecar transport on the host. Requires the CLI installed locally; otherwise requests will hang and time out.
              </p>
            </button>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-border-subtle">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setLaneBannerOpen(false)}
              disabled={switchingLane}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={switchingLane}
              onClick={async () => {
                await applyOpencodeCliMode(selectedLaneMode);
                setLaneBannerOpen(false);
              }}
            >
              {switchingLane ? "Switching..." : "Konfirmasi"}
            </Button>
          </div>
        </div>
      </Modal>

      <EditConnectionModal
        isOpen={showEditModal}
        connection={selectedConnection}
        proxyPools={proxyPools}
        onSave={handleUpdateConnection}
        onClose={() => setShowEditModal(false)}
      />
      {isCompatible && (
        <EditCompatibleNodeModal
          isOpen={showEditNodeModal}
          node={providerNode}
          onSave={handleUpdateNode}
          onClose={() => setShowEditNodeModal(false)}
          isAnthropic={isAnthropicCompatible}
        />
      )}
      {!isCompatible && (
        <AddCustomModelModal
          isOpen={showAddCustomModel}
          providerAlias={providerStorageAlias}
          providerDisplayAlias={providerDisplayAlias}
          onSave={async (modelId, caps, transport, ownedBy, multipliers) => {
            // caps.stt is a UI-only flag; the API accepts transports only on
            // type "stt" records, so the save derives the type from it.
            await handleAddCustomModel(modelId, caps?.stt ? "stt" : "llm", providerStorageAlias, caps, transport, ownedBy, multipliers);
            setShowAddCustomModel(false);
          }}
          onClose={() => setShowAddCustomModel(false)}
        />
      )}

      {providerId === "codex" && (
        <BulkImportCodexModal
          isOpen={showBulkImportCodex}
          onClose={() => setShowBulkImportCodex(false)}
          onSuccess={fetchConnections}
        />
      )}

      {providerId === "gcli" && (
        <BulkImportGrokCliModal
          isOpen={showBulkImportGrokCli}
          onClose={() => setShowBulkImportGrokCli(false)}
          onSuccess={fetchConnections}
        />
      )}

      {scheduleConnection && (
        <AutoPingScheduleModal
          isOpen={!!scheduleConnection}
          onClose={() => setScheduleConnection(null)}
          connection={scheduleConnection}
          reactive={autoPing.connections[scheduleConnection.id] === true}
          schedule={autoPing.schedules?.[scheduleConnection.id] || null}
          onSave={(result) => handleSaveAutoPing(scheduleConnection.id, result)}
        />
      )}

      {/* AG Risk Confirmation Modal */}
      <ConfirmModal
        isOpen={showAgRiskModal}
        onClose={() => setShowAgRiskModal(false)}
        onConfirm={handleAgRiskConfirm}
        title="Risk Notice"
        message={providerInfo?.deprecationNotice}
        confirmText="I Understand, Continue"
        cancelText="Cancel"
        variant="danger"
      />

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
