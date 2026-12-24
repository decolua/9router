"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import Button from "./Button";
import { ConfirmModal } from "./Modal";
import { BRAND } from "@/shared/constants/brand";

const ACTIVE_STATUSES = new Set([
  "updating",
  "syncing",
  "resolving",
  "verifying",
  "pushing",
  "deploying",
  "building",
]);

const STEP_LABELS = {
  queued: "Antrean",
  sync: "Sync Upstream",
  merge: "Merge Fork",
  ai_resolve: "AI Auto-Resolve (premium)",
  verify_build: "Verifikasi Build Staging",
  push_fork: "Push ke Fork GitHub",
  pull_prod: "Pull dari Fork ke VPS",
  build: "Build Docker Produksi",
  done: "Selesai",
};

const POLL_INTERVAL_MS = 2500;
const POLL_TIMEOUT_MS = 12 * 60 * 1000; // 12 minutes for AI resolve + clean Docker build

/**
 * Shared auto-update state machine for Opsi D (Staging Sync -> AI Auto-Resolve -> Fork Push -> VPS Pull & Build).
 * Isolated into its own module to minimize merge conflict surface in upstream HeaderMenu.js and Sidebar.js.
 */
export function useAutoUpdate() {
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateStatusText, setUpdateStatusText] = useState("");
  const [updateStep, setUpdateStep] = useState("");
  const [updateError, setUpdateError] = useState(null);
  const pollTimerRef = useRef(null);
  const triggerTimestampRef = useRef(0);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const startPolling = useCallback((startTime = Date.now()) => {
    stopPolling();
    pollTimerRef.current = setInterval(async () => {
      try {
        const res = await fetch("/api/auto-update", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          // Ignore stale terminal statuses written before this update trigger
          const isStale =
            triggerTimestampRef.current > 0 &&
            data.timestamp &&
            data.timestamp < triggerTimestampRef.current - 5000;

          if (!isStale) {
            if (ACTIVE_STATUSES.has(data.status)) {
              setUpdateStatusText(data.message || "Sedang memproses pembaruan...");
              setUpdateStep(data.details?.step || data.status || "");
            } else if (data.status === "conflict" || data.status === "error") {
              stopPolling();
              setIsUpdating(false);
              setUpdateStep("");
              setUpdateError(data.message || "Pembaruan gagal dijalankan.");
            } else if (data.status === "success") {
              stopPolling();
              setUpdateStep("done");
              setUpdateStatusText(data.message || "Pembaruan selesai! Memuat ulang...");
              setTimeout(() => globalThis.location.reload(), 2000);
            }
          }
        }
      } catch {
        // Container may restart briefly during docker compose up; keep polling until it returns
      }

      if (Date.now() - startTime > POLL_TIMEOUT_MS) {
        stopPolling();
        setIsUpdating(false);
        setUpdateStep("");
        setUpdateError("Batas waktu update (12 menit) terlampaui. Periksa log 9router-updater di VPS.");
      }
    }, POLL_INTERVAL_MS);
  }, [stopPolling]);

  // Resume live progress banner if user refreshes browser while an update is already running
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auto-update", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (ACTIVE_STATUSES.has(data.status)) {
          setIsUpdating(true);
          setUpdateStatusText(data.message || "Pembaruan sedang berjalan di latar belakang...");
          setUpdateStep(data.details?.step || data.status || "");
          startPolling(data.timestamp || Date.now());
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [startPolling, stopPolling]);

  const triggerUpdate = useCallback(async () => {
    if (isUpdating) return;
    setIsUpdating(true);
    setUpdateError(null);
    setUpdateStep("queued");
    setUpdateStatusText("Memulai alur Opsi D: sinkronisasi upstream & fork di staging...");
    triggerTimestampRef.current = Date.now();

    try {
      const res = await fetch("/api/auto-update", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        setIsUpdating(false);
        setUpdateStep("");
        setUpdateError(data.message || data.error || `Gagal memicu webhook update (HTTP ${res.status}).`);
        return;
      }
      startPolling(triggerTimestampRef.current);
    } catch (e) {
      setIsUpdating(false);
      setUpdateStep("");
      setUpdateError("Gagal menghubungi server update: " + e.message);
    }
  }, [isUpdating, startPolling]);

  const clearError = useCallback(() => {
    setUpdateError(null);
    setUpdateStatusText("");
    setUpdateStep("");
  }, []);

  return {
    isUpdating,
    updateStatusText,
    updateStep,
    updateStepLabel: STEP_LABELS[updateStep] || updateStep,
    updateError,
    triggerUpdate,
    clearError,
  };
}

