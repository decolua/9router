"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { Card, Button, Input, Modal, Select, Toggle, ConfirmModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import {
  WENYAN_LOCALES,
  CAVEMAN_LEVELS,
  PONYTAIL_LEVELS,
} from "../endpoint/endpointConstants";

const EMPTY_PRESET = { name: "", system: "", pairs: [] };
const PROMPT_FIELD = "w-full rounded-lg border border-border bg-transparent p-2.5 text-sm focus:border-primary focus:outline-none";

const SAVE_ERROR = "Could not confirm the settings change. Please try again.";

function matchesSetting(expected, actual) {
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== "object" || typeof actual !== "object") return false;
  if (Array.isArray(expected) !== Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  return keys.length === Object.keys(actual).length &&
    keys.every(key => Object.hasOwn(actual, key) && matchesSetting(expected[key], actual[key]));
}

async function saveSettings(patch) {
  try {
    const response = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!response.ok) return false;
    const data = await response.json();
    if (!data || data.error || data.success === false || data.ok === false) return false;
    return Object.entries(patch).every(([key, value]) =>
      Object.hasOwn(data, key) && matchesSetting(value, data[key])
    );
  } catch {
    return false;
  }
}

function CustomPromptPresets({ settings, onChange }) {
  const { enabled, presets, active } = settings;
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const selected = presets.find(p => p.name === active);
  const editor = draft || EMPTY_PRESET;

  const closeEditor = () => {
    if (saving) return;
    setActionsOpen(false);
    setDraft(null);
    setError("");
  };

  const persist = async (patch) => {
    setSaving(true);
    setError("");
    try {
      if (!(await saveSettings(patch))) return setError(SAVE_ERROR);
      onChange({ ...settings, enabled: patch.customPromptEnabled ?? enabled, ...patch.customPromptConfig });
      if (patch.customPromptConfig) setDraft(null);
    } finally {
      setSaving(false);
    }
  };

  const saveConfig = (name, list) => persist({ customPromptConfig: { active: name, presets: list } });
  const edit = (changes) => {
    setError("");
    setDraft({ originalName: active, ...editor, ...changes });
  };
  const savePreset = (event) => {
    event.preventDefault();
    if (!draft || saving) return;
    const { originalName, system, pairs } = draft;
    const name = draft.name.trim();
    if (!name) return setError("Enter a preset name");
    if (presets.some(p => p.name !== originalName && p.name.toLowerCase() === name.toLowerCase())) {
      return setError("Preset names must be unique");
    }
    if (pairs.some(pair => !pair.user.trim() || !pair.assistant.trim())) {
      return setError("Complete both messages in each pair");
    }
    const preset = { name, system, pairs };
    saveConfig(name, originalName
      ? presets.map(p => p.name === originalName ? preset : p)
      : [...presets, preset]);
  };
  const movePair = (index, offset) => {
    const pairs = [...editor.pairs];
    const target = index + offset;
    [pairs[index], pairs[target]] = [pairs[target], pairs[index]];
    edit({ pairs });
  };

  return (
    <section className="pt-4 mt-4 border-t border-border space-y-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-medium">Custom prompt presets</p>
          <p className="text-sm text-text-muted">Add a system prompt and example conversations before the original messages.</p>
        </div>
        <Toggle checked={enabled} disabled={saving} onChange={value => persist({ customPromptEnabled: value })} />
      </div>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2">
          {selected ? (
            <>
              <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1">
                <label htmlFor="active-prompt-preset" className="shrink-0 text-sm text-text-muted">Active preset</label>
                <Select
                  id="active-prompt-preset"
                  data-i18n-skip="true"
                  className="min-w-0 flex-1"
                  selectClassName="truncate"
                  value={active}
                  options={presets.map(p => ({ value: p.name, label: p.name }))}
                  disabled={saving}
                  onChange={e => saveConfig(e.target.value, presets)}
                />
              </div>
              <Button size="sm" variant="secondary" icon="edit" disabled={saving}
                onClick={() => edit(selected)}>Edit</Button>
            </>
          ) : (
            <span className="text-sm text-text-muted">No presets yet</span>
          )}
          <Button size="sm" icon="add" disabled={saving} className="ml-auto"
            onClick={() => edit({ ...EMPTY_PRESET, originalName: "" })}>New preset</Button>
        </div>
      )}
      {!draft && error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {draft && createPortal(confirmDelete ? (
        <ConfirmModal isOpen title="Delete preset" confirmText="Delete" loading={saving}
          message="Delete this preset and all its message pairs? The first remaining preset will become active."
          onClose={() => { if (!saving) setConfirmDelete(false); }}
          onConfirm={async () => {
            const remaining = presets.filter(p => p.name !== active);
            await saveConfig(remaining[0]?.name || "", remaining);
            setConfirmDelete(false);
          }} />
      ) : (
        <Modal isOpen size="xl" title={draft.originalName ? "Edit preset" : "New preset"}
          onClose={closeEditor} closeOnOverlay={false}
          footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              {error && <p role="alert" className="w-full text-sm text-red-500">{error}</p>}
              {draft.originalName && (
                <div className="relative mr-auto"
                  onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setActionsOpen(false); }}
                  onKeyDown={e => {
                    if (e.key !== "Escape" || !actionsOpen) return;
                    e.stopPropagation();
                    setActionsOpen(false);
                    e.currentTarget.querySelector("button").focus();
                  }}>
                  <Button size="sm" variant="ghost" icon="more_horiz" disabled={saving}
                    aria-label="Actions" title="Actions" aria-expanded={actionsOpen}
                    onClick={e => { e.currentTarget.focus(); setActionsOpen(open => !open); }} />
                  {actionsOpen && (
                    <div className="lg-menu absolute bottom-full left-0 z-10 mb-2 min-w-44 rounded-xl p-1.5"
                      onMouseDown={e => e.preventDefault()}>
                      <Button fullWidth variant="ghost" className="justify-start" icon="content_copy"
                        onClick={() => {
                          setActionsOpen(false);
                          edit({ name: `${active} (2)`, originalName: "" });
                        }}>Duplicate</Button>
                      <Button fullWidth variant="ghost" className="justify-start text-red-500 hover:text-red-500" icon="delete"
                        onClick={() => { setActionsOpen(false); setConfirmDelete(true); }}>Delete preset</Button>
                    </div>
                  )}
                </div>
              )}
              <Button size="sm" variant="ghost" onClick={closeEditor} disabled={saving}>Cancel</Button>
              <Button type="submit" form="prompt-preset-form" size="sm" loading={saving}>
                {draft.originalName ? "Save" : "Save and activate"}
              </Button>
            </div>
          }>
          <form id="prompt-preset-form" onSubmit={savePreset}>
            <fieldset className="space-y-3 min-w-0" disabled={saving}>
              <Input label="Preset name" value={editor.name} required onChange={e => edit({ name: e.target.value })} />
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">System prompt (optional)</span>
                <textarea id="custom-prompt" rows={3} className={PROMPT_FIELD} value={editor.system}
                  placeholder="e.g. Prefer editing existing files over creating new ones."
                  onChange={e => edit({ system: e.target.value })} />
              </label>
              {editor.pairs.map((pair, index) => (
                <fieldset key={index} className="min-w-0 rounded-lg border border-border px-3 pb-2">
                  <div className="flex items-center justify-between py-1.5">
                    <span className="text-xs font-medium text-text-muted"><span>Pair</span> {index + 1}</span>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="xs" icon="arrow_upward" aria-label="Move up" title="Move up"
                        disabled={index === 0} onClick={() => movePair(index, -1)} />
                      <Button variant="ghost" size="xs" icon="arrow_downward" aria-label="Move down" title="Move down"
                        disabled={index === editor.pairs.length - 1} onClick={() => movePair(index, 1)} />
                      <Button variant="ghost" size="xs" icon="close" aria-label="Remove pair" title="Remove pair"
                        onClick={() => edit({ pairs: editor.pairs.filter((_, i) => i !== index) })} />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[["user", "User"], ["assistant", "Assistant"]].map(([field, label]) => (
                      <label key={field} className="space-y-1 text-sm font-medium">
                        <span>{label}</span>
                        <textarea className={`${PROMPT_FIELD} font-normal`} rows={3} value={pair[field]} required
                          onChange={e => edit({ pairs: editor.pairs.map((p, i) => i === index ? { ...p, [field]: e.target.value } : p) })} />
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              <Button size="sm" variant="secondary" icon="add"
                onClick={() => edit({ pairs: [...editor.pairs, { user: "", assistant: "" }] })}>Add pair</Button>
            </fieldset>
          </form>
          <p className="mt-3 text-xs text-text-muted">The active preset is sent to AI providers. Do not include secrets.</p>
        </Modal>
      ), document.body)}
    </section>
  );
}

export default function TokenSaverClient() {
  const [rtkEnabled, setRtkEnabledState] = useState(true);
  const [headroomEnabled, setHeadroomEnabled] = useState(false);
  const [headroomUrl, setHeadroomUrl] = useState("http://localhost:8787");
  const [headroomTimeoutMs, setHeadroomTimeoutMs] = useState(3000);
  const [headroomStatus, setHeadroomStatus] = useState({
    installed: false,
    running: false,
    python: null,
    loading: true,
  });
  const [showHeadroomInstallModal, setShowHeadroomInstallModal] =
    useState(false);
  const [headroomActionLoading, setHeadroomActionLoading] = useState(false);
  const [headroomActionError, setHeadroomActionError] = useState("");
  const [headroomExtras, setHeadroomExtras] = useState({
    version: null,
    extras: { code: false, ml: false },
    available: ["code", "ml"],
    loading: false,
  });
  const [pendingExtras, setPendingExtras] = useState([]);
  const [extrasActionLoading, setExtrasActionLoading] = useState(false);
  const [extrasActionError, setExtrasActionError] = useState("");
  const [removingExtra, setRemovingExtra] = useState(null);
  const [installLog, setInstallLog] = useState("");
  const [extrasConfirm, setExtrasConfirm] = useState(null);
  const [codeAware, setCodeAware] = useState(false);
  const [kompress, setKompress] = useState(true);
  const [restartingProxy, setRestartingProxy] = useState(false);
  const [extrasAwaitingRestart, setExtrasAwaitingRestart] = useState(false);
  const failedExtraWrites = useRef(new Set());
  const logPollRef = useRef(null);
  const [cavemanEnabled, setCavemanEnabled] = useState(false);
  const [cavemanLevel, setCavemanLevel] = useState("full");
  const [ponytailEnabled, setPonytailEnabled] = useState(false);
  const [ponytailLevel, setPonytailLevel] = useState("full");
  const [promptSettings, setPromptSettings] = useState(null);
  const [reaAllowEnabled, setReaAllowEnabled] = useState(false);
  const [pxpipeEnabled, setPxpipeEnabled] = useState(false);
  const [pxpipeMinChars, setPxpipeMinChars] = useState(25000);
  const [pxpipeStatus, setPxpipeStatus] = useState({
    installed: false,
    installing: false,
    running: false,
    version: null,
    loading: true,
  });
  const [pxpipeHealth, setPxpipeHealth] = useState(null);
  const [showPxpipeModal, setShowPxpipeModal] = useState(false);
  const [pxpipeActionLoading, setPxpipeActionLoading] = useState(false);
  const [pxpipeActionError, setPxpipeActionError] = useState("");
  const [locale, setLocale] = useState("en");

  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    setLocale(getCurrentLocale());
    return onLocaleChange(() => setLocale(getCurrentLocale()));
  }, []);

  const isWenyanLocale = WENYAN_LOCALES.includes(locale);
  const visibleCavemanLevels = isWenyanLocale
    ? CAVEMAN_LEVELS
    : CAVEMAN_LEVELS.filter((lvl) => !lvl.wenyan);

  const [failedSettings, setFailedSettings] = useState([]);
  const saves = useRef(new Map());
  const [pendingSettings, setPending] = useState({});
  const headroomRevision = useRef(0);
  const statusRequest = useRef(0);
  const edited = useRef(new Set());
  const patchSetting = useCallback(async (patch, apply) => {
    const [key] = Object.keys(patch);
    edited.current.add(key);
    const queue = saves.current;
    const previous = queue.get(key);
    const write = previous
      ? previous.then(() => queue.get(key) === write && saveSettings(patch))
      : saveSettings(patch);
    queue.set(key, write);
    setPending(current => ({ ...current, ...patch }));
    const confirmed = await write;
    if (queue.get(key) !== write) {
      // Keep the last confirmed choice without overwriting editable drafts.
      const isLevel = key === "cavemanLevel" || key === "ponytailLevel";
      if (confirmed && (typeof patch[key] === "boolean" || isLevel)) apply();
      return false;
    }
    queue.delete(key);
    if (key === "headroomCodeAware" || key === "headroomKompress") {
      if (confirmed) failedExtraWrites.current.delete(key);
      else failedExtraWrites.current.add(key);
    }
    setPending(current => {
      const remaining = { ...current };
      delete remaining[key];
      return remaining;
    });
    setFailedSettings(current => {
      const remaining = current.filter(item => item !== key);
      return confirmed ? remaining : [...remaining, key];
    });
    if (confirmed) apply();
    return confirmed;
  }, []);

  useEffect(() => () => {
    headroomRevision.current++;
  }, []);

  useEffect(() => {
    const current = CAVEMAN_LEVELS.find((lvl) => lvl.id === cavemanLevel);
    if (current?.wenyan && !isWenyanLocale) {
      patchSetting({ cavemanLevel: "ultra" }, () => setCavemanLevel("ultra"));
    }
  }, [isWenyanLocale, cavemanLevel, patchSetting]);

  const handleRtkEnabled = value => patchSetting({ rtkEnabled: value }, () => setRtkEnabledState(value));
  const handleCavemanEnabled = value => patchSetting({ cavemanEnabled: value }, () => setCavemanEnabled(value));

  const savedHeadroomUrl = useRef(headroomUrl);
  const savedHeadroomTimeoutMs = useRef(headroomTimeoutMs);

  const handleHeadroomEnabled = (value) => {
    patchSetting({ headroomEnabled: value }, () => setHeadroomEnabled(value));
  };

  const handleHeadroomUrlBlur = async () => {
    const next = headroomUrl.trim() || headroomStatus.defaultUrl || "http://localhost:8787";
    if (next === savedHeadroomUrl.current && !saves.current.has("headroomUrl") && !failedSettings.includes("headroomUrl")) {
      setHeadroomUrl(next);
      return;
    }
    headroomRevision.current++;
    if (await patchSetting({ headroomUrl: next }, () => {
      savedHeadroomUrl.current = next;
      setHeadroomUrl(current => current === headroomUrl ? next : current);
    })) refreshHeadroomStatus();
  };

  const refreshHeadroomStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    headroomRevision.current++;
    setHeadroomStatus((s) => ({ ...s, loading: true }));
    try {
      const res = await fetch("/api/headroom/status", {
        headers: { "Cache-Control": "no-store" },
      });
      const data = await res.json();
      if (!res.ok || data?.error || typeof data?.installed !== "boolean" || typeof data.running !== "boolean") {
        throw new Error("Invalid Headroom status");
      }
      if (request !== statusRequest.current) return;
      setHeadroomStatus({ ...data, loading: false });
      if (data.approvalRequired || !data.installed) {
        setHeadroomExtras({
          version: null,
          extras: { code: false, ml: false },
          available: ["code", "ml"],
          loading: false,
        });
        setPendingExtras([]);
        return;
      }
      try {
        const er = await fetch("/api/headroom/extras", {
          headers: { "Cache-Control": "no-store" },
        });
        if (!er.ok) throw new Error("extras status failed");
        const ed = await er.json();
        if (request !== statusRequest.current) return;
        setHeadroomExtras((s) => ({
          ...s,
          version: ed.version ?? null,
          extras: ed.extras || { code: false, ml: false },
          available: ed.available || ["code", "ml"],
          loading: false,
        }));
        setPendingExtras([]);
      } catch {
        if (request !== statusRequest.current) return;
        setHeadroomExtras({
          version: null,
          extras: { code: false, ml: false },
          available: ["code", "ml"],
          loading: false,
        });
        setPendingExtras([]);
      }
    } catch {
      if (request !== statusRequest.current) return;
      setHeadroomStatus((s) => ({ ...s, running: null, canStart: false, managedPid: null, loading: false }));
    }
  }, []);

  const approveHeadroom = async () => {
    if (headroomActionLoading || !headroomStatus.local || !headroomStatus.url || headroomStatus.loading) return;
    setHeadroomActionError("");
    setHeadroomActionLoading(true);
    try {
      const res = await fetch("/api/headroom/status", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approve: true, url: headroomStatus.url }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Could not confirm approval.");
      await refreshHeadroomStatus();
    } catch (error) {
      setHeadroomActionError(error.message);
    } finally {
      setHeadroomActionLoading(false);
    }
  };

  const handleHeadroomStart = useCallback(async () => {
    const revision = ++headroomRevision.current;
    const extrasPending = saves.current.has("headroomCodeAware") || saves.current.has("headroomKompress");
    setHeadroomActionError("");
    setHeadroomActionLoading(true);
    try {
      const res = await fetch("/api/headroom/start", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to start proxy");
      if (!extrasPending && revision === headroomRevision.current && !data?.error) setExtrasAwaitingRestart(false);
      await refreshHeadroomStatus();
    } catch (e) {
      setHeadroomActionError(e.message);
    } finally {
      setHeadroomActionLoading(false);
    }
  }, [refreshHeadroomStatus]);

  const handleHeadroomStop = useCallback(async () => {
    headroomRevision.current++;
    setHeadroomActionLoading(true);
    try {
      setHeadroomActionError("");
      const result = await fetch("/api/headroom/stop", { method: "POST" });
      const data = await result.json();
      if (!result.ok || !data.stopped) throw new Error(data.error || "Could not confirm that Headroom stopped.");
      await refreshHeadroomStatus();
    } catch (error) {
      setHeadroomActionError(error.message);
    } finally {
      setHeadroomActionLoading(false);
    }
  }, [refreshHeadroomStatus]);

  const togglePendingExtra = (extra) => {
    setPendingExtras((cur) =>
      cur.includes(extra) ? cur.filter((e) => e !== extra) : [...cur, extra]
    );
  };

  // Poll the install log tail while a pip install/uninstall is running.
  const startLogPolling = useCallback(() => {
    setInstallLog("");
    if (logPollRef.current) clearInterval(logPollRef.current);
    const tick = async () => {
      try {
        const r = await fetch("/api/headroom/extras?log=1", {
          headers: { "Cache-Control": "no-store" },
        });
        const d = await r.json().catch(() => ({}));
        if (typeof d.log === "string") setInstallLog(d.log);
      } catch { /* ignore transient poll errors */ }
    };
    tick();
    logPollRef.current = setInterval(tick, 1500);
  }, []);

  const stopLogPolling = useCallback(() => {
    if (logPollRef.current) {
      clearInterval(logPollRef.current);
      logPollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopLogPolling(), [stopLogPolling]);

  const installExtrasConfirmed = useCallback(async () => {
    if (pendingExtras.length === 0) return;
    setExtrasActionLoading(true);
    setExtrasActionError("");
    startLogPolling();
    try {
      const res = await fetch("/api/headroom/extras", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extras: pendingExtras }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Install failed");
      setHeadroomExtras((s) => ({
        ...s,
        version: data.version ?? s.version,
        extras: data.extras || s.extras,
      }));
      setPendingExtras([]);
    } catch (e) {
      setExtrasActionError(e.message);
    } finally {
      stopLogPolling();
      setExtrasActionLoading(false);
    }
  }, [pendingExtras, startLogPolling, stopLogPolling]);

  const removeExtraConfirmed = useCallback(async (extra) => {
    setRemovingExtra(extra);
    setExtrasActionError("");
    startLogPolling();
    try {
      const res = await fetch("/api/headroom/extras", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extras: [extra] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Remove failed");
      setHeadroomExtras((s) => ({
        ...s,
        version: data.version ?? s.version,
        extras: data.extras || s.extras,
      }));
    } catch (e) {
      setExtrasActionError(e.message);
    } finally {
      stopLogPolling();
      setRemovingExtra(null);
    }
  }, [startLogPolling, stopLogPolling]);

  const handleInstallExtras = useCallback(() => {
    if (pendingExtras.length === 0) return;
    // Warn about the heavy ~1GB torch download before installing [ml].
    if (pendingExtras.includes("ml")) {
      setExtrasConfirm({
        title: `${translate("Install")} [ml]`,
        message: "[ml] downloads ~1 GB (torch + huggingface-hub). Continue?",
        confirmText: "Install",
        variant: "primary",
        onConfirm: installExtrasConfirmed,
      });
      return;
    }
    installExtrasConfirmed();
  }, [pendingExtras, installExtrasConfirmed]);

  const handleRemoveExtra = useCallback((extra) => {
    setExtrasConfirm({
      title: `${translate("Remove")} [${extra}]`,
      message: `${translate("Remove")} [${extra}] ${translate("and its packages?")}`,
      confirmText: "Remove",
      variant: "danger",
      onConfirm: () => removeExtraConfirmed(extra),
    });
  }, [removeExtraConfirmed]);

  // Toggle an extra's active state (persist setting), then restart the proxy so
  // the new --code-aware / --disable-kompress flags take effect.
  const toggleExtraActive = useCallback(async (extra, value) => {
    setExtrasActionError("");
    const revision = ++headroomRevision.current;
    const key = extra === "code" ? "headroomCodeAware" : "headroomKompress";
    if (!(await patchSetting({ [key]: value }, () => {
      setExtrasAwaitingRestart(true);
      if (extra === "code") setCodeAware(value);
      else setKompress(value);
    }))) return;
    const otherWrite = saves.current.get(extra === "code" ? "headroomKompress" : "headroomCodeAware");
    if (otherWrite && !(await otherWrite)) return;
    if (failedExtraWrites.current.size || revision !== headroomRevision.current || headroomActionLoading || headroomStatus.loading ||
        !headroomStatus.running || headroomStatus.localUrl !== true || !headroomStatus.managedPid ||
        saves.current.has("headroomUrl") || failedSettings.includes("headroomUrl") ||
        headroomUrl !== savedHeadroomUrl.current) return;
    setRestartingProxy(true);
    try {
      const res = await fetch("/api/headroom/restart", { method: "POST" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        if (res.status === 409 && data?.code === "NOT_RUNNING") {
          await refreshHeadroomStatus();
        }
        return setExtrasActionError("Settings saved, but Headroom could not be restarted.");
      }
      setExtrasAwaitingRestart(false);
      await refreshHeadroomStatus();
    } catch {
      setExtrasActionError("Settings saved, but the Headroom restart could not be confirmed.");
    } finally {
      setRestartingProxy(false);
    }
  }, [headroomStatus, headroomActionLoading, headroomUrl, failedSettings, refreshHeadroomStatus, patchSetting]);

  const handleCavemanLevel = (level) => {
    patchSetting({ cavemanLevel: level }, () => setCavemanLevel(level));
  };

  const handlePonytailEnabled = (value) => {
    patchSetting({ ponytailEnabled: value }, () => setPonytailEnabled(value));
  };

  const handlePonytailLevel = (level) => {
    patchSetting({ ponytailLevel: level }, () => setPonytailLevel(level));
  };

  const handleReaAllowEnabled = (value) => {
    patchSetting({ reaAllowEnabled: value }, () => setReaAllowEnabled(value));
  };

  const refreshPxpipeStatus = useCallback(async () => {
    setPxpipeStatus((s) => ({ ...s, loading: true }));
    try {
      const res = await fetch("/api/pxpipe/status", {
        headers: { "Cache-Control": "no-store" },
      });
      const data = await res.json();
      if (!res.ok || data?.error || typeof data?.installed !== "boolean" || typeof data.running !== "boolean") {
        throw new Error("Invalid PXPIPE status");
      }
      setPxpipeStatus({ ...data, loading: false });
      if (!edited.current.has("pxpipeMinChars") && typeof data.minChars === "number") setPxpipeMinChars(data.minChars);
      return data;
    } catch {
      setPxpipeStatus({ installed: false, installing: false, running: false, version: null, loading: false });
      return null;
    }
  }, []);

  const runPxpipeHealth = useCallback(async () => {
    try {
      const res = await fetch("/api/pxpipe/health", { method: "POST" });
      const data = await res.json();
      if (!res.ok || typeof data?.healthy !== "boolean" || !Array.isArray(data.checks) || (data.healthy && data.error)) {
        throw new Error("Invalid PXPIPE health response");
      }
      setPxpipeHealth(data);
      return data.healthy;
    } catch (e) {
      setPxpipeHealth({ healthy: false, checks: [], error: e.message });
      return false;
    }
  }, []);

  const pxpipeAction = useCallback(
    async (endpoint) => {
      setPxpipeActionError("");
      setPxpipeActionLoading(true);
      setPxpipeHealth(null);
      try {
        const res = await fetch(`/api/pxpipe/${endpoint}`, { method: "POST" });
        const data = await res.json();
        const installing = endpoint === "install";
        const stopping = endpoint === "stop";
        const confirmed = installing
          ? data?.installed === true && data.health?.healthy === true && !data.health.error
          : data?.running === !stopping && (stopping || data.installed === true);
        if (!res.ok || data?.error || !confirmed) throw new Error(`PXPIPE ${endpoint} not confirmed`);
        const status = await refreshPxpipeStatus();
        if (!status || (stopping ? status.running : !status.installed || !status.running || !(await runPxpipeHealth()))) {
          throw new Error(`PXPIPE ${endpoint} could not be verified`);
        }
      } catch (e) {
        await refreshPxpipeStatus();
        setPxpipeActionError(e instanceof SyntaxError ? `Invalid PXPIPE ${endpoint} response` : e.message);
      } finally {
        setPxpipeActionLoading(false);
      }
    },
    [refreshPxpipeStatus, runPxpipeHealth]
  );

  const handlePxpipeEnabled = (value) => {
    patchSetting({ pxpipeEnabled: value }, () => setPxpipeEnabled(value));
  };

  const handlePxpipeMinCharsBlur = () => {
    const next = Math.max(0, Number(pxpipeMinChars) || 25000);
    patchSetting({ pxpipeMinChars: next }, () => setPxpipeMinChars(current => current === pxpipeMinChars ? next : current));
  };

  const handleHeadroomTimeoutBlur = () => {
    const raw = Math.round(Number(headroomTimeoutMs));
    const next = Number.isFinite(raw) && raw > 0 ? raw : 3000;
    if (next === savedHeadroomTimeoutMs.current && !saves.current.has("headroomTimeoutMs") && !failedSettings.includes("headroomTimeoutMs")) {
      setHeadroomTimeoutMs(next);
      return;
    }
    patchSetting({ headroomTimeoutMs: next }, () => {
      savedHeadroomTimeoutMs.current = next;
      setHeadroomTimeoutMs(current => current === headroomTimeoutMs ? next : current);
    });
  };

  useEffect(() => {
    let cancelled = false;
    const loadSettings = async () => {
      try {
        const res = await fetch("/api/settings");
        if (res.ok) {
          const data = await res.json();
          if (cancelled) return;
          const untouched = key => !edited.current.has(key);
          if (untouched("rtkEnabled")) setRtkEnabledState(data.rtkEnabled !== false);
          if (untouched("headroomEnabled")) setHeadroomEnabled(!!data.headroomEnabled);
          if (untouched("headroomUrl")) {
            savedHeadroomUrl.current = data.headroomUrl || "http://localhost:8787";
            setHeadroomUrl(savedHeadroomUrl.current);
          }
          if (untouched("headroomTimeoutMs") && typeof data.headroomTimeoutMs === "number") {
            savedHeadroomTimeoutMs.current = data.headroomTimeoutMs;
            setHeadroomTimeoutMs(data.headroomTimeoutMs);
          }
          if (untouched("headroomCodeAware")) setCodeAware(data.headroomCodeAware === true);
          if (untouched("headroomKompress")) setKompress(data.headroomKompress !== false);
          if (untouched("cavemanEnabled")) setCavemanEnabled(!!data.cavemanEnabled);
          if (untouched("cavemanLevel")) setCavemanLevel(data.cavemanLevel || "full");
          if (untouched("ponytailEnabled")) setPonytailEnabled(!!data.ponytailEnabled);
          if (untouched("ponytailLevel")) setPonytailLevel(data.ponytailLevel || "full");
          setPromptSettings({ enabled: !!data.customPromptEnabled, ...data.customPromptConfig });
          if (untouched("reaAllowEnabled")) setReaAllowEnabled(!!data.reaAllowEnabled);
          if (untouched("pxpipeEnabled")) setPxpipeEnabled(!!data.pxpipeEnabled);
          if (untouched("pxpipeMinChars") && typeof data.pxpipeMinChars === "number") setPxpipeMinChars(data.pxpipeMinChars);
          refreshHeadroomStatus();
          // PRD: run the PXPIPE health check automatically when the page opens
          refreshPxpipeStatus().then(runPxpipeHealth);
        }
      } catch {}
    };
    loadSettings();
    return () => { cancelled = true; };
  }, [refreshHeadroomStatus, refreshPxpipeStatus, runPxpipeHealth]);

  const headroomRunning = !!headroomStatus.running;
  const headroomStatusLabel = headroomStatus.loading
    ? "Checking…"
    : headroomStatus.approvalRequired ? "Approval required"
    : headroomStatus.running === null
      ? "Status unavailable"
      : headroomRunning
        ? "Running"
        : headroomStatus.localUrl !== false && !headroomStatus.installed
          ? "Not installed"
          : headroomStatus.localUrl !== false
            ? "Stopped"
            : "External";
  const headroomLocalUrl = headroomStatus.localUrl !== false;
  const headroomCanStart = !!headroomStatus.canStart;
  const headroomManaged =
    headroomLocalUrl && !!headroomStatus.managedPid;

  const pxpipeHealthy = !pxpipeActionError && !pxpipeActionLoading && !pxpipeStatus.loading &&
    pxpipeStatus.installed === true && pxpipeStatus.running === true && pxpipeHealth?.healthy === true;
  const pxpipeStatusLabel = pxpipeStatus.loading
    ? "Checking…"
    : pxpipeStatus.installing
      ? "Installing…"
      : !pxpipeStatus.installed
        ? "Not installed"
        : pxpipeHealthy
          ? "Healthy"
          : pxpipeStatus.running
            ? "Running"
            : "Stopped";
  const pxpipeChipClass =
    pxpipeHealthy
      ? "bg-success/15 text-success"
      : "bg-warning/15 text-warning";

  return (
    <div className="space-y-6 p-6">
      <Card id="rtk">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">
              bolt
            </span>
            Token Saver
          </h2>
        </div>
        {failedSettings.length > 0 && <p role="alert" className="text-sm text-error">{SAVE_ERROR}</p>}
        <div className="flex items-center justify-between pt-2 pb-4 border-b border-border gap-4">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Compress tool output{" "}
              <a
                href="https://github.com/rtk-ai/rtk"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (RTK)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              git/grep/ls/tree/logs → 60-90% fewer input tokens
            </p>
          </div>
          <Toggle
            checked={pendingSettings.rtkEnabled ?? rtkEnabled}
            onChange={handleRtkEnabled}
          />
        </div>
        <div className="flex items-center justify-between py-4 gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3 flex-wrap">
              <p className="font-medium">
                Compress context{" "}
                <a
                  href="https://github.com/chopratejas/headroom"
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-normal text-primary underline hover:opacity-80"
                >
                  (Headroom)
                </a>
              </p>
              <span
                className={`text-xs px-2 py-0.5 rounded ${headroomRunning ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`}
              >
                {headroomStatusLabel}
              </span>
              <button
                type="button"
                onClick={() => setShowHeadroomInstallModal(true)}
                className="text-xs text-primary underline hover:opacity-80"
              >
                {headroomRunning ? "Manage" : "Setup"}
              </button>
            </div>
            <p className="text-sm text-text-muted mt-1">
              Compress prompts via /v1/compress before routing to the model
            </p>
          </div>
          <Toggle
            checked={pendingSettings.headroomEnabled ?? headroomEnabled}
            disabled={!headroomEnabled && !!headroomStatus.approvalRequired}
            onChange={handleHeadroomEnabled}
          />
        </div>
        {extrasActionError && (
          <p role="alert" className="text-xs text-error mt-1">{extrasActionError}</p>
        )}
        {extrasAwaitingRestart && !restartingProxy && !extrasActionError &&
          pendingSettings.headroomCodeAware === undefined && pendingSettings.headroomKompress === undefined && (
            <p role="alert" className="text-xs text-warning mt-1">
              Saved Headroom options have not been applied. Start or restart Headroom to apply them.
            </p>
          )}
        {headroomStatus.local && headroomStatus.installed && (
          <div className="mb-3 ml-1 pl-3 pb-4 border-l-2 border-border">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-text-muted">
                Compression extras
                {headroomExtras.version ? ` · v${headroomExtras.version}` : ""}:
              </span>
              {headroomExtras.available.map((extra) => {
                const installed = !!headroomExtras.extras[extra];
                const pending = pendingExtras.includes(extra);
                const extraTitle =
                  extra === "code"
                    ? "tree-sitter AST compression for code responses"
                    : "Kompress-v2 HF model for prose/agentic traces (~+1GB)";

                if (installed) {
                  const active = extra === "code"
                    ? pendingSettings.headroomCodeAware ?? codeAware
                    : pendingSettings.headroomKompress ?? kompress;
                  return (
                    <div
                      key={extra}
                      className="flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-success/40 bg-success/5 text-text-main"
                      title={extraTitle}
                    >
                      <Toggle
                        size="sm"
                        checked={active}
                        disabled={restartingProxy}
                        onChange={() => toggleExtraActive(extra, !active)}
                      />
                      <span className="font-medium">[{extra}]</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveExtra(extra)}
                        disabled={removingExtra === extra}
                        className="ml-1 text-error underline hover:opacity-80 disabled:opacity-50"
                        title={`${translate("Uninstall")} [${extra}]`}
                      >
                        {removingExtra === extra ? "Uninstalling…" : "Uninstall"}
                      </button>
                    </div>
                  );
                }

                return (
                  <label
                    key={extra}
                    className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded border cursor-pointer transition-colors ${
                      pending
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border text-text-muted hover:bg-surface-2"
                    }`}
                    title={extraTitle}
                  >
                    <input
                      type="checkbox"
                      className="w-3 h-3"
                      checked={pending}
                      onChange={() => togglePendingExtra(extra)}
                    />
                    <span className="font-medium">[{extra}]</span>
                    <span className="opacity-70">not installed</span>
                  </label>
                );
              })}
              {pendingExtras.length > 0 && (
                <button
                  onClick={handleInstallExtras}
                  disabled={extrasActionLoading}
                  className="text-xs px-2.5 py-1 rounded bg-primary text-white hover:opacity-90 disabled:opacity-50"
                >
                  {extrasActionLoading
                    ? "Installing…"
                    : `${translate("Install")} [proxy,${pendingExtras.join(",")}]`}
                </button>
              )}
            </div>
            {restartingProxy && (
              <p className="text-xs text-text-muted mt-1">Restarting proxy…</p>
            )}
            {(extrasActionLoading || removingExtra) && installLog && (
              <pre className="mt-2 max-h-32 overflow-auto rounded bg-surface-2 p-2 text-[10px] leading-tight text-text-muted whitespace-pre-wrap">
                {installLog}
              </pre>
            )}
            <p className="text-xs text-text-muted mt-1">
              Installing adds the package; use <code>on</code>/<code>off</code>{" "}
              to activate it (restarts the proxy). Default install is{" "}
              <code>[proxy]</code> only (SmartCrusher for JSON). Adding{" "}
              <code>[code]</code> enables AST compression
              (Python/JS/TS/Go/Rust/Java/C/C++/Perl). Adding <code>[ml]</code>{" "}
              enables the Kompress-v2 HF model for prose/agentic traces but
              adds ~1 GB (torch + huggingface-hub).
            </p>
          </div>
        )}
        <div className="flex items-center justify-between pt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Compress LLM output{" "}
              <a
                href="https://github.com/JuliusBrussee/caveman"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (Caveman)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Terse-style system prompt → ~65% fewer output tokens (up to 87%)
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {cavemanEnabled && (
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1.5">
                  {visibleCavemanLevels.map((lvl) => (
                    <button
                      key={lvl.id}
                      type="button"
                      aria-pressed={cavemanLevel === lvl.id}
                      onClick={() => handleCavemanLevel(lvl.id)}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                        cavemanLevel === lvl.id
                          ? "bg-primary/10 text-primary border-primary/40"
                          : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                      }`}
                      title={lvl.desc}
                    >
                      {lvl.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-primary">
                  {
                    CAVEMAN_LEVELS.find((lvl) => lvl.id === cavemanLevel)
                      ?.desc
                  }
                </p>
              </div>
            )}
            <Toggle
              checked={pendingSettings.cavemanEnabled ?? cavemanEnabled}
              onChange={handleCavemanEnabled}
            />
          </div>
        </div>
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              Lazy senior dev{" "}
              <a
                href="https://github.com/DietrichGebert/ponytail"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (Ponytail)
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Bias the model toward minimal code: YAGNI, reuse stdlib,
              deletion over addition
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {ponytailEnabled && (
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1.5">
                  {PONYTAIL_LEVELS.map((lvl) => (
                    <button
                      key={lvl.id}
                      type="button"
                      aria-pressed={ponytailLevel === lvl.id}
                      onClick={() => handlePonytailLevel(lvl.id)}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                        ponytailLevel === lvl.id
                          ? "bg-primary/10 text-primary border-primary/40"
                          : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                      }`}
                      title={lvl.desc}
                    >
                      {lvl.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-primary">
                  {
                    PONYTAIL_LEVELS.find((lvl) => lvl.id === ponytailLevel)
                      ?.desc
                  }
                </p>
              </div>
            )}
            <Toggle
              checked={pendingSettings.ponytailEnabled ?? ponytailEnabled}
              onChange={handlePonytailEnabled}
            />
          </div>
        </div>
        {promptSettings && (
          <CustomPromptPresets settings={promptSettings} onChange={setPromptSettings} />
        )}
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              REA allow{" "}
              <a
                href="https://github.com/morluto/rea"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                morluto/rea
              </a>
            </p>
            <p className="text-sm text-text-muted">
              Replaces the built-in security-policy paragraphs with REA
              reverse-engineering guidance and injects it into requests that
              carry none
            </p>
          </div>
          <Toggle
            checked={pendingSettings.reaAllowEnabled ?? reaAllowEnabled}
            onChange={handleReaAllowEnabled}
          />
        </div>
        {/* PXPIPE hidden from UI — experimental, not exposed to users yet */}
        {false && (
        <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3 flex-wrap">
              <p className="font-medium">
                Compress prompts as images{" "}
                <a
                  href="https://github.com/teamchong/pxpipe"
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-normal text-primary underline hover:opacity-80"
                >
                  (PXPIPE)
                </a>
              </p>
              <span className={`text-xs px-2 py-0.5 rounded ${pxpipeChipClass}`}>
                {pxpipeStatusLabel}
              </span>
              <button
                type="button"
                onClick={() => setShowPxpipeModal(true)}
                className="text-xs text-primary underline hover:opacity-80"
              >
                {pxpipeStatus.installed ? "Manage" : "Setup"}
              </button>
              <a
                href="/dashboard/pxpipe"
                className="text-xs text-primary underline hover:opacity-80"
              >
                Dashboard
              </a>
            </div>
            <p className="text-sm text-text-muted mt-1">
              Transforms large textual context into optimized images before
              sending to the LLM. Ideal for huge prompts, tool outputs and long
              conversations.
            </p>
          </div>
          <Toggle
            checked={pendingSettings.pxpipeEnabled ?? pxpipeEnabled}
            disabled={!pxpipeStatus.installed}
            onChange={handlePxpipeEnabled}
          />
        </div>
        )}
      </Card>

      <Modal
        isOpen={showHeadroomInstallModal}
        title={headroomRunning ? "Headroom" : "Setup Headroom"}
        onClose={() => setShowHeadroomInstallModal(false)}
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between text-sm">
            <span>Status</span>
            <span
              className={headroomRunning ? "text-success" : "text-warning"}
            >
              {headroomStatusLabel}
            </span>
          </div>
          {headroomStatus.local && headroomRunning && (
            <a
              href="/api/headroom/proxy/dashboard"
              target="_blank"
              rel="noreferrer"
              className="w-full rounded border border-border px-4 py-2 text-center text-sm hover:bg-surface-2"
            >
              Open Headroom Dashboard
            </a>
          )}
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Proxy URL</p>
            <Input
              value={headroomUrl}
              disabled={!headroomStatus.local || headroomActionLoading}
              onChange={(e) => { headroomRevision.current++; edited.current.add("headroomUrl"); setHeadroomUrl(e.target.value); }}
              onBlur={handleHeadroomUrlBlur}
              placeholder="http://localhost:8787"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Use a local proxy for Start/Stop, or an external Docker sidecar
              like http://headroom:8787.
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Timeout (ms)</p>
            <Input
              value={String(headroomTimeoutMs)}
              onChange={(e) => { edited.current.add("headroomTimeoutMs"); setHeadroomTimeoutMs(e.target.value); }}
              onBlur={handleHeadroomTimeoutBlur}
              placeholder="3000"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Request timeout in milliseconds. Defaults to 3000 ms.
            </p>
          </div>
          {headroomStatus.approvalRequired ? (
            <div className="flex flex-col gap-2">
              <p className="break-all text-sm text-warning">Prompts will be sent to {headroomStatus.url || "the configured URL"} for compression. Approve only a service you trust.</p>
              {headroomStatus.local && headroomStatus.url && <Button fullWidth onClick={approveHeadroom}
                disabled={headroomActionLoading || headroomStatus.loading || saves.current.has("headroomUrl") || failedSettings.includes("headroomUrl") || headroomUrl.trim().replace(/\/+$/, "") !== headroomStatus.url}>
                Approve this URL
              </Button>}
            </div>
          ) : !headroomStatus.local ? (
            <p className="text-sm text-text-muted">Manage Headroom on the computer running 9Router.</p>
          ) : headroomStatus.running === null ? (
            <p className="text-sm text-warning">Check the status again before managing Headroom.</p>
          ) : headroomManaged ? (
            <Button
              onClick={handleHeadroomStop}
              variant="ghost"
              fullWidth
              disabled={headroomActionLoading}
            >
              {headroomActionLoading ? "Stopping…" : "Stop Headroom"}
            </Button>
          ) : headroomRunning ? (
            <p className="text-sm text-success">
              Headroom proxy is reachable. You can enable the token saver.
            </p>
          ) : headroomCanStart ? (
            <Button
              onClick={handleHeadroomStart}
              fullWidth
              disabled={headroomActionLoading}
            >
              {headroomActionLoading ? "Starting…" : "Start Headroom"}
            </Button>
          ) : !headroomLocalUrl ? (
            <p className="text-sm text-warning">
              Start Headroom separately at the configured URL, then recheck.
            </p>
          ) : !headroomStatus.python ? (
            <p className="text-sm text-warning">
              Python ≥ 3.10 required for local managed mode. Install Python
              first, or use an external proxy URL.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium">Install then click Start:</p>
              <div className="flex items-center gap-2">
                <pre className="flex-1 rounded bg-black/5 dark:bg-white/5 p-2 text-xs font-mono overflow-x-auto">
                  {`pip install "headroom-ai[proxy]"`}
                </pre>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    copy(`pip install "headroom-ai[proxy]"`)
                  }
                >
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
              <p className="text-sm text-text-muted">
                If pip reports an externally managed Python environment, install with{" "}
                <code>{`pipx install "headroom-ai[proxy]"`}</code>.
              </p>
            </div>
          )}
          {failedSettings.some(key => key === "headroomUrl" || key === "headroomTimeoutMs") && (
            <p role="alert" className="text-sm text-warning">{SAVE_ERROR}</p>
          )}
          {headroomActionError && (
            <p className="text-sm text-warning">{headroomActionError}</p>
          )}
          <div className="flex gap-2">
            <Button
              onClick={() => refreshHeadroomStatus()}
              variant="ghost"
              fullWidth
            >
              Recheck
            </Button>
            <Button
              onClick={() => setShowHeadroomInstallModal(false)}
              fullWidth
            >
              Done
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={false}
        title={pxpipeStatus.installed ? "PXPIPE" : "Setup PXPIPE"}
        onClose={() => setShowPxpipeModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">
            Compress prompts using multimodal encoding. Runs in-process — no
            extra server or environment variables required.
          </p>
          <div className="flex items-center justify-between text-sm">
            <span>Status</span>
            <span className={pxpipeHealthy ? "text-success" : "text-warning"}>
              {pxpipeStatusLabel}
              {pxpipeStatus.version ? ` · v${pxpipeStatus.version}` : ""}
            </span>
          </div>
          {pxpipeHealth?.checks?.length > 0 && (
            <div className="flex flex-col gap-1 rounded border border-border p-3">
              <p className="text-sm font-medium mb-1">Health check</p>
              {pxpipeHealth.checks.map((check) => (
                <div key={check.id} className="flex items-center justify-between text-xs">
                  <span className={check.ok ? "text-success" : "text-warning"}>
                    {check.ok ? "●" : "○"} {check.label}
                  </span>
                  {check.detail && (
                    <span className="text-text-muted font-mono truncate max-w-[50%]">{check.detail}</span>
                  )}
                </div>
              ))}
              {pxpipeHealth.error && (
                <p className="text-xs text-warning mt-1">{pxpipeHealth.error}</p>
              )}
            </div>
          )}
          {!pxpipeStatus.installed ? (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-warning">PXPIPE is not installed.</p>
              <Button
                onClick={() => pxpipeAction("install")}
                fullWidth
                disabled={pxpipeActionLoading || pxpipeStatus.installing}
              >
                {pxpipeActionLoading || pxpipeStatus.installing ? "Installing…" : "Install"}
              </Button>
              <p className="text-xs text-text-muted">
                Installs the npm package <code className="font-mono">pxpipe-proxy</code> into
                the 9Router data directory. May take a few minutes.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {pxpipeStatus.running ? (
                <>
                  <Button onClick={() => pxpipeAction("restart")} variant="ghost" disabled={pxpipeActionLoading}>
                    Restart
                  </Button>
                  <Button onClick={() => pxpipeAction("stop")} variant="ghost" disabled={pxpipeActionLoading}>
                    Stop
                  </Button>
                </>
              ) : (
                <Button onClick={() => pxpipeAction("start")} disabled={pxpipeActionLoading}>
                  {pxpipeActionLoading ? "Starting…" : "Start"}
                </Button>
              )}
              <Button onClick={() => pxpipeAction("install")} variant="ghost" disabled={pxpipeActionLoading}>
                Repair
              </Button>
              <a
                href="/dashboard/pxpipe#logs"
                className="col-span-2 rounded border border-border px-4 py-2 text-center text-sm hover:bg-surface-2"
              >
                Open Logs
              </a>
            </div>
          )}
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium">Minimum prompt size (chars)</p>
            <Input
              value={String(pxpipeMinChars)}
              onChange={(e) => setPxpipeMinChars(e.target.value)}
              onBlur={handlePxpipeMinCharsBlur}
              placeholder="25000"
              className="font-mono text-sm"
            />
            <p className="text-xs text-text-muted">
              Requests smaller than this bypass PXPIPE and are sent as-is.
            </p>
          </div>
          {pxpipeActionError && (
            <p className="text-sm text-warning">{pxpipeActionError}</p>
          )}
          <div className="flex gap-2">
            <Button
              onClick={() => refreshPxpipeStatus().then(runPxpipeHealth)}
              variant="ghost"
              fullWidth
            >
              Recheck
            </Button>
            <Button onClick={() => setShowPxpipeModal(false)} fullWidth>
              Done
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={!!extrasConfirm}
        onClose={() => setExtrasConfirm(null)}
        onConfirm={() => {
          const fn = extrasConfirm?.onConfirm;
          setExtrasConfirm(null);
          fn?.();
        }}
        title={extrasConfirm?.title}
        message={extrasConfirm?.message}
        confirmText={extrasConfirm?.confirmText}
        variant={extrasConfirm?.variant}
      />
    </div>
  );
}
