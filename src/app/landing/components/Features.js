"use client";

const FEATURES = [
  ["route", "Unified endpoint", "Every provider behind one standard API URL, no per-vendor SDK."],
  ["autorenew", "Model fallback", "Requests hop to the next provider on failure, timeout or quota wall."],
  ["vpn_key", "OAuth + keys", "Provider credentials live in a single local vault, never in your client."],
  ["analytics", "Usage tracking", "Tokens, spend and latency per provider, per model, per day."],
  ["code_blocks", "CLI native", "Claude Code, Codex, Cline, Cursor and RooCode work unchanged."],
  ["sync_alt", "Config sync", "Pull the same routing table onto every machine you work from."],
  ["speed", "Local first", "One Node process on your own box. No hop to a third party."],
  ["query_stats", "Live dashboard", "Traffic, provider health and fallbacks in one flat view."],
];

/**
 * Features — sticky heading column + tonal row list.
 */
export default function Features() {
  return (
    <section id="features" className="px-5 py-12 md:py-16">
      <div className="mx-auto grid max-w-6xl gap-8 lg:grid-cols-[0.78fr_1.22fr] lg:gap-14">
        <div className="lg:sticky lg:top-28 lg:self-start">
          <span className="lp2-eyebrow">Built to route</span>
          <h2 className="lp-t2 mt-5 text-[32px] font-bold leading-[1.06] tracking-[-0.035em] text-[var(--md-on-surface)] md:text-[42px]">
            Everything the router does, without the ceremony.
          </h2>
          <p className="mt-4 text-[15px] leading-relaxed text-[var(--md-on-surface-variant)]">
            Not a gateway you host on someone else&apos;s cloud — a router that
            runs next to your code and stays out of the way.
          </p>
          <a
            href="https://github.com/serenhope/9router"
            target="_blank"
            rel="noopener noreferrer"
            className="lp2-btn lp2-btn--text mt-4"
          >
            Source on GitHub
            <span className="material-symbols-outlined text-[18px]">
              arrow_outward
            </span>
          </a>
        </div>

        <ul className="flex flex-col gap-2.5">
          {FEATURES.map(([icon, title, desc], i) => (
            <li
              key={title}
              className={`${i % 2 === 0 ? "lp2-card" : "lp2-tint"} flex items-start gap-4 px-5 py-4 md:px-6 md:py-5`}
            >
              <span
                className={`flex size-10 shrink-0 items-center justify-center rounded-2xl ${
                  i % 2 === 0
                    ? "bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]"
                    : "bg-[var(--md-surface-container-lowest)] text-[var(--md-primary)]"
                }`}
              >
                <span className="material-symbols-outlined text-[20px]">
                  {icon}
                </span>
              </span>
              <div className="min-w-0">
                <h3 className="lp-t3 text-[15.5px] font-semibold tracking-[-0.01em] text-[var(--md-on-surface)]">
                  {title}
                </h3>
                <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--md-on-surface-variant)]">
                  {desc}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
