"use client";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

const steps = [
  ["01", "Install 9Router", "Run one command to start the server instantly."],
  ["02", "Connect providers", "Add providers and API keys in the web dashboard."],
  ["03", "Route requests", "Point your CLI tools to http://localhost:20128."],
];

export default function GetStarted() {
  const { copied, copy } = useCopyToClipboard();
  const handleCopy = (text) => copy(text, "landing");

  return (
    <section id="get-started" className="relative px-6 py-16 md:py-24">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1/2 -z-10 h-[30rem] -translate-y-1/2"
        style={{
          background:
            "radial-gradient(60% 60% at 50% 50%, color-mix(in srgb, var(--md-primary-container) 55%, transparent), transparent 72%)",
          filter: "blur(20px)",
        }}
      />

      <div className="mx-auto max-w-7xl">
        <div
          data-reveal
          className="mb-10 flex flex-col gap-6 pb-8 md:flex-row md:items-end md:justify-between"
        >
          <div>
            <span className="lg-glass inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--md-primary)]" />
              quick start / 03 steps
            </span>
            <h2 className="mt-5 max-w-2xl text-4xl font-black leading-[1.05] tracking-tight md:text-6xl">
              From zero to routed in{" "}
              <span className="lg-grad">30 seconds.</span>
            </h2>
            <div className="lg-rule mt-5" />
          </div>
          <p className="max-w-md text-base font-medium leading-relaxed text-[var(--md-on-surface-variant)] md:text-lg">
            One endpoint for your AI tools. Install once, configure in the dashboard, and keep
            building.
          </p>
        </div>

        <div className="grid items-stretch gap-6 lg:grid-cols-2">
          <div data-reveal-group className="grid auto-rows-fr gap-4 sm:grid-cols-3 lg:grid-cols-1">
            {steps.map(([number, title, description], i) => (
              <article
                key={number}
                className="lg-tile flex min-h-36 items-start gap-4 p-5 md:p-6"
                data-tilt={i === 0 ? "" : undefined}
              >
                <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[var(--md-primary)] to-[#9d7bff] text-lg font-black text-white shadow-[0_14px_28px_-16px_rgba(103,80,164,0.9)]">
                  {number}
                </span>
                <div>
                  <h3 className="text-lg font-black md:text-xl">{title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--md-on-surface-variant)]">
                    {description}
                  </p>
                </div>
              </article>
            ))}
          </div>

          <div
            data-reveal
            className="relative flex min-w-0 flex-col overflow-hidden rounded-[26px]"
            style={{
              background: "linear-gradient(165deg, #1b1528 0%, #16111f 55%, #120e1b 100%)",
              color: "#ece7f6",
              border: "1px solid rgba(255,255,255,0.12)",
              boxShadow: "0 34px 80px -40px rgba(23,19,31,0.85)",
            }}
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full"
              style={{
                background:
                  "radial-gradient(circle, rgba(157,123,255,0.55) 0%, transparent 68%)",
                filter: "blur(10px)",
              }}
            />
            <div className="relative flex items-center gap-2 border-b border-white/10 bg-white/[0.04] px-4 py-3">
              <span className="size-2.5 rounded-full bg-[#eb5360]" />
              <span className="size-2.5 rounded-full bg-[#f5c451]" />
              <span className="size-2.5 rounded-full bg-[#63d18b]" />
              <span className="ml-2 font-mono text-xs font-bold uppercase tracking-wider text-white/70">
                terminal / 9router
              </span>
              <span className="ml-auto font-mono text-[10px] font-bold uppercase text-[#8ee6a8]">
                ready
              </span>
            </div>

            <div className="relative flex flex-1 flex-col justify-center overflow-x-auto p-5 font-mono text-xs leading-relaxed sm:p-7 sm:text-sm">
              <button
                type="button"
                className="group mb-5 flex w-full items-center gap-2 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-left text-[#ece7f6] transition-colors hover:bg-white/[0.12]"
                onClick={() => handleCopy("npx 9router")}
                aria-label="Copy npx 9router command"
              >
                <span className="text-[#9d7bff]">$</span>
                <span>npx 9router</span>
                <span className="ml-auto text-xs text-[#c9b8ff] opacity-100 sm:opacity-0 sm:group-hover:opacity-100">
                  {copied === "landing" ? "Copied" : "Copy"}
                </span>
              </button>
              <div className="mb-6 text-white/55">
                <span className="text-[#9d7bff]">&gt;</span> Starting 9Router...
                <br />
                <span className="text-[#9d7bff]">&gt;</span> Server running on{" "}
                <span className="text-[#8ee6a8]">http://localhost:20128</span>
                <br />
                <span className="text-[#9d7bff]">&gt;</span> Dashboard:{" "}
                <span className="text-[#8ee6a8]">http://localhost:20128/dashboard</span>
                <br />
                <span className="text-[#ff9dbc]">&gt;</span> Ready to route!
              </div>
              <div className="mb-4 border-t border-white/10 pt-4 text-xs text-white/45">
                <span className="material-symbols-outlined align-[-2px] text-[12px] leading-none">
                  tune
                </span>{" "}
                Configure providers in dashboard or use environment variables
              </div>
              <div className="text-xs text-white/45">
                <span className="font-bold text-[#c9b8ff]">Data Location:</span>
                <br />
                macOS/Linux: ~/.9router/db/data.sqlite
                <br />
                Windows: %APPDATA%/9router/db/data.sqlite
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
