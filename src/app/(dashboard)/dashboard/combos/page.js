"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { Card, Button, Modal, Input, CardSkeleton, ModelSelectModal, ConfirmModal, CapacityBadges, Select, Toggle, Badge, SmartPolicyModal, ComboPresetsModal, ComboShareModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { sortComboModels } from "@/shared/utils/modelPriority";
import { collapseProviderFailures } from "@/shared/utils/comboProbe";
import { aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { resolveProviderId, AI_PROVIDERS } from "@/shared/constants/providers";
import { translate } from "@/i18n/runtime";

// Validate combo name: only a-z, A-Z, 0-9, -, _
const VALID_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;

// Capacity adapter: global fallback pools of models per input-modality capability.
// A request needing a capability the target model/combo lacks switches straight
// to the first enabled model here instead of erroring or dropping the data.
const CAPACITY_ADAPTER_CAPS = [
  { key: "vision", label: "Vision", icon: "visibility", desc: "images (png, jpg, webp, …)" },
  // pdf, videoInput temporarily hidden — no translator support yet for those blocks.
  { key: "audioInput", label: "Audio", icon: "graphic_eq", desc: "audio input" },
];
const DEFAULT_FALLBACK_MODEL = "oc/mimo-v2.6-flash-free";
const EMPTY_CAP_ENTRY = { enabled: true, roundRobin: false, models: [] };
const EMPTY_CAPACITY_ADAPTER = {
  vision: { ...EMPTY_CAP_ENTRY },
  pdf: { ...EMPTY_CAP_ENTRY },
  audioInput: { ...EMPTY_CAP_ENTRY },
  videoInput: { ...EMPTY_CAP_ENTRY },
};
const upgradeLegacyModel = (m) => (m === "oc/mimo-v2.5-free" ? DEFAULT_FALLBACK_MODEL : m);

// Backward-compat: legacy stored form was an array of {model, enabled}.
function normalizeCapEntry(entry) {
  if (Array.isArray(entry)) {
    return { enabled: true, roundRobin: false, models: entry.map((e) => upgradeLegacyModel(e?.model || e)).filter(Boolean) };
  }
  if (entry && typeof entry === "object") {
    return {
      enabled: entry.enabled !== false,
      roundRobin: !!entry.roundRobin,
      models: Array.isArray(entry.models) ? entry.models.map(upgradeLegacyModel).filter(Boolean) : [],
    };
  }
  return { ...EMPTY_CAP_ENTRY };
}

const STRATEGY_OPTIONS = [
  { value: "fallback", label: "Fallback — try in order" },
  { value: "round-robin", label: "Round Robin — rotate" },
  { value: "smart", label: "Smart Router — System One" },
  { value: "fusion", label: "Fusion — panel + judge" },
];

function getPolicyBadgeLabel(strategy = {}) {
  const policy = strategy.smartPolicy || (strategy.sessionSticky === false ? "per-turn" : "smart");
  if (policy === "strict") return "Strict Lock";
  if (policy === "per-turn") return "Per-Turn";
  if (policy === "custom") {
    const raw = strategy.confidenceThreshold;
    const pct = Math.round((raw || 0.8) * (raw && raw <= 1 ? 100 : 1));
    return `${translate("Custom")} (≥${pct || 80}%)`;
  }
  return "Smart (≥80%)";
}

export default function CombosPage() {
  const [combos, setCombos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingCombo, setEditingCombo] = useState(null);
  const [activeProviders, setActiveProviders] = useState([]);
  const [comboStrategies, setComboStrategies] = useState({});
  const [capacityAdapter, setCapacityAdapter] = useState(EMPTY_CAPACITY_ADAPTER);
  const { getCaps } = useModelCaps();
  const [confirmState, setConfirmState] = useState(null);
  const [presetLoading, setPresetLoading] = useState(null); // "cursor" | "claude" | null
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showPresetsModal, setShowPresetsModal] = useState(false);
  const [presetModalContext, setPresetModalContext] = useState(null);
  const [shareModalContext, setShareModalContext] = useState(null); // { name, models }
  const [prefilledCreate, setPrefilledCreate] = useState(null);
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    fetchData();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Drop stale selection when the combo list changes (delete / refresh).
  useEffect(() => {
    const alive = new Set(combos.map((c) => c.id));
    setSelectedIds((prev) => prev.filter((id) => alive.has(id)));
  }, [combos]);

  const selectedCombos = combos.filter((c) => selectedIds.includes(c.id));
  const someSelected = selectedIds.length > 0;

  // Case-insensitive search over the combo name and its model ids, so both
  // "deepseek" and "deepseek-v4.1-flash" find the right rows.
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredCombos = normalizedQuery
    ? combos.filter((c) => {
        if (String(c.name || "").toLowerCase().includes(normalizedQuery)) return true;
        return (c.models || []).some((m) => String(m).toLowerCase().includes(normalizedQuery));
      })
    : combos;

  // Select-all follows the search: with a query active it must only reach the
  // rows on screen, otherwise the bulk Delete would take out hidden combos.
  const allSelected = filteredCombos.length > 0 && filteredCombos.every((c) => selectedIds.includes(c.id));

  const toggleSelect = (id) => {
    setSelectedIds((prev) => (
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    ));
  };

  const toggleSelectAll = () => {
    setSelectedIds(allSelected ? [] : filteredCombos.map((c) => c.id));
  };

  const clearSelection = () => setSelectedIds([]);

  const handleGeneratePresets = async (source) => {
    const label = source === "cursor" ? "Cursor Default" : "Claude Default";
    setPresetLoading(source);
    try {
      const previewRes = await fetch(`/api/combos/presets?source=${source}`);
      const preview = await previewRes.json();
      if (!previewRes.ok) {
        alert(preview.error || `Failed to preview ${label}`);
        return;
      }

      const toCreate = preview.toCreate ?? (preview.items || []).filter((i) => !i.exists).length;
      const toSkip = preview.toSkip ?? (preview.items || []).filter((i) => i.exists).length;
      const total = (preview.items || []).length;

      if (total === 0) {
        alert(`No ${label} models available to generate.`);
        return;
      }

      if (toCreate === 0) {
        alert(`All ${total} ${label} combos already exist. Nothing to create.`);
        return;
      }

      setConfirmState({
        title: `Generate ${label}`,
        message: `Create ${toCreate} combo${toCreate === 1 ? "" : "s"} named like ${source === "cursor" ? "Cursor" : "Claude"} model IDs (seeded with cu/… or cc/…). ${toSkip} already exist and will be skipped. You can edit any combo afterward to add fallbacks.`,
        confirmText: "Generate",
        variant: "primary",
        onConfirm: async () => {
          setConfirmState((prev) => prev ? { ...prev, loading: true } : null);
          try {
            const res = await fetch("/api/combos/presets", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ source }),
            });
            const data = await res.json();
            if (!res.ok) {
              alert(data.error || `Failed to generate ${label}`);
              return;
            }
            await fetchData();
            setConfirmState(null);
          } catch (error) {
            console.log(`Error generating ${label}:`, error);
            alert(`Failed to generate ${label}`);
            setConfirmState((prev) => prev ? { ...prev, loading: false } : null);
          }
        },
      });
    } catch (error) {
      console.log(`Error previewing ${label}:`, error);
      alert(`Failed to preview ${label}`);
    } finally {
      setPresetLoading(null);
    }
  };

  const fetchData = async () => {
    try {
      const [combosRes, providersRes, settingsRes] = await Promise.all([
        fetch("/api/combos"),
        fetch("/api/providers"),
        fetch("/api/settings"),
      ]);
      const combosData = await combosRes.json();
      const providersData = await providersRes.json();
      const settingsData = settingsRes.ok ? await settingsRes.json() : {};

      // Only LLM combos here - webSearch/webFetch combos belong to media-providers/web
      if (combosRes.ok) setCombos((combosData.combos || []).filter(c => !c.kind || c.kind === "llm"));
      if (providersRes.ok) {
        setActiveProviders((providersData.connections || []).filter((c) => c.isActive !== false));
      }
      setComboStrategies(settingsData.comboStrategies || {});
      const rawAdapter = settingsData.capacityAdapter || {};
      const normalized = {};
      for (const cap of CAPACITY_ADAPTER_CAPS) {
        normalized[cap.key] = normalizeCapEntry(rawAdapter[cap.key]);
      }
      setCapacityAdapter(normalized);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  const handleSetCapacityAdapter = async (next) => {
    setCapacityAdapter(next);
    try {
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capacityAdapter: next }),
      });
    } catch (error) {
      console.log("Error updating capacity adapter:", error);
    }
  };

  const handleCreate = async (data) => {
    try {
      const res = await fetch("/api/combos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setShowCreateModal(false);
      } else {
        const err = await res.json();
        alert(err.error || translate("Failed to create combo"));
      }
    } catch (error) {
      console.log("Error creating combo:", error);
    }
  };

  const handleUpdate = async (id, data) => {
    try {
      const res = await fetch(`/api/combos/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setEditingCombo(null);
      } else {
        const err = await res.json();
        alert(err.error || translate("Failed to update combo"));
      }
    } catch (error) {
      console.log("Error updating combo:", error);
    }
  };

  const pruneStrategiesForNames = (names, base = comboStrategies) => {
    const updated = { ...base };
    for (const name of names) delete updated[name];
    return updated;
  };

  const persistComboStrategies = async (updated) => {
    await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comboStrategies: updated }),
    });
    setComboStrategies(updated);
  };

  const handleDelete = async (id) => {
    const combo = combos.find((c) => c.id === id);
    setConfirmState({
      title: "Delete Combo",
      message: combo ? `${translate("Delete combo")} "${combo.name}"?` : translate("Delete this combo?"),
      onConfirm: async () => {
        setConfirmState((prev) => prev ? { ...prev, loading: true } : null);
        try {
          const res = await fetch(`/api/combos/${id}`, { method: "DELETE" });
          if (res.ok) {
            if (combo?.name) {
              await persistComboStrategies(pruneStrategiesForNames([combo.name]));
            }
            setCombos((prev) => prev.filter((c) => c.id !== id));
            setSelectedIds((prev) => prev.filter((x) => x !== id));
          }
          setConfirmState(null);
        } catch (error) {
          console.log("Error deleting combo:", error);
          setConfirmState((prev) => prev ? { ...prev, loading: false } : null);
        }
      }
    });
  };

  const handleBulkDelete = () => {
    if (selectedCombos.length === 0) return;
    const count = selectedCombos.length;
    setConfirmState({
      title: "Delete Selected Combos",
      message: `${translate("Delete")} ${count} ${translate(count === 1 ? "selected combo" : "selected combos")}? ${translate("This cannot be undone.")}`,
      confirmText: "Delete",
      variant: "danger",
      onConfirm: async () => {
        setConfirmState((prev) => prev ? { ...prev, loading: true } : null);
        setBulkBusy(true);
        try {
          const ids = selectedCombos.map((c) => c.id);
          const names = selectedCombos.map((c) => c.name);
          const results = await Promise.all(
            ids.map((id) => fetch(`/api/combos/${id}`, { method: "DELETE" }))
          );
          const failed = results.filter((r) => !r.ok).length;
          await persistComboStrategies(pruneStrategiesForNames(names));
          setCombos((prev) => prev.filter((c) => !ids.includes(c.id)));
          clearSelection();
          setConfirmState(null);
          if (failed > 0) alert(`${translate("Deleted with")} ${failed} ${translate(failed === 1 ? "failure" : "failures")}.`);
        } catch (error) {
          console.log("Error bulk deleting combos:", error);
          alert(translate("Failed to delete selected combos"));
          setConfirmState((prev) => prev ? { ...prev, loading: false } : null);
        } finally {
          setBulkBusy(false);
        }
      },
    });
  };

  // Merge a per-combo strategy patch into settings.comboStrategies. Passing an empty
  // patch (strategy back to default "fallback") drops the entry entirely.
  const handleSetComboStrategy = async (comboName, patch) => {
    try {
      const updated = { ...comboStrategies };
      const next = { ...(updated[comboName] || {}), ...patch };
      // Prune to keep settings clean: default fallback with no extras = no entry.
      if (!next.fallbackStrategy || next.fallbackStrategy === "fallback") {
        delete updated[comboName];
      } else {
        updated[comboName] = next;
      }

      await persistComboStrategies(updated);
    } catch (error) {
      console.log("Error updating combo strategy:", error);
    }
  };

  const handleBulkSetStrategy = async (strategy) => {
    if (selectedCombos.length === 0 || !strategy) return;
    setBulkBusy(true);
    try {
      const updated = { ...comboStrategies };
      for (const combo of selectedCombos) {
        if (!strategy || strategy === "fallback") {
          delete updated[combo.name];
        } else {
          updated[combo.name] = {
            ...(updated[combo.name] || {}),
            fallbackStrategy: strategy,
          };
        }
      }
      await persistComboStrategies(updated);
    } catch (error) {
      console.log("Error bulk updating combo strategy:", error);
      alert(translate("Failed to update strategy for selected combos"));
    } finally {
      setBulkBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-6">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm text-text-muted">
            Group models under one name, then pick a strategy per combo.
          </p>
          <details className="relative mt-2">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-full px-2 py-1 text-xs text-text-muted transition-colors hover:bg-surface-2 hover:text-text-main marker:content-none">
              <span className="material-symbols-outlined text-[14px]">info</span>
              Strategy guide
            </summary>
            <div className="absolute left-0 top-full z-50 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-[14px] border border-border bg-surface p-3 text-xs leading-relaxed shadow-[var(--lg-shadow)]">
              <dl className="flex flex-col gap-2 text-text-muted">
                <div><dt className="font-semibold text-text-main">Fallback</dt><dd>Tries models in order; next on failure.</dd></div>
                <div><dt className="font-semibold text-text-main">Round Robin</dt><dd>Rotates models across requests.</dd></div>
                <div><dt className="font-semibold text-text-main">Smart Router</dt><dd>Picks the best model first; Smart Switch, Strict Lock and Per-Turn preserve cache.</dd></div>
                <div><dt className="font-semibold text-text-main">Fusion</dt><dd>All models in parallel plus a judge; best quality, highest cost.</dd></div>
              </dl>
            </div>
          </details>
          <p className="hidden text-xs text-text-muted mt-3 max-w-2xl">
            <span className="font-medium text-text-main">Cursor / Claude Default</span> create combos named exactly like those clients&apos; model IDs (e.g. <code className="font-mono">composer-2.5</code>, <code className="font-mono">opus</code>), seeded with the matching <code className="font-mono">cu/…</code> or <code className="font-mono">cc/…</code> route so traffic can hit 9router without the prefix.
            {" "}Note: Cursor IDE itself often blocks built-in Composer / Grok from Override OpenAI Base URL (&quot;model does not support custom API&quot;); add them via Cursor&apos;s <span className="font-medium text-text-main">Add Custom Model</span> using the combo name, or pick a model Cursor allows through the custom endpoint.
          </p>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="relative w-full sm:w-64">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[18px] text-text-muted">
              search
            </span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search combos…"
              aria-label="Search combos"
              className="h-9 w-full rounded-full pl-9 pr-9 text-sm text-text-main lg-inset transition-all duration-150 ease-out placeholder:text-text-muted/70 focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted transition-colors hover:text-text-main"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            )}
          </div>
          <Button
            variant="secondary"
            icon="bookmarks"
            onClick={() => { setPresetModalContext(null); setShowPresetsModal(true); }}
            className="w-full sm:w-auto whitespace-nowrap"
          >
            Presets
          </Button>
          <Button icon="add" onClick={() => { setPrefilledCreate(null); setShowCreateModal(true); }} className="w-full sm:w-auto whitespace-nowrap">
            Create Combo
          </Button>
          <div className="hidden">
            <Button
              variant="secondary"
              size="sm"
              icon="edit_note"
              loading={presetLoading === "cursor"}
              disabled={!!presetLoading}
              onClick={() => handleGeneratePresets("cursor")}
              className="w-full whitespace-nowrap"
            >
              Cursor Default
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon="smart_toy"
              loading={presetLoading === "claude"}
              disabled={!!presetLoading}
              onClick={() => handleGeneratePresets("claude")}
              className="w-full whitespace-nowrap"
            >
              Claude Default
            </Button>
          </div>
        </div>
      </div>

      {/* Combos List */}
      {combos.length === 0 ? (
        <Card>
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">layers</span>
            </div>
            <p className="text-text-main font-medium mb-1">No combos yet</p>
            <p className="text-sm text-text-muted mb-4">Create model combos with fallback support</p>
            <Button icon="add" onClick={() => setShowCreateModal(true)} className="w-full sm:w-auto">
              Create Combo
            </Button>
          </div>
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {/* Selection toolbar */}
          <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-black/5 bg-black/[0.015] px-3 py-2 dark:border-white/5 dark:bg-white/[0.02] sm:flex-row sm:items-center sm:justify-between">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-text-muted hover:text-primary select-none">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = someSelected && !allSelected;
                }}
                onChange={toggleSelectAll}
                className="h-3.5 w-3.5 rounded border-gray-300 text-primary focus:ring-primary"
              />
              <span>
                {someSelected ? (
                  <>{selectedIds.length} {translate("selected")}</>
                ) : (
                  <>{translate("Select all")} ({filteredCombos.length})</>
                )}
              </span>
            </label>

            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {normalizedQuery && (
                <span className="text-xs text-text-muted">
                  {translate("Showing")} {filteredCombos.length}/{combos.length}
                </span>
              )}
              {someSelected && (
                <>
                  <div className="w-full min-w-[160px] sm:w-[200px]">
                    <Select
                      options={STRATEGY_OPTIONS}
                      value=""
                      placeholder="Set strategy…"
                      disabled={bulkBusy}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v) handleBulkSetStrategy(v);
                      }}
                      selectClassName="py-1.5 text-xs"
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="danger"
                    icon="delete"
                    disabled={bulkBusy}
                    loading={bulkBusy}
                    onClick={handleBulkDelete}
                    className="whitespace-nowrap"
                  >
                    {translate("Delete")} ({selectedIds.length})
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={clearSelection}
                    disabled={bulkBusy}
                  >
                    Clear
                  </Button>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-3">
            {(() => {
              const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));
              if (filteredCombos.length === 0) {
                return (
                  <Card>
                    <div className="text-center py-10">
                      <p className="text-text-main font-medium mb-1">{translate("No combos match")} “{searchQuery.trim()}”</p>
                      <p className="text-sm text-text-muted mb-4">{translate("Try a shorter query, or clear the search to see all")} {combos.length} {translate("combos.")}</p>
                      <Button variant="secondary" onClick={() => setSearchQuery("")}>
                        Clear search
                      </Button>
                    </div>
                  </Card>
                );
              }
              return filteredCombos.map((combo) => (
                <ComboCard
                  key={combo.id}
                  combo={combo}
                  getCaps={getCaps}
                  comboByName={comboByName}
                  activeProviders={activeProviders}
                  copied={copied}
                  onCopy={copy}
                  onShare={() => setShareModalContext({ name: combo.name, models: combo.models })}
                  onEdit={() => setEditingCombo(combo)}
                  onDelete={() => handleDelete(combo.id)}
                  onSaveAsPreset={() => { setPresetModalContext({ models: combo.models, name: combo.name }); setShowPresetsModal(true); }}
                  strategy={comboStrategies[combo.name] || {}}
                  onSetStrategy={(patch) => handleSetComboStrategy(combo.name, patch)}
                  selected={selectedIds.includes(combo.id)}
                  onToggleSelect={() => toggleSelect(combo.id)}
                />
              ));
            })()}
          </div>
        </div>
      )}

      {/* Capacity Adapter */}
      <CapacityAdapterSection
        capacityAdapter={capacityAdapter}
        onChange={handleSetCapacityAdapter}
        activeProviders={activeProviders}
        getCaps={getCaps}
      />

      {/* Create Modal - Use key to force remount and reset state */}
      {showCreateModal && (
        <ComboFormModal
          key="create"
          isOpen={showCreateModal}
          initialModels={prefilledCreate?.models || []}
          combo={prefilledCreate?.name ? { name: prefilledCreate.name, models: prefilledCreate.models } : null}
          onClose={() => { setShowCreateModal(false); setPrefilledCreate(null); }}
          onSave={handleCreate}
          activeProviders={activeProviders}
        />
      )}

      {editingCombo && (
        <ComboFormModal
          key={editingCombo.id}
          isOpen={!!editingCombo}
          combo={editingCombo}
          onClose={() => setEditingCombo(null)}
          onSave={(data) => handleUpdate(editingCombo.id, data)}
          activeProviders={activeProviders}
        />
      )}

      {/* Presets Modal */}
      {showPresetsModal && (
        <ComboPresetsModal
          isOpen={showPresetsModal}
          onClose={() => { setShowPresetsModal(false); setPresetModalContext(null); }}
          currentModels={presetModalContext?.models || null}
          defaultName={presetModalContext?.name || ""}
          onApply={(models) => {
            setPrefilledCreate({ models, name: "" });
            setShowCreateModal(true);
          }}
        />
      )}

      {/* Share Modal */}
      {shareModalContext && (
        <ComboShareModal
          isOpen={!!shareModalContext}
          onClose={() => setShareModalContext(null)}
          name={shareModalContext.name}
          models={shareModalContext.models}
          health={shareModalContext.health || {}}
          activeProviders={activeProviders}
        />
      )}

      {/* Confirm (delete / generate presets) */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => !confirmState?.loading && setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        confirmText={confirmState?.confirmText || "Confirm"}
        variant={confirmState?.variant || "danger"}
        loading={!!confirmState?.loading}
      />
    </div>
  );
}

const fmtK = (n) => {
  if (!n) return "?";
  if (n >= 1000000) {
    const m = n / 1000000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(n / 1000)}k`;
};

function getRouterModelStatus(routerModel, activeProviders) {
  const effectiveModel = (typeof routerModel === "string" && routerModel.trim())
    ? routerModel.trim()
    : "oc/jev-1.13-free";
  const slashIdx = effectiveModel.indexOf("/");
  const prefix = slashIdx !== -1 ? effectiveModel.slice(0, slashIdx) : effectiveModel;
  const providerId = resolveProviderId(prefix);
  const providerDef = AI_PROVIDERS[providerId];
  const isNoAuth = !!providerDef?.noAuth;

  if (isNoAuth) {
    return { ready: true, label: "Ready (Free)", providerId };
  }

  const isConnected = (activeProviders || []).some((c) => c.provider === providerId && c.isActive !== false);
  if (isConnected) {
    return { ready: true, label: "Connected", providerId };
  }

  return { ready: false, label: "Not configured", providerId };
}

function ComboCard({ combo, getCaps, comboByName = {}, activeProviders = [], copied, onCopy, onShare, onEdit, onDelete, onSaveAsPreset, strategy = {}, onSetStrategy, selected = false, onToggleSelect }) {
  const [showJudgeSelect, setShowJudgeSelect] = useState(false);
  const [showRouterSelect, setShowRouterSelect] = useState(false);
  const [showPolicyModal, setShowPolicyModal] = useState(false);
  const current = strategy.fallbackStrategy || "fallback";
  const judge = strategy.judgeModel || "";
  const routerModel = strategy.routerModel || "";
  const isFusion = current === "fusion";
  const isSmart = current === "smart";
  // The synced catalog is server-only, so resolving here would fall back to the
  // generic patterns and under-report the limits. getCaps carries the server's
  // answer for /api/models.
  const comboCaps = aggregateComboCapabilities(combo.models, comboByName, getCaps);

  return (
    <Card padding="sm" className={`group ${selected ? "ring-1 ring-primary/40 bg-primary/[0.03]" : ""}`}>
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
          <label className="flex shrink-0 items-center pt-1 sm:pt-0 cursor-pointer" title="Select combo">
            <input
              type="checkbox"
              checked={selected}
              onChange={onToggleSelect}
              onClick={(e) => e.stopPropagation()}
              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
              aria-label={`${translate("Select")} ${combo.name}`}
            />
          </label>
          <div className="size-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-primary text-[18px]">layers</span>
          </div>
          <div className="min-w-0 flex-1">
            <code className="block truncate font-mono text-sm font-medium">{combo.name}</code>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
              {combo.models.length === 0 ? (
                <span className="text-xs text-text-muted italic">No models</span>
              ) : (
                combo.models.slice(0, 3).map((model, index) => (
                  <code key={index} className="inline-flex items-center gap-1 rounded bg-black/5 px-1.5 py-0.5 font-mono text-xs text-text-muted dark:bg-white/5">
                    <span>{model}</span>
                    <CapacityBadges caps={
                      comboByName[model]
                        ? aggregateComboCapabilities(comboByName[model], comboByName, getCaps)
                        : getCaps?.(model)
                    } />
                  </code>
                ))
              )}
              {combo.models.length > 3 && (
                <span className="text-[10px] text-text-muted">+{combo.models.length - 3} {translate("more")}</span>
              )}
            </div>
            {comboCaps && (
              <div className="mt-1 flex items-center gap-2 text-[10px] text-text-muted">
                <span>ctx {fmtK(comboCaps.contextWindow)}</span>
                <span className="opacity-40">·</span>
                <span>max {fmtK(comboCaps.maxOutput)}</span>
              </div>
            )}
            {/* Fusion: judge picker (Auto = first model) */}
            {isFusion && (
              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-text-muted">Judge</span>
                <button
                  onClick={() => setShowJudgeSelect(true)}
                  className="inline-flex max-w-full items-center gap-1 rounded border border-dashed border-primary/40 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:border-primary hover:bg-primary/5 transition-colors"
                  title="Pick the model that fuses panel answers"
                >
                  <span className="material-symbols-outlined text-[13px]">gavel</span>
                  <span className="truncate">{judge || `${translate("Auto")} — ${combo.models[0] || translate("first model")}`}</span>
                </button>
                {judge && (
                  <button
                    onClick={() => onSetStrategy({ judgeModel: "" })}
                    className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    title="Reset judge to Auto"
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                  </button>
                )}
              </div>
            )}
            {/* Smart: System One router picker and policy modal trigger */}
            {isSmart && (() => {
              const routerStatus = getRouterModelStatus(routerModel, activeProviders);
              const policyLabel = getPolicyBadgeLabel(strategy);
              return (
                <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-text-muted">Router</span>
                  <button
                    onClick={() => setShowRouterSelect(true)}
                    className="inline-flex max-w-full items-center gap-1 rounded border border-dashed border-primary/40 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:border-primary hover:bg-primary/5 transition-colors"
                    title="Pick the System One model that decides model routing"
                  >
                    <span className="material-symbols-outlined text-[13px]">psychology</span>
                    <span className="truncate">{routerModel || `${translate("Auto")} — oc/jev-1.13-free`}</span>
                  </button>
                  {routerStatus.ready ? (
                    <Badge variant="success" size="sm" dot>{routerStatus.label}</Badge>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <Badge variant="error" size="sm" dot>{routerStatus.label}</Badge>
                      <Link
                        href={`/dashboard/media-providers/systemone/${routerStatus.providerId}`}
                        className="text-[10px] text-primary hover:underline font-medium"
                        title="Configure in Media Providers"
                      >
                        Configure
                      </Link>
                    </span>
                  )}
                  <button
                    onClick={() => setShowPolicyModal(true)}
                    className="inline-flex items-center gap-1 rounded border border-border/70 bg-black/[0.02] dark:bg-white/[0.02] px-2 py-0.5 text-[11px] text-text-main hover:border-primary/50 hover:bg-primary/5 transition-colors"
                    title="Configure routing policy and prompt cache retention"
                  >
                    <span className="material-symbols-outlined text-[13px] text-text-muted">tune</span>
                    <span className="font-medium">{policyLabel}</span>
                  </button>
                  {routerModel && (
                    <button
                      onClick={() => onSetStrategy({ routerModel: "" })}
                      className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                      title="Reset router to Auto"
                    >
                      <span className="material-symbols-outlined text-[13px]">close</span>
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        </div>

        {/* Actions */}
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-3 sm:shrink-0">
          {/* Strategy selector — always visible */}
          <div className="w-full sm:w-[200px]">
            <Select
              options={STRATEGY_OPTIONS}
              value={current}
              onChange={(e) => onSetStrategy({ fallbackStrategy: e.target.value })}
              selectClassName="py-1.5 text-xs"
            />
          </div>

          <div className="grid grid-cols-5 gap-1 sm:flex">
            <button
              onClick={(e) => { e.stopPropagation(); onCopy(combo.name, `combo-${combo.id}`); }}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Copy combo name"
            >
              <span className="material-symbols-outlined text-[18px]">
                {copied === `combo-${combo.id}` ? "check" : "content_copy"}
              </span>
              <span className="text-[10px] leading-tight">Copy</span>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onShare(); }}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Share / export models for Discord/Telegram"
            >
              <span className="material-symbols-outlined text-[18px]">share</span>
              <span className="text-[10px] leading-tight">Share</span>
            </button>
            <button
              onClick={onSaveAsPreset}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Save as Preset"
            >
              <span className="material-symbols-outlined text-[18px]">bookmark_add</span>
              <span className="text-[10px] leading-tight">Preset</span>
            </button>
            <button
              onClick={onEdit}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Edit"
            >
              <span className="material-symbols-outlined text-[18px]">edit</span>
              <span className="text-[10px] leading-tight">Edit</span>
            </button>
            <button
              onClick={onDelete}
              className="flex flex-col items-center rounded px-2 py-1 text-red-500 transition-colors hover:bg-red-500/10"
              title="Delete"
            >
              <span className="material-symbols-outlined text-[18px]">delete</span>
              <span className="text-[10px] leading-tight">Delete</span>
            </button>
          </div>
        </div>
      </div>

      {/* Judge model picker (single-select; combo members make natural judges too) */}
      {showJudgeSelect && (
        <ModelSelectModal
          isOpen={showJudgeSelect}
          onClose={() => setShowJudgeSelect(false)}
          onSelect={(m) => { onSetStrategy({ judgeModel: m?.value || "" }); setShowJudgeSelect(false); }}
          activeProviders={activeProviders}
          title="Select Judge Model"
          addedModelValues={judge ? [judge] : []}
          closeOnSelect={true}
        />
      )}

      {/* System One Router model picker (single-select from systemone kind) */}
      {showRouterSelect && (
        <ModelSelectModal
          isOpen={showRouterSelect}
          onClose={() => setShowRouterSelect(false)}
          onSelect={(m) => { onSetStrategy({ routerModel: m?.value || "" }); setShowRouterSelect(false); }}
          activeProviders={activeProviders}
          title="Select System One Router Model"
          kindFilter="systemone"
          addedModelValues={routerModel ? [routerModel] : []}
          closeOnSelect={true}
        />
      )}

      {/* Smart Router Policy Settings Modal */}
      {showPolicyModal && (
        <SmartPolicyModal
          isOpen={showPolicyModal}
          onClose={() => setShowPolicyModal(false)}
          comboName={combo.name}
          currentPolicy={strategy.smartPolicy || (strategy.sessionSticky === false ? "per-turn" : "smart")}
          currentThreshold={strategy.confidenceThreshold ?? 80}
          onSave={onSetStrategy}
        />
      )}
    </Card>
  );
}

function CapacityAdapterSection({ capacityAdapter, onChange, activeProviders, getCaps }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-medium">Vision Adapter</p>
          <p className="text-xs text-text-muted mt-0.5">
            Your model can&apos;t read image/audio? Auto-switches to a model in the pool below.
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {CAPACITY_ADAPTER_CAPS.map((cap) => (
          <CapacityAdapterCap
            key={cap.key}
            cap={cap}
            entry={capacityAdapter[cap.key] || EMPTY_CAP_ENTRY}
            onChange={(entry) => onChange({ ...capacityAdapter, [cap.key]: entry })}
            activeProviders={activeProviders}
            getCaps={getCaps}
          />
        ))}
      </div>
    </div>
  );
}

function CapacityAdapterCap({ cap, entry, onChange, activeProviders, getCaps }) {
  const [showModelSelect, setShowModelSelect] = useState(false);
  const { enabled, roundRobin, models } = entry;

  const patch = (p) => onChange({ ...entry, ...p });

  const handleAdd = (model) => {
    const value = model?.value || model?.name || model;
    if (!value || models.includes(value)) return;
    patch({ models: [...models, value] });
  };

  const handleDeselect = (model) => {
    const value = model?.value || model?.name || model;
    const next = models.filter((m) => m !== value);
    patch({ models: next.length === 0 ? [DEFAULT_FALLBACK_MODEL] : next });
  };

  const handleRemove = (index) => {
    const next = models.filter((_, i) => i !== index);
    patch({ models: next.length === 0 ? [DEFAULT_FALLBACK_MODEL] : next });
  };

  const handleMove = (index, delta, e) => {
    if (delta < 0 && index === 0) return;
    if (delta > 0 && index === models.length - 1) return;
    const next = [...models];
    if (e?.shiftKey) {
      const [item] = next.splice(index, 1);
      if (delta < 0) next.unshift(item);
      else next.push(item);
    } else {
      const target = index + delta;
      if (target < 0 || target >= next.length) return;
      [next[index], next[target]] = [next[target], next[index]];
    }
    patch({ models: next });
  };

  return (
    <Card padding="sm" className={`group ${!enabled ? "opacity-50" : ""}`}>
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* Master toggle + icon + label */}
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <Toggle
            checked={enabled}
            onChange={(v) => patch({ enabled: v })}
            aria-label={`${translate("Enable")} ${cap.label} ${translate("adapter")}`}
          />
          <div className="size-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-primary text-[18px]">{cap.icon}</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <code className="font-mono text-sm font-medium">{cap.label}</code>
              <span className="text-[10px] text-text-muted">— {cap.desc}</span>
            </div>
          </div>
        </div>

        {/* Actions: Round-robin toggle + Add Model */}
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-3 sm:shrink-0">
          <label className="flex items-center gap-1.5 text-xs text-text-muted cursor-pointer select-none">
            <Toggle
              checked={roundRobin}
              onChange={(v) => patch({ roundRobin: v })}
              disabled={!enabled}
              aria-label={`Round-robin ${cap.label} adapter`}
            />
            <span>Round</span>
          </label>
          <Button
            icon="add"
            variant="ghost"
            size="sm"
            onClick={() => setShowModelSelect(true)}
            disabled={!enabled}
            title={`${translate("Add")} ${cap.label} ${translate("model")}`}
          >
            Add Model
          </Button>
        </div>
      </div>

      {/* Model pool list/table */}
      {models.length === 0 ? (
        <div className="mt-3 py-2 text-center text-xs text-text-muted italic">
          {translate("No models in pool (will fallback to")} {DEFAULT_FALLBACK_MODEL})
        </div>
      ) : (
        <div className="mt-3 overflow-hidden rounded-lg border border-border/50">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/40 bg-black/[0.02] text-text-muted dark:bg-white/[0.02]">
                <th className="w-12 px-3 py-1.5 font-medium text-center">#</th>
                <th className="px-3 py-1.5 font-medium">Model</th>
                <th className="w-24 px-3 py-1.5 font-medium text-center">Order</th>
                <th className="w-12 px-3 py-1.5 font-medium text-right"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/30 font-mono">
              {models.map((model, index) => (
                <tr key={`${model}-${index}`} className="hover:bg-black/[0.02] dark:hover:bg-white/[0.02] transition-colors">
                  <td className="px-3 py-2 text-center text-text-muted text-[11px] font-sans">
                    #{index + 1}
                  </td>
                  <td className="px-3 py-2 text-text-main">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="truncate">{model}</span>
                      <CapacityBadges caps={getCaps?.(model)} />
                      {model === DEFAULT_FALLBACK_MODEL && (
                        <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-sans text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                          free default
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-center">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => handleMove(index, -1, e)}
                        disabled={!enabled || index === 0}
                        className={`p-1 rounded transition-colors ${
                          !enabled || index === 0
                            ? "text-text-muted/20 cursor-not-allowed"
                            : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"
                        }`}
                        title="Move up (Shift+Click to top)"
                      >
                        <span className="material-symbols-outlined text-[16px] leading-none">arrow_upward</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => handleMove(index, 1, e)}
                        disabled={!enabled || index === models.length - 1}
                        className={`p-1 rounded transition-colors ${
                          !enabled || index === models.length - 1
                            ? "text-text-muted/20 cursor-not-allowed"
                            : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"
                        }`}
                        title="Move down (Shift+Click to bottom)"
                      >
                        <span className="material-symbols-outlined text-[16px] leading-none">arrow_downward</span>
                      </button>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => handleRemove(index)}
                      disabled={!enabled}
                      className={`p-1 rounded transition-colors ${
                        !enabled
                          ? "text-text-muted/20 cursor-not-allowed"
                          : "text-text-muted hover:text-red-500 hover:bg-red-500/10"
                      }`}
                      title="Remove model"
                    >
                      <span className="material-symbols-outlined text-[16px] leading-none">close</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAdd}
          onDeselect={handleDeselect}
          activeProviders={activeProviders}
          title={`Add ${cap.label} Model`}
          addedModelValues={models}
          capFilter={cap.key}
          closeOnSelect={false}
        />
      )}
    </Card>
  );
}

function ModelItem({ id, index, model, enabled = true, health, testing, isFirst, isLast, onEdit, onToggle, onTest, onMoveUp, onMoveDown, onRemove }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    // no transition — prevents the CSS settle animation fighting React's re-render on drop
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 999 : undefined,
  };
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

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 bg-black/[0.02] hover:bg-black/[0.04] dark:bg-white/[0.02] dark:hover:bg-white/[0.04] transition-colors ${enabled ? "" : "opacity-60"} ${isDragging ? "shadow-md ring-1 ring-primary/30" : ""}`}
    >
      {/* Per-combo ON/OFF. Excluded from routing; never removed from the list. */}
      <label className="flex shrink-0 cursor-pointer items-center" title={enabled ? "Enabled in this combo — click to switch OFF" : "Disabled in this combo — click to switch ON"}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={() => onToggle(!enabled)}
          className="h-3.5 w-3.5 rounded border-gray-300 text-primary focus:ring-primary"
        />
      </label>

      {/* Drag handle */}
      <button
        {...attributes}
        {...listeners}
        type="button"
        className="cursor-grab touch-none p-0.5 rounded text-text-muted hover:text-primary active:cursor-grabbing shrink-0"
        title="Drag to reorder"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="9" cy="4" r="2"/><circle cx="15" cy="4" r="2"/>
          <circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/>
          <circle cx="9" cy="20" r="2"/><circle cx="15" cy="20" r="2"/>
        </svg>
      </button>

      {/* Per-model test: a tiny streamed probe cut at the first token, so it costs
          one prompt and at most one generated token. */}
      <button
        onClick={onTest}
        disabled={testing}
        type="button"
        className={`p-0.5 rounded shrink-0 ${testing ? "text-text-muted/30 cursor-wait" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
        title="Test this model: OK + latency, or the provider's own message"
      >
        <span className={`material-symbols-outlined text-[14px] ${testing ? "animate-pulse" : ""}`}>network_ping</span>
      </button>

      {/* Index badge */}
      <span className="text-[10px] font-medium text-text-muted w-3 text-center shrink-0">{index + 1}</span>
      {!enabled && (
        <span className="shrink-0 rounded bg-black/10 px-1 py-0.5 text-[9px] font-semibold text-text-muted dark:bg-white/10">OFF</span>
      )}

      {/* Inline editable model value */}
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 rounded border border-primary/40 bg-white px-1.5 py-0.5 font-mono text-xs text-text-main outline-none dark:bg-black/20"
        />
      ) : (
        <div
          className="min-w-0 flex-1 cursor-text truncate rounded px-1.5 py-0.5 font-mono text-xs text-text-main hover:bg-black/5 dark:hover:bg-white/5"
          onClick={() => setEditing(true)}
          title="Click to edit"
        >
          {model}
        </div>
      )}

      {/* Verdict for the last test: OK with latency, or the provider's own words */}
      {testing ? (
        <span className="shrink-0 text-[10px] text-text-muted">testing…</span>
      ) : health?.state === "alive" ? (
        <span className="shrink-0 text-[10px] font-medium tabular-nums text-green-600"
          title={health.latencyMs ? `First token in ${health.latencyMs} ms` : "Responsive"}>
          OK{health.latencyMs ? ` ${health.latencyMs}ms` : ""}
        </span>
      ) : (health?.state === "error" || health?.state === "dead") && (health?.label || health?.reason) ? (
        <span
          className={`flex max-w-[45%] shrink-0 items-center gap-1 text-[10px] ${health.state === "dead" ? "text-red-500" : "text-amber-600"}`}
          title={`${model}\n${health.label ? `${health.label}\n` : ""}${health.reason || ""}`}
        >
          {/* A cause shared by every model behind one provider is not this
              model's fault, so it reads as a provider badge, not a red row. */}
          {health.providerWide ? (
            <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px font-medium uppercase tracking-wide">
              provider
            </span>
          ) : null}
          <span className="truncate">{health.label || health.reason}</span>
        </span>
      ) : null}

      {/* Priority arrows */}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          onClick={(e) => onMoveUp(e)}
          disabled={isFirst}
          className={`p-0.5 rounded ${isFirst ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title="Move up (Shift+Click to top)"
        >
          <span className="material-symbols-outlined text-[12px]">arrow_upward</span>
        </button>
        <button
          onClick={(e) => onMoveDown(e)}
          disabled={isLast}
          className={`p-0.5 rounded ${isLast ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title="Move down (Shift+Click to bottom)"
        >
          <span className="material-symbols-outlined text-[12px]">arrow_downward</span>
        </button>
      </div>

      {/* Remove */}
      <button
        onClick={onRemove}
        className="p-0.5 hover:bg-red-500/10 rounded text-text-muted hover:text-red-500 transition-all"
        title="Remove"
      >
        <span className="material-symbols-outlined text-[12px]">close</span>
      </button>
    </div>
  );
}

function ComboFormModal({ isOpen, combo, onClose, onSave, activeProviders, kindFilter = null }) {
  // Initialize state with combo values - key prop on parent handles reset on remount
  const [name, setName] = useState(combo?.name || "");
  const [models, setModels] = useState(combo?.models || []);
  const [disabledModels, setDisabledModels] = useState(() => new Set(Array.isArray(combo?.disabledModels) ? combo.disabledModels : []));
  const [modelQuery, setModelQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState(() => new Set());
  const [statusFilter, setStatusFilter] = useState("all");
  const [showModelSelect, setShowModelSelect] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  const [health, setHealth] = useState({}); // model -> { state, reason, latencyMs }
  const [testingRows, setTestingRows] = useState(() => new Set()); // models whose own probe is in flight
  const [progress, setProgress] = useState(null); // { done, total } while Test all runs
  const [showShareModal, setShowShareModal] = useState(false);
  const [sortNote, setSortNote] = useState(null); // summary of the last Sort
  const runningProbe = useRef(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // Use stable index-based IDs so duplicates and similar names are handled correctly
  const modelItems = models.map((model, i) => ({ uid: `item-${i}`, model }));

  // ON/OFF is an overlay over the configured order: a disabled member keeps its
  // row and position, but is filtered out of every routing path. The filters
  // below are view-only; they never change what Save publishes.
  const providerOf = (model) => String(model).split("/")[0] || "";
  const providers = Array.from(new Set(models.map(providerOf))).sort();
  const enabledModels = models.filter((m) => !disabledModels.has(m));
  const disabledCount = models.length - enabledModels.length;
  const filtering = modelQuery.trim() !== "" || providerFilter.size > 0 || statusFilter !== "all";
  const visibleItems = modelItems.filter(({ model }) => {
    const q = modelQuery.trim().toLowerCase();
    if (q && !String(model).toLowerCase().includes(q)) return false;
    if (providerFilter.size > 0 && !providerFilter.has(providerOf(model))) return false;
    if (statusFilter === "on" && disabledModels.has(model)) return false;
    if (statusFilter === "off" && !disabledModels.has(model)) return false;
    return true;
  });

  const setEnabled = (targets, on) => {
    setDisabledModels((prev) => {
      const next = new Set(prev);
      for (const model of targets) {
        if (on) next.delete(model);
        else next.add(model);
      }
      return next;
    });
  };

  const setProviderEnabled = (on) => {
    if (providerFilter.size === 0) return;
    setEnabled(models.filter((m) => providerFilter.has(providerOf(m))), on);
  };

  const handleDragEnd = (event) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      const oldIndex = modelItems.findIndex((m) => m.uid === active.id);
      const newIndex = modelItems.findIndex((m) => m.uid === over.id);
      if (oldIndex !== -1 && newIndex !== -1) {
        setModels((prev) => arrayMove(prev, oldIndex, newIndex));
      }
    }
  };

  // One row, one verdict. The endpoint resolves the provider prefix with no
  // network call first and only then streams a tiny probe it cuts at the first
  // token, so a click on a dead entry costs nothing and a live one costs one
  // prompt plus at most one generated token.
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

  // Test all: strictly one model after another, so progress lands row by row and
  // a provider never sees more than a single probe at a time. Stop is honoured
  // between models, not by killing an in-flight request.
  //
  // Because each request carries a single model, the route cannot see that a
  // whole provider is broken; the collapse runs here, over the finished run.
  const testAll = async () => {
    runningProbe.current = false;
    setProgress({ done: 0, total: models.length, stopped: false });
    const collected = [];
    for (let i = 0; i < models.length; i += 1) {
      if (runningProbe.current) break;
      const m = models[i];
      const mark = (on) => setTestingRows((prev) => {
        const next = new Set(prev);
        if (on) next.add(m); else next.delete(m);
        return next;
      });
      mark(true);
      try {
        const res = await fetch("/api/combos/probe-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ models: [m] }),
        });
        const data = await res.json().catch(() => ({}));
        const r = data?.results?.[0];
        const verdict = r || { model: m, state: "error", reason: data?.error || `HTTP ${res.status}` };
        collected.push(verdict);
        setHealth((prev) => ({ ...prev, [m]: verdict }));
      } catch (e) {
        const verdict = { model: m, state: "error", reason: e?.message || String(e) };
        collected.push(verdict);
        setHealth((prev) => ({ ...prev, [m]: verdict }));
      } finally {
        mark(false);
        setProgress((p) => (p ? { ...p, done: p.done + 1 } : p));
      }
    }
    // A provider that answered every one of its models with the same failure is
    // broken, not N dead models. Rewrite those verdicts together.
    const settled = collapseProviderFailures(collected);
    const broken = settled.filter((r) => r.providerWide);
    if (broken.length) {
      setHealth((prev) => {
        const next = { ...prev };
        for (const r of broken) next[r.model] = r;
        return next;
      });
      setSortNote(
        `${broken.length} models share one provider failure — marked as a broken provider, not as dead`,
      );
    }
    setProgress(null);
  };

  // Only entries that cannot route at all — an unknown provider prefix, a
  // provider with no active connection, or an upstream "does not exist". Auth
  // failures, rate limits and timeouts stay: they are alive, just unhappy.
  const deadModels = useMemo(() => models.filter((m) => health[m]?.state === "dead"), [models, health]);
  const healthCounts = useMemo(() => {
    const c = { alive: 0, error: 0, dead: 0, unchecked: 0 };
    for (const m of models) {
      const s = health[m]?.state || "unchecked";
      c[s] = (c[s] || 0) + 1;
    }
    return c;
  }, [models, health]);

  // Why the errors happened, not just how many. A single provider failing every
  // model it serves looks like a wall of errors in the list, so the summary
  // names the cause once instead of repeating it per row.
  const failureSummary = useMemo(() => {
    const byCategory = new Map();
    let providerWide = 0;
    for (const m of models) {
      const h = health[m];
      if (!h || h.state === "alive" || h.state === "unchecked") continue;
      const label = h.label || "Probe failed";
      const entry = byCategory.get(label) || { label, count: 0, wide: 0 };
      entry.count += 1;
      if (h.providerWide) { entry.wide += 1; providerWide += 1; }
      byCategory.set(label, entry);
    }
    const ordered = [...byCategory.values()].sort((a, b) => b.count - a.count);
    return { ordered, providerWide };
  }, [models, health]);

  const fetchModalData = async () => {    try {
      const aliasesRes = await fetch("/api/models/alias");
      if (!aliasesRes.ok) return;
      const aliasesData = await aliasesRes.json();
      setModelAliases(aliasesData.aliases || {});
    } catch (error) {
      console.error("Error fetching modal data:", error);
    }
  };

  useEffect(() => {
    if (isOpen) fetchModalData();
  }, [isOpen]);

  const validateName = (value) => {
    if (!value.trim()) {
      setNameError("Name is required");
      return false;
    }
    if (!VALID_NAME_REGEX.test(value)) {
      setNameError("Only letters, numbers, -, _ and . allowed");
      return false;
    }
    setNameError("");
    return true;
  };

  const handleNameChange = (e) => {
    const value = e.target.value;
    setName(value);
    if (value) validateName(value);
    else setNameError("");
  };

  const handleAddModel = (model) => {
    if (!models.includes(model.value)) {
      setModels([...models, model.value]);
      setEnabled([model.value], true);
    }
  };

  const handleDeselectModel = (model) => {
    setModels(models.filter((m) => m !== model.value));
    setEnabled([model.value], true);
  };

  const handleRemoveModel = (index) => {
    const removed = models[index];
    setModels(models.filter((_, i) => i !== index));
    if (removed) setEnabled([removed], true);
  };

  // The removal is local until Save, so the operator can still back out with Cancel.
  const removeDead = () => {
    setModels(models.filter((m) => health[m]?.state !== "dead"));
    setEnabled(deadModels, true);
    setHealth((prev) => Object.fromEntries(Object.entries(prev).filter(([m]) => !deadModels.includes(m))));
  };

  // Sort closes the loop after Test all: dead entries are dropped and the rest
  // is ordered Alive -> Untested -> Error, strongest model family first inside
  // each bucket (see shared/utils/modelPriority.js). It rewrites routing
  // priority, so it only ever runs from this explicit click; nothing is saved
  // until the operator presses Save.
  const sortByHealth = () => {
    const dead = new Set(deadModels);
    const survivors = models.filter((m) => !dead.has(m));
    const ordered = sortComboModels(survivors, health);
    const moved = ordered.filter((m, i) => survivors[i] !== m).length;
    setModels(ordered);
    setEnabled([...dead], true);
    setHealth((prev) => Object.fromEntries(Object.entries(prev).filter(([m]) => !dead.has(m))));
    const counts = { alive: 0, error: 0, unchecked: 0 };
    for (const m of ordered) {
      const s = health[m]?.state || "unchecked";
      if (s in counts) counts[s] += 1;
    }
    setSortNote(
      `Sorted ${ordered.length}: alive ${counts.alive} · untested ${counts.unchecked} · error ${counts.error}`
      + (dead.size ? ` · removed dead ${dead.size}` : "")
      + (moved ? ` · ${moved} moved` : " · order unchanged"),
    );
  };

  const handleMoveUp = (index, e) => {
    if (index === 0) return;
    const newModels = [...models];
    if (e?.shiftKey) {
      const [item] = newModels.splice(index, 1);
      newModels.unshift(item);
    } else {
      [newModels[index - 1], newModels[index]] = [newModels[index], newModels[index - 1]];
    }
    setModels(newModels);
  };

  const handleMoveDown = (index, e) => {
    if (index === models.length - 1) return;
    const newModels = [...models];
    if (e?.shiftKey) {
      const [item] = newModels.splice(index, 1);
      newModels.push(item);
    } else {
      [newModels[index], newModels[index + 1]] = [newModels[index + 1], newModels[index]];
    }
    setModels(newModels);
  };

  const handleSave = async () => {
    if (!validateName(name)) return;
    if (models.length > 0 && enabledModels.length === 0) return;
    setSaving(true);
    const disabledList = models.filter((m) => disabledModels.has(m));
    await onSave({ name: name.trim(), models, disabledModels: disabledList });
    setSaving(false);
  };

  const isEdit = !!combo;

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        size="max"
        title={isEdit ? "Edit Combo" : "Create Combo"}
        bodyClassName="p-4 sm:p-6 flex-1 flex flex-col min-h-0 overflow-hidden"
      >
        <div className="flex flex-col gap-3 flex-1 min-h-0">
          {/* Name */}
          <div className="shrink-0">
            <Input
              label="Combo Name"
              value={name}
              onChange={handleNameChange}
              placeholder="my-combo"
              error={nameError}
            />
            <p className="text-[10px] text-text-muted mt-0.5">
              Only letters, numbers, -, _ and . allowed
            </p>
          </div>

          {/* Models */}
          <div className="flex-1 flex flex-col min-h-0">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <label className="text-sm font-medium">
                Models <span className="text-text-muted font-normal">({models.length})</span>
                <span className="ml-2 text-[10px] font-normal text-text-muted">
                  {enabledModels.length} ON · {disabledCount} OFF
                </span>
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {progress ? (
                  <Button size="sm" variant="secondary" icon="stop_circle" onClick={() => { runningProbe.current = true; }}>
                    Testing {progress.done}/{progress.total}
                  </Button>
                ) : (
                  <Button size="sm" variant="secondary" icon="network_ping" disabled={!models.length} onClick={testAll}
                    title="Probe every model here, one after another. Each probe costs one prompt and at most one generated token; an unresolvable entry is answered without any request.">
                    Test all
                  </Button>
                )}
                <Button size="sm" variant="secondary" icon="sort"
                  disabled={!models.length || !!progress} onClick={sortByHealth}
                  title="Order by health then model strength: Alive first, then Untested, Error last. Dead entries are removed. Run Test all first so live verdicts drive the order.">
                  Sort
                </Button>
                <Button size="sm" variant={deadModels.length ? "danger" : "secondary"} icon="delete_sweep"
                  disabled={!deadModels.length || !!progress} onClick={removeDead}
                  title="Remove models that cannot route or that the provider says do not exist. Auth failures, rate limits and timeouts are kept.">
                  Remove dead{deadModels.length ? ` (${deadModels.length})` : ""}
                </Button>
                <Button size="sm" variant="secondary" icon="share" disabled={!models.length} onClick={() => setShowShareModal(true)}
                  title="Share / export models for Discord/Telegram">
                  Share
                </Button>
              </div>
            </div>

            {models.length > 0 && (
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5 shrink-0">
                <div className="relative min-w-[150px] flex-1">
                  <span className="material-symbols-outlined pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[14px] text-text-muted">search</span>
                  <input
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                    placeholder="Filter by model or provider…"
                    className="w-full rounded-md border border-black/10 bg-white py-1 pl-7 pr-2 text-xs text-text-main outline-none focus:border-primary/50 dark:border-white/10 dark:bg-black/20"
                  />
                </div>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="rounded-md border border-black/10 bg-white px-2 py-1 text-xs text-text-main outline-none dark:border-white/10 dark:bg-black/20"
                  title="Filter by ON/OFF state"
                >
                  <option value="all">All states</option>
                  <option value="on">ON only</option>
                  <option value="off">OFF only</option>
                </select>
                <details className="relative">
                  <summary className="cursor-pointer list-none rounded-md border border-black/10 px-2 py-1 text-xs text-text-main dark:border-white/10">
                    Providers{providerFilter.size ? ` (${providerFilter.size})` : ""}
                  </summary>
                  <div className="absolute right-0 z-30 mt-1 max-h-64 w-60 overflow-y-auto rounded-md border border-black/10 bg-white p-2 shadow-lg dark:border-white/10 dark:bg-neutral-900">
                    <div className="mb-1 flex items-center gap-2 text-[10px]">
                      <button type="button" onClick={() => setProviderFilter(new Set(providers))} className="text-primary">All</button>
                      <button type="button" onClick={() => setProviderFilter(new Set())} className="text-text-muted">None</button>
                    </div>
                    {providers.map((p) => (
                      <label key={p} className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] hover:bg-black/5 dark:hover:bg-white/5">
                        <input
                          type="checkbox"
                          checked={providerFilter.has(p)}
                          onChange={(e) => {
                            const next = new Set(providerFilter);
                            if (e.target.checked) next.add(p); else next.delete(p);
                            setProviderFilter(next);
                          }}
                          className="h-3 w-3 rounded border-gray-300 text-primary focus:ring-primary"
                        />
                        <span className="min-w-0 flex-1 truncate">{p}</span>
                        <span className="text-[9px] text-text-muted">{models.filter((m) => providerOf(m) === p).length}</span>
                      </label>
                    ))}
                  </div>
                </details>
                {filtering && (
                  <button
                    type="button"
                    onClick={() => { setModelQuery(""); setProviderFilter(new Set()); setStatusFilter("all"); }}
                    className="rounded px-1.5 py-1 text-[10px] text-text-muted hover:text-primary"
                  >
                    Reset
                  </button>
                )}
              </div>
            )}

            {models.length > 0 && (
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[10px] shrink-0">
                <span className="text-text-muted">Showing {visibleItems.length} of {models.length}</span>
                <button type="button" onClick={() => setEnabled(visibleItems.map((i) => i.model), true)} disabled={!visibleItems.length}
                  className="rounded border border-black/10 px-1.5 py-0.5 text-text-muted hover:border-primary/40 hover:text-primary disabled:opacity-40 dark:border-white/10"
                  title="Switch every visible row ON (local draft until Save)">ON visible</button>
                <button type="button" onClick={() => setEnabled(visibleItems.map((i) => i.model), false)} disabled={!visibleItems.length}
                  className="rounded border border-black/10 px-1.5 py-0.5 text-text-muted hover:border-primary/40 hover:text-primary disabled:opacity-40 dark:border-white/10"
                  title="Switch every visible row OFF (local draft until Save)">OFF visible</button>
                <button type="button" onClick={() => setProviderEnabled(true)} disabled={providerFilter.size === 0}
                  className="rounded border border-black/10 px-1.5 py-0.5 text-text-muted hover:border-primary/40 hover:text-primary disabled:opacity-40 dark:border-white/10"
                  title="Switch ON every member of the providers selected in the filter">ON provider</button>
                <button type="button" onClick={() => setProviderEnabled(false)} disabled={providerFilter.size === 0}
                  className="rounded border border-black/10 px-1.5 py-0.5 text-text-muted hover:border-primary/40 hover:text-primary disabled:opacity-40 dark:border-white/10"
                  title="Switch OFF every member of the providers selected in the filter">OFF provider</button>
              </div>
            )}

            {models.length > 0 && (
              <div className="mb-1.5 flex flex-col gap-1 shrink-0">
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-text-muted">
                  <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-green-500" />alive {healthCounts.alive}</span>
                  <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" />error {healthCounts.error}</span>
                  <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-red-500" />dead {healthCounts.dead}</span>
                  <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-black/10 dark:bg-white/10" />untested {healthCounts.unchecked}</span>
                  {failureSummary.providerWide > 0 && (
                    <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-px font-medium text-amber-700 dark:text-amber-500"
                      title="These models all failed with the same provider-level error. The provider connection is broken; the models themselves are not dead, so Remove dead keeps them.">
                      {failureSummary.providerWide} on a broken provider
                    </span>
                  )}
                  {sortNote && <span className="ml-auto truncate" title="Result of the last Sort">{sortNote}</span>}
                </div>
                {failureSummary.ordered.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px]">
                    {failureSummary.ordered.slice(0, 6).map((entry) => (
                      <span key={entry.label}
                        className={`rounded px-1 py-px ${entry.wide ? "bg-amber-500/15 text-amber-700 dark:text-amber-500" : "bg-black/5 text-text-muted dark:bg-white/5"}`}
                        title={entry.wide
                          ? `${entry.label} — ${entry.count} models, shared by the whole provider`
                          : `${entry.label} — ${entry.count} ${entry.count === 1 ? "model" : "models"}`}>
                        {entry.label} {entry.count}
                      </span>
                    ))}
                    {failureSummary.ordered.length > 6 && (
                      <span className="text-text-muted">+{failureSummary.ordered.length - 6} more causes</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {models.length === 0 ? (
              <div className="text-center py-8 border border-dashed border-black/10 dark:border-white/10 rounded-lg bg-black/[0.01] dark:bg-white/[0.01] flex-1 flex flex-col items-center justify-center">
                <span className="material-symbols-outlined text-text-muted text-xl mb-1">layers</span>
                <p className="text-xs text-text-muted">No models added yet</p>
              </div>
            ) : (
            <DndContext sensors={filtering ? [] : sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} modifiers={[restrictToVerticalAxis, restrictToParentElement]}>
              <SortableContext items={visibleItems.map((m) => m.uid)} strategy={verticalListSortingStrategy}>
                <div className="flex flex-1 min-h-0 min-w-0 flex-col gap-1 overflow-y-auto custom-scrollbar pr-1">
                  {visibleItems.map(({ uid, model }) => {
                    const index = models.indexOf(model);
                    return (
                    <ModelItem
                      key={uid}
                      id={uid}
                      index={index}
                      model={model}
                      enabled={!disabledModels.has(model)}
                      health={health[model]}
                      testing={testingRows.has(model)}
                      isFirst={index === 0}
                      isLast={index === models.length - 1}
                      onToggle={(on) => setEnabled([model], on)}
                      onEdit={(newVal) => {
                        if (models.some((m, i) => i !== index && m === newVal)) return false;
                        const old = models[index];
                        const updated = [...models];
                        updated[index] = newVal;
                        setModels(updated);
                        if (old !== newVal) {
                          setDisabledModels((prev) => {
                            if (!prev.has(old)) return prev;
                            const next = new Set(prev);
                            next.delete(old);
                            next.add(newVal);
                            return next;
                          });
                        }
                        return true;
                      }}
                      onTest={() => testModel(model)}
                      onMoveUp={(e) => handleMoveUp(index, e)}
                      onMoveDown={(e) => handleMoveDown(index, e)}
                      onRemove={() => handleRemoveModel(index)}
                    />
                    );
                  })}
                  {visibleItems.length === 0 && (
                    <p className="py-6 text-center text-xs text-text-muted">No models match the current filters.</p>
                  )}
                </div>
              </SortableContext>
            </DndContext>
            )}

            {/* Add Model button */}
            <button
              onClick={() => setShowModelSelect(true)}
              className="w-full mt-2 py-2 border border-dashed border-black/10 dark:border-white/10 rounded-lg text-xs text-primary font-medium hover:text-primary hover:border-primary/50 transition-colors flex items-center justify-center gap-1 shrink-0"
            >
              <span className="material-symbols-outlined text-[16px]">add</span>
              Add Model
            </button>
          </div>

          {/* Actions */}
          <div className="flex flex-col gap-2 pt-1 sm:flex-row shrink-0">
            <Button onClick={onClose} variant="ghost" fullWidth size="sm">
              Cancel
            </Button>
            {models.length > 0 && enabledModels.length === 0 && (
              <p className="text-[10px] text-red-500 shrink-0">
                Keep at least one model ON: a combo with every model OFF cannot route.
              </p>
            )}
            <Button
              onClick={handleSave}
              fullWidth
              size="sm"
              disabled={!name.trim() || !!nameError || saving || (models.length > 0 && enabledModels.length === 0)}
            >
              {saving ? "Saving..." : isEdit ? "Save" : "Create"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Model Select Modal */}
      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAddModel}
          onDeselect={handleDeselectModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Add Model to Combo"
          kindFilter={kindFilter}
          addedModelValues={models}
          closeOnSelect={false}
        />
      )}

      {/* Share Modal */}
      {showShareModal && (
        <ComboShareModal
          isOpen={showShareModal}
          onClose={() => setShowShareModal(false)}
          name={name || "Combo"}
          models={models}
          health={health}
          activeProviders={activeProviders}
        />
      )}
    </>
  );
}
