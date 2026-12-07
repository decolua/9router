"use client";

import { useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

// Full changelog surface: every section of the local CHANGELOG.md, parsed into
// release cards. The modal is a quick peek; this page is the complete record.

const CATEGORY_META = {
  Features: { icon: "auto_awesome", tint: "rgba(155,163,177,0.14)", color: "#c8cdd6" },
  Fixes: { icon: "task_alt", tint: "rgba(155,163,177,0.12)", color: "#c8cdd6" },
  Internal: { icon: "experiment", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Removed: { icon: "delete_sweep", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Changed: { icon: "tune", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  UI: { icon: "palette", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Performance: { icon: "speed", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Security: { icon: "verified_user", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
  Docs: { icon: "library_books", tint: "rgba(155,163,177,0.10)", color: "#a7adb6" },
};

function formatHead(title) {
  const m = String(title).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { label: title, date: "" };
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const rest = String(title).replace(/^[\d-]+\s*·?\s*/, "").trim();
  return { label: date, date: rest };
}

function parseChangelog(md) {
  const sections = [];
  let cur = null;
  let cat = null;
  for (const line of String(md || "").split("\n")) {
    const head = line.match(/^#\s+(.+?)\s*$/);
    const sub = line.match(/^##\s+(.+?)\s*$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (head) {
      cur = { title: head[1], cats: [] };
      sections.push(cur);
      cat = null;
      continue;
    }
    if (!cur) continue;
    if (sub) {
      cat = { name: sub[1], items: [] };
      cur.cats.push(cat);
      continue;
    }
    if (bullet && cat) {
      const raw = bullet[1];
      const scope = raw.match(/^\*\*(.+?)\*\*\s*:?\s*(.*)$/);
      if (scope && !line.startsWith("   ") && !line.startsWith("\t")) {
        const [, name, rest] = scope;
        const last = cat.items[cat.items.length - 1];
        if (last && last.scope === name) {
          if (rest) last.details.push(rest);
        } else {
          cat.items.push({ scope: name, text: rest || "", details: [] });
        }
      } else if (cat.items.length) {
        cat.items[cat.items.length - 1].details.push(raw);
      } else {
        cat.items.push({ scope: "", text: raw.replace(/^\*\*(.+?)\*\*\s*:?\s*/, "$1: "), details: [] });
      }
    }
  }
  return sections;
}

export default function ChangelogPage() {
  const [sources, setSources] = useState(null);
  const [active, setActive] = useState("serenhope");
  const [openCards, setOpenCards] = useState(() => new Set([0]));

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
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">history_edu</span>
            Changelog
          </h1>
          <p className="text-sm text-text-muted mt-1">
            Every release of this instance, newest first. Nothing is summarized away.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant={active === "serenhope" ? "primary" : "secondary"} onClick={() => setActive("serenhope")}>
            This fork
          </Button>
          <Button size="sm" variant={active === "decolua" ? "primary" : "secondary"} onClick={() => setActive("decolua")}>
            Upstream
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
        {sections.map((section, i) => {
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
      </div>
    </div>
  );
}
