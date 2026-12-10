"use client";

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import Button from "./Button";
import { CATEGORY_META, mergeChangelog, parseChangelog } from "@/shared/utils/changelogParse";

// Release notes modal. Same visual language as the Changelog page: one glass
// card per release, category pills, complete bullets. Nothing is summarised.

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
    <Modal isOpen={isOpen} onClose={onClose} title="Changelog" showTrafficLights={false} size="xl" footer={null}>
      <div className="flex flex-col gap-3 px-1 pb-1">
        <div className="flex items-center gap-2">
          <Button size="sm" variant={active === "serenhope" ? "primary" : "secondary"} onClick={() => setActive("serenhope")}>
            Serenhope
          </Button>
          <Button size="sm" variant={active === "decolua" ? "primary" : "secondary"} onClick={() => setActive("decolua")}>
            Decolua
          </Button>
          <a
            href="/dashboard/changelog"
            className="ml-auto text-xs text-text-muted hover:text-text-main inline-flex items-center gap-1"
          >
            Open full page
            <span className="material-symbols-outlined text-[14px]">open_in_new</span>
          </a>
        </div>

        {sources === null && (
          <p className="py-10 text-center text-sm text-text-muted">Loading changelog<span className="animate-pulse">…</span></p>
        )}
        {sources && !sections.length && (
          <p className="py-10 text-center text-sm text-text-muted">No changelog available for this source.</p>
        )}

        <div className="flex max-h-[62vh] flex-col gap-3 overflow-y-auto pr-1">
          {sections.map((section, i) => {
            const { label, rest } = section;
            return (
              <div key={section.key + i} className="neo-panel rounded-[18px] bg-surface p-3">
                <div className="flex items-center gap-3 pb-2">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                    <span className="material-symbols-outlined text-[18px]">event</span>
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-text-main">v{versionTag(section.key)}</p>
                    <p className="text-xs text-text-muted">
                      {`${label} · ${section.changes} changes${section.titles.length > 1 ? ` · ${section.titles.length} entries merged` : ""}`}
                    </p>
                  </div>
                </div>

                <div className="flex flex-col gap-3">
                  {section.cats.map((cat) => {
                    const meta = CATEGORY_META[cat.name] || CATEGORY_META.Changed;
                    return (
                      <div key={cat.name} className="flex flex-col gap-1.5">
                        <span
                          className="inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider"
                          style={{ background: meta.tint, color: meta.color }}
                        >
                          <span className="material-symbols-outlined text-[13px]">{meta.icon}</span>
                          {cat.name}
                        </span>
                        <ul className="flex flex-col gap-1.5">
                          {cat.items.map((item, idx) => (
                            <li key={idx} className="rounded-lg bg-surface-2/60 px-3 py-2">
                              {item.scope ? (
                                <>
                                  <p className="text-[13px] font-semibold text-text-main">{item.scope}</p>
                                  {item.text && <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{item.text}</p>}
                                </>
                              ) : (
                                <p className="text-xs leading-relaxed text-text-main">{item.text}</p>
                              )}
                              {item.details.length > 0 && (
                                <ul className="mt-1.5 flex flex-col gap-1 border-l border-border/60 pl-3">
                                  {item.details.map((d, di) => (
                                    <li key={di} className="text-xs leading-relaxed text-text-muted">{d}</li>
                                  ))}
                                </ul>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

ChangelogModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
};
