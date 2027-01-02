"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

const SAVE_ERROR = "Could not confirm the connection. Check your accounts before retrying.";
const saved = (res, data) => res.ok && data?.success === true && !!data.connection?.id;
const CALLBACK_POLL_MS = 1500;
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

function localCallback(provider, action, body) {
  return fetch(`/api/oauth/${provider}/${action}-callback`, {
    method: "POST", redirect: "error", keepalive: action === "cancel",
    headers: { "Content-Type": "application/json" }, body,
  });
}

function stopLocalCallback(flow) {
  if (!flow?.relay || flow.relayStopped) return;
  flow.relayStopped = true;
  flow.cancelled = true;
  clearTimeout(flow.timer);
  if (!flow.submitted) {
    localCallback(flow.relayProvider, "cancel", flow.relay).catch(() => console.warn("OAuth cancellation unavailable"));
  }
}

// Providers using the dynamic-port local callback proxy.
// Browser OAuth: popup → auto callback → auto exchange → poll-status.
const PROXY_OAUTH_PROVIDERS = new Set(["zed", "google-ai-plan"]);

const PASTE_TOKEN_PROVIDERS = {};

/**
 * OAuth Modal Component
 * - Localhost: Auto callback via popup message
 * - Remote: Manual paste callback URL
 */
