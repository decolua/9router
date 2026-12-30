"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ROUTING_DEFAULTS, smartResetWindows, supportsQuotaRanking } from "@/shared/utils/accountRouting.js";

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

function Select({ label, options, value, onChange, placeholder, allowDefault }) {
  const id = useId();
  const trigger = useRef(null);
  const search = useRef(null);
  const list = useRef(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = [...(allowDefault ? [["", placeholder]] : []), ...Object.entries(options)]
    .filter(([key, text]) => terms.every(term => `${text} ${key}`.toLowerCase().includes(term)));
  const display = options[value] || placeholder || "Select an option…";

  useEffect(() => { if (open) search.current?.focus(); }, [open]);

  function close(restoreFocus = false) {
    setOpen(false);
    setQuery("");
    if (restoreFocus) trigger.current?.focus();
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const items = [...(list.current?.querySelectorAll("button") || [])];
      const index = items.indexOf(event.target);
      const next = event.key === "ArrowDown" ? items[index + 1] : (index < 0 ? items.at(-1) : items[index - 1]);
      (next || search.current)?.focus();
    } else if (event.key === "Enter" && event.target === search.current) {
      event.preventDefault();
      list.current?.querySelector("button")?.click();
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-text-muted" onKeyDown={onKeyDown}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <span id={`${id}-label`}>{label}</span>
      <button ref={trigger} type="button" className={`${control} flex items-center justify-between gap-2 text-left`}
        aria-labelledby={`${id}-label ${id}-value`} aria-expanded={open} aria-controls={open ? `${id}-options` : undefined}
        onClick={() => open ? close() : setOpen(true)}>
        <span id={`${id}-value`} className="truncate">{display}</span><span aria-hidden="true">▾</span>
      </button>
      {open && <div id={`${id}-options`} className="space-y-1 rounded-lg border border-border p-1.5">
        <input ref={search} type="search" className={control} aria-label={`Search ${label.toLowerCase()}`} placeholder="Search options…"
          value={query} onChange={e => setQuery(e.target.value)} />
        <div ref={list} className="max-h-48 overflow-y-auto" role="group" aria-labelledby={`${id}-label`}>
          {visible.map(([key, text]) => <button key={key} type="button" aria-pressed={key === (value ?? "")}
            className="block w-full break-all rounded-md px-3 py-2 text-left text-sm text-text-main hover:bg-primary/10 focus:bg-primary/10 aria-pressed:font-semibold"
            onClick={() => { close(true); onChange(key || undefined); }}>{text}</button>)}
          {!visible.length && <p role="status" className="px-3 py-2">{terms.length ? "No matching options." : "No options available."}</p>}
        </div>
      </div>}
    </div>
  );
}

function Strategy({ value, patch, defaults, provider }) {
  const availableWindows = provider ? smartResetWindows(provider) : Object.keys(windows);
  return <div className={grid}>
    <Select label="Fallback strategy" options={strategies} value={value.strategy} onChange={strategy => patch({ strategy })} allowDefault={!!defaults}
      placeholder={defaults && `Default · ${strategies[defaults.strategy]}`} />
    {availableWindows.length > 1 ? <Select label={provider ? "Reset window" : "Codex reset window"} options={Object.fromEntries(availableWindows.map(id => [id, windows[id]]))}
      value={value.resetWindow} onChange={resetWindow => patch({ resetWindow })} allowDefault={!!defaults}
      placeholder={defaults && `Default · ${windows[defaults.resetWindow]}`} />
      : <p className="self-end py-2 text-xs text-text-muted">Nearest reset uses the provider’s reported usage reset.</p>}
  </div>;
}

function accountLabel({ name, email, active }) {
  return `${name}${email && email !== name ? ` · ${email}` : ""}${active === false ? " (inactive)" : ""}`;
}

function Selections({ label, placeholder, items, ids, onChange, ordered }) {
  const names = new Map(items.map(item => [item.id, accountLabel(item)]));
  function move(index) {
    const next = [...ids];
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
    onChange(next);
  }
  return <div className="space-y-2">
    {ids.map((id, index) => {
      const name = names.get(id) || `Missing · ${id}`;
      return <div key={id} className="flex items-center justify-between gap-3">
        <span className="flex-1 break-all">{ordered && `${index + 1}. `}{name}</span>
        {ordered && <button type="button" className={action} aria-label={`Move up ${name}`} disabled={!index} onClick={() => move(index)}>Move up</button>}
        <button type="button" className={action} aria-label={`Remove ${name}`} onClick={() => onChange(ids.filter(v => v !== id))}>Remove</button>
      </div>;
    })}
    <Select label={label} placeholder={placeholder} options={Object.fromEntries([...names].filter(([id]) => !ids.includes(id)))}
      onChange={id => { if (id) onChange([...ids, id]); }} />
  </div>;
}

function Rule({ rule, catalog, update, remove }) {
  const { provider, mode, primary = [], accounts = [] } = rule;
  const choices = catalog.accounts.filter(c => c.provider === provider);
  const noAuth = catalog.noAuthProviders?.includes(provider);
  const hasQuota = supportsQuotaRanking(provider);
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
    <Select label="Account selection" value={mode} options={noAuth ? { provider: modes.provider } : modes} onChange={changeMode} />
    {noAuth && <p className="text-xs text-text-muted">This provider doesn’t use account connections.</p>}
    {mode !== "provider" && <>
      {primary.map((id, i) => <div className="flex items-center gap-3" key={id}>
        <span className="flex-1 break-all">{i + 1}. {choices.find(c => c.id === id)?.name || `Missing · ${id}`}</span>
        <button type="button" className={action} onClick={() => move(i)} disabled={!i}>Move up</button>
        <button type="button" className={action} onClick={() => patch({ primary: primary.filter(v => v !== id) })}>Remove</button>
      </div>)}
      <Select label="Primary accounts · first available wins" placeholder="Add an account…"
        options={Object.fromEntries(choices.filter(c => !primary.includes(c.id)).map(c => [c.id, accountLabel(c)]))}
        onChange={id => id && patch({ primary: [...primary, id], accounts: rule.accounts?.filter(i => i !== id) })} />
    </>}
    {mode === "smart" && <>
      <Select label="When all primaries are out of quota" value={rule.pool} options={{ shared: "All shared accounts", selected: "Selected accounts only", unassigned: "Unassigned accounts only" }}
        onChange={pool => patch({ pool, accounts: pool === "selected" ? [] : undefined })} />
      {rule.pool === "selected" && <Selections label="Fallback accounts" placeholder="Add a fallback account…"
        items={choices.filter(c => !primary.includes(c.id))} ids={accounts} onChange={accounts => patch({ accounts })} ordered={!hasQuota} />}
      {hasQuota ? <Strategy value={rule} patch={patch} defaults={catalog.defaults} provider={provider} />
        : <p className="text-xs text-text-muted">Manual order · {rule.pool === "selected" ? "backup list order" : "provider account priority"}. Only explicit quota exhaustion triggers borrowing. Quota ranking and reserves are unavailable.</p>}
      <p className="text-xs text-text-muted">Only accounts enabled for sharing in Account Pool can be borrowed. Up to four backup attempts per request.</p>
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
        .filter(p => !rules.some(r => r.provider === p)).map(p => [p, catalog.providerNames?.[p] || p]))}
        onChange={provider => provider && setRules([...rules, { provider, mode: "provider" }])} />
    </>}
  </section>;
}

