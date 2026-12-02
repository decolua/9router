"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";

const LINKS = [
  ["Features", "#features"],
  ["How it works", "#how-it-works"],
  ["Docs", "https://github.com/serenhope/9router#readme"],
  ["GitHub", "https://github.com/serenhope/9router"],
];

export default function Navigation() {
  const [open, setOpen] = useState(false);
  const router = useRouter();

  return (
    <header className="fixed inset-x-0 top-3 z-50 px-4">
      <nav className="lp2-card-high mx-auto flex h-16 max-w-5xl items-center justify-between gap-3 pl-4 pr-3 md:pl-5">
        <button
          type="button"
          onClick={() => router.push("/")}
          className="flex items-center gap-2.5 bg-transparent p-0"
          aria-label="9Router home"
        >
          <Image
            src="/providers/v11/9router-logo.png"
            alt=""
            width={32}
            height={32}
            className="size-8 object-contain"
            priority
            unoptimized
          />
          <span className="text-[17px] font-bold tracking-[-0.02em] text-[var(--neo-ink)]">
            9Router
          </span>
        </button>

        <div className="hidden items-center gap-0.5 md:flex">
          {LINKS.map(([label, href]) => (
            <a
              key={label}
              href={href}
              className="lp2-navlink"
              {...(href.startsWith("http")
                ? { target: "_blank", rel: "noopener noreferrer" }
                : {})}
            >
              {label}
            </a>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => router.push("/dashboard")}
            className="lp2-btn lp2-btn--fill lp2-btn--sm hidden sm:inline-flex"
          >
            Open dashboard
          </button>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="lp2-btn lp2-btn--soft lp2-btn--sm md:hidden"
            aria-expanded={open}
            aria-label={open ? "Close menu" : "Open menu"}
          >
            <span className="material-symbols-outlined text-[20px]">
              {open ? "close" : "menu"}
            </span>
          </button>
        </div>
      </nav>

      {open && (
        <div className="lp2-card-high mx-auto mt-2 flex max-w-5xl flex-col gap-1 p-3 md:hidden">
          {LINKS.map(([label, href]) => (
            <a
              key={label}
              href={href}
              onClick={() => setOpen(false)}
              className="lp2-navlink w-full justify-start"
              {...(href.startsWith("http")
                ? { target: "_blank", rel: "noopener noreferrer" }
                : {})}
            >
              {label}
            </a>
          ))}
          <button
            type="button"
            onClick={() => router.push("/dashboard")}
            className="lp2-btn lp2-btn--fill mt-1"
          >
            Open dashboard
          </button>
        </div>
      )}
    </header>
  );
}
