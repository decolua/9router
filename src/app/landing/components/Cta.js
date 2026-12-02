"use client";

export default function Cta({ onDashboard }) {
  return (
    <section className="mt-10 sm:mt-14">
      <div className="relative overflow-hidden rounded-[32px] bg-[var(--md-primary)] px-6 py-10 sm:px-10 sm:py-12">
        <div aria-hidden="true" className="absolute -right-20 -bottom-24 h-64 w-64 rounded-full bg-[var(--md-surface)] opacity-15" />
        <div aria-hidden="true" className="absolute -left-16 -top-20 h-52 w-52 rounded-full bg-[var(--md-surface)] opacity-10" />
        <div className="relative flex flex-col items-start gap-6 md:flex-row md:items-center md:justify-between">
          <div className="max-w-[46ch]">
            <h2 className="text-[28px] font-semibold leading-[1.1] tracking-[-0.03em] text-[var(--md-on-primary)] sm:text-[38px]">
              Point one URL at every model you already pay for.
            </h2>
            <p className="mt-2.5 text-[13.5px] leading-relaxed text-[var(--md-on-primary)]/85">
              Self-host in ten minutes, keep your SDK, watch the spend drop.
            </p>
          </div>
          <div className="flex w-full flex-col gap-2.5 sm:w-auto sm:flex-row">
            <button
              onClick={onDashboard}
              className="lp-inverse inline-flex h-12 items-center justify-center gap-1.5 rounded-full px-6 text-[14px] font-semibold transition-transform hover:-translate-y-0.5"
            >
              Open dashboard
              <span className="material-symbols-outlined text-[19px]">arrow_outward</span>
            </button>
            <a
              href="https://github.com/serenhope/9router"
              target="_blank"
              rel="noreferrer"
              className="lp-ghost inline-flex h-12 items-center justify-center gap-1.5 rounded-full px-6 text-[14px] font-semibold transition-transform hover:-translate-y-0.5"
            >
              Star on GitHub
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
