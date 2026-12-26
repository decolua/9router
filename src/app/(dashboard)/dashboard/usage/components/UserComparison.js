"use client";

import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import Card from "@/shared/components/Card";
import SegmentedControl from "@/shared/components/SegmentedControl";
import { claudePieItems, keyDetails, modelPieItems, periodTotals } from "@/shared/utils/usageGrouping";
import CostPie, { fmtCost, fmtShare } from "./CostPie";
import { fmtCompactTokens } from "./tokenDisplay";
import { fmtTime } from "./UsageTable";

const FORMAT = { cost: fmtCost, tokens: fmtCompactTokens, requests: (n) => n.toLocaleString("en-US") };
const METRICS = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
];
const PERIOD_LABEL = { today: "Today", "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days", "60d": "Last 60 days", all: "All time" };
const fmtAxisCost = (n) => `$${n.toLocaleString("en-US", { notation: "compact" })}`;

// A key keeps its color when the period or the ranking changes.
const colorOf = (index) => (index < 8 ? `var(--chart-${index + 1})` : "var(--color-text-muted)");

const cachedShare = (cached, input) => (input > 0 ? fmtShare((cached / input) * 100) : "0%");

function Details({ details }) {
  const { models, requests, input, cached, output, cost, lastUsed } = details;
  const facts = [
    ["Requests", FORMAT.requests(requests)],
    ["Input", fmtCompactTokens(input)],
    ["From cache", cachedShare(cached, input)],
    ["Output", fmtCompactTokens(output)],
    ["Per request", requests ? fmtCost(cost / requests) : "$0.00"],
    ["Last used", fmtTime(lastUsed)],
  ];
  return (
    <>
      <dl className="grid grid-cols-3 gap-x-3 gap-y-2 pt-1 sm:grid-cols-6">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[11px] text-text-muted">{label}</dt>
            <dd className="truncate text-sm font-medium tabular-nums text-text-main">{value}</dd>
          </div>
        ))}
      </dl>
      {models.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer py-2 text-text-muted hover:text-text-main">Models ({models.length})</summary>
          <ul className="divide-y divide-border">
            {models.map((row) => (
              <li key={`${row.rawModel}|${row.provider}`} className="flex flex-col gap-0.5 py-2">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-words text-text-main">
                    {String(row.rawModel).split("/").pop()} <span className="text-text-muted">{row.provider}</span>
                  </span>
                  <span className="shrink-0 font-medium tabular-nums text-text-main">
                    {fmtCost(row.cost)}
                    <span className="ml-2 inline-block w-9 text-right font-normal text-text-muted">{fmtShare(cost > 0 ? (row.cost / cost) * 100 : 0)}</span>
                  </span>
                </div>
                <div className="text-xs tabular-nums text-text-muted">
                  {FORMAT.requests(row.requests)} requests, {fmtCompactTokens(row.promptTokens)} in ({cachedShare(row.cachedTokens, row.promptTokens)} from cache), {fmtCompactTokens(row.completionTokens)} out
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

Details.propTypes = { details: PropTypes.object.isRequired };

function ChartTooltip({ active, payload, label, fmt }) {
  if (!active || !payload?.length) return null;
  const rows = [...payload].sort((a, b) => b.value - a.value);
  return (
    <div className="rounded-[12px] border border-border bg-surface px-3 py-2 text-xs shadow-lg">
      <div className="mb-1 text-text-muted">{label}</div>
      {rows.slice(0, 8).map((item) => (
        <div key={item.dataKey} className="flex items-center gap-2 py-0.5">
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
          <span className="font-semibold tabular-nums text-text-main">{fmt(item.value)}</span>
          <span className="text-text-muted">{item.name}</span>
        </div>
      ))}
      {rows.length > 8 && <div className="pt-0.5 text-text-muted">and {rows.length - 8} more</div>}
    </div>
  );
}

ChartTooltip.propTypes = {
  active: PropTypes.bool,
  payload: PropTypes.array,
  label: PropTypes.string,
  fmt: PropTypes.func.isRequired,
};

export default function UserComparison({ period, byApiKey }) {
  const [users, setUsers] = useState(null);
  const [daily, setDaily] = useState({});
  const [claude, setClaude] = useState([]);
  const [failed, setFailed] = useState(false);
  const [metric, setMetric] = useState("cost");
  const [selectedId, setSelectedId] = useState(null);
  const [pie, setPie] = useState("cost"); // or the index of a Claude account
  const picker = useRef(null);

  useEffect(() => {
    const strip = picker.current;
    if (!strip) return;
    strip.scrollIntoView({ block: "nearest", inline: "nearest" });
    // scrollIntoView on the button would move the whole page sideways too.
    const box = strip.getBoundingClientRect(), button = strip.querySelector("[aria-pressed=true]").getBoundingClientRect();
    strip.scrollLeft += button.left + button.width / 2 - box.left - box.width / 2;
  }, [selectedId]);

  useEffect(() => {
    let current = true;
    fetch(`/api/usage/chart?groupBy=key&period=${period}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => { if (current) { setUsers(data); setFailed(false); } })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [period]);

  // Every day so far, for the totals that do not follow the selected period.
  useEffect(() => {
    let current = true;
    fetch("/api/usage/chart?groupBy=key&period=all")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => { if (current) setDaily(Object.fromEntries(data.map((user) => [user.id, user.points]))); })
      .catch(() => { if (current) setDaily({}); });
    return () => { current = false; };
  }, [period]);

  useEffect(() => {
    let current = true;
    fetch("/api/usage/claude-shares")
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => { if (current) setClaude(data); })
      .catch(() => {});
    return () => { current = false; };
  }, [period]);

  const fmt = FORMAT[metric];
  const claudeShare = (account, id) => `${account.byKey[id] >= 1 ? "~" : ""}${fmtShare(account.byKey[id] || 0)}`;
  const limit = claude[pie];
  const people = (users || []).map((user, index) => ({
    ...user,
    line: `u${index}`,
    color: colorOf(index),
    total: user.points.reduce((sum, point) => sum + point[metric], 0),
    cost: user.points.reduce((sum, point) => sum + point.cost, 0),
    tokens: user.points.reduce((sum, point) => sum + point.tokens, 0),
    note: claude.length ? `Claude limit: ${claude.map((account) => claudeShare(account, user.id)).join(", ")}` : undefined,
  }));
  const selected = people.find((person) => person.id === selectedId);
  const shown = selected ? [selected] : people;
  const ranked = [...shown].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  const active = shown.filter((person) => person.total > 0);
  const rows = (active[0]?.points || []).map((point, i) => ({
    label: point.label,
    ...Object.fromEntries(active.map((person) => [person.line, person.points[i][metric]])),
  }));

  let content;
  if (failed) content = <div className="py-8 text-center text-sm text-text-muted">Could not load usage per person.</div>;
  else if (!users) content = <div className="py-8 text-center text-sm text-text-muted">Loading...</div>;
  else if (!active.length && !Object.keys(daily).length) content = <div className="py-8 text-center text-sm text-text-muted">No data for this period</div>;
  else {
    content = (
      <>
        {claude.length > 0 && (
          <SegmentedControl
            options={[{ value: "cost", label: "Cost" }, ...claude.map((_, i) => ({ value: i, label: `Claude limit${claude.length > 1 ? ` ${i + 1}` : ""}` }))]}
            value={pie}
            onChange={setPie}
            size="sm"
            ariaLabel="Pie chart"
            className="self-start"
          />
        )}
        {selected && (
          <>
            <div ref={picker} role="group" aria-label="Person" className="flex min-w-0 scroll-mt-20 gap-2 overflow-x-auto pb-2">
              {[{ id: null, name: "Everyone" }, ...people].map((person) => (
                <button key={person.id ?? "all"} type="button" aria-pressed={person.id === selected.id} onClick={() => setSelectedId(person.id)} className="flex h-9 max-w-48 shrink-0 cursor-pointer items-center gap-2 rounded-full px-4 text-sm font-medium text-text-muted lg-inset hover:bg-surface-2 aria-pressed:bg-surface-2 aria-pressed:text-text-main">
                  {person.color && <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: person.color }} />}
                  <span className="truncate">{person.name}</span>
                </button>
              ))}
            </div>
            <h3 className="min-w-0 break-words text-base font-semibold text-text-main">{selected.name}, {limit ? "part of the weekly Claude limit" : "by model"}</h3>
          </>
        )}
        {limit ? (
          <CostPie
            items={claudePieItems(limit.used, limit.byKey, selected ? [selected] : people, selected ? "Everyone else" : "Other use")}
            used={limit.used}
            label="Weekly Claude limit"
            onSelect={selected ? undefined : (person) => setSelectedId(person.id)}
          />
        ) : selected ? (
          <CostPie items={modelPieItems(keyDetails(byApiKey, selected.id).models)} label={`Cost per model for ${selected.name}`} />
        ) : (
          <CostPie items={people} label="Cost per person" onSelect={(person) => setSelectedId(person.id)} />
        )}
        {(limit || !selected) && (
          <p className="text-xs text-text-muted">
            {!selected && "Tap a person to see their own pie chart. "}
            {limit && "Anthropic reports one number per account, so each person's part is an estimate based on cost."}
          </p>
        )}
        <ul className={`flex flex-col divide-y divide-border ${ranked.length > 5 ? "max-h-[40rem] overflow-y-auto pr-2" : ""}`}>
          {ranked.map((person) => (
            <li key={person.id} className="flex min-w-0 flex-col gap-1.5 py-4">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="flex min-w-0 items-center gap-2 font-medium text-text-main">
                  <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: person.color }} />
                  <span className="truncate" title={person.name}>{person.name}</span>
                </span>
                <span className="shrink-0 text-right tabular-nums">
                  <span className="font-semibold text-text-main">{fmtCost(person.cost)}</span>
                  <span className="block text-xs text-text-muted">{fmtCompactTokens(person.tokens)} tokens</span>
                </span>
              </div>
              {daily[person.id] && (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 pt-1 sm:grid-cols-4">
                  {periodTotals(daily[person.id]).map(({ label, cost, tokens }) => (
                    <div key={label} className="min-w-0">
                      <dt className="text-[11px] text-text-muted">{label}</dt>
                      <dd className="truncate text-[13px] font-semibold tabular-nums text-text-main sm:text-sm">{fmtCost(cost)}</dd>
                      <dd className="truncate text-[11px] tabular-nums text-text-muted">{fmtCompactTokens(tokens)} tokens</dd>
                    </div>
                  ))}
                </dl>
              )}
              {claude.map((account, i) => (
                <div key={i} className="pt-1 text-sm text-text-muted">
                  <span className="font-semibold tabular-nums text-text-main">{claudeShare(account, person.id)}</span> of this week&apos;s Claude limit{claude.length > 1 ? `, account ${i + 1}` : ""}
                </div>
              ))}
              <div className="pt-2 text-[11px] uppercase tracking-wide text-text-muted">{PERIOD_LABEL[period] || period}</div>
              <Details details={keyDetails(byApiKey, person.id)} />
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-text-main">Over time</h3>
          <SegmentedControl options={METRICS} value={metric} onChange={setMetric} size="sm" ariaLabel="Compare by" />
        </div>
        {active.length > 0 && <ResponsiveContainer width="100%" height={220}>
          <LineChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="var(--color-border)" vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--color-text-muted)" }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={16} />
            <YAxis tick={{ fontSize: 10, fill: "var(--color-text-muted)" }} tickLine={false} axisLine={false} tickFormatter={metric === "cost" ? fmtAxisCost : fmtCompactTokens} width={50} />
            <Tooltip
              cursor={{ stroke: "var(--color-text-muted)", strokeWidth: 1 }}
              content={<ChartTooltip fmt={fmt} />}
            />
            {active.map((person) => (
              <Line key={person.id} type="linear" dataKey={person.line} name={person.name} stroke={person.color} strokeWidth={2} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
            ))}
          </LineChart>
        </ResponsiveContainer>}
      </>
    );
  }

  return (
    <Card className="flex min-w-0 flex-col gap-4 p-3 sm:p-4">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-text-muted">By Person</h2>
      {claude.map((account, i) => (
        <p key={i} className="text-sm text-text-muted">
          Claude weekly limit{claude.length > 1 ? `, account ${i + 1}` : ""}: <span className="font-semibold text-text-main">{Math.round(account.used)}% used</span>
          , resets {new Date(account.resetAt).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric" })}
        </p>
      ))}
      {content}
    </Card>
  );
}

UserComparison.propTypes = {
  period: PropTypes.string.isRequired,
  byApiKey: PropTypes.object,
};
