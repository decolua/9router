"use client";

const STEPS = [
  {
    n: "01",
    title: "Add a provider key",
    body: "Paste any OpenAI, Anthropic, Gemini or DeepSeek key. It is encrypted before it touches disk.",
    icon: "vpn_key",
  },
  {
    n: "02",
    title: "Point your base URL",
    body: "Swap the endpoint for your 9Router host. Model names stay identical to the vendor's.",
    icon: "link",
  },
  {
    n: "03",
    title: "Ship and watch",
    body: "Failover, combos and spend tracking engage automatically. Tune rules from the dashboard.",
    icon: "rocket",
  },
];

export default function Pipeline() {
  return (
    <section id="pipeline" className="mt-10 rounded-[28px] bg-[var(--md-surface-container)] p-6 sm:mt-14 sm:p-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--md-primary)]">Pipeline</span>
          <h2 className="mt-1.5 text-[26px] font-semibold tracking-[-0.03em] text-[var(--md-on-surface)] sm:text-[32px]">
            Three steps, ten minutes
          </h2>
        </div>
        <span className="rounded-full bg-[var(--md-surface-container-lowest)] px-3 py-1.5 text-[11px] font-semibold text-[var(--md-on-surface-variant)]">
          no credit card
        </span>
      </div>

      <div className="relative mt-6 grid gap-3 md:grid-cols-3">
        <div aria-hidden="true" className="absolute left-8 right-8 top-[26px] hidden h-[2px] rounded-full bg-[var(--md-outline-variant)] md:block" />
        {STEPS.map((s) => (
          <div key={s.n} className="relative rounded-[22px] bg-[var(--md-surface-container-lowest)] p-5">
            <div className="flex items-center gap-3">
              <span className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-full bg-[var(--md-primary)] text-[12px] font-bold tabular-nums text-[var(--md-on-primary)]">
                {s.n}
              </span>
              <span className="h-[34px] w-[34px] place-items-center rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hidden">
                <span className="material-symbols-outlined text-[18px]">{s.icon}</span>
              </span>
            </div>
            <h3 className="mt-4 text-[15px] font-semibold text-[var(--md-on-surface)]">{s.title}</h3>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--md-on-surface-variant)]">{s.body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
