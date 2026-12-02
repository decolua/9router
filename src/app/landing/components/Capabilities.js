"use client";

const ITEMS = [
  {
    icon: "route",
    title: "Smart routing",
    body: "Rules pick the cheapest healthy provider per request — or pin a model when you need determinism.",
    tone: "primary",
  },
  {
    icon: "key",
    title: "Key vault",
    body: "Every provider key encrypted at rest, rotated from the dashboard, never exposed to the client.",
    tone: "secondary",
  },
  {
    icon: "swap_horiz",
    title: "Instant failover",
    body: "A 429 or timeout re-routes in milliseconds, so your users never see a dead provider.",
    tone: "tertiary",
  },
  {
    icon: "query_stats",
    title: "Usage telemetry",
    body: "Tokens, latency and spend per provider, per key, per hour — exported or read live.",
    tone: "secondary",
  },
  {
    icon: "account_tree",
    title: "Combos",
    body: "Chain models into fallback ladders and weight them by quality, cost or both.",
    tone: "tertiary",
  },
  {
    icon: "terminal",
    title: "OpenAI compatible",
    body: "Point base_url at 9Router and keep the SDK you already ship. No wrappers to learn.",
    tone: "primary",
  },
];

const TONE = {
  primary: {
    card: "bg-[var(--md-primary-container)]",
    ink: "text-[var(--md-on-primary-container)]",
    iconWrap: "bg-[var(--md-primary)] text-[var(--md-on-primary)]",
  },
  secondary: {
    card: "bg-[var(--md-secondary-container)]",
    ink: "text-[var(--md-on-secondary-container)]",
    iconWrap: "bg-[var(--md-secondary)] text-[var(--md-on-secondary)]",
  },
  tertiary: {
    card: "bg-[var(--md-tertiary-container)]",
    ink: "text-[var(--md-on-tertiary-container)]",
    iconWrap: "bg-[var(--md-tertiary)] text-[var(--md-on-tertiary)]",
  },
};

export default function Capabilities() {
  return (
    <section id="capabilities" className="mt-10 sm:mt-14">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--md-primary)]">Capabilities</span>
          <h2 className="mt-1.5 text-[26px] font-semibold leading-tight tracking-[-0.03em] text-[var(--md-on-surface)] sm:text-[32px]">
            Everything between the prompt and the bill
          </h2>
        </div>
        <p className="max-w-[38ch] text-[13px] leading-relaxed text-[var(--md-on-surface-variant)]">
          Six moving parts, one process. No proxy to babysit, no SDK to rewrite.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ITEMS.map((it) => {
          const t = TONE[it.tone];
          return (
            <article key={it.title} className={`rounded-[24px] p-5 ${t.card}`}>
              <span className={`grid h-10 w-10 place-items-center rounded-[14px] ${t.iconWrap}`}>
                <span className="material-symbols-outlined text-[20px]">{it.icon}</span>
              </span>
              <h3 className={`mt-4 text-[15px] font-semibold tracking-[-0.01em] ${t.ink}`}>{it.title}</h3>
              <p className={`mt-1.5 text-[12.5px] leading-relaxed ${t.ink} opacity-80`}>{it.body}</p>
            </article>
          );
        })}
      </div>
    </section>
  );
}
