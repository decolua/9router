"use client";

// Pairing panel for bridge providers.
//
// A bridge holds its own session, so there is no API key to paste: the user
// types their WhatsApp number, WhatsApp shows a pairing code, and the card
// only flips to "Linked" once the phone confirms it. The shape mirrors every
// other provider: a Connections card with an Add Connection button that opens
// a dialog, and one row per session afterwards.

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Card, Badge, Button, Modal, Toggle } from "@/shared/components";

const BRIDGE_META = {
  "metaai-wa": {
    name: "Meta AI (WhatsApp)",
    model: "metaai/meta-ai",
    endpoint: "http://127.0.0.1:8788/v1/chat/completions",
    envVar: "META_AI_BRIDGE_URL",
  },
};

const POLL_MS = 3000;

function CodeLine({ children }) {
  return (
    <code className="block overflow-x-auto rounded-md bg-black/30 px-3 py-2 font-mono text-xs text-text-main">
      {children}
    </code>
  );
}

CodeLine.propTypes = { children: PropTypes.node.isRequired };

// Body of the Add Connection dialog: phone -> code -> linked.
export function BridgePairingPanel({ providerId, onLinked }) {
  const meta = BRIDGE_META[providerId];
  const [status, setStatus] = useState({ state: "loading" });
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef(null);
  const linkedOnce = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, { cache: "no-store" });
      const data = await res.json();
      setStatus(data);
      if (data.state === "linked" && !linkedOnce.current) {
        linkedOnce.current = true;
        if (onLinked) onLinked(data);
      }
    } catch {
      setStatus({ state: "offline" });
    }
  }, [providerId, onLinked]);

  useEffect(() => {
    if (!meta) return undefined;
    refresh();
    return () => clearTimeout(timer.current);
  }, [meta, refresh]);

  // Keep polling while the link is not confirmed: a pairing code only becomes
  // a session after the phone approves it, so "ready" cannot be assumed.
  useEffect(() => {
    if (!meta) return undefined;
    const waiting = ["code", "starting", "unpaired", "expired", "offline", "loading"].includes(
      status.state
    );
    if (!waiting) return undefined;
    timer.current = setTimeout(refresh, POLL_MS);
    return () => clearTimeout(timer.current);
  }, [meta, status.state, refresh]);

  if (!meta) return null;

  const sendCode = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message || "Could not request a pairing code.");
      } else {
        setStatus({ ...data, phone: phone.replace(/\D/g, "") });
      }
    } catch {
      setError("Could not reach the bridge. Is it running?");
    } finally {
      setBusy(false);
    }
  };

  const linked = status.state === "linked";
  const hasCode = status.state === "code" && status.code;
  const offline = status.state === "offline";

  if (linked) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Badge variant="success" size="sm">Linked</Badge>
          <p className="text-sm text-text-muted">
            {status.phone ? `+${status.phone}` : "WhatsApp"} is connected. This bridge answers as that account.
          </p>
        </div>
        <div>
          <p className="mb-1 text-xs font-medium text-text-muted">Endpoint</p>
          <CodeLine>{meta.endpoint}</CodeLine>
          <p className="mt-1 text-xs text-text-muted">
            Model <span className="font-mono">{meta.model}</span>. Set{" "}
            <span className="font-mono">{meta.envVar}</span> to point at a bridge on another loopback port.
          </p>
        </div>
        <p className="text-xs text-text-muted">
          To move the session to another phone, close this dialog and use Delete on the connection row.
        </p>
      </div>
    );
  }

  if (hasCode) {
    return (
      <div className="space-y-4">
        <div>
          <p className="mb-1 text-xs font-medium text-text-muted">Your pairing code</p>
          <p className="select-all font-mono text-3xl font-semibold tracking-widest text-text-main">
            {status.code}
          </p>
          <p className="mt-1 text-xs text-text-muted">
            {status.expires_in > 0
              ? `Expires in ${Math.floor(status.expires_in / 60)}:${String(status.expires_in % 60).padStart(2, "0")}`
              : "Expires in a moment"}
          </p>
        </div>
        <ol className="list-decimal space-y-2 pl-5 text-sm">
          <li>Open WhatsApp on {status.phone ? `+${status.phone}` : "your phone"}.</li>
          <li>Go to Settings &gt; Linked devices &gt; Link a device.</li>
          <li>Choose &quot;Link with phone number instead&quot; and enter the code above.</li>
        </ol>
        <p className="text-xs text-text-muted">
          Waiting for WhatsApp to confirm. The connection row appears on its own once the code is accepted.
        </p>
        <div className="flex items-center gap-3">
          <Button size="sm" variant="secondary" disabled={busy} onClick={sendCode}>
            {busy ? "Requesting..." : "Send a new code"}
          </Button>
          <button
            type="button"
            onClick={() => {
              setStatus({ state: "unpaired" });
              setError("");
            }}
            className="text-xs text-text-muted hover:text-text-main"
          >
            Use another number
          </button>
        </div>
        {(error || status.error) && (
          <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error || status.error}
          </p>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={sendCode} className="space-y-4">
      <div>
        <label htmlFor="bridge-phone" className="mb-1 block text-xs font-medium text-text-muted">
          WhatsApp number
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="bridge-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            placeholder="6281234567890"
            className="flex-1 rounded-md border border-white/10 bg-black/20 px-3 py-2 text-sm text-text-main outline-none focus:border-primary"
          />
          <Button
            type="submit"
            size="sm"
            disabled={busy || phone.replace(/\D/g, "").length < 7}
          >
            {busy || status.state === "starting" ? "Sending code..." : "Send code"}
          </Button>
        </div>
        <p className="mt-1 text-xs text-text-muted">Country code first, digits only. No leading 0.</p>
      </div>

      {(error || status.error) && (
        <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error || status.error}
        </p>
      )}

      {offline && (
        <div className="space-y-2 text-xs text-text-muted">
          <p>The bridge process is not running. Start it, then reload this page:</p>
          <CodeLine>cd tools/whatsapp-meta-bridge &amp;&amp; go build -o wametaai . &amp;&amp; ./wametaai</CodeLine>
        </div>
      )}

      <div className="rounded-md border border-white/10 px-3 py-2 text-xs text-text-muted">
        The session is stored on this machine only (<span className="font-mono">wametaai.db</span>)
        and is never uploaded or shared.
      </div>
    </form>
  );
}

