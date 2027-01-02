"use client";

// Recorded usage for one API key row: today, last 30 days and all time.
import PropTypes from "prop-types";
import { formatLimitAmount } from "@/shared/utils/keyLimits.js";

const PERIODS = [
  { key: "today", label: "Today" },
  { key: "last30d", label: "30 days" },
  { key: "total", label: "Total" },
];

const fmtCost = (cost) => (cost > 0 && cost < 0.01 ? "<$0.01" : formatLimitAmount("usd", cost));
const fmtLastUsed = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function KeyUsageSummary({ usage }) {
  // undefined = usage not loaded; null = loaded, but the key was never used.
  if (usage === undefined) return null;
  if (!usage) return <p className="col-span-2 text-xs text-text-muted">No usage yet</p>;

  return (
    <div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
      {PERIODS.map(({ key, label }) => {
        const { requests, tokens, cost } = usage[key];
        return (
          <span
            key={key}
            className="tabular-nums"
            title={`${label}: ${requests.toLocaleString()} requests, ${tokens.toLocaleString()} tokens, $${cost.toFixed(4)} estimated`}
          >
            <span className="font-medium text-text-main">{label}</span>{" "}
            {requests.toLocaleString()} req · {formatLimitAmount("tokens", tokens)} · {fmtCost(cost)}
          </span>
        );
      })}
      <span>Last used {fmtLastUsed(usage.lastUsedAt)}</span>
    </div>
  );
}

const periodShape = PropTypes.shape({
  requests: PropTypes.number,
  tokens: PropTypes.number,
  cost: PropTypes.number,
});
KeyUsageSummary.propTypes = {
  usage: PropTypes.shape({
    today: periodShape,
    last30d: periodShape,
    total: periodShape,
    lastUsedAt: PropTypes.string,
  }),
};
