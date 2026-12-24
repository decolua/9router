"use client";

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import { CATEGORY_META, mergeChangelog, parseChangelog } from "@/shared/utils/changelogParse";

// Release ledger modal: two source tabs, then one ledger card per release with
// its category chips and complete bullets. Skin lives in clean-neo.css (.clm-*).

function versionTag(key) {
  const m = String(key || "").match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : key;
}

export default function ChangelogModal({ isOpen, onClose }) {
  const [sources, setSources] = useState(null);
  const [active, setActive] = useState("serenhope");

  useEffect(() => {
    if (!isOpen) return undefined;
    let alive = true;
    setSources(null);
    fetch("/api/changelog", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (alive) setSources(d); })
      .catch(() => { if (alive) setSources({ ok: false }); });
    return () => { alive = false; };
  }, [isOpen]);

  const md = active === "serenhope" ? sources?.custom : sources?.official;
  const sections = useMemo(() => mergeChangelog(parseChangelog(md)), [md]);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Changelog" size="xl" footer={null}>
      <div className="clm">
        <div className="clm-bar">
          <div className="clm-tabs" role="tablist" aria-label="Changelog source">
            <button
              type="button"
              role="tab"
              aria-selected={active === "serenhope"}
              className={`clm-tab ${active === "serenhope" ? "is-active" : ""}`}
              onClick={() => setActive("serenhope")}
            >
              <span className="material-symbols-outlined">deployed_code</span>
              Serenhope
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={active === "decolua"}
              className={`clm-tab ${active === "decolua" ? "is-active" : ""}`}
              onClick={() => setActive("decolua")}
            >
              <span className="material-symbols-outlined">fork_left</span>
              Decolua
            </button>
          </div>
          <a href="/dashboard/changelog" className="clm-open">
            Open full page
            <span className="material-symbols-outlined">open_in_new</span>
          </a>
        </div>

        {sources === null && (
          <p className="clm-empty">Loading changelog<span className="animate-pulse">…</span></p>
        )}
        {sources && !sections.length && (
          <p className="clm-empty">No changelog available for this source.</p>
        )}

        <div className="clm-list">
          {sections.map((section, i) => (
            <article key={section.key + i} className={`clm-rel ${i === 0 ? "is-newest" : ""}`}>
              <header className="clm-rel-head">
                <span className="clm-rel-ver">v{versionTag(section.key)}</span>
                {i === 0 && <span className="clm-rel-new">latest</span>}
                <span className="clm-rel-meta">
                  {`${section.label} · ${section.changes} changes${section.titles.length > 1 ? ` · ${section.titles.length} entries merged` : ""}`}
                </span>
              </header>

              {section.cats.map((cat) => {
                const meta = CATEGORY_META[cat.name] || CATEGORY_META.Changed;
                return (
                  <section key={cat.name} className="clm-cat">
                    <span className="clm-cat-chip">
                      <span className="material-symbols-outlined">{meta.icon}</span>
                      {cat.name}
                    </span>
                    <ul className="clm-items">
                      {cat.items.map((item, idx) => (
                        <li key={idx}>
                          {item.scope ? (
                            <>
                              <p className="clm-scope">{item.scope}</p>
                              {item.text && <p className="clm-text">{item.text}</p>}
                            </>
                          ) : (
                            <p className="clm-text">{item.text}</p>
                          )}
                          {item.details.length > 0 && (
                            <ul className="clm-details">
                              {item.details.map((d, di) => (
                                <li key={di}>{d}</li>
                              ))}
                            </ul>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </article>
          ))}
        </div>
      </div>
    </Modal>
  );
}

ChangelogModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
};
