"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "@/navigation.jsx";

/**
 * OAuth Callback Page Content
 */
function CallbackContent() {
  const searchParams = useSearchParams();
  const [status, setStatus] = useState("processing");

  useEffect(() => {
    const code = searchParams.get("code");
    const token = searchParams.get("token");
    const state = searchParams.get("state");
    const error = searchParams.get("error");


    const opener = window.opener;
    const origin = window.location.origin;
    const scrub = () => window.history.replaceState(window.history.state, "", window.location.pathname);
    if (!state?.trim() || searchParams.getAll("state").length !== 1) {
      scrub();
      setStatus("error");
      return;
    }

    const invalid = error !== null || !(code?.trim() || token?.trim()) || (code !== null && token !== null)
      || searchParams.getAll("code").length > 1 || searchParams.getAll("token").length > 1;
    if (invalid) {
      scrub();
      setStatus("error");
    }
    const data = invalid ? { state, error: "Authorization failed" }
      : { state, code, token };
    const claude = state.startsWith("claude_");
    if (claude || state.startsWith("local_")) {
      scrub();
      if (window.location.protocol !== "http:" || window.location.hostname !== "localhost") {
        setStatus("error");
        return;
      }
      const denied = invalid || (claude && (!code?.trim() || token !== null));
      let disposed = false;
      let closeTimer;
      // Defer until after React's development-only effect replay.
      const send = setTimeout(async () => {
        try {
          const response = await fetch(claude ? "/callback/claude" : "/callback/local", {
            method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state, denied, ...(denied ? {} : { code: code || token }) }),
          });
          const result = await response.json();
          if (disposed) return;
          if (denied || !response.ok || result?.success !== true) {
            setStatus("error");
            return;
          }
          setStatus("success");
          closeTimer = setTimeout(() => {
            window.close();
            setStatus("done");
          }, 1500);
        } catch {
          if (!disposed) setStatus("error");
        }
      }, 0);
      return () => {
        disposed = true;
        clearTimeout(send);
        clearTimeout(closeTimer);
      };
    }
    const alias = window.location.protocol === "http:" && window.location.hostname === "localhost"
      ? origin.replace("localhost", "127.0.0.1") : null;
    let recipient;
    let channel;
    let closeTimer;
    const fallback = setTimeout(() => {
      if (!invalid) setStatus(recipient ? "unconfirmed" : "manual");
    }, 10000);
    const receive = (message, source) => {
      if (message?.state !== state || message.provider === "claude") return;
      if (!recipient && message.type === "oauth_ready") {
        recipient = source;
        const payload = { type: "oauth_callback", data };
        if (source === channel) channel.postMessage(payload);
        else opener.postMessage(payload, source);
        scrub();
        if (!invalid) setStatus("processing");
        return;
      }
      if (source !== recipient || message.type !== "oauth_result" || typeof message.success !== "boolean") return;
      clearTimeout(fallback);
      window.removeEventListener("message", fromPopup);
      channel?.close();
      if (invalid || !message.success) {
        setStatus("error");
        return;
      }
      setStatus("success");
      closeTimer = setTimeout(() => {
        window.close();
        setStatus("done");
      }, 1500);
    };
    const fromPopup = (event) => {
      if (opener && event.source === opener && (event.origin === origin || event.origin === alias)) receive(event.data, event.origin);
    };
    const probe = { type: "oauth_probe", state };
    if (opener && !opener.closed) {
      window.addEventListener("message", fromPopup);
      opener.postMessage(probe, origin);
      // Never disclose state to a cross-origin opener before it proves the attempt.
      if (alias) opener.postMessage({ type: "oauth_probe" }, alias);
    }
    try {
      channel = new BroadcastChannel("oauth_callback");
      channel.onmessage = (event) => receive(event.data, channel);
      channel.postMessage(probe);
    } catch {
      if (!invalid && (!opener || opener.closed)) setStatus("manual");
    }
    return () => {
      window.removeEventListener("message", fromPopup);
      channel?.close();
      clearTimeout(fallback);
      clearTimeout(closeTimer);
    };
  }, [searchParams]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-bg">
      <div className="text-center p-8 max-w-md">
        {status === "processing" && (
          <>
            <div className="size-16 mx-auto mb-4 rounded-full bg-brand-500/10 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-primary animate-spin">progress_activity</span>
            </div>
            <h1 className="text-xl font-semibold mb-2">Processing...</h1>
            <p className="text-text-muted">Please wait while we complete the authorization.</p>
          </>
        )}

        {(status === "success" || status === "done") && (
          <>
            <div className="size-16 mx-auto mb-4 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-green-600">check_circle</span>
            </div>
            <h1 className="text-xl font-semibold mb-2">Authorization response received</h1>
            <p className="text-text-muted">
              {status === "success" ? "This window will close automatically..." : "You can close this tab now."}
            </p>
          </>
        )}

        {status === "error" && (
          <>
            <div className="size-16 mx-auto mb-4 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-red-600">error</span>
            </div>
            <h1 className="text-xl font-semibold mb-2">Authorization Failed</h1>
            <p className="text-text-muted break-words">
              Return to the dashboard and check the connection before retrying.
            </p>
          </>
        )}
        {status === "unconfirmed" && <p>Check the dashboard to confirm whether the account was saved.</p>}
        {status === "manual" && (
          <>
            <div className="size-16 mx-auto mb-4 rounded-full bg-yellow-100 dark:bg-yellow-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-yellow-600">info</span>
            </div>
            <h1 className="text-xl font-semibold mb-2">Copy This URL</h1>
            <p className="text-text-muted mb-4">
              Please copy the URL from the address bar and paste it in the application.
            </p>

          </>
        )}
      </div>
    </div>
  );
}

/**
 * OAuth Callback Page
 * Receives callback from OAuth providers and sends data back via multiple methods
 */
export default function CallbackPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center bg-bg">
        <div className="text-center p-8">
          <div className="size-16 mx-auto mb-4 rounded-full bg-brand-500/10 flex items-center justify-center">
            <span className="material-symbols-outlined text-3xl text-primary animate-spin">progress_activity</span>
          </div>
          <p className="text-text-muted">Loading...</p>
        </div>
      </div>
    }>
      <CallbackContent />
    </Suspense>
  );
}
