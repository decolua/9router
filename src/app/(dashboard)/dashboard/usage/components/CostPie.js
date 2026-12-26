"use client";

import PropTypes from "prop-types";
import { pieSlices } from "@/shared/utils/usageGrouping";
import { fmtCompactTokens } from "./tokenDisplay";

export const fmtCost = (n) => (n > 0 && n < 0.01 ? "<$0.01" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const fmtShare = (n) => (n > 0 && n < 1 ? "<1%" : `${Math.round(n)}%`);

/** Pie of cost shares with a legend. Dollars lead, tokens sit under them. `items`: { name, cost, tokens, color, id?, note? }.
 * With `onSelect`, a tap on a slice or its row in the legend calls it with the item, if it has an id.
 * With `used`, the items are parts of a limit in percent instead of dollars, and `used` is shown in the middle. */
export default function CostPie({ items, label, onSelect, used }) {
  const { slices, cost, tokens } = pieSlices(items);
  const isLimit = used !== undefined;
  const total = isLimit ? fmtShare(used) : fmtCost(cost);
  const amounts = (s) => (isLimit ? [] : [fmtCost(s.cost), `${fmtCompactTokens(s.tokens)} tokens`]);
  return (
    <div className="flex min-w-0 flex-col items-center gap-4 lg:flex-row lg:gap-8">
      <svg viewBox="0 0 100 100" className="w-full max-w-[380px] shrink-0" role="img" aria-label={`${label}: ${slices.map((s) => `${s.name} ${isLimit ? fmtShare(s.share) : fmtCost(s.cost)}`).join(", ")}`}>
        {cost === 0 && <circle cx="50" cy="50" r="49" fill="var(--color-border)" />}
        {slices.filter((s) => s.cost > 0).map((s) => (
          <path key={s.id ?? s.name} onClick={onSelect && s.id ? () => onSelect(s) : undefined} className={onSelect && s.id && "cursor-pointer transition-opacity hover:opacity-85"} d={s.path} fill={s.color} stroke="#fff" strokeWidth={s.share >= 2 ? 0.7 : 0} strokeLinejoin="round">
            <title>{`${s.name}: ${[...amounts(s), fmtShare(s.share)].join(", ")}`}</title>
          </path>
        ))}
        {slices.filter((s) => s.label).map((s) => {
          const rows = [...s.label.lines, ...amounts(s).slice(0, s.label.full ? 2 : 1), fmtShare(s.share)];
          return (
            <text key={s.id ?? s.name} aria-hidden="true" textAnchor="middle" fontSize={s.label.size} fontWeight="700" fill="#fff" stroke="rgba(0,0,0,0.55)" strokeWidth="0.7" paintOrder="stroke" className="pointer-events-none">
              {rows.map((row, i) => (
                <tspan key={i} x={s.label.x} y={s.label.y + (i - (rows.length - 1) / 2 + 0.35) * s.label.size * 1.2} fontSize={!isLimit && s.label.full && i === rows.length - 2 ? s.label.size * 0.78 : undefined}>{row}</tspan>
              ))}
            </text>
          );
        })}
        <circle cx="50" cy="50" r="15" fill="var(--color-surface)" stroke="#fff" strokeWidth="0.7" />
        <text aria-hidden="true" textAnchor="middle" fontWeight="700" fill="var(--color-text-main)">
          <tspan x="50" y="46.5" fontSize="3.4" fill="var(--color-text-muted)">{isLimit ? "USED" : "TOTAL"}</tspan>
          <tspan x="50" y="51.8" fontSize={Math.min(5, 27 / (0.62 * total.length))}>{total}</tspan>
          <tspan x="50" y="56.4" fontSize="2.9" fontWeight="400" fill="var(--color-text-muted)">{isLimit ? "this week" : `${fmtCompactTokens(tokens)} tokens`}</tspan>
        </text>
      </svg>
      <ul className="flex max-h-[30rem] w-full min-w-0 flex-1 flex-col divide-y divide-border overflow-y-auto pr-2">
        {slices.map((s) => (
          <li key={s.id ?? s.name} className="relative flex items-start justify-between gap-3 py-2 text-sm">
            <span className="flex min-w-0 items-center gap-2 font-medium text-text-main">
              <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
              {onSelect && s.id ? (
                <button type="button" onClick={() => onSelect(s)} className="min-w-0 cursor-pointer break-words text-left underline decoration-text-muted/50 underline-offset-4 after:absolute after:inset-0 hover:decoration-current">
                  {s.name}
                </button>
              ) : <span className="min-w-0 break-words">{s.name}</span>}
            </span>
            <span className="shrink-0 text-right tabular-nums">
              {!isLimit && <span className="font-semibold text-text-main">{fmtCost(s.cost)}</span>}
              <span className="ml-2 inline-block w-9 text-text-muted">{fmtShare(s.share)}</span>
              {!isLimit && <span className="block text-xs text-text-muted">{fmtCompactTokens(s.tokens)} tokens</span>}
              {s.note && <span className="block text-xs text-text-muted">{s.note}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

CostPie.propTypes = {
  items: PropTypes.array.isRequired,
  label: PropTypes.string.isRequired,
  onSelect: PropTypes.func,
  used: PropTypes.number,
};
