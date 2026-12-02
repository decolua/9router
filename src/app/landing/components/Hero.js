"use client";

const CHIPS = [
  { icon: "bolt", label: "Sub-second routing" },
  { icon: "shield_lock", label: "Key vault built in" },
  { icon: "monitoring", label: "Live telemetry" },
];

const PROVIDERS = ["Claude", "GPT", "Gemini", "DeepSeek", "Grok", "Qwen", "Mistral", "Llama"];

export default function Hero({ onDashboard, onDocs }) {
  return (
    <section id="overview" className="grid gap-3 pt-4 sm:pt-6 lg:grid-cols-[1.15fr_0.85fr]">
      {/* headline card */}
      <div className="relative overflow-hidden rounded-[28px] bg-[var(--md-primary-container)] p-6 sm:p-9">
        <div aria-hidden="true" className="absolute -right-16 -top-16 h-52 w-52 rounded-full bg-[var(--md-primary)] opacity-[0.10]" />
        <div className="relative">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-surface-container-lowest)]/90 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-primary-container)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--md-primary)]" />
            Open source · self-hosted
          </span>

          <h1 className="mt-5 text-[34px] font-semibold leading-[1.06] tracking-[-0.035em] text-[var(--md-on-primary-container)] sm:text-[46px] md:text-[54px]">
            One endpoint
            <br />
            for every
            <span className="relative ml-2 inline-block">
              <span className="relative z-10">model</span>
              <span aria-hidden="true" className="absolute inset-x-0 bottom-1.5 z-0 h-3 rounded-full bg-[var(--md-primary)] opacity-25" />
            </span>
            .
          </h1>

          <p className="mt-4 max-w-[42ch] text-[14px] leading-relaxed text-[var(--md-on-primary-container)]/85 sm:text-[15px]">
            9Router sits between your app and 40+ providers — one OpenAI-compatible
            URL, automatic failover, cost-aware routing and a dashboard for every key.
          </p>

          <div className="mt-7 flex flex-col gap-2.5 sm:flex-row">
            <button
              onClick={onDashboard}
              className="inline-flex h-12 items-center justify-center gap-1.5 rounded-full bg-[var(--md-primary)] px-6 text-[14px] font-semibold text-[var(--md-on-primary)] transition-transform hover:-translate-y-0.5"
            >
              Start free
              <span className="material-symbols-outlined text-[19px]">rocket_launch</span>
            </button>
            <button
              onClick={onDocs}
              className="inline-flex h-12 items-center justify-center gap-1.5 rounded-full bg-[var(--md-surface-container-lowest)] px-6 text-[14px] font-semibold text-[var(--md-on-surface)] transition-colors hover:bg-[var(--md-surface-container-high)]"
            >
              Read the docs
              <span className="material-symbols-outlined text-[19px]">menu_book</span>
            </button>
          </div>

          <div className="mt-7 flex flex-wrap gap-2">
            {CHIPS.map((c) => (
              <span
                key={c.label}
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-surface-container-lowest)]/80 px-3 py-1.5 text-[12px] font-medium text-[var(--md-on-primary-container)]"
              >
                <span className="material-symbols-outlined text-[16px]">{c.icon}</span>
                {c.label}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* side column */}
      <div className="grid gap-3">
        {/* live terminal */}
        <div className="rounded-[28px] bg-[var(--md-surface-container-high)] p-5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">Request log</span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-secondary-container)] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--md-on-secondary-container)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--md-primary)]" />
              live
            </span>
          </div>

          <pre className="mt-3 overflow-hidden rounded-2xl bg-[var(--md-surface-container-lowest)] p-3.5 font-mono text-[11px] leading-[1.75] text-[var(--md-on-surface)]">
{`> POST /v1/chat/completions
  model: auto
→ claude-sonnet   412 ms   ✓
→ gpt-4o-mini     318 ms   ✓
→ deepseek-v3     271 ms   ✓
  status: 200  cost: $0.0021`}
          </pre>

          <div className="mt-3 grid grid-cols-3 gap-2">
            {[
              ["Uptime", "99.98%"],
              ["p95", "640 ms"],
              ["Saved", "38%"],
            ].map(([k, v]) => (
              <div key={k} className="rounded-2xl bg-[var(--md-surface-container-lowest)] px-3 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)]">{k}</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular-nums text-[var(--md-on-surface)]">{v}</div>
              </div>
            ))}
          </div>
        </div>

        {/* providers */}
        <div className="rounded-[28px] bg-[var(--md-tertiary-container)] p-5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-tertiary-container)]/80">Connected</span>
            <span className="text-[11px] font-semibold text-[var(--md-on-tertiary-container)]">40+ providers</span>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {PROVIDERS.map((p) => (
              <span
                key={p}
                className="rounded-full bg-[var(--md-surface-container-lowest)]/85 px-2.5 py-1 text-[11px] font-medium text-[var(--md-on-tertiary-container)]"
              >
                {p}
              </span>
            ))}
            <span className="rounded-full bg-[var(--md-tertiary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--md-on-tertiary)]">+32 more</span>
          </div>
        </div>
      </div>
    </section>
  );
}
