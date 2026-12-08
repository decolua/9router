"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

const SOURCES = [["file", "Local file"], ["github", "GitHub link"], ["text", "Paste text"]];

export default function SkillsPage() {
  const [skills, setSkills] = useState([]);
  const [models, setModels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [name, setName] = useState("");
  const [source, setSource] = useState("file");
  const [fileName, setFileName] = useState("");
  const [url, setUrl] = useState("");
  const [content, setContent] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [picked, setPicked] = useState([]);
  const [modelQuery, setModelQuery] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [skillsRes, studioRes, combosRes] = await Promise.all([
        fetch("/api/skills", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/model-editor", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ models: [] })),
        fetch("/api/combos", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ combos: [] })),
      ]);
      setSkills(skillsRes.skills || []);
      const names = [
        ...(studioRes.models || []).map((m) => m.callName),
        ...(combosRes.combos || []).map((c) => c.name),
      ].filter(Boolean);
      setModels([...new Set(names)].sort());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
  }, [models, modelQuery]);

  const onFile = async (file) => {
    if (!file) return;
    setFileName(file.name);
    setError("");
    const text = await file.text();
    setContent(text.slice(0, 200_000));
    setLoaded(true);
  };

  const loadFromGithub = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/skills/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceUrl: url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "Could not load that link"); setLoaded(false); return; }
      setContent(data.content || "");
      setLoaded(true);
    } finally {
      setBusy(false);
    }
  };

  const togglePick = (m) => {
    setPicked((p) => (p.includes(m) ? p.filter((x) => x !== m) : [...p, m]));
  };

  const reset = () => {
    setName(""); setUrl(""); setContent(""); setLoaded(false); setFileName("");
    setPicked([]); setModelQuery(""); setSource("file"); setError("");
  };

  const close = () => { reset(); setOpen(false); };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          content: source === "text" || source === "file" ? content : "",
          models: picked,
          sourceType: source,
          sourceUrl: source === "github" ? url : "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "Could not save the skill"); return; }
      close();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id) => {
    if (!window.confirm("Delete this skill? Models keep working without it.")) return;
    await fetch(`/api/skills/${id}`, { method: "DELETE" });
    await load();
  };

  const canSave = name.trim() && (source === "github" ? !!url.trim() && loaded : !!content.trim());

  return (
    <div className="sk-root">
      <div className="sk-head">
        <Button size="sm" icon="add" onClick={() => setOpen(true)}>New skill</Button>
      </div>

      {open && (
        <div className="sk-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
          <div className="sk-modal" role="dialog" aria-modal="true">
            <div className="sk-modal-head">
              <p className="sk-modal-title">New skill</p>
              <button type="button" className="sk-del" onClick={close} title="Close">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="sk-field">
              <label>Skill name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Senior reviewer" />
            </div>

            <div className="sk-field">
              <label>Source</label>
              <div className="sk-tabs">
                {SOURCES.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={source === id ? "is-active" : ""}
                    onClick={() => { setSource(id); setContent(""); setLoaded(false); setError(""); }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {source === "file" && (
                <div className="sk-file-row">
                  <label className="sk-file-btn">
                    <span className="material-symbols-outlined">upload_file</span>
                    Upload file
                    <input
                      type="file"
                      accept=".md,.txt,.json,.yaml,.yml"
                      onChange={(e) => onFile(e.target.files?.[0])}
                    />
                  </label>
                  <span className="sk-hint">{fileName || "No file selected"}</span>
                </div>
              )}

              {source === "github" && (
                <div className="sk-file-row">
                  <input
                    value={url}
                    onChange={(e) => { setUrl(e.target.value); setLoaded(false); }}
                    placeholder="https://github.com/user/repo/blob/main/skill.md"
                  />
                  <Button size="sm" variant="secondary" icon="download" onClick={loadFromGithub} loading={busy} disabled={!url.trim()}>Load</Button>
                </div>
              )}

              {source === "text" && (
                <textarea
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="Skill instructions, markdown is fine"
                  rows={6}
                />
              )}

              {source !== "text" && loaded && content && (
                <pre className="sk-preview-box">{content.slice(0, 4000)}{content.length > 4000 ? "\n…" : ""}</pre>
              )}
              <p className="sk-hint">
                {source === "text" ? `${content.length} characters` : loaded ? `${content.length} characters loaded, read only` : "Content appears here after loading"}
              </p>
            </div>

            <div className="sk-field">
              <label>Attach to models</label>
              <input value={modelQuery} onChange={(e) => setModelQuery(e.target.value)} placeholder="Filter models" />
              <div className="sk-picks">
                {!filteredModels.length && <span className="sk-hint">No custom models or combos yet.</span>}
                {filteredModels.map((m) => (
                  <button key={m} type="button" className={picked.includes(m) ? "is-active" : ""} onClick={() => togglePick(m)}>
                    {m}
                  </button>
                ))}
              </div>
            </div>

            {error && <p className="sk-error">{error}</p>}

            <div className="sk-actions">
              <Button size="sm" variant="ghost" onClick={close}>Cancel</Button>
              <Button size="sm" icon="save" onClick={submit} loading={busy} disabled={!canSave}>Save skill</Button>
            </div>
          </div>
        </div>
      )}

      {loading && <Card className="sk-empty">Loading skills<span className="animate-pulse">…</span></Card>}
      {!loading && !skills.length && (
        <Card className="sk-empty">
          <span className="material-symbols-outlined">psychology_alt</span>
          <p>No skills yet. Import a markdown file or paste a GitHub link, name it, and pick the models it should shape.</p>
        </Card>
      )}

      <div className="sk-grid">
        {skills.map((s) => (
          <Card key={s.id} padding="sm" className="sk-card">
            <div className="sk-card-top">
              <span className="sk-badge">
                <span className="material-symbols-outlined">auto_awesome</span>
                {s.sourceType === "github" ? "GitHub" : s.sourceType === "file" ? "File" : "Text"}
              </span>
              <button type="button" className="sk-del" onClick={() => remove(s.id)} title="Delete skill">
                <span className="material-symbols-outlined">delete</span>
              </button>
            </div>
            <p className="sk-name">{s.name}</p>
            <p className="sk-preview">{s.content.slice(0, 220)}{s.content.length > 220 ? "…" : ""}</p>
            <div className="sk-models">
              {(s.models || []).length
                ? s.models.map((m) => <span key={m}>{m}</span>)
                : <span className="sk-muted">Not attached</span>}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
