"use client";

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/shared/utils/cn";
import Button from "./Button";
import { lockBodyScroll, unlockBodyScroll } from "@/shared/utils/scrollLock";

// Clean-neobrutalism dialog frame: ink-outlined slab, coral header mark,
// square close control, paper footer strip. Geometry lives in clean-neo.css
// (.mdlg-root / .mdlg-box / .mdlg-head / .mdlg-body / .mdlg-foot).
export default function Modal({
  isOpen,
  onClose,
  title,
  children,
  footer,
  size = "md",
  closeOnOverlay = true,
  className,
  headerClassName,
  headerActions,
  hideHeader = false,
}) {
  const sizes = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    full: "max-w-4xl",
  };

  // Reference-counted: several pages render a Modal and a ConfirmModal at the
  // same time, and the old code released the lock unconditionally on close, so
  // closing the inner dialog let the page scroll behind the outer one.
  useEffect(() => {
    if (!isOpen) return undefined;
    lockBodyScroll();
    return () => unlockBodyScroll();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleEscape = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [isOpen, onClose]);

  if (!isOpen) return null;
  if (typeof document === "undefined") return null;

  const dialog = (
    <div className="mdlg-root flex items-center justify-center">
      {/* Overlay */}
      <div
        className="mdlg-overlay absolute inset-0"
        onClick={closeOnOverlay ? onClose : undefined}
      />

      {/* Dialog slab */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        className={cn(
          "mdlg-box relative w-full bg-surface",
          "flex max-h-[92vh] sm:max-h-[86vh] flex-col overflow-hidden",
          sizes[size] ?? sizes.md,
          className
        )}
      >
        {hideHeader ? null : (
          <header className={cn("mdlg-head", headerClassName)}>
            <span className="mdlg-head-mark" aria-hidden="true" />
            <div className="mdlg-head-text">
              {title ? <h2 className="mdlg-title">{title}</h2> : null}
            </div>
            {headerActions ? <div className="mdlg-head-actions">{headerActions}</div> : null}
            <button onClick={onClose} aria-label="Close" title="Close" className="mdlg-close">
              <span className="material-symbols-outlined">close</span>
            </button>
          </header>
        )}

        <div className="mdlg-body custom-scrollbar">{children}</div>

        {footer ? <footer className="mdlg-foot">{footer}</footer> : null}
      </div>
    </div>
  );

  // Portaled to <body> so the dialog escapes the page stacking context
  // (main.neo-canvas is isolated; the topbar would otherwise cover its top).
  return createPortal(dialog, document.body);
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
      <div className="mdlg-confirm">
        <span className="mdlg-confirm-icon material-symbols-outlined">
          {variant === "danger" ? "warning" : "help"}
        </span>
        <p>{message}</p>
      </div>
    </Modal>
  );
}
