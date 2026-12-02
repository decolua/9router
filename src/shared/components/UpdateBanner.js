"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import PropTypes from "prop-types";
import Button from "./Button";
import { ConfirmModal } from "./Modal";
import ManualUpdatePanel from "./ManualUpdatePanel";
import { GITHUB_CONFIG, UPDATER_CONFIG } from "@/shared/constants/config";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useSessionStore } from "@/store/sessionStore";

// updateCheck reads the changelog heading verbatim, so the tag already rides
// along ("v0.5.165", or "git-abc1234" when there is no release yet). A caller
// that prints `v${latestVersion}` by hand ends up with "vv0.5.165" - one
// leading "v", exactly once.
function formatVersion(version) {
  if (typeof version !== "string" || !version) return "";
  // Upstream headings can be a bare date ("# 2026-11-24") for a section that has
  // no release tag yet. Slapping a "v" on that prints "v2026-11-24", which reads
  // as a version number; a date stays a date.
  if (/^\d{4}-\d{2}-\d{2}$/.test(version)) return version;
  // npm's `version` field cannot hold a dashed tag, so a dated release ships as
  // "27.11.2026" there. Print the tag form the changelog uses: v27-11-2026.
  const dotted = version.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (dotted) return `v${dotted[1]}-${dotted[2]}-${dotted[3]}`;
  return version.startsWith("v") ? version : `v${version}`;
}

// Ten minutes between checks: fast enough that a release shows up while the tab is
// open, slow enough that GitHub is not polled on every navigation.
const POLL_MS = 600000;
const DISMISSED_KEY = "9router:dismissedUpdate";

function readDismissed() {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) || "";
  } catch {
    return "";
  }
}

/**
 * Version tag. Neo-brutalist chip: paper fill, hard ink border, no radius to
 * speak of, so it reads as a stamped label stuck onto the masthead strip.
 */
function VersionChip({ children }) {
  return (
    <span className="rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-1.5 py-0.5 font-mono text-[10px] font-black uppercase leading-none tracking-[0.1em] text-text-main">
      {children}
    </span>
  );
}

VersionChip.propTypes = {
  children: PropTypes.node,
};

/**
 * The one place update status lives: every install that sits behind the
 * repository is told about it here, on the dashboard itself.
 *
 * Sidebar used to carry a second copy of this (a text line, an "Update now"
 * button and the install command). Two copies drifted apart, and the sidebar one
 * appeared without any motion on route changes, so the flow lives here alone:
 * status line, copy command, the manual update panel, and dismissal. Nothing is
 * duplicated between the two surfaces.
 *
 * Driven by /api/version, which reports an update either from git (a checkout
 * that is N commits behind) or from the changelog (a newer release exists), so
 * a deploy without git history is still told to update.
 *
 * The card is a paper block in the same language as every other panel: ink
 * border, 3px radius, and a hard offset shadow that pushes it off the page
 * instead of a soft elevation. The accent only ever appears as fill on the
 * masthead strip, the icon square and the note pips, so the banner reads as
 * part of the dashboard rather than a tinted alert strip. The earlier amber
 * band (bg-amber-500/10) had no theme token behind it, and an inverted ink
 * plate broke the paper language of the rest of the shell.
 */
