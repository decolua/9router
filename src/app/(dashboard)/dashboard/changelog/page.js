"use client";

import { useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import { APP_CONFIG } from "@/shared/constants/appConfig";
import { CATEGORY_META, mergeChangelog, parseChangelog } from "@/shared/utils/changelogParse";

function releaseTag(group) {
  const rest = group.rest.replace(/^\d+\s*changes?$/i, "").trim();
  return rest || (group.changes ? `${group.changes} changes` : "");
}

function versionTag(key) {
  const m = String(key || "").match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : key;
}

function releaseKey(version) {
  const m = String(version || "").match(/(\d{2})[.\-/](\d{2})[.\-/](\d{4})/);
  return m ? `20${m[3].slice(2)}-${m[2]}-${m[1]}` : "";
}

export default function ChangelogPage() {
  const [sources, setSources] = useState(null);
  const [active, setActive] = useState("serenhope");
  const [openCards, setOpenCards] = useState(() => new Set());
  const [limit, setLimit] = useState(6);
  const [query, setQuery] = useState("");
  const [catFilter, setCatFilter] = useState("all");

  useEffect(() => {
    fetch("/api/changelog", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setSources(d))
      .catch(() => setSources({ ok: false }));
  }, []);

  const parsed = useMemo(() => ({
    serenhope: mergeChangelog(parseChangelog(sources?.custom)),
    decolua: mergeChangelog(parseChangelog(sources?.official)),
  }), [sources]);

  const groups = parsed[active] || [];
  const latest = groups[0];
  const totalChanges = groups.reduce((n, g) => n + g.changes, 0);
  const totalCats = useMemo(() => {
    const set = new Set();
    groups.forEach((g) => g.cats.forEach((c) => set.add(c.name)));
    return set.size;
  }, [groups]);
  const currentKey = releaseKey(APP_CONFIG.release);
  const inUse = !!latest && !!currentKey && latest.key.includes(currentKey);

  useEffect(() => {
    if (latest) setOpenCards(new Set([latest.key]));
  }, [active, sources]); // eslint-disable-line react-hooks/exhaustive-deps

  const catNames = useMemo(() => {
    const counts = new Map();
    groups.forEach((g) => g.cats.forEach((c) => counts.set(c.name, (counts.get(c.name) || 0) + c.items.length)));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [groups]);

  const q = query.trim().toLowerCase();
  const view = useMemo(() => groups.map((g) => {
    let cats = g.cats;
    if (catFilter !== "all") cats = cats.filter((c) => c.name === catFilter);
    if (q) {
      cats = cats
        .map((c) => ({ ...c, items: c.items.filter((it) => `${it.scope} ${it.text} ${it.details.join(" ")}`.toLowerCase().includes(q)) }))
        .filter((c) => c.items.length);
    }
    return { ...g, viewCats: cats, viewCount: cats.reduce((n, c) => n + c.items.length, 0) };
  }).filter((g) => (q || catFilter !== "all" ? g.viewCount > 0 : true)), [groups, q, catFilter]);

  const toggle = (key) => {
    setOpenCards((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandAll = () => setOpenCards(new Set(view.slice(0, limit).map((g) => g.key)));
  const collapseAll = () => setOpenCards(new Set());

  const switchSource = (id) => {
    setActive(id);
    setQuery("");
    setCatFilter("all");
  };

  return (
    <div className="cl2">
      <section className="cl2-hero">
        <div className="cl2-hero-main">
          <span className="cl2-eyebrow">Release ledger</span>
          <h2 className="cl2-hero-title">{latest ? `v${versionTag(latest.key)}` : "No releases"}</h2>
          <p className="cl2-hero-sub">
            {latest
              ? `${latest.label} · ${latest.changes} changes across ${latest.cats.length} categories`
              : "Nothing recorded for this source yet"}
          </p>
          <div className="cl2-hero-tags">
            {latest && <span className="cl2-tag is-live">latest</span>}
            {inUse && <span className="cl2-tag is-ok">in use</span>}
            {latest && latest.titles.length > 1 && <span className="cl2-tag">{latest.titles.length} entries merged</span>}
            <span className="cl2-tag">{active === "serenhope" ? "this instance" : "upstream"}</span>
          </div>
        </div>
        <div className="cl2-hero-stats">
          <div><span>Releases</span><strong>{groups.length}</strong></div>
          <div><span>Changes</span><strong>{totalChanges}</strong></div>
          <div><span>Categories</span><strong>{totalCats}</strong></div>
        </div>
      </section>

      <div className="cl2-bar">
        <div className="cl2-sources">
          {[
            ["serenhope", "Serenhope"],
            ["decolua", "Decolua"],
          ].map(([id, name]) => {
            const top = parsed[id]?.[0];
            const used = !!top && !!currentKey && top.key.includes(currentKey);
            return (
              <button key={id} type="button" className={`cl2-source ${active === id ? "is-active" : ""}`} onClick={() => switchSource(id)}>
                <span className="cl2-source-name">{name}{used && <i>in use</i>}</span>
                <span className="cl2-source-meta">{top ? `v${versionTag(top.key)} · ${top.changes} changes` : "no releases"}</span>
              </button>
            );
          })}
        </div>
        <div className="cl2-search">
          <span className="material-symbols-outlined">search</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search this changelog" aria-label="Search changelog" />
        </div>
        <div className="cl2-tools">
          <button type="button" onClick={expandAll}>Expand</button>
          <button type="button" onClick={collapseAll}>Collapse</button>
        </div>
      </div>

      <div className="cl2-cats">
        <button type="button" className={catFilter === "all" ? "is-active" : ""} onClick={() => setCatFilter("all")}>
          All<span>{totalChanges}</span>
        </button>
        {catNames.map(([name, n]) => (
          <button key={name} type="button" className={catFilter === name ? "is-active" : ""} onClick={() => setCatFilter(catFilter === name ? "all" : name)}>
            {name}<span>{n}</span>
          </button>
        ))}
        {(q || catFilter !== "all") && (
          <span className="cl2-filtered">{view.length} matching release{view.length === 1 ? "" : "s"}</span>
        )}
      </div>

      {sources === null && <Card className="cl2-loading">Loading changelog<span className="animate-pulse">…</span></Card>}
      {sources && !groups.length && <Card className="cl2-loading">No changelog available for this source.</Card>}
      {sources && groups.length > 0 && !view.length && <Card className="cl2-loading">No change matches that filter.</Card>}

      <div className="cl2-list">
        {view.slice(0, limit).map((group, i) => {
          const open = openCards.has(group.key);
          const showCats = q || catFilter !== "all" ? group.viewCats : group.cats;
          return (
            <article key={group.key + i} className={`cl2-rel ${open ? "is-open" : ""} ${i === 0 ? "is-newest" : ""}`}>
              <button type="button" className="cl2-rel-head" onClick={() => toggle(group.key)}>
                <div className="cl2-rel-date">
                  <strong>v{versionTag(group.key)}</strong>
                  <span>{group.label} · {releaseTag(group)}</span>
                </div>
                <div className="cl2-rel-mid">
                  <div className="cl2-rel-tags">
                    {group.titles.length > 1 && <span className="cl2-tag">{group.titles.length} merged</span>}
                    {i === 0 && <span className="cl2-tag is-live">latest</span>}
                  </div>
                  <div className="cl2-rel-counts">
                    {group.cats.map((c) => `${c.items.length} ${c.name.toLowerCase()}`).join(" · ")}
                  </div>
                </div>
                <span className="cl2-rel-badge">{group.changes}</span>
                <span className="material-symbols-outlined cl2-chev">{open ? "expand_less" : "expand_more"}</span>
              </button>

              {open && (
                <div className="cl2-body">
                  {showCats.map((cat) => {
                    const meta = CATEGORY_META[cat.name] || CATEGORY_META.Changed;
                    return (
                      <div key={cat.name} className="cl2-cat">
                        <div className="cl2-cat-head">
                          <span className="cl2-cat-badge" style={{ background: meta.tint, color: meta.color }}>
                            <span className="material-symbols-outlined">{meta.icon}</span>
                            {cat.name}
                          </span>
                          <span className="cl2-cat-n">{cat.items.length}</span>
                        </div>
                        <ul className="cl2-items">
                          {cat.items.map((item, idx) => (
                            <li key={idx}>
                              {item.scope ? (
                                <>
                                  <p className="cl2-item-scope">{item.scope}</p>
                                  {item.text && <p className="cl2-item-text">{item.text}</p>}
                                </>
                              ) : (
                                <p className="cl2-item-text">{item.text}</p>
                              )}
                              {item.details.length > 0 && (
                                <ul className="cl2-item-details">
                                  {item.details.map((d, di) => <li key={di}>{d}</li>)}
                                </ul>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {view.length > limit && (
        <div className="cl2-more">
          <button type="button" onClick={() => setLimit((n) => n + 14)}>Load older releases</button>
          <span>{Math.min(limit, view.length)} of {view.length} shown</span>
        </div>
      )}
    </div>
  );
}
