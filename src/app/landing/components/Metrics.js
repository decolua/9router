"use client";

const STATS = [
  { value: "40+", label: "Providers", note: "one credential store", icon: "dns" },
  { value: "12 ms", label: "Router overhead", note: "median added latency", icon: "speed" },
  { value: "38%", label: "Average savings", note: "cost-aware fallback", icon: "savings" },
  { value: "0", label: "Lines changed", note: "drop-in OpenAI URL", icon: "sync_alt" },
];

export default function Metrics() {
  return (
    <section className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
      {STATS.map((s) => (
        <div
          key={s.label}
          className="group rounded-[24px] bg-[var(--md-surface-container)] p-4 transition-colors hover:bg-[var(--md-secondary-container)]"
        >
          <div className="flex items-center gap-2">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">
              <span className="material-symbols-outlined text-[17px]">{s.icon}</span>
            </span>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)] group-hover:text-[var(--md-on-secondary-container)]">
              {s.label}
            </span>
          </div>
          <div className="mt-3 text-[28px] font-semibold leading-none tracking-[-0.03em] tabular-nums text-[var(--md-on-surface)] group-hover:text-[var(--md-on-secondary-container)]">
            {s.value}
          </div>
          <div className="mt-1.5 text-[12px] text-[var(--md-on-surface-variant)] group-hover:text-[var(--md-on-secondary-container)]/80">
            {s.note}
          </div>
        </div>
      ))}
    </section>
  );
}
