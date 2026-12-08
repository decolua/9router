"use client";

import { useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import { CATEGORY_META, formatHead, parseChangelog } from "@/shared/utils/changelogParse";

// Full changelog surface: every section of the local CHANGELOG.md, parsed into
// release cards. The modal is a quick peek; this page is the complete record.

export default function ChangelogPage() {
  const [sources, setSources] = useState(null);
  const [active, setActive] = useState("serenhope");
  const [openCards, setOpenCards] = useState(() => new Set([0]));
  const [limit, setLimit] = useState(5);

  useEffect(() => {
    fetch("/api/changelog", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setSources(d))
      .catch(() => setSources({ ok: false }));
  }, []);

  const md = active === "serenhope" ? sources?.custom : sources?.official;
  const sections = useMemo(() => parseChangelog(md), [md]);

  const toggle = (i) => {
    setOpenCards((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-text-muted">
          Every release of this instance, newest first. Nothing is summarized away.
        </p>
        <div className="flex items-center gap-2">
          <Button size="sm" variant={active === "serenhope" ? "primary" : "secondary"} onClick={() => setActive("serenhope")}>
            Serenhope
          </Button>
          <Button size="sm" variant={active === "decolua" ? "primary" : "secondary"} onClick={() => setActive("decolua")}>
            Decolua
          </Button>
        </div>
      </div>

      {sources === null && (
        <Card className="flex items-center justify-center py-10 text-sm text-text-muted">Loading changelog<span className="animate-pulse">…</span></Card>
      )}

      {sources && !sections.length && (
        <Card className="flex items-center justify-center py-10 text-sm text-text-muted">No changelog available for this source.</Card>
      )}

      <div className="flex flex-col gap-3">
        {sections.slice(0, limit).map((section, i) => {
          const { label, date } = formatHead(section.title);
          const open = openCards.has(i);
          return (
            <Card key={section.title + i} padding="sm" className="overflow-hidden">
              <button
                type="button"
                onClick={() => toggle(i)}
                className="flex w-full items-center justify-between gap-3 px-1 py-1.5 text-left"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                    <span className="material-symbols-outlined text-[18px]">event</span>
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-text-main truncate">{label}</p>
                    <p className="text-xs text-text-muted">
                      {date || `${section.cats.reduce((n, c) => n + c.items.length, 0)} changes`}
                    </p>
                  </div>
                </div>
                <span className="material-symbols-outlined text-[18px] text-text-muted">
                  {open ? "expand_less" : "expand_more"}
                </span>
              </button>

              {open && (
                <div className="mt-2 flex flex-col gap-4 px-1 pb-1">
                  {section.cats.map((cat) => {
                    const meta = CATEGORY_META[cat.name] || CATEGORY_META.Changed;
                    return (
                      <div key={cat.name} className="flex flex-col gap-2">
                        <span
                          className="inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider"
                          style={{ background: meta.tint, color: meta.color }}
                        >
                          <span className="material-symbols-outlined text-[13px]">{meta.icon}</span>
                          {cat.name}
                        </span>
                        <ul className="flex flex-col gap-2">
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
              )}
            </Card>
          );
        })}

        {sections.length > limit && (
          <div className="flex items-center justify-center gap-2 py-2">
            <Button size="sm" variant="secondary" onClick={() => setLimit((n) => n + 10)}>
              Load older releases
            </Button>
            <span className="text-xs text-text-muted">showing {Math.min(limit, sections.length)} of {sections.length}</span>
          </div>
        )}
      </div>
    </div>
  );
}
