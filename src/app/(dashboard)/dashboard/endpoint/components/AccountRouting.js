"use client";

import { useEffect, useState } from "react";
import { ROUTING_DEFAULTS } from "@/shared/utils/accountRouting.js";

const control = "min-w-0 w-full rounded-lg lg-inset px-3 py-2 text-sm text-text-main bg-transparent";
const action = "text-sm font-medium text-primary hover:underline disabled:opacity-40";
const panel = "rounded-xl border border-border p-3 space-y-3 text-sm";
const grid = "grid gap-3 sm:grid-cols-2";
const strategies = { reset: "Nearest reset", quota: "Most quota" };
const windows = { limiting: "Limiting window", session: "5 hours", weekly: "Weekly" };
const modes = { provider: "Provider restricted", strict: "Strict assignment", smart: "Smart fallback" };

async function api(url, body, method = "PUT") {
  const res = await fetch(url, body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Unable to load routing settings.");
  return data;
}

export function useRoutingCatalog() {
  const [catalog, setCatalog] = useState({ accounts: [], providers: [], defaults: ROUTING_DEFAULTS });
  useEffect(() => {
    let active = true;
    api("/api/keys/routing").then(data => { if (active) setCatalog(data); })
      .catch(error => { if (active) setCatalog(c => ({ ...c, error: error.message })); });
    return () => { active = false; };
  }, []);
  return [catalog, setCatalog];
}

function Select({ label, options, value, onChange, placeholder }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-text-muted">{label}
      <select className={control} value={value || ""} onChange={e => onChange(e.target.value || undefined)}>
        {placeholder && <option value="">{placeholder}</option>}
        {Object.entries(options).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
      </select>
    </label>
  );
}

function Strategy({ value, patch, defaults }) {
  return <div className={grid}>
    <Select label="Fallback strategy" options={strategies} value={value.strategy} onChange={strategy => patch({ strategy })}
      placeholder={defaults && `Default · ${strategies[defaults.strategy]}`} />
    <Select label="Reset window" options={windows} value={value.resetWindow} onChange={resetWindow => patch({ resetWindow })}
      placeholder={defaults && `Default · ${windows[defaults.resetWindow]}`} />
  </div>;
}

function Checks({ items, ids, onChange }) {
  const missing = ids.filter(id => !items.some(item => item.id === id));
  const choices = [...items, ...missing.map(id => ({ id, name: `Missing · ${id}` }))];
  return <div className="flex flex-wrap gap-3">
    {choices.map(({ id, name }) => <label key={id} className="flex items-center gap-1.5 break-all">
      <input type="checkbox" checked={ids.includes(id)} onChange={e => onChange(e.target.checked ? [...ids, id] : ids.filter(i => i !== id))} />
      {name}
    </label>)}
    {!choices.length && <span className="text-text-muted">No accounts available.</span>}
  </div>;
}

function Rule({ rule, catalog, update, remove }) {
  const { provider, mode, primary = [], accounts = [] } = rule;
  const choices = catalog.accounts.filter(c => c.provider === provider);
  const patch = fields => update({ ...rule, ...fields });
  function changeMode(next) {
    update({ provider, mode: next, ...(next !== "provider" && { primary }), ...(next === "smart" && { pool: "shared" }) });
  }
  function move(index) {
    const ordered = [...primary];
    [ordered[index - 1], ordered[index]] = [ordered[index], ordered[index - 1]];
    patch({ primary: ordered });
  }
  return <div className={panel}>
    <div className="flex justify-between gap-2"><strong>{provider}</strong><button type="button" className={action} onClick={remove}>Remove</button></div>
    <Select label="Account selection" value={mode} options={provider === "codex" ? modes : { provider: modes.provider, strict: modes.strict }} onChange={changeMode} />
    {mode !== "provider" && <>
      {primary.map((id, i) => <div className="flex items-center gap-3" key={id}>
        <span className="flex-1 break-all">{i + 1}. {choices.find(c => c.id === id)?.name || `Missing · ${id}`}</span>
        <button type="button" className={action} onClick={() => move(i)} disabled={!i}>Move up</button>
        <button type="button" className={action} onClick={() => patch({ primary: primary.filter(v => v !== id) })}>Remove</button>
      </div>)}
      <Select label="Primary accounts · first available wins" placeholder="Add an account…"
        options={Object.fromEntries(choices.filter(c => !primary.includes(c.id)).map(c => [c.id, `${c.name}${c.active ? "" : " (inactive)"}`]))}
        onChange={id => id && patch({ primary: [...primary, id], accounts: rule.accounts?.filter(i => i !== id) })} />
    </>}
    {mode === "smart" && <>
      <Select label="When all primaries are out of quota" value={rule.pool} options={{ shared: "All shared accounts", selected: "Selected accounts only", unassigned: "Unassigned accounts only" }}
        onChange={pool => patch({ pool, accounts: pool === "selected" ? [] : undefined })} />
      {rule.pool === "selected" && <Checks items={choices.filter(c => !primary.includes(c.id))} ids={accounts} onChange={accounts => patch({ accounts })} />}
      <Strategy value={rule} patch={patch} defaults={catalog.defaults} />
      <p className="text-xs text-text-muted">Only accounts enabled for sharing in Account Pool can be borrowed. Up to four attempts per request.</p>
    </>}
  </div>;
}

export function RoutingEditor({ value, onChange, catalog }) {
  const rules = value.providers || [];
  const setRules = providers => onChange({ mode: "restricted", providers });
  return <section className="space-y-3 text-sm">
    <h3 className="font-medium">Routing &amp; Assignment</h3>
    {catalog.error && <p role="alert" className="text-danger">{catalog.error}</p>}
    <Select label="Provider access" options={{ inherit: "Default / Inherit", restricted: "Only selected providers", ...(value.mode === "invalid" && { invalid: "Invalid policy · access blocked" }) }}
      value={value.mode} onChange={mode => mode === "restricted" ? setRules([]) : onChange({ mode })} />
    {value.mode === "restricted" && <>
      {rules.map(rule => <Rule key={rule.provider} rule={rule} catalog={catalog}
        update={next => setRules(rules.map(r => r === rule ? next : r))} remove={() => setRules(rules.filter(r => r !== rule))} />)}
      <Select label="Allowed providers" placeholder="Add a provider…" options={Object.fromEntries(catalog.providers
        .filter(p => !rules.some(r => r.provider === p)).map(p => [p, p]))}
        onChange={provider => provider && setRules([...rules, { provider, mode: "provider" }])} />
    </>}
  </section>;
}

export function RoutingSummary({ value, catalog }) {
  if (!value || value.mode === "inherit") return null;
  if (value.mode === "invalid") return <span className="text-danger">Invalid routing · access blocked</span>;
  return value.providers.map(r => <span key={r.provider} className="text-xs text-text-muted break-all">
    {r.provider} · {modes[r.mode]} {r.primary?.map(id => catalog.accounts.find(c => c.id === id)?.name || id.slice(0, 8)).join(" → ")}
    {r.mode === "smart" && ` · ${r.pool} · ${strategies[r.strategy || catalog.defaults.strategy]}`}
  </span>);
}

function Save({ save, children }) {
  const [status, setStatus] = useState("");
  return <div className="flex items-center gap-3">
    <button type="button" className={action} disabled={status === "Saving…"} onClick={async () => {
      setStatus("Saving…");
      try { await save(); setStatus("Saved"); } catch (err) { setStatus(err.message); }
    }}>{children}</button>
    <span role="status" className="text-xs">{status}</span>
  </div>;
}

function Quota({ id }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true);
    try { setData(await api(`/api/keys/routing?quota=${encodeURIComponent(id)}`)); }
    catch { setData({ windows: [] }); } finally { setLoading(false); }
  }
  return <div className="space-y-1 text-xs text-text-muted">
    <button type="button" className={action} disabled={loading} onClick={load}>{loading ? "Checking…" : "Check quota"}</button>
    {data?.checkedAt && <span className="ml-2">Checked {new Date(data.checkedAt).toLocaleString()}</span>}
    {data?.limited && <p>Usage limit reached</p>}
    {data?.windows.length === 0 && <p>Quota unavailable</p>}
    {data?.windows.map(w => <p key={w.name}>{w.name} · {w.remaining == null ? "Unknown" : `${w.remaining}% left`} · {w.resetAt ? `Reset ${new Date(w.resetAt).toLocaleString()}` : "Reset unknown"}</p>)}
  </div>;
}

