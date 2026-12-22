"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { Button, ModelSelectModal, SegmentedControl } from "@/shared/components";
import { updateSelection } from "./keyAccessDraft";
import styles from "./KeyEditor.module.css";

const SCOPES = [
  { value: "all", label: "All models" },
  { value: "selected", label: "Selected only" },
];

export function KeyAccessSummary({ access, onEdit }) {
  const count = access?.allow?.length || 0;
  const denied = access?.restricted && count === 0;
  return (
    <button
      type="button"
      className={`text-xs hover:underline ${denied ? "font-medium text-danger" : "text-text-muted hover:text-text-main"}`}
      onClick={onEdit}
      title={count ? access.allow.join(", ") : "Edit model access"}
    >
      {!access?.restricted ? "All models" : denied ? "No models allowed" : `Selected only · ${count}`}
    </button>
  );
}

// Draft only. Nothing changes on the server until the key editor is saved.
export default function KeyAccessControls({ access, onChange, pickerOpen, setPickerOpen }) {
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});

  const openPicker = async () => {
    setPickerOpen(true);
    // Same sources the combo editor feeds the picker with.
    try {
      const [providersRes, aliasRes] = await Promise.all([fetch("/api/providers"), fetch("/api/models/alias")]);
      if (providersRes.ok) setActiveProviders((await providersRes.json()).connections || []);
      if (aliasRes.ok) setModelAliases((await aliasRes.json()).aliases || {});
    } catch (error) {
      console.log("Error loading picker data:", error);
    }
  };

  const select = (models, selected) => {
    onChange({ restricted: true, allow: updateSelection(access.allow, models, selected) });
  };

  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4" data-testid="key-access">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-main">Model access</span>
        <SegmentedControl
          size="sm"
          ariaLabel="Model access"
          options={SCOPES}
          value={access.restricted ? "selected" : "all"}
          onChange={(scope) => onChange({ ...access, restricted: scope === "selected" })}
          className={styles.segments}
        />
      </div>
      {access.restricted && (
        <div className="flex flex-wrap items-center gap-1.5">
          {access.allow.length === 0 && (
            <p role="status" className="w-full text-xs text-warning">
              No combos or models selected. This key will not be able to make requests.
            </p>
          )}
          {access.allow.map((entry) => (
            <span key={entry} className="flex max-w-full items-center gap-1 rounded-xl bg-brand-500/10 pl-2.5 font-mono text-xs text-text-main">
              <span className="break-all">{entry}</span>
              <button
                type="button"
                onClick={() => select([{ value: entry }], false)}
                className="grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:text-danger"
                aria-label={`Remove ${entry}`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </span>
          ))}
          <Button size="sm" variant="secondary" icon="add" onClick={openPicker}>
            Add combo or model
          </Button>
        </div>
      )}
      {/* The picker must be outside the inert, scrollable parent dialog. */}
      {pickerOpen && createPortal(
        <ModelSelectModal
          isOpen
          onClose={() => setPickerOpen(false)}
          onSelect={(model) => select([model], true)}
          onDeselect={(model) => select([model], false)}
          onSelectBatch={(models) => select(models, true)}
          onDeselectBatch={(models) => select(models, false)}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Allowed combos and models"
          addedModelValues={access.allow}
          closeOnSelect={false}
        />,
        document.body
      )}
    </div>
  );
}

const accessShape = PropTypes.shape({
  restricted: PropTypes.bool.isRequired,
  allow: PropTypes.arrayOf(PropTypes.string).isRequired,
});
KeyAccessSummary.propTypes = { access: accessShape, onEdit: PropTypes.func.isRequired };
KeyAccessControls.propTypes = {
  access: accessShape.isRequired,
  onChange: PropTypes.func.isRequired,
  pickerOpen: PropTypes.bool.isRequired,
  setPickerOpen: PropTypes.func.isRequired,
};
