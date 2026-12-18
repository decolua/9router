"use client";

import { useState, useEffect, useRef } from "react";
import PropTypes from "prop-types";
import {
  Card,
  CardSkeleton,
  Badge,
  Button,
  Toggle,
  Modal,
  ConfirmModal,
} from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import {
  FREE_PROVIDERS,
  FREE_TIER_PROVIDERS,
  OAUTH_PROVIDERS,
  APIKEY_PROVIDERS,
  WEB_COOKIE_PROVIDERS,
  OPENAI_COMPATIBLE_PREFIX,
  ANTHROPIC_COMPATIBLE_PREFIX,
} from "@/shared/constants/providers";
import Link from "next/link";
import { getErrorCode, getRelativeTime } from "@/shared/utils";
import { useNotificationStore } from "@/store/notificationStore";
import { useHeaderSearchStore } from "@/store/headerSearchStore";
import { useHeaderFilterStore } from "@/store/headerFilterStore";
import AddCompatibleModal from "./components/AddCompatibleModal";
import { STATUS_FILTER_OPTIONS, matchesStatusFilter } from "./utils";
import {
  collectProbeTargets,
  partitionProbeResults,
  mergeAliveIntoCombo,
  dropModels,
  reconcileDisabledModels,
  groupByProvider,
} from "@/shared/utils/updateAllModels";

// The live probe endpoint caps one request at 64 models; a batch well below the
// cap keeps a single slow provider from stalling the whole run.
const UPDATE_ALL_BATCH = 12;
// Every candidate is appended to this combo by "Update all".
const UPDATE_ALL_COMBO = "SAIFREN";

function getStatusDisplay(connected, error, errorCode) {
  const parts = [];
  if (connected > 0) {
    parts.push(
      <Badge key="connected" variant="success" size="sm" dot>
        {connected} Connected
      </Badge>,
    );
  }
  if (error > 0) {
    const errText = errorCode
      ? `${error} Error (${errorCode})`
      : `${error} Error`;
    parts.push(
      <Badge key="error" variant="error" size="sm" dot>
        {errText}
      </Badge>,
    );
  }
  if (parts.length === 0) {
    return <span className="text-text-muted">No connections</span>;
  }
  return parts;
}

function getConnectionErrorTag(connection) {
  if (!connection) return null;

  const explicitType = connection.lastErrorType;
  if (explicitType === "runtime_error") return "RUNTIME";
  if (
    explicitType === "upstream_auth_error" ||
    explicitType === "auth_missing" ||
    explicitType === "token_refresh_failed" ||
    explicitType === "token_expired"
  )
    return "AUTH";
  if (explicitType === "upstream_rate_limited") return "429";
  if (explicitType === "upstream_unavailable") return "5XX";
  if (explicitType === "network_error") return "NET";

  const numericCode = Number(connection.errorCode);
  if (Number.isFinite(numericCode) && numericCode >= 400)
    return String(numericCode);

  const fromMessage = getErrorCode(connection.lastError);
  if (fromMessage === "401" || fromMessage === "403") return "AUTH";
  if (fromMessage && fromMessage !== "ERR") return fromMessage;

  const msg = (connection.lastError || "").toLowerCase();
  if (
    msg.includes("runtime") ||
    msg.includes("not runnable") ||
    msg.includes("not installed")
  )
    return "RUNTIME";
  if (
    msg.includes("invalid api key") ||
    msg.includes("token invalid") ||
    msg.includes("revoked") ||
    msg.includes("unauthorized")
  )
    return "AUTH";

  return "ERR";
}

const APIKEY_INITIAL_VISIBLE = 20;

