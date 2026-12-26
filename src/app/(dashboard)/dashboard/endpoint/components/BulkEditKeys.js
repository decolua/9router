"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal, Input, ModelSelectModal } from "@/shared/components";

/**
 * Bulk edit keys: write one field to every selected key in one call.
 * Each field is opt-in (switch): fields left off are not touched, so the
 * form never rewrites what the user did not mean to change.
 */
export default function BulkEditKeys({ selectedCount, onApply, onClose }) {
  const [fields, setFields] = useState({
    name: { on: false, value: "" },
    group: { on: false, value: "" },
    isActive: { on: false, value: "true" },
    limitKind: { on: false, value: "tokens" },
    tokenLimit: { on: false, value: "" },
    dailyCostLimit: { on: false, value: "" },
    requestLimit: { on: false, value: "" },
    resetInterval: { on: false, value: "never" },
    rpmLimit: { on: false, value: "" },
    tpmLimit: { on: false, value: "" },
    allowedModels: { on: false, value: "" },
    monthlyCostLimit: { on: false, value: "" },
    systemPrompt: { on: false, value: "" },
    permissions: { on: false, value: "" },
    expiresAt: { on: false, value: "" },
  });
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  const toggle = (name) =>
    setFields((prev) => ({ ...prev, [name]: { ...prev[name], on: !prev[name].on } }));
  const setValue = (name, valueOrFn) =>
    setFields((prev) => {
      // Accept a plain value or an updater over the current field value, so
      // rapid successive edits (model picker per-model fallback) chain safely.
      const value = typeof valueOrFn === "function" ? valueOrFn(prev[name]?.value) : valueOrFn;
      return { ...prev, [name]: { ...prev[name], value } };
    });

  // Allowed models is a comma-separated pattern list ("*" = all). The picker
  // edits it as a list; chips and the read-only input echo the raw value.
  const allowedModelsList = () => parsePatternList(fields.allowedModels.value);
  const parsePatternList = (raw) => {
    const s = String(raw || "").trim();
    if (!s || s === "*") return [];
    return s.split(",").map((x) => x.trim()).filter(Boolean);
  };
  const addAllowedModel = (modelVal) => {
    if (!modelVal) return;
    setValue("allowedModels", (prev) => {
      const list = parsePatternList(prev);
      if (list.includes(modelVal)) return prev;
      return list.length ? [...list, modelVal].join(", ") : modelVal;
    });
  };
  // Batch handlers for the model picker's select-all / provider actions: the
  // modal falls back to calling onSelect per model, and each call would re-read
  // the stale comma-separated field and overwrite the previous append, so a
  // provider pick ended up keeping only the last model. Merge in one update.
  const addAllowedModelsBatch = (models) => {
    const list = allowedModelsList();
    const values = (models || []).map((m) => m?.value || m?.name || m).filter(Boolean);
    setValue("allowedModels", [...new Set([...list, ...values])].join(", "));
  };
  const removeAllowedModel = (modelVal) => {
    if (!modelVal) return;
    setValue("allowedModels", (prev) => parsePatternList(prev).filter((m) => m !== modelVal).join(", "));
  };
  const removeAllowedModelsBatch = (models) => {
    const remove = new Set((models || []).map((m) => m?.value || m?.name || m).filter(Boolean));
    setValue("allowedModels", allowedModelsList().filter((m) => !remove.has(m)).join(", "));
  };

  const handleApply = async () => {
    const patch = {};
    for (const [name, { on, value }] of Object.entries(fields)) {
      if (!on) continue;
      if (name === "isActive") {
        patch.isActive = value === "true";
      } else if (name === "limitKind") {
        patch.limitKind = value;
      } else if (name === "tokenLimit" || name === "rpmLimit" || name === "tpmLimit" || name === "requestLimit" || name === "dailyCostLimit" || name === "monthlyCostLimit") {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) {
          setError(`${labelFor(name)} must be a number of 0 or more (0 = unlimited)`);
          return;
        }
        patch[name] = n;
      } else if (name === "name") {
        const template = String(value || "").trim();
        if (!template) {
          setError("Name cannot be empty when enabled");
          return;
        }
        patch.name = template;
      } else if (name === "permissions") {
        const raw = String(value || "").trim();
        if (!raw) {
          setError("Permissions cannot be empty when enabled (use {} for none)");
          return;
        }
        let perms;
        try {
          perms = JSON.parse(raw);
        } catch {
          setError("Permissions must be valid JSON");
          return;
        }
        if (!perms || typeof perms !== "object" || Array.isArray(perms)) {
          setError("Permissions must be a JSON object");
          return;
        }
        patch.permissions = perms;
      } else if (name === "allowedModels") {
        if (!String(value).trim()) {
          setError("Allowed models pattern cannot be empty when enabled");
          return;
        }
        patch.allowedModels = String(value).trim();
      } else {
        patch[name] = value;
      }
    }
    if (!Object.keys(patch).length) {
      setError("Enable at least one field to change");
      return;
    }
    setError("");
    setApplying(true);
    try {
      await onApply(patch);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to apply bulk changes");
    } finally {
      setApplying(false);
    }
  };

  const rows = [
    "name",
    "group",
    "isActive",
    "limitKind",
    "tokenLimit",
    "dailyCostLimit",
    "monthlyCostLimit",
    "requestLimit",
    "resetInterval",
    "rpmLimit",
    "tpmLimit",
    "allowedModels",
    "expiresAt",
    "systemPrompt",
    "permissions",
  ];

  const enabledCount = Object.values(fields).filter((f) => f.on).length;

  return (
    <Modal isOpen onClose={onClose} size="xl" title={null}>
      <div className="bk-shell">
        <header className="bk-head">
          <div>
            <p className="bk-kicker">Bulk edit</p>
            <h2 className="bk-title">
              {selectedCount} key{selectedCount === 1 ? "" : "s"} selected
            </h2>
            <p className="bk-sub">
              Only switched-on fields are written. Everything else keeps its current value.
            </p>
          </div>
          <span className="bk-count">{enabledCount} on</span>
        </header>

        <div className="bk-grid">
          {rows.map((name) => (
            <div key={name} className={`bk-field ${fields[name].on ? "is-on" : ""}`}>
              <button
                type="button"
                onClick={() => toggle(name)}
                className={`bk-switch ${fields[name].on ? "is-on" : ""}`}
                role="switch"
                aria-checked={fields[name].on}
                aria-label={`Change ${labelFor(name)}`}
              >
                <span />
              </button>
              <div className="bk-field-body">
                <label className="bk-label">{labelFor(name)}</label>

                {name === "resetInterval" ? (
                  <select
                    value={fields[name].value}
                    onChange={(e) => setValue(name, e.target.value)}
                    disabled={!fields[name].on}
                    className="bk-input"
                  >
                    <option value="never">No reset</option>
                    <option value="5h">Every 5 hours</option>
                    <option value="7d">Every 7 days</option>
                    <option value="14d">Every 14 days</option>
                    <option value="30d">Every 30 days</option>
                  </select>
                ) : name === "limitKind" ? (
                  <select
                    value={fields[name].value}
                    onChange={(e) => setValue(name, e.target.value)}
                    disabled={!fields[name].on}
                    className="bk-input"
                  >
                    <option value="tokens">Tokens</option>
                    <option value="cost">USD spend</option>
                    <option value="requests">Requests</option>
                  </select>
                ) : name === "isActive" ? (
                  <select
                    value={fields[name].value}
                    onChange={(e) => setValue(name, e.target.value)}
                    disabled={!fields[name].on}
                    className="bk-input"
                  >
                    <option value="true">Active</option>
                    <option value="false">Disabled</option>
                  </select>
                ) : name === "allowedModels" ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-2">
                      <Input
                        value={fields[name].value}
                        readOnly
                        disabled={!fields[name].on}
                        inputClassName="truncate font-mono"
                        placeholder="* (all models)"
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="add_circle"
                        disabled={!fields[name].on}
                        onClick={() => setModelPickerOpen(true)}
                      >
                        Select
                      </Button>
                    </div>
                    {allowedModelsList().length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {allowedModelsList().map((m) => (
                          <span key={m} className="bk-chip">
                            {m}
                            <button
                              type="button"
                              onClick={() => removeAllowedModel(m)}
                              disabled={!fields[name].on}
                              className="bk-chip-x"
                              aria-label={`Remove ${m}`}
                            >
                              ✕
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ) : name === "systemPrompt" || name === "permissions" ? (
                  <div className="flex flex-col gap-1">
                    <textarea
                      value={fields[name].value}
                      onChange={(e) => setValue(name, e.target.value)}
                      disabled={!fields[name].on}
                      rows={name === "permissions" ? 4 : 3}
                      placeholder={placeholderFor(name)}
                      className="bk-textarea"
                    />
                    <p className="bk-note">
                      {name === "permissions"
                        ? "Whole permission map as JSON; replaces every selected key's map."
                        : "Replaces the prompt on every selected key."}
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    <Input
                      value={fields[name].value}
                      onChange={(e) => setValue(name, e.target.value)}
                      disabled={!fields[name].on}
                      placeholder={placeholderFor(name)}
                      type={name === "expiresAt" ? "datetime-local" : "text"}
                    />
                    {name === "name" && (
                      <p className="bk-note">
                        {"{name}"} keeps the current name, {"{n}"} is the row number,
                        e.g. <code className="font-mono">{"{name}, prod"}</code>.
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        {error && (
          <p className="bk-error" role="alert">{error}</p>
        )}

        <footer className="bk-foot">
          <Button variant="secondary" onClick={onClose} disabled={applying}>
            Cancel
          </Button>
          <Button onClick={handleApply} loading={applying}>
            Apply to {selectedCount} key{selectedCount === 1 ? "" : "s"}
          </Button>
        </footer>
      </div>

      <ModelSelectModal
        allowProviderWildcard
        isOpen={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        onSelect={(model) => addAllowedModel(model?.value)}
        onDeselect={(model) => removeAllowedModel(model?.value)}
        onSelectBatch={addAllowedModelsBatch}
        onDeselectBatch={removeAllowedModelsBatch}
        title="Select Allowed Models"
        addedModelValues={allowedModelsList()}
        closeOnSelect={false}
      />
    </Modal>
  );
}

function labelFor(name) {
  return {
    name: "Key name",
    group: "Group",
    isActive: "Status",
    limitKind: "Budget counted in",
    tokenLimit: "Token limit (0 = unlimited)",
    dailyCostLimit: "Daily USD limit (0 = unlimited)",
    requestLimit: "Request limit (0 = unlimited)",
    resetInterval: "Reset interval",
    rpmLimit: "Requests per minute (0 = unlimited)",
    tpmLimit: "Tokens per minute (0 = unlimited)",
    allowedModels: "Allowed models pattern",
    monthlyCostLimit: "Monthly USD limit (0 = unlimited)",
    systemPrompt: "System prompt",
    permissions: "Permissions (JSON)",
    expiresAt: "Expiry date",
  }[name] || name;
}

function placeholderFor(name) {
  return {
    group: "e.g. Group 1",
    tokenLimit: "e.g. 1000000",
    dailyCostLimit: "e.g. 5",
    requestLimit: "e.g. 1000",
    rpmLimit: "e.g. 60",
    tpmLimit: "e.g. 100000",
    allowedModels: "e.g. anthropic/*, openai/gpt-4o",
    monthlyCostLimit: "e.g. 20",
    systemPrompt: "e.g. You are a helpful assistant. Reply in Indonesian.",
    permissions: '{"manageApiKeys": false, "viewUsage": true}',
    expiresAt: "leave blank for no expiry",
    name: "{name} - prod",
  }[name] || "";
}

BulkEditKeys.propTypes = {
  selectedCount: PropTypes.number.isRequired,
  onApply: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};
