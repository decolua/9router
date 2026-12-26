"use client";

import { useMemo } from "react";

// Obsidian/Notion-style node-link graph of connected providers. Pure SVG,
// deterministic layout, no timers, no canvas, no external assets. Visual only;
// Usage numbers stay untouched.
const VIEW_W = 480;
const VIEW_H = 320;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
const NODE_W = 96;
const NODE_H = 38;

function shortName(name) {
  const s = String(name || "provider");
  return s.length > 13 ? s.slice(0, 13) : s;
}

function layout(count) {
  if (count <= 0) return [];
  const inner = count <= 8 ? count : 8;
  const outer = count - inner;
  const points = [];
  for (let i = 0; i < inner; i++) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / inner;
    points.push({
      x: CX + Math.cos(angle) * (count <= 8 ? 122 : 112),
      y: CY + Math.sin(angle) * (count <= 8 ? 88 : 80),
    });
  }
  for (let i = 0; i < outer; i++) {
    const angle = -Math.PI / 2 + ((i + 0.5) * 2 * Math.PI) / outer;
    points.push({
      x: CX + Math.cos(angle) * 178,
      y: CY + Math.sin(angle) * 122,
    });
  }
  return points;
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
    }).slice(0, 24);
  }, [providers]);

  const points = useMemo(() => layout(rows.length), [rows.length]);
  const nodes = rows.map((p, i) => ({
    provider: p,
    point: points[i],
    active: activeSet.has(p.id) || activeSet.has(p.name) || activeSet.has(p.displayName),
  }));

  return (
    <section className="pg-graph neo-panel" aria-label="Provider graph">
      <header className="pg-head">
        <div>
          <h2 data-reveal-title>Provider graph</h2>
          <p>Each line links a connected provider to 9Router. Active routes highlight in coral.</p>
        </div>
        <span className="pg-count">{rows.length} nodes</span>
      </header>
      {nodes.length === 0 ? (
        <p className="pg-empty">No providers connected yet.</p>
      ) : (
        <>
          <div className="pg-canvas">
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={`Graph of ${nodes.length} connected providers`}>
              <g className="pg-edges">
                {nodes.map(({ provider, point, active }) => (
                  <line
                    key={provider.id || provider.name}
                    x1={CX}
                    y1={CY}
                    x2={point.x}
                    y2={point.y}
                    className={active ? "pg-edge is-active" : "pg-edge"}
                  />
                ))}
              </g>
              <g className="pg-nodes">
                {nodes.map(({ provider, point, active }) => {
                  const x = point.x - NODE_W / 2;
                  const y = point.y - NODE_H / 2;
                  return (
                    <g key={provider.id || provider.name} className="pg-node">
                      <title>{`${provider.name}${active ? ", active" : ", idle"}`}</title>
                      <rect x={x + 2} y={y + 2} width={NODE_W} height={NODE_H} rx="5" className="pg-shadow" />
                      <rect x={x} y={y} width={NODE_W} height={NODE_H} rx="5" className={active ? "pg-box is-active" : "pg-box"} />
                      <text x={point.x} y={point.y + 4} textAnchor="middle" className="pg-label">{shortName(provider.name)}</text>
                    </g>
                  );
                })}
              </g>
              <g className="pg-hub">
                <title>9Router hub</title>
                <rect x={CX - 60 + 3} y={CY - 22 + 3} width="120" height="44" rx="5" className="pg-shadow" />
                <rect x={CX - 60} y={CY - 22} width="120" height="44" rx="5" className="pg-hub-box" />
                <text x={CX} y={CY + 4} textAnchor="middle" className="pg-hub-label">9Router</text>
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
