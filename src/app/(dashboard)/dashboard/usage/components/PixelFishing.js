"use client";

import { useMemo } from "react";

// Pixel-art fishing pond. Pure CSS keyframes on transform/opacity, no timers,
// no canvas, no external assets. Visual only; Usage numbers stay untouched.
const CATCHES = [
  { id: "fish", label: "fish" },
  { id: "sock", label: "sock" },
  { id: "sempak", label: "sempak" },
];

function catchFor(id, bucket = 0) {
  const key = `${id}|${bucket}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h = (h ^ (h >>> 13)) >>> 0;
  return CATCHES[h % CATCHES.length];
}

function CatchSprite({ kind }) {
  if (kind === "fish") {
    return (
      <svg viewBox="0 0 12 8" shapeRendering="crispEdges" aria-hidden="true">
        <path fill="#5A564E" d="M1 3h2V1h1v2h4V1h1v2h2v4H9v2H8V6H4v2H3V6H1z" />
        <rect x="8" y="3" width="1" height="1" fill="#F1EEE5" />
      </svg>
    );
  }
  if (kind === "sock") {
    return (
      <svg viewBox="0 0 8 10" shapeRendering="crispEdges" aria-hidden="true">
        <path fill="#FF7A59" d="M2 1h3v5h1v2H5v1H1V7h1z" />
        <rect x="2" y="1" width="3" height="1" fill="#F1EEE5" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 10 8" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#121212" d="M1 1h3v1h2V1h3v2H8v4H7V5H3v4H2V3H1z" />
      <rect x="4" y="2" width="2" height="1" fill="#F1EEE5" />
    </svg>
  );
}

function Angler({ provider, fishing, bucket }) {
  const caught = useMemo(() => catchFor(provider.id || provider.name || "p", bucket), [provider.id, provider.name, bucket]);
  return (
    <div className={`pf-slot ${fishing ? "is-fishing" : "is-sleeping"}`} title={`${provider.name}: ${fishing ? `fishing, caught ${caught.label}` : "sleeping"}`}>
      <div className="pf-water" />
      <div className="pf-angler">
        <svg viewBox="0 0 14 14" shapeRendering="crispEdges" aria-hidden="true">
          <rect x="4" y="1" width="5" height="1" fill="#121212" />
          <rect x="3" y="2" width="7" height="4" fill="#121212" />
          <rect x="4" y="3" width="1" height="1" fill="#F1EEE5" />
          <rect x="7" y="3" width="1" height="1" fill="#F1EEE5" />
          <rect x="4" y="6" width="5" height="4" fill="#FF7A59" />
          <rect x="2" y="7" width="2" height="1" fill="#121212" />
          <rect x="9" y="7" width="2" height="1" fill="#121212" />
          <rect x="4" y="10" width="2" height="2" fill="#121212" />
          <rect x="7" y="10" width="2" height="2" fill="#121212" />
        </svg>
        <div className="pf-rod" />
        <div className="pf-line" />
        <div className="pf-catch"><CatchSprite kind={caught.id} /></div>
        <div className="pf-zzz" aria-hidden="true">z</div>
      </div>
      <div className="pf-label" title={provider.name}>{provider.name}</div>
    </div>
  );
}

export default function PixelFishing({ providers = [], activeRequests = [], lastProvider = "" }) {
  const activeSet = useMemo(() => {
    const set = new Set();
    if (lastProvider) set.add(lastProvider);
    for (const a of activeRequests) {
      if (a.provider) set.add(a.provider);
      if (a.providerName) set.add(a.providerName);
    }
    return set;
  }, [activeRequests, lastProvider]);

  const rows = useMemo(() => {
    const seen = new Set();
    return providers.filter((p) => {
      const key = p.id || p.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 24);
  }, [providers]);

  // Rotate catches every minute on the stats-driven re-render, no extra timer.
  const bucket = Math.floor(Date.now() / 60000);
  return (
    <section className="pf-pond" aria-label="Provider fishing pond">
      <header className="pf-head">
        <div>
          <h2 data-reveal-title>Provider pond</h2>
          <p>Active providers fish, idle providers sleep. Catches are decorative.</p>
        </div>
        <span className="pf-count">{rows.length} anglers</span>
      </header>
      {rows.length === 0 ? (
        <p className="pf-empty">No providers connected yet.</p>
      ) : (
        <div className="pf-grid">
          {rows.map((p) => (
            <Angler
              key={p.id || p.name}
              provider={p}
              bucket={bucket}
              fishing={activeSet.has(p.id) || activeSet.has(p.name) || activeSet.has(p.displayName)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
