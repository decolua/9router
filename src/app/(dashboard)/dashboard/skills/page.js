"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

export default function SkillsPage() {
  const [skills, setSkills] = useState([]);
  const [models, setModels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [name, setName] = useState("");
  const [source, setSource] = useState("file");
  const [url, setUrl] = useState("");
  const [content, setContent] = useState("");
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

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
  }, [models, modelQuery]);

  const onFile = async (file) => {
    if (!file) return;
    setContent(await file.text());
  };

  const togglePick = (m) => {
    setPicked((p) => (p.includes(m) ? p.filter((x) => x !== m) : [...p, m]));
  };

  const reset = () => {
    setName(""); setUrl(""); setContent(""); setPicked([]); setModelQuery(""); setSource("file"); setError("");
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          content,
          models: picked,
          sourceType: source,
          sourceUrl: source === "github" ? url : "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "Could not save the skill"); return; }
      reset();
      setOpen(false);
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

  return (
    <div className="sk-root">
      <div className="sk-head">
        <div>
          <h1>
            <span className="material-symbols-outlined">psychology_alt</span>
            Skills
          </h1>
          <p>Named instruction packs. Attach one to a model and every call to it carries the skill.</p>
        </div>
        <Button size="sm" icon="add" onClick={() => setOpen((v) => !v)}>{open ? "Close" : "New skill"}</Button>
      </div>

      {open && (
        <Card padding="sm" className="sk-form">
          <div className="sk-field">
            <label>Skill name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Senior reviewer" />
          </div>

          <div className="sk-field">
            <label>Source</label>
            <div className="sk-tabs">
              {[["file", "Local file"], ["github", "GitHub link"], ["text", "Paste text"]].map(([id, label]) => (
                <button key={id} type="button" className={source === id ? "is-active" : ""} onClick={() => setSource(id)}>
                  {label}
                </button>
              ))}
            </div>
            {source === "file" && (
              <input
                type="file"
                accept=".md,.txt,.json,.yaml,.yml"
                onChange={(e) => onFile(e.target.files?.[0])}
                className="sk-file"
              />
            )}
            {source === "github" && (
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/user/repo/blob/main/skill.md" />
            )}
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Skill instructions, markdown is fine"
              rows={5}
            />
            <p className="sk-hint">{content.length} characters loaded</p>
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
            <Button size="sm" variant="ghost" onClick={() => { reset(); setOpen(false); }}>Cancel</Button>
            <Button size="sm" icon="save" onClick={submit} loading={busy} disabled={!name.trim() || !content.trim()}>Save skill</Button>
          </div>
        </Card>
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
