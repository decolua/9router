"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Toggle, PageShell, ModelSelectModal } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";

export default function ExperimentsClient() {
  const [hideError, setHideError] = useState(false);
  const [autoPrune, setAutoPrune] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [vbEnabled, setVbEnabled] = useState(false);
  const [vbPairs, setVbPairs] = useState([]);
  const [vbPicker, setVbPicker] = useState(null); // { index, field: "primary" | "eyes" }
  const [modelAliases, setModelAliases] = useState({});
  const addNotification = useNotificationStore((state) => state.addNotification);

  const loadSettings = useCallback(async () => {
    try {
      const [res, aliasRes] = await Promise.all([
        fetch("/api/settings", { cache: "no-store" }),
        fetch("/api/models/alias", { cache: "no-store" }),
      ]);
      if (res.ok) {
        const data = await res.json();
        setHideError(Boolean(data.hideError));
        setAutoPrune(Boolean(data.autoPruneDeadEnabled));
        setVbEnabled(Boolean(data.visionBridge?.enabled));
        setVbPairs(Array.isArray(data.visionBridge?.pairs) ? data.visionBridge.pairs : []);
      }
      if (aliasRes.ok) {
        const aData = await aliasRes.json();
        setModelAliases(aData.aliases || {});
      }
    } catch (err) {
      console.error("Failed to load settings:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  const saveVisionBridge = async (nextEnabled, nextPairs) => {
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visionBridge: { enabled: nextEnabled, pairs: nextPairs } }),
      });
      if (!res.ok) throw new Error("Failed to update Vision Bridge");
      return true;
    } catch (err) {
      addNotification({ type: "error", title: "Error", message: err.message || "Save failed." });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleVbToggle = async (checked) => {
    setVbEnabled(checked);
    await saveVisionBridge(checked, vbPairs);
  };

  const handleVbPairChange = async (index, field, value) => {
    const next = vbPairs.map((p, i) => (i === index ? { ...p, [field]: value } : p));
    setVbPairs(next);
    await saveVisionBridge(vbEnabled, next);
  };

  const handleVbAddPair = async () => {
    const next = [...vbPairs, { primary: "", eyes: "" }];
    setVbPairs(next);
    await saveVisionBridge(vbEnabled, next);
  };

  const handleVbRemovePair = async (index) => {
    const next = vbPairs.filter((_, i) => i !== index);
    setVbPairs(next);
    await saveVisionBridge(vbEnabled, next);
  };

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleToggleHideError = async (checked) => {
    setSaving(true);
    setHideError(checked);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hideError: checked }),
      });
      if (!res.ok) {
        throw new Error("Failed to update setting");
      }
      addNotification({
        type: "success",
        title: "Saved",
        message: `Hide Error feature has been ${checked ? "enabled" : "disabled"}.`,
      });
    } catch (err) {
      setHideError(!checked);
      addNotification({
        type: "error",
        title: "Error",
        message: err.message || "Failed to save settings.",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleAutoPrune = async (checked) => {
    setSaving(true);
    setAutoPrune(checked);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoPruneDeadEnabled: checked }),
      });
      if (!res.ok) throw new Error("Failed to update setting");
      addNotification({
        type: "success",
        title: "Saved",
        message: `Auto Prune Dead Connections ${checked ? "enabled" : "disabled"}.`,
      });
    } catch (err) {
      setAutoPrune(!checked);
      addNotification({ type: "error", title: "Error", message: err.message || "Failed to save settings." });
    } finally {
      setSaving(false);
    }
  };

  const handleRunPrune = async () => {
    setPruning(true);
    try {
      const res = await fetch("/api/providers/prune-dead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ includeWeb: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) throw new Error(data.error || data.detail || "Prune failed");
      addNotification({
        type: "success",
        title: "Prune complete",
        message: data.message || `Pruned ${data.count || 0} connection(s).`,
      });
    } catch (err) {
      addNotification({ type: "error", title: "Error", message: err.message || "Prune failed." });
    } finally {
      setPruning(false);
    }
  };

  return (
    <PageShell width="full" className="min-w-0">
      <div className="flex flex-col gap-5 max-w-5xl min-w-0">
        <header className="space-y-1">
          <p className="text-xs text-text-muted mt-1">
            Experimental capabilities and advanced protection for 9Router.
          </p>
        </header>

        <Card padding="md" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 border-b border-border/40 pb-4 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
            <div className="flex items-start gap-3 sm:col-start-2">
              <div className="p-2 rounded-xl bg-warning/10 text-warning shrink-0 mt-0.5">
                <span className="material-symbols-outlined text-[22px]">shield_lock</span>
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Hide Raw Errors
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-warning/10 text-warning border border-warning/30">
                    Experimental
                  </span>
                </span>
                <p className="text-sm text-text-muted mt-1.5 leading-relaxed">
                  Masks upstream provider errors and stack traces before sending responses to API clients.
                  When enabled, external clients receive:{" "}
                  <code className="text-text-main font-mono text-xs bg-surface-2 px-1.5 py-0.5 rounded border border-border break-words">
                    &quot;There is an error but this error is hidden, try checking your error log.&quot;
                  </code>
                  . Original diagnostics and stack traces remain safely stored in the <strong>Error &amp; Console Logs</strong> menu.
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center self-start sm:col-start-1 sm:row-start-1 sm:self-center sm:pl-4">
              <Toggle
                checked={hideError}
                disabled={loading || saving}
                onChange={handleToggleHideError}
              />
            </div>
          </div>
        </Card>

        <Card padding="md" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
            <div className="flex items-start gap-3 sm:col-start-2">
              <div className="p-2 rounded-xl bg-danger/10 text-danger shrink-0 mt-0.5">
                <span className="material-symbols-outlined text-[22px]">auto_delete</span>
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Auto Prune Dead Connections
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-danger/10 text-danger border border-danger/30">
                    Experimental
                  </span>
                </span>
                <p className="text-sm text-text-muted mt-1.5 leading-relaxed">
                  Deletes provider connections that are provably unusable: failed test status,
                  401/402/403, or an error that says the token/quota is gone. Ambiguous failures
                  (timeouts, rate limits, network errors) are always kept. When enabled it runs every
                  6 hours in the background; use <strong>Run now</strong> to prune once immediately.
                </p>
                <div className="flex items-center gap-2 mt-3">
                  <button
                    type="button"
                    onClick={handleRunPrune}
                    disabled={pruning || loading}
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-border bg-surface-2 text-text-main hover:bg-surface-3 disabled:opacity-50"
                  >
                    {pruning ? "Pruning…" : "Run now"}
                  </button>
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center self-start sm:col-start-1 sm:row-start-1 sm:self-center sm:pl-4">
              <Toggle
                checked={autoPrune}
                disabled={loading || saving}
                onChange={handleToggleAutoPrune}
              />
            </div>
          </div>
        </Card>

        <Card padding="md" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
            <div className="flex items-start gap-3 sm:col-start-2">
              <div className="p-2 rounded-xl bg-primary/10 text-primary shrink-0 mt-0.5">
                <span className="material-symbols-outlined text-[22px]">visibility</span>
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Vision Bridge
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-primary/10 text-primary border border-primary/30">
                    Experimental
                  </span>
                </span>
                <p className="text-sm text-text-muted mt-1.5 leading-relaxed">
                  Gives a text-only model eyes. Pair a <strong>primary</strong> model that cannot see
                  images (e.g. <code className="font-mono text-xs">wameta/auto</code>) with a
                  vision-capable <strong>eyes</strong> model (e.g.{" "}
                  <code className="font-mono text-xs">anthropic/claude-haiku-5.5</code>). When a
                  request to the primary carries images, the eyes model describes each image in
                  detail and the descriptions are injected into the conversation as plain text — the
                  primary model still answers with its own personality and transport, it just never
                  sees a pixel. The eyes call runs on every image request, so expect its cost and
                  latency on top of the primary&apos;s.
                </p>
                <div className="flex flex-col gap-2 mt-3 min-w-0">
                  {vbPairs.map((pair, index) => (
                    <div key={index} className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center min-w-0">
                      <button
                        type="button"
                        onClick={() => setVbPicker({ index, field: "primary" })}
                        title="Click to choose the primary model"
                        className="min-w-0 flex-1 h-9 px-3 rounded-lg border border-border bg-surface-2 text-sm font-mono text-left text-text-main hover:border-primary/50 truncate flex items-center justify-between gap-2 disabled:opacity-50"
                        disabled={saving || loading}
                      >
                        <span className={pair.primary ? "" : "text-text-muted"}>{pair.primary || "Primary model (blind) — click to choose"}</span>
                        <span className="material-symbols-outlined text-[16px] text-text-muted shrink-0">search</span>
                      </button>
                      <span className="hidden sm:block material-symbols-outlined text-text-muted text-[18px] shrink-0">arrow_forward</span>
                      <button
                        type="button"
                        onClick={() => setVbPicker({ index, field: "eyes" })}
                        title="Click to choose the eyes model"
                        className="min-w-0 flex-1 h-9 px-3 rounded-lg border border-border bg-surface-2 text-sm font-mono text-left text-text-main hover:border-primary/50 truncate flex items-center justify-between gap-2 disabled:opacity-50"
                        disabled={saving || loading}
                      >
                        <span className={pair.eyes ? "" : "text-text-muted"}>{pair.eyes || "Eyes model (vision) — click to choose"}</span>
                        <span className="material-symbols-outlined text-[16px] text-text-muted shrink-0">search</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleVbRemovePair(index)}
                        disabled={saving || loading}
                        className="shrink-0 text-xs font-semibold px-3 py-1.5 rounded-lg border border-border bg-surface-2 text-text-muted hover:text-danger hover:border-danger/40 disabled:opacity-50"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                  <div>
                    <button
                      type="button"
                      onClick={handleVbAddPair}
                      disabled={saving || loading}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-border bg-surface-2 text-text-main hover:bg-surface-3 disabled:opacity-50"
                    >
                      + Add pair
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center self-start sm:col-start-1 sm:row-start-1 sm:self-center sm:pl-4">
              <Toggle
                checked={vbEnabled}
                disabled={loading || saving}
                onChange={handleVbToggle}
              />
            </div>
          </div>
        </Card>

        {vbPicker && (
          <ModelSelectModal
            isOpen
            onClose={() => setVbPicker(null)}
            onSelect={(modelObj) => {
              handleVbPairChange(vbPicker.index, vbPicker.field, modelObj?.value || "");
              setVbPicker(null);
            }}
            modelAliases={modelAliases}
            title={vbPicker.field === "primary" ? "Choose primary model (blind)" : "Choose eyes model (vision)"}
          />
        )}
      </div>
    </PageShell>
  );
}
