"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, ConfirmModal, Input, Modal, ModelSelectModal, SegmentedControl } from "@/shared/components";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";
import { KEY_ACCESS_MAX_ENTRY_LENGTH } from "@/shared/constants/keyAccess.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";
import KeyLimitFields, { limitFormFromKey, limitFormError, limitPayloadFromForm } from "./KeyLimitFields";
import { keyScope } from "./keyPresentation";
import styles from "./KeyEditor.module.css";

const SCOPES = [
  { value: "all", label: "All models" },
  { value: "custom", label: "Custom rules" },
];
const modelValue = (model) => model?.value || model?.name || model;

export default function KeyEditor({ apiKey, activeProviders, onClose, onSaved }) {
  const idPrefix = apiKey ? "edit-key" : "new-key";
  const [name, setName] = useState(apiKey?.name || "");
  const [note, setNote] = useState(apiKey?.note || "");
  const [quota, setQuota] = useState(apiKey?.tokenLimit ? String(apiKey.tokenLimit) : "");
  const [limits, setLimits] = useState(() => limitFormFromKey(apiKey));
  const [access, setAccess] = useState(() => keyScope(apiKey));
  const [pattern, setPattern] = useState("");
  const [resetUsage, setResetUsage] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const addRules = (models) => {
    setAccess((prev) => ({ ...prev, allow: normalizeAllowList([...prev.allow, ...models.map(modelValue)]) }));
  };
  const removeRules = (models) => {
    const removed = new Set(models.map(modelValue));
    setAccess((prev) => ({ ...prev, allow: prev.allow.filter((model) => !removed.has(model)) }));
  };
  const addPattern = () => {
    addRules([pattern]);
    setPattern("");
    setError("");
  };

  const save = async () => {
    if (!name.trim() || saving) return;
    const tokenLimit = Number(quota);
    if (!/^\d*$/.test(quota.trim()) || !Number.isSafeInteger(tokenLimit)) {
      return setError("Total token quota must be a non-negative whole number.");
    }
    const invalid = limitFormError(limits);
    if (invalid) return setError(invalid);
    if (access.restricted && pattern.trim()) return setError("Add the pending model rule or clear it before saving.");

    setSaving(true);
    try {
      const result = await fetch(apiKey ? `/api/keys/${apiKey.id}` : "/api/keys", {
        method: apiKey ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          tokenLimit,
          ...(apiKey ? { note: note.trim() } : {}),
          // Never overwrite live usage from a potentially stale editor snapshot.
          ...(resetUsage ? { usedTokens: 0 } : {}),
          ...limitPayloadFromForm(limits),
          access: access.restricted ? access : { restricted: false, allow: [] },
        }),
      });
      const data = await result.json().catch(() => ({}));
      if (!result.ok) return setError(data.error || "Failed to save key.");
      onSaved(apiKey ? null : data.key);
    } catch {
      setError("Failed to save key.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal
        isOpen
        size="xl"
        className={styles.editor}
        inert={!!dialog}
        title={apiKey ? "Edit API Key" : "Create API Key"}
        onClose={() => !saving && onClose()}
        footer={
          <div className="flex w-full flex-col gap-2">
            {error && <p className="text-sm text-red-700 dark:text-red-400" role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
              <Button onClick={save} loading={saving} disabled={!name.trim()}>
                {apiKey ? "Save Changes" : "Create Key"}
              </Button>
            </div>
          </div>
        }
      >
        <fieldset disabled={saving} className={styles.content} onChange={() => setError("")}>
          <div className={styles.fields}>
            <Input
              label="Key Name"
              maxLength={API_KEY_NAME_MAX_LENGTH}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Production"
              autoComplete="off"
            />
            <div>
              <Input
                label="Total token quota"
                id={`${idPrefix}-quota`}
                name="tokenLimit"
                inputMode="numeric"
                autoComplete="off"
                value={quota}
                onChange={(e) => setQuota(e.target.value)}
                placeholder="0 or empty for unlimited"
              />
              {apiKey?.usedTokens > 0 && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 text-xs text-text-muted">
                  <span>{resetUsage ? "Resets on save" : `${apiKey.usedTokens.toLocaleString()} used`}</span>
                  <button
                    type="button"
                    className="min-h-6 font-medium text-text-main hover:underline"
                    onClick={() => resetUsage ? setResetUsage(false) : setDialog("reset")}
                  >
                    {resetUsage ? "Undo reset" : "Reset usage"}
                  </button>
                </div>
              )}
            </div>
          </div>

          <KeyLimitFields idPrefix={idPrefix} value={limits} onChange={(next) => { setLimits(next); setError(""); }} />

          <div className="flex flex-col gap-3 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-main">Model access</span>
              <SegmentedControl
                ariaLabel="Model access"
                size="sm"
                options={SCOPES}
                value={access.restricted ? "custom" : "all"}
                className={styles.segments}
                onChange={(scope) => {
                  setAccess({ ...access, restricted: scope === "custom" });
                  setError("");
                }}
              />
            </div>
            {access.restricted && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button size="sm" variant="secondary" icon="checklist" onClick={() => setDialog("models")}>
                    Browse models
                  </Button>
                  {access.allow.length > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => setAccess({ ...access, allow: [] })}>
                      Clear ({access.allow.length})
                    </Button>
                  )}
                </div>
                {!access.allow.length ? (
                  <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
                    No models allowed. Add a rule or select All models to allow requests.
                  </p>
                ) : (
                  <ul className="flex flex-wrap gap-1.5" aria-label="Model rules">
                    {access.allow.map((rule) => (
                      <li key={rule} className="flex max-w-full items-center gap-1 rounded-xl bg-black/5 pl-2.5 dark:bg-white/10">
                        <code className="break-all text-xs">{rule}</code>
                        <button
                          type="button"
                          className="grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:text-text-main"
                          aria-label={`Remove ${rule}`}
                          onClick={() => removeRules([rule])}
                        >
                          <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex items-center gap-2">
                  <Input
                    className="min-w-0 flex-1"
                    aria-label="Model rule"
                    value={pattern}
                    maxLength={KEY_ACCESS_MAX_ENTRY_LENGTH}
                    placeholder="e.g. gpt-4o, oc/*, -haiku"
                    onChange={(e) => setPattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && pattern.trim()) {
                        e.preventDefault();
                        addPattern();
                      }
                    }}
                  />
                  <Button variant="secondary" onClick={addPattern} disabled={!pattern.trim()}>Add</Button>
                </div>
                <p className="text-xs text-text-muted">Use a model ID, wildcard, exclusion or regular expression.</p>
              </>
            )}
          </div>

          {apiKey && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="key-note" className="text-sm font-medium text-text-main">Note</label>
                <span className="text-xs text-text-muted">{note.length}/{API_KEY_NOTE_MAX_LENGTH}</span>
              </div>
              <textarea
                id="key-note"
                rows={2}
                value={note}
                maxLength={API_KEY_NOTE_MAX_LENGTH}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What is this key used for?"
                className="w-full resize-y rounded-[14px] lg-inset px-3.5 py-2.5 text-base text-text-main placeholder-text-muted/70 sm:text-sm"
              />
            </div>
          )}
        </fieldset>
      </Modal>

      {dialog === "models" && (
        <ModelSelectModal
          isOpen
          onClose={() => setDialog(null)}
          activeProviders={activeProviders}
          title="Select Allowed Models for Key"
          closeOnSelect={false}
          allowProviderWildcard
          addedModelValues={access.allow}
          onSelect={(model) => addRules([model])}
          onDeselect={(model) => removeRules([model])}
          onSelectBatch={addRules}
          onDeselectBatch={removeRules}
        />
      )}
      <ConfirmModal
        isOpen={dialog === "reset"}
        title="Reset Token Usage"
        message="Saving will reset only the total token counter. The additional usage limit is tracked separately."
        onClose={() => setDialog(null)}
        onConfirm={() => { setResetUsage(true); setDialog(null); }}
        confirmText="Reset on save"
      />
    </>
  );
}

KeyEditor.propTypes = {
  apiKey: PropTypes.object,
  activeProviders: PropTypes.array.isRequired,
  onClose: PropTypes.func.isRequired,
  onSaved: PropTypes.func.isRequired,
};
