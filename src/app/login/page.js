"use client";

import { useState, useEffect } from "react";
import Image from "next/image";
import { Button, Input, Spinner } from "@/shared/components";

// Material You (M3) login surface.
// Flat canvas, one elevated white surface, pill controls, 16px fields.
// No hairline borders and no hard offset shadows anywhere.

const FIELD = "auth-field";

const PRIMARY_BTN =
  "min-h-12 w-full rounded-full bg-[#9ba3b1] text-[#10131b] shadow-none hover:bg-[#a8afbc] active:bg-[#8b93a1] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9ba3b1]";

const TONAL_BTN =
  "min-h-12 w-full rounded-full bg-transparent text-[#ededed] shadow-none hover:bg-white/10 active:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9ba3b1]";

const CHECKPOINTS = [
  ["01", "Credential", "Password, API key, or configured SSO."],
  ["02", "Permission check", "The key's assigned scope is enforced."],
  ["03", "Dashboard", "Open the areas this account may use."],
];

function LogoMark({ size = 40, framed = true }) {
  return (
    <span
      className={
        framed
          ? "auth-logo-tile grid shrink-0 place-items-center"
          : "grid shrink-0 place-items-center"
      }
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

function AuthBrandPanel() {
  return (
    <aside
      className="relative hidden overflow-hidden rounded-[36px] p-9 text-[#1c2a14] lg:flex lg:flex-col lg:justify-between lg:gap-9 lg:p-11"
      style={{
        background: "linear-gradient(158deg,#ffffff 0%,#f4fbec 52%,#e3f2d5 100%)",
        border: "1px solid #e2ecd6",
        boxShadow: "0 1px 2px rgba(31,45,22,0.05), 0 18px 40px -26px rgba(31,45,22,0.28)",
      }}
    >
      <div>
        <h2 className="text-[34px] font-semibold leading-[1.05] tracking-[-0.03em] xl:text-[42px]">
          One gate.
          <br />
          <span className="text-current">Every route.</span>
        </h2>
        <p className="mt-4 max-w-[34ch] text-[15px] leading-relaxed text-[#4a5840]">
          Sign in to manage provider connections, API keys, and the model routes this instance serves.
        </p>
      </div>

      <ol className="grid gap-2.5">
        {CHECKPOINTS.map(([number, title, detail]) => (
          <li
            key={number}
            className="flex items-start gap-3.5 rounded-[20px] border border-[#e4eeda] bg-white/70 p-3.5"
          >
            <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#dcefd0] text-[11px] font-semibold text-[#1c3a10]">
              {number}
            </span>
            <span className="min-w-0">
              <strong className="block text-[13.5px] font-semibold leading-tight">{title}</strong>
              <span className="mt-1 block text-[12px] leading-snug text-[#55634a]">{detail}</span>
            </span>
          </li>
        ))}
      </ol>

      <p className="text-[11px] leading-relaxed text-[#6d7b60]">
        Only sign-in methods enabled for this instance are shown.
      </p>
    </aside>
  );
}

function Notice({ tone = "warn", children }) {
  const tones = {
    warn: "bg-[#fdf3d8] text-[#4a3c00]",
    error: "bg-[#f9dedc] text-[#410e0b]",
    info: "bg-[#9ba3b1]/20 text-[#c9cfd9]",
  };
  return (
    <p role="status" className={`rounded-[14px] px-3.5 py-2.5 text-[12.5px] font-medium leading-relaxed ${tones[tone]}`}>
      {children}
    </p>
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
      <div className="flex min-h-dvh items-center justify-center bg-transparent p-4">
        <div className="flex flex-col items-center gap-3 text-[#ededed]">
          <Spinner size="lg" className="text-current" decorative />
          <p className="text-sm font-medium">Loading…</p>
        </div>
      </div>
    );
  }

  if (noAccess) {
    return (
      <div className="auth-root min-h-dvh bg-transparent lg:grid lg:grid-cols-[minmax(0,1.02fr)_minmax(0,0.98fr)] lg:gap-5 lg:p-5">
        <main className="flex min-h-dvh flex-col justify-center p-5 sm:p-8 lg:min-h-0 lg:p-6 xl:p-10">
          <div className="mx-auto w-full max-w-[440px]">
            <div className="auth-card">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#f9dedc] px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#8c1d18]">
                Limited access
              </span>
              <h1 className="mt-4 text-[26px] font-semibold leading-tight tracking-[-0.02em] text-[#1c1b1f] sm:text-[30px]">
                This key stops here.
              </h1>
              <p className="mt-2.5 text-[14px] leading-relaxed text-[#44483d]">
                The credential is valid, but it does not include permission to open a dashboard page.
              </p>
              <div className="mt-5">
                <Notice tone="warn">
                  Ask the instance owner to grant a dashboard permission to this key, or sign out and use an
                  administrator credential.
                </Notice>
              </div>
              <Button
                type="button"
                variant="primary"
                size="lg"
                className={`mt-5 ${PRIMARY_BTN}`}
                loading={loading}
                onClick={handleSignOut}
              >
                Sign out and switch account
              </Button>
            </div>
          </div>
        </main>
        <AuthBrandPanel />
      </div>
    );
  }

  return (
    <div className="auth-root min-h-dvh bg-transparent lg:grid lg:grid-cols-[minmax(0,1.02fr)_minmax(0,0.98fr)] lg:gap-5 lg:p-5">
      <main className="flex min-h-dvh flex-col justify-center p-5 sm:p-8 lg:min-h-0 lg:p-6 xl:p-10">
        <div className="mx-auto w-full max-w-[440px]">
          <div className="auth-card">
            <div className="hidden items-center justify-between gap-3 lg:flex">
              <div className="flex items-center gap-3">
                <LogoMark size={40} />
                <span>
                  <span className="block text-[15px] font-semibold leading-tight text-[#1c1b1f]">9Router</span>
                  <span className="mt-0.5 block text-[10px] font-medium uppercase tracking-[0.14em] text-[#7a757f]">
                    Instance access
                  </span>
                </span>
              </div>
              <span className="rounded-full bg-[#9ba3b1]/20 px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.09em] text-[#c9cfd9]">
                GLASS
              </span>
            </div>

            <header className="mt-0 lg:mt-6">
              <p className="auth-eyebrow">
                {mustChange ? "Password required" : "Credential checkpoint"}
              </p>
              <h1 className="auth-title">
                {mustChange ? "Set a new password." : "Sign in to this instance."}
              </h1>
              <p className="auth-sub">
                {mustChange
                  ? "Update the instance password before entering the dashboard."
                  : samlAvailable
                  ? "Continue with the configured SAML identity provider."
                  : oidcAvailable
                  ? "Continue with the configured OIDC identity provider."
                  : "Choose a credential to open the dashboard and manage your routes."}
              </p>
            </header>

            <div className="mt-6 flex flex-col gap-3.5">
              {mustChange ? (
                <form onSubmit={handleSetNewPassword} className="flex flex-col gap-3.5">
                  <Notice tone="warn">
                    Set a new password before accessing the dashboard remotely.
                  </Notice>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="new-password" className="text-[12.5px] font-medium text-[#44483d]">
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
                    className={`auth-cta mt-1 ${PRIMARY_BTN}`}
                    loading={loading}
                    disabled={!newPassword}
                  >
                    Set password
                  </Button>
                </form>
              ) : (
                <>
                  {samlAvailable && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="lg"
                      className={`auth-tonal ${TONAL_BTN}`}
                      onClick={handleSamlLogin}
                    >
                      {samlLoginLabel}
                    </Button>
                  )}

                  {oidcAvailable && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="lg"
                      className={`auth-tonal ${TONAL_BTN}`}
                      onClick={handleOidcLogin}
                    >
                      {oidcLoginLabel}
                    </Button>
                  )}

                  {ssoAvailable && passwordAvailable && (
                    <div className="flex items-center gap-3 py-0.5" aria-hidden="true">
                      <span className="h-px flex-1 bg-[#e2ecda]" />
                      <span className="text-[11px] font-medium uppercase tracking-[0.1em] text-[#7a757f]">
                        or use a password
                      </span>
                      <span className="h-px flex-1 bg-[#e2ecda]" />
                    </div>
                  )}

                  {passwordAvailable ? (
                    <form onSubmit={handleLogin} className="flex flex-col gap-3.5">
                      {isSsoEnabled && !ssoAvailable && (
                        <Notice tone="warn">
                          {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login is enabled, but configuration is
                          incomplete. Password login is still available for recovery.
                        </Notice>
                      )}

                      {authMode === "both" && ssoAvailable && (
                        <p className="text-[12.5px] leading-relaxed text-[#44483d]">
                          Password and {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login are both enabled.
                        </p>
                      )}

                      {/* Method switch */}
                      <div
                        role="group"
                        aria-label="Sign-in method"
                        className="auth-seg"
                      >
                        <button
                          type="button"
                          aria-pressed={loginMethod === "password"}
                          onClick={() => {
                            setLoginMethod("password");
                            setError("");
                          }}
                          className=""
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
                          className=""
                        >
                          API key
                        </button>
                      </div>

                      {loginMethod === "password" ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor="instance-password"
                              className="text-[12.5px] font-medium text-[#44483d]"
                            >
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
                            <div className="rounded-[16px] bg-[#fdf3d8] px-3.5 py-3">
                              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#6d5b1f]">
                                Default password
                              </p>
                              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                <code className="rounded-[10px] bg-white px-2.5 py-1 font-mono text-[13px] font-semibold text-[#1c1b1f]">
                                  {defaultPassword}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPassword(defaultPassword);
                                    setLoginMethod("password");
                                  }}
                                  className="rounded-full bg-[#9ba3b1] px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#10131b] hover:bg-[#a8afbc]"
                                >
                                  Use it
                                </button>
                              </div>
                              <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#4a3c00]">
                                This instance still uses the factory password. Sign in, then change it in Settings.
                              </p>
                            </div>
                          )}

                          {resetHint && (
                            <p className="text-[12px] leading-relaxed text-[#44483d]">
                              Forgot password? Open the{" "}
                              <code className="rounded-[6px] bg-[#eef6e6] px-1.5 py-0.5 font-mono font-semibold text-[#1c1b1f]">
                                9router
                              </code>{" "}
                              CLI on the host, then choose <b>Settings</b> and <b>Reset Password to Default</b>.
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-col gap-1.5">
                            <label htmlFor="api-access-key" className="text-[12.5px] font-medium text-[#44483d]">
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
                          <p className="text-[12px] leading-relaxed text-[#44483d]">
                            This key opens only the dashboard areas its permissions allow.
                          </p>
                        </div>
                      )}

                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        className={`mt-0.5 ${PRIMARY_BTN}`}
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
                          Use the password configured for this instance. If you have lost access, an administrator
                          can reset it on the host.
                        </p>
                      )}
                    </form>
                  ) : (
                    error && <Notice tone="error">{error}</Notice>
                  )}
                </>
              )}
            </div>
          </div>

        </div>
      </main>

      <AuthBrandPanel />
    </div>
  );
}
