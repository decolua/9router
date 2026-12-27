"use client";

import { useState, useEffect, useCallback } from "react";
import { Toggle, PageShell, ModelSelectModal } from "@/shared/components";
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

  const disabled = loading || saving;

  return (
    <PageShell width="full" className="min-w-0">
      <div className="ex-root">
        <header className="st-hero">
          <div className="st-hero-copy">
            <h1 data-reveal-title className="st-title">Experiments</h1>
            <p className="st-sub">Turn optional proxy features on or off.</p>
          </div>
          <div className="st-hero-side">
          </div>
        </header>

        <section className="ex-card">
          <div className="ex-head">
            <span className="material-symbols-outlined ex-icon">shield_lock</span>
            <div className="ex-head-copy">
              <h2>Hide raw errors</h2>
            </div>
            <Toggle checked={hideError} disabled={disabled} onChange={handleToggleHideError} />
          </div>
          <div className="ex-body">
            <p className="ex-desc">
              Hides upstream errors and stack traces from API clients.
              Clients get a short generic message instead. The full error text and stack traces
              stay in <strong>Logs</strong>.
            </p>
            <div className="ex-box">
              <div className="ex-box-head">
                <span>Hidden error message</span>
                {!hiddenMsgEditing ? (
                  <button
                    type="button"
                    className="ex-btn"
                    onClick={() => { setHiddenMsgDraft(hiddenMsg); setHiddenMsgEditing(true); }}
                    disabled={loading}
                  >
                    <span className="material-symbols-outlined">edit</span>Edit
                  </button>
                ) : null}
              </div>
              {!hiddenMsgEditing ? (
                <p className="ex-mono">
                  {hiddenMsg || DEFAULT_HIDDEN_MSG}
                  {!hiddenMsg && <span className="ex-hint"> (default)</span>}
                </p>
              ) : (
                <div className="ex-stack">
                  <textarea
                    value={hiddenMsgDraft}
                    onChange={(e) => setHiddenMsgDraft(e.target.value)}
                    rows={3}
                    placeholder={DEFAULT_HIDDEN_MSG}
                    className="ex-textarea"
                  />
                  <div className="ex-actions">
                    <button type="button" className="ex-btn is-primary" onClick={handleSaveHiddenMsg} disabled={saving}>Save</button>
                    <button type="button" className="ex-btn" onClick={() => { setHiddenMsgEditing(false); setHiddenMsgDraft(hiddenMsg); }} disabled={saving}>Cancel</button>
                    {hiddenMsg && (
                      <button type="button" className="ex-btn is-right" onClick={() => { setHiddenMsgDraft(""); handleSaveHiddenMsg(); }} disabled={saving}>Reset to default</button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="ex-card">
          <div className="ex-head">
            <span className="material-symbols-outlined ex-icon">auto_delete</span>
            <div className="ex-head-copy">
              <h2>Remove dead connections</h2>
            </div>
            <Toggle checked={autoPrune} disabled={disabled} onChange={handleToggleAutoPrune} />
          </div>
          <div className="ex-body">
            <p className="ex-desc">
              Deletes provider connections that clearly cannot work: failed test status, 401/402/403,
              or an error saying the token or quota is gone. Timeouts, rate limits and network errors
              are kept. Runs every 6 hours when enabled.
            </p>
            <button type="button" className="ex-btn" onClick={handleRunPrune} disabled={pruning || loading}>
              <span className="material-symbols-outlined">play_arrow</span>{pruning ? "Pruning…" : "Run now"}
            </button>
          </div>
        </section>

        <section className="ex-card">
          <div className="ex-head">
            <span className="material-symbols-outlined ex-icon">visibility</span>
            <div className="ex-head-copy">
              <h2>Vision for text models</h2>
              {vbActive && <span className="ex-tag is-on">{vbPairs.filter((p) => p.primary && p.eyes).length} pair{vbPairs.filter((p) => p.primary && p.eyes).length === 1 ? "" : "s"}</span>}
            </div>
            <Toggle checked={vbEnabled} disabled={disabled} onChange={handleVbToggle} />
          </div>
          <div className="ex-body">
            <p className="ex-desc">
              Pair a <strong>primary</strong> model that cannot read images with a vision-capable <strong>eyes</strong> model.
              When a request to the primary includes images, the eyes model describes them and the descriptions
              are added to the conversation as text. The extra call adds its own cost and latency.
            </p>
            <div className="ex-box">
              <div className="ex-box-head">
                <span>Model pairs</span>
                <button type="button" className="ex-btn" onClick={handleVbAddPair} disabled={disabled}>
                  <span className="material-symbols-outlined">add</span>Add pair
                </button>
              </div>
              {vbPairs.length === 0 && (
                <p className="ex-empty">No pairs yet</p>
              )}
              {vbPairs.map((pair, index) => (
                <div key={index} className="ex-pair">
                  <div className="ex-pair-field">
                    <label>Text-only model</label>
                    <button
                      type="button"
                      className="ex-pick"
                      onClick={() => setVbPicker({ index, field: "primary" })}
                      disabled={disabled}
                    >
                      <span className={pair.primary ? "" : "ex-hint"}>{pair.primary || "Choose model…"}</span>
                      <span className="material-symbols-outlined">search</span>
                    </button>
                  </div>
                  <span className="material-symbols-outlined ex-arrow">east</span>
                  <div className="ex-pair-field">
                    <label>Vision model</label>
                    <button
                      type="button"
                      className="ex-pick"
                      onClick={() => setVbPicker({ index, field: "eyes" })}
                      disabled={disabled}
                    >
                      <span className={pair.eyes ? "" : "ex-hint"}>{pair.eyes || "Choose model…"}</span>
                      <span className="material-symbols-outlined">search</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    className="ex-icon-btn"
                    onClick={() => handleVbRemovePair(index)}
                    title="Remove pair"
                    disabled={disabled}
                  >
                    <span className="material-symbols-outlined">delete</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>

        {vbPicker && (
          <ModelSelectModal
            isOpen
            onClose={() => setVbPicker(null)}
            onSelect={(modelObj) => {
              handleVbPairChange(vbPicker.index, vbPicker.field, modelObj?.value || "");
              setVbPicker(null);
            }}
            modelAliases={modelAliases}
            title={vbPicker.field === "primary" ? "Choose text-only model" : "Choose vision model"}
          />
        )}
      </div>
    </PageShell>
  );
}
