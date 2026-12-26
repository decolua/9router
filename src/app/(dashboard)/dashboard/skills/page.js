"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import { uiConfirm } from "@/shared/ui/dialogBus";
import ModelSelectModal from "@/shared/components/ModelSelectModal";

const SOURCES = [["file", "Local file"], ["github", "GitHub link"], ["text", "Paste text"]];

export default function SkillsPage() {
  const [skills, setSkills] = useState([]);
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
  const [repoSkills, setRepoSkills] = useState([]);
  const [repoMeta, setRepoMeta] = useState(null);
  const [attach, setAttach] = useState(null);
  const [attachPick, setAttachPick] = useState([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const skillsRes = await fetch("/api/skills", { cache: "no-store" }).then((r) => r.json());
      setSkills(skillsRes.skills || []);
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
      if (Array.isArray(data.skills) && data.skills.length) {
        setRepoSkills(data.skills);
        setRepoMeta({ repo: data.repo, branch: data.branch });
        setContent(data.skills[0].content || "");
        setLoaded(true);
        return;
      }
      setRepoSkills([]);
      setRepoMeta(null);
      setContent(data.content || "");
      setLoaded(true);
    } finally {
      setBusy(false);
    }
  };

  const openAttach = (skill) => {
    setAttach(skill);
    setAttachPick(skill.models || []);
  };

  const persistModels = async (id, list) => {
    await fetch(`/api/skills/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: list }),
    });
    await load();
  };

  const pickModel = (value) => {
    const m = typeof value === "string" ? value : value?.value || value?.name;
    if (!attach || !m || attachPick.includes(m)) return;
    const next = [...attachPick, m];
    setAttachPick(next);
    persistModels(attach.id, next);
  };

  const unpickModel = (value) => {
    const m = typeof value === "string" ? value : value?.value || value?.name;
    if (!attach || !m) return;
    const next = attachPick.filter((x) => x !== m);
    setAttachPick(next);
    persistModels(attach.id, next);
  };

  const reset = () => {
    setName(""); setUrl(""); setContent(""); setLoaded(false); setFileName("");
    setSource("file"); setError(""); setRepoSkills([]); setRepoMeta(null);
  };

  const close = () => { reset(); setOpen(false); };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (source === "github" && repoSkills.length) {
        for (const s of repoSkills) {
          const res = await fetch("/api/skills", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: s.name,
              content: s.content,
              models: [],
              sourceType: "github",
              sourceUrl: s.url,
            }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            setError(data.error || `Could not import ${s.name}`);
            await load();
            return;
          }
        }
        close();
        await load();
        return;
      }
      const res = await fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          content: source === "github" && content ? content : source === "text" || source === "file" ? content : "",
          models: [],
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
    if (!(await uiConfirm("Delete this skill? Models keep working without it."))) return;
    await fetch(`/api/skills/${id}`, { method: "DELETE" });
    await load();
  };

  const canSave = source === "github"
    ? repoSkills.length > 0 || (!!name.trim() && !!url.trim() && loaded && !!content.trim())
    : !!name.trim() && !!content.trim();

  return (
    <div className="sk-root">
      <header className="st-hero">
        <div className="st-hero-copy">
          <p className="st-eyebrow">Skill Studio</p>
          <h1 className="st-title">Teach a model a skill</h1>
          <p className="st-sub">
            Import a SKILL.md from a GitHub repository, upload a file or paste instructions. Then pick the models that should follow it.
          </p>
        </div>
        <div className="st-hero-side">
          <span className="st-chip"><span className="material-symbols-outlined">folder_open</span>{skills.length} skill{skills.length === 1 ? "" : "s"}</span>
          <Button size="sm" icon="add" onClick={() => setOpen(true)}>New skill</Button>
        </div>
      </header>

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
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={repoSkills.length ? "Names come from each SKILL.md" : "e.g. Senior reviewer"}
                disabled={repoSkills.length > 0}
              />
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
                    placeholder="https://github.com/obra/superpowers"
                  />
                  <Button size="sm" variant="secondary" icon="download" onClick={loadFromGithub} loading={busy} disabled={!url.trim()}>Load</Button>
                </div>
              )}

              {source === "github" && repoSkills.length > 0 && (
                <div className="sk-found">
                  <p className="sk-found-head">
                    <span className="material-symbols-outlined">folder_open</span>
                    {repoSkills.length} skill{repoSkills.length === 1 ? "" : "s"} in {repoMeta?.repo || "that repository"}
                    {repoMeta?.branch ? ` (${repoMeta.branch})` : ""}
                  </p>
                  <ul>
                    {repoSkills.map((s) => (
                      <li key={s.path}>
                        <span className="sk-found-name">{s.name}</span>
                        <span className="sk-found-path">{s.path}</span>
                      </li>
                    ))}
                  </ul>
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

              {source !== "text" && !repoSkills.length && loaded && content && (
                <pre className="«redacted:sk-…»">{content.slice(0, 4000)}{content.length > 4000 ? "\n…" : ""}</pre>
              )}
              <p className="sk-hint">
                {source === "text"
                  ? `${content.length} characters`
                  : repoSkills.length
                    ? "Every SKILL.md and skills.md in the repository is imported, one skill each"
                    : loaded
                      ? `${content.length} characters loaded, read only`
                      : "Content appears here after loading"}
              </p>
            </div>

            {error && <p className="sk-error">{error}</p>}

            <div className="sk-actions">
              <Button size="sm" variant="ghost" onClick={close}>Cancel</Button>
              <Button size="sm" icon="save" onClick={submit} loading={busy} disabled={!canSave}>
                {repoSkills.length ? `Import ${repoSkills.length} skills` : "Save skill"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {attach && (
        <ModelSelectModal
          allowProviderWildcard
          isOpen
          onClose={() => setAttach(null)}
          onSelect={pickModel}
          onDeselect={unpickModel}
          title={`Models for ${attach.name}`}
          size="full"
          addedModelValues={attachPick}
          closeOnSelect={false}
        />
      )}

      {loading && <Card className="sk-empty">Loading skills<span className="animate-pulse">…</span></Card>}
      {!loading && !skills.length && (
        <div className="sk-empty sk-onboard">
          <span className="sk-onboard-icon material-symbols-outlined">psychology_alt</span>
          <div className="sk-onboard-copy">
            <p className="sk-onboard-title">No skills installed yet</p>
            <p className="sk-onboard-sub">
              A skill is a markdown brief that rides along with the requests of the models you attach it to.
            </p>
            <div className="sk-onboard-steps">
              <span><b>1</b>Choose a source</span>
              <span><b>2</b>Name the skill</span>
              <span><b>3</b>Pick the models</span>
            </div>
            <button type="button" className="sk-onboard-cta" onClick={() => setOpen(true)}>
              <span className="material-symbols-outlined">add</span>
              Create your first skill
            </button>
          </div>
        </div>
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
                : <span className="sk-muted">No models attached</span>}
            </div>
            <button type="button" className="sk-attach" onClick={() => openAttach(s)}>
              <span className="material-symbols-outlined">tune</span>
              {(s.models || []).length ? "Edit attached models" : "Attach to models"}
            </button>
          </Card>
        ))}
      </div>
    </div>
  );
}
