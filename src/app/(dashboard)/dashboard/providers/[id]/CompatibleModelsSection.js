"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { Button, CapacityBadges, Modal } from "@/shared/components";
import { CAPACITY_META } from "@/shared/constants/models";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";

const CAPABILITY_KEYS = Object.keys(CAPACITY_META);

function resolveRowCaps(getCaps, providerAlias, modelId, currentCaps) {
  const catalogCaps = getCaps(`${providerAlias}/${modelId}`);
  const fallbackCaps = getCapabilitiesForModel(providerAlias, modelId);
  const inheritedCaps = {};
  const effectiveCaps = {};
  for (const key of CAPABILITY_KEYS) {
    const inherited = Boolean(fallbackCaps?.[key] || (catalogCaps?.[key] && currentCaps?.[key] !== true));
    inheritedCaps[key] = inherited;
    effectiveCaps[key] = inherited || currentCaps?.[key] === true;
  }
  return { inheritedCaps, effectiveCaps };
}

function CompatibleModelRow({ modelId, fullModel, copied, onCopy, onDeleteAlias, onTest, testResult, isTesting, caps, onEditCaps, isSavingCaps }) {
  const testStatus = testResult ? (testResult.ok ? "ok" : "error") : null;
  const borderColor = testStatus === "ok"
    ? "border-green-500/40"
    : testStatus === "error"
    ? "border-red-500/40"
    : "border-border";

  const iconColor = testStatus === "ok"
    ? "#22c55e"
    : testStatus === "error"
    ? "#ef4444"
    : undefined;

  return (
    <div className={`flex items-center gap-3 p-3 rounded-lg border ${borderColor} hover:bg-sidebar/50`}>
      <span
        className="material-symbols-outlined text-base text-text-muted"
        style={iconColor ? { color: iconColor } : undefined}
      >
        {testStatus === "ok" ? "check_circle" : testStatus === "error" ? "cancel" : "smart_toy"}
      </span>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{modelId}</p>
        <div className="flex flex-wrap items-center gap-1 mt-1">
          <code className="max-w-full break-all text-xs text-text-muted font-mono bg-sidebar px-1.5 py-0.5 rounded">{fullModel}</code>
          <div className="relative group/btn">
            <button
              onClick={() => onCopy(fullModel, `model-${modelId}`)}
              className="p-0.5 hover:bg-sidebar rounded text-text-muted hover:text-primary"
            >
              <span className="material-symbols-outlined text-sm">
                {copied === `model-${modelId}` ? "check" : "content_copy"}
              </span>
            </button>
            <span className="pointer-events-none absolute top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
              {copied === `model-${modelId}` ? "Copied!" : "Copy"}
            </span>
          </div>
          {onTest && (
            <div className="relative group/btn">
              <button
                onClick={onTest}
                disabled={isTesting}
                className="p-0.5 hover:bg-sidebar rounded text-text-muted hover:text-primary transition-colors"
              >
                <span className="material-symbols-outlined text-sm" style={isTesting ? { animation: "spin 1s linear infinite" } : undefined}>
                  {isTesting ? "progress_activity" : "science"}
                </span>
              </button>
              <span className="pointer-events-none absolute top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
                {isTesting ? "Testing..." : "Test"}
              </span>
            </div>
          )}
          <CapacityBadges caps={caps} colorOverride="text-text-muted/70" size={12} />
          {onEditCaps && (
            <button
              type="button"
              onClick={onEditCaps}
              disabled={isSavingCaps}
              className="rounded p-1 text-text-muted hover:bg-sidebar hover:text-primary disabled:opacity-50"
              title={`Edit capabilities for ${modelId}`}
              aria-label={`Edit capabilities for ${modelId}`}
              aria-haspopup="dialog"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-sm">edit</span>
            </button>
          )}
        </div>
        {testStatus === "error" && !isTesting && (
          <p role="status" className="mt-1 break-words text-xs text-red-500">{testResult.error}</p>
        )}
      </div>
      <button
        onClick={onDeleteAlias}
        className="p-1 hover:bg-red-50 rounded text-red-500"
        title="Remove model"
      >
        <span className="material-symbols-outlined text-sm">delete</span>
      </button>
    </div>
  );
}

