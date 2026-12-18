"use client";

import { useState, useEffect, useRef } from "react";
import Modal from "./Modal";
import Button from "./Button";

const EXPORT_VERSION = 1;

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const stamp = () => new Date().toISOString().slice(0, 10);
const safeFile = (s) => String(s).replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 60) || "preset";

function PresetRow({ preset, canApply, busy, onApply, onAppend, onRename, onDuplicate, onDelete, onExport }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(preset.name);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setDraft(preset.name), [preset.name]);

  const commit = () => {
    const v = draft.trim();
    setEditing(false);
    if (v && v !== preset.name) onRename(v);
    else setDraft(preset.name);
  };

  const iconBtn = "p-1 rounded text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-40";
  return (
    <div className="rounded-md border border-black/5 dark:border-white/5 bg-black/[0.015] dark:bg-white/[0.02]">
      <div className="flex min-w-0 items-center gap-2 px-2 py-1.5">
        <button className={iconBtn} onClick={() => setExpanded(!expanded)} title={expanded ? "Hide models" : "Show models"}>
          <span className="material-symbols-outlined text-[14px]">{expanded ? "expand_less" : "expand_more"}</span>
        </button>
        {editing ? (
          <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
            onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { setDraft(preset.name); setEditing(false); } }}
            className="min-w-0 flex-1 rounded border border-primary/40 bg-white px-1.5 py-0.5 text-xs outline-none dark:bg-black/20" />
        ) : (
          <div className="min-w-0 flex-1 truncate text-xs font-medium text-text-main cursor-text" onDoubleClick={() => setEditing(true)} title="Double-click to rename">
            {preset.name}
          </div>
        )}
        <span className="shrink-0 text-[10px] text-text-muted">{preset.models.length} models</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {canApply && (
            <>
              <button className={iconBtn} disabled={busy} onClick={onApply} title="Replace combo models with this preset">
                <span className="material-symbols-outlined text-[14px]">download</span>
              </button>
              <button className={iconBtn} disabled={busy} onClick={onAppend} title="Append missing preset models to combo">
                <span className="material-symbols-outlined text-[14px]">playlist_add</span>
              </button>
            </>
          )}
          <button className={iconBtn} disabled={busy} onClick={() => setEditing(true)} title="Rename">
            <span className="material-symbols-outlined text-[14px]">edit</span>
          </button>
          <button className={iconBtn} disabled={busy} onClick={onDuplicate} title="Duplicate">
            <span className="material-symbols-outlined text-[14px]">content_copy</span>
          </button>
          <button className={iconBtn} disabled={busy} onClick={onExport} title="Export this preset (JSON)">
            <span className="material-symbols-outlined text-[14px]">ios_share</span>
          </button>
          <button className="p-1 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 disabled:opacity-40" disabled={busy} onClick={onDelete} title="Delete">
            <span className="material-symbols-outlined text-[14px]">delete</span>
          </button>
        </div>
      </div>
      {expanded && (
        <div className="border-t border-black/5 dark:border-white/5 px-3 py-1.5 max-h-40 overflow-y-auto">
          {preset.models.length === 0
            ? <p className="text-[11px] text-text-muted">Empty</p>
            : preset.models.map((m) => <div key={m} className="truncate font-mono text-[11px] text-text-muted">{m}</div>)}
        </div>
      )}
    </div>
  );
}

