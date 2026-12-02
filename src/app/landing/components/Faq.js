"use client";
import { useState } from "react";

const QA = [
  {
    q: "Is 9Router really free?",
    a: "Yes. It is open source and self-hosted — you only pay the upstream providers you connect. There is no hosted plan, no seat count, no request cap.",
  },
  {
    q: "Where do my provider keys live?",
    a: "Encrypted in 9Router's local database on your own machine. They are decrypted per-request in memory and never returned to a browser session.",
  },
  {
    q: "How does failover decide?",
    a: "Each combo keeps an ordered ladder. On 429, 5xx or timeout the router advances to the next healthy entry, and it temporarily deprioritises anything that just failed.",
  },
  {
    q: "Can I keep my existing model names?",
    a: "Yes. Vendor model ids pass through untouched. Add \"auto\" when you want the router to choose by cost and health.",
  },
  {
    q: "Does streaming still work?",
    a: "SSE is passed through byte-for-byte, including tool-call deltas, so streaming UIs behave exactly as before.",
  },
];

export default function Faq() {
  const [open, setOpen] = useState(0);

  return (
    <section id="faq" className="mt-10 grid gap-3 sm:mt-14 lg:grid-cols-[0.6fr_1.4fr]">
      <div className="lg:pr-6">
        <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--md-primary)]">FAQ</span>
        <h2 className="mt-1.5 text-[26px] font-semibold leading-tight tracking-[-0.03em] text-[var(--md-on-surface)] sm:text-[32px]">
          Questions worth asking
        </h2>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--md-on-surface-variant)]">
          Still stuck? Open an issue — the repo is small enough that maintainers answer.
        </p>
      </div>

      <div className="grid gap-2">
        {QA.map((item, i) => {
          const active = open === i;
          return (
            <div
              key={item.q}
              className={`overflow-hidden rounded-[20px] transition-colors ${
                active ? "bg-[var(--md-primary-container)]" : "bg-[var(--md-surface-container)]"
              }`}
            >
              <button
                onClick={() => setOpen(active ? -1 : i)}
                className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
              >
                <span className={`text-[13.5px] font-semibold ${active ? "text-[var(--md-on-primary-container)]" : "text-[var(--md-on-surface)]"}`}>
                  {item.q}
                </span>
                <span
                  className={`grid h-7 w-7 shrink-0 place-items-center rounded-full transition-transform ${
                    active
                      ? "rotate-180 bg-[var(--md-primary)] text-[var(--md-on-primary)]"
                      : "bg-[var(--md-surface-container-highest)] text-[var(--md-on-surface-variant)]"
                  }`}
                >
                  <span className="material-symbols-outlined text-[18px]">expand_more</span>
                </span>
              </button>
              {active && (
                <p className="px-5 pb-4 text-[12.5px] leading-relaxed text-[var(--md-on-primary-container)]/85">
                  {item.a}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