export default function UpdateBanner({ pollMs = POLL_MS }) {
  // Re-keyed per route below, so the banner briefly exits and re-enters on
  // navigation instead of sitting frozen while the page swaps beneath it.
  const pathname = usePathname();
  // The sidebar already resolves the session once for the whole shell; reading it
  // here instead of fetching /api/auth/status again removes both the duplicate
  // request and the window in which `isApiKeyUser` is still false for a key
  // session -- during which the version poll ran and the banner flashed.
  const sessionRole = useSessionStore((state) => state.role);
  const sessionLoaded = useSessionStore((state) => state.loaded);
  const sessionReady = sessionLoaded === true;
  const isApiKeyUser = sessionReady && sessionRole === "apikey";

  const [info, setInfo] = useState(null);
  const [dismissed, setDismissed] = useState("");
  const [showConfirm, setShowConfirm] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [closing, setClosing] = useState(false);
  const [shutdownCountdown, setShutdownCountdown] = useState(0);
  const { copied, copy } = useCopyToClipboard(2000);

  useEffect(() => {
    setDismissed(readDismissed());
  }, []);

  // Update notices are an administrator surface: a key-signed session skips it
  // instead of firing a request it may not read (same rule as Sidebar). Waiting
  // on `sessionReady` is what removes the flash -- before the role was known the
  // poll ran, the response landed, and the banner painted for a key session
  // until the separate status fetch caught up.
  useEffect(() => {
    if (!sessionReady || isApiKeyUser) return undefined;

    let alive = true;
    const check = async () => {
      try {
        const res = await fetch("/api/version", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (alive && data?.hasUpdate) setInfo(data);
      } catch {
        // Offline or blocked: leave the last answer on screen.
      }
    };

    check();
    const id = setInterval(check, pollMs);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [pollMs, sessionReady, isApiKeyUser]);

  // Shutdown countdown is owned here now that the panel lives here: copy the
  // command, wait out the countdown, then stop the server so the operator can
  // paste it into a terminal.
  useEffect(() => {
    if (shutdownCountdown <= 0) return undefined;
    const id = setTimeout(() => {
      fetch("/api/version/shutdown", { method: "POST" }).catch(() => {});
      setShutdownCountdown(0);
      setIsDisconnected(true);
    }, 1000);
    return () => clearTimeout(id);
  }, [shutdownCountdown]);

  const installCmd = info?.installCmd || UPDATER_CONFIG.installCmdLatest;

  const handleCopyAndShutdown = () => {
    navigator.clipboard?.writeText(installCmd).catch(() => { /* clipboard blocked */ });
    copy(installCmd);
    setShutdownCountdown(UPDATER_CONFIG.shutdownCountdownSec);
  };

  const handleCancel = () => {
    setIsUpdating(false);
    setShutdownCountdown(0);
  };

  if (isApiKeyUser) return null;

  // A newer release than the one dismissed re-opens the banner; the same one stays
  // closed for this browser.
  const identity = info?.latestVersion || "";
  const visible = Boolean(info) && Boolean(identity) && dismissed !== identity;
  const latestVersion = formatVersion(info?.latestVersion);

  const handleDismiss = () => {
    // Animate out first: without this the dismiss is an instant pop
    // and the content below jumps up with no transition.
    setClosing(true);
    setTimeout(() => {
      try {
        window.localStorage.setItem(DISMISSED_KEY, identity);
      } catch {
        // Storage blocked: the banner simply comes back after a reload.
      }
      setDismissed(identity);
      setClosing(false);
    }, 200);
  };

  // Keep the update flow reachable even after dismissal: the banner itself can be
  // dismissed, the manual update panel cannot be left without an exit.
  if (!info) return null;

  return (
    <>
      {visible && (
        // In-flow, not fixed: this sits above the content inside the layout, so
        // scrolling the page moves it like any other block instead of sticking.
        <div
          key={pathname}
          className={`w-full mb-4 ${closing ? "pointer-events-none -translate-y-2 opacity-0 transition-all duration-200 ease-in" : "slide-in-top"}`}
        >
          <div className="overflow-hidden rounded-[3px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] shadow-[6px_6px_0_var(--neo-ink)]">
            {/* Masthead: a printed strip across the top of the block. Accent
                fill, ink type, and the dismiss sits in its own bordered square
                so it reads as a control instead of a floating glyph. */}
            <div className="flex items-center gap-2 border-b-2 border-text-main bg-[var(--md-warning-container)] px-3 py-2 sm:px-4">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-[2px] border-2 border-text-main bg-text-main text-[var(--md-warning-container)]">
                <span className="material-symbols-outlined text-[16px] leading-none">upgrade</span>
              </span>
              <p className="font-mono text-[10px] font-black uppercase leading-none tracking-[0.18em] text-text-main">
                Update available
              </p>
              {latestVersion && <VersionChip>{latestVersion}</VersionChip>}
              <button
                type="button"
                onClick={handleDismiss}
                className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] text-text-main transition-colors hover:bg-text-main hover:text-[var(--md-surface-container-lowest)]"
                title="Close"
                aria-label="Dismiss update notice"
              >
                <span className="material-symbols-outlined text-[15px] leading-none">close</span>
              </button>
            </div>

            <div className="px-3 py-3 sm:px-4">
              <p className="text-[12.5px] font-semibold leading-snug text-[var(--md-on-surface-variant)]">
                {summaryFor(info)}
              </p>

              {/* Release notes as accent pips: the dashes keep the list inside
                  the same block instead of giving it a box of its own. */}
              {Array.isArray(info.releaseNotes) && info.releaseNotes.length > 0 && (
                <ul className="mt-2.5 grid gap-x-5 gap-y-1.5 text-[12.5px] leading-snug text-[var(--md-on-surface-variant)] sm:grid-cols-2">
                  {info.releaseNotes.slice(0, 4).map((note) => (
                    <li key={note} className="flex gap-2">
                      <span aria-hidden="true" className="mt-[6px] size-1.5 shrink-0 border border-text-main bg-[var(--md-warning-container)]" />
                      <span className="min-w-0 break-words">{note}</span>
                    </li>
                  ))}
                </ul>
              )}

              {/* Actions. Heights are pinned to the button (h-9) so the GitHub
                  link and the command chip sit on one line instead of stepping. */}
              <div className="mt-3 flex flex-col gap-2 border-t-2 border-dashed border-[var(--md-on-surface-variant)]/25 pt-3 sm:flex-row sm:items-center">
                <Button
                  variant="primary"
                  fullWidth
                  className="rounded-[2px] sm:w-auto"
                  onClick={() => setShowConfirm(true)}
                >
                  Update now
                </Button>
                <a
                  href={GITHUB_CONFIG.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-3 text-sm font-semibold text-text-main transition-colors hover:bg-[#fff1bf]"
                >
                  <span className="material-symbols-outlined text-[16px]">launch</span>
                  GitHub
                </a>
                <code
                  title={installCmd}
                  className="hidden h-9 min-w-0 flex-1 select-all items-center overflow-hidden whitespace-nowrap rounded-[2px] border-2 border-text-main bg-[#f4f1e8] px-2.5 font-mono text-[11px] font-bold text-[var(--md-on-surface-variant)] sm:flex"
                >
                  <span className="truncate">{installCmd}</span>
                </code>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={showConfirm}
        onClose={() => setShowConfirm(false)}
        onConfirm={() => {
          setShowConfirm(false);
          setIsUpdating(true);
        }}
        title="Update 9Router"
        message={`Update 9Router to ${formatVersion(info.latestVersion)}? The install command is copied and the server shuts down so you can run it in a terminal.`}
        confirmText="Update"
        cancelText="Cancel"
        variant="primary"
      />

      {(isDisconnected || isUpdating) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(25,24,23,0.42)] p-6 fade-in">
          {isUpdating ? (
            <ManualUpdatePanel
              latestVersion={info.latestVersion}
              installCmd={installCmd}
              copied={copied}
              onCopyAndShutdown={handleCopyAndShutdown}
              onCancel={handleCancel}
              countdown={shutdownCountdown}
              isDisconnected={isDisconnected}
            />
          ) : (
            <div className="w-full max-w-sm overflow-hidden rounded-[3px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] shadow-[8px_8px_0_var(--neo-ink)]">
              <div className="flex items-center gap-2 border-b-2 border-text-main bg-[var(--md-primary)] px-3 py-2">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-[2px] border-2 border-text-main bg-text-main text-[var(--md-primary)]">
                  <span className="material-symbols-outlined text-[16px] leading-none">power_settings_new</span>
                </span>
                <p className="font-mono text-[10px] font-black uppercase leading-none tracking-[0.18em] text-text-main">
                  Connection lost
                </p>
              </div>
              <div className="px-4 py-4">
                <h2 className="text-lg font-black leading-tight text-text-main">Server disconnected</h2>
                <p className="mt-1.5 text-[12.5px] font-semibold leading-snug text-[var(--md-on-surface-variant)]">
                  The proxy process has stopped, so nothing can reach the API until it runs again.
                </p>
                <Button
                  variant="primary"
                  fullWidth
                  className="mt-3.5 rounded-[2px]"
                  onClick={() => globalThis.location.reload()}
                >
                  Reload page
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** One line describing how far behind this install is. */
function summaryFor(info) {
  const behind = Number.isFinite(info.behindBy) ? info.behindBy : null;
  if (behind !== null && behind > 0) {
    return `This install is ${behind} commit${behind > 1 ? "s" : ""} behind master.`;
  }
  if (info.currentRelease) {
    return "Your install differs from the published release. Pull it to stay in sync.";
  }
  return `${info.latestVersion} is published on the repository.`;
}

UpdateBanner.propTypes = {
  pollMs: PropTypes.number,
};
