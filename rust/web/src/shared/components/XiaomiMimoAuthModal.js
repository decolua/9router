"use client";

import { useState, useEffect, useRef } from "react";
import PropTypes from "prop-types";
import { Modal, Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";

/**
 * Xiaomi MiMo Desktop Plan auth modal.
 *
 * Desktop Plan = Xiaomi account weekly quota (mimo-v2.6 family). Two ways in:
 *   1. Import local MiMo Desktop credentials (~/.local/share/mimocode/auth.json)
 *   2. Server-side login — no Desktop needed; picks a MiMo account cluster
 *      (cn / sgp / ams / ru / in). The account session (passToken) is captured
 *      server-side and stored per connection.
 *
 * Token Plan (cloud sk- API key) uses the standard "API Key" entry point.
 */

const REQUEST_TIMEOUT_MS = 5000;
const LOGIN_TIMEOUT_MS = 14 * 60 * 1000;
const POLL_INTERVAL_MS = 2500;

const CLUSTERS = [
  { id: "cn", flag: "🇨🇳", name: "China (Mainland)", host: "mimo-server-cn" },
  { id: "sgp", flag: "🇸🇬", name: "Singapore", host: "mimo-server-sgp" },
  { id: "ams", flag: "🇪🇺", name: "Europe · Amsterdam", host: "mimo-server-ams" },
  { id: "ru", flag: "🇷🇺", name: "Russia", host: "mimo-server-ru" },
  { id: "in", flag: "🇮🇳", name: "India", host: "mimo-server-in" },
];

export default function XiaomiMimoAuthModal({ isOpen, onSuccess, onClose }) {
  const [phase, setPhase] = useState("detecting");
  const [detectResult, setDetectResult] = useState(null);
  const [existingConnection, setExistingConnection] = useState(null);
  const [error, setError] = useState(null);

  // Server-side session login
  const [showClusterModal, setShowClusterModal] = useState(false);
  const [sessBusy, setSessBusy] = useState(false);
  const [sessPolling, setSessPolling] = useState(false);
  const [sessError, setSessError] = useState(null);
  const [sessPageUrl, setSessPageUrl] = useState(null);
  const modalRef = useRef(null);

  const handleClose = () => {
    modalRef.current?.abort();
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    const modal = new AbortController();
    modalRef.current = modal;
    const { signal } = modal;
    setSessBusy(false);
    setSessPolling(false);
    setSessPageUrl(null);
    setPhase("detecting");
    setError(null);
    setDetectResult(null);
    setExistingConnection(null);
    setShowClusterModal(false);
    setSessError(null);

    const runDetect = async () => {
      try {
        const res = await fetch("/api/oauth/xiaomi-mimo/auto-import", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        if (signal.aborted) return;
        if (res.status === 501) {
          setPhase("unsupported");
          return;
        }
        if (!res.ok) throw new Error("Detection failed");
        const data = await res.json();
        if (signal.aborted) return;

        if (data.found && data.apiKey) {
          setDetectResult(data);
          setPhase("found");

          // Non-blocking: flag an already-imported account
          fetch("/api/providers", { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
            .then((r) => r.json())
            .then((provData) => {
              const foundConn = (provData.connections || []).find(
                (c) =>
                  c.provider === "xiaomi-mimo" &&
                  data.uid &&
                  (c.email === `${data.uid}@xiaomi` ||
                    c.providerSpecificData?.uid === data.uid ||
                    c.providerSpecificData?.mimoUserId === data.uid),
              );
              if (!signal.aborted && foundConn) setExistingConnection(foundConn);
            })
            .catch(() => {});
        } else {
          setPhase(data.found === false ? "not-found" : "detect-error");
        }
      } catch {
        if (!signal.aborted) setPhase("detect-error");
      }
    };

    runDetect();
    return () => {
      modal.abort();
      modalRef.current = null;
    };
  }, [isOpen]);

  // Import the auto-detected local desktop credentials
  const handleImportLocal = async () => {
    const signal = modalRef.current?.signal;
    if (!signal || signal.aborted || !detectResult?.apiKey || sessBusy || sessPolling) return;
    setPhase("importing");
    setError(null);

    try {
      const res = await fetch("/api/oauth/xiaomi-mimo/api-key", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: detectResult.apiKey,
          uid: detectResult.uid,
          baseUrl: detectResult.baseUrl,
          mimoPassToken: detectResult.mimoPassToken ?? undefined,
          mimoUserId: detectResult.mimoUserId ?? undefined,
          mimoCUserId: detectResult.mimoCUserId ?? undefined,
        }),
      });
      const data = await res.json();
      if (signal.aborted) return;
      if (!res.ok || !data.success) throw new Error(data.error || "Import failed");
      onSuccess?.(data.connection);
      handleClose();
    } catch (err) {
      if (signal.aborted) return;
      setPhase("found");
      setError("Could not import local credentials.");
    }
  };

  // Server-side login (account.xiaomi.com) for the chosen cluster
  const startSessionLogin = async (region) => {
    const signal = modalRef.current?.signal;
    if (!signal || signal.aborted || sessBusy || sessPolling) return;
    setSessBusy(true);
    setSessError(null);
    setShowClusterModal(false);
    setSessPageUrl(null);
    const login = new AbortController();
    const cancel = () => login.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(cancel, LOGIN_TIMEOUT_MS);
    let timer;
    const finish = () => {
      clearTimeout(deadline);
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) return;
      setSessBusy(false);
      setSessPolling(false);
      setSessPageUrl(null);
      if (login.signal.aborted) setSessError("Login timed out. Please retry.");
    };
    login.signal.addEventListener("abort", finish, { once: true });
    try {
      const res = await fetch("/api/oauth/xiaomi-mimo/login/start", {
        method: "POST",
        signal: AbortSignal.any([login.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ region }),
      });
      if (login.signal.aborted) return;
      if ([404, 405, 501].includes(res.status)) {
        finish();
        setSessError("Browser login is not supported on this server.");
        return;
      }
      const data = await res.json();
      if (login.signal.aborted) return;
      if (!res.ok || !data.state || !data.pageUrl || new URL(data.pageUrl, window.location.href).origin !== window.location.origin) {
        throw new Error("Failed to start login");
      }
      setSessPageUrl(data.pageUrl);
      window.open(data.pageUrl, "mimo-session-login", "width=500,height=760");
      setSessPolling(true);
      const poll = async () => {
        if (login.signal.aborted) return;
        try {
          const sres = await fetch(`/api/oauth/xiaomi-mimo/login/status?state=${encodeURIComponent(data.state)}`, {
            signal: login.signal,
          });
          const sd = await sres.json();
          if (login.signal.aborted) return;
          if (sres.ok && sd.status === "pending") {
            timer = setTimeout(poll, POLL_INTERVAL_MS);
            return;
          }
          if (!sres.ok || sd.status !== "done" || !sd.passToken) throw new Error("Login session expired — please retry.");
          const save = await fetch("/api/oauth/xiaomi-mimo/api-key", {
            method: "POST",
            signal: login.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              apiKey: "",
              uid: sd.userId || null,
              mimoPassToken: sd.passToken,
              mimoUserId: sd.userId || null,
              mimoCUserId: sd.cUserId || null,
              region: sd.region || region,
            }),
          });
          const saved = await save.json();
          if (login.signal.aborted) return;
          if (!save.ok || !saved.success) throw new Error("Failed to save credentials");
          finish();
          onSuccess?.(saved.connection);
          handleClose();
        } catch (err) {
          if (login.signal.aborted || signal.aborted) return;
          finish();
          setSessError("Could not complete browser login. Please retry.");
        }
      };
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    } catch (err) {
      if (login.signal.aborted) return;
      finish();
      setSessError(err.name === "TimeoutError" ? "Login timed out. Please retry." : "Failed to start login");
    }
  };

  // The server-login card, shown in both the found and not-found states
  const renderServerLogin = () => (
    <div className="bg-surface p-3 rounded-lg border border-border flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="material-symbols-outlined text-primary text-base">login</span>
          <span className="text-xs sm:text-sm font-semibold">Browser Login</span>
          <span className="text-[11px] text-text-muted">No Desktop required</span>
        </div>
        <span className="text-[11px] text-text-muted">Weekly quota</span>
      </div>
      {sessPolling ? (
        <div className="flex flex-col gap-1.5">
          <Button variant="outline" size="sm" fullWidth disabled>
            Waiting for login...
          </Button>
          {sessPageUrl && (
            <Button
              onClick={() => window.open(sessPageUrl, "mimo-session-login", "width=500,height=760")}
              variant="ghost"
              size="sm"
              fullWidth
            >
              Reopen login window
            </Button>
          )}
        </div>
      ) : (
        <Button onClick={() => setShowClusterModal(true)} variant="outline" size="sm" fullWidth disabled={sessBusy}>
          {sessBusy ? "Starting..." : "Choose cluster & sign in"}
        </Button>
      )}
      {sessError && <p className="text-[11px] text-red-500">{translate(sessError)}</p>}
    </div>
  );

  return (
    <Modal isOpen={isOpen} title={translate("Connect Xiaomi MiMo")} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-3.5">
        {/* Detecting */}
        {phase === "detecting" && (
          <div className="text-center py-6">
            <div className="size-12 mx-auto mb-3 rounded-full bg-primary/10 flex items-center justify-center">
              <span className="material-symbols-outlined text-2xl text-primary animate-spin">
                progress_activity
              </span>
            </div>
            <p className="text-sm text-text-muted">Reading local MiMo Desktop credentials...</p>
          </div>
        )}

        {/* Importing */}
        {phase === "importing" && (
          <div className="text-center py-6">
            <div className="size-12 mx-auto mb-3 rounded-full bg-primary/10 flex items-center justify-center">
              <span className="material-symbols-outlined text-2xl text-primary animate-spin">
                progress_activity
              </span>
            </div>
            <p className="text-sm font-medium">Connecting...</p>
          </div>
        )}

        {/* Found local desktop credentials */}
        {phase === "found" && detectResult && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted px-0.5">
              <span className="material-symbols-outlined text-primary text-sm">desktop_windows</span>
              <span>Desktop Plan · Local credentials</span>
            </div>

            {existingConnection ? (
              <div className="bg-blue-50 dark:bg-blue-900/20 p-3 rounded-lg border border-blue-200 dark:border-blue-800">
                <div className="flex gap-2.5 items-start">
                  <span className="material-symbols-outlined text-blue-600 dark:text-blue-400 text-lg mt-0.5">
                    check_circle
                  </span>
                  <div className="text-sm text-blue-800 dark:text-blue-200">
                    <p className="font-medium">This account is already connected (no need to import again)</p>
                    <p className="text-xs mt-0.5 opacity-80">
                      UID: {detectResult.uid || "—"} · Status: {existingConnection.testStatus === "active" ? "Active" : "Untested"}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-green-50 dark:bg-green-900/20 p-3 rounded-lg border border-green-200 dark:border-green-800">
                <div className="flex gap-2.5 items-start">
                  <span className="material-symbols-outlined text-green-700 dark:text-green-400 text-lg mt-0.5">
                    check_circle
                  </span>
                  <div className="text-sm text-green-800 dark:text-green-200">
                    <p className="font-medium">Xiaomi MiMo Desktop credentials found!</p>
                    <p className="text-xs mt-0.5 opacity-80">
                      UID: {detectResult.uid || "—"} · Source: {detectResult.source?.split(/[\\/]/).pop()}
                    </p>
                  </div>
                </div>
              </div>
            )}

            {error && (
              <div className="bg-red-50 dark:bg-red-900/20 p-2.5 rounded-lg border border-red-200 dark:border-red-800">
                <p className="text-xs text-red-600 dark:text-red-400">{translate(error)}</p>
              </div>
            )}

            <div className="flex gap-2">
              <Button onClick={handleImportLocal} disabled={sessBusy || sessPolling} variant={existingConnection ? "outline" : "default"} fullWidth>
                {existingConnection ? "Re-sync local credentials" : "Connect with local credentials"}
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                {existingConnection ? "Close" : "Cancel"}
              </Button>
            </div>

            <div className="relative my-1">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-border" />
              </div>
              <div className="relative flex justify-center text-xs text-text-muted">
                <span className="bg-surface px-2">or</span>
              </div>
            </div>

            {renderServerLogin()}
          </div>
        )}

        {/* No local desktop credentials */}
        {["not-found", "unsupported", "detect-error"].includes(phase) && (
          <div className="flex flex-col gap-3">
            <div className="bg-amber-50 dark:bg-amber-900/20 p-3 rounded-lg border border-amber-200 dark:border-amber-800">
              <div className="flex gap-2.5 items-start">
                <span className="material-symbols-outlined text-amber-700 dark:text-amber-400 text-lg mt-0.5">info</span>
                <div className="text-sm text-amber-800 dark:text-amber-200">
                  <p className="font-medium">
                    {phase === "unsupported" && translate("Local Desktop auto-import is not supported on this server.")}
                    {phase === "detect-error" && translate("Could not check local Desktop credentials.")}
                    {phase === "not-found" && "No local Desktop credentials found"}
                  </p>
                  {phase === "not-found" && (
                    <p className="text-xs mt-0.5 opacity-80">
                      You can still sign in via browser — no Desktop client needed.
                    </p>
                  )}
                </div>
              </div>
            </div>

            {renderServerLogin()}

            <div className="mt-1">
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {/* Cluster selection sub-modal */}
        {showClusterModal && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 lg-scrim fade-in">
            <div role="dialog" aria-modal="true" aria-label="Select account cluster" tabIndex={-1} className="relative w-full max-w-sm lg-glass-strong rounded-[28px] p-5 flex flex-col gap-3.5 lg-materialize">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-lg">public</span>
                  <h3 className="text-sm font-semibold">Select account cluster</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowClusterModal(false)}
                  aria-label="Close cluster selection"
                  className="text-text-muted hover:text-text-primary p-2 rounded-full transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-lg">close</span>
                </button>
              </div>

              <p className="text-xs text-text-muted">Choose the region cluster of your Xiaomi account:</p>

              <div className="flex flex-col gap-2">
                {CLUSTERS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => startSessionLogin(c.id)}
                    className="p-3 rounded-lg border border-border hover:border-primary hover:bg-primary/5 transition-all text-left flex items-start gap-3 group cursor-pointer"
                  >
                    <span className="text-2xl mt-0.5">{c.flag}</span>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold group-hover:text-primary transition-colors">
                        {c.name}
                      </div>
                      <div className="text-xs text-text-muted mt-0.5">{c.host}</div>
                    </div>
                  </button>
                ))}
              </div>

              <Button onClick={() => setShowClusterModal(false)} variant="ghost" size="sm" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

XiaomiMimoAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
