"use client";

import { useState, useEffect } from "react";
import Image from "next/image";
import { Button, Input, Spinner } from "@/shared/components";

// Material You (M3) login surface — "gate" edition.
// Two columns: a credential card on the canvas, a grape-sheen brand panel
// carrying the real endpoint. Every status shown here comes from the instance
// itself (/api/auth/status, /api/version) — nothing is invented.

const FIELD = "auth-field";

const CHECKPOINTS = [
  ["01", "Credential", "Password, API key, or the SSO flow this instance exposes."],
  ["02", "Permission check", "The key's assigned scope decides what opens next."],
  ["03", "Dashboard", "Only the areas this account may use are mounted."],
];

function LogoMark({ size = 38, framed = true }) {
  return (
    <span
      className={framed ? "auth-logo-tile grid shrink-0 place-items-center" : "grid shrink-0 place-items-center"}
      style={{ width: size, height: size }}
    >
      <Image
        src="/providers/v11/9router-logo.png"
        alt="9Router"
        width={36}
        height={36}
        className="size-full object-contain"
        priority
        unoptimized
      />
    </span>
  );
}

function Notice({ tone = "warn", children }) {
  const tones = {
    warn: "bg-[#fdf1d6] text-[#4a3c00]",
    error: "bg-[#f9dedc] text-[#410e0b]",
    info: "bg-[#e8def8] text-[#3c2a63]",
  };
  return (
    <p role="status" className={`auth-notice rounded-[16px] px-3.5 py-2.5 text-[12.5px] font-medium leading-relaxed ${tones[tone]}`}>
      {children}
    </p>
  );
}

function AuthMobileBrand({ endpoint }) {
  return (
    <div className="auth-mobile-brand">
      <span className="auth-brand-lockup">
        <span className="auth-brand-tile">
          <Image
            src="/providers/v11/9router-logo.png"
            alt="9Router"
            width={28}
            height={28}
            className="size-full object-contain"
            priority
            unoptimized
          />
        </span>
        <span className="min-w-0">
          <span className="auth-brand-name">9Router</span>
          <span className="auth-brand-role">Gateway control plane</span>
        </span>
      </span>
      <span className="auth-mobile-endpoint">{endpoint}</span>
    </div>
  );
}

function AuthBrandPanel({ endpoint }) {
  return (
    <aside className="auth-brand" aria-label="About this instance">
      <div className="auth-brand-top">
        <span className="auth-brand-lockup">
          <span className="auth-brand-tile">
            <Image
              src="/providers/v11/9router-logo.png"
              alt="9Router"
              width={30}
              height={30}
              className="size-full object-contain"
              priority
              unoptimized
            />
          </span>
          <span className="min-w-0">
            <span className="auth-brand-name">9Router</span>
            <span className="auth-brand-role">Gateway control plane</span>
          </span>
        </span>
        <span className="auth-brand-endpoint" title={endpoint}>
          {endpoint}
        </span>
      </div>

      <div className="auth-brand-copy">
        <h2>
          One gate.
          <br />
          <span>Every route.</span>
        </h2>
        <p>
          Sign in to manage provider connections, mint API keys, and keep every client pointed at one stable
          endpoint instead of a dozen vendor URLs.
        </p>
      </div>

      <ol className="auth-steps">
        {CHECKPOINTS.map(([number, title, detail]) => (
          <li key={number}>
            <span className="auth-steps-num">{number}</span>
            <span className="min-w-0">
              <strong>{title}</strong>
              <span className="auth-steps-note">{detail}</span>
            </span>
          </li>
        ))}
      </ol>

      <p className="auth-brand-foot">
        Only the sign-in methods enabled on this instance are listed. Nothing here is stored in your browser.
      </p>
    </aside>
  );
}

