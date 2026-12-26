"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

/**
 * ADCode Authentication Modal (GitHub Device Flow only).
 * Auto-starts GitHub Device Flow on open, matches OAuthModal.js 1:1 visually,
 * opens GitHub verification URL automatically, and auto-closes on success.
 */
export default function AdcodeAuthModal({ isOpen, providerInfo, onSuccess, onClose }) {
  const [phase, setPhase] = useState("waiting"); // waiting | error
  const [githubData, setGithubData] = useState(null); // { userCode, verificationUri, verificationUriComplete, intervalSec }
  const [sessionState, setSessionState] = useState("");
  const [error, setError] = useState(null);
  const { copied, copy } = useCopyToClipboard();

  const stateRef = useRef("");
  const openedRef = useRef(false);
  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
  }, [onSuccess, onClose]);

  const cancelActiveSession = useCallback((useKeepalive = false) => {
    const activeState = stateRef.current;
    if (!activeState) return;
    stateRef.current = "";
    fetch(`/api/oauth/adcode?state=${encodeURIComponent(activeState)}`, {
      method: "DELETE",
      ...(useKeepalive ? { keepalive: true } : {}),
    }).catch(() => {});
  }, []);

  const handleClose = useCallback(() => {
    cancelActiveSession(false);
    setPhase("waiting");
    setGithubData(null);
    setSessionState("");
    setError(null);
    onCloseRef.current?.();
  }, [cancelActiveSession]);

  const startGithubFlow = useCallback(async () => {
    cancelActiveSession(false);
    setPhase("waiting");
    setGithubData(null);
    setSessionState("");
    setError(null);

    try {
      const res = await fetch("/api/oauth/adcode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start_github" }),
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.state || !data.userCode || !data.verificationUri) {
        throw new Error(data.error || "Failed to start GitHub Device Flow");
      }
      stateRef.current = data.state;
      setSessionState(data.state);
      const completeUrl =
        data.verificationUriComplete ||
        `${data.verificationUri}?user_code=${encodeURIComponent(data.userCode)}`;
      setGithubData({
        userCode: data.userCode,
        verificationUri: data.verificationUri,
        verificationUriComplete: completeUrl,
        intervalSec: Math.max(5, Number(data.intervalSec || 5)),
      });
      if (typeof window !== "undefined") {
        window.open(completeUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setError(err?.message || "Failed to start GitHub Device Flow");
      setPhase("error");
    }
  }, [cancelActiveSession]);

  // Auto-start GitHub Device Flow when opened; clean up session when closed.
  useEffect(() => {
    if (isOpen) {
      if (!openedRef.current) {
        openedRef.current = true;
        startGithubFlow();
      }
      return;
    }

    openedRef.current = false;
    if (stateRef.current) {
      cancelActiveSession(true);
    }
    setPhase("waiting");
    setGithubData(null);
    setSessionState("");
    setError(null);
  }, [isOpen, startGithubFlow, cancelActiveSession]);

  // Poll GitHub Device Flow honoring server interval/slow_down with clean teardown.
  useEffect(() => {
    if (!isOpen || phase !== "waiting" || !sessionState || !githubData) return;

    let cancelled = false;
    let timerId = null;
    let delayMs = Math.max(5000, githubData.intervalSec * 1000);
    const controller = new AbortController();

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(tick, delayMs);
    };

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await fetch("/api/oauth/adcode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "poll_github", state: sessionState }),
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;

        if (data.status === "done") {
          stateRef.current = "";
          onSuccessRef.current?.();
          return;
        }
        if (data.status === "error") {
          stateRef.current = "";
          setError(data.error || "GitHub authentication failed");
          setPhase("error");
          return;
        }
        if (Number.isFinite(data.intervalSec) && data.intervalSec > 0) {
          delayMs = Math.max(5000, data.intervalSec * 1000);
        }
      } catch (err) {
        if (err?.name === "AbortError" || cancelled) return;
      }
      scheduleNext();
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
      controller.abort();
    };
  }, [isOpen, phase, sessionState, githubData]);

  // Ensure any active session is cancelled on unmount.
  useEffect(() => {
    return () => {
      if (stateRef.current) cancelActiveSession(true);
    };
  }, [cancelActiveSession]);

  const modalTitle = `Connect ${providerInfo?.name || "ADCode Tagflow"}`;
  const deviceLoginUrl = githubData?.verificationUriComplete || githubData?.verificationUri || "";

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {/* GitHub Device Code Flow — 1:1 visual parity with OAuthModal.js */}
        {phase === "waiting" && (
          <>
            <div className="text-center py-4">
              <p className="text-sm text-text-muted mb-4">
                Visit the login URL below and authorize:
              </p>
              {githubData ? (
                <>
                  <div className="bg-sidebar p-4 rounded-lg mb-4">
                    <p className="text-xs text-text-muted mb-1">Login URL</p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 text-sm break-all">{deviceLoginUrl}</code>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={copied === "login_url" ? "check" : "content_copy"}
                        onClick={() => copy(deviceLoginUrl, "login_url")}
                        disabled={!deviceLoginUrl}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="open_in_new"
                        onClick={() => window.open(deviceLoginUrl, "_blank", "noopener,noreferrer")}
                        disabled={!deviceLoginUrl}
                      >
                        Open
                      </Button>
                    </div>
                  </div>
                  <div className="bg-primary/10 p-4 rounded-lg">
                    <p className="text-xs text-text-muted mb-1">Your Code</p>
                    <div className="flex items-center justify-center gap-2">
                      <p className="text-2xl font-mono font-bold text-primary">
                        {githubData.userCode}
                      </p>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={copied === "user_code" ? "check" : "content_copy"}
                        onClick={() => copy(githubData.userCode, "user_code")}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <div className="bg-sidebar p-4 rounded-lg text-sm text-text-muted">
                  Requesting GitHub device code...
                </div>
              )}
            </div>

            <div className="flex items-center justify-center gap-2 text-sm text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              Waiting for authorization...
            </div>
          </>
        )}

        {/* Error Step — matches OAuthModal.js */}
        {phase === "error" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-danger-bg flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-danger">error</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connection Failed</h3>
            <p className="text-sm text-danger mb-4">{error}</p>
            <div className="flex gap-2">
              <Button onClick={startGithubFlow} variant="secondary" fullWidth>
                Try Again
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

AdcodeAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
