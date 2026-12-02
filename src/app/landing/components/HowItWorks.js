"use client";

export default function HowItWorks() {
  return (
    <section className="py-24 border-y-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)]" id="how-it-works">
      <div className="max-w-7xl mx-auto px-6">
        <div data-reveal className="mb-16">
          <span className="inline-block border-2 border-[var(--neo-ink)] bg-[var(--md-primary-container)] px-3 py-1 text-xs font-extrabold uppercase tracking-[0.12em] shadow-[3px_3px_0_var(--neo-ink)]">Three clear steps</span>
          <h2 className="mt-5 text-3xl md:text-4xl font-black mb-4">How 9Router Works</h2>
          <p className="text-[var(--md-on-surface-variant)] max-w-xl text-lg font-medium">
            Data flows seamlessly from your application through our intelligent routing layer to the best provider for the job.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-8 relative">
          <div data-connector className="hidden md:block absolute top-12 left-[16%] right-[16%] border-t-4 border-dashed border-[var(--neo-ink)] -z-10 origin-left"></div>

          <div data-reveal className="flex flex-col gap-6 relative group">
            <div className="w-24 h-24 border-2 border-[var(--neo-ink)] bg-[#d9f2f4] flex items-center justify-center shadow-[5px_5px_0_var(--neo-ink)] group-hover:-translate-y-1 transition-transform z-10 mx-auto md:mx-0">
              <span className="material-symbols-outlined text-4xl text-[var(--neo-ink)]">devices</span>
            </div>
            <div>
              <h3 className="text-xl font-black mb-2">1. CLI &amp; SDKs</h3>
              <p className="text-sm text-[var(--md-on-surface-variant)]">
                Your requests start from your favorite tools or our unified SDK. Just change the base URL.
              </p>
            </div>
          </div>

          <div data-reveal className="flex flex-col gap-6 relative group md:items-center md:text-center">
            <div className="w-24 h-24 border-2 border-[var(--neo-ink)] bg-[var(--md-secondary-container)] flex items-center justify-center shadow-[5px_5px_0_var(--neo-ink)] group-hover:-translate-y-1 transition-transform z-10 mx-auto">
              <span className="material-symbols-outlined text-4xl text-[var(--neo-ink)]">alt_route</span>
            </div>
            <div>
              <h3 className="text-xl font-black mb-2">2. 9Router Hub</h3>
              <p className="text-sm text-[var(--md-on-surface-variant)]">
                Our engine analyzes the prompt, checks provider health, and routes for lowest latency or cost.
              </p>
            </div>
          </div>

          <div data-reveal className="flex flex-col gap-6 relative group md:items-end md:text-right">
            <div className="w-24 h-24 border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] flex items-center justify-center shadow-[5px_5px_0_var(--neo-ink)] group-hover:-translate-y-1 transition-transform z-10 mx-auto md:mx-0">
              <div className="grid grid-cols-2 gap-2">
                <div className="w-6 h-6 border-2 border-[var(--neo-ink)] bg-[var(--md-primary)]"></div>
                <div className="w-6 h-6 border-2 border-[var(--neo-ink)] bg-[var(--md-info-container)]"></div>
                <div className="w-6 h-6 border-2 border-[var(--neo-ink)] bg-[var(--md-primary-container)]"></div>
                <div className="w-6 h-6 border-2 border-[var(--neo-ink)] bg-[var(--md-secondary-container)]"></div>
              </div>
            </div>
            <div>
              <h3 className="text-xl font-black mb-2">3. AI Providers</h3>
              <p className="text-sm text-[var(--md-on-surface-variant)]">
                The request is fulfilled by OpenAI, Anthropic, Gemini, or others instantly.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