// Model-list presets: save / apply / rename / duplicate / delete / export / import.
// onApply(models, mode) is optional; without it the modal is a pure manager.
export default function ComboPresetsModal({ isOpen, onClose, currentModels = null, defaultName = "", onApply }) {
  const [presets, setPresets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState(defaultName);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState(null); // { kind: "ok"|"err", text }
  const [pendingDelete, setPendingDelete] = useState(null);
  const fileRef = useRef(null);

  const say = (kind, text) => setNotice({ kind, text });

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/combos/user-presets");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load presets");
      setPresets(data.presets || []);
    } catch (e) {
      say("err", e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (isOpen) load(); }, [isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const call = async (fn, okText) => {
    setBusy(true);
    try {
      await fn();
      if (okText) say("ok", okText);
      await load();
    } catch (e) {
      say("err", e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const jsonFetch = async (url, init) => {
    const res = await fetch(url, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };

  const canSave = Array.isArray(currentModels);
  const saveCurrent = () => {
    const name = newName.trim();
    if (!name) return say("err", "Preset name is required");
    const clash = presets.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (clash) {
      return call(() => jsonFetch(`/api/combos/user-presets/${clash.id}`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: currentModels }),
      }), `Updated "${clash.name}" (${currentModels.length} models)`);
    }
    return call(() => jsonFetch("/api/combos/user-presets", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, models: currentModels }),
    }), `Saved "${name}" (${currentModels.length} models)`);
  };

  const exportAll = () => {
    downloadJson(`9router-combo-presets-${stamp()}.json`, {
      version: EXPORT_VERSION, exportedAt: new Date().toISOString(),
      presets: presets.map(({ name, models, description }) => ({ name, models, description })),
    });
  };

  const exportOne = (p) => {
    downloadJson(`9router-preset-${safeFile(p.name)}-${stamp()}.json`, {
      version: EXPORT_VERSION, exportedAt: new Date().toISOString(),
      presets: [{ name: p.name, models: p.models, description: p.description }],
    });
  };

  const importFile = async (file) => {
    if (!file) return;
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      return say("err", "File is not valid JSON");
    }
    // Accept {presets:[...]}, a bare array, or a single {name, models} object.
    const list = Array.isArray(parsed) ? parsed
      : Array.isArray(parsed?.presets) ? parsed.presets
      : parsed?.name ? [parsed] : null;
    if (!list?.length) return say("err", "No presets found in file");
    await call(async () => {
      const data = await jsonFetch("/api/combos/user-presets", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ import: true, presets: list }),
      });
      say("ok", `Imported ${data.importedCount}${data.skippedCount ? `, skipped ${data.skippedCount} invalid` : ""}`);
    });
  };

  const q = query.trim().toLowerCase();
  const shown = q
    ? presets.filter((p) => p.name.toLowerCase().includes(q) || p.models.some((m) => m.toLowerCase().includes(q)))
    : presets;

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="lg" title="Model Presets">
      <div className="flex flex-col gap-3">
        {canSave && (
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium">Save current list ({currentModels.length} models)</label>
            <div className="flex gap-2">
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Preset name"
                onKeyDown={(e) => e.key === "Enter" && saveCurrent()}
                className="min-w-0 flex-1 rounded border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 px-2 py-1 text-xs outline-none focus:border-primary" />
              <Button size="sm" icon="save" onClick={saveCurrent} disabled={busy || !newName.trim()}>Save</Button>
            </div>
            <p className="text-[10px] text-text-muted">Same name overwrites that preset&apos;s models.</p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <span className="material-symbols-outlined pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-[14px] text-text-muted">search</span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter presets or models"
              className="w-full rounded border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 py-1 pl-6 pr-2 text-xs outline-none focus:border-primary" />
          </div>
          <Button size="sm" variant="secondary" icon="upload_file" disabled={busy} onClick={() => fileRef.current?.click()}>Import</Button>
          <Button size="sm" variant="secondary" icon="ios_share" disabled={busy || presets.length === 0} onClick={exportAll}>Export all</Button>
          <input ref={fileRef} type="file" accept="application/json,.json" className="hidden"
            onChange={(e) => { importFile(e.target.files?.[0]); e.target.value = ""; }} />
        </div>

        {notice && (
          <div className={`flex items-center justify-between rounded px-2 py-1 text-[11px] ${notice.kind === "err" ? "bg-red-500/10 text-red-500" : "bg-green-500/10 text-green-600"}`}>
            <span>{notice.text}</span>
            <button onClick={() => setNotice(null)} className="material-symbols-outlined text-[12px]">close</button>
          </div>
        )}

        <div className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto">
          {loading ? (
            <p className="py-4 text-center text-xs text-text-muted">Loading…</p>
          ) : shown.length === 0 ? (
            <p className="py-4 text-center text-xs text-text-muted">{presets.length ? "No presets match" : "No presets yet"}</p>
          ) : shown.map((p) => (
            pendingDelete === p.id ? (
              <div key={p.id} className="flex items-center justify-between rounded-md border border-red-500/30 bg-red-500/5 px-2 py-1.5 text-xs">
                <span className="truncate">Delete &quot;{p.name}&quot;?</span>
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setPendingDelete(null)}>Keep</Button>
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => {
                    setPendingDelete(null);
                    call(() => jsonFetch(`/api/combos/user-presets/${p.id}`, { method: "DELETE" }), `Deleted "${p.name}"`);
                  }}>Delete</Button>
                </div>
              </div>
            ) : (
              <PresetRow key={p.id} preset={p} busy={busy} canApply={!!onApply}
                onApply={() => { onApply(p.models, "replace"); onClose(); }}
                onAppend={() => { onApply(p.models, "append"); onClose(); }}
                onRename={(name) => call(() => jsonFetch(`/api/combos/user-presets/${p.id}`, {
                  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
                }), `Renamed to "${name}"`)}
                onDuplicate={() => call(() => jsonFetch(`/api/combos/user-presets/${p.id}/duplicate`, { method: "POST" }), `Duplicated "${p.name}"`)}
                onDelete={() => setPendingDelete(p.id)}
                onExport={() => exportOne(p)} />
            )
          ))}
        </div>
      </div>
    </Modal>
  );
}
