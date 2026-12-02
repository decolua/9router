"use client";

const COLS = [
  {
    title: "Product",
    links: [
      ["Dashboard", "/dashboard"],
      ["Providers", "/dashboard/providers"],
      ["Combos", "/dashboard/combos"],
      ["Usage", "/dashboard/usage"],
    ],
  },
  {
    title: "Developers",
    links: [
      ["Endpoint", "/dashboard/endpoint"],
      ["Logs", "/dashboard/logs"],
      ["Error log", "/dashboard/error-log"],
      ["Settings", "/dashboard/settings"],
    ],
  },
  {
    title: "Project",
    links: [
      ["GitHub", "https://github.com/serenhope/9router"],
      ["Issues", "https://github.com/serenhope/9router/issues"],
      ["License", "https://github.com/serenhope/9router/blob/main/LICENSE"],
    ],
  },
];

export default function SiteFooter() {
  return (
    <footer className="mt-4 px-3 pb-5 sm:px-5">
      <div className="mx-auto w-full max-w-[1180px] rounded-[28px] bg-[var(--md-surface-container)] p-6 sm:p-8">
        <div className="grid gap-8 md:grid-cols-[1.2fr_2fr]">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="grid h-10 w-10 place-items-center rounded-[14px] bg-[var(--md-primary)] text-[var(--md-on-primary)]">
                <span className="material-symbols-outlined text-[21px]">hub</span>
              </span>
              <div className="leading-none">
                <div className="text-[15px] font-semibold text-[var(--md-on-surface)]">9Router</div>
                <div className="mt-1 text-[10px] font-medium uppercase tracking-[0.16em] text-[var(--md-on-surface-variant)]">AI gateway</div>
              </div>
            </div>
            <p className="mt-3 max-w-[30ch] text-[12.5px] leading-relaxed text-[var(--md-on-surface-variant)]">
              One endpoint for 40+ model providers. Open source, self-hosted, yours.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-6 sm:grid-cols-3">
            {COLS.map((c) => (
              <div key={c.title}>
                <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                  {c.title}
                </div>
                <ul className="mt-2.5 space-y-1.5">
                  {c.links.map(([label, href]) => (
                    <li key={label}>
                      <a
                        href={href}
                        className="rounded-md text-[12.5px] font-medium text-[var(--md-on-surface)] transition-colors hover:text-[var(--md-primary)]"
                      >
                        {label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-7 flex flex-col gap-2 border-t border-[var(--md-outline-variant)] pt-4 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-[11.5px] text-[var(--md-on-surface-variant)]">© {new Date().getFullYear()} 9Router · MIT licensed</span>
          <span className="text-[11.5px] text-[var(--md-on-surface-variant)]">Built for people who are tired of six API keys.</span>
        </div>
      </div>
    </footer>
  );
}
