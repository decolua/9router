"use client";

import PropTypes from "prop-types";

// One picker for every "move to group" action. A centered sheet avoids the
// clipping and outside-click problems the old in-card dropdowns had on mobile.
export default function GroupPickerModal({ isOpen, title, options = [], current = "", onSelect, onRemove, onNew, onClose }) {
  if (!isOpen) return null;
  return (
    <div className="dlg-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="group-modal" role="dialog" aria-modal="true">
        <div className="group-modal-head">
          <p className="group-modal-title">{title}</p>
          <button type="button" className="group-modal-close" onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        <div className="group-modal-list">
          {options.length === 0 && <p className="group-modal-empty">No groups yet. Create one below.</p>}
          {options.map((g) => (
            <button
              key={g}
              type="button"
              className={"group-modal-item" + ((current || "") === g ? " is-current" : "")}
              onClick={() => onSelect(g)}
            >
              <span className="material-symbols-outlined">folder</span>
              <span className="group-modal-label">{g}</span>
              {(current || "") === g && <span className="material-symbols-outlined">check</span>}
            </button>
          ))}
        </div>
        <div className="group-modal-foot">
          {current && onRemove && (
            <button type="button" className="group-modal-remove" onClick={onRemove}>Remove from group</button>
          )}
          {onNew && (
            <button type="button" className="group-modal-new" onClick={onNew}>
              <span className="material-symbols-outlined">create_new_folder</span>
              New group
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

GroupPickerModal.propTypes = {
  isOpen: PropTypes.bool,
  title: PropTypes.string,
  options: PropTypes.arrayOf(PropTypes.string),
  current: PropTypes.string,
  onSelect: PropTypes.func.isRequired,
  onRemove: PropTypes.func,
  onNew: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