export function AutoUpdateConfirmModal({ isOpen, onClose, latestVersion, updater }) {
  const localUpdater = useAutoUpdate();
  const state = updater || localUpdater;

  const handleClose = () => {
    if (!state.isUpdating) {
      state.clearError();
      onClose();
    }
  };

  const handleConfirm = async () => {
    if (state.isUpdating) return;
    if (state.updateError) {
      state.clearError();
      onClose();
      return;
    }
    if (updater) {
      onClose();
    }
    await state.triggerUpdate();
  };

  return (
    <ConfirmModal
      isOpen={isOpen}
      onClose={handleClose}
      onConfirm={handleConfirm}
      title={state.updateError ? "Pembaruan Gagal" : `Update ${BRAND.name}${latestVersion ? ` ke v${latestVersion}` : ""}`}
      message={
        state.updateError
          ? state.updateError
          : state.isUpdating
            ? `${state.updateStepLabel ? `[${state.updateStepLabel}] ` : ""}${state.updateStatusText || "Memperbarui fork & container Docker di latar belakang..."}`
            : "Sistem akan melakukan sinkronisasi upstream di staging (dengan AI Auto-Resolve model 'premium' + verifikasi build jika ada konflik), push ke vnot-programming/9router, lalu pull & rebuild container VPS. Lanjutkan?"
      }
      confirmText={state.updateError ? "Tutup" : state.isUpdating ? "Memproses..." : "Mulai Update"}
      cancelText={state.isUpdating || state.updateError ? "" : "Batal"}
      variant={state.updateError ? "danger" : "primary"}
      loading={state.isUpdating}
    />
  );
}

AutoUpdateConfirmModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  latestVersion: PropTypes.string,
  updater: PropTypes.object,
};

export function AutoUpdateOverlay({ updater, latestVersion, isDisconnected }) {
  const showOverlay = isDisconnected || updater.isUpdating || Boolean(updater.updateError);
  if (!showOverlay || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label="Status Pembaruan Server"
      className="fixed inset-0 z-[100] flex items-center justify-center lg-scrim p-6"
    >
      {updater.updateError ? (
        <div className="w-full max-w-md rounded-2xl bg-surface border border-red-500/40 p-6 text-text-main shadow-2xl animate-in fade-in zoom-in-95 duration-200 text-center">
          <div className="flex items-center justify-center size-14 rounded-full bg-red-500/15 text-red-500 mx-auto mb-4">
            <span aria-hidden="true" className="material-symbols-outlined text-[32px]">warning</span>
          </div>
          <h2 className="text-lg font-semibold mb-2 text-red-500">Pembaruan Gagal</h2>
          <p className="text-sm text-text-muted mb-6 whitespace-pre-wrap break-words text-left max-h-56 overflow-y-auto">
            {updater.updateError}
          </p>
          <Button variant="secondary" onClick={updater.clearError}>
            Tutup
          </Button>
        </div>
      ) : updater.isUpdating ? (
        <div className="w-full max-w-md rounded-2xl bg-surface border border-border p-6 text-text-main shadow-2xl animate-in fade-in zoom-in-95 duration-200 text-center">
          <div className="flex items-center justify-center size-14 rounded-full bg-primary/15 text-primary mx-auto mb-4 animate-spin">
            <span aria-hidden="true" className="material-symbols-outlined text-[32px]">sync</span>
          </div>
          <h2 className="text-lg font-semibold mb-1">
            Updating {BRAND.name}{latestVersion ? ` to v${latestVersion}` : ""}
          </h2>
          {updater.updateStepLabel && (
            <span className="inline-block text-[11px] font-semibold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-primary/15 text-primary mb-3">
              {updater.updateStepLabel}
            </span>
          )}
          <p className="text-sm text-text-muted mb-4">
            {updater.updateStatusText || "Memproses pembaruan Opsi D di latar belakang. Mohon tunggu ~2 hingga 6 menit."}
          </p>
          <div className="w-full bg-border/40 rounded-full h-1.5 overflow-hidden mb-3">
            <div className="bg-primary h-full animate-pulse w-3/4 rounded-full" />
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
  );
}

AutoUpdateOverlay.propTypes = {
  updater: PropTypes.object.isRequired,
  latestVersion: PropTypes.string,
  isDisconnected: PropTypes.bool,
};
