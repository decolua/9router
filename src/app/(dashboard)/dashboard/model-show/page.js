"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { Card, Button } from "@/shared/components";

export default function ModelShowPage() {
  const [models, setModels] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [pickerFilter, setPickerFilter] = useState("all");
  const [pickerQuery, setPickerQuery] = useState("");
  const [error, setError] = useState("");

  const loadCurated = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/model-show", { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setModels(data.models || []);
      else setError(data.error || "Failed to load model_show");
    } catch (e) {
      setError(e.message || "Network error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadCurated(); }, [loadCurated]);

  const openPicker = async () => {
    setShowPicker(true);
    setLoadingCandidates(true);
    try {
      const res = await fetch("/api/model-show/candidates", { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setCandidates(data.candidates || []);
    } catch {
      // ignore
    } finally {
      setLoadingCandidates(false);
    }
  };

  const handleAdd = async (candidate) => {
    const res = await fetch("/api/model-show", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [candidate] }),
    });
    if (res.ok) {
      const data = await res.json();
      setModels(data.models || []);
      setCandidates((prev) =>
        prev.map((c) => (c.modelId === candidate.modelId ? { ...c, selected: true } : c))
      );
    }
  };

  const handleToggleActive = async (entry) => {
    const res = await fetch(`/api/model-show/${entry.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !entry.isActive }),
    });
    if (res.ok) {
      const data = await res.json();
      setModels((prev) => prev.map((m) => (m.id === entry.id ? data.model : m)));
    }
  };

  const handleDelete = async (id) => {
    const res = await fetch(`/api/model-show/${id}`, { method: "DELETE" });
    if (res.ok) {
      setModels((prev) => prev.filter((m) => m.id !== id));
    }
  };

  const filteredCandidates = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return candidates.filter((c) => {
      if (pickerFilter !== "all" && c.sourceType !== pickerFilter) return false;
      if (!q) return true;
      return (
        String(c.modelId || "").toLowerCase().includes(q) ||
        String(c.displayName || "").toLowerCase().includes(q)
      );
    });
  }, [candidates, pickerFilter, pickerQuery]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-text-main">Model Showcase</h1>
          <p className="text-xs text-text-muted">
            Curated models published on the public landing page and returned by GET /v1/models.
          </p>
        </div>
        <Button onClick={openPicker}>Add from Providers / Combos</Button>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}

      {showPicker && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-semibold text-text-main">Select Models to Publish</h2>
            <Button variant="ghost" onClick={() => setShowPicker(false)}>Close</Button>
          </div>
          <div className="flex flex-wrap gap-2 mb-3">
            {["all", "provider", "media-provider", "combo"].map((src) => (
              <button
                key={src}
                type="button"
                onClick={() => setPickerFilter(src)}
                className={`px-3 py-1.5 rounded-lg text-xs border ${
                  pickerFilter === src
                    ? "bg-primary text-white border-primary"
                    : "border-border text-text-muted"
                }`}
              >
                {src}
              </button>
            ))}
            <input
              type="search"
              value={pickerQuery}
              onChange={(e) => setPickerQuery(e.target.value)}
              placeholder="Filter candidate..."
              className="flex-1 min-w-[180px] px-3 py-1.5 text-xs rounded-lg border border-border bg-bg"
            />
          </div>
          {loadingCandidates ? (
            <p className="text-xs text-text-muted py-4">Loading candidates...</p>
          ) : (
            <div className="max-h-72 overflow-y-auto flex flex-col gap-1.5">
              {filteredCandidates.slice(0, 150).map((c) => (
                <div
                  key={c.modelId}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-border"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-mono text-text-main truncate">{c.modelId}</div>
                    <div className="text-[10px] text-text-muted">
                      {c.sourceType} · {c.category}
                    </div>
                  </div>
                  <Button
                    disabled={c.selected}
                    onClick={() => handleAdd(c)}
                  >
                    {c.selected ? "Added" : "Add"}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Card>
        {loading ? (
          <p className="text-sm text-text-muted">Loading...</p>
        ) : models.length === 0 ? (
          <p className="text-sm text-text-muted">
            No models in model_show yet. Click &ldquo;Add from Providers / Combos&rdquo; to curate.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {models.map((m) => (
              <div
                key={m.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 rounded-lg border border-border"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-mono text-text-main truncate">{m.modelId}</div>
                  <div className="text-xs text-text-muted">
                    {m.sourceType} · {m.category} {m.isActive ? "· Active" : "· Hidden"}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="ghost" onClick={() => handleToggleActive(m)}>
                    {m.isActive ? "Hide" : "Show"}
                  </Button>
                  <Button variant="ghost" onClick={() => handleDelete(m.id)}>
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
