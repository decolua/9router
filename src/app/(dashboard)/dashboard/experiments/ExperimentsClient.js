"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Toggle, PageShell, ModelSelectModal } from "@/shared/components";
import RevealCard from "@/shared/components/RevealCard";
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
  const [hiddenMsg, setHiddenMsg] = useState("");
  const [hiddenMsgDraft, setHiddenMsgDraft] = useState("");
  const [hiddenMsgEditing, setHiddenMsgEditing] = useState(false);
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
        setHiddenMsg(typeof data.hiddenErrorMessage === "string" ? data.hiddenErrorMessage : "");
        setHiddenMsgDraft(typeof data.hiddenErrorMessage === "string" ? data.hiddenErrorMessage : "");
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

  const DEFAULT_HIDDEN_MSG = "There is an error but this error is hidden, try checking your error log.";

  const handleSaveHiddenMsg = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hiddenErrorMessage: hiddenMsgDraft.trim() }),
      });
      if (!res.ok) throw new Error("Failed to save the custom error message");
      setHiddenMsg(hiddenMsgDraft.trim());
      setHiddenMsgEditing(false);
      addNotification({ type: "success", title: "Saved", message: "Hidden error message updated." });
    } catch (err) {
      addNotification({ type: "error", title: "Error", message: err.message || "Save failed." });
    } finally {
      setSaving(false);
    }
  };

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

  const vbActive = vbEnabled && vbPairs.some((p) => p.primary && p.eyes);
  const activeCount = [hideError, autoPrune, vbActive].filter(Boolean).length;

  return (
    <PageShell width="full" className="min-w-0">
      <div className="flex flex-col gap-5 max-w-5xl min-w-0">
        <header className="st-hero">
          <div className="st-hero-copy">
            <p className="st-eyebrow">Labs &amp; Experiments</p>
            <h1 data-reveal-title className="st-title">Optional capabilities in active testing</h1>
            <p className="st-sub">
              Optional behaviors that are still being refined. Each switch changes one specific path in the proxy and leaves the rest of the routing pipeline untouched.
            </p>
          </div>
          <div className="st-hero-side">
            <span className="st-chip is-accent"><span className="material-symbols-outlined">science</span>{activeCount} active</span>
            <span className="st-chip"><span className="material-symbols-outlined">toggle_on</span>3 features</span>
          </div>
        </header>

        <RevealCard><Card padding="md" className="exp-card flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-warning/10 text-warning shrink-0 mt-0.5">
              <span className="material-symbols-outlined text-[22px]">shield_lock</span>
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Hide Raw Errors
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-warning/10 text-warning border border-warning/30">
                    Experimental
                  </span>
                </span>
                <Toggle
                  checked={hideError}
                  disabled={loading || saving}
                  onChange={handleToggleHideError}
                />
              </div>
              <p className="text-sm text-text-muted mt-1.5 leading-relaxed">
                Masks upstream provider errors and stack traces before sending responses to API clients.
                When enabled, external clients receive the generic hidden-error body. Original
                diagnostics and stack traces remain safely stored in the <strong>Error &amp; Console Logs</strong> menu.
              </p>
              <div className="mt-2 rounded-lg border border-border bg-surface-2/50 px-3 py-2 min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-text-muted mb-1">Hidden error message</p>
                {!hiddenMsgEditing ? (
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <p className="text-xs font-mono text-text-main break-words min-w-0">
                      {hiddenMsg || DEFAULT_HIDDEN_MSG}
                      {!hiddenMsg && <span className="text-text-muted italic"> (default)</span>}
                    </p>
                    <button
                      type="button"
                      onClick={() => { setHiddenMsgDraft(hiddenMsg); setHiddenMsgEditing(true); }}
                      disabled={loading}
                      className="shrink-0 text-xs font-semibold px-2.5 py-1 rounded-lg border border-border bg-surface-2 text-text-main hover:border-primary hover:text-primary disabled:opacity-50 flex items-center gap-1"
                    >
                      <span className="material-symbols-outlined text-[14px]">edit</span>
                      Edit
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2 min-w-0">
                    <textarea
                      value={hiddenMsgDraft}
                      onChange={(e) => setHiddenMsgDraft(e.target.value)}
                      rows={3}
                      placeholder={DEFAULT_HIDDEN_MSG}
                      className="w-full p-2 rounded-lg border border-border bg-surface text-xs font-mono text-text-main focus:outline-none focus:border-primary/50 resize-y break-words"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleSaveHiddenMsg}
                        disabled={saving}
                        className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-primary/50 bg-primary/10 text-primary hover:bg-primary/20 disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => { setHiddenMsgEditing(false); setHiddenMsgDraft(hiddenMsg); }}
                        disabled={saving}
                        className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-border bg-surface-2 text-text-muted hover:text-text-main disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      {hiddenMsg && (
                        <button
                          type="button"
                          onClick={() => { setHiddenMsgDraft(""); handleSaveHiddenMsg(); }}
                          disabled={saving}
                          className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-border bg-surface-2 text-text-muted hover:text-danger hover:border-danger/40 disabled:opacity-50 ml-auto"
                        >
                          Reset to default
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </Card></RevealCard>

        <RevealCard><Card padding="md" className="exp-card flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-danger/10 text-danger shrink-0 mt-0.5">
              <span className="material-symbols-outlined text-[22px]">auto_delete</span>
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Auto Prune Dead Connections
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-danger/10 text-danger border border-danger/30">
                    Experimental
                  </span>
                </span>
                <Toggle
                  checked={autoPrune}
                  disabled={loading || saving}
                  onChange={handleToggleAutoPrune}
                />
              </div>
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
        </Card></RevealCard>

        <RevealCard><Card padding="md" className="exp-card flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-primary/10 text-primary shrink-0 mt-0.5">
              <span className="material-symbols-outlined text-[22px]">visibility</span>
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="text-sm font-semibold text-text-main flex items-center gap-2 flex-wrap">
                  Vision Bridge
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-primary/10 text-primary border border-primary/30">
                    Experimental
                  </span>
                  {vbActive && (
                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-success/10 text-success border border-success/30">
                      {vbPairs.filter((p) => p.primary && p.eyes).length} pair{vbPairs.filter((p) => p.primary && p.eyes).length === 1 ? "" : "s"}
                    </span>
                  )}
                </span>
                <Toggle
                  checked={vbEnabled}
                  disabled={loading || saving}
                  onChange={handleVbToggle}
                />
              </div>
              <p className="text-sm text-text-muted mt-1.5 leading-relaxed">
                Gives a text-only model eyes. Pair a <strong>primary</strong> model that cannot see
                images (e.g. <code className="font-mono text-xs">wm/auto</code>) with a
                vision-capable <strong>eyes</strong> model (e.g.{" "}
                <code className="font-mono text-xs">anthropic/claude-haiku-5.5</code>). When a
                request to the primary carries images, the eyes model describes each image in
                detail and the descriptions are injected into the conversation as plain text, the
                primary model still answers with its own personality and transport, it just never
                sees a pixel. The eyes call runs on every image request, so expect its cost and
                latency on top of the primary&apos;s.
              </p>
              <div className="mt-3 rounded-xl border border-border bg-surface-2/40 p-3 flex flex-col gap-2 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Pairings</p>
                  <button
                    type="button"
                    onClick={handleVbAddPair}
                    disabled={saving || loading}
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-dashed border-border text-text-main hover:border-primary hover:text-primary disabled:opacity-50"
                  >
                    + Add pair
                  </button>
                </div>
                {vbPairs.length === 0 && (
                  <p className="text-xs text-text-muted py-2 text-center border border-dashed border-border rounded-lg">
                    No model pairings are configured yet. Add a pair and choose both models to compare how they behave on the same prompt.
                  </p>
                )}
                {vbPairs.map((pair, index) => (
                  <div key={index} className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-end min-w-0">
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-text-muted mb-1">Primary, blind</p>
                      <button
                        type="button"
                        onClick={() => setVbPicker({ index, field: "primary" })}
                        title="Click to choose the primary model"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-surface text-sm font-mono text-left text-text-main hover:border-primary/50 truncate flex items-center justify-between gap-2 disabled:opacity-50"
                        disabled={saving || loading}
                      >
                        <span className={`truncate ${pair.primary ? "" : "text-text-muted italic"}`}>{pair.primary || "Choose model…"}</span>
                        <span className="material-symbols-outlined text-[16px] text-text-muted shrink-0">search</span>
                      </button>
                    </div>
                    <span className="hidden sm:flex items-center justify-center material-symbols-outlined text-text-muted text-[18px] pb-1 shrink-0">east</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-text-muted mb-1">Eyes, vision</p>
                      <button
                        type="button"
                        onClick={() => setVbPicker({ index, field: "eyes" })}
                        title="Click to choose the eyes model"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-surface text-sm font-mono text-left text-text-main hover:border-primary/50 truncate flex items-center justify-between gap-2 disabled:opacity-50"
                        disabled={saving || loading}
                      >
                        <span className={`truncate ${pair.eyes ? "" : "text-text-muted italic"}`}>{pair.eyes || "Choose model…"}</span>
                        <span className="material-symbols-outlined text-[16px] text-text-muted shrink-0">search</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleVbRemovePair(index)}
                      title="Remove this pair"
                      disabled={saving || loading}
                      className="shrink-0 h-9 w-9 rounded-lg border border-border bg-surface-2 text-text-muted hover:text-danger hover:border-danger/40 disabled:opacity-50 flex items-center justify-center self-end sm:self-auto"
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Card></RevealCard>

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
