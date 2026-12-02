"use client";

/**
 * HeroSection — V2 layout.
 *
 * The old hero was a centred sticker collage: badge + two headline lines on
 * 2px strokes + offset shadows. V2 is an editorial split: a 5/7 asymmetric
 * grid, headline on the left in plain ink (no frames, no rotation), and a
 * tonal "request pipeline" panel on the right whose steps are separated by
 * fill steps instead of hairlines.
 */
export default function HeroSection() {
  return (
    <section
      data-hero
      className="relative overflow-hidden px-6 pb-16 pt-28 md:pt-32"
    >
      {/* soft tonal wash — replaces the rotated sticker square */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -left-40 -top-40 h-[32rem] w-[32rem] rounded-full opacity-60"
        style={{
          background:
            "radial-gradient(circle at 50% 50%, var(--md-primary-container) 0%, transparent 68%)",
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute right-0 top-24 hidden h-64 w-64 rounded-full opacity-40 lg:block"
        style={{
          background:
            "radial-gradient(circle at 50% 50%, var(--md-tertiary-container, #ffd8e4) 0%, transparent 70%)",
        }}
      />

      <div className="relative z-10 mx-auto grid w-full max-w-7xl items-center gap-10 lg:grid-cols-[1.05fr_0.95fr] lg:gap-14">
        {/* ---------------------------------------------------------------- */}
        <div>
          <span className="inline-flex h-8 items-center gap-2 rounded-full bg-[var(--md-surface-container-low)] px-3 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]">
            <span className="material-symbols-outlined text-[15px]">bolt</span>
            self-hosted gateway
            <span className="rounded-full bg-[var(--md-primary)] px-2 py-0.5 text-[10px] text-white">v1</span>
          </span>

          <h1 className="mt-5 text-[2.9rem] font-semibold leading-[1.02] tracking-[-0.04em] text-[var(--neo-ink)] sm:text-6xl xl:text-[4.6rem]">
            <span className="block overflow-hidden pb-1">
              <span data-hero-line className="block">Every AI tool.</span>
            </span>
            <span className="block overflow-hidden pb-1">
              <span data-hero-line className="block text-[var(--md-primary)]">One endpoint.</span>
            </span>
          </h1>

          <p
            data-hero-fade
            className="mt-6 max-w-xl text-[15px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-base"
          >
            A self-hosted AI proxy with a web dashboard. Connect providers once, then use Claude
            Code, OpenAI Codex, Cline, RooCode and more through a single API.
          </p>

          <div data-hero-fade className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
            <a
              href="/dashboard"
              className="inline-flex h-[52px] items-center justify-center gap-2 rounded-full bg-[var(--md-primary)] px-7 text-[15px] font-semibold text-white transition-transform hover:-translate-y-0.5"
            >
              <span className="material-symbols-outlined text-[20px]">login</span>
              Open dashboard
            </a>
            <a
              href="https://github.com/serenhope/9router"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-[52px] items-center justify-center gap-2 rounded-full bg-[var(--md-surface-container-low)] px-7 text-[15px] font-semibold text-[var(--neo-ink)] transition-colors hover:bg-[var(--md-surface-container)]"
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
              <div key={k} className="rounded-2xl bg-[var(--md-surface-container-low)] px-4 py-3">
                <dd className="text-xl font-semibold text-[var(--neo-ink)]">{v}</dd>
                <dt className="text-[11px] uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)]">{k}</dt>
              </div>
            ))}
          </dl>
        </div>

        {/* ---------------------------------------------------------------- */}
        <div data-hero-card className="relative mx-auto w-full max-w-lg lg:ml-auto">
          <div className="rounded-[28px] bg-[var(--md-surface-container-low)] p-3">
            <div className="flex items-center justify-between rounded-full bg-[var(--md-surface-container-lowest)] px-4 py-2">
              <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-[var(--md-on-surface-variant)]">
                request pipeline
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-secondary-container)] px-2.5 py-1 font-mono text-[10px] font-bold text-[var(--md-on-secondary-container)]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--md-primary)]" />
                LIVE
              </span>
            </div>

            <div className="mt-3 space-y-2">
              <div className="rounded-[20px] bg-[var(--md-surface-container-lowest)] px-4 py-3">
                <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                  your app
                </span>
                <div className="mt-1 font-mono text-sm font-semibold text-[var(--neo-ink)]">
                  Claude Code <span className="text-[var(--md-primary)]">/</span> Cline{" "}
                  <span className="text-[var(--md-primary)]">/</span> Codex
                </div>
              </div>

              <div className="flex items-center gap-2 pl-6">
                <span className="h-6 w-px bg-[var(--md-outline-variant)]" />
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]">
                  one API route
                </span>
              </div>

              <div className="rounded-[20px] bg-[var(--md-primary)] px-4 py-3 text-white">
                <span className="text-[10px] font-semibold uppercase tracking-[0.14em] opacity-80">9router</span>
                <div className="mt-1 font-mono text-sm font-semibold">localhost:20127/v1</div>
              </div>

              <div className="flex items-center gap-2 pl-6">
                <span className="h-6 w-px bg-[var(--md-outline-variant)]" />
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]">
                  pick provider
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center font-mono text-[10px] font-bold">
                <div className="rounded-2xl bg-[var(--md-secondary-container)] py-3 text-[var(--md-on-secondary-container)]">ANTHROPIC</div>
                <div className="rounded-2xl bg-[var(--md-tertiary-container)] py-3 text-[var(--md-on-tertiary-container)]">OPENAI</div>
                <div className="rounded-2xl bg-[var(--md-primary-container)] py-3 text-[var(--md-on-primary-container)]">GEMINI</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
