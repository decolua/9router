"use client";

import { useState, useEffect } from "react";
import Image from "next/image";
import { Button, Input, Spinner } from "@/shared/components";
import { APP_CONFIG, GITHUB_CONFIG } from "@/shared/constants/appConfig";

// Aurora gate: an animated field behind a two-panel shell. Left explains the
// instance, right takes the credential. Everything here is CSS, no extra deps.

const FIELD = "lgx-input";

const PRIMARY_BTN =
  "min-h-12 w-full rounded-xl bg-brand-500 text-[#2A2118] shadow-none hover:bg-brand-600 active:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500";

const FEATURES = [
  ["hub", "Provider mesh", "OpenAI, Anthropic, Gemini and compatible routers behind one address."],
  ["alt_route", "Combo routing", "Fallback chains that move traffic when a provider degrades."],
  ["key", "Scoped keys", "Per-key permissions, model allowlists and group folders."],
  ["monitoring", "Live telemetry", "Request debug, usage logs and error traces on the same screen."],
];

const CHECKS = [
  ["Credential", "Password, API key, or configured SSO."],
  ["Permission scope", "The key's assigned scope is enforced on every call."],
  ["Dashboard", "Only the areas this account may use are opened."],
];

function AuthBackground() {
  return (
    <div className="lgx-bg" aria-hidden="true">
      <span className="lgx-orb lgx-orb-a" />
      <span className="lgx-orb lgx-orb-b" />
      <span className="lgx-orb lgx-orb-c" />
      <svg className="lgx-feathers" viewBox="0 0 1440 900" preserveAspectRatio="none">
        <defs>
          <linearGradient id="lgx-f1" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FF8A70" stopOpacity="0" />
            <stop offset=".45" stopColor="#FF8A70" stopOpacity=".55" />
            <stop offset="1" stopColor="#FF7A59" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="lgx-f2" x1="1" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#FF7A59" stopOpacity="0" />
            <stop offset=".5" stopColor="#FF7A59" stopOpacity=".4" />
            <stop offset="1" stopColor="#FF7A59" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="lgx-strand lgx-strand-1"><path d="M-80 620C240 470 460 760 760 600S1180 380 1520 520" fill="none" stroke="url(#lgx-f1)" strokeWidth="1.6" /></g>
        <g className="lgx-strand lgx-strand-2"><path d="M-60 300C220 200 420 420 700 330S1160 180 1500 300" fill="none" stroke="url(#lgx-f2)" strokeWidth="1.2" /></g>
        <g className="lgx-strand lgx-strand-3"><path d="M-40 780C300 700 520 860 820 780S1240 640 1500 760" fill="none" stroke="url(#lgx-f1)" strokeWidth="1" opacity=".7" /></g>
        <g className="lgx-strand lgx-strand-4"><path d="M120 -40C260 160 420 120 620 260S980 420 1120 240" fill="none" stroke="url(#lgx-f2)" strokeWidth=".9" opacity=".55" /></g>
        <g className="lgx-strand lgx-strand-5"><path d="M-100 120C200 260 360 40 640 180S1080 340 1460 140" fill="none" stroke="url(#lgx-f1)" strokeWidth=".8" opacity=".45" /></g>
      </svg>
      <span className="lgx-grain" />
    </div>
  );
}

function LogoMark({ size = 40 }) {
  return (
    <span className="lgx-logo" style={{ width: size, height: size }}>
      <Image src="/providers/v11/9router-logo.png" alt="9Router" width={36} height={36} className="size-full object-contain" priority unoptimized />
    </span>
  );
}

