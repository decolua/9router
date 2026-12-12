"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Card } from "@/shared/components";
import { aliasesForProvider, validateModelAlias } from "@/shared/utils/modelAlias";

export default function ModelAliasSection({ providerStorageAlias, providerId, modelAliases, copied, onCopy, onChanged }) {
  const [alias, setAlias] = useState("");
  const [modelId, setModelId] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const rows = aliasesForProvider(modelAliases, [providerStorageAlias, providerId]);

  const handleAdd = async () => {
    const model = `${providerStorageAlias}/${modelId.trim()}`;
    const parsed = validateModelAlias(alias, model);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    if (rows.some((row) => row.alias === parsed.alias)) {
      setError("Alias already exists");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/models/alias", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alias: parsed.alias, model: parsed.model }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to set alias");
        return;
      }
      setAlias("");
      setModelId("");
      await onChanged();
    } catch (err) {
      setError(err.message || "Failed to set alias");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name) => {
    setError("");
    try {
      const res = await fetch(`/api/models/alias?alias=${encodeURIComponent(name)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to delete alias");
        return;
      }
      await onChanged();
    } catch (err) {
      setError(err.message || "Failed to delete alias");
    }
  };

  return (
    <Card>
      <div className="mb-4">
        <h2 className="text-lg font-semibold">Aliases</h2>
        <p className="mt-1 text-sm text-text-muted">
          A client calls the alias. Use a bare name, or prefix/model-id when the prefix is not a provider. The request is sent as this provider&apos;s model.
        </p>
      </div>

      <div className="mb-4 flex flex-wrap items-end gap-2">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="model-alias-name" className="mb-1 block text-xs text-text-muted">Alias</label>
          <input
            id="model-alias-name"
            type="text"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAdd()}
            placeholder="prefix/model-id"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none"
          />
        </div>
        <div className="min-w-[200px] flex-1">
          <label htmlFor="model-alias-target" className="mb-1 block text-xs text-text-muted">Model</label>
          <input
            id="model-alias-target"
            type="text"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAdd()}
            placeholder="model-id"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none"
          />
        </div>
        <Button size="sm" icon="add" onClick={handleAdd} disabled={!alias.trim() || !modelId.trim() || saving}>
          {saving ? "Adding..." : "Add"}
        </Button>
      </div>
      {error && <p className="mb-3 text-xs text-red-500 break-words">{error}</p>}

      {rows.length === 0 ? (
        <p className="text-sm text-text-muted">No aliases for this provider.</p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row) => (
            <div key={row.alias} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
              <div className="min-w-0 flex-1">
                <code className="break-all font-mono text-sm">{row.alias}</code>
                <p className="mt-0.5 break-all text-xs text-text-muted">{row.target}</p>
              </div>
              <button
                type="button"
                aria-label={`Copy ${row.alias}`}
                onClick={() => onCopy(row.alias, `alias-${row.alias}`)}
                className="rounded p-1 text-text-muted hover:bg-sidebar hover:text-primary"
              >
                <span className="material-symbols-outlined text-base">
                  {copied === `alias-${row.alias}` ? "check" : "content_copy"}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Remove ${row.alias}`}
                onClick={() => handleDelete(row.alias)}
                className="rounded p-1 text-text-muted hover:bg-red-500/10 hover:text-red-500"
              >
                <span className="material-symbols-outlined text-base">close</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

ModelAliasSection.propTypes = {
  providerStorageAlias: PropTypes.string.isRequired,
  providerId: PropTypes.string.isRequired,
  modelAliases: PropTypes.object.isRequired,
  copied: PropTypes.string,
  onCopy: PropTypes.func.isRequired,
  onChanged: PropTypes.func.isRequired,
};
