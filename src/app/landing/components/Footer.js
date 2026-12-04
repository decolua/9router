"use client";

import Image from "next/image";

const COLUMNS = [
  [
    "Product",
    [
      ["Features", "#features"],
      ["How it works", "#how-it-works"],
      ["Dashboard", "/dashboard"],
    ],
  ],
  [
    "Resources",
    [
      ["Documentation", "https://github.com/serenhope/9router#readme"],
      ["GitHub", "https://github.com/serenhope/9router"],
      ["Changelog", "https://github.com/serenhope/9router/commits/main"],
    ],
  ],
  ["Legal", [["MIT License", "https://github.com/serenhope/9router/blob/main/LICENSE"]]],
];

export default function Footer() {
  return (
    <footer className="px-5 pb-10 pt-4">
      <div className="lp2-card mx-auto max-w-6xl px-6 py-9 md:px-10 md:py-11">
        <div className="grid gap-10 md:grid-cols-[1.3fr_1fr_1fr_0.9fr] md:gap-8">
          <div>
            <a href="/" className="inline-flex items-center gap-2.5">
              <Image
                src="/providers/v11/9router-logo.png"
                alt=""
                width={36}
                height={36}
                className="size-9 object-contain"
                unoptimized
              />
              <span className="text-[19px] font-bold tracking-[-0.02em] text-[var(--md-on-surface)]">
                9Router
              </span>
            </a>
            <p className="mt-4 max-w-[15rem] text-[13.5px] leading-relaxed text-[var(--md-on-surface-variant)]">
              One endpoint in front of every AI provider. Free, open source, and
              entirely local.
            </p>
          </div>

          {COLUMNS.map(([title, links]) => (
            <div key={title}>
              <h4 className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                {title}
              </h4>
              <ul className="mt-3.5 flex flex-col gap-2.5">
                {links.map(([label, href]) => (
                  <li key={label}>
                    <a
                      href={href}
                      className="text-[13.5px] font-medium text-[var(--md-on-surface)] opacity-80 transition-opacity hover:opacity-100"
                      {...(href.startsWith("http")
                        ? { target: "_blank", rel: "noopener noreferrer" }
                        : {})}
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
    </footer>
  );
}
