"use client";

import { useEffect, useState } from "react";
import { uiPrompt } from "@/shared/ui/dialogBus";

// Group bar for API keys and Model Studio.
// - click a chip to filter
// - the manage button opens a centered sheet with rename and delete per group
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
  const [manageOpen, setManageOpen] = useState(false);

  useEffect(() => {
    if (!manageOpen) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setManageOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [manageOpen]);

  const submitCreate = () => {
    const name = draft.trim();
    if (!name) return;
    onCreate?.(name);
    setDraft("");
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
        <button
          key={g}
          type="button"
          onClick={() => onSelect?.(g)}
          className={chipClass(active === g)}
        >
          {g}
        </button>
      ))}

      <button
        type="button"
        onClick={() => setManageOpen(true)}
        className="group-manage-btn"
        title="Manage groups"
        aria-label="Manage groups"
      >
        <span className="material-symbols-outlined">more_horiz</span>
      </button>

      <div className="group-new-pill">
        <span className="material-symbols-outlined group-new-icon">create_new_folder</span>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") submitCreate(); }}
          placeholder="New group name"
          className="group-new-input"
        />
        <button
          type="button"
          onClick={submitCreate}
          className="group-new-btn"
          title="Create group"
        >
          <span className="material-symbols-outlined text-[16px]">add</span>
        </button>
      </div>

      {manageOpen && (
        <div className="group-manage-overlay">
          <div className="group-modal" role="dialog" aria-modal="true">
            <div className="group-modal-head">
              <p className="group-modal-title">Manage groups</p>
              <button type="button" className="group-modal-close" onClick={() => setManageOpen(false)} aria-label="Close">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <div className="group-modal-list">
              {groups.length === 0 && (
                <p className="group-modal-empty">No groups yet. Create one from the field at the end of the bar.</p>
              )}
              {groups.map((g) => (
                <div key={g} className="group-manage-row">
                  <span className="group-modal-label">{g}</span>
                  <button
                    type="button"
                    className="group-manage-icon"
                    title="Rename group"
                    onClick={async () => {
                      const name = ((await uiPrompt("Rename group", g)) || "").trim();
                      if (name && name !== g) onRename?.(g, name);
                    }}
                  >
                    <span className="material-symbols-outlined">edit</span>
                  </button>
                  <button
                    type="button"
                    className="group-manage-icon is-danger"
                    title="Delete group"
                    onClick={() => { setManageOpen(false); onDelete?.(g); }}
                  >
                    <span className="material-symbols-outlined">delete</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
