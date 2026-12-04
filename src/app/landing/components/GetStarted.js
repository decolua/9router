"use client";

import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

const STEPS = [
  [
    "01",
    "Install",
    "One command installs the router. No daemon config, no Docker file.",
    "npx 9router",
  ],
  [
    "02",
    "Add providers",
    "Drop your keys into the dashboard. Each provider is validated as you paste.",
    "dashboard → providers",
  ],
  [
    "03",
    "Point your client",
    "Swap the base URL in Claude Code, Codex, Cline or RooCode. That is the migration.",
    "http://localhost:20128/v1",
  ],
];

/**
 * GetStarted — flat timeline on the left, terminal on the right.
 */
export default function GetStarted() {
  const { copied, copy } = useCopyToClipboard();
  const handleCopy = (text) => copy(text, "landing");

  return (
    <section id="how-it-works" className="px-5 py-12 md:py-16">
      <div className="mx-auto grid max-w-6xl gap-8 lg:grid-cols-[0.95fr_1.05fr] lg:gap-12">
        {/* steps */}
        <div>
          <span className="lp2-eyebrow">Setup · three steps</span>
          <h2 className="lp-t2 mt-5 text-[32px] font-bold leading-[1.06] tracking-[-0.035em] text-[var(--md-on-surface)] md:text-[42px]">
            From zero to routed in 30 seconds.
          </h2>
          <p className="mt-4 max-w-md text-[15px] leading-relaxed text-[var(--md-on-surface-variant)]">
            Install once, configure in the dashboard, then keep building.
          </p>

          <ol className="mt-9 flex flex-col gap-3">
            {STEPS.map(([number, title, description, snippet]) => (
              <li key={number} className="lp2-card flex gap-4 p-5 md:p-6">
                <span className="lp2-tint flex size-11 shrink-0 items-center justify-center rounded-2xl font-mono text-[13px] font-bold">
                  {number}
                </span>
                <div className="min-w-0">
                  <h3 className="lp-t3 text-[16.5px] font-semibold tracking-[-0.01em] text-[var(--md-on-surface)]">
                    {title}
                  </h3>
                  <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--md-on-surface-variant)]">
                    {description}
                  </p>
                  <code className="mt-3 block truncate font-mono text-[12px] font-medium text-[var(--md-primary)]">
                    {snippet}
                  </code>
                </div>
              </li>
            ))}
          </ol>
        </div>

        {/* terminal */}
        <div className="lp2-ink flex min-w-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-3 px-5 py-4">
            <div className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-[#eb5360]" />
              <span className="size-2 rounded-full bg-[#f5c451]" />
              <span className="size-2 rounded-full bg-[#63d18b]" />
              <span className="lp2-dim ml-2 font-mono text-[11px] font-bold uppercase tracking-[0.14em]">
                terminal
              </span>
            </div>
            <button type="button" onClick={() => handleCopy("npx 9router")}>
              {copied === "landing" ? "Copied" : "Copy"}
            </button>
          </div>

          <div className="flex flex-1 flex-col gap-4 overflow-x-auto px-5 pb-6 pt-1 font-mono text-[12.5px] leading-relaxed">
            <p className="lp2-dim">
              <span className="lp2-accent">$</span> npx 9router
            </p>
            <p className="lp2-dim">
              <span className="lp2-accent">›</span> starting router
              <br />
              <span className="lp2-accent">›</span> listening on{" "}
              <span className="text-[#8ee6a8]">http://localhost:20128</span>
              <br />
              <span className="lp2-accent">›</span> dashboard{" "}
              <span className="text-[#8ee6a8]">/dashboard</span>
              <br />
              <span className="lp2-accent">›</span> routes ready
            </p>

            <div className="lp2-dim mt-2 border-t border-white/10 pt-4 text-[11.5px]">
              Data lives in ~/.9router/db/data.sqlite (macOS / Linux) or
              %APPDATA%/9router/db/data.sqlite (Windows).
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