export default function CompatibleModelsSection({ providerStorageAlias, providerDisplayAlias, modelAliases, customModels, copied, onCopy, onDeleteAlias, onAddCustomModel, onDeleteCustomModel, connections, isAnthropic }) {
  const [newModel, setNewModel] = useState("");
  const [newAudioInput, setNewAudioInput] = useState(false);
  const [adding, setAdding] = useState(false);
  const [savingModelId, setSavingModelId] = useState(null);
  const [editingModel, setEditingModel] = useState(null);
  const [draftCaps, setDraftCaps] = useState({});
  const [importing, setImporting] = useState(false);
  const [testingModelId, setTestingModelId] = useState(null);
  const [modelTestResults, setModelTestResults] = useState({});
  const { getCaps } = useModelCaps();

  const handleTestModel = async (modelId) => {
    if (testingModelId) return;
    setTestingModelId(modelId);
    try {
      const res = await fetch("/api/models/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: `${providerStorageAlias}/${modelId}` }),
      });
      const data = await res.json();
      const ok = res.ok && data.ok === true;
      const error = ok ? null : data.error || `Model test failed (HTTP ${res.status})`;
      setModelTestResults((prev) => ({ ...prev, [modelId]: { ok, error } }));
    } catch {
      setModelTestResults((prev) => ({ ...prev, [modelId]: { ok: false, error: "Model test failed" } }));
    } finally {
      setTestingModelId(null);
    }
  };

  const allModels = getProviderCustomModelRows({
    customModels,
    modelAliases,
    providerAlias: providerStorageAlias,
    type: "llm",
  });

  const handleAdd = async () => {
    if (!newModel.trim() || adding) return;
    const modelId = newModel.trim();
    if (allModels.some((model) => model.id === modelId)) {
      alert("Model already exists for this provider.");
      return;
    }

    setAdding(true);
    try {
      const caps = !isAnthropic && newAudioInput ? { audioInput: true } : undefined;
      const ok = await onAddCustomModel(modelId, caps);
      if (ok) {
        setNewModel("");
        setNewAudioInput(false);
      }
    } catch (error) {
      console.log("Error adding model:", error);
    } finally {
      setAdding(false);
    }
  };

  const handleOpenCapsModal = (modelId, currentCaps, inheritedCaps, effectiveCaps) => {
    if (savingModelId) return;
    setEditingModel({ id: modelId, currentCaps, inheritedCaps });
    setDraftCaps({ ...effectiveCaps });
  };

  const handleCloseCapsModal = () => {
    if (savingModelId) return;
    setEditingModel(null);
  };

  const handleSaveCaps = async () => {
    if (!editingModel || savingModelId) return;
    setSavingModelId(editingModel.id);
    try {
      const nextCaps = { ...(editingModel.currentCaps || {}) };
      for (const key of CAPABILITY_KEYS) {
        if (editingModel.inheritedCaps[key]) continue;
        nextCaps[key] = Boolean(draftCaps[key]);
      }
      const ok = await onAddCustomModel(editingModel.id, nextCaps);
      if (ok) setEditingModel(null);
    } catch (error) {
      console.log("Error updating model capabilities:", error);
    } finally {
      setSavingModelId(null);
    }
  };

  const handleImport = async () => {
    if (importing) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) return;

    setImporting(true);
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`);
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || "Failed to import models");
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        alert("No models returned from /models.");
        return;
      }
      let importedCount = 0;
      for (const model of models) {
        const modelId = model.id || model.name || model.model;
        if (!modelId) continue;
        if (allModels.some((entry) => entry.id === modelId)) continue;
        await onAddCustomModel(modelId);
        importedCount += 1;
      }
      if (importedCount === 0) {
        alert("No new models were added.");
      }
    } catch (error) {
      console.log("Error importing models:", error);
    } finally {
      setImporting(false);
    }
  };

  const canImport = connections.some((conn) => conn.isActive !== false);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-muted">
        Add {isAnthropic ? "Anthropic" : "OpenAI"}-compatible models manually or import them from the /models endpoint.
      </p>

      <div className="flex items-end gap-2 flex-wrap">
        <div className="flex-1 min-w-[240px]">
          <label htmlFor="new-compatible-model-input" className="text-xs text-text-muted mb-1 block">Model ID</label>
          <input
            id="new-compatible-model-input"
            type="text"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAdd()}
            placeholder={isAnthropic ? "claude-3-opus-20240229" : "gpt-4o"}
            className="w-full px-3 py-2 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
          />
        </div>
        {!isAnthropic && (
          <label className="flex items-center gap-1.5 text-xs text-text-muted pb-2.5 whitespace-nowrap cursor-pointer">
            <input
              type="checkbox"
              checked={newAudioInput}
              disabled={adding}
              onChange={(e) => setNewAudioInput(e.target.checked)}
              className="rounded border-border"
            />
            Audio Input
          </label>
        )}
        <Button size="sm" icon="add" onClick={handleAdd} disabled={!newModel.trim() || adding}>
          {adding ? "Adding..." : "Add"}
        </Button>
        <Button size="sm" variant="secondary" icon="download" onClick={handleImport} disabled={!canImport || importing}>
          {importing ? "Importing..." : "Import from /models"}
        </Button>
      </div>

      {!canImport && (
        <p className="text-xs text-text-muted">
          Add a connection to enable importing models.
        </p>
      )}

      {allModels.length > 0 && (
        <div className="flex flex-col gap-3">
          {allModels.map(({ id, alias, source }) => {
            const existingModel = (customModels || []).find(
              (model) =>
                model.providerAlias === providerStorageAlias &&
                (model.id === id || (alias && model.legacyAlias === alias)) &&
                (model.type || "llm") === "llm"
            );
            const currentCaps = existingModel?.caps;
            const { inheritedCaps, effectiveCaps } = isAnthropic
              ? { inheritedCaps: {}, effectiveCaps: null }
              : resolveRowCaps(getCaps, providerStorageAlias, id, currentCaps);
            return (
              <CompatibleModelRow
                key={`${providerStorageAlias}/${id}`}
                modelId={id}
                fullModel={`${providerDisplayAlias}/${id}`}
                copied={copied}
                onCopy={onCopy}
                onDeleteAlias={() => source === "custom" ? onDeleteCustomModel(id) : onDeleteAlias(alias)}
                onTest={connections.length > 0 ? () => handleTestModel(id) : undefined}
                testResult={modelTestResults[id]}
                isTesting={testingModelId === id}
                caps={isAnthropic ? null : effectiveCaps}
                isSavingCaps={Boolean(savingModelId)}
                onEditCaps={isAnthropic ? undefined : () => handleOpenCapsModal(id, currentCaps, inheritedCaps, effectiveCaps)}
              />
            );
          })}
        </div>
      )}

      <Modal
        isOpen={Boolean(editingModel)}
        onClose={handleCloseCapsModal}
        title={editingModel ? `Capabilities — ${editingModel.id}` : "Capabilities"}
        size="sm"
        closeOnOverlay={!savingModelId}
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={handleCloseCapsModal}
              disabled={Boolean(savingModelId)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={handleSaveCaps}
              disabled={Boolean(savingModelId)}
            >
              {savingModelId ? "Saving..." : "Save"}
            </Button>
          </>
        }
      >
        {editingModel && (
          <div className="flex flex-col gap-3">
            {CAPABILITY_KEYS.map((key) => {
              const meta = CAPACITY_META[key];
              const inherited = Boolean(editingModel.inheritedCaps[key]);
              const checked = inherited || Boolean(draftCaps[key]);
              return (
                <label
                  key={key}
                  className={`flex items-start gap-2.5 text-sm ${inherited ? "opacity-70 cursor-not-allowed" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={inherited || Boolean(savingModelId)}
                    onChange={(e) => setDraftCaps((prev) => ({ ...prev, [key]: e.target.checked }))}
                    className="mt-0.5 rounded border-border"
                  />
                  <span className="flex flex-col">
                    <span className="flex items-center gap-1.5 text-text-main">
                      <span className="material-symbols-outlined text-base text-text-muted/70">{meta.icon}</span>
                      {meta.label}
                      {inherited && <span className="text-xs text-text-muted">(inherited)</span>}
                    </span>
                    <span className="text-xs text-text-muted">{meta.desc}</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </Modal>
    </div>
  );
}

CompatibleModelsSection.propTypes = {
  providerStorageAlias: PropTypes.string.isRequired,
  providerDisplayAlias: PropTypes.string.isRequired,
  modelAliases: PropTypes.object.isRequired,
  customModels: PropTypes.arrayOf(PropTypes.object),
  copied: PropTypes.string,
  onCopy: PropTypes.func.isRequired,
  onDeleteAlias: PropTypes.func.isRequired,
  onAddCustomModel: PropTypes.func.isRequired,
  onDeleteCustomModel: PropTypes.func.isRequired,
  connections: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    isActive: PropTypes.bool,
  })).isRequired,
  isAnthropic: PropTypes.bool,
};
