"use client";

import { useEffect, useState } from "react";
import { Modal, Button } from "@/shared/components";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";
import { readKeyPresets, deleteKeyPreset, subscribeKeyPresets } from "./cliEndpointPresets";

export function keyFields(value) {
  if (value?.keepConfiguredKey) return { keepConfiguredKey: true };
  return value?.apiKeyId ? { apiKeyId: value.apiKeyId } : { apiKey: value };
}

export function previewKey(value) {
  if (value?.keepConfiguredKey) return "<EXISTING_API_KEY>";
  return value?.apiKeyId ? "<API_KEY_FROM_DASHBOARD>" : value;
}

function unavailable(entry) {
  return !entry || entry.isActive === false || isKeyExpired(entry) || entry.limitStatus?.expired === true || entry.limitStatus?.blocked === true ||
    (entry.kind !== undefined && entry.kind !== "llm") ||
    (entry.tokenLimit > 0 && entry.usedTokens >= entry.tokenLimit);
}

export function keyBlocked(value, keys = []) {
  return Boolean(value?.apiKeyId && unavailable(keys.find(entry => entry.id === value.apiKeyId)));
}

export function firstActiveKey(keys = []) {
  const entry = Array.isArray(keys) ? keys.find(entry => !unavailable(entry)) : null;
  return entry ? { apiKeyId: entry.id } : "";
}

const versionedEndpoint = value => {
  const base = typeof value === "string" ? value.replace(/\/+$/, "") : "";
  return !base || base.endsWith("/v1") ? base : `${base}/v1`;
};

export function cliKeyFor(keys, status, endpoint, currentUrl, choice, allowDefault = true) {
  if (choice) return keyBlocked(choice, keys) ? "" : choice;
  if (!status?.installed || status.error || !endpoint || !("configuredKey" in status)) return "";
  const configured = status.configuredKey;
  const target = versionedEndpoint(endpoint);
  if (configured) {
    if (!target || configured.endpoint !== target || versionedEndpoint(currentUrl) !== target) return "";
    if (configured.id) {
      const key = { apiKeyId: configured.id };
      return keyBlocked(key, keys) ? "" : key;
    }
    return configured.canKeep ? { keepConfiguredKey: true } : "";
  }
  if (!allowDefault || currentUrl || status.has9Router !== false || status.configured) return "";
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/v1$/.test(target) ? firstActiveKey(keys) : "";
}

const keyLabel = entry => `${entry.name || "API key"} · ${entry.id}`;

export default function ApiKeySelect({ value, onChange, apiKeys = [], className = "" }) {
  const [savedKeys, setSavedKeys] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftKey, setDraftKey] = useState("");
  const [showDraft, setShowDraft] = useState(false);

  useEffect(() => {
    const sync = () => setSavedKeys(readKeyPresets());
    sync();
    return subscribeKeyPresets(sync);
  }, []);

  useEffect(() => {
    if (pickerOpen) {
      setDraftKey("");
      setShowDraft(false);
    }
  }, [pickerOpen]);

  const mask = (key) => {
    if (!key) return "";
    return key.length <= 12 ? "••••" : `${key.slice(0, 6)}…${key.slice(-4)}`;
  };

  const selected = apiKeys.find(entry => entry.id === value?.apiKeyId);
  const saved = savedKeys.find(preset => preset.key === value);
  const selectedLabel = value?.keepConfiguredKey ? "Keep existing key · ••••"
    : selected ? keyLabel(selected)
    : value?.apiKeyId ? "Key unavailable"
    : saved ? `${saved.name} · ${mask(value)}` : mask(value) || "Select API key";

  const isUnavailable = key => typeof key === "string" ? !key.trim() : keyBlocked(key, apiKeys);

  const choose = (key) => {
    if (isUnavailable(key)) return;
    onChange(typeof key === "string" ? key.trim() : key);
    setPickerOpen(false);
  };

  const useCustom = () => choose(draftKey.trim());

  const removeSaved = (name) => {
    deleteKeyPreset(name);
    if (savedKeys.some((preset) => preset.name === name && preset.key === value)) {
      onChange("");
    }
  };

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}
        aria-label={`API key: ${selectedLabel}`}
        className="flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-full px-3 text-left text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
      >
        <span className={`min-w-0 truncate font-mono ${value ? "" : "text-text-muted"}`}>
          {selectedLabel}
        </span>
        <span className="material-symbols-outlined shrink-0 text-text-muted" style={{ fontSize: "14px" }}>expand_more</span>
      </button>

      <Modal isOpen={pickerOpen} onClose={() => setPickerOpen(false)} title="Select API Key" size="md">
        <div className="flex flex-col gap-1.5">
          {apiKeys.map((key) => (
            <button
              key={key.id}
              type="button"
              disabled={unavailable(key)}
              onClick={() => choose({ apiKeyId: key.id })}
              aria-pressed={value?.apiKeyId === key.id}
              className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                value?.apiKeyId === key.id ? "bg-primary/10 text-primary" : "text-text-main hover:bg-surface-2"
              }`}
            >
              <span className="min-w-0 truncate font-mono">{keyLabel(key)}</span>
              {value?.apiKeyId === key.id && <span className="material-symbols-outlined text-[16px]">check</span>}
            </button>
          ))}

          {savedKeys.map((preset) => (
            <div key={preset.name} className="flex items-center gap-1">
              <button
                type="button"
                disabled={isUnavailable(preset.key)}
                onClick={() => choose(preset.key)}
                aria-pressed={value === preset.key}
                className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  value === preset.key ? "bg-primary/10 text-primary" : "text-text-main hover:bg-surface-2"
                }`}
              >
                <span className="min-w-0 truncate font-mono">{preset.name ? `${preset.name} · ` : ""}{mask(preset.key)}</span>
                {value === preset.key && <span className="material-symbols-outlined text-[16px]">check</span>}
              </button>
              <button
                type="button"
                onClick={() => removeSaved(preset.name)}
                title="Delete saved key"
                aria-label="Delete saved key"
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
              >
                <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>delete</span>
              </button>
            </div>
          ))}

          {apiKeys.length === 0 && savedKeys.length === 0 && (
            <p className="px-1 py-1 text-xs text-text-muted">No saved keys yet — paste a custom key below.</p>
          )}

          <div className="mt-2 rounded-2xl border border-border bg-surface-2/50 p-3">
            <p className="text-xs font-medium text-text-main">Use a custom key</p>
            <p id="custom-key-help" className="mt-0.5 text-xs text-text-muted">Paste a key that is not in the list.</p>
            <div className="mt-2 flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <input
                  type={showDraft ? "text" : "password"}
                  value={draftKey}
                  onChange={(event) => setDraftKey(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") useCustom(); }}
                  placeholder="sk-..."
                  aria-label="Custom API key"
                  aria-describedby="custom-key-help"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-9 w-full rounded-full pl-3 pr-10 font-mono text-xs text-text-main lg-inset focus:outline-none focus:ring-2 focus:ring-brand-500/25"
                />
                <button
                  type="button"
                  onClick={() => setShowDraft((visible) => !visible)}
                  aria-label={showDraft ? "Hide custom API key" : "Show custom API key"}
                  className="absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/5 hover:text-text-main dark:hover:bg-white/8"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: "16px" }}>{showDraft ? "visibility_off" : "visibility"}</span>
                </button>
              </div>
              <Button size="sm" onClick={useCustom} disabled={isUnavailable(draftKey)}>
                Use key
              </Button>
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}