function Notice({ tone = "warn", children }) {
  return <p role="status" className={`lgx-notice is-${tone}`}>{children}</p>;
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
  const [showPassword, setShowPassword] = useState(false);

  const handleSignOut = async () => {
    setLoading(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      // The cookie may already be gone; the reload below settles the state.
    }
    window.location.assign("/login");
  };

  useEffect(() => {
    if (retryAfter <= 0) return;
    const id = setInterval(() => setRetryAfter((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [retryAfter]);

  useEffect(() => {
    async function checkAuth() {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
      try {
        const res = await fetch(`${baseUrl}/api/auth/status`, { signal: controller.signal });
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
          if (typeof data.defaultPassword === "string" && data.defaultPassword) setDefaultPassword(data.defaultPassword);
          setAuthMode(data.authMode || "password");
          setSsoType(data.ssoType || "oidc");
          setOidcConfigured(data.oidcConfigured === true);
          setOidcLoginLabel(data.oidcLoginLabel || "Sign in with OIDC");
          setSamlConfigured(data.samlConfigured === true);
          setSamlLoginLabel(data.samlLoginLabel || "Sign in with SAML SSO");
        } else {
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
        if (typeof window !== "undefined") sessionStorage.setItem("9router:justLoggedIn", "true");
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
        if (typeof window !== "undefined") sessionStorage.setItem("9router:justLoggedIn", "true");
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

  const handleOidcLogin = () => { window.location.href = "/api/auth/oidc/start"; };
  const handleSamlLogin = () => { window.location.href = "/api/auth/saml/start"; };

  const isSsoEnabled = ["sso", "oidc", "saml", "both"].includes(authMode);
  const activeSsoType = ssoType || (authMode === "saml" ? "saml" : "oidc");
  const samlAvailable = isSsoEnabled && activeSsoType === "saml" && samlConfigured;
  const oidcAvailable = isSsoEnabled && activeSsoType === "oidc" && oidcConfigured;
  const ssoAvailable = samlAvailable || oidcAvailable;
  const passwordAvailable = authMode === "password" || authMode === "both" || !ssoAvailable;

  if (hasPassword === null) {
    return (
      <div className="lgx-root">
        <AuthBackground />
        <div className="lgx-center">
          <Spinner size="lg" decorative />
          <p>Loading…</p>
        </div>
      </div>
    );
  }

  const shell = (children) => (
    <div className="lgx-root">
      <AuthBackground />
      <header className="lgx-masthead">
        <div className="lgx-mast-brand">
          <LogoMark size={34} />
          <div>
            <p className="lgx-wordmark">9Router</p>
            <p className="lgx-kicker">Unified model gateway</p>
          </div>
        </div>
        <div className="lgx-mast-right">
          <span className="lgx-live"><i /> online</span>
          <span className="lgx-mast-chip">v{APP_CONFIG.release}</span>
          <span className="lgx-mast-chip">/v1</span>
        </div>
      </header>

      <div className="lgx-wrap">
        <main className="lgx-panel">
          <div className="lgx-card">
            <div className="lgx-card-top">
              <div className="lgx-mobile-logo">
                <LogoMark size={30} />
                <span>9Router</span>
              </div>
            </div>
            {children}
            <div className="lgx-trust">
              <span><span className="material-symbols-outlined">lock</span> Local-first</span>
              <span><span className="material-symbols-outlined">visibility_off</span> No telemetry</span>
              <span><span className="material-symbols-outlined">vpn_key</span> Scoped keys</span>
            </div>
          </div>
        </main>

        <aside className="lgx-brand">
          <div className="lgx-brand-copy">
            <h1>Manage this router.</h1>
            <p>Add providers, issue scoped keys, and see every request this instance routes.</p>
          </div>
          <ol className="lgx-steps">
            <li><b>01</b><div><strong>Pick a credential</strong><p>Password, an issued API key, or the SSO provider configured for this host.</p></div></li>
            <li><b>02</b><div><strong>The router checks the session</strong><p>Every request after this carries the cookie; nothing is stored in the browser.</p></div></li>
            <li><b>03</b><div><strong>Only your menus open</strong><p>An API key sees the pages its permissions allow, nothing else.</p></div></li>
          </ol>
          <div className="lgx-brand-foot">
            <div className="lgx-meta">
              <span>Version<strong>v{APP_CONFIG.release}</strong></span>
              <span>Endpoint<strong>/v1</strong></span>
              <span>Mode<strong>self-hosted</strong></span>
            </div>
            <div className="lgx-links">
              <a href="/dashboard/endpoint" className="lgx-link-chip">
                <span className="material-symbols-outlined">api</span>
                API guide
              </a>
              <a href="/dashboard/changelog" className="lgx-link-chip">
                <span className="material-symbols-outlined">new_releases</span>
                Changelog
              </a>
              <a href={GITHUB_CONFIG.repoUrl} target="_blank" rel="noopener noreferrer" className="lgx-link-chip">
                <span className="material-symbols-outlined">code</span>
                GitHub
              </a>
            </div>
          </div>
        </aside>
      </div>

      <section className="lgx-strip" aria-label="Capabilities">
        {FEATURES.map(([icon, title, text]) => (
          <article key={title} className="lgx-strip-card">
            <span className="material-symbols-outlined">{icon}</span>
            <strong>{title}</strong>
            <p>{text}</p>
          </article>
        ))}
      </section>

      <section className="lgx-more" aria-label="Release notes and next steps">
        <article className="lgx-more-card">
          <h2><span className="material-symbols-outlined">bolt</span>What shipped in v{APP_CONFIG.release}</h2>
          <ul>
            <li>One-row topbar with a page breadcrumb, quick actions and a ⌘K menu search.</li>
            <li>Sidebar grouped by Traffic, Build, Observe, Instance and Media Services.</li>
            <li>Dialogs, key modals and the changelog rebuilt on the same paper-and-ink sheet.</li>
          </ul>
        </article>
        <article className="lgx-more-card">
          <h2><span className="material-symbols-outlined">shield</span>How sign-in works here</h2>
          <ul>
            <li>The session is a local cookie — nothing is sent to a third party.</li>
            <li>API keys inherit only the permissions you gave them, page by page.</li>
            <li>Changing the factory password takes one step in Instance settings.</li>
          </ul>
        </article>
        <article className="lgx-more-card">
          <h2><span className="material-symbols-outlined">ads_click</span>Where to go first</h2>
          <ol>
            <li><a href="/dashboard/endpoint">Endpoint &amp; keys</a> — copy the base URL and issue a key.</li>
            <li><a href="/dashboard/providers">Provider connections</a> — attach at least one upstream.</li>
            <li><a href="/dashboard/usage">Usage &amp; analytics</a> — watch the first request land.</li>
          </ol>
        </article>
      </section>

    </div>
  );

  if (noAccess) {
    return shell(
      <>
        <span className="lgx-eyebrow">Limited access</span>
        <h2 className="lgx-title">This key stops here.</h2>
        <p className="lgx-sub">The credential is valid, but it does not include permission to open a dashboard page.</p>
        <div className="lgx-form">
          <Notice tone="warn">Ask the instance owner to grant a dashboard permission to this key, or sign out and use an administrator credential.</Notice>
          <Button type="button" variant="primary" size="lg" className={PRIMARY_BTN} loading={loading} onClick={handleSignOut}>
            Sign out and switch account
          </Button>
        </div>
        <div className="lgx-checks">
          {CHECKS.map(([title, text]) => (
            <div key={title}><strong>{title}</strong><span>{text}</span></div>
          ))}
        </div>
      </>
    );
  }

  return shell(
    <>
      <span className="lgx-eyebrow">{mustChange ? "Password required" : "Credential checkpoint"}</span>
      <h2 className="lgx-title">{mustChange ? "Set a new password." : "Sign in to this instance."}</h2>
      <p className="lgx-sub">
        {mustChange
          ? "Update the instance password before entering the dashboard."
          : samlAvailable
          ? "Continue with the configured SAML identity provider."
          : oidcAvailable
          ? "Continue with the configured OIDC identity provider."
          : "Choose a credential to open the dashboard and manage your routes."}
      </p>

      {mustChange ? (
        <form onSubmit={handleSetNewPassword} className="lgx-form">
          <Notice tone="warn">Set a new password before accessing the dashboard remotely.</Notice>
          <label className="lgx-label" htmlFor="new-password">New password</label>
          <Input id="new-password" type="password" placeholder="Enter new password" value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)} required autoFocus inputClassName={FIELD} />
          {error && <Notice tone="error">{error}</Notice>}
          <Button type="submit" variant="primary" size="lg" className={PRIMARY_BTN} loading={loading} disabled={!newPassword}>
            Set password
          </Button>
        </form>
      ) : (
        <div className="lgx-form">
          {samlAvailable && (
            <Button type="button" variant="secondary" size="lg" className="lgx-sso" onClick={handleSamlLogin}>{samlLoginLabel}</Button>
          )}
          {oidcAvailable && (
            <Button type="button" variant="secondary" size="lg" className="lgx-sso" onClick={handleOidcLogin}>{oidcLoginLabel}</Button>
          )}
          {ssoAvailable && passwordAvailable && (
            <div className="lgx-or"><span>or use a credential</span></div>
          )}

          {passwordAvailable ? (
            <form onSubmit={handleLogin} className="lgx-form">
              {isSsoEnabled && !ssoAvailable && (
                <Notice tone="warn">
                  {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login is enabled, but configuration is incomplete.
                  Password login is still available for recovery.
                </Notice>
              )}

              <div role="group" aria-label="Sign-in method" className="lgx-seg">
                <button type="button" aria-pressed={loginMethod === "password"} onClick={() => { setLoginMethod("password"); setError(""); }}>
                  <span className="material-symbols-outlined">password</span> Password
                </button>
                <button type="button" aria-pressed={loginMethod === "apikey"} onClick={() => { setLoginMethod("apikey"); setError(""); }}>
                  <span className="material-symbols-outlined">vpn_key</span> API key
                </button>
              </div>

              {loginMethod === "password" ? (
                <>
                  <label className="lgx-label" htmlFor="instance-password">Instance password</label>
                  <div className="lgx-field">
                    <span className="material-symbols-outlined">lock</span>
                    <Input id="instance-password" type={showPassword ? "text" : "password"} placeholder="Enter the instance password"
                      value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus={!oidcAvailable} inputClassName={FIELD} />
                    <button type="button" className="lgx-eye" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? "Hide password" : "Show password"}>
                      <span className="material-symbols-outlined">{showPassword ? "visibility_off" : "visibility"}</span>
                    </button>
                  </div>

                  {error && <Notice tone="error">{error}</Notice>}
                  {retryAfter > 0 && (
                    <Notice tone="warn">Locked. Retry in <span className="lgx-mono">{retryAfter}s</span>.</Notice>
                  )}

                  {defaultPassword && (
                    <div className="lgx-default">
                      <p>Default password</p>
                      <div>
                        <code>{defaultPassword}</code>
                        <button type="button" onClick={() => { setPassword(defaultPassword); setLoginMethod("password"); }}>Use it</button>
                      </div>
                      <span>This instance still uses the factory password. Sign in, then change it in Settings.</span>
                    </div>
                  )}

                  {resetHint && (
                    <p className="lgx-hint">
                      Forgot password? Open the <code>9router</code> CLI on the host, then choose <b>Settings</b> and <b>Reset Password to Default</b>.
                    </p>
                  )}
                </>
              ) : (
                <>
                  <label className="lgx-label" htmlFor="api-access-key">Access key</label>
                  <div className="lgx-field">
                    <span className="material-symbols-outlined">key</span>
                    <Input id="api-access-key" type="password" placeholder="Paste an assigned API key"
                      value={apiKey} onChange={(e) => setApiKey(e.target.value)} required autoFocus inputClassName={FIELD} />
                  </div>
                  {error && <Notice tone="error">{error}</Notice>}
                  <p className="lgx-hint">This key opens only the dashboard areas its permissions allow. Keys without a dashboard scope will be refused here.</p>
                </>
              )}

              <Button type="submit" variant="primary" size="lg" className={PRIMARY_BTN} loading={loading} disabled={retryAfter > 0}>
                {retryAfter > 0 ? `Wait ${retryAfter}s` : loginMethod === "apikey" ? "Continue with API key" : "Enter dashboard"}
              </Button>

              <div className="lgx-row">
                <details className="lgx-details">
                  <summary>Having trouble?</summary>
                  <p>Password resets happen on the host: run the <code>9router</code> CLI, open Settings, then Reset Password to Default. API keys are issued under Dashboard → API keys.</p>
                </details>
                <a href="/dashboard/endpoint" className="lgx-inline-link">Read the API guide</a>
              </div>
            </form>
          ) : (
            error && <Notice tone="error">{error}</Notice>
          )}
        </div>
      )}
    </>
  );
}
