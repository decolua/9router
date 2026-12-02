"use client";

/**
 * HeroSection — V3 "living light" layout.
 *
 * Editorial split kept (copy left, request-pipeline right) but the surfaces are
 * now glass over drifting aurora instead of flat tonal blocks: no sticker
 * badge, gradient headline, a shine sweep on the primary CTA, a pointer-tilted
 * pipeline card and slow pulse rings behind it.
 */
export default function HeroSection() {
  return (
    <section data-hero className="relative overflow-hidden px-6 pb-16 pt-28 md:pt-32">
      {/* soft tonal washes */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -left-40 -top-44 h-[34rem] w-[34rem] rounded-full opacity-70"
        style={{
          background:
            "radial-gradient(circle at 50% 50%, var(--md-primary-container) 0%, transparent 68%)",
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute right-0 top-20 hidden h-72 w-72 rounded-full opacity-50 lg:block"
        style={{
          background:
            "radial-gradient(circle at 50% 50%, var(--md-tertiary-container, #ffd8e4) 0%, transparent 70%)",
        }}
      />

      <div className="relative z-10 mx-auto grid w-full max-w-7xl items-center gap-12 lg:grid-cols-[1.05fr_0.95fr] lg:gap-16">
        {/* ------------------------------------------------------------ copy */}
        <div>
          <div data-hero-fade className="mb-5 flex items-center gap-2.5">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--md-primary)] opacity-60" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--md-primary)]" />
            </span>
            <span className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-[var(--md-on-surface-variant)]">
              live routing layer
            </span>
          </div>

          <h1 className="text-[2.9rem] font-semibold leading-[1.02] tracking-[-0.04em] text-[var(--neo-ink)] sm:text-6xl xl:text-[4.6rem]">
            <span className="block overflow-hidden pb-1">
              <span data-hero-line className="block">Every AI tool.</span>
            </span>
            <span className="block overflow-hidden pb-1">
              <span data-hero-line className="lg-grad block">One endpoint.</span>
            </span>
          </h1>

          <p
            data-hero-fade
            className="mt-6 max-w-xl text-[15px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-base"
          >
            One proxy in front of every model. Connect each provider once, then point Claude Code,
            OpenAI Codex, Cline and RooCode at a single API — with fallback, quotas and usage in
            one dashboard.
          </p>

          <div data-hero-fade className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
            <a
              href="/dashboard"
              className="lg-shine inline-flex h-[52px] items-center justify-center gap-2 rounded-full bg-[var(--md-primary)] px-7 text-[15px] font-semibold text-white transition-transform hover:-translate-y-0.5"
            >
              <span className="material-symbols-outlined text-[20px]">login</span>
              Open dashboard
            </a>
            <a
              href="https://github.com/serenhope/9router"
              target="_blank"
              rel="noopener noreferrer"
              className="lg-glass inline-flex h-[52px] items-center justify-center gap-2 rounded-full px-7 text-[15px] font-semibold text-[var(--neo-ink)] transition-transform hover:-translate-y-0.5"
            >
              <span className="material-symbols-outlined text-[20px]">terminal</span>
              Explore on GitHub
            </a>
          </div>

          <dl className="mt-10 grid max-w-md grid-cols-3 gap-3">
            {[
              ["providers", "40+"],
              ["clients", "12"],
              ["endpoint", "1"],
            ].map(([k, v]) => (
              <div key={k} className="lg-tile px-4 py-3">
                <dd className="text-xl font-semibold text-[var(--neo-ink)]">{v}</dd>
                <dt className="text-[11px] uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)]">
                  {k}
                </dt>
              </div>
            ))}
          </dl>
        </div>

        {/* -------------------------------------------------------- pipeline */}
        <div data-hero-card className="relative mx-auto w-full max-w-lg lg:ml-auto">
          <div className="lg-rings" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>

          <div
            data-tilt
            className="lg-tilt lg-glass relative rounded-[28px] p-3"
            style={{ boxShadow: "var(--lg-glow-strong)" }}
          >
            <div className="flex items-center justify-between rounded-full bg-white/70 px-4 py-2">
              <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--md-on-surface-variant)]">
                request pipeline
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-secondary-container)] px-2.5 py-1 font-mono text-[10px] font-bold text-[var(--md-on-secondary-container)]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--md-primary)]" />
                LIVE
              </span>
            </div>

            <div className="mt-3 space-y-2">
              <div className="rounded-[20px] bg-white/75 px-4 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]">
                <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                  your app
                </span>
                <div className="mt-1 font-mono text-sm font-semibold text-[var(--neo-ink)]">
                  Claude Code <span className="text-[var(--md-primary)]">/</span> Cline{" "}
                  <span className="text-[var(--md-primary)]">/</span> Codex
                </div>
              </div>

              <div className="flex items-center gap-2 pl-6">
                <span className="h-6 w-px bg-[color-mix(in_srgb,var(--md-primary)_35%,transparent)]" />
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]">
                  one API route
                </span>
              </div>

              <div className="rounded-[20px] bg-[var(--md-primary)] px-4 py-3 text-white shadow-[0_16px_38px_-18px_rgba(103,80,164,0.85)]">
                <span className="text-[10px] font-semibold uppercase tracking-[0.14em] opacity-80">
                  9router
                </span>
                <div className="mt-1 font-mono text-sm font-semibold">localhost:20127/v1</div>
              </div>

              <div className="flex items-center gap-2 pl-6">
                <span className="h-6 w-px bg-[color-mix(in_srgb,var(--md-primary)_35%,transparent)]" />
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]">
                  pick provider
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center font-mono text-[10px] font-bold">
                <div className="rounded-2xl bg-[var(--md-secondary-container)] py-3 text-[var(--md-on-secondary-container)]">
                  ANTHROPIC
                </div>
                <div className="rounded-2xl bg-[var(--md-tertiary-container)] py-3 text-[var(--md-on-tertiary-container)]">
                  OPENAI
                </div>
                <div className="rounded-2xl bg-[var(--md-primary-container)] py-3 text-[var(--md-on-primary-container)]">
                  GEMINI
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
