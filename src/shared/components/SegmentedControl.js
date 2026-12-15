"use client";

import { cn } from "@/shared/utils/cn";

export default function SegmentedControl({
  options = [],
  value,
  onChange,
  size = "md",
  ariaLabel = "View",
  className,
  variant = "default",
  asTabs = false,
}) {
  const panel = variant === "panel";
  const sizes = {
    sm: "h-7 text-xs",
    md: "h-9 text-sm",
    lg: "h-11 text-base",
  };

  return (
    <div
      role={asTabs ? "tablist" : "group"}
      aria-label={ariaLabel}
      className={cn(
        "lg-inset rounded-full",
        panel ? "flex p-[3px]" : "inline-flex items-center p-1 overflow-x-auto",
        className
      )}
    >
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          role={asTabs ? "tab" : undefined}
          id={option.id}
          aria-controls={option.controls}
          aria-selected={asTabs ? value === option.value : undefined}
          aria-pressed={asTabs ? undefined : value === option.value}
          aria-label={option.ariaLabel}
          tabIndex={asTabs ? value === option.value ? 0 : -1 : undefined}
          onClick={() => onChange(option.value)}
          onKeyDown={asTabs ? event => {
            const index = options.findIndex(item => item.value === option.value);
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
              : event.key === "ArrowRight" ? (index + 1) % options.length
                : event.key === "ArrowLeft" ? (index - 1 + options.length) % options.length : null;
            if (next === null) return;
            event.preventDefault();
            onChange(options[next].value);
            event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus();
          } : undefined}
          className={cn(
            "lg-btn rounded-full font-medium",
            panel ? "flex min-h-8 min-w-0 flex-1 items-center justify-center gap-1.5 py-1 leading-tight [overflow-wrap:anywhere] transition-colors" : "shrink-0 px-4 transition-all duration-300 [transition-timing-function:var(--lg-ease-spring)]",
            panel && (size === "sm" ? "px-1.5 text-[11px]" : "px-2 text-xs"),
            !panel && sizes[size],
            value === option.value
              ? "lg-segment-active bg-white/90 text-text-main dark:bg-white/12"
              : "text-text-muted hover:text-text-main",
            panel && value === option.value && "forced-colors:outline forced-colors:outline-[Highlight]"
          )}
        >
          {option.icon && (
            <span aria-hidden="true" className={cn("material-symbols-outlined", panel ? "text-[15px]" : "text-[16px] mr-1.5")}>
              {option.icon}
            </span>
          )}
          {option.label}
        </button>
      ))}
    </div>
  );
}
