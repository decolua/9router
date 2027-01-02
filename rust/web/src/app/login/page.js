"use client";

import { useState, useEffect } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import Input from "@/shared/components/Input";
import LanguageSwitcher from "@/shared/components/LanguageSwitcher";

export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [resetHint, setResetHint] = useState("");
  const [retryAfter, setRetryAfter] = useState(0);
  const [loading, setLoading] = useState(false);
  const [hasPassword, setHasPassword] = useState(null);
  const [authMode, setAuthMode] = useState(null);
  const [ssoType, setSsoType] = useState("oidc");
  const [oidcConfigured, setOidcConfigured] = useState(false);
  const [oidcLoginLabel, setOidcLoginLabel] = useState("Sign in with OIDC");
  const [samlConfigured, setSamlConfigured] = useState(false);
  const [samlLoginLabel, setSamlLoginLabel] = useState("Sign in with SAML SSO");
  const [mustChange, setMustChange] = useState(false);
  const [newPassword, setNewPassword] = useState("");

  // Countdown for rate-limit
  useEffect(() => {
    if (retryAfter <= 0) return;
    const id = setInterval(() => setRetryAfter((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [retryAfter]);

  useEffect(() => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    let active = true;

    async function checkAuth() {
      try {
        const options = { signal: controller.signal, cache: "no-store", mode: "same-origin", redirect: "error" };
        const res = await fetch("/api/auth/status", options);
        if (!res.ok || res.headers.get("x-auth-status") !== "ready") throw new Error("Auth status unavailable");
        const data = await res.json();
        if (!active) return;
        // A previous session does not mean the latest SSO attempt succeeded.
        const ssoFailed = new URLSearchParams(window.location.search).has("error");
        if (ssoFailed) {
          setError("Single sign-on failed. Please try again.");
        } else if (data.authenticated === true || data.requireLogin === false) {
          // A valid session does not override the tunnel access policy.
          const dashboard = await fetch("/dashboard", { ...options, method: "HEAD" });
          if (!active) return;
          if (dashboard.status !== 200) throw new Error("Dashboard unavailable");
          window.location.replace("/dashboard");
          return;
        }
        if (
          typeof data.authenticated !== "boolean" || typeof data.requireLogin !== "boolean" ||
          typeof data.hasPassword !== "boolean" ||
          !["password", "sso", "oidc", "saml", "both"].includes(data.authMode) ||
          !["oidc", "saml"].includes(data.ssoType) ||
          typeof data.oidcConfigured !== "boolean" || typeof data.samlConfigured !== "boolean" ||
          typeof data.oidcLoginLabel !== "string" || typeof data.samlLoginLabel !== "string"
        ) {
          throw new Error("Invalid auth status");
        }
        setHasPassword(data.hasPassword);
        setAuthMode(data.authMode);
        setSsoType(data.ssoType);
        setOidcConfigured(data.oidcConfigured);
        setOidcLoginLabel(data.oidcLoginLabel || "Sign in with OIDC");
        setSamlConfigured(data.samlConfigured);
        setSamlLoginLabel(data.samlLoginLabel || "Sign in with SAML SSO");
      } catch {
        if (!active) return;
        setHasPassword(undefined);
        setError("Unable to load sign-in options. Please reload the page.");
      } finally {
        clearTimeout(timeoutId);
      }
    }
    checkAuth();
    return () => {
      active = false;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    setResetHint("");

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.mustChangePassword) {
          setMustChange(true);
          return;
        }
        window.location.assign("/dashboard");
      } else {
        const data = await res.json();
        setError(data.error || "Invalid password");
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

  const passwordAvailable = authMode === "password" || authMode === "both";
  const loginError = error || (!passwordAvailable && !ssoAvailable
    ? "SSO configuration is incomplete. Contact your administrator."
    : "");

  // Show loading state while checking password
  if (hasPassword === null) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-bg lg-app-shell p-4">
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          <p className="text-text-muted mt-4">Loading...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-dvh flex items-center justify-center bg-bg lg-stage lg-app-shell p-4 relative overflow-hidden">
      <div className="relative z-10 w-full max-w-md">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-bold text-primary mb-2">9Router</h1>
          <p className="text-text-muted">
            {samlAvailable
              ? "Sign in with SAML 2.0 Single Sign-On"
              : oidcAvailable
              ? "Sign in with your OIDC provider to access the dashboard"
              : passwordAvailable
              ? "Enter your password to access the dashboard"
              : "Dashboard sign-in is unavailable"}
          </p>
        </div>

        <Card>
          {mustChange ? (
            <form onSubmit={handleSetNewPassword} className="flex flex-col gap-4">
              <p className="text-sm text-amber-700 dark:text-amber-400 text-center">
                Set a new password before accessing the dashboard remotely.
              </p>
              <Input
                label="New password"
                type="password"
                autoComplete="new-password"
                placeholder="Enter new password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
                autoFocus
                error={error}
              />
              <Button type="submit" variant="primary" className="w-full" loading={loading} disabled={!newPassword}>
                Set password
              </Button>
            </form>
          ) : (
          <div className="flex flex-col gap-4">
            {samlAvailable && (
              <Button type="button" variant={passwordAvailable ? "secondary" : "primary"} className="w-full" onClick={handleSamlLogin}>
                {samlLoginLabel}
              </Button>
            )}

            {oidcAvailable && (
              <Button type="button" variant={passwordAvailable ? "secondary" : "primary"} className="w-full" onClick={handleOidcLogin}>
                {oidcLoginLabel}
              </Button>
            )}

            {ssoAvailable && passwordAvailable && <div className="h-px bg-border/60" />}

            {passwordAvailable ? (
              <form onSubmit={handleLogin} className="flex flex-col gap-4">
                {isSsoEnabled && !ssoAvailable && (
                  <p className="text-xs text-amber-700 dark:text-amber-400 text-center">
                    {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login is enabled, but configuration is incomplete. Password login is still available for recovery.
                  </p>
                )}

                {authMode === "both" && ssoAvailable && (
                  <p className="text-xs text-text-muted text-center">
                    Password and {activeSsoType === "saml" ? "SAML SSO" : "OIDC"} login are both enabled.
                  </p>
                )}

                <div className="flex flex-col gap-2">
                  <Input
                    label="Password"
                    type="password"
                    autoComplete="current-password"
                    placeholder="Enter password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoFocus={!oidcAvailable}
                    error={error}
                  />
                  {retryAfter > 0 && (
                    <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
                      Locked. Retry in <span className="font-mono">{retryAfter}s</span>.
                    </p>
                  )}
                  {resetHint && (
                    <p className="text-xs text-text-muted">
                      Forgot password? Open <code className="bg-sidebar px-1 rounded">9router</code> CLI on the host → <b>Settings</b> → <b>Reset Password to Default</b>.
                    </p>
                  )}
                </div>

                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  loading={loading}
                  disabled={retryAfter > 0}
                >
                  {retryAfter > 0 ? `Wait ${retryAfter}s` : "Login"}
                </Button>

                <p className="text-xs text-center text-text-muted mt-2">
                  Default password is <code className="bg-sidebar px-1 rounded">123456</code>
                </p>
                {hasPassword === false && (
                  <p className="text-xs text-center text-amber-700 dark:text-amber-400">
                    Security risk: no password set. You will be asked to set one when logging in remotely.
                  </p>
                )}
              </form>
            ) : (
              loginError && <p role="alert" className="text-xs text-red-700 dark:text-red-400">{loginError}</p>
            )}
          </div>
          )}
        </Card>
        <LanguageSwitcher className="mt-4 flex justify-center" />
      </div>
    </div>
  );
}
