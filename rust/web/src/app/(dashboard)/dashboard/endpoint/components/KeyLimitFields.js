"use client";

// Usage limit (USD or tokens per reset period) + expiry fields, shared by the
// Create and Edit API key modals. Form state is kept as strings; the helpers
// below convert it to/from the API shape ({ limit, expiresAt }).
import PropTypes from "prop-types";
import styles from "./KeyEditor.module.css";
import { Input, Select, SegmentedControl } from "@/shared/components";
import {
  KEY_LIMIT_RESETS,
  KEY_LIMIT_DEFAULT_RESET,
  KEY_LIMIT_MAX,
  KEY_EXPIRY_PRESETS,
} from "@/shared/constants/apiKeys.js";
import { formatLimitAmount } from "@/shared/utils/keyLimits.js";

const NO_LIMIT = "none";
const MODE_OPTIONS = [
  { value: NO_LIMIT, label: "No limit" },
  { value: "usd", label: "USD" },
  { value: "tokens", label: "Tokens" },
];
const RESET_OPTIONS = KEY_LIMIT_RESETS.map(({ value, label }) => ({ value, label }));
const EXPIRY_OPTIONS = KEY_EXPIRY_PRESETS.map(({ value, label }) => ({ value, label }));

const pad = (n) => String(n).padStart(2, "0");
const toDateInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtDate = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function limitFormFromKey(key) {
  const originalExpiresAt = key?.expiresAt || null;
  // Display the server's interpretation of legacy dates but preserve the raw value on save.
  const displayExpiresAt = originalExpiresAt && (key.limitStatus?.expiresAt || originalExpiresAt);
  const displayed = displayExpiresAt ? new Date(displayExpiresAt) : null;
  const originalDate = Number.isFinite(displayed?.getTime()) ? toDateInput(displayed) : "";
  return {
    mode: key?.limit?.type || NO_LIMIT,
    amount: key?.limit ? String(key.limit.value) : "",
    reset: key?.limit?.reset || KEY_LIMIT_DEFAULT_RESET,
    expiry: originalExpiresAt ? "custom" : "never",
    customDate: originalDate,
    originalDate,
    originalExpiresAt,
    displayExpiresAt,
  };
}

// Compare against the date shown on open, even if the local time zone changes.
function keepsOriginalExpiry(form) {
  return form.expiry === "custom" && form.originalExpiresAt && form.customDate === form.originalDate;
}

// Custom date = usable through the end of that local day.
function expiryDate(form) {
  const preset = KEY_EXPIRY_PRESETS.find((p) => p.value === form.expiry);
  if (preset?.days) return new Date(Date.now() + preset.days * 86400000);
  if (form.expiry !== "custom" || typeof form.customDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(form.customDate)) return null;
  if (keepsOriginalExpiry(form)) {
    const original = new Date(form.displayExpiresAt);
    return Number.isFinite(original.getTime()) ? original : null;
  }
  const [y, m, d] = form.customDate.split("-").map(Number);
  const date = new Date(y, m - 1, d, 23, 59, 59, 999);
  return Number.isFinite(date.getTime()) && toDateInput(date) === form.customDate ? date : null;
}

export function limitFormError(form) {
  if (form.mode !== NO_LIMIT) {
    const n = Number(form.amount);
    if (form.amount === "" || !Number.isFinite(n) || n <= 0) return "Enter a limit greater than 0.";
    if (form.mode === "tokens" && !Number.isInteger(n)) return "Token limit must be a whole number.";
    if (n > KEY_LIMIT_MAX[form.mode]) return `Limit must be at most ${formatLimitAmount(form.mode, KEY_LIMIT_MAX[form.mode])}.`;
  }
  if (form.expiry === "never") return null;
  if (form.expiry === "custom" && !form.customDate) return "Pick an expiry date.";
  const expires = expiryDate(form);
  if (!expires) return "Pick a valid expiry date.";
  if (!keepsOriginalExpiry(form) && expires <= new Date()) return "Expiry date must be in the future.";
  return null;
}

export function limitPayloadFromForm(form) {
  const expires = expiryDate(form);
  if (!expires && form.expiry !== "never") throw new Error("Pick a valid expiry date.");
  const expiresAt = keepsOriginalExpiry(form) ? form.originalExpiresAt : expires?.toISOString() ?? null;
  return {
    limit: form.mode === NO_LIMIT ? null : { type: form.mode, value: Number(form.amount), reset: form.reset },
    expiresAt,
  };
}

function summary(form) {
  const parts = [];
  if (form.mode !== NO_LIMIT && Number(form.amount) > 0) {
    const amount = formatLimitAmount(form.mode, Number(form.amount));
    const per = KEY_LIMIT_RESETS.find((r) => r.value === form.reset)?.per || "";
    parts.push(`Requests are blocked once this key uses ${amount} ${per}.`);
  }
  const expires = expiryDate(form);
  if (expires) parts.push(`Expires ${fmtDate(expires)}.`);
  return parts.join(" ");
}

export default function KeyLimitFields({ value, onChange, idPrefix }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const hasLimit = value.mode !== NO_LIMIT;
  const custom = value.expiry === "custom";
  const description = summary(value);

  return (
    <div className="flex flex-col gap-3">
      <div className={styles.fields}>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-sm font-medium text-text-main">Usage limit</span>
          <SegmentedControl
            size="sm"
            ariaLabel="Usage limit type"
            options={MODE_OPTIONS}
            value={value.mode}
            onChange={(mode) => set({ mode, amount: mode === value.mode ? value.amount : "" })}
            className={styles.segments}
          />
        </div>
        <Select
          id={`${idPrefix}-expiry`}
          label="Expires"
          options={EXPIRY_OPTIONS}
          value={value.expiry}
          onChange={(e) => set({ expiry: e.target.value })}
        />
      </div>

      {(hasLimit || custom) && (
        <div className={hasLimit && custom ? styles.details : styles.fields}>
          {hasLimit && (
            <>
              <Input
                id={`${idPrefix}-limit-amount`}
                label={value.mode === "usd" ? "Amount (USD)" : "Amount (tokens)"}
                type="number"
                inputMode={value.mode === "usd" ? "decimal" : "numeric"}
                min="0"
                step={value.mode === "usd" ? "any" : "1"}
                placeholder={value.mode === "usd" ? "10.00" : "1000000"}
                value={value.amount}
                onChange={(e) => set({ amount: e.target.value })}
              />
              <Select
                id={`${idPrefix}-limit-reset`}
                label="Resets"
                options={RESET_OPTIONS}
                value={value.reset}
                onChange={(e) => set({ reset: e.target.value })}
              />
            </>
          )}
          {custom && (
            <Input
              id={`${idPrefix}-expiry-date`}
              label="Expiry date"
              className={!hasLimit ? styles.dateOnly : undefined}
              type="date"
              min={toDateInput(new Date())}
              value={value.customDate}
              onChange={(e) => set({ customDate: e.target.value })}
            />
          )}
        </div>
      )}

      {description && <p className="text-xs text-text-muted">{description}</p>}
    </div>
  );
}

KeyLimitFields.propTypes = {
  value: PropTypes.shape({
    mode: PropTypes.string.isRequired,
    amount: PropTypes.string.isRequired,
    reset: PropTypes.string.isRequired,
    expiry: PropTypes.string.isRequired,
    customDate: PropTypes.string.isRequired,
    originalDate: PropTypes.string.isRequired,
    originalExpiresAt: PropTypes.string,
    displayExpiresAt: PropTypes.string,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  idPrefix: PropTypes.string.isRequired,
};