export default function ProvidersPage() {
  const [connections, setConnections] = useState([]);
  const [providerNodes, setProviderNodes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showAllApikey, setShowAllApikey] = useState(false);
  const [showAddCompatibleModal, setShowAddCompatibleModal] = useState(false);
  const [showAddAnthropicCompatibleModal, setShowAddAnthropicCompatibleModal] =
    useState(false);
  const [testingMode, setTestingMode] = useState(null);
  const [testResults, setTestResults] = useState(null);
  const statusFilter = useHeaderFilterStore((s) => s.value);
  const registerFilter = useHeaderFilterStore((s) => s.register);
  const unregisterFilter = useHeaderFilterStore((s) => s.unregister);
  const [importingModels, setImportingModels] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const [deletingDead, setDeletingDead] = useState(false);
  const [showDeleteDeadConfirm, setShowDeleteDeadConfirm] = useState(false);
  const [deadCount, setDeadCount] = useState(null);
  const [updateAllStep, setUpdateAllStep] = useState(null);
  const [updateAllProgress, setUpdateAllProgress] = useState(null);
  const [updateAllResult, setUpdateAllResult] = useState(null);
  const updateAllCancel = useRef(false);
  const notify = useNotificationStore();
  const searchQuery = useHeaderSearchStore((s) => s.query);
  const registerSearch = useHeaderSearchStore((s) => s.register);
  const unregisterSearch = useHeaderSearchStore((s) => s.unregister);

  useEffect(() => {
    registerSearch("Search providers...");
    return () => unregisterSearch();
  }, [registerSearch, unregisterSearch]);

  useEffect(() => {
    registerFilter(STATUS_FILTER_OPTIONS, "all");
    return () => unregisterFilter();
  }, [registerFilter, unregisterFilter]);

  const matchSearch = (name) => {
    if (!searchQuery.trim()) return true;
    if (!name) return false;
    return name.toLowerCase().includes(searchQuery.trim().toLowerCase());
  };

  const sortByPriority = (entries, authType) =>
    [...entries].sort(([ka, a], [kb, b]) => {
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;
      const sa = getProviderStats(ka, authType);
      const sb = getProviderStats(kb, authType);
      const ca = sa.connected > 0 ? 1 : 0;
      const cb = sb.connected > 0 ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return (a.name || "").localeCompare(b.name || "");
    });

  const sortItemsByPriority = (items, authType) =>
    [...items].sort((a, b) => {
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;
      const sa = getProviderStats(a.id, authType);
      const sb = getProviderStats(b.id, authType);
      const ca = sa.connected > 0 ? 1 : 0;
      const cb = sb.connected > 0 ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return (a.name || "").localeCompare(b.name || "");
    });

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [connectionsRes, nodesRes] = await Promise.all([
          fetch("/api/providers"),
          fetch("/api/provider-nodes"),
        ]);
        const connectionsData = await connectionsRes.json();
        const nodesData = await nodesRes.json();
        if (connectionsRes.ok)
          setConnections(connectionsData.connections || []);
        if (nodesRes.ok) setProviderNodes(nodesData.nodes || []);
      } catch (error) {
        console.log("Error fetching data:", error);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, []);

  const getProviderStats = (providerId, authType) => {
    const authTypes = Array.isArray(authType) ? authType : [authType];
    const providerConnections = connections.filter(
      (c) => c.provider === providerId && authTypes.includes(c.authType),
    );

    const getEffectiveStatus = (conn) => {
      const isCooldown = Object.entries(conn).some(
        ([k, v]) =>
          k.startsWith("modelLock_") && v && new Date(v).getTime() > Date.now(),
      );
      return conn.testStatus === "unavailable" && !isCooldown
        ? "active"
        : conn.testStatus;
    };

    const connected = providerConnections.filter((c) => {
      const status = getEffectiveStatus(c);
      return status === "active" || status === "success";
    }).length;

    const errorConns = providerConnections.filter((c) => {
      const status = getEffectiveStatus(c);
      return (
        status === "error" || status === "expired" || status === "unavailable"
      );
    });

    const error = errorConns.length;
    const total = providerConnections.length;
    const allDisabled =
      total > 0 && providerConnections.every((c) => c.isActive === false);

    const latestError = errorConns.sort(
      (a, b) => new Date(b.lastErrorAt || 0) - new Date(a.lastErrorAt || 0),
    )[0];
    const errorCode = latestError ? getConnectionErrorTag(latestError) : null;
    const errorTime = latestError?.lastErrorAt
      ? getRelativeTime(latestError.lastErrorAt)
      : null;

    return { connected, error, total, errorCode, errorTime, allDisabled };
  };

  const matchStatus = (stats, isNoAuth) =>
    matchesStatusFilter(statusFilter, stats, isNoAuth);

  // Toggle all connections for a provider on/off. authType may be a single
  // string or an array (kiro counts oauth + api_key/apikey together).
  const handleToggleProvider = async (providerId, authType, newActive) => {
    const authTypes = Array.isArray(authType) ? authType : [authType];
    const matches = (c) =>
      c.provider === providerId && authTypes.includes(c.authType);
    const providerConns = connections.filter(matches);
    setConnections((prev) =>
      prev.map((c) => (matches(c) ? { ...c, isActive: newActive } : c)),
    );
    await Promise.allSettled(
      providerConns.map((c) =>
        fetch(`/api/providers/${c.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive: newActive }),
        }),
      ),
    );
  };

  const handleBatchTest = async (mode, providerId = null) => {
    if (testingMode) return;
    setTestingMode(mode === "provider" ? providerId : mode);
    setTestResults(null);
    try {
      const res = await fetch("/api/providers/test-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, providerId }),
      });
      const data = await res.json();
      setTestResults(data);
      if (data.summary) {
        const { passed, failed, total } = data.summary;
        if (failed === 0) notify.success(`All ${total} tests passed`);
        else notify.warning(`${passed}/${total} passed, ${failed} failed`);
      }
    } catch (error) {
      setTestResults({ error: "Test request failed" });
      notify.error("Provider test failed");
    } finally {
      setTestingMode(null);
    }
  };

  // Import every model from every provider that has an active connection.
  const handleImportAllModels = async () => {
    if (importingModels) return;
    setImportingModels(true);
    setImportResult(null);
    try {
      const res = await fetch("/api/providers/import-all-models", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.error || "Import failed");
        return;
      }
      setImportResult(data);
      const { totalImported, totalSkipped, failed, unsupported } = data.summary;
      if (totalImported > 0) {
        notify.success(`Imported ${totalImported} models · skipped ${totalSkipped} · ${failed} failed · ${unsupported} unsupported`);
      } else {
        notify.info(`No new models · ${failed} failed · ${unsupported} unsupported`);
      }
    } catch (error) {
      console.log("Error importing all models:", error);
      notify.error("Import failed");
    } finally {
      setImportingModels(false);
    }
  };

  // Delete custom models that point at providers/nodes no longer resolvable.
  // First ask the backend how many rows are dead (dry run), then confirm.
  const handleDeleteDeadModels = async () => {
    if (deletingDead) return;
    setDeletingDead(true);
    try {
      const preview = await fetch("/api/models/delete-dead", { method: "POST" });
      const previewData = await preview.json();
      if (!preview.ok) {
        notify.error(previewData.error || "Delete dead failed");
        return;
      }
      if (!previewData.count) {
        notify.info("No dead models found");
        return;
      }
      setDeadCount(previewData.count);
      setShowDeleteDeadConfirm(true);
    } catch (error) {
      console.log("Error scanning dead models:", error);
      notify.error("Delete dead failed");
    } finally {
      setDeletingDead(false);
    }
  };

  const confirmDeleteDeadModels = async () => {
    if (deletingDead) return;
    setDeletingDead(true);
    try {
      const res = await fetch("/api/models/delete-dead?apply=true", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.error || "Delete dead failed");
        return;
      }
      notify.success(data.deleted > 0 ? `Deleted ${data.deleted} dead models` : "No dead models found");
      setShowDeleteDeadConfirm(false);
      setDeadCount(null);
    } catch (error) {
      console.log("Error deleting dead models:", error);
      notify.error("Delete dead failed");
    } finally {
      setDeletingDead(false);
    }
  };

  // One button, the whole catalogue: import every listed model, probe each of
  // them live, delete what the providers say does not exist, and append the
  // rest to SAIFREN below its configured order.
  //
  // Ordering matters. The import runs first so the probe covers models the
  // providers serve but the local catalogue had never seen; the dead custom
  // models are deleted before the combo is rewritten, so a deleted entry is
  // never merged back in by the same pass.
  //
  // Nothing is guessed from an error: only a verdict of "dead" (the provider
  // says the model does not exist) removes a model. Auth failures, rate limits,
  // quotas and provider-wide failures are kept, because those models are alive.
  const handleUpdateAll = async () => {
    if (updateAllStep) return;
    updateAllCancel.current = false;
    setUpdateAllResult(null);
    const summary = {
      imported: 0, importedFailed: 0, prefixDeadDeleted: 0,
      probed: 0, alive: 0, dead: 0, error: 0, deadDeleted: 0, comboAdded: 0, comboRemoved: 0,
      comboName: UPDATE_ALL_COMBO, comboError: null, stopped: false,
    };
    try {
      // 1. Import every model every active provider lists.
      setUpdateAllStep("Importing models");
      try {
        const res = await fetch("/api/providers/import-all-models", { method: "POST" });
        const data = await res.json();
        if (res.ok) {
          summary.imported = data.summary?.totalImported || 0;
          summary.importedFailed = data.summary?.failed || 0;
        } else {
          summary.importedFailed = -1;
        }
      } catch (e) {
        console.log("Update all: import failed:", e);
        summary.importedFailed = -1;
      }

      // 2. Drop custom models whose provider prefix no longer resolves at all.
      //    They cannot route, so probing them would only burn requests.
      setUpdateAllStep("Deleting unreachable models");
      try {
        const res = await fetch("/api/models/delete-dead?apply=true", { method: "POST" });
        const data = await res.json();
        if (res.ok) summary.prefixDeadDeleted = data.deleted || 0;
      } catch (e) {
        console.log("Update all: prefix cleanup failed:", e);
      }

      // 3. Probe every known model. The catalogue is fetched after the import so
      //    the newly imported ids are already in it, and the target combo is
      //    fetched here too because it can hold members the catalogue omits.
      setUpdateAllStep("Loading catalogue");
      const [modelsRes, combosRes] = await Promise.all([fetch("/api/models"), fetch("/api/combos")]);
      const modelsData = await modelsRes.json();
      if (!modelsRes.ok) throw new Error(modelsData.error || "Failed to load models");
      const combosData = combosRes.ok ? await combosRes.json() : {};
      const combo = (combosData.combos || []).find((c) => c.name === UPDATE_ALL_COMBO) || null;
      const targets = [];
      const seenTarget = new Set();
      for (const name of [...collectProbeTargets(modelsData.models || []), ...(combo?.models || [])]) {
        if (!name || seenTarget.has(name)) continue;
        seenTarget.add(name);
        targets.push(name);
      }

      setUpdateAllStep("Probing models");
      setUpdateAllProgress({ done: 0, total: targets.length });
      const verdicts = [];
      for (let i = 0; i < targets.length; i += UPDATE_ALL_BATCH) {
        if (updateAllCancel.current) { summary.stopped = true; break; }
        const batch = targets.slice(i, i + UPDATE_ALL_BATCH);
        try {
          const res = await fetch("/api/combos/probe-models", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ models: batch }),
          });
          const data = await res.json();
          if (res.ok) verdicts.push(...(data.results || []));
        } catch (e) {
          console.log("Update all: probe batch failed:", e);
        }
        setUpdateAllProgress({ done: Math.min(targets.length, i + batch.length), total: targets.length });
      }

      const { alive, dead, error } = partitionProbeResults(verdicts);
      summary.probed = verdicts.length;
      summary.alive = alive.length;
      summary.dead = dead.length;
      summary.error = error.length;

      // 4. Delete the models the providers rejected as non-existent. One request
      //    per provider covers every id it owns, so a large dead set stays cheap.
      setUpdateAllStep("Deleting dead models");
      for (const [alias, ids] of groupByProvider(dead)) {
        try {
          await Promise.allSettled(ids.map((id) =>
            fetch(`/api/models/custom?providerAlias=${encodeURIComponent(alias)}&id=${encodeURIComponent(id)}&type=llm`, { method: "DELETE" }),
          ));
          summary.deadDeleted += ids.length;
        } catch (e) {
          console.log("Update all: delete dead failed:", e);
        }
      }

      // 5. Append the responsive models to the bottom of the combo. The combo's
      //    own order is the routing priority, so survivors go below it and an
      //    entry already present keeps its place. Dead members are dropped even
      //    when the catalogue delete could not reach them.
      setUpdateAllStep("Updating combo");
      try {
        if (!combo) {
          summary.comboError = `Combo '${UPDATE_ALL_COMBO}' not found`;
        } else {
          const survivors = dropModels(combo.models || [], dead);
          summary.comboRemoved = (combo.models || []).length - survivors.length;
          const { models, added } = mergeAliveIntoCombo(survivors, alive);
          const disabled = reconcileDisabledModels(combo.disabledModels || [], dead, added);
          const putRes = await fetch(`/api/combos/${combo.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ models, disabledModels: disabled }),
          });
          if (putRes.ok) summary.comboAdded = added.length;
          else summary.comboError = "Combo update failed";
        }
      } catch (e) {
        console.log("Update all: combo update failed:", e);
        summary.comboError = e?.message || String(e);
      }

      setUpdateAllResult(summary);
      notify.success(
        `Update all: ${summary.alive} alive · ${summary.deadDeleted} dead removed · ${summary.comboAdded} added to ${UPDATE_ALL_COMBO}`,
      );
    } catch (error) {
      console.log("Update all failed:", error);
      setUpdateAllResult({ ...summary, error: error?.message || String(error) });
      notify.error("Update all failed");
    } finally {
      setUpdateAllStep(null);
      setUpdateAllProgress(null);
    }
  };

  const compatibleProviders = providerNodes
    .filter((node) => node.type === "openai-compatible")
    .map((node) => ({
      id: node.id,
      name: node.name || "OpenAI Compatible",
      color: "#10A37F",
      textIcon: "OC",
      apiType: node.apiType,
    }))
    .filter(
      (p) => matchSearch(p.name) && matchStatus(getProviderStats(p.id, "apikey")),
    );

  const anthropicCompatibleProviders = providerNodes
    .filter((node) => node.type === "anthropic-compatible")
    .map((node) => ({
      id: node.id,
      name: node.name || "Anthropic Compatible",
      color: "#D97757",
      textIcon: "AC",
    }))
    .filter(
      (p) => matchSearch(p.name) && matchStatus(getProviderStats(p.id, "apikey")),
    );

  // Dual-auth providers (oauth + apikey) store API keys as authType "apikey"
  // (and sometimes "api_key"). Card stats must count both so totals match detail.
  // kiro has no authModes in registry but accepts both (headless uses "api_key").
  const dualAuthTypes = (info, key) => {
    if (key === "kiro") return ["oauth", "apikey", "api_key"];
    const modes = info?.authModes;
    // Free-tier and API-key providers default to supporting apikey even when the
    // registry entry omits authModes (e.g. cloudflare-ai, byteplus, ollama,
    // vertex) — otherwise their apikey connections are invisible on the grid card.
    if (!Array.isArray(modes)) {
      return key in FREE_TIER_PROVIDERS || key in APIKEY_PROVIDERS
        ? ["oauth", "apikey", "api_key"]
        : "oauth";
    }
    if (!modes.includes("apikey")) return "oauth";
    return ["oauth", "apikey", "api_key"];
  };

  const oauthEntries = sortByPriority(
    Object.entries(OAUTH_PROVIDERS).filter(
      ([key, info]) =>
        !info.hidden &&
        matchSearch(info.name) &&
        matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
    ),
    "oauth",
  );
  const freeEntries = Object.entries(FREE_PROVIDERS)
    .filter(
      ([key, info]) =>
        !info.hidden &&
        matchSearch(info.name) &&
        matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
    )
    .sort(([, a], [, b]) => (b.noAuth ? 1 : 0) - (a.noAuth ? 1 : 0));
  // Free Tier cards may be oauth-only (e.g. kimchi) or dual-auth, so count via
  // dualAuthTypes per provider instead of a fixed "apikey" — otherwise oauth
  // connections are invisible here (mismatch with the detail page).
  const freeTierEntries = Object.entries(FREE_TIER_PROVIDERS)
    .filter(
      ([key, info]) =>
        !info.hidden &&
        matchSearch(info.name) &&
        (info.serviceKinds ?? ["llm"]).includes("llm") &&
        matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
    )
    .sort(([ka, a], [kb, b]) => {
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;
      const noAuthDiff = (b.noAuth ? 1 : 0) - (a.noAuth ? 1 : 0);
      if (noAuthDiff !== 0) return noAuthDiff;
      const ca = getProviderStats(ka, dualAuthTypes(a, ka)).connected > 0 ? 0 : 1;
      const cb = getProviderStats(kb, dualAuthTypes(b, kb)).connected > 0 ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return (a.name || "").localeCompare(b.name || "");
    });
  // API Key: connected providers first, then alphabetical by name
  const apikeyEntries = Object.entries(APIKEY_PROVIDERS)
    .filter(
      ([key, info]) =>
        !info.hidden &&
        (info.serviceKinds ?? ["llm"]).includes("llm") &&
        matchSearch(info.name) &&
        matchStatus(getProviderStats(key, dualAuthTypes(info, key)), info.noAuth),
    )
    .sort(([ka, a], [kb, b]) => {
      const ca = getProviderStats(ka, dualAuthTypes(a, ka)).total > 0 ? 0 : 1;
      const cb = getProviderStats(kb, dualAuthTypes(b, kb)).total > 0 ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return (a.name || "").localeCompare(b.name || "");
    });
  const isApikeySearching = !!searchQuery.trim() || statusFilter !== "all";
  const visibleApikeyEntries =
    isApikeySearching || showAllApikey
      ? apikeyEntries
      : apikeyEntries.slice(0, APIKEY_INITIAL_VISIBLE);
  const hiddenApikeyCount = apikeyEntries.length - APIKEY_INITIAL_VISIBLE;

  // Web Cookie: providers authenticated by a pasted browser/session cookie
  // (connections are stored with authType "cookie" — see POST /api/providers).
  const webCookieEntries = Object.entries(WEB_COOKIE_PROVIDERS)
    .filter(
      ([key, info]) =>
        !info.hidden &&
        (info.serviceKinds ?? ["llm"]).includes("llm") &&
        matchSearch(info.name) &&
        matchStatus(getProviderStats(key, "cookie"), info.noAuth),
    )
    .sort(([ka, a], [kb, b]) => {
      const ca = getProviderStats(ka, "cookie").total > 0 ? 0 : 1;
      const cb = getProviderStats(kb, "cookie").total > 0 ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return (a.name || "").localeCompare(b.name || "");
    });

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const hasAnyResult =
    oauthEntries.length > 0 ||
    freeEntries.length > 0 ||
    freeTierEntries.length > 0 ||
    apikeyEntries.length > 0 ||
    webCookieEntries.length > 0 ||
    compatibleProviders.length > 0 ||
    anthropicCompatibleProviders.length > 0;

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            icon="bolt"
            onClick={handleUpdateAll}
            loading={!!updateAllStep}
            disabled={!!updateAllStep || importingModels || deletingDead}
            title="Import every model from every provider, probe each one live, delete the ones the providers say do not exist, and append the responsive ones to the bottom of the SAIFREN combo"
          >
            {updateAllStep
              ? updateAllProgress
                ? `Probing ${updateAllProgress.done}/${updateAllProgress.total}`
                : `${updateAllStep}...`
              : "Update all"}
          </Button>
          {updateAllStep && (
            <Button
              size="sm"
              variant="secondary"
              icon="stop_circle"
              onClick={() => { updateAllCancel.current = true; }}
              title="Stop after the batch in flight"
            >
              Stop
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon="cloud_download"
            onClick={handleImportAllModels}
            loading={importingModels}
            disabled={importingModels || deletingDead}
            title="Import every model from every provider with an active connection"
          >
            {importingModels ? "Importing..." : "Import models (all providers)"}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="delete_sweep"
            onClick={handleDeleteDeadModels}
            loading={deletingDead}
            disabled={importingModels || deletingDead}
            title="Delete custom models whose provider or node no longer exists"
          >
            {deletingDead ? "Working..." : "Delete dead models"}
          </Button>
        </div>
      </div>

      {updateAllResult && (
        <div className="flex flex-col gap-2 rounded-xl border border-border bg-black/[0.02] px-4 py-3 text-xs dark:bg-white/[0.02]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Update all — results</span>
            <button
              onClick={() => setUpdateAllResult(null)}
              className="p-0.5 rounded hover:bg-black/5 text-text-muted hover:text-text-main dark:hover:bg-white/5"
              aria-label="Dismiss update results"
            >
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          </div>
          {updateAllResult.error ? (
            <span className="text-red-400">{updateAllResult.error}</span>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-emerald-400">{updateAllResult.alive} alive</span>
              <span className="text-text-muted">{updateAllResult.probed} probed</span>
              {updateAllResult.dead > 0 && (
                <span className="text-red-400">{updateAllResult.dead} dead</span>
              )}
              {updateAllResult.error > 0 && (
                <span className="text-amber-400">{updateAllResult.error} kept (failed, not removed)</span>
              )}
              <span className="text-text-muted">{updateAllResult.deadDeleted} deleted</span>
              <span className="text-text-muted">
                +{updateAllResult.imported} imported
                {updateAllResult.prefixDeadDeleted > 0 && ` · ${updateAllResult.prefixDeadDeleted} unreachable removed`}
              </span>
              <span className={updateAllResult.comboError ? "text-red-400" : "text-text-muted"}>
                {updateAllResult.comboError
                  ? `${updateAllResult.comboName}: ${updateAllResult.comboError}`
                  : `+${updateAllResult.comboAdded} added to ${updateAllResult.comboName}`}
                {!updateAllResult.comboError && updateAllResult.comboRemoved > 0 && ` · ${updateAllResult.comboRemoved} dead removed`}
              </span>
              {updateAllResult.stopped && <span className="text-amber-400">stopped early</span>}
            </div>
          )}
        </div>
      )}

      {!hasAnyResult && (
        <div className="text-center py-8 border border-dashed border-border rounded-xl">
          <span className="material-symbols-outlined text-[32px] text-text-muted mb-2">
            search_off
          </span>
          <p className="text-text-muted text-sm">
            No providers match your search or filters
          </p>
        </div>
      )}

      {/* Custom Providers (OpenAI/Anthropic Compatible) — dynamic */}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            Custom Providers
          </h2>
          <div className="grid grid-cols-1 gap-2 sm:flex sm:w-auto">
            <Button
              size="sm"
              icon="add"
              onClick={() => setShowAddAnthropicCompatibleModal(true)}
              className="w-full sm:w-auto"
            >
              Add Anthropic Compatible
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="add"
              onClick={() => setShowAddCompatibleModal(true)}
              className="w-full sm:w-auto"
            >
              Add OpenAI Compatible
            </Button>
          </div>
        </div>
        {compatibleProviders.length === 0 &&
        anthropicCompatibleProviders.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-2 border border-dashed border-border rounded-xl text-text-muted text-sm">
            <span className="material-symbols-outlined text-[18px]">extension</span>
            <span>No custom providers</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
            {[...compatibleProviders, ...anthropicCompatibleProviders].map(
              (info) => (
                <ApiKeyProviderCard
                  key={info.id}
                  providerId={info.id}
                  provider={info}
                  stats={getProviderStats(info.id, "apikey")}
                  authType="compatible"
                  onToggle={(active) =>
                    handleToggleProvider(info.id, "apikey", active)
                  }
                />
              ),
            )}
          </div>
        )}
      </div>

      {/* OAuth Providers */}
      {oauthEntries.length > 0 && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            OAuth Providers
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "oauth"}
            onClick={() => handleBatchTest("oauth")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all OAuth connections"
            aria-label="Test all OAuth connections"
          >
            {testingMode === "oauth" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {oauthEntries.map(([key, info]) => {
            const authTypes = dualAuthTypes(info, key);
            return (
              <ProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, authTypes)}
                authType="oauth"
                onToggle={(active) => handleToggleProvider(key, authTypes, active)}
              />
            );
          })}
        </div>
      </div>
      )}

      {/* Free Tier Providers */}
      {(freeEntries.length > 0 || freeTierEntries.length > 0) && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            Free Tier Providers
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "free"}
            onClick={() => handleBatchTest("free")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all Free connections"
            aria-label="Test all Free provider connections"
          >
            {testingMode === "free" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {freeEntries.map(([key, info]) => {
            // Dual-auth (e.g. kiro): count/toggle oauth + apikey/api_key so the
            // card total matches the provider detail page.
            const freeAuthTypes = dualAuthTypes(info, key);
            return (
              <ProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, freeAuthTypes)}
                authType="free"
                onToggle={(active) =>
                  handleToggleProvider(key, freeAuthTypes, active)
                }
              />
            );
          })}
          {freeTierEntries.map(([key, info]) => {
            const freeAuthTypes = dualAuthTypes(info, key);
            return (
              <ApiKeyProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, freeAuthTypes)}
                authType={Array.isArray(freeAuthTypes) ? (freeAuthTypes[0] ?? "apikey") : freeAuthTypes}
                onToggle={(active) => handleToggleProvider(key, freeAuthTypes, active)}
              />
            );
          })}
        </div>
      </div>
      )}

      {/* API Key Providers — fixed list */}
      {apikeyEntries.length > 0 && (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-lg sm:text-xl font-semibold flex items-center gap-2 leading-tight">
            API Key Providers{" "}
          </h2>
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            loading={testingMode === "apikey"}
            onClick={() => handleBatchTest("apikey")}
            disabled={!!testingMode}
            className="w-full sm:w-auto"
            title="Test all API Key connections"
            aria-label="Test all API Key connections"
          >
            {testingMode === "apikey" ? "Testing..." : "Test All"}
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {visibleApikeyEntries.map(([key, info]) => {
            // Some API-key providers also support OAuth (e.g. OpenDesign Go,
            // OpenCode Go/Zen); count/toggle oauth + apikey/api_key so OAuth
            // connections show on the card and match the detail page.
            const authTypes = dualAuthTypes(info, key);
            return (
              <ApiKeyProviderCard
                key={key}
                providerId={key}
                provider={info}
                stats={getProviderStats(key, authTypes)}
                authType="apikey"
                onToggle={(active) => handleToggleProvider(key, authTypes, active)}
              />
            );
          })}
          {webCookieEntries.map(([key, info]) => (
            <ApiKeyProviderCard
              key={key}
              providerId={key}
              provider={info}
              stats={getProviderStats(key, "cookie")}
              authType="cookie"
              onToggle={(active) => handleToggleProvider(key, "cookie", active)}
            />
          ))}
        </div>
        {!isApikeySearching && !showAllApikey && hiddenApikeyCount > 0 && (
          <button
            onClick={() => setShowAllApikey(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-primary/40 px-3 py-2.5 text-sm font-medium text-primary transition-colors hover:border-primary hover:bg-primary/5"
          >
            <span className="material-symbols-outlined text-[16px]">expand_more</span>
            Show all {apikeyEntries.length} providers
          </button>
        )}
      </div>
      )}

      <AddCompatibleModal
        variant="openai"
        isOpen={showAddCompatibleModal}
        onClose={() => setShowAddCompatibleModal(false)}
        onCreated={(node) => {
          setProviderNodes((prev) => [...prev, node]);
          setShowAddCompatibleModal(false);
        }}
      />
      <AddCompatibleModal
        variant="anthropic"
        isOpen={showAddAnthropicCompatibleModal}
        onClose={() => setShowAddAnthropicCompatibleModal(false)}
        onCreated={(node) => {
          setProviderNodes((prev) => [...prev, node]);
          setShowAddAnthropicCompatibleModal(false);
        }}
      />

      <Modal
        isOpen={!!testResults}
        onClose={() => setTestResults(null)}
        title="Test Results"
        size="xl"
      >
        {testResults && <ProviderTestResultsView results={testResults} />}
      </Modal>
{/* Import All Models Results Modal */}
      {importResult && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[6vh] sm:pt-[10vh]"
          onClick={() => setImportResult(null)}
        >
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
          <div
            className="relative bg-surface border border-border rounded-xl w-full max-w-[600px] max-h-[86vh] sm:max-h-[80vh] overflow-y-auto shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 z-10 flex items-center justify-between px-5 py-3 border-b border-border bg-surface/95 backdrop-blur-sm rounded-t-xl">
              <h3 className="font-semibold">Import models — results</h3>
              <button
                onClick={() => setImportResult(null)}
                className="p-1 rounded-lg hover:bg-bg text-text-muted hover:text-text-main transition-colors"
                aria-label="Close import results"
              >
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>
            <div className="p-5 flex flex-col gap-3">
              {importResult.summary && (
                <div className="flex flex-wrap items-center gap-2 text-xs sm:gap-3">
                  <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 font-medium">
                    {importResult.summary.totalImported} imported
                  </span>
                  <span className="px-2 py-0.5 rounded bg-black/[0.05] text-text-muted font-medium dark:bg-white/[0.06]">
                    {importResult.summary.totalSkipped} already known
                  </span>
                  {importResult.summary.failed > 0 && (
                    <span className="px-2 py-0.5 rounded bg-red-500/15 text-red-400 font-medium">
                      {importResult.summary.failed} failed
                    </span>
                  )}
                  {importResult.summary.unsupported > 0 && (
                    <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-400 font-medium">
                      {importResult.summary.unsupported} no listing
                    </span>
                  )}
                  <span className="text-text-muted sm:ml-auto">
                    {importResult.summary.providersChecked} providers
                  </span>
                </div>
              )}
              {(importResult.results || [])
                .filter((r) => r.error || r.imported > 0)
                .map((r, i) => (
                  <div
                    key={r.provider || i}
                    className="flex min-w-0 items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-xs dark:bg-white/[0.03]"
                  >
                    <span
                      className={`material-symbols-outlined text-[16px] ${r.error ? "text-red-500" : "text-emerald-500"}`}
                    >
                      {r.error ? "error" : "check_circle"}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{r.provider}</span>
                    {r.error ? (
                      <span className="shrink-0 text-text-muted truncate max-w-[60%]" title={r.error}>
                        {r.unsupported ? "no listing endpoint" : r.error}
                      </span>
                    ) : (
                      <span className="shrink-0 text-text-muted font-mono tabular-nums">
                        +{r.imported} / {r.skipped} known
                      </span>
                    )}
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={showDeleteDeadConfirm}
        onClose={() => {
          setShowDeleteDeadConfirm(false);
          setDeadCount(null);
        }}
        onConfirm={confirmDeleteDeadModels}
        loading={deletingDead}
        title="Delete dead models"
        message={`Delete ${deadCount ?? 0} custom model${deadCount === 1 ? "" : "s"} whose provider or compatible node no longer exists? This cannot be undone.`}
        confirmText="Delete"
      />
    </div>
  );
}

function ProviderCard({ providerId, provider, stats, authType, onToggle }) {
  const { connected, error, errorCode, errorTime, allDisabled } = stats;
  const isNoAuth = !!provider.noAuth;

  const dotColors = {
    free: "bg-green-500",
    oauth: "bg-blue-500",
    apikey: "bg-amber-500",
    compatible: "bg-orange-500",
  };
  const dotLabels = {
    free: "Free",
    oauth: "OAuth",
    apikey: "API Key",
    compatible: "Compatible",
  };

  return (
    <div className="group relative min-w-0">
      <Link href={`/dashboard/providers/${providerId}`} className="block">
      <Card
        padding="xs"
        className={`h-full hover:bg-black/[0.01] dark:hover:bg-white/[0.01] transition-colors cursor-pointer ${allDisabled ? "opacity-50" : ""}`}
      >
        <div className="flex min-w-0 items-center justify-between gap-3 pr-12">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="size-8 shrink-0 rounded-lg flex items-center justify-center"
              style={{
                backgroundColor: `${provider.color?.length > 7 ? provider.color : provider.color + "15"}`,
              }}
            >
              <ProviderIcon
                src={`/providers/${provider.id}.png`}
                alt={provider.name}
                size={30}
                className="object-contain rounded-lg max-w-[32px] max-h-[32px]"
                fallbackText={
                  provider.textIcon || provider.id.slice(0, 2).toUpperCase()
                }
                fallbackColor={provider.color}
              />
            </div>
            <div className="min-w-0">
              <h3 className="truncate font-semibold">{provider.name}</h3>
              <div className="flex min-w-0 items-center gap-1.5 text-xs flex-wrap">
                {allDisabled ? (
                  <Badge variant="default" size="sm">
                    <span className="flex items-center gap-1">
                      <span className="material-symbols-outlined text-[12px]">
                        pause_circle
                      </span>
                      Disabled
                    </span>
                  </Badge>
                ) : isNoAuth ? (
                  <Badge variant="success" size="sm" dot>Ready</Badge>
                ) : (
                  <>
                    {getStatusDisplay(connected, error, errorCode)}
                    {errorTime && (
                      <span className="text-text-muted">{errorTime}</span>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </Card>
      </Link>
      {stats.total > 0 && (
        <div className="absolute right-3 top-1/2 z-10 -translate-y-1/2 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <Toggle
            size="sm"
            checked={!allDisabled}
            onChange={(next) => onToggle?.(next)}
            title={allDisabled ? "Enable provider" : "Disable provider"}
          />
        </div>
      )}
    </div>
  );
}

ProviderCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  provider: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    color: PropTypes.string,
    textIcon: PropTypes.string,
  }).isRequired,
  stats: PropTypes.shape({
    connected: PropTypes.number,
    error: PropTypes.number,
    errorCode: PropTypes.string,
    errorTime: PropTypes.string,
  }).isRequired,
  authType: PropTypes.string,
  onToggle: PropTypes.func,
};

function ApiKeyProviderCard({
  providerId,
  provider,
  stats,
  authType,
  onToggle,
}) {
  const { connected, error, errorCode, errorTime, allDisabled } = stats;
  const isCompatible = providerId.startsWith(OPENAI_COMPATIBLE_PREFIX);
  const isAnthropicCompatible = providerId.startsWith(
    ANTHROPIC_COMPATIBLE_PREFIX,
  );

  const dotColors = {
    free: "bg-green-500",
    oauth: "bg-blue-500",
    apikey: "bg-amber-500",
    compatible: "bg-orange-500",
  };
  const dotLabels = {
    free: "Free",
    oauth: "OAuth",
    apikey: "API Key",
    compatible: "Compatible",
  };

  const getIconPath = () => {
    if (isCompatible && provider.apiType)
      return provider.apiType === "responses"
        ? "/providers/oai-r.png"
        : "/providers/oai-cc.png";
    if (isAnthropicCompatible) return "/providers/anthropic-m.png";
    return getProviderIconSrc(provider.id);
  };

  return (
    <div className="group relative min-w-0">
      <Link href={`/dashboard/providers/${providerId}`} className="block">
      <Card
        padding="xs"
        className={`h-full hover:bg-black/[0.01] dark:hover:bg-white/[0.01] transition-colors cursor-pointer ${allDisabled ? "opacity-50" : ""}`}
      >
        <div className="flex min-w-0 items-center justify-between gap-3 pr-12">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="size-8 shrink-0 rounded-lg flex items-center justify-center"
              style={{
                backgroundColor: `${provider.color?.length > 7 ? provider.color : provider.color + "15"}`,
              }}
            >
              <ProviderIcon
                src={getIconPath()}
                alt={provider.name}
                size={30}
                className="object-contain rounded-lg max-w-[30px] max-h-[30px]"
                fallbackText={
                  provider.textIcon || provider.id.slice(0, 2).toUpperCase()
                }
                fallbackColor={provider.color}
              />
            </div>
            <div className="min-w-0">
              <h3 className="truncate font-semibold">{provider.name}</h3>
              <div className="flex min-w-0 items-center gap-1.5 text-xs flex-wrap">
                {allDisabled ? (
                  <Badge variant="default" size="sm">
                    <span className="flex items-center gap-1">
                      <span className="material-symbols-outlined text-[12px]">
                        pause_circle
                      </span>
                      Disabled
                    </span>
                  </Badge>
                ) : (
                  <>
                    {getStatusDisplay(connected, error, errorCode)}
                    {isCompatible && (
                      <Badge variant="default" size="sm">
                        {provider.apiType === "responses"
                          ? "Responses"
                          : "Chat"}
                      </Badge>
                    )}
                    {isAnthropicCompatible && (
                      <Badge variant="default" size="sm">
                        Messages
                      </Badge>
                    )}
                    {errorTime && (
                      <span className="text-text-muted">{errorTime}</span>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </Card>
      </Link>
      {stats.total > 0 && (
        <div className="absolute right-3 top-1/2 z-10 -translate-y-1/2 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <Toggle
            size="sm"
            checked={!allDisabled}
            onChange={(next) => onToggle?.(next)}
            title={allDisabled ? "Enable provider" : "Disable provider"}
          />
        </div>
      )}
    </div>
  );
}

ApiKeyProviderCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  provider: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    color: PropTypes.string,
    textIcon: PropTypes.string,
    apiType: PropTypes.string,
  }).isRequired,
  stats: PropTypes.shape({
    connected: PropTypes.number,
    error: PropTypes.number,
    errorCode: PropTypes.string,
    errorTime: PropTypes.string,
  }).isRequired,
  authType: PropTypes.string,
  onToggle: PropTypes.func,
};

function ProviderTestResultsView({ results }) {
  if (results.error && !results.results) {
    return (
      <div className="text-center py-6">
        <span className="material-symbols-outlined text-red-500 text-[32px] mb-2 block">
          error
        </span>
        <p className="text-sm text-red-700 dark:text-red-400">{results.error}</p>
      </div>
    );
  }

  const { summary, mode } = results;
  const items = results.results || [];
  const modeLabel =
    {
      oauth: "OAuth",
      free: "Free",
      apikey: "API Key",
      provider: "Provider",
      all: "All",
    }[mode] || mode;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {summary && (
        <div className="flex flex-wrap items-center gap-2 text-xs mb-1 sm:gap-3">
          <span className="text-text-muted">{modeLabel} Test</span>
          <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 font-medium">
            {summary.passed} passed
          </span>
          {summary.failed > 0 && (
            <span className="px-2 py-0.5 rounded bg-red-500/15 text-red-700 dark:text-red-400 font-medium">
              {summary.failed} failed
            </span>
          )}
          <span className="text-text-muted sm:ml-auto">
            {summary.total} tested
          </span>
        </div>
      )}
      {items.map((r, i) => (
        <div
          key={r.connectionId || i}
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-xs dark:bg-white/[0.03] sm:flex-nowrap"
        >
          <span
            className={`material-symbols-outlined text-[16px] ${r.valid ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}
          >
            {r.valid ? "check_circle" : "error"}
          </span>
          <div className="min-w-0 flex-[1_1_160px]">
            <span className="block truncate font-medium sm:inline">
              {r.connectionName}
            </span>
            <span className="block truncate text-text-muted sm:ml-1.5 sm:inline">
              ({r.provider})
            </span>
          </div>
          {r.latencyMs !== undefined && (
            <span className="shrink-0 text-text-muted font-mono tabular-nums">
              {r.latencyMs}ms
            </span>
          )}
          <span
            className={`shrink-0 text-[10px] uppercase font-bold px-1.5 py-0.5 rounded ${
              r.valid
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-red-500/15 text-red-700 dark:text-red-400"
            }`}
          >
            {r.valid ? "OK" : r.diagnosis?.type || "ERROR"}
          </span>
        </div>
      ))}
      {items.length === 0 && (
        <div className="text-center py-4 text-text-muted text-sm">
          No active connections found for this group.
        </div>
      )}
    </div>
  );
}

ProviderTestResultsView.propTypes = {
  results: PropTypes.shape({
    mode: PropTypes.string,
    results: PropTypes.array,
    summary: PropTypes.shape({
      total: PropTypes.number,
      passed: PropTypes.number,
      failed: PropTypes.number,
    }),
    error: PropTypes.string,
  }).isRequired,
};
