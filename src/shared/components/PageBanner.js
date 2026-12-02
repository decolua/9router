"use client";

import { usePathname } from "next/navigation";
import { getPageInfo } from "./Header";

/**
 * PageBanner — the headline owner for every dashboard menu.
 *
 * V2 shell anatomy: the top bar is a utility strip only (menu, search, status),
 * and the page itself opens with this tonal banner. Because the banner is
 * rendered by the layout instead of by each route, every menu gets the same
 * title scale, the same eyebrow, the same breadcrumb chips and the same block
 * offset — a page can no longer style its own heading differently.
 */
export default function PageBanner() {
  const pathname = usePathname();
  if (!pathname || !pathname.startsWith("/dashboard")) return null;
  const info = getPageInfo(pathname) || {};
  if (!info.title) return null;

  const crumbs = Array.isArray(info.breadcrumbs) ? info.breadcrumbs : [];
  const trail = crumbs.filter((c) => c && c.label).slice(-2);

  return (
    <section className="v2-banner" aria-label="Page header">
      <div className="min-w-0">
        <span className="v2-banner-eyebrow">
          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
            {info.icon || "dashboard"}
          </span>
          9router · {trail.length ? trail[trail.length - 1].label : "Workspace"}
        </span>
        <h2 className="v2-banner-title">{info.title}</h2>
        {info.description ? <p className="v2-banner-desc">{info.description}</p> : null}
      </div>
      <div className="v2-banner-chips">
        {trail.map((c, i) => (
          <span key={`${c.label}-${i}`} className="v2-chip">
            {c.icon ? <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{c.icon}</span> : null}
            {c.label}
          </span>
        ))}
      </div>
    </section>
  );
}