export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [resetHint, setResetHint] = useState("");
  const [retryAfter, setRetryAfter] = useState(0);
  const [loading, setLoading] = useState(false);
  const [hasPassword, setHasPassword] = useState(null);
  const [defaultPassword, setDefaultPassword] = useState("");
  const [authMode, setAuthMode] = useState("password");
  const [ssoType, setSsoType] = useState("oidc");
  const [oidcConfigured, setOidcConfigured] = useState(false);
  const [oidcLoginLabel, setOidcLoginLabel] = useState("Sign in with OIDC");
  const [samlConfigured, setSamlConfigured] = useState(false);
  const [samlLoginLabel, setSamlLoginLabel] = useState("Sign in with SAML SSO");
  const [mustChange, setMustChange] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [loginMethod, setLoginMethod] = useState("password");
  const [apiKey, setApiKey] = useState("");
  const [noAccess, setNoAccess] = useState(false);
  const [endpoint, setEndpoint] = useState("/v1");
  const [secure, setSecure] = useState(false);
  const [revision, setRevision] = useState("");

  // A key that signed in but holds no permission would bounce between /login and
  // the dashboard, so it stays here and can sign out instead.
  const handleSignOut = async () => {
    setLoading(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      // The cookie may already be gone; the reload below settles the state.
    }
    window.location.assign("/login");
  };

  // Countdown for rate-limit
  useEffect(() => {
    if (retryAfter <= 0) return;
    const id = setInterval(() => setRetryAfter((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [retryAfter]);

  // The endpoint is whatever host served this page, and the connection badge is
  // the page's own protocol — both real, both resolved after mount so SSR is safe.
  useEffect(() => {
    if (typeof window === "undefined") return;
    setEndpoint(`${window.location.origin}/v1`);
    setSecure(window.location.protocol === "https:");
    fetch("/api/version")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d.currentRevision === "string" && d.currentRevision) {
          setRevision(d.currentRevision.slice(0, 7));
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    async function checkAuth() {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const baseUrl = typeof window !== "undefined" ? window.location.origin : "";

      try {
        const res = await fetch(`${baseUrl}/api/auth/status`, {
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          if (data.authenticated === true || data.requireLogin === false) {
            if (data.role === "apikey" && !data.homePath) {
              setNoAccess(true);
              setHasPassword(!!data.hasPassword);
              return;
            }
            window.location.assign(data.homePath || "/dashboard");
            return;
          }
          setHasPassword(!!data.hasPassword);
          if (typeof data.defaultPassword === "string" && data.defaultPassword) {
            setDefaultPassword(data.defaultPassword);
          }
          setAuthMode(data.authMode || "password");
          setSsoType(data.ssoType || "oidc");
          setOidcConfigured(data.oidcConfigured === true);
          setOidcLoginLabel(data.oidcLoginLabel || "Sign in with OIDC");
          setSamlConfigured(data.samlConfigured === true);
          setSamlLoginLabel(data.samlLoginLabel || "Sign in with SAML SSO");
        } else {
          // Safe fallback on non-OK response to avoid infinite loading state.
          setHasPassword(true);
        }
      } catch (err) {
        clearTimeout(timeoutId);
        setHasPassword(true);
      }
    }
    checkAuth();
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    setResetHint("");

    try {
      const payload = loginMethod === "apikey" ? { apiKey } : { password };
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.mustChangePassword) {
          setMustChange(true);
          return;
        }
        if (typeof window !== "undefined") {
          sessionStorage.setItem("9router:justLoggedIn", "true");
        }
        if (data.role === "apikey" && !data.homePath) {
          setNoAccess(true);
          setHasPassword(true);
          return;
        }
        window.location.assign(data.homePath || "/dashboard");
      } else {
        const data = await res.json();
        setError(data.error || (loginMethod === "apikey" ? "Invalid API Key" : "Invalid password"));
        if (data.resetHint) setResetHint(data.resetHint);
        if (data.retryAfter) setRetryAfter(Number(data.retryAfter));
      }
    } catch (err) {
      setError("An error occurred. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  // Force a new password before entering the dashboard (default + remote).
  const handleSetNewPassword = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: password, newPassword }),
      });
      if (res.ok) {
        if (typeof window !== "undefined") {
          sessionStorage.setItem("9router:justLoggedIn", "true");
        }
        window.location.assign("/dashboard");
      } else {
        const data = await res.json();
        setError(data.error || "Failed to set password");
      }
    } catch (err) {
      setError("An error occurred. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleOidcLogin = () => {
    window.location.href = "/api/auth/oidc/start";
  };

  const handleSamlLogin = () => {
    window.location.href = "/api/auth/saml/start";
  };

  const isSsoEnabled = ["sso", "oidc", "saml", "both"].includes(authMode);
  const activeSsoType = ssoType || (authMode === "saml" ? "saml" : "oidc");

  const samlAvailable = isSsoEnabled && activeSsoType === "saml" && samlConfigured;
  const oidcAvailable = isSsoEnabled && activeSsoType === "oidc" && oidcConfigured;
  const ssoAvailable = samlAvailable || oidcAvailable;

  const passwordAvailable = authMode === "password" || authMode === "both" || !ssoAvailable;

  // Show loading state while checking password
  if (hasPassword === null) {
    return (
      <div className="auth-root flex min-h-dvh items-center justify-center p-4">
        <div className="flex flex-col items-center gap-3 text-[#49454f]">
          <Spinner size="lg" className="text-[#6750a4]" decorative />
          <p className="text-sm font-medium">Checking this instance…</p>
        </div>
      </div>
    );
  }

  const Topline = (
    <div className="auth-topline">
      <span className="auth-brandline">
        <LogoMark size={38} />
        <span className="min-w-0">
          <span className="auth-wordmark">9Router</span>
          <span className="auth-wordmark-sub">Instance access</span>
        </span>
      </span>
      <span className="auth-conn" data-secure={secure ? "true" : "false"}>
        <span className="auth-conn-dot" aria-hidden="true" />
        {secure ? "HTTPS" : "Local HTTP"}
      </span>
    </div>
  );

  const Facts = (
    <div className="auth-facts-block">
      <p className="auth-facts-title">This instance right now</p>
      <ul className="auth-facts">
        <li data-state={passwordAvailable ? "on" : "off"}>
          <span>Password login</span>
          <b>{passwordAvailable ? "Enabled" : "Disabled"}</b>
        </li>
        <li data-state={oidcConfigured ? "on" : "off"}>
          <span>OIDC single sign-on</span>
          <b>{oidcConfigured ? "Configured" : "Not configured"}</b>
        </li>
        <li data-state={samlConfigured ? "on" : "off"}>
          <span>SAML single sign-on</span>
          <b>{samlConfigured ? "Configured" : "Not configured"}</b>
        </li>
      </ul>
    </div>
  );

  if (noAccess) {
    return (
      <div className="auth-root">
        <div className="auth-frame">
          <main className="auth-main">
            <div className="auth-column">
              <AuthMobileBrand endpoint={endpoint} />
              {Topline}
              <div className="auth-card">
                <span className="inline-flex w-fit items-center rounded-full bg-[#f9dedc] px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[#8c1d18]">
                  Limited access
                </span>
                <header>
                  <p className="auth-eyebrow">Permission boundary</p>
                  <h1 className="auth-title">This key stops here.</h1>
                  <p className="auth-sub">
                    The credential is valid, but it does not include permission to open a dashboard page.
                  </p>
                </header>
                <Notice tone="warn">
                  Ask the instance owner to grant a dashboard permission to this key, or sign out and use an
                  administrator credential.
                </Notice>
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="auth-cta"
                  loading={loading}
                  onClick={handleSignOut}
                >
                  Sign out and switch account
                </Button>
                <p className="auth-foot">
                  Scope is enforced per key, not per session. A narrower key opens a narrower dashboard.
                </p>
              </div>
            </div>
          </main>
          <AuthBrandPanel endpoint={endpoint} />
        </div>
      </div>
    );
  }

  return (
    <div className="auth-root">
      <div className="auth-frame">
        <main className="auth-main">
          <div className="auth-column">
            <AuthMobileBrand endpoint={endpoint} />
            {Topline}

            <div className="auth-card">
              <header>
                <p className="auth-eyebrow">{mustChange ? "Password required" : "Credential checkpoint"}</p>
                <h1 className="auth-title">{mustChange ? "Set a new password." : "Sign in to this instance."}</h1>
                <p className="auth-sub">
                  {mustChange
                    ? "Update the instance password before the dashboard unlocks."
                    : samlAvailable
                    ? "Continue with the SAML identity provider this instance is configured for."
                    : oidcAvailable
                    ? "Continue with the OIDC identity provider this instance is configured for."
                    : "Pick a credential to open the dashboard and manage your routes."}
                </p>
              </header>

              {mustChange ? (
                <form onSubmit={handleSetNewPassword} className="flex flex-col gap-3.5">
                  <Notice tone="warn">Set a new password before accessing the dashboard remotely.</Notice>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="new-password" className="text-[12.5px] font-medium text-[#49454f]">
                      New password
                    </label>
                    <Input
                      id="new-password"
                      type="password"
                      placeholder="Enter new password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      required
                      autoFocus
                      inputClassName={FIELD}
                    />
                    {error && <Notice tone="error">{error}</Notice>}
                  </div>
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    className="auth-cta"
                    loading={loading}
                    disabled={!newPassword}
                  >
                    Set password
                  </Button>
                </form>
              ) : (
                <>
                  {samlAvailable && (
                    <Button type="button" variant="secondary" size="lg" className="auth-tonal" onClick={handleSamlLogin}>
                      {samlLoginLabel}
                    </Button>
                  )}

                  {oidcAvailable && (
                    <Button type="button" variant="secondary" size="lg" className="auth-tonal" onClick={handleOidcLogin}>
                      {oidcLoginLabel}
                    </Button>
                  )}

                  {ssoAvailable && passwordAvailable && (
                    <p className="text-center text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#7a757f]">
                      or use the password
                    </p>
                  )}

                  {passwordAvailable ? (
                    <form onSubmit={handleLogin} className="flex flex-col gap-3.5">
                      {isSsoEnabled && !ssoAvailable && (
                        <Notice tone="warn">
                          {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login is enabled, but its configuration
                          is incomplete. Password login is still available for recovery.
                        </Notice>
                      )}

                      {authMode === "both" && ssoAvailable && (
                        <p className="text-[12.5px] leading-relaxed text-[#49454f]">
                          Password and {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login are both enabled.
                        </p>
                      )}

                      {/* Method switch */}
                      <div role="group" aria-label="Sign-in method" className="auth-seg">
                        <button
                          type="button"
                          aria-pressed={loginMethod === "password"}
                          onClick={() => {
                            setLoginMethod("password");
                            setError("");
                          }}
                        >
                          Password
                        </button>
                        <button
                          type="button"
                          aria-pressed={loginMethod === "apikey"}
                          onClick={() => {
                            setLoginMethod("apikey");
                            setError("");
                          }}
                        >
                          API key
                        </button>
                      </div>

                      {loginMethod === "password" ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1.5">
                            <label htmlFor="instance-password" className="text-[12.5px] font-medium text-[#49454f]">
                              Instance password
                            </label>
                            <Input
                              id="instance-password"
                              type="password"
                              placeholder="Enter the instance password"
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              required
                              autoFocus={!oidcAvailable}
                              inputClassName={FIELD}
                            />
                          </div>

                          {error && <Notice tone="error">{error}</Notice>}

                          {retryAfter > 0 && (
                            <Notice tone="warn">
                              Locked. Retry in <span className="font-mono font-semibold">{retryAfter}s</span>.
                            </Notice>
                          )}

                          {defaultPassword && (
                            <div className="rounded-[16px] bg-[#fdf1d6] px-3.5 py-3">
                              <p className="text-[9.5px] font-semibold uppercase tracking-[0.17em] text-[#6d5b1f]">
                                Factory password still active
                              </p>
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <code className="rounded-[10px] bg-white px-2.5 py-1 font-mono text-[13px] font-semibold text-[#1c1b1f]">
                                  {defaultPassword}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPassword(defaultPassword);
                                    setLoginMethod("password");
                                  }}
                                  className="rounded-full bg-[#6750a4] px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-white hover:bg-[#5b4593]"
                                >
                                  Use it
                                </button>
                              </div>
                              <p className="mt-2 text-[11.5px] leading-relaxed text-[#4a3c00]">
                                Sign in, then change it in Settings.
                              </p>
                            </div>
                          )}

                          {resetHint && (
                            <p className="text-[12px] leading-relaxed text-[#49454f]">
                              Forgot password? Open the{" "}
                              <code className="rounded-[6px] bg-[#f3edf7] px-1.5 py-0.5 font-mono font-semibold text-[#1c1b1f]">
                                9router
                              </code>{" "}
                              CLI on the host, then choose <b>Settings</b> and <b>Reset Password to Default</b>.
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1.5">
                            <label htmlFor="api-access-key" className="text-[12.5px] font-medium text-[#49454f]">
                              Access key
                            </label>
                            <Input
                              id="api-access-key"
                              type="password"
                              placeholder="Paste an assigned API key"
                              value={apiKey}
                              onChange={(e) => setApiKey(e.target.value)}
                              required
                              autoFocus
                              inputClassName={FIELD}
                            />
                          </div>
                          {error && <Notice tone="error">{error}</Notice>}
                          <p className="text-[12px] leading-relaxed text-[#49454f]">
                            This key opens only the dashboard areas its permissions allow.
                          </p>
                        </div>
                      )}

                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        className="auth-cta"
                        loading={loading}
                        disabled={retryAfter > 0}
                      >
                        {retryAfter > 0
                          ? `Wait ${retryAfter}s`
                          : loginMethod === "apikey"
                          ? "Continue with API key"
                          : "Enter dashboard"}
                      </Button>

                      {loginMethod === "password" && (
                        <p className="text-[11.5px] leading-relaxed text-[#7a757f]">
                          Use the password configured for this instance. Lost access? An administrator can reset it
                          from the host CLI.
                        </p>
                      )}
                    </form>
                  ) : (
                    error && <Notice tone="error">{error}</Notice>
                  )}

                  {Facts}
                </>
              )}
            </div>

            <p className="auth-foot">
              9Router{revision ? <> · build <code>{revision}</code></> : null} · credentials never touch the browser
              store.
            </p>
          </div>
        </main>

        <AuthBrandPanel endpoint={endpoint} />
      </div>
    </div>
  );
}
