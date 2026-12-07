"use client";

import { useEffect, useRef, useState } from "react";

// Group bar for API keys and Model Studio.
// - click a chip to filter
// - long-press (or right-click) a chip for Rename / Delete
// - type a name and hit Add (or Enter) to create, no dialog, no "move" flow
export default function GroupChips({
  groups = [],
  active = "__all",
  onSelect,
  onCreate,
  onRename,
  onDelete,
  allLabel = "All",
  showNone = false,
}) {
  const [draft, setDraft] = useState("");
  const [menu, setMenu] = useState(null); // { group, x, y }
  const [renaming, setRenaming] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const pressTimer = useRef(null);
  const longPressed = useRef(false);

  useEffect(() => () => clearTimeout(pressTimer.current), []);

  useEffect(() => {
    if (!menu) return undefined;
    const close = () => setMenu(null);
    const onKey = (e) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const startPress = (group, e) => {
    longPressed.current = false;
    clearTimeout(pressTimer.current);
    const x = e.clientX || 0;
    const y = e.clientY || 0;
    pressTimer.current = setTimeout(() => {
      longPressed.current = true;
      setMenu({ group, x, y });
    }, 500);
  };

  const endPress = () => clearTimeout(pressTimer.current);

  const submitCreate = () => {
    const name = draft.trim();
    if (!name) return;
    onCreate?.(name);
    setDraft("");
  };

  const submitRename = () => {
    const name = renameDraft.trim();
    if (name && name !== renaming) onRename?.(renaming, name);
    setRenaming(null);
    setRenameDraft("");
  };

  const chipClass = (selected) =>
    `rounded-full px-3 py-1 text-xs transition-colors ${
      selected ? "bg-primary/15 text-primary font-medium" : "text-text-muted hover:bg-surface-2 hover:text-text-main"
    }`;

  return (
    <div className="mb-3 flex flex-wrap items-center gap-1.5 select-none">
      <button type="button" onClick={() => onSelect?.("__all")} className={chipClass(active === "__all")}>
        {allLabel}
      </button>
      {showNone && (
        <button type="button" onClick={() => onSelect?.("")} className={chipClass(active === "")}>
          No group
        </button>
      )}

      {groups.map((g) => (
        renaming === g ? (
          <input
            key={g}
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={submitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitRename();
              if (e.key === "Escape") { setRenaming(null); setRenameDraft(""); }
            }}
            className="w-36 rounded-full border border-border bg-surface-2 px-3 py-1 text-xs text-text-main outline-none focus:border-primary"
          />
        ) : (
          <button
            key={g}
            type="button"
            onClick={() => {
              if (!longPressed.current) onSelect?.(g);
            }}
            onPointerDown={(e) => startPress(g, e)}
            onPointerUp={endPress}
            onPointerLeave={endPress}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ group: g, x: e.clientX, y: e.clientY });
            }}
            className={chipClass(active === g)}
            title="Long-press for rename or delete"
          >
            {g}
          </button>
        )
      ))}

      <div className="ml-1 inline-flex items-center gap-1 rounded-full border border-dashed border-border pl-3 pr-1 py-0.5">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") submitCreate(); }}
          placeholder="New group name"
          className="w-28 bg-transparent text-xs text-text-main outline-none placeholder:text-text-muted/70 py-1"
        />
        <button
          type="button"
          onClick={submitCreate}
          className="flex items-center justify-center rounded-full px-1.5 py-0.5 text-text-muted hover:text-text-main"
          title="Create group"
        >
          <span className="material-symbols-outlined text-[16px]">add</span>
        </button>
      </div>

      {menu && (
        <div
          className="fixed z-50 min-w-[140px] rounded-lg border border-border bg-surface p-1 shadow-[var(--elev-2)]"
          style={{ left: Math.min(menu.x, (typeof window !== "undefined" ? window.innerWidth : 800) - 160), top: menu.y + 6 }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="block w-full rounded-md px-2 py-1.5 text-left text-xs text-text-main hover:bg-surface-2"
            onClick={() => {
              setRenaming(menu.group);
              setRenameDraft(menu.group);
              setMenu(null);
            }}
          >
            Rename
          </button>
          <button
            type="button"
            className="block w-full rounded-md px-2 py-1.5 text-left text-xs text-danger hover:bg-danger/10"
            onClick={() => {
              onDelete?.(menu.group);
              setMenu(null);
            }}
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}
