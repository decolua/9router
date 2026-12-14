"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG, UPDATER_CONFIG } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS } from "@/shared/constants/providers";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import useSettingsStore from "@/store/settingsStore";
import Button from "./Button";
import { ConfirmModal } from "./Modal";

// const VISIBLE_MEDIA_KINDS = ["embedding", "image", "imageToText", "tts", "stt", "webSearch", "webFetch", "video", "music"];
const VISIBLE_MEDIA_KINDS = ["embedding", "image", "video", "tts", "stt", "systemone"];
// Combined entry: webSearch + webFetch share one page at /dashboard/media-providers/web
const COMBINED_WEB_ITEM = { id: "web", label: "Web Fetch & Search", icon: "travel_explore", href: "/dashboard/media-providers/web" };

const navItems = [
  { href: "/dashboard/endpoint", label: "Endpoint & Key", icon: "api" },
  { href: "/dashboard/providers", label: "Providers", icon: "dns" },
  // { href: "/dashboard/basic-chat", label: "Basic Chat", icon: "chat" }, // Hidden
  { href: "/dashboard/combos", label: "Combo & Vision Adapter", icon: "layers" },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart" },
  { href: "/dashboard/quota", label: "Quota Tracker", icon: "data_usage" },
  { href: "/dashboard/token-saver", label: "Token Saver", icon: "savings" },
  // { href: "/dashboard/pxpipe", label: "PXPIPE", icon: "image" },
  { href: "/dashboard/cli-tools", label: "CLI Tools", icon: "terminal" },
];

const debugItems = [
  { href: "/dashboard/console-log", label: "Console Log", icon: "terminal" },
  { href: "/dashboard/translator", label: "Translator", icon: "translate" },
];

const systemItems = [
  { href: "/dashboard/proxy-pools", label: "Proxy Pools", icon: "lan" },
  { href: "/dashboard/skills", label: "Skills", icon: "extension" },
];

