"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/shared/utils/cn";

// Signature detail: the selection is shown by one indicator element that
// physically slides to the newly selected option, instead of two options
// swapping colour. The eye follows a single object and can tell which way the
// selection moved. This is the one deliberate motion in the chrome; everything
// else only fades or settles.
//
// The indicator is measured (offsetLeft/offsetTop/offsetWidth), not
// index-derived, so it lands under the right option when labels differ in
// width and also tracks the second row if the options wrap. Measurement runs
// in useLayoutEffect, before paint, so first render never shows the indicator
// at the wrong slot.
export default function SegmentedControl({
  options = [],
  value,
  onChange,
  size = "md",
  label,
  className,
  // A rail down the side of a page is a stack, not a row: "Overview |
  // Leaderboard | Sessions" wrapped onto three ragged lines in a 220px
  // column and each line was as wide as its own label. Vertical keeps every
  // option the full width of the rail, so the block reads as a list of tabs.
  orientation = "horizontal",
  // Equal-width options in a row. Only meaningful horizontally: it spreads
  // the options to fill the track instead of leaving a small control floating
  // at the left edge of a wide toolbar.
  fill = false,
}) {
  const vertical = orientation === "vertical";
  const sizes = {
    // One height for both tiers: a 28px rail next to a 36px rail on the same
    // page read as two different control systems.
    sm: "h-9 text-xs",
    md: "h-9 text-sm",
    lg: "h-11 text-base",
  };

  const trackRef = useRef(null);
  const [indicator, setIndicator] = useState(null);

  const measure = () => {
    const track = trackRef.current;
    if (!track) return;
    const el = [...track.querySelectorAll("[data-segment-option]")].find(
      (node) => node.dataset.segmentValue === String(value)
    );
    if (!el) {
      setIndicator(null);
      return;
    }
    setIndicator({
      left: el.offsetLeft,
      top: el.offsetTop,
      width: el.offsetWidth,
      height: el.offsetHeight,
    });
  };

  useLayoutEffect(() => {
    measure();
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(track);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, value, size]);

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={label}
      className={cn(
        // Wrap rather than scroll. A horizontal scrollbar hides options behind
        // it, and a tab you cannot see is a tab that does not exist.
        "relative p-1 rounded-[var(--r-control)]",
        vertical ? "flex w-full flex-col items-stretch gap-0.5" : "inline-flex flex-wrap items-center",
        fill && !vertical && "flex w-full",
        "bg-surface-2",
        className
      )}
    >
      {/* The moving pill: tier-2 elevation with the hairline, so it reads as a
          raised thumb on the track rather than as paint. aria-hidden because
          the options themselves carry the semantics. */}
      {indicator && (
        <span
          aria-hidden="true"
          className="chrome-segment-indicator pointer-events-none absolute rounded-[var(--r-chip)] bg-surface shadow-[var(--elev-2)]"
          style={{
            left: indicator.left,
            top: indicator.top,
            width: indicator.width,
            height: indicator.height,
          }}
        />
      )}
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={selected}
            data-segment-option
            data-segment-value={option.value}
            onClick={() => onChange(option.value)}
            className={cn(
              "chrome-focus relative z-10 rounded-[var(--r-chip)] font-medium transition-colors duration-[var(--motion-fast)]",
              vertical
                ? "flex w-full items-center gap-2 px-3 text-left"
                : "shrink-0 px-4",
              fill && !vertical && "flex flex-1 basis-0 items-center justify-center px-2",
              sizes[size] ?? sizes.md,
              selected
                ? "text-text-main"
                : "text-text-muted chrome-row hover:text-text-main"
            )}
          >
            {option.icon && (
              <span
                className={cn(
                  "material-symbols-outlined shrink-0 text-[16px]",
                  vertical ? "w-4 text-center" : "mr-1.5"
                )}
              >
                {option.icon}
              </span>
            )}
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
