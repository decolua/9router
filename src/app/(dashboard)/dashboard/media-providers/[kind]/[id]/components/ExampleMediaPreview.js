"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";

const PENDING_VIDEO_STATUSES = new Set([
  "pending",
  "queued",
  "processing",
  "running",
  "in_progress",
  "submitted",
]);

const VIDEO_POLL_INTERVAL_MS = 5000;
const VIDEO_POLL_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Stamps subtle "example" text watermark onto a same-origin image Blob/Data URL via HTML5 Canvas.
 * Returns a new Blob URL (caller revokes on cleanup) or null if canvas export is blocked by CORS.
 */
async function stampExampleWatermark(srcUrl, text = "example") {
  if (!srcUrl || typeof document === "undefined") return null;
  // Only attempt canvas pixel read on same-origin Blob/Data URLs to avoid tainted-canvas errors
  if (!srcUrl.startsWith("blob:") && !srcUrl.startsWith("data:")) return null;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(null); return; }

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) { resolve(null); return; }

        ctx.drawImage(img, 0, 0, w, h);

        const fontSize = Math.max(16, Math.round(Math.min(w, h) * 0.036));
        const padX = Math.round(fontSize * 0.65);
        const padY = Math.round(fontSize * 0.38);
        const margin = Math.max(12, Math.round(Math.min(w, h) * 0.025));

        ctx.font = `600 ${fontSize}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
        const metrics = ctx.measureText(text);
        const boxW = Math.ceil(metrics.width + padX * 2);
        const boxH = Math.ceil(fontSize + padY * 2);
        const x = w - boxW - margin;
        const y = h - boxH - margin;

        // Soft semi-transparent pill backing (Circadian-safe non-pure tones)
        ctx.fillStyle = "rgba(18, 20, 24, 0.58)";
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, boxW, boxH, Math.round(boxH * 0.35));
        } else {
          ctx.rect(x, y, boxW, boxH);
        }
        ctx.fill();

        ctx.fillStyle = "rgba(242, 244, 248, 0.92)";
        ctx.textBaseline = "middle";
        ctx.fillText(text, x + padX, y + boxH / 2 + 1);

        canvas.toBlob((blob) => {
          if (!blob) { resolve(null); return; }
          resolve(URL.createObjectURL(blob));
        }, "image/png");
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = srcUrl;
  });
}

/**
 * Auto-polling hook for async video generation jobs inside GenericExampleCard.
 */
export function useVideoAutoPoll() {
  const [polling, setPolling] = useState(false);
  const [pollStatus, setPollStatus] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const timerRef = useRef(null);
  const tickRef = useRef(null);
  const abortRef = useRef(null);

  const stopPolling = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    if (abortRef.current) { try { abortRef.current.abort(); } catch {} abortRef.current = null; }
    setPolling(false);
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const isPendingVideoJob = useCallback((data) => {
    if (!data || typeof data !== "object") return false;
    const hasUrl = Boolean(data?.video?.url || data?.data?.[0]?.url);
    if (hasUrl) return false;
    const jobId = data.request_id || data.id;
    const st = String(data.status || data.task_status || "").toLowerCase();
    return Boolean(jobId) && (!st || PENDING_VIDEO_STATUSES.has(st));
  }, []);

  const startPolling = useCallback(({ jobId, providerId, apiKey, connectionId, startTime, onUpdate, onComplete, onError }) => {
    stopPolling();
    setPolling(true);
    setPollStatus("PENDING");
    setElapsedSec(Math.max(0, Math.floor((Date.now() - startTime) / 1000)));

    tickRef.current = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startTime) / 1000)));
    }, 1000);

    const pollOnce = async () => {
      if (Date.now() - startTime > VIDEO_POLL_TIMEOUT_MS) {
        stopPolling();
        onError?.("Video render polling timed out after 10 minutes. Job ID: " + jobId);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const headers = { Accept: "application/json" };
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
        if (connectionId) headers["x-connection-id"] = connectionId;

        const qs = providerId ? `?provider=${encodeURIComponent(providerId)}` : "";
        const res = await fetch(`/api/v1/videos/${encodeURIComponent(jobId)}${qs}`, {
          method: "GET",
          headers,
          cache: "no-store",
          signal: controller.signal,
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          stopPolling();
          onError?.(data?.error?.message || data?.error || `Poll failed (HTTP ${res.status})`);
          return;
        }

        const st = String(data.status || data.task_status || "").toLowerCase();
        setPollStatus(String(data.task_status || data.status || "PROCESSING").toUpperCase());
        onUpdate?.({ data, latencyMs: Date.now() - startTime });

        const hasUrl = Boolean(data?.video?.url || data?.data?.[0]?.url);
        if (hasUrl || st === "completed" || st === "succeeded") {
          stopPolling();
          onComplete?.({ data, latencyMs: Date.now() - startTime });
          return;
        }
        if (st === "failed" || st === "canceled" || st === "error") {
          stopPolling();
          onError?.(data?.error?.message || data?.error || "Video generation failed upstream.");
        }
      } catch (err) {
        if (err?.name === "AbortError") return;
        // Keep polling on transient network blips
      }
    };

    timerRef.current = setInterval(pollOnce, VIDEO_POLL_INTERVAL_MS);
    // Fire first poll quickly after 3s
    setTimeout(() => {
      if (timerRef.current) pollOnce();
    }, 3000);
  }, [stopPolling]);

  return {
    polling,
    pollStatus,
    elapsedSec,
    isPendingVideoJob,
    startPolling,
    stopPolling,
  };
}

/**
 * Compact thumbnail preview with "example" watermark + native full-size lightbox popup for Image & Video.
 */
export function ExampleMediaPreview({ kind, imageUrl, videoUrl, applyExampleWatermark = true, polling = false, pollStatus = "", elapsedSec = 0, onStopPolling }) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [fitMode, setFitMode] = useState("actual"); // "actual" (native resolution) | "fit"
  const [dims, setDims] = useState(null); // { w, h }
  const [stampedUrl, setStampedUrl] = useState("");
  const [isStampedInPixels, setIsStampedInPixels] = useState(false);

  // Stamp "example" directly onto Blob/Data image when watermark is enabled
  useEffect(() => {
    let active = true;
    let createdUrl = "";

    if (kind !== "image" || !imageUrl || !applyExampleWatermark) {
      setStampedUrl("");
      setIsStampedInPixels(false);
      return;
    }

    stampExampleWatermark(imageUrl, "example").then((outUrl) => {
      if (!active) {
        if (outUrl) { try { URL.revokeObjectURL(outUrl); } catch {} }
        return;
      }
      if (outUrl) {
        createdUrl = outUrl;
        setStampedUrl(outUrl);
        setIsStampedInPixels(true);
      } else {
        setStampedUrl("");
        setIsStampedInPixels(false);
      }
    });

    return () => {
      active = false;
      if (createdUrl) { try { URL.revokeObjectURL(createdUrl); } catch {} }
    };
  }, [kind, imageUrl, applyExampleWatermark]);

  // Reset dimensions when media changes
  useEffect(() => {
    setDims(null);
  }, [imageUrl, videoUrl]);

  // Close lightbox on Escape key
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") setLightboxOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [lightboxOpen]);

  const effectiveImageUrl = stampedUrl || imageUrl;
  const showCssWatermark = applyExampleWatermark && (kind === "video" || !isStampedInPixels);

  return (
    <>
      {/* Live Auto-Polling Banner for Async Video */}
      {kind === "video" && polling && (
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-sidebar border border-border">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-[18px] text-primary shrink-0"
              style={{ animation: "spin 1.2s linear infinite" }}
            >
              progress_activity
            </span>
            <div className="min-w-0">
              <p className="text-xs font-medium text-text-main truncate">
                Rendering video di server upstream...
              </p>
              <p className="text-[11px] text-text-muted">
                Status: <span className="font-mono font-semibold text-primary">{pollStatus || "PENDING"}</span> · {elapsedSec}s (auto-polling tiap 5 detik)
              </p>
            </div>
          </div>
          {onStopPolling && (
            <button
              type="button"
              onClick={onStopPolling}
              className="px-2.5 py-1 rounded-lg border border-border text-xs text-text-muted hover:text-red-500 hover:border-red-500/40 transition-colors cursor-pointer"
            >
              Stop Poll
            </button>
          )}
        </div>
      )}

      {/* Compact Image Preview Card */}
      {kind === "image" && effectiveImageUrl && (
        <div className="mb-2.5 inline-flex flex-col gap-2 p-2.5 rounded-xl bg-sidebar border border-border max-w-full">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-medium text-text-muted flex items-center gap-1.5">
              <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-primary">image</span>
              {dims ? `${dims.w} × ${dims.h} px` : "Preview"}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { setFitMode("actual"); setLightboxOpen(true); }}
                title="Perbesar ukuran asli"
                className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">zoom_in</span>
                Full Size
              </button>
              <a
                href={effectiveImageUrl}
                download="example-image.png"
                className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">download</span>
                Download
              </a>
            </div>
          </div>

          <button
            type="button"
            onClick={() => { setFitMode("actual"); setLightboxOpen(true); }}
            title="Klik untuk membuka ukuran gambar asli"
            className="group relative inline-block overflow-hidden rounded-lg border border-border bg-surface cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-primary/60"
          >
            <img
              src={effectiveImageUrl}
              alt="Generated example preview"
              onLoad={(e) => {
                const el = e.currentTarget;
                if (el.naturalWidth && el.naturalHeight) {
                  setDims({ w: el.naturalWidth, h: el.naturalHeight });
                }
              }}
              className="block max-h-48 max-w-[260px] w-auto h-auto object-contain"
              loading="lazy"
              decoding="async"
            />
            {showCssWatermark && (
              <span
                aria-hidden="true"
                className="pointer-events-none select-none absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded-md text-[10px] font-semibold tracking-wide bg-neutral-900/65 text-neutral-100/90 backdrop-blur-[2px]"
              >
                example
              </span>
            )}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center bg-neutral-900/35 opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface/90 text-text-main text-[11px] font-medium shadow-md">
                <span className="material-symbols-outlined text-[14px]">open_in_full</span>
                Ukuran Asli
              </span>
            </span>
          </button>
        </div>
      )}

      {/* Compact Video Preview Card */}
      {kind === "video" && videoUrl && (
        <div className="mb-2.5 inline-flex flex-col gap-2 p-2.5 rounded-xl bg-sidebar border border-border max-w-full">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-medium text-text-muted flex items-center gap-1.5">
              <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-primary">movie</span>
              {dims ? `${dims.w} × ${dims.h} px` : "Video Ready"}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { setFitMode("actual"); setLightboxOpen(true); }}
                title="Perbesar ukuran video asli"
                className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">open_in_full</span>
                Full Size
              </button>
              <a
                href={videoUrl}
                download="example-video.mp4"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">download</span>
                Download
              </a>
            </div>
          </div>

          <div className="relative inline-block overflow-hidden rounded-lg border border-border bg-surface">
            <video
              controls
              src={videoUrl}
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                if (el.videoWidth && el.videoHeight) {
                  setDims({ w: el.videoWidth, h: el.videoHeight });
                }
              }}
              className="block max-h-56 max-w-[360px] w-auto h-auto"
            />
            {showCssWatermark && (
              <span
                aria-hidden="true"
                className="pointer-events-none select-none absolute top-2 right-2 px-2 py-0.5 rounded-md text-[10px] font-semibold tracking-wide bg-neutral-900/65 text-neutral-100/90 backdrop-blur-[2px]"
              >
                example
              </span>
            )}
          </div>
        </div>
      )}

      {/* Native Full-Size Lightbox Popup */}
      {lightboxOpen && typeof document !== "undefined" && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Original size media preview"
          onClick={() => setLightboxOpen(false)}
          className="fixed inset-0 z-[120] flex flex-col bg-neutral-950/88 backdrop-blur-md"
        >
          {/* Top toolbar */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-white/10 bg-surface/95 text-text-main shrink-0"
          >
            <div className="flex items-center gap-2 text-xs font-medium">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-primary">
                {kind === "video" ? "movie" : "image"}
              </span>
              <span>
                {dims ? `Ukuran Asli: ${dims.w} × ${dims.h} px` : "Ukuran Asli"}
              </span>
              {applyExampleWatermark && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-primary/15 text-primary">
                  watermark: example
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setFitMode((m) => (m === "actual" ? "fit" : "actual"))}
                className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[36px] rounded-lg border border-border text-xs text-text-main hover:bg-sidebar transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
                  {fitMode === "actual" ? "fit_screen" : "aspect_ratio"}
                </span>
                {fitMode === "actual" ? "Fit Layar" : "Ukuran Asli (100%)"}
              </button>
              <a
                href={kind === "video" ? videoUrl : effectiveImageUrl}
                download={kind === "video" ? "example-video.mp4" : "example-image.png"}
                target={kind === "video" ? "_blank" : undefined}
                rel={kind === "video" ? "noopener noreferrer" : undefined}
                className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[36px] rounded-lg border border-border text-xs text-text-main hover:bg-sidebar transition-colors"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">download</span>
                Download
              </a>
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                aria-label="Tutup popup"
                className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] rounded-lg border border-border text-text-main hover:bg-red-500/15 hover:text-red-500 transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>
          </div>

          {/* Scrollable media canvas (100% original pixel size by default) */}
          <div
            onClick={() => setLightboxOpen(false)}
            className="flex-1 overflow-auto p-6 flex items-center justify-center"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="relative inline-block m-auto"
            >
              {kind === "image" && effectiveImageUrl && (
                <>
                  <img
                    src={effectiveImageUrl}
                    alt="Generated full size preview"
                    style={
                      fitMode === "actual" && dims
                        ? { width: `${dims.w}px`, height: `${dims.h}px`, maxWidth: "none", maxHeight: "none" }
                        : undefined
                    }
                    className={
                      fitMode === "actual"
                        ? "block max-w-none rounded-lg shadow-2xl border border-white/10"
                        : "block max-w-[92vw] max-h-[82vh] object-contain rounded-lg shadow-2xl border border-white/10"
                    }
                  />
                  {showCssWatermark && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none select-none absolute bottom-3 right-3 px-3 py-1 rounded-lg text-sm font-semibold tracking-wide bg-neutral-900/65 text-neutral-100/90 backdrop-blur-[2px]"
                    >
                      example
                    </span>
                  )}
                </>
              )}

              {kind === "video" && videoUrl && (
                <>
                  <video
                    controls
                    autoPlay
                    src={videoUrl}
                    style={
                      fitMode === "actual" && dims
                        ? { width: `${dims.w}px`, height: `${dims.h}px`, maxWidth: "none", maxHeight: "none" }
                        : undefined
                    }
                    className={
                      fitMode === "actual"
                        ? "block max-w-none rounded-lg shadow-2xl border border-white/10"
                        : "block max-w-[92vw] max-h-[82vh] rounded-lg shadow-2xl border border-white/10"
                    }
                  />
                  {showCssWatermark && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none select-none absolute top-3 right-3 px-3 py-1 rounded-lg text-sm font-semibold tracking-wide bg-neutral-900/65 text-neutral-100/90 backdrop-blur-[2px]"
                    >
                      example
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

ExampleMediaPreview.propTypes = {
  kind: PropTypes.string.isRequired,
  imageUrl: PropTypes.string,
  videoUrl: PropTypes.string,
  applyExampleWatermark: PropTypes.bool,
  polling: PropTypes.bool,
  pollStatus: PropTypes.string,
  elapsedSec: PropTypes.number,
  onStopPolling: PropTypes.func,
};