BridgePairingPanel.propTypes = {
  providerId: PropTypes.string.isRequired,
  onLinked: PropTypes.func,
};

export default function BridgeSetupCard({ providerId }) {
  const meta = BRIDGE_META[providerId];
  const [status, setStatus] = useState({ state: "loading" });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [strategy, setStrategy] = useState(null);
  const [sticky, setSticky] = useState("1");
  const timer = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, { cache: "no-store" });
      setStatus(await res.json());
    } catch {
      setStatus({ state: "offline" });
    }
  }, [providerId]);

  useEffect(() => {
    if (!meta) return undefined;
    refresh();
    timer.current = setInterval(refresh, 15000);
    return () => clearInterval(timer.current);
  }, [meta, refresh]);

  // Same settings key the other providers write, so the toggle reads back
  // identically after a reload.
  useEffect(() => {
    if (!meta) return;
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => {
        const override = (data.providerStrategies || {})[providerId] || {};
        setStrategy(override.fallbackStrategy || null);
        setSticky(override.stickyRoundRobinLimit != null ? String(override.stickyRoundRobinLimit) : "1");
      })
      .catch(() => {});
  }, [meta, providerId]);

  const saveStrategy = async (next, limit) => {
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const data = res.ok ? await res.json() : {};
      const updated = { ...(data.providerStrategies || {}) };
      const override = {};
      if (next) override.fallbackStrategy = next;
      if (next === "round-robin" && limit !== "") override.stickyRoundRobinLimit = Number(limit) || 3;
      if (Object.keys(override).length === 0) delete updated[providerId];
      else updated[providerId] = override;
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerStrategies: updated }),
      });
    } catch (e) {
      console.log("saveStrategy error:", e);
    }
  };

  if (!meta) return null;

  const linked = status.state === "linked";
  const offline = status.state === "offline";

  const unlink = async () => {
    if (!window.confirm("Delete this WhatsApp session? The phone must pair again with a new code.")) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message || "Could not delete the session.");
      } else {
        setStatus({ state: "unpaired" });
      }
    } catch {
      setError("Could not reach the bridge. Is it running?");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="xl:col-span-2">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-lg font-semibold">Connections</h2>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-text-muted font-medium">Round Robin</span>
          <Toggle
            checked={strategy === "round-robin"}
            onChange={(enabled) => {
              const next = enabled ? "round-robin" : null;
              setStrategy(next);
              if (enabled && !sticky) setSticky("1");
              saveStrategy(next, enabled ? (sticky || "1") : sticky);
            }}
          />
          {strategy === "round-robin" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-text-muted">Sticky:</span>
              <input
                type="number"
                min={1}
                value={sticky}
                onChange={(e) => {
                  setSticky(e.target.value);
                  saveStrategy("round-robin", e.target.value);
                }}
                className="w-16 rounded-md border border-border bg-background px-2 py-1 text-xs focus:border-primary focus:outline-none"
              />
            </div>
          )}
        </div>
      </div>

      {!linked ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-text-muted">
            No connections yet
            {offline && (
              <span className="block text-xs text-red-300">
                The local bridge process is not running.
              </span>
            )}
          </p>
          <Button size="sm" icon="add_circle" onClick={() => setOpen(true)}>
            Add Connection
          </Button>
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-black/[0.03] dark:divide-white/[0.03]">
          <div className="flex items-center justify-between gap-3 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <span className="material-symbols-outlined text-[18px]">phonelink_lock</span>
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{meta.name}</p>
                <p className="truncate text-xs text-text-muted">
                  {status.phone ? `+${status.phone}` : "WhatsApp linked device"} · {meta.model}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <Badge variant="success" size="sm">Active</Badge>
              <button
                type="button"
                disabled={busy}
                onClick={unlink}
                title="Delete session"
                className="text-text-muted hover:text-red-300 disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[18px]">delete</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title={`Add Connection · ${meta.name}`}
        size="lg"
      >
        <BridgePairingPanel
          providerId={providerId}
          onLinked={(data) => {
            setStatus(data);
            setTimeout(() => setOpen(false), 1200);
          }}
        />
      </Modal>
    </Card>
  );
}

BridgeSetupCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
