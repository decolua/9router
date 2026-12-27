"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { createPortal } from "react-dom";
import { cn } from "@/shared/utils/cn";

/** Panel width on a desktop; capped so a phone keeps a thumb-width margin. */
const WIDTH = 560;
const MARGIN = 8;
/** Smallest usable panel before the scroll region takes over. */
const MIN_HEIGHT = 160;

/**
 * Dropdown shell for a header icon: a panel anchored to its trigger, a
 * document-level outside-click handler, and Escape-to-close.
 *
 * The panel is portalled to document.body and measured from the trigger's
 * viewport rectangle instead of being an `absolute` child of the button. The
 * header sits inside `flex h-screen overflow-hidden` (DashboardLayout), so an
 * in-flow dropdown that grew past the header box was clipped by that
 * container; measured viewport coordinates cannot be. The panel follows its
 * trigger on scroll and resize.
 *
 * A transparent full-viewport backdrop would swallow the first click meant
 * for another header button, so dismissal uses a capture-phase pointerdown
 * outside the panel and trigger: clicking another control closes the panel
 * and activates that control in the same click.
 */
export default function BellMenu({ open, onClose, triggerRef, label, header, children }) {
  const [pos, setPos] = useState(null);
  const panelRef = useRef(null);

  const place = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(WIDTH, window.innerWidth - MARGIN * 2);
    // Anchor the inbox under its bell, right edge aligned with the trigger,
    // clamped so it never leaves the viewport on narrow screens.
    const left = Math.max(MARGIN, Math.min(rect.right - width, window.innerWidth - width - MARGIN));
    const top = Math.min(window.innerHeight - MIN_HEIGHT - MARGIN, rect.bottom + 8);
    const maxHeight = Math.max(MIN_HEIGHT, window.innerHeight - top - MARGIN);
    setPos({ left, top, width, maxHeight });
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (open) place();
    else setPos(null);
  }, [open, place]);

  useEffect(() => {
    if (!open) return undefined;
    const onChange = () => place();
    window.addEventListener("resize", onChange);
    // Capture phase: the page scrolls inside its own container, so a plain
    // window listener never sees it and the panel stayed behind.
    window.addEventListener("scroll", onChange, true);
    const onPointerDown = (e) => {
      if (panelRef.current?.contains(e.target)) return;
      if (triggerRef.current?.contains(e.target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    // Keyboard / programmatic activation fires click without pointerdown.
    document.addEventListener("click", onPointerDown, true);
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", onChange);
      window.removeEventListener("scroll", onChange, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("click", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose, place, triggerRef]);

  if (!open || !pos || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      className={cn(
        "fixed z-50 flex flex-col overflow-hidden slide-in-top",
        "bell-panel"
      )}
      style={{ left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight }}
    >
      {header ? <div className="shrink-0">{header}</div> : null}
      <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar">{children}</div>
    </div>,
    document.body
  );
}

BellMenu.propTypes = {
  open: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  /** The trigger whose rectangle the panel is measured against. */
  triggerRef: PropTypes.shape({ current: PropTypes.any }).isRequired,
  label: PropTypes.string,
  header: PropTypes.node,
  children: PropTypes.node,
};
