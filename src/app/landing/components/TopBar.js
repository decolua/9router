"use client";
import { useState } from "react";

const LINKS = [
  { label: "Overview", href: "#overview" },
  { label: "Capabilities", href: "#capabilities" },
  { label: "Pipeline", href: "#pipeline" },
  { label: "Endpoint", href: "#endpoint" },
  { label: "FAQ", href: "#faq" },
];

export default function TopBar({ onDashboard }) {
  const [open, setOpen] = useState(false);

  return (
    <header className="sticky top-0 z-50 px-3 pt-3 sm:px-5 sm:pt-4">
      <div className="mx-auto flex h-16 w-full max-w-[1180px] items-center gap-3 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container)]/95 px-3 shadow-[0_1px_2px_rgba(103,80,164,0.10)] backdrop-blur-xl sm:px-4">
        {/* brand */}
        <a href="#overview" className="flex shrink-0 items-center gap-2.5 rounded-full px-1.5 py-1">
          <span className="grid h-10 w-10 place-items-center rounded-[14px] bg-[var(--md-primary)] text-[var(--md-on-primary)]">
            <span className="material-symbols-outlined text-[22px]">hub</span>
          </span>
          <span className="hidden flex-col leading-none sm:flex">
            <span className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--md-on-surface)]">9Router</span>
            <span className="mt-1 text-[10px] font-medium uppercase tracking-[0.16em] text-[var(--md-on-surface-variant)]">AI gateway</span>
          </span>
        </a>

        {/* desktop nav pills */}
        <nav className="mx-auto hidden items-center gap-1 lg:flex">
          {LINKS.map((l) => (
            <a
              key={l.label}
              href={l.href}
              className="rounded-full px-3.5 py-2 text-[13px] font-medium text-[var(--md-on-surface-variant)] transition-colors hover:bg-[var(--md-secondary-container)] hover:text-[var(--md-on-secondary-container)]"
            >
              {l.label}
            </a>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <a
            href="https://github.com/serenhope/9router"
            target="_blank"
            rel="noreferrer"
            className="hidden h-10 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium text-[var(--md-on-surface-variant)] transition-colors hover:bg-[var(--md-secondary-container)] hover:text-[var(--md-on-secondary-container)] sm:inline-flex"
          >
            <span className="material-symbols-outlined text-[18px]">code</span>
            GitHub
          </a>
          <button
            onClick={onDashboard}
            className="inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--md-primary)] px-4 text-[13px] font-semibold text-[var(--md-on-primary)] transition-shadow hover:shadow-[0_2px_8px_rgba(103,80,164,0.32)]"
          >
            Open dashboard
            <span className="material-symbols-outlined text-[18px]">arrow_forward</span>
          </button>
          <button
            aria-label="Menu"
            onClick={() => setOpen((v) => !v)}
            className="grid h-10 w-10 place-items-center rounded-full text-[var(--md-on-surface-variant)] transition-colors hover:bg-[var(--md-secondary-container)] lg:hidden"
          >
            <span className="material-symbols-outlined text-[22px]">{open ? "close" : "menu"}</span>
          </button>
        </div>
      </div>

      {open && (
        <nav className="mx-auto mt-2 grid w-full max-w-[1180px] gap-0.5 rounded-3xl border border-[var(--md-outline-variant)] bg-[var(--md-surface-container)] p-2 lg:hidden">
          {LINKS.map((l) => (
            <a
              key={l.label}
              href={l.href}
              onClick={() => setOpen(false)}
              className="rounded-2xl px-4 py-3 text-[14px] font-medium text-[var(--md-on-surface)] transition-colors hover:bg-[var(--md-secondary-container)]"
            >
              {l.label}
            </a>
          ))}
        </nav>
      )}
    </header>
  );
}