export default function Sidebar({ onClose }) {
  const pathname = usePathname();
  const [mediaOpen, setMediaOpen] = useState(false);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateStatusText, setUpdateStatusText] = useState("");
  const [updateError, setUpdateError] = useState(null);
  const [shutdownCountdown, setShutdownCountdown] = useState(0);
  const [enableTranslator, setEnableTranslator] = useState(false);
  const { copied, copy } = useCopyToClipboard(2000);

  const INSTALL_CMD = UPDATER_CONFIG.installCmdLatest;

  useEffect(() => {
    useSettingsStore.getState().fetchSettings().then((data) => {
      if (data?.enableTranslator) setEnableTranslator(true);
    });
  }, []);

  // Lazy check for new npm version in background after initial render
  useEffect(() => {
    const timer = setTimeout(() => {
      fetch("/api/version")
        .then(res => res.json())
        .then(data => { if (data.hasUpdate) setUpdateInfo(data); })
        .catch(() => {});
    }, 2500);
    return () => clearTimeout(timer);
  }, []);

  const isActive = (href) => {
    if (href === "/dashboard/endpoint") {
      return pathname === "/dashboard" || pathname.startsWith("/dashboard/endpoint");
    }
    return pathname.startsWith(href);
  };

  // Trigger auto-update in background via /api/auto-update webhook
  const handleUpdate = async () => {
    setShowUpdateModal(false);
    setIsUpdating(true);
    setUpdateStatusText("Memulai proses update di latar belakang...");
    setUpdateError(null);
    try {
      await fetch("/api/auto-update", { method: "POST" });
      const startTime = Date.now();
      const pollTimer = setInterval(async () => {
        try {
          const res = await fetch("/api/auto-update");
          if (res.ok) {
            const data = await res.json();
            if (data.status === "updating" || data.status === "building") {
              setUpdateStatusText(data.message || "Sedang memproses pembaruan...");
            } else if (data.status === "conflict" || data.status === "error") {
              clearInterval(pollTimer);
              setIsUpdating(false);
              setUpdateError(data.message || "Pembaruan gagal dijalankan.");
            } else if (data.status === "success") {
              clearInterval(pollTimer);
              setUpdateStatusText("Pembaruan selesai! Memuat ulang...");
              setTimeout(() => window.location.reload(), 2000);
            }
          }
        } catch {}
        if (Date.now() - startTime > 300000) {
          clearInterval(pollTimer);
          setIsUpdating(false);
          setUpdateError("Batas waktu update (5 menit) terlampaui.");
        }
      }, 2500);
    } catch (e) {
      setIsUpdating(false);
      setUpdateError("Gagal menghubungi server update: " + e.message);
    }
  };

  // Triggered by Copy button inside ManualUpdatePanel: copy + countdown + shutdown
  const handleCopyAndShutdown = async () => {
    try { await navigator.clipboard.writeText(INSTALL_CMD); } catch { /* clipboard blocked */ }
    copy(INSTALL_CMD);
    let remaining = UPDATER_CONFIG.shutdownCountdownSec;
    setShutdownCountdown(remaining);
    const timer = setInterval(() => {
      remaining -= 1;
      setShutdownCountdown(remaining);
      if (remaining <= 0) {
        clearInterval(timer);
        fetch("/api/version/shutdown", { method: "POST" }).catch(() => {});
        setIsDisconnected(true);
      }
    }, 1000);
  };

  const handleCancelUpdate = () => {
    setIsUpdating(false);
    setShutdownCountdown(0);
  };

  // Note: legacy updater poll removed. New flow: copy install cmd + shutdown server,
  // user runs the command manually in another terminal.


  return (
    <>
      <aside aria-label="Sidebar" className="flex w-72 flex-col lg-glass-strong lg-pane rounded-[28px] overflow-hidden transition-colors duration-300 h-full">
        {/* Traffic lights */}
        <div className="flex items-center gap-2 px-5 pt-4 pb-1.5">
          <div className="w-3 h-3 rounded-full bg-[#FF5F56]" />
          <div className="w-3 h-3 rounded-full bg-[#FFBD2E]" />
          <div className="w-3 h-3 rounded-full bg-[#27C93F]" />
        </div>

        {/* Logo */}
        <div className="px-5 py-3 flex flex-col gap-2">
          <Link href="/dashboard" className="flex items-center gap-3">
            <div className="flex items-center justify-center size-9 rounded-[12px] bg-gradient-to-br from-brand-500 to-brand-700 ring-1 ring-black/5 dark:ring-white/10">
              <span className="material-symbols-outlined text-white text-[20px]">hub</span>
            </div>
            <div className="flex flex-col">
              <h1 className="text-lg font-semibold tracking-tight text-text-main">
                {APP_CONFIG.name}
              </h1>
              <span className="text-xs text-text-muted">v{APP_CONFIG.version}</span>
            </div>
          </Link>
          {updateInfo && (
            <div className="flex flex-col gap-1.5 rounded p-1 -m-1">
              <span className="text-xs font-semibold text-green-700 dark:text-amber-500">
                ↑ New version available: v{updateInfo.latestVersion}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowUpdateModal(true)}
                  className="px-2 py-1 rounded bg-green-700 hover:bg-green-800 dark:bg-amber-500 dark:hover:bg-amber-600 dark:text-[#1a1a1a] text-[11px] font-semibold transition-colors cursor-pointer"
                >
                  Update now
                </button>
                <button
                  onClick={() => copy(INSTALL_CMD)}
                  title="Copy install command"
                  className="flex-1 text-left hover:opacity-80 transition-opacity cursor-pointer min-w-0"
                >
                  <code className="block text-[10px] text-green-700/80 dark:text-amber-400/70 font-mono truncate">
                    {copied ? "✓ copied!" : INSTALL_CMD}
                  </code>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Navigation */}
        <nav aria-label="Main navigation" className="flex-1 px-3 py-1 space-y-0.5 overflow-y-auto custom-scrollbar">
          {navItems.map((item) => (
            <Link
              key={item.href}
              href={item.href}

              aria-current={isActive(item.href) ? "page" : undefined}
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                isActive(item.href)
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "material-symbols-outlined text-[12px]",
                  isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                )}
              >
                {item.icon}
              </span>
              <span className="text-[13px] font-medium">{item.label}</span>
            </Link>
          ))}

          {/* System section */}
          <div className="pt-4 mt-2 space-y-0.5">
            <p className="px-3 text-[11px] font-semibold text-text-muted uppercase tracking-wider mb-1.5">
              System
            </p>

            {/* Media Providers accordion */}
            <button
              type="button"
              aria-expanded={mediaOpen}
              aria-controls="media-providers-subnav"
              onClick={() => setMediaOpen((v) => !v)}
              className={cn(
                "w-full lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                pathname.startsWith("/dashboard/media-providers")
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span className="material-symbols-outlined text-[12px]">perm_media</span>
              <span className="text-[13px] font-medium flex-1 text-left">Media Providers</span>
              <span className="material-symbols-outlined text-[10px] transition-transform" style={{ transform: mediaOpen ? "rotate(180deg)" : "rotate(0deg)" }}>
                expand_more
              </span>
            </button>
            {mediaOpen && (
              <div id="media-providers-subnav" className="pl-3">
                {MEDIA_PROVIDER_KINDS.filter((k) => VISIBLE_MEDIA_KINDS.includes(k.id)).map((kind) => (
                  <Link
                    key={kind.id}
                    href={`/dashboard/media-providers/${kind.id}`}
                    onClick={onClose}
                    className={cn(
                      "lg-nav-item flex items-center gap-2 px-3.5 py-1 rounded-full transition-all group",
                      pathname.startsWith(`/dashboard/media-providers/${kind.id}`)
                        ? "lg-nav-active text-text-main"
                        : "text-text-muted hover:text-text-main"
                    )}
                  >
                    <span className="material-symbols-outlined text-[11px]">{kind.icon}</span>
                    <span className="text-[13px]">{kind.label}</span>
                  </Link>
                ))}
                <Link
                  key={COMBINED_WEB_ITEM.id}
                  href={COMBINED_WEB_ITEM.href}
                  onClick={onClose}
                  className={cn(
                    "lg-nav-item flex items-center gap-2 px-3.5 py-1 rounded-full transition-all group",
                    pathname.startsWith(COMBINED_WEB_ITEM.href)
                      ? "lg-nav-active text-text-main"
                      : "text-text-muted hover:text-text-main"
                  )}
                >
                  <span className="material-symbols-outlined text-[11px]">{COMBINED_WEB_ITEM.icon}</span>
                  <span className="text-[13px]">{COMBINED_WEB_ITEM.label}</span>
                </Link>
              </div>
            )}

            {systemItems.map((item) => (
              <Link
                key={item.href}
                href={item.href}

                aria-current={isActive(item.href) ? "page" : undefined}
                onClick={onClose}
                className={cn(
                  "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                  isActive(item.href)
                    ? "lg-nav-active text-text-main"
                    : "text-text-muted hover:text-text-main"
                )}
              >
                <span
                  className={cn(
                    "material-symbols-outlined text-[12px]",
                    isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                  )}
                >
                  {item.icon}
                </span>
                <span className="text-[13px] font-medium">{item.label}</span>
              </Link>
            ))}

            {/* Debug items (inside System section, before Settings) */}
            {debugItems.map((item) => {
              const show = item.href !== "/dashboard/translator" || enableTranslator;
              return show ? (
                <Link
                  key={item.href}
                  href={item.href}

                  aria-current={isActive(item.href) ? "page" : undefined}
                  onClick={onClose}
                  className={cn(
                    "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                    isActive(item.href)
                      ? "lg-nav-active text-text-main"
                      : "text-text-muted hover:text-text-main"
                  )}
                >
                  <span
                    className={cn(
                      "material-symbols-outlined text-[12px]",
                      isActive(item.href) ? "fill-1" : "group-hover:text-primary transition-colors"
                    )}
                  >
                    {item.icon}
                  </span>
                  <span className="text-[13px] font-medium">{item.label}</span>
                </Link>
              ) : null;
            })}

            {/* Remote */}
            <a
              href="https://9remote.cc"
              target="_blank"
              rel="noreferrer"
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-3 px-3 py-1.5 rounded-full transition-all group w-full",
                "text-text-muted hover:text-text-main"
              )}
            >
              <span className="material-symbols-outlined text-[12px] group-hover:text-primary transition-colors">
                computer
              </span>
              <span className="text-[13px] font-medium">9Remote</span>
              <span className="ml-auto text-[10px] font-semibold px-1.5 py-0.5 rounded-[3px] bg-orange-500/15 text-orange-700 dark:text-orange-300">
                HOT
              </span>
            </a>

            {/* 9English */}
            <a
              href="https://9english.net/"
              target="_blank"
              rel="noreferrer"
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-3 px-3 py-1.5 rounded-full transition-all group w-full",
                "text-text-muted hover:text-text-main"
              )}
            >
              <span className="material-symbols-outlined text-[12px] group-hover:text-primary transition-colors">
                translate
              </span>
              <span className="text-[13px] font-medium">9English</span>
            </a>

            {/* Settings */}
            <Link
              href="/dashboard/profile"
              aria-current={isActive("/dashboard/profile") ? "page" : undefined}
              onClick={onClose}
              className={cn(
                "lg-nav-item flex items-center gap-2.5 px-3 py-1 rounded-full transition-all group",
                isActive("/dashboard/profile")
                  ? "lg-nav-active text-text-main"
                  : "text-text-muted hover:text-text-main"
              )}
            >
              <span
                className={cn(
                  "material-symbols-outlined text-[12px]",
                  isActive("/dashboard/profile") ? "fill-1" : "group-hover:text-primary transition-colors"
                )}
              >
                settings
              </span>
              <span className="text-[13px] font-medium">Settings</span>
            </Link>
          </div>
        </nav>

      </aside>


      {/* Update Confirmation Modal */}
      <ConfirmModal
        isOpen={showUpdateModal}
        onClose={() => setShowUpdateModal(false)}
        onConfirm={handleUpdate}
        title="Update 9Router"
        message={isUpdating ? "Updating in background... Please wait ~1 to 3 minutes. The page will reload automatically when done." : "This will automatically pull the latest master branch and rebuild the Docker container in the background. Are you sure?"}
        confirmText={isUpdating ? "Updating..." : "Start Update"}
        cancelText={isUpdating ? "" : "Cancel"}
        variant="primary"
        loading={isUpdating}
      />

      {/* Disconnected / Updating / Error Overlay — portal avoids clipping by the mobile transform */}
      {(isDisconnected || isUpdating || updateError) && typeof document !== "undefined" && createPortal(
        <div
          role="alertdialog"
          aria-modal="true"
          aria-label="Server status"
          className="fixed inset-0 z-[100] flex items-center justify-center lg-scrim p-6"
        >
          {updateError ? (
            <div className="w-full max-w-md rounded-2xl bg-surface border border-red-500/40 p-6 text-text-main shadow-2xl animate-in fade-in zoom-in-95 duration-200 text-center">
              <div className="flex items-center justify-center size-14 rounded-full bg-red-500/20 text-red-500 mx-auto mb-4">
                <span className="material-symbols-outlined text-[32px]">warning</span>
              </div>
              <h2 className="text-lg font-semibold mb-2 text-red-500">Pembaruan Gagal</h2>
              <p className="text-sm text-text-muted mb-6 whitespace-pre-wrap">{updateError}</p>
              <Button variant="secondary" onClick={() => setUpdateError(null)}>
                Tutup
              </Button>
            </div>
          ) : isUpdating ? (
            <div className="w-full max-w-md rounded-2xl bg-surface border border-border p-6 text-text-main shadow-2xl animate-in fade-in zoom-in-95 duration-200 text-center">
              <div className="flex items-center justify-center size-14 rounded-full bg-primary/20 text-primary mx-auto mb-4 animate-spin">
                <span className="material-symbols-outlined text-[32px]">sync</span>
              </div>
              <h2 className="text-lg font-semibold mb-2">Updating 9Router{updateInfo?.latestVersion ? ` to v${updateInfo.latestVersion}` : ""}</h2>
              <p className="text-sm text-text-muted mb-4">
                {updateStatusText || "Memperbarui codebase dan membangun container Docker di latar belakang. Mohon tunggu ~1 hingga 3 menit."}
              </p>
              <div className="w-full bg-border/40 rounded-full h-1.5 overflow-hidden mb-3">
                <div className="bg-primary h-full animate-pulse w-3/4 rounded-full"></div>
              </div>
              <p className="text-xs text-text-muted">
                Halaman akan otomatis dimuat ulang begitu pembaruan selesai.
              </p>
            </div>
          ) : (
            <div className="text-center p-8">
              <div className="flex items-center justify-center size-16 rounded-full bg-red-500/20 text-red-500 mx-auto mb-4">
                <span aria-hidden="true" className="material-symbols-outlined text-[32px]">power_off</span>
              </div>
              <h2 className="text-xl font-semibold text-text-main mb-2">Server Disconnected</h2>
              <p className="text-text-muted mb-6">The proxy server has been stopped.</p>
              <Button variant="secondary" onClick={() => globalThis.location.reload()}>
                Reload Page
              </Button>
            </div>
          )}
        </div>,
        document.body
      )}
    </>
  );
}

