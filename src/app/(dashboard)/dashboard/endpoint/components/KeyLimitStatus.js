"use client";

import PropTypes from "prop-types";
import { KEY_LIMIT_RESETS, KEY_LIMIT_WARN_RATIO } from "@/shared/constants/apiKeys.js";
import { formatLimitAmount } from "@/shared/utils/keyLimits.js";
import { keyScope, keyUsage, usageAmounts } from "./keyPresentation";

const fmtDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const fmtFullDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function KeyScope({ apiKey, onEdit }) {
  const { restricted, allow } = keyScope(apiKey);
  if (!restricted) return <span className="text-xs text-text-muted">All models</span>;
  return (
    <button
      type="button"
      onClick={onEdit}
      title={allow.join(", ") || "Edit model access"}
      className={`text-xs font-medium hover:underline ${allow.length ? "text-text-main" : "text-red-700 dark:text-red-400"}`}
    >
      {allow.length ? `${allow.length} model ${allow.length === 1 ? "rule" : "rules"}` : "No models allowed"}
    </button>
  );
}

export function KeyLimitBadge({ apiKey }) {
  return keyUsage(apiKey).reasons.map((reason) => (
    <span key={reason} className="rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-400">
      {reason}
    </span>
  ));
}

export function KeyLimitMeter({ apiKey }) {
  const { tokenLimit, usedTokens = 0, limitStatus } = apiKey;
  const { limit, used, resetsAt, expiresAt, expired } = limitStatus || {};
  const { meter, ratio, percent } = keyUsage(apiKey);
  const barColor = ratio >= 1 ? "bg-red-500" : ratio >= KEY_LIMIT_WARN_RATIO ? "bg-amber-500" : "bg-primary";
  const reset = limit?.reset === "never" ? "· no reset" : KEY_LIMIT_RESETS.find((r) => r.value === limit?.reset)?.per;
  const total = tokenLimit > 0
    ? usageAmounts("tokens", usedTokens, tokenLimit)
    : formatLimitAmount("tokens", usedTokens);
  const meterLabel = meter === "total" ? "Total token quota" : "Additional usage limit";

  const bar = (
    <span
      role="progressbar"
      aria-label={meterLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      title={`${meterLabel}: ${percent}%`}
      className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-black/10 dark:bg-white/10"
    >
      <span className={`block h-full rounded-full ${barColor}`} style={{ width: `${percent}%` }} />
    </span>
  );

  return (
    <>
      <span
        className="inline-flex flex-wrap items-center gap-2 text-xs tabular-nums text-text-muted"
        title={`${usedTokens.toLocaleString()} total tokens${tokenLimit > 0 ? ` of ${tokenLimit.toLocaleString()}` : ""}`}
      >
        {meter === "total" && bar}
        <span>{total} {limit?.type === "tokens" && limit.reset === "never" ? "· manual reset" : "total"}</span>
      </span>
      {limit && (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums text-text-muted">
          {meter === "limit" && bar}
          <span>
            {usageAmounts(limit.type, used, limit.value)} {reset}
          </span>
          {resetsAt && <span title={new Date(resetsAt).toLocaleString()}>· resets {fmtDate(resetsAt)}</span>}
        </span>
      )}
      {expiresAt && (
        <span className={`text-xs ${expired ? "text-red-700 dark:text-red-400" : "text-text-muted"}`}>
          {expired ? "Expired" : "Expires"} {fmtFullDate(expiresAt)}
        </span>
      )}
    </>
  );
}

KeyScope.propTypes = { apiKey: PropTypes.object.isRequired, onEdit: PropTypes.func.isRequired };
KeyLimitBadge.propTypes = { apiKey: PropTypes.object.isRequired };
KeyLimitMeter.propTypes = { apiKey: PropTypes.object.isRequired };
