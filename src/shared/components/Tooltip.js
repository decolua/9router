"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const SHOW_DELAY_MS = 500;

export default function Tooltip({ text, children, position = "top", color }) {
  const anchorRef = useRef(null);
  const timerRef = useRef(null);
  const [style, setStyle] = useState(null);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  // Render via portal + fixed positioning so overflow/scroll ancestors can't clip the bubble
  const show = () => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    const midX = rect.left + rect.width / 2;
    const midY = rect.top + rect.height / 2;
    const bubbleHalfWidth = Math.min(144, (window.innerWidth - 24) / 2);
    const horizontalCenter = Math.max(12 + bubbleHalfWidth, Math.min(window.innerWidth - 12 - bubbleHalfWidth, midX));
    let pos;
    if (position === "bottom") pos = { top: rect.bottom + 6, left: horizontalCenter, transform: "translateX(-50%)" };
    else if (position === "left") pos = { right: window.innerWidth - rect.left + 6, top: midY, transform: "translateY(-50%)" };
    else if (position === "right") pos = { left: rect.right + 6, top: midY, transform: "translateY(-50%)" };
    else pos = { bottom: window.innerHeight - rect.top + 6, left: horizontalCenter, transform: "translateX(-50%)" };
    setStyle({ position: "fixed", ...pos });
  };

  const scheduleShow = () => {
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(show, SHOW_DELAY_MS);
  };

  const hide = () => {
    window.clearTimeout(timerRef.current);
    setStyle(null);
  };

  return (
    <div
      ref={anchorRef}
      className="relative inline-flex"
      onMouseEnter={scheduleShow}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onKeyDown={(event) => { if (event.key === "Escape") hide(); }}
    >
      {children}
      {style && createPortal(
        <div
          role="tooltip"
          className={`pointer-events-none z-[70] w-max max-w-[min(18rem,calc(100vw-24px))] rounded-[10px] border border-white/15 px-2.5 py-1.5 text-[11px] leading-snug text-white whitespace-normal backdrop-blur-xl shadow-[0_10px_30px_-10px_rgba(0,0,0,0.55)] lg-materialize ${color ? "" : "bg-neutral-900/85"}`}
          style={{ ...style, ...(color ? { backgroundColor: color } : {}) }}
        >
          {text}
        </div>,
        document.body
      )}
    </div>
  );
}
