"use client";

// Pairing panel for bridge providers.
//
// A bridge holds its own session, so there is no API key to paste: the user
// types their WhatsApp number here, WhatsApp shows a pairing code, and the card
// only flips to "Linked" once the phone confirms it. Everything is polled from
// the local bridge, so nothing about one install leaks into another.

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Card, Badge } from "@/shared/components";

const BRIDGE_META = {
  "metaai-wa": {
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

export function BridgePairingPanel({ providerId }) {
  const meta = BRIDGE_META[providerId];
  const [status, setStatus] = useState({ state: "loading" });
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, { cache: "no-store" });
      const data = await res.json();
      setStatus(data);
    } catch {
      setStatus({ state: "offline" });
    }
  }, [providerId]);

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

  // Forgetting the session is destructive: the phone has to approve a new code
  // afterwards, so ask first instead of unlinking on a stray click.
  const unlink = async () => {
    if (!window.confirm("Unlink this WhatsApp session? The phone must pair again with a new code.")) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/bridge/${providerId}/pairing`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message || "Could not unlink the session.");
      } else {
        setStatus({ ...data, state: "unpaired" });
      }
    } catch {
      setError("Could not reach the bridge. Is it running?");
    } finally {
      setBusy(false);
    }
  };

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

  return (
    <>
      <div className="mb-4 flex items-center gap-3">
        <div className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
          <span className="material-symbols-outlined text-[20px]">phonelink_lock</span>
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium">WhatsApp connection</p>
          <p className="text-xs text-text-muted">
            {linked ? "This install is linked to your WhatsApp account." : "Link your own WhatsApp account to answer through Meta AI."}
          </p>
        </div>
        {linked ? (
          <Badge variant="success" size="sm">Linked</Badge>
        ) : offline ? (
          <Badge variant="error" size="sm">Bridge offline</Badge>
        ) : (
          <Badge variant="warning" size="sm">Not linked</Badge>
        )}
      </div>

      {linked ? (
        <div className="space-y-3">
          <div className="rounded-md border border-white/10 px-3 py-2 text-xs text-text-muted">
            Call the model as <span className="font-mono">{meta.model}</span>. Tool calling works: the
            bridge folds your function definitions into the prompt and turns the reply back into
            standard <span className="font-mono">tool_calls</span>.
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-text-muted">Endpoint</p>
            <CodeLine>{meta.endpoint}</CodeLine>
            <p className="mt-1 text-xs text-text-muted">
              Set <span className="font-mono">{meta.envVar}</span> to use a bridge on another loopback
              port. Keep it bound to 127.0.0.1: the session can speak as your WhatsApp account.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setStatus({ state: "loading" });
                refresh();
              }}
              className="text-xs text-primary hover:underline"
            >
              Refresh status
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={unlink}
              className="text-xs text-red-300 hover:underline disabled:opacity-50"
            >
              Link a different number
            </button>
          </div>
        </div>
      ) : hasCode ? (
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
            Waiting for WhatsApp to confirm. This card turns green on its own, and the bridge only
            starts answering after that.
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={sendCode}
              className="rounded-md border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
            >
              {busy ? "Requesting..." : "Send a new code"}
            </button>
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
        </div>
      ) : (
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
              <button
                type="submit"
                disabled={busy || phone.replace(/\D/g, "").length < 7}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                {busy || status.state === "starting" ? "Sending code..." : "Send code"}
              </button>
            </div>
            <p className="mt-1 text-xs text-text-muted">
              Country code first, digits only. No leading 0.
            </p>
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
      )}
    </>
  );
}

export default function BridgeSetupCard({ providerId }) {
  return (
    <Card className="xl:col-span-2">
      <BridgePairingPanel providerId={providerId} />
    </Card>
  );
}

BridgeSetupCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};

BridgePairingPanel.propTypes = {
  providerId: PropTypes.string.isRequired,
};