function Sharing({ account, keys, defaults, onSave }) {
  const [sharing, setSharing] = useState(account.sharing || { mode: "legacy" });
  return <div className={panel}>
    <strong className="break-all">{account.name}{!account.active && " (inactive)"}</strong>
    {account.active && <Quota id={account.id} />}
    <div className={grid}>
      <Select label="Sharing" value={sharing.mode} options={{ legacy: "Standard routing · no lending", private: "Private · assigned keys only", shared: "All authorized keys", selected: "Selected keys only" }}
        onChange={mode => setSharing({ mode, reserve: sharing.reserve, keyIds: mode === "selected" ? [] : undefined })} />
      <label className="text-xs text-text-muted">Reserve (%)
        <input className={control} type="number" min={0} max={100} placeholder={`Default · ${defaults.reserve}`} value={sharing.reserve ?? ""}
          onChange={e => setSharing({ ...sharing, reserve: e.target.value === "" ? undefined : Number(e.target.value) })} />
      </label>
    </div>
    {sharing.mode === "selected" && <Checks items={keys} ids={sharing.keyIds || []} onChange={keyIds => setSharing({ ...sharing, keyIds })} />}
    <Save save={async () => { await api(`/api/providers/${account.id}`, { sharing }); onSave(sharing); }}>Save account</Save>
  </div>;
}

export function AccountPool({ catalog, setCatalog, keys }) {
  const [draft, setDraft] = useState(null);
  const defaults = draft || catalog.defaults;
  const codex = catalog.accounts.filter(c => c.provider === "codex");
  return <details className={panel}>
    <summary className="cursor-pointer font-medium">Account Pool · Codex ({codex.length})</summary>
    {catalog.error && <p role="alert">{catalog.error}</p>}
    <p className="text-xs text-text-muted">Defaults for Smart Fallback. Reserve protects primary owners and applies only to borrowers.</p>
    <Strategy value={defaults} patch={fields => setDraft({ ...defaults, ...fields })} />
    <div className={grid}>
      {[["reserve", "Default reserve (%)", 0, 100], ["ttlSeconds", "Quota cache (seconds)", 1, 3600]].map(([id, label, min, max]) =>
        <label key={id} className="text-xs text-text-muted">{label}
          <input type="number" className={control} min={min} max={max} value={defaults[id]} onChange={e => setDraft({ ...defaults, [id]: Number(e.target.value) })} />
        </label>)}
    </div>
    <Save save={async () => {
      await api("/api/settings", { accountRouting: defaults }, "PATCH");
      setCatalog(c => ({ ...c, defaults }));
    }}>Save defaults</Save>
    {!codex.length && <p>Add a Codex connection in Providers to configure sharing.</p>}
    {codex.map(account => <Sharing key={account.id} account={account} keys={keys} defaults={catalog.defaults}
      onSave={sharing => setCatalog(c => ({ ...c, accounts: c.accounts.map(a => a.id === account.id ? { ...a, sharing } : a) }))} />)}
  </details>;
}
