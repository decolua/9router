"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/shared/utils/cn";
import Button from "./Button";

// Shared dialog behavior: Escape, focus trap/restore and scroll lock.
export function useDialogBehavior({ isOpen, onClose, panelRef }) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const panel = panelRef.current;
    const previouslyFocused = document.activeElement;
    const wasLocked = document.documentElement.classList.contains("lg-scroll-locked");
    const bodyOverflow = document.body.style.overflow;
    const scrollRegion = document.querySelector(".lg-scroll-region");
    const regionOverflow = scrollRegion?.style.overflow;

    document.body.style.overflow = "hidden";
    document.documentElement.classList.add("lg-scroll-locked");
    if (scrollRegion) scrollRegion.style.overflow = "hidden";

    const selector = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const getFocusable = () => Array.from(panel?.querySelectorAll(selector) || [])
      .filter((el) => el.getClientRects().length > 0);

    const focusFirst = () => {
      const first = getFocusable()[0];
      if (first) first.focus();
      else panel?.focus();
    };
    const timer = window.setTimeout(focusFirst, 0);

    const handleKeyDown = (event) => {
      // A nested picker/confirmation owns Escape and Tab until it closes.
      if (panel?.inert) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== "Tab") return;

      const items = getFocusable();
      if (!items.length) {
        event.preventDefault();
        panel?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!panel?.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = bodyOverflow;
      if (!wasLocked) document.documentElement.classList.remove("lg-scroll-locked");
      if (scrollRegion) scrollRegion.style.overflow = regionOverflow || "";
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, [isOpen, panelRef]);
}

export default function Modal({
  isOpen,
  onClose,
  title,
  children,
  footer,
  size = "md",
  closeOnOverlay = true,
  showTrafficLights = true,
  inert = false,
  className,
  bodyClassName,
}) {
  const panelRef = useRef(null);
  const sizes = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    full: "max-w-4xl",
    max: "w-[calc(100vw-24px)] max-w-[calc(100vw-24px)] sm:w-[calc(100vw-32px)] sm:max-w-[calc(100vw-32px)] md:w-[calc(100vw-48px)] md:max-w-[calc(100vw-48px)] h-[calc(100vh-24px)] max-h-[calc(100vh-24px)] sm:h-[calc(100vh-32px)] sm:max-h-[calc(100vh-32px)] md:h-[calc(100vh-48px)] md:max-h-[calc(100vh-48px)] flex flex-col",
  };

  useDialogBehavior({ isOpen, onClose, panelRef });

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 md:p-6"
      onClick={closeOnOverlay ? (e) => { if (e.target === e.currentTarget) onClose(); } : undefined}
    >
      {/* Overlay */}
      <div
        className="absolute inset-0 lg-scrim fade-in"
        onClick={closeOnOverlay ? onClose : undefined}
      />

      {/* Modal content */}
      <div
        ref={panelRef}
        role="dialog"
        inert={inert}
        aria-modal="true"
        aria-label={title || "Dialog"}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "relative w-full lg-glass-strong",
          "rounded-[28px]",
          "lg-materialize",
          sizes[size],
          className
        )}
      >
        {/* Header */}
        {(title || showTrafficLights) && (
          <div className="flex min-h-12 items-center justify-between gap-3 border-b border-border p-2 pl-4 shrink-0">
            {title ? (
              <h2 className="min-w-0 truncate text-lg font-semibold text-text-main">{title}</h2>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-black/[0.04] hover:text-text-main dark:hover:bg-white/8"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          </div>
        )}

        {/* Body */}
        <div className={cn(bodyClassName || "p-6 max-h-[calc(85vh-100px)] overflow-y-auto custom-scrollbar")}>{children}</div>

        {/* Footer */}
        {footer && (
          <div className="flex items-center justify-end gap-3 p-5 px-6 border-t border-border shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title = "Confirm",
  message,
  confirmText = "Confirm",
  cancelText = "Cancel",
  variant = "danger",
  loading = false,
}) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {cancelText}
          </Button>
          <Button variant={variant} onClick={onConfirm} loading={loading}>
            {confirmText}
          </Button>
        </>
      }
    >
      <p className="text-text-muted">{message}</p>
    </Modal>
  );
}
