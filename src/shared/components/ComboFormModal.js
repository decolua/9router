"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import Modal from "./Modal";
import Input from "./Input";
import Button from "./Button";
import ModelSelectModal from "./ModelSelectModal";
import { translate } from "@/i18n/runtime";
import ComboPresetsModal from "./ComboPresetsModal";
import ComboShareModal from "./ComboShareModal";
import { getProviderByAlias } from "@/shared/constants/providers";
import { sortComboModels } from "@/shared/utils/modelPriority";

const VALID_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;
const PROBE_BATCH = 12;

const HEALTH_STYLE = {
  alive: { dot: "bg-green-500", text: "text-green-600", label: "Alive" },
  dead: { dot: "bg-red-500", text: "text-red-500", label: "Dead" },
  error: { dot: "bg-amber-500", text: "text-amber-600", label: "Error" },
  unprobed: { dot: "bg-sky-400/70", text: "text-text-muted", label: "Resolves" },
};

const providerOf = (model) => {
  const i = model.indexOf("/");
  return i === -1 ? "" : model.slice(0, i);
};

function HealthBadge({ health }) {
  if (!health) return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-black/10 dark:bg-white/10" title="Not checked" />;
  const s = HEALTH_STYLE[health.state] || HEALTH_STYLE.error;
  const tip = [s.label, health.latencyMs ? `${health.latencyMs} ms` : null, health.reason].filter(Boolean).join(" — ");
  return <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.dot}`} title={tip} />;
}

// Inline editable model item
function ModelItem({ index, model, health, testing, isFirst, isLast, reorderDisabled, onEdit, onTest, onMoveUp, onMoveDown, onRemove }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(model);
  // Reordering keeps this row's identity but swaps in a different model, so the
  // buffer has to follow the prop; a stale one would commit the previous model's
  // name into this position and duplicate it.
  useEffect(() => {
    setDraft(model);
  }, [model]);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== model && onEdit(trimmed) !== false) setEditing(false);
    else {
      setDraft(model);
      setEditing(false);
    }
  };
  const handleKeyDown = (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") { setDraft(model); setEditing(false); }
  };
  const upOff = isFirst || reorderDisabled;
  const downOff = isLast || reorderDisabled;
  const dead = health?.state === "dead";
  return (
    <div className={`group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 transition-colors ${dead ? "bg-red-500/[0.06] hover:bg-red-500/10" : "bg-black/[0.02] hover:bg-black/[0.04] dark:bg-white/[0.02] dark:hover:bg-white/[0.04]"}`}>
      <span className="text-[10px] font-medium text-text-muted w-6 text-right shrink-0">{index + 1}</span>
      <HealthBadge health={health} />
      {editing ? (
        <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 rounded border border-brand-500/40 bg-white px-1.5 py-0.5 font-mono text-xs text-text-main outline-none dark:bg-black/20" />
      ) : (
        <div className={`min-w-0 flex-1 cursor-text truncate rounded px-1.5 py-0.5 font-mono text-xs hover:bg-black/5 dark:hover:bg-white/5 ${dead ? "text-red-500 line-through decoration-red-500/40" : "text-text-main"}`}
          onClick={() => setEditing(true)} title={health?.reason ? `${model}\n${health.reason}` : "Click to edit"}>{model}</div>
      )}
      {testing ? (
        <span className="flex shrink-0 items-center gap-1 text-[10px] text-text-muted">
          <span className="h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" />
          testing
        </span>
      ) : health?.state === "alive" ? (
        <span className="shrink-0 text-[10px] font-medium tabular-nums text-green-600"
          title={health.latencyMs ? `First token in ${health.latencyMs} ms` : "Responsive"}>
          OK{health.latencyMs ? ` ${health.latencyMs}ms` : ""}
        </span>
      ) : (health?.state === "error" || health?.state === "dead") && health?.reason ? (
        // The provider's own words, not a paraphrase: that is what tells a dead
        // model apart from a rate limit or a bad key.
        <span className={`max-w-[45%] shrink-0 truncate text-[10px] ${health.state === "dead" ? "text-red-500" : "text-amber-600"}`}
          title={`${model}\n${health.reason}`}>
          {health.reason}
        </span>
      ) : null}
      <div className="flex shrink-0 items-center gap-0.5">
        <button onClick={onTest} disabled={testing}
          className={`p-0.5 rounded ${testing ? "text-text-muted/30" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title="Probe this model only: OK + latency, or the provider's own error">
          <span className="material-symbols-outlined text-[12px]">network_ping</span>
        </button>
        <button onClick={(e) => onMoveUp(e)} disabled={upOff}
          className={`p-0.5 rounded ${upOff ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title={reorderDisabled ? "Clear filters to reorder" : "Move up (Shift+Click to top)"}>
          <span className="material-symbols-outlined text-[12px]">arrow_upward</span>
        </button>
        <button onClick={(e) => onMoveDown(e)} disabled={downOff}
          className={`p-0.5 rounded ${downOff ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title={reorderDisabled ? "Clear filters to reorder" : "Move down (Shift+Click to bottom)"}>
          <span className="material-symbols-outlined text-[12px]">arrow_downward</span>
        </button>
      </div>
      <button onClick={onRemove} className="p-0.5 hover:bg-red-500/10 rounded text-text-muted hover:text-red-500 transition-all" title="Remove">
        <span className="material-symbols-outlined text-[12px]">close</span>
      </button>
    </div>
  );
}

const chip = (active) => `inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors ${active
  ? "border-primary/50 bg-primary/10 text-primary"
  : "border-black/10 dark:border-white/10 text-text-muted hover:text-text-main hover:border-black/20 dark:hover:border-white/20"}`;

// Reusable Combo create/edit modal. forcePrefix auto-prepends to name.
export default function ComboFormModal({ isOpen, combo, onClose, onSave, activeProviders, kindFilter = null, forcePrefix = "", title, initialModels = [] }) {
  // Strip prefix when editing existing combo so user only edits suffix
  const initialName = combo?.name
    ? (forcePrefix && combo.name.startsWith(forcePrefix) ? combo.name.slice(forcePrefix.length) : combo.name)
    : "";
  const [name, setName] = useState(initialName);
  const [models, setModels] = useState(combo?.models || initialModels || []);
  const [showModelSelect, setShowModelSelect] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [modelAliases, setModelAliases] = useState({});

  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [healthFilter, setHealthFilter] = useState("");
  const [health, setHealth] = useState({}); // model -> { state, reason, latencyMs }
  const [testingRows, setTestingRows] = useState(() => new Set()); // models whose own probe is in flight
  const [probe, setProbe] = useState(null); // { done, total, live } while running
  const [sortNote, setSortNote] = useState(null); // summary of the last Sort
  const probeCancel = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    fetch("/api/models/alias").then((r) => r.ok ? r.json() : null).then((d) => d && setModelAliases(d.aliases || {})).catch(() => {});
  }, [isOpen]);

  // Free static check on open: flags entries whose provider is gone or unconnected
  // without spending tokens. The live probe is an explicit action.
  useEffect(() => {
    if (isOpen && models.length) runProbe(models, false);
    return () => { probeCancel.current = true; };
  }, [isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const runProbe = async (list, live) => {
    probeCancel.current = false;
    setProbe({ done: 0, total: list.length, live });
    try {
      for (let i = 0; i < list.length; i += PROBE_BATCH) {
        if (probeCancel.current) break;
        const batch = list.slice(i, i + PROBE_BATCH);
        const res = await fetch("/api/combos/probe-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ models: batch, quick: !live }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        setHealth((prev) => {
          const next = { ...prev };
          for (const r of data.results || []) {
            // A quick pass must not erase a live verdict already on screen.
            if (!live && r.state === "unprobed" && prev[r.model] && prev[r.model].state !== "dead") continue;
            next[r.model] = r;
          }
          return next;
        });
        setProbe((p) => p && { ...p, done: Math.min(p.total, i + batch.length) });
      }
    } catch (e) {
      console.log("combo probe failed:", e);
    } finally {
      setProbe(null);
    }
  };

  // One row, one verdict: same endpoint as the batch probe but without the
  // progress bookkeeping, so a single click never touches the other rows.
  const testModel = async (model) => {
    const mark = (on) => setTestingRows((prev) => {
      const next = new Set(prev);
      if (on) next.add(model); else next.delete(model);
      return next;
    });
    mark(true);
    try {
      const res = await fetch("/api/combos/probe-models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: [model] }),
      });
      const data = await res.json().catch(() => ({}));
      const r = data?.results?.[0];
      setHealth((prev) => ({
        ...prev,
        [model]: r || { model, state: "error", reason: data?.error || `HTTP ${res.status}` },
      }));
    } catch (e) {
      setHealth((prev) => ({ ...prev, [model]: { model, state: "error", reason: e?.message || String(e) } }));
    } finally {
      mark(false);
    }
  };

  const providerStats = useMemo(() => {
    const connected = new Set((activeProviders || []).map((c) => c.provider));
    const map = new Map();
    for (const m of models) {
      const p = providerOf(m);
      if (!map.has(p)) {
        const info = p ? getProviderByAlias(p) : null;
        map.set(p, {
          prefix: p,
          label: p ? (info?.name ? `${info.name} (${p})` : p) : "No prefix",
          connected: !p || connected.has(info?.id || p) || connected.has(p),
          count: 0,
        });
      }
      map.get(p).count += 1;
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [models, activeProviders]);

  const healthCounts = useMemo(() => {
    const c = { alive: 0, dead: 0, error: 0, unprobed: 0, unchecked: 0 };
    for (const m of models) c[health[m]?.state || "unchecked"] = (c[health[m]?.state || "unchecked"] || 0) + 1;
    return c;
  }, [models, health]);

  const deadModels = useMemo(() => models.filter((m) => health[m]?.state === "dead"), [models, health]);

  const q = query.trim().toLowerCase();
  const filtering = !!(q || providerFilter || healthFilter);
  const visible = useMemo(() => models
    .map((model, index) => ({ model, index }))
    .filter(({ model }) => {
      if (q && !model.toLowerCase().includes(q)) return false;
      if (providerFilter && providerOf(model) !== (providerFilter === "__none" ? "" : providerFilter)) return false;
      if (healthFilter && (health[model]?.state || "unchecked") !== healthFilter) return false;
      return true;
    }), [models, q, providerFilter, healthFilter, health]);

  const clearFilters = () => { setQuery(""); setProviderFilter(""); setHealthFilter(""); };

  const validateName = (value) => {
    if (!value.trim()) { setNameError("Name is required"); return false; }
    const full = forcePrefix + value;
    if (!VALID_NAME_REGEX.test(full)) { setNameError("Only letters, numbers, -, _ and . allowed"); return false; }
    setNameError("");
    return true;
  };

  const handleNameChange = (e) => {
    let value = e.target.value;
    // If user types prefix manually, strip it (we always prepend)
    if (forcePrefix && value.startsWith(forcePrefix)) value = value.slice(forcePrefix.length);
    setName(value);
    if (value) validateName(value); else setNameError("");
  };

  const handleAddModel = (model) => {
    if (!models.includes(model.value)) setModels([...models, model.value]);
  };
  const handleDeselectModel = (model) => {
    setModels(models.filter((m) => m !== model.value));
  };
  const handleRemoveModel = (i) => setModels(models.filter((_, idx) => idx !== i));
  const handleMoveUp = (i, e) => {
    if (i === 0) return;
    const a = [...models];
    if (e?.shiftKey) {
      const [item] = a.splice(i, 1);
      a.unshift(item);
    } else {
      [a[i - 1], a[i]] = [a[i], a[i - 1]];
    }
    setModels(a);
  };
  const handleMoveDown = (i, e) => {
    if (i === models.length - 1) return;
    const a = [...models];
    if (e?.shiftKey) {
      const [item] = a.splice(i, 1);
      a.push(item);
    } else {
      [a[i], a[i + 1]] = [a[i + 1], a[i]];
    }
    setModels(a);
  };
  const removeDead = () => {
    const dead = new Set(deadModels);
    setModels(models.filter((m) => !dead.has(m)));
    setHealth((prev) => Object.fromEntries(Object.entries(prev).filter(([m]) => !dead.has(m))));
    if (healthFilter === "dead") setHealthFilter("");
  };

  // Sort is the post-test cleanup the operator asked for: dead entries leave the
  // list, everything that survived is ordered Alive -> Resolves -> Untested ->
  // Error, and inside each bucket the strongest model family comes first.
  // This rewrites routing priority, so it is an explicit click and never runs on
  // its own.
  const sortByHealth = () => {
    const dead = new Set(deadModels);
    const survivors = models.filter((m) => !dead.has(m));
    const ordered = sortComboModels(survivors, health);
    const moved = ordered.filter((m, i) => survivors[i] !== m).length;
    setModels(ordered);
    setHealth((prev) => Object.fromEntries(Object.entries(prev).filter(([m]) => !dead.has(m))));
    if (healthFilter === "dead") setHealthFilter("");
    const counts = { alive: 0, unprobed: 0, unchecked: 0, error: 0 };
    for (const m of ordered) {
      const s = health[m]?.state || "unchecked";
      if (s in counts) counts[s] += 1;
    }
    setSortNote(
      `Sorted ${ordered.length}: alive ${counts.alive} · resolves ${counts.unprobed} · `
      + `untested ${counts.unchecked} · error ${counts.error}`
      + (dead.size ? ` · removed dead ${dead.size}` : "")
      + (moved ? ` · ${moved} moved` : " · order unchanged"),
    );
  };
  const removeVisible = () => {
    const drop = new Set(visible.map((v) => v.index));
    setModels(models.filter((_, i) => !drop.has(i)));
    clearFilters();
  };
  const applyPreset = (list, mode) => {
    const next = mode === "append" ? [...models, ...list.filter((m) => !models.includes(m))] : [...list];
    setModels(next);
    clearFilters();
    const fresh = next.filter((m) => !health[m]);
    if (fresh.length) runProbe(fresh, false);
  };

  const handleSave = async () => {
    if (!validateName(name)) return;
    setSaving(true);
    await onSave({ name: forcePrefix + name.trim(), models });
    setSaving(false);
  };

  const isEdit = !!combo;
  const probing = !!probe;

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} size="max" title={title || (isEdit ? "Edit Combo" : "Create Combo")}
        bodyClassName="p-4 sm:p-6 flex-1 flex flex-col min-h-0 overflow-hidden">
        <div className="flex flex-col gap-3 flex-1 min-h-0">
          <div className="shrink-0">
            {forcePrefix ? (
              <>
                <label className="text-sm font-medium mb-1 block">Combo Name</label>
                <div className="flex items-stretch">
                  <span className="inline-flex items-center px-2 rounded-l border border-r-0 border-black/10 dark:border-white/10 bg-black/[0.04] dark:bg-white/[0.04] text-text-muted font-mono text-sm">{forcePrefix}</span>
                  <input value={name} onChange={handleNameChange} placeholder="my-combo"
                    className="flex-1 min-w-0 rounded-r border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 px-2 py-1.5 font-mono text-sm outline-none focus:border-primary" />
                </div>
                {nameError && <p className="text-[11px] text-red-500 mt-0.5">{nameError}</p>}
              </>
            ) : (
              <Input label="Combo Name" value={name} onChange={handleNameChange} placeholder="my-combo" error={nameError} />
            )}
            <p className="text-[10px] text-text-muted mt-0.5">
              {forcePrefix ? `${translate("Auto-prefixed with")} "${forcePrefix}". ` : ""}{translate("Only letters, numbers, -, _ and . allowed")}
            </p>
          </div>

          <div className="flex-1 flex flex-col min-h-0">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <label className="text-sm font-medium">
                Models <span className="text-text-muted font-normal">({filtering ? `${visible.length} of ${models.length}` : models.length})</span>
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button size="sm" variant="secondary" icon="bookmarks" onClick={() => setShowPresets(true)}>Presets</Button>
                {probing ? (
                  <Button size="sm" variant="secondary" icon="stop_circle" onClick={() => { probeCancel.current = true; }}>
                    {probe.live ? "Probing" : "Checking"} {probe.done}/{probe.total}
                  </Button>
                ) : (
                  <>
                    <Button size="sm" variant="secondary" icon="rule" disabled={!models.length} onClick={() => runProbe(models, false)}
                      title="Check every provider resolves and has an active connection (no tokens spent)">Check</Button>
                    <Button size="sm" variant="secondary" icon="network_ping" disabled={!models.length}
                      onClick={() => runProbe(filtering ? visible.map((v) => v.model) : models, true)}
                      title="Send a tiny live request to each model (spends a few tokens each)">
                      Probe {filtering ? "shown" : "all"}
                    </Button>
                  </>
                )}
                <Button size="sm" variant="secondary" icon="sort" disabled={!models.length || probing}
                  onClick={sortByHealth}
                  title="Order by health then model strength: Alive first, then Resolves, Untested, Error last. Dead entries are removed. Live verdicts drive the order, so run Check or Probe first.">
                  Sort
                </Button>
                <Button size="sm" variant={deadModels.length ? "danger" : "secondary"} icon="delete_sweep"
                  disabled={!deadModels.length || probing} onClick={removeDead}
                  title="Remove models that cannot route or that the provider says do not exist. Errors (auth, rate limit, timeout) are kept.">
                  Remove dead{deadModels.length ? ` (${deadModels.length})` : ""}
                </Button>
                <Button size="sm" variant="secondary" icon="share" disabled={!models.length} onClick={() => setShowShareModal(true)}
                  title="Share / export models for Discord/Telegram">
                  Share
                </Button>
              </div>
            </div>

            {models.length > 0 && (
              <div className="mb-2 flex shrink-0 flex-col gap-1.5 rounded-lg border border-black/5 dark:border-white/5 bg-black/[0.015] dark:bg-white/[0.02] p-2">
                <div className="flex flex-col gap-1.5 sm:flex-row">
                  <div className="relative min-w-0 flex-1">
                    <span className="material-symbols-outlined pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-[14px] text-text-muted">search</span>
                    <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter models"
                      className="w-full rounded border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 py-1 pl-6 pr-6 font-mono text-xs outline-none focus:border-primary" />
                    {query && (
                      <button onClick={() => setQuery("")} className="absolute right-1 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main">
                        <span className="material-symbols-outlined text-[14px]">close</span>
                      </button>
                    )}
                  </div>
                  <select value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)}
                    className="min-w-0 rounded border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 px-1.5 py-1 text-xs outline-none focus:border-primary sm:w-64">
                    <option value="">All providers ({providerStats.length})</option>
                    {providerStats.map((p) => (
                      <option key={p.prefix || "__none"} value={p.prefix || "__none"}>
                        {p.connected ? "●" : "○"} {p.label} — {p.count}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {[
                    ["", "All", models.length],
                    ["alive", "Alive", healthCounts.alive],
                    ["unprobed", "Resolves", healthCounts.unprobed],
                    ["error", "Error", healthCounts.error],
                    ["dead", "Dead", healthCounts.dead],
                    ["unchecked", "Unchecked", healthCounts.unchecked],
                  ].filter(([k, , n]) => k === "" || n > 0 || healthFilter === k).map(([k, label, n]) => (
                    <button key={k || "all"} className={chip(healthFilter === k)} onClick={() => setHealthFilter(k)}>
                      {k && HEALTH_STYLE[k] && <span className={`h-1.5 w-1.5 rounded-full ${HEALTH_STYLE[k].dot}`} />}
                      {label} <span className="tabular-nums opacity-70">{n}</span>
                    </button>
                  ))}
                  {filtering && (
                    <>
                      <button className="ml-auto text-[11px] text-text-muted hover:text-primary" onClick={clearFilters}>Clear filters</button>
                      {visible.length > 0 && (
                        <button className="text-[11px] text-text-muted hover:text-red-500" onClick={removeVisible}
                          title="Remove every model currently shown">Remove shown ({visible.length})</button>
                      )}
                    </>
                  )}
                </div>
                {sortNote && (
                  <p className="text-[10px] text-text-muted" title="Result of the last Sort">{sortNote}</p>
                )}
              </div>
            )}

            {models.length === 0 ? (
              <div className="text-center py-8 border border-dashed border-black/10 dark:border-white/10 rounded-lg bg-black/[0.01] dark:bg-white/[0.01] flex-1 flex flex-col items-center justify-center">
                <span className="material-symbols-outlined text-text-muted text-xl mb-1">layers</span>
                <p className="text-xs text-text-muted">No models added yet</p>
              </div>
            ) : visible.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-center py-4 text-xs text-text-muted">No models match the filters</div>
            ) : (
              <div className="flex flex-1 min-h-0 min-w-0 flex-col gap-1 overflow-y-auto custom-scrollbar pr-1">
                {visible.map(({ model, index }) => (
                  <ModelItem key={index} index={index} model={model} health={health[model]}
                    testing={testingRows.has(model)}
                    isFirst={index === 0} isLast={index === models.length - 1}
                    reorderDisabled={filtering}
                    onEdit={(v) => {
                      if (models.some((m, i) => i !== index && m === v)) return false;
                      const a = [...models];
                      a[index] = v;
                      setModels(a);
                      runProbe([v], false);
                      return true;
                    }}
                    onTest={() => testModel(model)}
                    onMoveUp={(e) => handleMoveUp(index, e)}
                    onMoveDown={(e) => handleMoveDown(index, e)}
                    onRemove={() => handleRemoveModel(index)} />
                ))}
              </div>
            )}
            <button onClick={() => setShowModelSelect(true)}
              className="w-full mt-2 py-2 border border-dashed border-black/10 dark:border-white/10 rounded-lg text-xs text-primary font-medium hover:text-primary hover:border-brand-500/50 transition-colors flex items-center justify-center gap-1 shrink-0">
              <span className="material-symbols-outlined text-[16px]">add</span>
              Add Model
            </button>
          </div>

          <div className="flex flex-col gap-2 pt-1 sm:flex-row shrink-0">
            <Button onClick={onClose} variant="ghost" fullWidth size="sm">Cancel</Button>
            <Button onClick={handleSave} fullWidth size="sm" disabled={!name.trim() || !!nameError || saving}>
              {saving ? "Saving..." : isEdit ? "Save" : "Create"}
            </Button>
          </div>
        </div>
      </Modal>

      {showModelSelect && (
        <ModelSelectModal isOpen={showModelSelect} onClose={() => setShowModelSelect(false)}
          onSelect={handleAddModel} onDeselect={handleDeselectModel}
          onSelectBatch={(items) => {
            const vals = items.map((m) => m?.value || m?.name || m).filter(Boolean);
            setModels((prev) => [...new Set([...prev, ...vals])]);
          }}
          onDeselectBatch={(items) => {
            const vals = new Set(items.map((m) => m?.value || m?.name || m).filter(Boolean));
            setModels((prev) => prev.filter((m) => !vals.has(m)));
          }}
          activeProviders={activeProviders} modelAliases={modelAliases}
          title="Add Model to Combo" kindFilter={kindFilter}
          addedModelValues={models} closeOnSelect={false} />
      )}

      {showPresets && (
        <ComboPresetsModal isOpen={showPresets} onClose={() => setShowPresets(false)}
          currentModels={models} defaultName={forcePrefix + name}
          onApply={applyPreset} />
      )}

      {showShareModal && (
        <ComboShareModal isOpen={showShareModal} onClose={() => setShowShareModal(false)}
          name={forcePrefix + name || "Combo"}
          models={models} health={health} activeProviders={activeProviders} />
      )}
    </>
  );
}
