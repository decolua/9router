"use client";

const STEPS = [
  {
    icon: "devices",
    title: "1. CLI & SDKs",
    desc: "Your requests start from your favorite tools or our unified SDK. Just change the base URL.",
    align: "md:items-start md:text-left",
    ring: "from-[#cfe9f7] to-[#e9e2ff]",
  },
  {
    icon: "alt_route",
    title: "2. 9Router Hub",
    desc: "Our engine analyzes the prompt, checks provider health, and routes for lowest latency or cost.",
    align: "md:items-center md:text-center",
    ring: "from-[#e9e2ff] to-[#ffd9e6]",
  },
  {
    icon: "workspaces",
    title: "3. AI Providers",
    desc: "The request is fulfilled by OpenAI, Anthropic, Gemini, or others instantly.",
    align: "md:items-end md:text-right",
    ring: "from-[#fff0c9] to-[#d9f2f4]",
  },
];

export default function HowItWorks() {
  return (
    <section className="relative px-6 py-24" id="how-it-works">
      <div className="mx-auto max-w-7xl">
        <div data-reveal className="mb-16">
          <span className="lg-glass inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--md-primary)]" />
            three clear steps
          </span>
          <h2 className="mt-5 text-3xl font-black md:text-4xl">How 9Router Works</h2>
          <div className="lg-rule mt-4" />
          <p className="mt-4 max-w-xl text-lg font-medium text-[var(--md-on-surface-variant)]">
            Data flows seamlessly from your application through our intelligent routing layer to the
            best provider for the job.
          </p>
        </div>

        <div className="relative grid grid-cols-1 gap-8 md:grid-cols-3">
          <div
            data-connector
            aria-hidden="true"
            className="absolute left-[16%] right-[16%] top-12 -z-10 hidden h-px origin-left md:block"
            style={{
              background:
                "linear-gradient(90deg, transparent, color-mix(in srgb, var(--md-primary) 45%, transparent) 18%, color-mix(in srgb, var(--md-primary) 45%, transparent) 82%, transparent)",
            }}
          />

          {STEPS.map((step, i) => (
            <div
              key={step.title}
              data-reveal
              className={`group relative flex flex-col gap-6 ${step.align}`}
              data-tilt={i === 1 ? "" : undefined}
            >
              <div className="relative">
                <div
                  aria-hidden="true"
                  className={`absolute inset-0 -z-10 rounded-[30px] bg-gradient-to-br ${step.ring} opacity-0 blur-xl transition-opacity duration-500 group-hover:opacity-90`}
                />
                <div
                  className={`flex size-24 items-center justify-center rounded-[28px] border border-[color-mix(in_srgb,var(--md-primary)_14%,transparent)] bg-gradient-to-br ${step.ring} shadow-[0_16px_34px_-24px_rgba(23,19,31,0.55)] transition-transform duration-500 group-hover:-translate-y-1.5`}
                >
                  <span className="material-symbols-outlined text-4xl text-[var(--neo-ink)]">
                    {step.icon}
                  </span>
                </div>
              </div>
              <div>
                <h3 className="mb-2 text-xl font-black">{step.title}</h3>
                <p className="text-sm leading-relaxed text-[var(--md-on-surface-variant)]">
                  {step.desc}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
