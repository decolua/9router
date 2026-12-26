"use client";

import { useEffect, useMemo, useState } from "react";
import { AI_PROVIDERS, FREE_PROVIDERS } from "@/shared/constants/providers";

// Hexagonal "universe" graph of connected providers. Nodes sit exactly on
// concentric orbit rings, and memory links follow the ring arcs instead of
// random chords. Native 9router memory state persists in dashboard settings.
// Pure SVG, no timers, no canvas, no external assets. Visual only.
const VIEW_W = 560;
const VIEW_H = 440;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;

const RINGS = [
  { r: 118, count: 6, start: -90 },
  { r: 170, count: 12, start: -75 },
];
const MEMORY_RING = 210;
const SPEED = Math.PI / 180;

function hexPoints(cx, cy, radius) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + radius * Math.cos(a)).toFixed(1)},${(cy + radius * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function slotAt(index) {
  const first = RINGS[0].count;
  if (index < first) {
    const ring = RINGS[0];
    return { ring, angle: ring.start + index * (360 / ring.count) };
  }
  const ring = RINGS[1];
  const offset = index - first;
  return { ring, angle: ring.start + (offset % ring.count) * (360 / ring.count) };
}

function pointAt(radius, angle) {
  const a = angle * SPEED;
  return { x: CX + Math.cos(a) * radius, y: CY + Math.sin(a) * radius };
}

function arcPath(radius, a1, a2) {
  const p1 = pointAt(radius, a1);
  const p2 = pointAt(radius, a2);
  const delta = ((a2 - a1) % 360 + 360) % 360;
  const largeArc = delta > 180 ? 1 : 0;
  return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} A ${radius} ${radius} 0 ${largeArc} 1 ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
}

// Faint honeycomb backdrop, generated once.
const LATTICE = (() => {
  const cells = [];
  const r = 36;
  const sqrt3 = Math.sqrt(3);
  for (let q = -4; q <= 4; q++) {
    for (let row = -4; row <= 4; row++) {
      const x = CX + r * 1.5 * q;
      const y = CY + r * sqrt3 * (row + q / 2);
      if (x < -r || x > VIEW_W + r || y < -r || y > VIEW_H + r) continue;
      cells.push({ x, y, points: hexPoints(x, y, r) });
    }
  }
  return cells;
})();

const MEMORY_TICKS = Array.from({ length: 12 }, (_, i) => pointAt(MEMORY_RING, -90 + i * 30));

// Connections carry an account/session label in `name` (for example an email
// or GitHub handle). Show the canonical provider name instead, falling back to
// custom node names only when the id is not in the provider catalog.
function providerNameOf(p) {
  return (
    AI_PROVIDERS[p?.id]?.name ||
    FREE_PROVIDERS[p?.id]?.name ||
    p?.nodeName ||
    p?.name ||
    p?.id ||
    "Provider"
  );
}

function splitLabel(name) {
  const s = String(name || "provider").trim();
  if (s.length <= 12) return [s];
  const words = s.split(/[\s@]+/).flatMap((w) => (w.length > 12 ? [w.slice(0, 12), w.slice(12)] : [w]));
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
  return lines.slice(0, 2);
}

export default function ProviderGraph({ providers = [], activeRequests = [], lastProvider = "" }) {
  const [memoryOn, setMemoryOn] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && d) setMemoryOn(d.usageGraphMemory === true); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  async function toggleMemory() {
    if (memoryBusy) return;
    const next = !memoryOn;
    setMemoryOn(next);
    setMemoryBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usageGraphMemory: next }),
      });
      if (!res.ok) throw new Error("save failed");
    } catch {
      setMemoryOn(!next);
    } finally {
      setMemoryBusy(false);
    }
  }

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
      const key = p.id || p.nodeName || p.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, RINGS[0].count + RINGS[1].count);
  }, [providers]);

  const nodes = useMemo(() => rows.map((p, i) => {
    const slot = slotAt(i);
    const pos = pointAt(slot.ring.r, slot.angle);
    const displayName = providerNameOf(p);
    return {
      provider: p,
      displayName,
      x: pos.x,
      y: pos.y,
      angle: slot.angle,
      ring: slot.ring.r,
      active: activeSet.has(p.id) || activeSet.has(displayName) || activeSet.has(p.name),
      logo: `/providers/v10/${p.id}.png`,
    };
  }), [rows, activeSet]);

  // Memory links follow the orbit arcs between adjacent nodes on the same ring.
  const memoryArcs = useMemo(() => {
    if (!memoryOn) return [];
    const arcs = [];
    for (const ring of RINGS) {
      const onRing = nodes.filter((n) => n.ring === ring.r).sort((a, b) => a.angle - b.angle);
      for (let i = 0; i < onRing.length - 1; i++) {
        arcs.push({ r: ring.r, a1: onRing[i].angle, a2: onRing[i + 1].angle });
      }
      if (onRing.length > 2) {
        arcs.push({ r: ring.r, a1: onRing[onRing.length - 1].angle, a2: onRing[0].angle + 360 });
      }
    }
    return arcs;
  }, [nodes, memoryOn]);

  return (
    <section className="pg-graph neo-panel" aria-label="Provider universe graph">
      <header className="pg-head">
        <div>
          <h2 data-reveal-title>Provider universe</h2>
          <p>Each connected provider sits on a concentric orbit ring around 9Router. Provider logos and names stay readable on every hexagon, while memory links follow the ring arcs.</p>
        </div>
        <div className="pg-head-actions">
          <span className="pg-count">{rows.length} nodes</span>
          <button
            type="button"
            className={memoryOn ? "pg-memory-btn is-on" : "pg-memory-btn"}
            onClick={toggleMemory}
            disabled={memoryBusy}
            aria-pressed={memoryOn}
          >
            <i className="pg-dot" />
            {memoryOn ? "Memory on" : "Enable memory"}
          </button>
        </div>
      </header>
      {nodes.length === 0 ? (
        <p className="pg-empty">No providers connected yet.</p>
      ) : (
        <>
          <div className="pg-canvas">
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={`Orbital hexagon graph of ${nodes.length} connected providers`}>
              <g className="pg-lattice" aria-hidden="true">
                {LATTICE.map((c) => <polygon key={`${c.x},${c.y}`} points={c.points} />)}
                {RINGS.map((ring) => <circle key={ring.r} cx={CX} cy={CY} r={ring.r} className="pg-orbit is-track" />)}
                <circle cx={CX} cy={CY} r={MEMORY_RING} className={memoryOn ? "pg-orbit is-memory" : "pg-orbit"} />
                {memoryOn && MEMORY_TICKS.map((p, i) => (
                  <circle key={i} cx={p.x} cy={p.y} r="2.5" className="pg-mem-dot" />
                ))}
              </g>
              <g className="pg-edges">
                {nodes.map((n) => (
                  <line key={n.provider.id || n.provider.name} x1={CX} y1={CY} x2={n.x} y2={n.y} className={n.active ? "pg-edge is-active" : "pg-edge"} />
                ))}
                {memoryArcs.map((arc, i) => (
                  <path key={i} d={arcPath(arc.r, arc.a1, arc.a2)} className="pg-arc" />
                ))}
              </g>
              <g className="pg-nodes">
                {nodes.map((n) => {
                  const key = n.provider.id || n.provider.name;
                  return (
                    <g key={key} className="pg-node">
                      <title>{`${n.displayName}${n.active ? ", active" : ", idle"}`}</title>
                      <polygon points={hexPoints(n.x + 3, n.y + 3, 28)} className="pg-hex-shadow" />
                      <polygon points={hexPoints(n.x, n.y, 28)} className={n.active ? "pg-hex is-active" : "pg-hex"} />
                      <text x={n.x} y={n.y + 6} textAnchor="middle" className="pg-initial" aria-hidden="true">{String(n.displayName || "P").slice(0, 1).toUpperCase()}</text>
                      <image href={n.logo} x={n.x - 13} y={n.y - 13} width="26" height="26" preserveAspectRatio="xMidYMid meet" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                      {splitLabel(n.displayName).map((line, li) => (
                        <text key={li} x={n.x} y={n.y + 43 + li * 15} textAnchor="middle" className="pg-label">{line}</text>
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
            <span className="pg-note">{memoryOn ? "Memory on, orbit links saved in 9Router" : "Visual only"}</span>
          </footer>
        </>
      )}
    </section>
  );
}
