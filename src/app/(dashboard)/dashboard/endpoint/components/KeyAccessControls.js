"use client";

// Per-API-key access control on the Endpoint page.
// "Restrict access" toggle per key; when on, the key may call only the listed
// combos/models, shown as removable badges. Entries are picked with the same
// shared ModelSelectModal the combo editor uses (combos first, then models).
import { useState } from "react";
import PropTypes from "prop-types";
import { Toggle, ModelSelectModal } from "@/shared/components";

export default function KeyAccessControls({ apiKey, onChange, onRequestRestrict }) {
  const access = apiKey.access || { restricted: false, allow: [] };
  const [pickerOpen, setPickerOpen] = useState(false);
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

  const setAllow = (allow) => onChange({ restricted: true, allow });
  const add = (model) => {
    const value = model?.value;
    if (value && !access.allow.some((e) => e.toLowerCase() === value.toLowerCase())) setAllow([...access.allow, value]);
  };
  const remove = (value) => setAllow(access.allow.filter((e) => e !== value));

  return (
    <div className="mt-3" data-testid="key-access">
      <div className="flex items-center gap-2">
        <Toggle
          size="sm"
          checked={access.restricted}
          label="Restrict access"
          onChange={(checked) => (checked ? onRequestRestrict() : onChange({ restricted: false, allow: access.allow }))}
        />
        <span className="font-mono text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
          {access.restricted ? "allowlist on" : "all combos + models"}
        </span>
      </div>
      {access.restricted && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {access.allow.length === 0 && (
            <span className="rounded-[2px] border-2 border-[#ff7657] bg-[#ff7657]/15 px-2 py-1 font-mono text-[10px] font-black uppercase tracking-[0.1em] text-[#b3341c]">
              empty allowlist — key calls nothing
            </span>
          )}
          {access.allow.map((entry) => (
            <span
              key={entry}
              className="flex items-center gap-1 rounded-[2px] border-2 border-text-main bg-[#fff1bf] px-2 py-0.5 font-mono text-[11px] font-bold text-text-main shadow-[1px_1px_0_var(--neo-ink)]"
            >
              {entry}
              <button
                onClick={() => remove(entry)}
                className="flex items-center text-text-muted transition-colors hover:text-[#ff7657]"
                title={`Remove ${entry}`}
                aria-label={`Remove ${entry}`}
              >
                <span className="material-symbols-outlined leading-none" style={{ fontSize: "13px" }}>close</span>
              </button>
            </span>
          ))}
          <button
            onClick={openPicker}
            className="flex items-center gap-1 rounded-[2px] border-2 border-dashed border-text-main bg-transparent px-2 py-0.5 font-mono text-[10px] font-black uppercase tracking-[0.1em] text-text-main transition-colors hover:bg-[#c8ee68]"
          >
            <span className="material-symbols-outlined leading-none" style={{ fontSize: "13px" }}>add</span>
            add combo / model
          </button>
        </div>
      )}
      {pickerOpen && (
        <ModelSelectModal
          isOpen={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={add}
          onDeselect={(model) => remove(access.allow.find((e) => e.toLowerCase() === String(model?.value).toLowerCase()))}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title={`Allowed for "${apiKey.name}"`}
          addedModelValues={access.allow}
          closeOnSelect={false}
        />
      )}
    </div>
  );
}

KeyAccessControls.propTypes = {
  apiKey: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string,
    access: PropTypes.shape({ restricted: PropTypes.bool, allow: PropTypes.arrayOf(PropTypes.string) }),
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  onRequestRestrict: PropTypes.func.isRequired,
};