Sidebar.propTypes = {
  onClose: PropTypes.func,
};

function ManualUpdatePanel({ latestVersion, installCmd, copied, onCopyAndShutdown, onCancel, countdown, isDisconnected }) {
  const isCountingDown = countdown > 0;
  return (
    <div className="w-full max-w-lg rounded-[28px] lg-glass-strong border border-border p-6 text-text-main">
      <div className="flex items-center gap-3 mb-4">
        <div className="flex items-center justify-center size-11 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-400">
          <span aria-hidden="true" className="material-symbols-outlined text-[24px]">content_copy</span>
        </div>
        <div>
          <h2 className="text-lg font-semibold">Update 9Router{latestVersion ? ` to v${latestVersion}` : ""}</h2>
          <p className="text-xs text-text-muted">
            {isDisconnected
              ? "Server stopped. Paste the command into a terminal to install."
              : isCountingDown
                ? `Command copied. Server will stop in ${countdown}s...`
                : "Click the button below to copy the install command and shutdown."}
          </p>
        </div>
      </div>

      <p className="text-sm text-text-main mb-2">Install command:</p>
      <div className="w-full px-3 py-2 rounded-[12px] lg-inset mb-4">
        <code className="text-xs font-mono text-amber-700 dark:text-amber-400 break-all">{installCmd}</code>
      </div>

      <ol className="text-xs text-text-muted space-y-1 list-decimal list-inside mb-4">
        <li>Click <strong>Copy & Shutdown</strong> below.</li>
        <li>Paste the command into your terminal and press Enter.</li>
        <li>Run <code className="px-1 rounded bg-surface-2 text-green-700 dark:text-green-400">9router</code> again after install.</li>
      </ol>

      {isDisconnected ? (
        <Button variant="secondary" fullWidth onClick={() => globalThis.location.reload()}>
          Reload Page
        </Button>
      ) : (
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={isCountingDown}>
            Cancel
          </Button>
          <Button variant="primary" fullWidth onClick={onCopyAndShutdown} disabled={isCountingDown}>
            {copied ? "✓ Copied — shutting down..." : isCountingDown ? `Shutting down in ${countdown}s` : "Copy & Shutdown"}
          </Button>
        </div>
      )}
    </div>
  );
}

ManualUpdatePanel.propTypes = {
  latestVersion: PropTypes.string,
  installCmd: PropTypes.string.isRequired,
  copied: PropTypes.bool,
  onCopyAndShutdown: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired,
  countdown: PropTypes.number,
  isDisconnected: PropTypes.bool,
};
