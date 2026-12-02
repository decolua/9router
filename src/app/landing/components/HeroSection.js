"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

const PROVIDERS = [
  "Anthropic",
  "OpenAI",
  "Google",
  "Mistral",
  "xAI",
  "Groq",
  "OpenRouter",
  "DeepSeek",
];

const STATS = [
  ["12+", "providers"],
  ["1", "endpoint"],
  ["0", "config drift"],
];

/**
 * HeroSection — flat edition. Centered column, endpoint console, provider
 * strip. No gradients, no blur, no motion.
 */
export default function HeroSection() {
  const router = useRouter();
  const [copied, setCopied] = useState(false);
  const endpoint = "http://localhost:20128/v1";

  async function copy() {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="px-5 pb-8 pt-32 md:pt-40">
      <div className="mx-auto max-w-4xl text-center">
        <span className="lp2-eyebrow">
          <span className="size-1.5 rounded-full bg-[var(--md-primary)]" />
          One endpoint · every provider
        </span>

        <h1 className="lp-t1 mt-7 text-[42px] font-bold leading-[1.02] tracking-[-0.045em] text-[var(--neo-ink)] sm:text-6xl md:text-[76px]">
          Every AI tool.
          <br />
          <span className="text-[var(--md-primary)]">One endpoint.</span>
        </h1>

        <p className="mx-auto mt-6 max-w-xl text-[15px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-[17px]">
          9Router sits between your clients and every model provider. One URL,
          one key, automatic fallback when a provider drops.
        </p>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/dashboard")}
            className="lp2-btn lp2-btn--fill"
          >
            Open dashboard
            <span className="material-symbols-outlined text-[18px]">
              arrow_forward
            </span>
          </button>
          <a
            href="https://github.com/serenhope/9router#readme"
            target="_blank"
            rel="noopener noreferrer"
            className="lp2-btn lp2-btn--soft"
          >
            Read the docs
          </a>
        </div>

        <p className="mt-6 text-[12.5px] font-medium text-[var(--md-on-surface-variant)]">
          Free · MIT licensed · runs locally in one process
        </p>
      </div>

      {/* endpoint console */}
      <div className="lp2-card mx-auto mt-14 max-w-4xl px-5 py-6 md:px-8">
        <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0 flex-1">
            <p className="text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--md-on-surface-variant)]">
              Your unified endpoint
            </p>
            <div className="lp2-field mt-3 flex items-center justify-between gap-3 py-3 pl-4 pr-2">
              <code className="truncate font-mono text-[13px] font-medium text-[var(--neo-ink)] md:text-sm">
                {endpoint}
              </code>
              <button
                type="button"
                onClick={copy}
                className="shrink-0 rounded-full bg-[var(--md-primary)] px-4 py-2 text-[12px] font-semibold text-[var(--md-on-primary)]"
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-7 md:gap-8">
            {STATS.map(([value, label]) => (
              <div key={label}>
                <p className="text-2xl font-bold leading-none tracking-[-0.03em] text-[var(--neo-ink)]">
                  {value}
                </p>
                <p className="mt-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)]">
                  {label}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="mx-auto mt-6 flex max-w-4xl flex-wrap items-center justify-center gap-2">
        {PROVIDERS.map((name) => (
          <span key={name} className="lp2-chip">
            {name}
          </span>
        ))}
        <span className="lp2-chip">+ more</span>
      </div>
    </section>
  );
}
