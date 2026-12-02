"use client";
export default function HeroSection() {
  return (
    <section data-hero className="relative flex min-h-[82vh] items-center overflow-hidden px-6 pb-12 pt-32 md:min-h-[88vh] md:pt-36">
      <div data-parallax="slow" className="pointer-events-none absolute -right-10 top-32 hidden h-72 w-72 rotate-12 border-2 border-[var(--neo-ink)] bg-[var(--md-primary-container)] shadow-[8px_8px_0_var(--neo-ink)] lg:block" />
      <div className="relative z-10 mx-auto grid w-full max-w-7xl items-center gap-12 lg:grid-cols-[1.15fr_.85fr]">
        <div className="max-w-3xl">
          <h1 className="text-5xl font-black leading-[.98] tracking-[-0.055em] text-[var(--neo-ink)] sm:text-6xl md:text-7xl xl:text-[5.5rem]"><span className="block overflow-hidden pb-1"><span data-hero-line className="block">Every AI tool.</span></span><span className="mt-3 block overflow-hidden"><span data-hero-line className="inline-block -rotate-1 border-2 border-[var(--neo-ink)] bg-[var(--md-primary)] px-3 py-2 text-[var(--neo-ink)] shadow-[6px_6px_0_var(--neo-ink)]">One endpoint.</span></span></h1>
          <p data-hero-fade className="mt-8 max-w-2xl text-lg font-medium leading-relaxed text-[var(--md-on-surface-variant)] md:text-xl">A self-hosted AI proxy with a web dashboard. Connect providers once, then use Claude Code, OpenAI Codex, Cline, RooCode, and more through a single API.</p>
          <div data-hero-fade className="mt-9 flex flex-col gap-4 sm:flex-row">
            <a href="/dashboard" className="flex h-14 items-center justify-center gap-2 border-2 border-[var(--neo-ink)] bg-[var(--md-primary)] px-7 text-base font-extrabold text-[var(--neo-ink)] shadow-[5px_5px_0_var(--neo-ink)] transition-transform hover:translate-x-0.5 hover:translate-y-0.5 hover:shadow-[3px_3px_0_var(--neo-ink)]"><span className="material-symbols-outlined">login</span> Open dashboard <span>→</span></a>
            <a href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer" className="flex h-14 items-center justify-center gap-2 border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)] px-7 text-base font-extrabold text-[var(--neo-ink)] shadow-[5px_5px_0_var(--neo-ink)] transition-transform hover:translate-x-0.5 hover:translate-y-0.5 hover:shadow-[3px_3px_0_var(--neo-ink)]"><span className="material-symbols-outlined">terminal</span> Explore on GitHub ↗</a>
          </div>
        </div>
        <div data-hero-card className="relative mx-auto w-full max-w-lg lg:ml-auto">
          <div className="absolute -right-3 -top-4 z-10 rotate-6 border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] px-4 py-2 font-mono text-xs font-black shadow-[3px_3px_0_var(--neo-ink)]">ROUTE / REQUEST</div>
          <div className="border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)] shadow-[8px_8px_0_var(--neo-ink)]">
            <div className="flex items-center justify-between border-b-2 border-[var(--neo-ink)] bg-[var(--md-info-container)] px-4 py-3"><span className="font-mono text-xs font-black uppercase tracking-wider">request pipeline</span><span className="border-2 border-[var(--neo-ink)] bg-[var(--md-secondary-container)] px-2 py-1 font-mono text-[10px] font-bold">LIVE</span></div>
            <div className="space-y-3 p-5 font-mono text-xs sm:p-7 sm:text-sm">
              <div className="border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container)] p-4"><span className="text-[10px] font-bold uppercase tracking-widest text-[var(--md-on-surface-variant)]">Your app</span><div className="mt-2 font-bold">Claude Code <span className="text-[var(--md-primary)]">/</span> Cline <span className="text-[var(--md-primary)]">/</span> Codex</div></div>
              <div className="flex items-center gap-3 pl-5"><span className="h-5 border-l-2 border-dashed border-[var(--neo-ink)]"/><span className="text-[10px] font-bold uppercase">one API route ↓</span></div>
              <div className="border-2 border-[var(--neo-ink)] bg-[var(--neo-ink)] p-4 text-[var(--md-surface-container-lowest)] shadow-[4px_4px_0_var(--neo-ink)]"><span className="text-[10px] font-bold uppercase tracking-widest text-[var(--md-secondary-container)]">9Router</span><div className="mt-2 font-bold">localhost:20128/v1</div></div>
              <div className="flex items-center gap-3 pl-5"><span className="h-5 border-l-2 border-dashed border-[var(--neo-ink)]"/><span className="text-[10px] font-bold uppercase">pick provider ↓</span></div>
              <div className="grid grid-cols-3 gap-2 text-center text-[10px] font-black"><div className="border-2 border-[var(--neo-ink)] bg-[var(--md-primary)] p-3">ANTHROPIC</div><div className="border-2 border-[var(--neo-ink)] bg-[var(--md-primary-container)] p-3">OPENAI</div><div className="border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] p-3">GEMINI</div></div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
