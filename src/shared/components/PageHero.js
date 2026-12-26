"use client";

import { usePathname } from "next/navigation";
import { PAGE_HERO_COPY } from "./pageHeroCopy";

// Uniform page introduction rendered above menu content. Each menu supplies
// its own eyebrow, headline and description in pageHeroCopy.js.
export default function PageHero() {
  const pathname = usePathname();
  const copy = PAGE_HERO_COPY[pathname];
  if (!copy) return null;

  return (
    <header className="st-hero">
      <div className="st-hero-copy">
        <p className="st-eyebrow">{copy.eyebrow}</p>
        <h1 data-reveal-title className="st-title">{copy.title}</h1>
        <p className="st-sub">{copy.subtitle}</p>
      </div>
    </header>
  );
}
