"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { Button, Card, ModelSelectModal } from "@/shared/components";
import ApiKeySelect, { useCliApiKey } from "./ApiKeySelect";

const SETTINGS = "/api/cli-tools/antigravity-desktop-settings";

async function requestSettings(method, payload, signal) {
  const res = await fetch(SETTINGS, {
    method, signal, cache: "no-store",
    ...(payload && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
  });
  if (res.status === 403) throw new Error("Open the dashboard on the computer running Antigravity.");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not read Desktop settings.");
  return data;
}

export default function AntigravityDesktopCard({ tool, apiKeys, activeProviders }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState("GET");
  const [notice, setNotice] = useState(null);
  const [models, setModels] = useState([]);
  const [aliases, setAliases] = useState({});
  const [picking, setPicking] = useState(false);
  const activeKeys = apiKeys.filter(k => k.isActive && !k.limitStatus?.expired && !k.limitStatus?.blocked);
  const { picker, resetKey } = useCliApiKey(activeKeys, status?.configuredKey, false);
  const selectedKey = activeKeys.find(k => k.key === picker.value);
  const blocked = !status?.installed || status?.problem || status?.mitm;
  const overLimit = models.length > tool.maxModels;

  const showSettings = useCallback((data) => {
    setStatus(data);
    setModels(data.models || []);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    requestSettings("GET", null, signal)
      .then(data => { if (!signal.aborted) showSettings(data); })
      .catch(error => { if (!signal.aborted) setNotice({ error: true, text: error.message }); })
      .finally(() => { if (!signal.aborted) setBusy(""); });
    return () => controller.abort();
  }, [showSettings]);

  const chooseModels = async () => {
    setNotice(null);
    try {
      const res = await fetch("/api/models/alias", { cache: "no-store" });
      if (!res.ok) throw new Error("Could not load model aliases. Try again.");
      setAliases((await res.json()).aliases || {});
      setPicking(true);
    } catch (error) {
      setNotice({ error: true, text: error.message });
    }
  };
  const add = items => setModels(current => [...new Set([...current, ...items.map(m => m.value)])]);
  const remove = items => {
    const ids = new Set(items.map(m => m.value));
    setModels(current => current.filter(id => !ids.has(id)));
  };
  const submit = async (method, payload) => {
    setBusy(method);
    setNotice(null);
    try {
      showSettings(await requestSettings(method, payload));
      resetKey();
      if (method !== "GET") setNotice({ text: method === "DELETE"
        ? "Restored. Quit and reopen Antigravity to use the original setup."
        : "Applied. Quit Antigravity completely and reopen it. Look for 9Router in the model picker." });
    } catch (error) {
      setNotice({ error: true, text: error.message });
    } finally {
      setBusy("");
    }
  };
  const refresh = () => submit("GET");
  const save = () => submit("POST", { models, keyId: selectedKey?.id || null, revision: status.revision });
  const restore = () => submit("DELETE", { revision: status.revision });

  return (
    <Card className="flex flex-col gap-4" aria-busy={!!busy}>
      <div className="flex items-center gap-3">
        <Image src={tool.image} width={32} height={32} alt="" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">Antigravity Desktop</h2>
          <p className="text-xs text-text-muted" role="status">{busy === "GET" ? "Checking installation…" : !status ? "Unavailable" : status.has9Router ? "Configured" : status.canRestore ? "Needs attention" : status.installed ? "Not configured" : "Not installed"}</p>
        </div>
        <Button variant="ghost" size="sm" icon="refresh" disabled={!!busy} onClick={refresh}>Refresh</Button>
      </div>
      {status?.mitm && <p className="text-sm text-amber-700 dark:text-amber-300" role="alert">Turn off Antigravity DNS in <Link className="underline" href="/dashboard/mitm">MITM Tools</Link> before applying. Other tools can stay on.</p>}
      {status?.problem && <p className="text-sm text-amber-700 dark:text-amber-300" role="alert">{status.problem}</p>}
      {status && !status.installed && !status.problem && <p className="text-sm text-text-muted">Install <a className="underline" href="https://antigravity.google/download" target="_blank" rel="noopener noreferrer">Antigravity Desktop</a> on this computer and sign in to Google, then refresh. The separate IDE and CLI are not changed.</p>}
      {status?.installed && !status.problem && (
        <fieldset disabled={!!busy} className="grid min-w-0 grid-cols-1 items-start gap-3 border-t border-border pt-4 sm:grid-cols-[8rem_minmax(0,1fr)]">
          <span className="text-xs text-text-muted sm:pt-2.5 sm:text-right">Endpoint</span>
          <span className="break-all rounded-full px-3 py-2 font-mono text-xs lg-inset">{status.endpoint} · Local only</span>
          <span className="text-xs text-text-muted sm:pt-2.5 sm:text-right">9Router API key</span>
          <div className="min-w-0">
            <ApiKeySelect {...picker} />
            {!selectedKey && <p className="mt-1 text-xs text-text-muted">{!picker.value && !status.requiresKey && !status.configuredKey ? "No key required for local use." : <>Select an active key from <Link className="underline" href="/dashboard/endpoint">this 9Router instance</Link>.</>}</p>}
          </div>
          <span className="text-xs text-text-muted sm:pt-2.5 sm:text-right">Models &amp; combos</span>
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex min-h-10 flex-wrap items-center gap-1.5 rounded-[18px] p-2 lg-inset">
              {models.map(id => (
                <span key={id} className="flex max-w-full items-center gap-1 rounded-xl bg-surface py-1 pl-2.5 pr-1 text-xs">
                  <span className="truncate" title={id}>{id}</span>
                  <button type="button" aria-label={`Remove ${id}`} className="flex size-6 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-surface-2 hover:text-red-500" onClick={() => remove([{ value: id }])}><span aria-hidden="true" className="material-symbols-outlined text-[15px]">close</span></button>
                </span>
              ))}
              <Button variant="secondary" icon="add" size="sm" onClick={chooseModels}>Add model</Button>
            </div>
            <p className={`text-xs ${overLimit ? "text-red-600 dark:text-red-400" : "text-text-muted"}`} aria-live="polite">{models.length} / {tool.maxModels} selected{overLimit ? ". Remove some models to continue." : ""}</p>
          </div>
        </fieldset>
      )}
      {status?.installed && !status.problem && <p className="text-xs leading-relaxed text-text-muted">Apply adds a reversible startup block to <strong>{status.profile}</strong>. Google requests pass through local 9Router to Google. Only selected custom models use your 9Router key. No system certificate or DNS changes.</p>}
      {notice && <p role={notice.error ? "alert" : "status"} className={`text-sm ${notice.error ? "text-red-600 dark:text-red-400" : "text-green-700 dark:text-green-400"}`}>{notice.text}</p>}
      {(status?.installed || status?.canRestore) && <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
        {status.canRestore && <Button variant="secondary" icon="restore" disabled={!!busy} loading={busy === "DELETE"} onClick={restore}>Restore</Button>}
        {status.installed && <Button icon="check" disabled={!!busy || !!blocked || !models.length || overLimit || (!selectedKey && !!(status.requiresKey || picker.value || status.configuredKey))} loading={busy === "POST"} onClick={save}>Apply</Button>}
      </div>}
      {picking && <ModelSelectModal isOpen onClose={() => setPicking(false)} title="Add models and combos" activeProviders={activeProviders} modelAliases={aliases} addedModelValues={models} closeOnSelect={false} onSelect={model => add([model])} onDeselect={model => remove([model])} onSelectBatch={add} onDeselectBatch={remove} />}
    </Card>
  );
}