export default function OAuthModal({ isOpen, provider, providerInfo, onSuccess, onClose, idcConfig, reconnectConnectionId }) {
  const [step, setStep] = useState("waiting"); // waiting | input | success | error
  const [authData, setAuthData] = useState(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [isDeviceCode, setIsDeviceCode] = useState(false);
  const [deviceData, setDeviceData] = useState(null);
  const [polling, setPolling] = useState(false);
  const [authMode, setAuthMode] = useState("browser"); // "browser" | "paste-token"
  const [pasteToken, setPasteToken] = useState("");
  const [ideStatus, setIdeStatus] = useState(null);
  const popupRef = useRef(null);
  const pollingAbortRef = useRef(false);
  const openedRef = useRef(false);
  // Proxy-flow session ledger: which provider's proxy THIS modal session
  // started, and whether its stop was already sent. Every stop-proxy call is
  // gated on this — parent re-renders can never spam it, and a close stops
  // the owned proxy exactly once.
  const flowRef = useRef({ proxyStarted: false, proxyProvider: null, stopSent: false });
  // Parent callbacks are stored in refs so effect/callback identities stay
  // stable across parent re-renders (the page passes fresh inline closures).
  // Synced by the ref-sync effect below (placed after all callbacks are
  // defined); the open effect then depends only on stable primitives.
  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);
  const isOpenRef = useRef(isOpen);
  const startOAuthFlowRef = useRef(null);
  const { copied, copy } = useCopyToClipboard();

  // State for client-only values to avoid hydration mismatch

  const [placeholderUrl, setPlaceholderUrl] = useState("/callback?code=...");
  const callbackProcessedRef = useRef(false);

  // Detect if running on localhost (client-side only)
  useEffect(() => {
    if (typeof window !== "undefined") {
      setPlaceholderUrl(`${window.location.origin}/callback?code=...`);
    }
  }, []);

  // Define all useCallback hooks BEFORE the useEffects that reference them

  // Exchange tokens
  const exchangeTokens = useCallback(async (code, state, manual = false) => {
    if (!authData) return;
    const flow = flowRef.current;
    const stale = () => flow !== flowRef.current || flow.cancelled || flow.state !== state;
    if (stale() || flow.submitted || !state || state !== authData.state) return;
    flow.submitted = true;
    callbackProcessedRef.current = true;
    setManualSubmitting(true);
    const finishCallback = (success) => {
      try {
        flow.reply?.({ type: "oauth_result", state, success });
      } catch {
        console.warn("OAuth callback window unavailable");
      }
      setManualSubmitting(false);
      setCallbackUrl("");
      setAuthData(null);
      popupRef.current = null;
    };
    try {
      const res = await fetch(`/api/oauth/${provider}/${manual ? "manual-code" : "exchange"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        body: JSON.stringify(manual ? { code, state } : {
          code,
          redirectUri: authData.redirectUri,
          codeVerifier: authData.codeVerifier,
          state,
          // Zed: thread the login attempt's system_id so the stored
          // connection keeps the id sent to zed.dev (see register-session).
          ...(authData.systemId ? { systemId: authData.systemId } : {}),
          ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
        }),
      });

      const data = await res.json();
      if (stale()) return;
      if (!saved(res, data)) throw new Error(SAVE_ERROR);
      finishCallback(true);

      setStep("success");
      onSuccessRef.current?.();
    } catch (err) {
      if (stale()) return;
      finishCallback(false);
      setError(SAVE_ERROR);
      setStep("error");
    }
  }, [authData, provider, reconnectConnectionId]);

  const completeXaiManualCode = (code) => exchangeTokens(code, authData?.state, true);

  // Poll for device code token
  const startPolling = useCallback(async (deviceCode, codeVerifier, interval, extraData, deadlineMs) => {
    const flow = flowRef.current;
    const stale = () => flow !== flowRef.current || flow.cancelled || pollingAbortRef.current;
    setPolling(true);
    // Honor the upstream's expires_in when supplied (qoder sets 300s) so we
    // don't time out earlier than the device code itself. Default 120s
    // matches the prior behavior for providers that don't surface a value.
    const startedAt = Date.now();
    const deadline = startedAt + (Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : 120_000);

    while (Date.now() < deadline) {
      if (stale()) return;
      await new Promise((r) => setTimeout(r, interval * 1000));
      if (stale()) return;
      if (Date.now() >= deadline) break;

      try {
        const res = await fetch(`/api/oauth/${provider}/poll`, {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceCode, codeVerifier, extraData, ...(reconnectConnectionId ? { reconnectConnectionId } : {}) }),
        });

        const data = await res.json();
        if (stale()) return;
        if (saved(res, data)) {
          pollingAbortRef.current = true; // Stop polling immediately
          setStep("success");
          setPolling(false);
          onSuccessRef.current?.();
          return;
        }

        if (data.error === "expired_token" || data.error === "access_denied" || data.fatal) {
          throw new Error(SAVE_ERROR);
        }

        const pending = data.pending === true || data.error === "authorization_pending" || data.error === "slow_down";
        if (!pending || (!res.ok && res.status !== 400 && res.status !== 429)) {
          throw new Error(res.status === 501 ? "OAuth flow not supported" : "Invalid authorization request");
        }

        if (data.error === "slow_down") {
          interval = Math.min(interval + 5, 30);
        }
      } catch (err) {
        if (stale()) return;
        setError(SAVE_ERROR);
        setStep("error");
        setPolling(false);
        return;
      }
    }

    setError("Authorization timeout");
    setStep("error");
    setPolling(false);
  }, [provider, reconnectConnectionId]);

  // Stop the proxy owned by THIS modal session, at most once. Re-renders,
  // repeated closes, and post-completion calls are all no-ops by construction.
  const fixedProxyQueue = useRef(null);
  const stopOwnedProxy = useCallback((flow = flowRef.current) => {
    stopLocalCallback(flow);
    const fixed = flow.proxyProvider === "codex" || flow.proxyProvider === "xai";
    flow.cancelled = true;
    if (!flow.proxyStarted || flow.stopSent || !flow.proxyProvider || (fixed && !flow.state)) return;
    flow.stopSent = true;
    const query = flow.state ? `?state=${encodeURIComponent(flow.state)}` : "";
    const stop = fetch(`/api/oauth/${flow.proxyProvider}/stop-proxy${query}`, { keepalive: true })
      .then((res) => { if (!res.ok) console.warn("OAuth callback cleanup failed"); })
      .catch(() => console.warn("OAuth callback cleanup failed"));
    fixedProxyQueue.current = stop;
    return stop;
  }, []);

  // Zed/google-ai-plan proxy OAuth flow: dynamic-port local callback → auto exchange.
  const startProxyFlow = useCallback(async (providerId) => {
    const flow = flowRef.current;
    const stale = () => flow !== flowRef.current || flow.cancelled;
    // 1. Start the local callback server (returns a dynamic port + callback URL).
    const startRes = await fetch(`/api/oauth/${providerId}/start-proxy`);
    const startData = await startRes.json();
    if (!startRes.ok || !startData.success || !startData.callbackUrl) {
      throw new Error(startData.reason || startData.error || `Failed to start ${providerId} callback server`);
    }
    // Take ownership immediately so a close during the remaining flight still
    // cleans this proxy up (via the close effect or the abort below).
    flow.proxyStarted = true;
    flow.proxyProvider = providerId;
    if (stale()) return stopOwnedProxy(flow);
    // 2. Build the authorize URL with redirect_uri = proxy callback URL.
    const authorizeUrl = new URL(`/api/oauth/${providerId}/authorize`, window.location.origin);
    authorizeUrl.searchParams.set("redirect_uri", startData.callbackUrl);
    if (reconnectConnectionId && providerId === "google-ai-plan") {
      authorizeUrl.searchParams.set("reconnect_connection_id", reconnectConnectionId);
    }
    const authRes = await fetch(authorizeUrl);
    const authData = await authRes.json();
    if (stale()) return;
    if (!authRes.ok || !authData.state || !authData.authUrl) throw new Error("Invalid authorization response");
    flow.state = authData.state;
    // 3. Register the session so the proxy can match the incoming callback.
    //    Zed also passes code_verifier (encodes the RSA private key for decrypt)
    //    + systemId; sent via POST body so secrets never land in URL/query logs.
    const regBody = { state: authData.state };
    if (authData.codeVerifier) regBody.codeVerifier = authData.codeVerifier;
    if (authData.systemId) regBody.systemId = authData.systemId;
    // The loopback proxy exchanges server-side, so it needs the exact redirect
    // URI and (for re-login) the connection to update in place.
    if (authData.redirectUri) regBody.redirectUri = authData.redirectUri;
    if (reconnectConnectionId) regBody.reconnectConnectionId = reconnectConnectionId;
    const regRes = await fetch(`/api/oauth/${providerId}/register-session`, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(regBody),
    });
    const regData = await regRes.json();
    if (stale()) return;
    if (!regRes.ok || regData?.success !== true) throw new Error("Could not register login session");
    setAuthData({ ...authData, proxyProvider: providerId });
    setStep("waiting");
    popupRef.current = window.open(authData.authUrl, "oauth_popup", "width=600,height=700");
    if (!popupRef.current) setStep("input"); // popup blocked → fall back to manual paste
  }, [stopOwnedProxy, reconnectConnectionId]);

  // Start OAuth flow (plain function by design: it is only invoked from the
  // open effect via ref and from user actions, so memoization would only add
  // an identity that re-triggers effects on every parent re-render).
  const startOAuthFlow = async () => {
    if (!provider) return;
    stopOwnedProxy();
    const flow = {};
    flowRef.current = flow;
    const stale = () => flow !== flowRef.current || flow.cancelled;
    const local = window.location.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
    const localRelay = local && ["gemini-cli", "antigravity", "cline", "clinepass", "kimchi"].includes(provider);
    const callbackFlow = provider === "claude" || localRelay ? flow : null;
    callbackProcessedRef.current = false;
    pollingAbortRef.current = false;
    popupRef.current = null;
    setAuthMode("browser");
    setPasteToken("");
    setAuthData(null);
    setDeviceData(null);
    setCallbackUrl("");
    setManualSubmitting(false);
    setStep("waiting");
    try {
      setError(null);

      // Paste-token mode is handled by handleManualSubmit (no /authorize call).
      if (PROXY_OAUTH_PROVIDERS.has(provider)) {
        await fixedProxyQueue.current;
        if (stale()) return;
        const pending = startProxyFlow(provider);
        fixedProxyQueue.current = pending.catch(() => undefined);
        await pending;
        return;
      }

      // Device code flow providers (must match oauth providers with flowType: "device_code")
      const deviceCodeProviders = [
        "github",
        "kiro",
        "kimi",
        "kimi-coding",
        "kilocode",
        "codebuddy-cn",
        "codebuddy-intl",
        "qoder",
        "qoder-cn",
        "grok-cli",
        "muse",
        "glm",
        "minimax-code",
        "minimax-code-global",
        "nous",
        "opencode-go",
        "opencode-zen",
        "opendesign-go",
      ];
      if (deviceCodeProviders.includes(provider)) {
        setIsDeviceCode(true);
        setStep("waiting");

        const deviceCodeUrl = new URL(`/api/oauth/${provider}/device-code`, window.location.origin);
        if (reconnectConnectionId) deviceCodeUrl.searchParams.set("reconnect_connection_id", reconnectConnectionId);
        if (provider === "kiro" && idcConfig?.startUrl) {
          deviceCodeUrl.searchParams.set("start_url", idcConfig.startUrl);
          if (idcConfig.region) {
            deviceCodeUrl.searchParams.set("region", idcConfig.region);
          }
          deviceCodeUrl.searchParams.set("auth_method", "idc");
        }
        const res = await fetch(deviceCodeUrl.toString());
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);

        if (stale()) return;
        setDeviceData(data);

        // Auto-open verification URL in new tab
        const verifyUrl = data.verification_uri_complete || data.verification_uri;
        if (verifyUrl) window.open(verifyUrl, "_blank", "noopener,noreferrer");

        // Pass extraData for Kiro (contains _clientId, _clientSecret) and
        // Qoder (contains _qoderMachineId / _qoderNonce — needed so mapTokens
        // can persist the machine id alongside the token).
        const extraData = provider === "kiro"
          ? {
              _clientId: data._clientId,
              _clientSecret: data._clientSecret,
              _region: data._region,
              _authMethod: data._authMethod,
              _startUrl: data._startUrl,
            }
          : (provider === "qoder" || provider === "qoder-cn")
          ? {
              _qoderNonce: data._qoderNonce,
              _qoderMachineId: data._qoderMachineId,
              _qoderVerifier: data.codeVerifier,
            }
          : (provider === "kimi" || provider === "kimi-coding")
          ? { _kimiDeviceId: data._kimiDeviceId }
          : provider === "glm"
          ? { _zcodePollToken: data._zcodePollToken }
          : (provider === "minimax-code" || provider === "minimax-code-global")
          ? { _minimaxPollByUser: data._minimaxPollByUser }
          : provider === "opendesign-go"
          ? { _deviceSecret: data._deviceSecret }
          : null;
        startPolling(
          // MiniMax's device-code variant returns no device_code: the token
          // endpoint is polled with the user_code itself.
          data.device_code || data.user_code,
          data.codeVerifier,
          data.interval || 5,
          extraData,
          // Use the upstream's expires_in if present so we don't time out
          // before the device code itself (qoder gives 300s).
          Number.isFinite(data.expires_in) && data.expires_in > 0
            ? data.expires_in * 1000
            : undefined,
        );
        return;
      }

      // Authorization code flow - build redirect URI (some providers require fixed ports)
      const appPort = window.location.port || (window.location.protocol === "https:" ? "443" : "80");
      const localCallbackActive = callbackFlow && local;
      let redirectUri;
      if (callbackFlow) {
        redirectUri = new URL("/callback", `http://localhost:${appPort}`).href;
      } else if (provider === "codex") {
        redirectUri = "http://localhost:1455/auth/callback";
      } else if (provider === "chatgpt") {
        redirectUri = "http://127.0.0.1:1456/auth/callback";
      } else if (provider === "xai") {
        redirectUri = "http://127.0.0.1:56121/callback";
      } else {
        redirectUri = new URL("/callback", `http://localhost:${appPort}`).href;
      }

      // Build authorize URL first to get codeVerifier/state for codex server-side mode
      const authorizeUrl = new URL(`/api/oauth/${provider}/authorize`, window.location.origin);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      if (localRelay) authorizeUrl.searchParams.set("local_callback", "true");
      const fixedProxy = provider === "codex" || provider === "xai";
      if (reconnectConnectionId) authorizeUrl.searchParams.set("reconnect_connection_id", reconnectConnectionId);
      if (fixedProxy) {
        flow.proxyProvider = provider;
        const current = () => flowRef.current === flow && isOpenRef.current && !flow.cancelled;
        setAuthData(null);
        setCallbackUrl("");
        setStep("waiting");
        callbackProcessedRef.current = false;
        try {
          // Wait for the previous attempt to release the fixed port.
          await fixedProxyQueue.current;
          if (!current()) return;
          const res = await fetch(authorizeUrl.toString());
          const data = await res.json();
          if (!current()) return;
          if (!res.ok || !data.state || !data.authUrl) throw new Error(data.error || "Invalid authorization response");
          flow.state = data.state;
          const query = new URLSearchParams({ app_port: appPort, state: data.state, redirect_uri: redirectUri });
          const start = async () => {
            const response = await fetch(`/api/oauth/${provider}/start-proxy?${query}`);
            const result = await response.json();
            if (!response.ok || result.success !== true || result.serverSide !== true) {
              throw new Error(result.reason === "port_busy"
                ? `Port ${new URL(redirectUri).port} in use; close the conflicting process and retry`
                : result.error || "Could not start the callback server");
            }
            flow.proxyStarted = true;
            if (!current()) await stopOwnedProxy(flow);
          };
          const pending = start();
          fixedProxyQueue.current = pending.catch(() => undefined);
          await pending;
          if (!current()) return;
          setAuthData({ ...data, redirectUri, proxyProvider: provider });
          popupRef.current = window.open(data.authUrl, "oauth_popup", "width=600,height=700");
          if (!popupRef.current) setStep("input");
        } catch (err) {
          if (current()) throw err;
        }
        return;
      }
      const res = await fetch(authorizeUrl.toString());
      const data = await res.json();
      if (stale() && !callbackFlow) return;
      if (!res.ok || !data.state || !data.authUrl) throw new Error("Invalid authorization response");
      flow.state = data.state;

      if (callbackFlow) {
        const authUrl = new URL(data.authUrl);
        const redirectParam = provider === "kimchi" ? "callback" : "redirect_uri";
        if (!data.state?.startsWith(localRelay ? "local_" : "claude_") || data.redirectUri !== redirectUri
          || (!data.codeVerifier && !["cline", "clinepass"].includes(provider))
          || authUrl.searchParams.get(redirectParam) !== redirectUri || authUrl.searchParams.get("state") !== data.state) {
          throw new Error("Invalid authorization response");
        }
        callbackFlow.state = data.state;
        if (localCallbackActive) {
          callbackFlow.relayProvider = provider;
          callbackFlow.relay = JSON.stringify({ state: data.state, codeVerifier: data.codeVerifier ?? "", redirectUri });
        }
        if (stale() || !isOpenRef.current) {
          stopLocalCallback(callbackFlow);
          return;
        }
        setAuthData({ ...data, redirectUri, localCallbackActive });
        if (!localCallbackActive) {
          window.open(data.authUrl, "_blank", "noopener");
          setStep("input");
          return;
        }
        const expires = Date.now() + CALLBACK_TIMEOUT_MS;
        const active = () => flowRef.current === callbackFlow && !callbackFlow.cancelled && !callbackFlow.submitted;
        const poll = async () => {
          if (!active()) return;
          try {
            if (Date.now() >= expires) throw new Error();
            const response = await localCallback(provider, "poll", callbackFlow.relay);
            const result = await response.json();
            if (!active()) return;
            if (response.ok && result?.pending === true) {
              callbackFlow.timer = setTimeout(poll, CALLBACK_POLL_MS);
              return;
            }
            if (!response.ok || result?.success !== true || !result.connection?.id) throw new Error();
            callbackFlow.submitted = true;
            setAuthData(null);
            setStep("success");
            onSuccessRef.current?.();
          } catch {
            if (!active()) return;
            stopLocalCallback(callbackFlow);
            setAuthData(null);
            setError("Could not confirm the connection. Check your accounts before retrying.");
            setStep("error");
          }
        };
        callbackFlow.timer = setTimeout(poll, CALLBACK_POLL_MS);
        window.open(data.authUrl, "_blank", "width=600,height=700,noopener,noreferrer");
        return;
      }

      if (provider === "chatgpt") {
        await fixedProxyQueue.current;
        if (stale()) return;
        const query = new URLSearchParams({ state: data.state, redirect_uri: redirectUri });
        if (reconnectConnectionId) query.set("reconnect_connection_id", reconnectConnectionId);
        const response = await fetch(`/api/oauth/chatgpt/start-proxy?${query}`);
        const result = await response.json();
        if (!response.ok || !result.success || !result.serverSide) throw new Error("Callback unavailable");
        flow.proxyProvider = provider;
        flow.proxyStarted = true;
        if (stale()) return stopOwnedProxy(flow);
      }
      setAuthData({ ...data, redirectUri, proxyProvider: flow.proxyProvider });
      if (!flow.proxyStarted && !["localhost", "127.0.0.1"].includes(window.location.hostname)) {
        // Non-localhost or proxy failed: manual input mode
        setStep("input");
        window.open(data.authUrl, "_blank", "noopener,noreferrer");
      } else {
        // Localhost (non-Codex/xAI): Open popup and wait for message
        setStep("waiting");
        popupRef.current = window.open(data.authUrl, "oauth_popup", "width=600,height=700");
        if (!popupRef.current) {
          setStep("input");
        }
      }
    } catch (err) {
      if (stale()) return;
      stopOwnedProxy(flow);
      setError("Could not start authorization. Check your session and callback port, then retry.");
      setStep("error");
    }
  };

  // Sync latest props/flow into refs after every render (no dep array).
  // The open effect below then depends only on stable primitives.
  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
    isOpenRef.current = isOpen;
    startOAuthFlowRef.current = startOAuthFlow;
  });

  // Reset state and start OAuth when modal opens — exactly once per open.
  // Guarded by openedRef so StrictMode/effect re-runs never open extra tabs.
  useEffect(() => {
    if (!isOpen || !provider) return;
    if (openedRef.current) return;
    openedRef.current = true;
    setAuthData(null);
    setCallbackUrl("");
    setManualSubmitting(false);
    setError(null);
    setIsDeviceCode(false);
    setDeviceData(null);
    setPolling(false);
    setAuthMode("browser");
    setPasteToken("");
    setIdeStatus(null);
    pollingAbortRef.current = false;
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
    if (PASTE_TOKEN_PROVIDERS[provider]) {
      fetch(`/api/oauth/${provider}/ide-status`)
        .then((r) => r.json())
        .then((data) => setIdeStatus(data))
        .catch(() => setIdeStatus({ installed: false, path: null }));
    }
    const start = setTimeout(() => startOAuthFlowRef.current(), 0);
    return () => {
      clearTimeout(start);
      openedRef.current = false;
      stopOwnedProxy();
    };
  }, [isOpen, provider, stopOwnedProxy]);

  // Cleanup when the modal closes: abort polling and stop the proxy THIS
  // session started, exactly once. Deps are stable primitives, so unrelated
  // parent re-renders cannot reach the stop call (previously every parent
  // render re-fired stop-proxy while the modal was closed).
  useEffect(() => {
    if (isOpen) return;
    pollingAbortRef.current = true;
    openedRef.current = false;
    stopOwnedProxy();
    flowRef.current = { proxyStarted: false, proxyProvider: null, stopSent: false };
  }, [isOpen, provider, stopOwnedProxy]);

  // Server-side proxy mode (codex/xai fixed-port + zed/google-ai-plan dynamic-port):
  // poll status until the proxy auto-exchanges and saves the connection.
  useEffect(() => {
    const pollProvider = authData?.proxyProvider;
    if (!isOpen || !pollProvider || pollProvider !== provider || !authData?.state) return;
    const fixed = pollProvider === "codex" || pollProvider === "xai";
    const flow = flowRef.current;
    if (flow.state !== authData.state) return;
    let cancelled = false;
    const stopped = () => cancelled || callbackProcessedRef.current || flow.cancelled || flow !== flowRef.current;
    const POLL_INTERVAL_MS = 1500;
    const MAX_ATTEMPTS = pollProvider === "google-ai-plan" ? 400 : 200;
    let attempts = 0;
    let timer;
    const tick = async () => {
      if (stopped()) return;
      attempts += 1;
      let result;
      try {
        const res = await fetch(`/api/oauth/${pollProvider}/poll-status?state=${encodeURIComponent(authData.state)}`);
        const data = await res.json();
        if (res.ok) {
          result = data;
          if (fixed && (data.status === "done" || data.status === "error" || data.status === "unknown")) {
            flow.proxyStarted = false;
          }
        }
        else if (res.status < 500 && res.status !== 429) result = { status: "error", error: data.error };
      } catch {
        // Retry transient network errors within the polling limit.
      }
      if (stopped()) return;
      if (result?.status === "done" && !result.connectionId) result = { status: "error" };
      if (result?.status === "done") {
        if (fixed) flow.proxyStarted = false;
        callbackProcessedRef.current = true;
        setStep("success");
        onSuccessRef.current?.();
        return;
      }
      const expired = result?.status === "unknown";
      if (expired || result?.status === "error" || attempts >= MAX_ATTEMPTS) {
        callbackProcessedRef.current = true;
        if (expired) flow.proxyStarted = false;
        else stopOwnedProxy(flow);
        setError(result?.status === "error" ? SAVE_ERROR : "Authentication timeout");
        setStep("error");
        return;
      }
      timer = setTimeout(tick, POLL_INTERVAL_MS);
    };
    timer = setTimeout(tick, POLL_INTERVAL_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [authData, isOpen, provider, stopOwnedProxy]);

  // Listen for OAuth callback via multiple methods
  useEffect(() => {
    const flow = flowRef.current;
    if (!isOpen || !authData?.state || provider === "claude" || authData.localCallbackActive || authData.proxyProvider || flow.state !== authData.state) return;
    const receive = (message, reply, alias = false) => {
      if (flow !== flowRef.current || flow.cancelled || callbackProcessedRef.current) return;
      if (message?.type === "oauth_probe" && (message.state === flow.state || (alias && message.state === undefined))) {
        reply({ type: "oauth_ready", state: flow.state, provider });
        return;
      }
      const data = message?.data;
      if (message?.type !== "oauth_callback" || data?.state !== flow.state) return;
      if (data.error || !!data.code === !!data.token) {
        callbackProcessedRef.current = true;
        setError("Authorization failed or was cancelled.");
        setStep("error");
        return;
      }
      flow.reply = reply;
      exchangeTokens(data.token || data.code, data.state);
    };
    const handleMessage = (event) => {
      if (!popupRef.current || event.source !== popupRef.current || event.origin !== new URL(authData.redirectUri).origin) return;
      receive(event.data, (reply) => event.source.postMessage(reply, event.origin), event.origin !== window.location.origin);
    };
    window.addEventListener("message", handleMessage);
    let channel;
    try {
      channel = new BroadcastChannel("oauth_callback");
      channel.onmessage = (event) => receive(event.data, (reply) => {
        const sender = new BroadcastChannel("oauth_callback");
        sender.postMessage(reply);
        sender.close();
      });
    } catch {
      // Manual URL entry remains available without browser messaging.
    }
    return () => {
      window.removeEventListener("message", handleMessage);
      channel?.close();
    };
  }, [authData, exchangeTokens, provider, isOpen]);

  // Handle manual URL input
  const handleManualSubmit = async () => {
    const flow = flowRef.current;
    const paste = authMode === "paste-token" && PASTE_TOKEN_PROVIDERS[provider];
    if (flow.cancelled || flow.submitted || callbackProcessedRef.current || (!paste && (!authData?.state || flow.state !== authData.state))) return;
    setError(null);
    const input = (paste ? pasteToken : callbackUrl).trim();
    if (!input) return;
    let body;
    if (paste) {
      body = { code: input, ...(reconnectConnectionId ? { reconnectConnectionId } : {}) };
    } else if (provider === "zed" || PASTE_TOKEN_PROVIDERS[provider]) {
      // Zed validates its encrypted callback and system ID server-side.
      body = { code: input, state: flow.state, redirectUri: authData.redirectUri,
        codeVerifier: authData.codeVerifier, systemId: authData.systemId,
        ...(reconnectConnectionId ? { reconnectConnectionId } : {}) };
    } else {
      const raw = !input.includes("://") && !input.includes("?") && !input.includes("code=");
      const url = !raw && URL.canParse(input) ? new URL(input) : null;
      const params = url?.searchParams;
      const code = params?.get("code") || params?.get("token");
      const valid = url && !url.username && !url.password && !url.hash && url.origin + url.pathname === authData.redirectUri
        && !params.has("error") && params.getAll("state").length === 1 && params.get("state") === flow.state
        && params.getAll("code").length + params.getAll("token").length === 1 && code?.trim()
        && (!params.has("token") || provider === "kimchi") && params.getAll("client_id").length <= 1;
      if (!valid && !(raw && ["kimchi", "xai", "google-ai-plan"].includes(provider))) {
        setError("Paste the callback URL from this sign-in.");
        return;
      }
      if (provider === "chatgpt") {
        body = { code, state: flow.state, redirectUri: authData.redirectUri,
          ...(reconnectConnectionId ? { reconnectConnectionId } : {}) };
      } else if (provider === "google-ai-plan") {
        body = { code: raw ? input : code, state: flow.state };
      } else {
        if (raw && provider === "xai") await completeXaiManualCode(input);
        else await exchangeTokens(raw ? input : code, flow.state);
        if (flow === flowRef.current && flow.proxyStarted) stopOwnedProxy(flow);
        return;
      }
    }
    flow.submitted = true;
    setManualSubmitting(true);
    try {
      const res = await fetch(`/api/oauth/${provider}/exchange`, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (flow !== flowRef.current || flow.cancelled || callbackProcessedRef.current) return;
      if (!saved(res, data)) throw new Error(SAVE_ERROR);
      callbackProcessedRef.current = true;
      stopOwnedProxy(flow);
      setStep("success");
      onSuccessRef.current?.();
    } catch {
      if (flow !== flowRef.current || flow.cancelled || callbackProcessedRef.current) return;
      flow.submitted = false;
      setError(SAVE_ERROR);
    } finally {
      if (flow === flowRef.current) setManualSubmitting(false);
    }
  };

  // Clear session on modal close + cleanup proxy (idempotent: the owned
  // proxy is stopped at most once across effect-close, button-close, and
  // Escape/backdrop-close — all funnel through here or the close effect).
  const handleClose = useCallback(() => {
    stopOwnedProxy();
    onCloseRef.current();
  }, [stopOwnedProxy]);

  if (!provider || !providerInfo) return null;
  const isXaiProvider = provider === "xai";
  const isKimchiProvider = provider === "kimchi";
  const deviceLoginUrl = deviceData?.verification_uri_complete || deviceData?.verification_uri || "";
  const modalTitle = reconnectConnectionId
    ? `Reconnect ${providerInfo.name}`
    : isXaiProvider ? "Connect Grok Build OAuth" : `Connect ${providerInfo.name}`;
  const manualPlaceholder = provider === "claude" && authData?.redirectUri
    ? `${authData.redirectUri}?code=...&state=...`
    : isXaiProvider
    ? "http://127.0.0.1:56121/callback?code=... or copied code"
    : isKimchiProvider
      ? `${placeholderUrl.replace("code=...", "token=...")} or copied token`
      : authData?.redirectUri ? `${authData.redirectUri}?code=...&state=...` : placeholderUrl;

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {/* Proxy OAuth (zed/google-ai-plan): browser flow */}
        {PROXY_OAUTH_PROVIDERS.has(provider) && (step === "waiting" || step === "input" || step === "error") && (
          <>
            {PASTE_TOKEN_PROVIDERS[provider] && (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setAuthMode("browser"); setError(null); setStep("waiting"); startOAuthFlow(); }}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm transition-colors ${authMode === "browser" ? "border-primary bg-primary/10 text-primary" : "border-border text-text-muted hover:text-primary"}`}
                >
                  🌐 Sign in with browser
                </button>
                <button
                  type="button"
                  onClick={() => { stopOwnedProxy(); flowRef.current = {}; callbackProcessedRef.current = false; setManualSubmitting(false); setAuthData(null); setAuthMode("paste-token"); setError(null); setStep("input"); }}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm transition-colors ${authMode === "paste-token" ? "border-primary bg-primary/10 text-primary" : "border-border text-text-muted hover:text-primary"}`}
                >
                  🔑 Paste token
                </button>
              </div>
            )}

            {authMode === "browser" && (
              <>
                {step === "waiting" && (
                  <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
                    <span className="material-symbols-outlined text-base text-primary animate-spin">progress_activity</span>
                    <span className="text-sm">Waiting for browser authorization…</span>
                  </div>
                )}
                {provider === "google-ai-plan" && authData && (step === "waiting" || step === "input") && (
                  <div className="space-y-3">
                    {step === "input" && (
                      <Button onClick={() => { popupRef.current = window.open(authData.authUrl, "oauth_popup", "width=600,height=700"); }} fullWidth>
                        Open authorization page
                      </Button>
                    )}
                    <p className="text-sm text-text-muted">
                      If your browser cannot reach the local callback after authorization, paste the full callback URL from its address bar or the authorization code here.
                    </p>
                    <Input
                      value={callbackUrl}
                      onChange={(e) => setCallbackUrl(e.target.value)}
                      placeholder={`${authData.redirectUri}?code=...&state=...`}
                      className="font-mono text-xs"
                    />
                    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
                    <div className="flex gap-2">
                      <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl.trim() || manualSubmitting}>
                        {manualSubmitting ? "Connecting..." : "Connect"}
                      </Button>
                      <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
                    </div>
                  </div>
                )}
                {authData && provider !== "google-ai-plan" && (
                  <div className="space-y-3">
                    <Button onClick={() => window.open(authData.authUrl, "_blank", "noopener,noreferrer")} fullWidth>Open authorization page</Button>
                    <p className="text-sm text-text-muted">
                      After authorizing in the browser, paste the full callback URL here:
                    </p>
                    <Input
                      value={callbackUrl}
                      onChange={(e) => setCallbackUrl(e.target.value)}
                      placeholder="http://127.0.0.1:.../callback?..."
                      className="font-mono text-xs"
                    />
                    <div className="flex gap-2">
                      <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl || manualSubmitting}>Connect</Button>
                      <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
                    </div>
                  </div>
                )}
              </>
            )}

            {authMode === "paste-token" && PASTE_TOKEN_PROVIDERS[provider] && (
              <div className="space-y-3">
                {ideStatus && !ideStatus.installed && (
                  <div className={`px-3 py-2 rounded-lg text-sm ${PASTE_TOKEN_PROVIDERS[provider].ideOptional ? "bg-blue-500/10 text-blue-700 dark:text-blue-300" : "bg-yellow-500/10 text-yellow-600 dark:text-yellow-300"}`}>
                    {PASTE_TOKEN_PROVIDERS[provider].ideName} IDE not detected.
                    {PASTE_TOKEN_PROVIDERS[provider].ideOptional
                      ? " You can still grab the token from DevTools."
                      : ` Install ${PASTE_TOKEN_PROVIDERS[provider].ideName} IDE to get the token, or use "Sign in with browser".`}
                  </div>
                )}
                <p className="text-sm text-text-muted">{PASTE_TOKEN_PROVIDERS[provider].instructions}</p>
                <Input
                  value={pasteToken}
                  onChange={(e) => setPasteToken(e.target.value)}
                  placeholder={PASTE_TOKEN_PROVIDERS[provider].placeholder}
                  className="font-mono text-xs"
                />
                <div className="flex gap-2">
                  <Button onClick={handleManualSubmit} fullWidth disabled={!pasteToken || manualSubmitting}>Connect</Button>
                  <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
                </div>
              </div>
            )}
          </>
        )}

        {step !== "error" && PROXY_OAUTH_PROVIDERS.has(provider) && provider !== "google-ai-plan" && error && <p role="alert">{error}</p>}

        {/* Waiting + Manual Input combined (non-device-code, non-proxy) */}
        {(step === "waiting" || step === "input") && !isDeviceCode && !PROXY_OAUTH_PROVIDERS.has(provider) && (
          <>
            {/* Option A: Auto via popup */}
            <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
              <span className="material-symbols-outlined text-base text-primary animate-spin">
                progress_activity
              </span>
              <span className="text-sm">
                {isXaiProvider ? "Waiting for Grok Build OAuth…" : "Waiting for popup authorization…"}
              </span>
            </div>

            {authData?.localCallbackActive ? (
              <>
                <Button variant="secondary" fullWidth onClick={() => window.open(authData.authUrl, "_blank", "noopener,noreferrer")}>
                  Open authorization page
                </Button>
                <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
              </>
            ) : null}
            {(provider !== "claude" || (authData && !authData.localCallbackActive)) && (
              <>
                {/* Divider */}
                <div className="flex items-center gap-3 my-1">
                  <div className="flex-1 h-px bg-border" />
                  <span className="text-xs text-text-muted uppercase tracking-wider">Or paste callback URL manually</span>
                  <div className="flex-1 h-px bg-border" />
                </div>

                {/* Option B: Manual paste */}
                <div className="space-y-4">
                  <div>
                    <p className="text-sm font-medium mb-2">
                      Step 1: Open this {isXaiProvider ? "Grok Build OAuth URL" : "URL"} in your browser
                    </p>
                    <div className="flex gap-2">
                      <Input value={authData?.authUrl || ""} readOnly className="flex-1 font-mono text-xs" />
                      <Button variant="secondary" icon={copied === "auth_url" ? "check" : "content_copy"} onClick={() => copy(authData?.authUrl, "auth_url")} disabled={!authData?.authUrl}>
                        Copy
                      </Button>
                    </div>
                  </div>

                  <div>
                    <p className="text-sm font-medium mb-2">
                      Step 2: Paste the {provider === "xai" ? "callback URL or copied code" : isKimchiProvider ? "callback URL or copied token" : "callback URL"} here
                    </p>
                    <p className="text-xs text-text-muted mb-2">
                      {provider === "xai"
                        ? "If xAI shows a code instead of redirecting, paste that code here."
                        : isKimchiProvider
                          ? "After authorization, copy the full callback URL or token from your browser."
                        : "After authorization, copy the full URL from your browser."}
                    </p>
                    <Input
                      value={callbackUrl}
                      onChange={(e) => setCallbackUrl(e.target.value)}
                      placeholder={manualPlaceholder}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>

                <div className="flex gap-2">
                  {error && <p role="alert">{error}</p>}
                  <Button onClick={handleManualSubmit} fullWidth disabled={!callbackUrl || (manualSubmitting)}>
                    {manualSubmitting ? "Connecting..." : "Connect"}
                  </Button>
                  <Button onClick={handleClose} variant="ghost" fullWidth>
                    Cancel
                  </Button>
                </div>
              </>
            )}
          </>
        )}

        {/* Device Code Flow - Waiting */}
        {step === "waiting" && isDeviceCode && deviceData && (
          <>
            <div className="text-center py-4">
              <p className="text-sm text-text-muted mb-4">
                Visit the login URL below and authorize:
              </p>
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
              {deviceData.user_code && (
                <div className="bg-primary/10 p-4 rounded-lg">
                  <p className="text-xs text-text-muted mb-1">Your Code</p>
                  <div className="flex items-center justify-center gap-2">
                    <p className="text-2xl font-mono font-bold text-primary">{deviceData.user_code}</p>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={copied === "user_code" ? "check" : "content_copy"}
                      onClick={() => copy(deviceData.user_code, "user_code")}
                    />
                  </div>
                </div>
              )}
            </div>
            {polling && (
              <div className="flex items-center justify-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin">progress_activity</span>
                Waiting for authorization...
              </div>
            )}
          </>
        )}

        {/* Success Step */}
        {step === "success" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-green-600">check_circle</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connected Successfully!</h3>
            <p className="text-sm text-text-muted mb-4">
              Your {providerInfo.name} account has been connected.
            </p>
            <Button onClick={handleClose} fullWidth>
              Done
            </Button>
          </div>
        )}

        {/* Error Step */}
        {step === "error" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-red-600">error</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connection Failed</h3>
            <p className="text-sm text-red-600 mb-4">{error}</p>
            <div className="flex gap-2">
              <Button onClick={startOAuthFlow} variant="secondary" fullWidth>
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

OAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  provider: PropTypes.string,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
  /** Optional Kiro IDC config for AWS IAM Identity Center device flow */
  idcConfig: PropTypes.shape({
    startUrl: PropTypes.string,
    region: PropTypes.string,
  }),
  /** When set, the OAuth result refreshes this existing connection instead of adding one */
  reconnectConnectionId: PropTypes.string,
};