export function RoutingSummary({ value, catalog }) {
  if (!value || value.mode === "inherit") return null;
  if (value.mode === "invalid") return <span className="text-danger">Invalid routing · access blocked</span>;
  return value.providers.map(r => <span key={r.provider} className="text-xs text-text-muted break-all">
    {r.provider} · {modes[r.mode]} {r.primary?.map(id => catalog.accounts.find(c => c.id === id)?.name || id.slice(0, 8)).join(" → ")}
    {r.mode === "smart" && ` · ${r.pool} · ${supportsQuotaRanking(r.provider) ? strategies[r.strategy || catalog.defaults.strategy] : "Manual order"}`}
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
  const hasQuota = supportsQuotaRanking(account.provider);
  return <div className={panel}>
    <strong className="break-all">{account.name}{!account.active && " (inactive)"}</strong>
    {hasQuota && account.active && <Quota id={account.id} />}
    <div className={grid}>
      <Select label="Sharing" value={sharing.mode} options={{ legacy: "Standard routing · no lending", private: "Private · assigned keys only", shared: "All authorized keys", selected: "Selected keys only" }}
        onChange={mode => setSharing({ mode, reserve: sharing.reserve, keyIds: mode === "selected" ? [] : undefined })} />
      {hasQuota && <label className="text-xs text-text-muted">Reserve (%)
        <input className={control} type="number" min={0} max={100} placeholder={`Default · ${defaults.reserve}`} value={sharing.reserve ?? ""}
          onChange={e => setSharing({ ...sharing, reserve: e.target.value === "" ? undefined : Number(e.target.value) })} />
      </label>}
    </div>
    {sharing.mode === "selected" && <Selections label="Authorized keys" placeholder="Add a key…"
      items={keys} ids={sharing.keyIds || []} onChange={keyIds => setSharing({ ...sharing, keyIds })} />}
    <Save save={async () => { await api(`/api/providers/${account.id}`, { sharing }); onSave(sharing); }}>Save account</Save>
  </div>;
}

export function AccountPool({ catalog, setCatalog, keys }) {
  const [draft, setDraft] = useState(null);
  const [selectedProvider, setSelectedProvider] = useState(null);
  const defaults = draft || catalog.defaults;
  const providers = [...new Set(catalog.accounts.map(c => c.provider))].filter(id => !catalog.noAuthProviders?.includes(id)).sort();
  const provider = providers.includes(selectedProvider) ? selectedProvider : providers[0];
  const accounts = catalog.accounts.filter(c => c.provider === provider);
  return <details className={panel}>
    <summary className="cursor-pointer font-medium">Account Pool</summary>
    {catalog.error && <p role="alert">{catalog.error}</p>}
    <p className="text-xs text-text-muted">Quota-based defaults for Codex and Kiro. Reserve protects primary owners and applies only to borrowers.</p>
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
    {!providers.length && <p>Add a connection in Providers to configure sharing.</p>}
    {providers.length > 0 && <Select label="Pool provider" value={provider} onChange={setSelectedProvider}
      options={Object.fromEntries(providers.map(id => [id, catalog.providerNames?.[id] || id]))} />}
    {accounts.map(account => <Sharing key={account.id} account={account} keys={keys} defaults={catalog.defaults}
      onSave={sharing => setCatalog(c => ({ ...c, accounts: c.accounts.map(a => a.id === account.id ? { ...a, sharing } : a) }))} />)}
  </details>;
}
