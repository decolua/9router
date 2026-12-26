"use client";

import { useMemo } from "react";

// Hexagonal lattice graph of connected providers, with deterministic organic
// jitter and cross-links like an Obsidian/Notion graph view. Pure SVG, no
// timers, no canvas, no external assets. Visual only; Usage numbers untouched.
const VIEW_W = 560;
const VIEW_H = 440;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
const HEX_SIZE = 40;
const SQRT3 = Math.sqrt(3);

// Axial hex coordinates for rings 1 and 2 (18 slots around the hub).
const HEX_SLOTS = (() => {
  const slots = [];
  for (let q = -2; q <= 2; q++) {
    for (let r = -2; r <= 2; r++) {
      const dist = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));
      if (dist >= 1 && dist <= 2) slots.push({ q, r, dist });
    }
  }
  slots.sort((a, b) => a.dist - b.dist || a.q - b.q || a.r - b.r);
  return slots;
})();

function hashOf(str) {
  let h = 2166136261;
  const s = String(str || "p");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hexPoints(cx, cy, radius) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + radius * Math.cos(a)).toFixed(1)},${(cy + radius * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function splitLabel(name) {
  const s = String(name || "provider").trim();
  if (s.length <= 12) return [s];
  const words = s.split(/[\s@]+/).flatMap((w) => w.length > 12 ? [w.slice(0, 12), w.slice(12)] : [w]);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length <= 12) {
      cur = (cur + " " + w).trim();
    } else {
      if (cur) lines.push(cur);
      cur = w.length > 12 ? w.slice(0, 12) : w;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 2).map((l, i, arr) => (i === 1 && arr.length === 2 && l.length > 12 ? l.slice(0, 12) : l));
}

export default function ProviderGraph({ providers = [], activeRequests = [], lastProvider = "" }) {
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
    }).slice(0, 18);
  }, [providers]);

  const nodes = useMemo(() => rows.map((p, i) => {
    const slot = HEX_SLOTS[i];
    const h = hashOf(p.id || p.name);
    const jitterX = (h % 29) - 14;
    const jitterY = ((h >>> 5) % 29) - 14;
    return {
      provider: p,
      x: CX + HEX_SIZE * 1.5 * slot.q + jitterX,
      y: CY + HEX_SIZE * SQRT3 * (slot.r + slot.q / 2) + jitterY,
      active: activeSet.has(p.id) || activeSet.has(p.name) || activeSet.has(p.displayName),
      logo: `/providers/v10/${p.id}.png`,
    };
  }), [rows, activeSet]);

  const crossLinks = useMemo(() => {
    const links = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dist = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
        if (dist > 150) continue;
        const h = hashOf(`${nodes[i].provider.id}|${nodes[j].provider.id}`);
        if (h % 3 === 0) links.push([nodes[i], nodes[j]]);
      }
    }
    return links;
  }, [nodes]);

  return (
    <section className="pg-graph neo-panel" aria-label="Provider graph">
      <header className="pg-head">
        <div>
          <h2 data-reveal-title>Provider graph</h2>
          <p>Connected providers orbit 9Router on a hexagonal lattice. Active routes highlight in coral.</p>
        </div>
        <span className="pg-count">{rows.length} nodes</span>
      </header>
      {nodes.length === 0 ? (
        <p className="pg-empty">No providers connected yet.</p>
      ) : (
        <>
          <div className="pg-canvas">
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={`Hexagonal graph of ${nodes.length} connected providers`}>
              <g className="pg-edges">
                {nodes.map((n) => (
                  <line key={n.provider.id || n.provider.name} x1={CX} y1={CY} x2={n.x} y2={n.y} className={n.active ? "pg-edge is-active" : "pg-edge"} />
                ))}
                {crossLinks.map(([a, b]) => (
                  <line key={`${a.provider.id}-${b.provider.id}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="pg-cross" />
                ))}
              </g>
              <g className="pg-nodes">
                {nodes.map((n) => {
                  const key = n.provider.id || n.provider.name;
                  return (
                    <g key={key} className="pg-node">
                      <title>{`${n.provider.name}${n.active ? ", active" : ", idle"}`}</title>
                      <polygon points={hexPoints(n.x + 3, n.y + 3, 29)} className="pg-hex-shadow" />
                      <polygon points={hexPoints(n.x, n.y, 29)} className={n.active ? "pg-hex is-active" : "pg-hex"} />
                      <text x={n.x} y={n.y + 6} textAnchor="middle" className="pg-initial" aria-hidden="true">{String(n.provider.name || "P").slice(0, 1).toUpperCase()}</text>
                      <image href={n.logo} x={n.x - 13} y={n.y - 13} width="26" height="26" preserveAspectRatio="xMidYMid meet" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                      {splitLabel(n.provider.name).map((line, li) => (
                        <text key={li} x={n.x} y={n.y + 44 + li * 15} textAnchor="middle" className="pg-label">{line}</text>
                      ))}
                    </g>
                  );
                })}
              </g>
              <g className="pg-hub">
                <title>9Router hub</title>
                <polygon points={hexPoints(CX + 4, CY + 4, 46)} className="pg-hex-shadow" />
                <polygon points={hexPoints(CX, CY, 46)} className="pg-hub-hex" />
                <image href="/providers/v11/9router-logo.png" x={CX - 17} y={CY - 26} width="34" height="34" preserveAspectRatio="xMidYMid meet" />
                <text x={CX} y={CY + 24} textAnchor="middle" className="pg-hub-label">9Router</text>
              </g>
            </svg>
          </div>
          <footer className="pg-legend">
            <span><i className="pg-dot is-active" />Active route</span>
            <span><i className="pg-dot" />Connected</span>
            <span className="pg-note">Visual only</span>
          </footer>
        </>
      )}
    </section>
  );
}
