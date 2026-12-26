"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AI_PROVIDERS, FREE_PROVIDERS } from "@/shared/constants/providers";

// Provider universe: concentric orbit rings around the 9Router hub.
// Connected accounts occupy the inner rings and catalog providers can fill
// the outer discovery ring. Pure SVG, no timers or external assets.
const VIEW_W = 800;
const VIEW_H = 620;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
const HUB_R = 52;
const NODE_R = 27;
const MEMORY_RING = 292;
const SPEED = Math.PI / 180;

const RINGS = [
  { r: 112, count: 6, start: -90 },
  { r: 185, count: 12, start: -75 },
  { r: 255, count: 18, start: -82 },
];

const CAPACITY = RINGS.reduce((sum, ring) => sum + ring.count, 0);

function hexPoints(cx, cy, radius) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + radius * Math.cos(a)).toFixed(1)},${(cy + radius * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function slotAt(index) {
  let left = index;
  for (const ring of RINGS) {
    if (left < ring.count) return { ring, angle: ring.start + left * (360 / ring.count) };
    left -= ring.count;
  }
  const ring = RINGS[RINGS.length - 1];
  return { ring, angle: ring.start + (left % ring.count) * (360 / ring.count) };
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

const LATTICE = (() => {
  const cells = [];
  const r = 40;
  const sqrt3 = Math.sqrt(3);
  for (let q = -6; q <= 6; q++) {
    for (let row = -6; row <= 6; row++) {
      const x = CX + r * 1.5 * q;
      const y = CY + r * sqrt3 * (row + q / 2);
      if (x < -r || x > VIEW_W + r || y < -r || y > VIEW_H + r) continue;
      cells.push({ x, y, points: hexPoints(x, y, r) });
    }
  }
  return cells;
})();

const MEMORY_TICKS = Array.from({ length: 18 }, (_, i) => pointAt(MEMORY_RING, -90 + i * 20));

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
  if (s.length <= 13) return [s];
  const words = s.split(/[\s@]+/).flatMap((w) => (w.length > 13 ? [w.slice(0, 13), w.slice(13)] : [w]));
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length <= 13) {
      cur = (cur + " " + w).trim();
    } else {
      if (cur) lines.push(cur);
      cur = w.length > 13 ? w.slice(0, 13) : w;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 2);
}

export default function ProviderGraph({ providers = [], activeRequests = [], lastProvider = "" }) {
  const [memoryOn, setMemoryOn] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [showCatalog, setShowCatalog] = useState(false);
  const [viewMode, setViewMode] = useState("orbit");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [selected, setSelected] = useState(null);
  const [zoom, setZoom] = useState(100);
  const [pulseOn, setPulseOn] = useState(false);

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
    }).slice(0, CAPACITY);
  }, [providers]);

  const connectedNodes = useMemo(() => rows.map((p, i) => {
    const slot = slotAt(i);
    const pos = pointAt(slot.ring.r, slot.angle);
    const displayName = providerNameOf(p);
    return {
      key: p.id || p.nodeName || p.name,
      id: p.id,
      provider: p,
      displayName,
      x: pos.x,
      y: pos.y,
      angle: slot.angle,
      ring: slot.ring.r,
      active: activeSet.has(p.id) || activeSet.has(displayName) || activeSet.has(p.name),
      connected: true,
      logo: `/providers/v10/${p.id}.png`,
    };
  }), [rows, activeSet]);

  const catalogNodes = useMemo(() => {
    if (!showCatalog) return [];
    const used = new Set(connectedNodes.map((n) => String(n.id || n.displayName).toLowerCase()));
    const freeSlots = Math.max(0, CAPACITY - connectedNodes.length);
    const catalog = Object.values({ ...AI_PROVIDERS, ...FREE_PROVIDERS })
      .filter((p) => p && p.id && p.name && !p.hidden)
      .filter((p) => !used.has(String(p.id).toLowerCase()) && !used.has(String(p.name).toLowerCase()))
      .slice(0, Math.min(freeSlots, 18));
    return catalog.map((p, i) => {
      const slot = slotAt(connectedNodes.length + i);
      const pos = pointAt(slot.ring.r, slot.angle);
      return {
        key: `catalog:${p.id}`,
        id: p.id,
        provider: p,
        displayName: p.name,
        x: pos.x,
        y: pos.y,
        angle: slot.angle,
        ring: slot.ring.r,
        active: false,
        connected: false,
        logo: `/providers/v10/${p.id}.png`,
      };
    });
  }, [showCatalog, connectedNodes]);

  const allNodes = useMemo(() => [...connectedNodes, ...catalogNodes], [connectedNodes, catalogNodes]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (n) => {
      if (statusFilter === "active" && !n.active) return false;
      if (statusFilter === "idle" && n.active) return false;
      if (!q) return true;
      return String(n.displayName).toLowerCase().includes(q) || String(n.id || "").toLowerCase().includes(q);
    };
  }, [query, statusFilter]);

  const visibleNodes = useMemo(() => allNodes.filter(matches), [allNodes, matches]);
  const visibleKeys = useMemo(() => new Set(visibleNodes.map((n) => n.key)), [visibleNodes]);

  // Memory links follow the orbit arcs between adjacent connected nodes.
  const memoryArcs = useMemo(() => {
    if (!memoryOn) return [];
    const arcs = [];
    for (const ring of RINGS) {
      const onRing = connectedNodes.filter((n) => n.ring === ring.r && visibleKeys.has(n.key)).sort((a, b) => a.angle - b.angle);
      for (let i = 0; i < onRing.length - 1; i++) {
        arcs.push({ r: ring.r, a1: onRing[i].angle, a2: onRing[i + 1].angle });
      }
      if (onRing.length > 2) {
        arcs.push({ r: ring.r, a1: onRing[onRing.length - 1].angle, a2: onRing[0].angle + 360 });
      }
    }
    return arcs;
  }, [connectedNodes, memoryOn, visibleKeys]);

  const selectedNode = useMemo(
    () => allNodes.find((n) => n.key === selected) || null,
    [allNodes, selected]
  );

  const activeCount = connectedNodes.filter((n) => n.active).length;

  return (
    <section className="pg-graph neo-panel" aria-label="Provider universe graph">
      <header className="pg-head">
        <div>
          <h2 data-reveal-title>Provider universe</h2>
          <p>Connected providers orbit 9Router on three rings. Search, filter, zoom, inspect a node or reveal the full catalog orbit.</p>
        </div>
        <div className="pg-head-actions">
          <span className="pg-count">{connectedNodes.length} connected</span>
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

      <div className="pg-stats">
        <span><strong>{connectedNodes.length}</strong> connected</span>
        <span><strong>{activeCount}</strong> active now</span>
        <span><strong>{RINGS.length}</strong> orbits</span>
        <span><strong>{memoryArcs.length}</strong> memory links</span>
      </div>

      <div className="pg-toolbar">
        <div className="pg-segment" role="group" aria-label="View mode">
          <button type="button" className={viewMode === "orbit" ? "is-on" : ""} onClick={() => setViewMode("orbit")}>Orbit</button>
          <button type="button" className={viewMode === "roster" ? "is-on" : ""} onClick={() => setViewMode("roster")}>Roster</button>
        </div>
        <input
          type="search"
          className="pg-search"
          placeholder="Filter providers"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter providers"
        />
        <div className="pg-segment" role="group" aria-label="Status filter">
          {["all", "active", "idle"].map((s) => (
            <button key={s} type="button" className={statusFilter === s ? "is-on" : ""} onClick={() => setStatusFilter(s)}>
              {s === "all" ? "All" : s === "active" ? "Active" : "Idle"}
            </button>
          ))}
        </div>
      </div>

      <div className="pg-switches">
        <button type="button" className={showCatalog ? "pg-chip is-on" : "pg-chip"} onClick={() => setShowCatalog(!showCatalog)} aria-pressed={showCatalog}>
          <i className="pg-dot" /> Catalog orbit ({catalogNodes.length || "+"})
        </button>
        <button type="button" className={pulseOn ? "pg-chip is-on" : "pg-chip"} onClick={() => setPulseOn(!pulseOn)} aria-pressed={pulseOn}>
          <i className="pg-dot" /> Live pulse
        </button>
        {viewMode === "orbit" && (
          <div className="pg-zoom" role="group" aria-label="Zoom">
            <button type="button" onClick={() => setZoom((z) => Math.max(75, z - 15))} aria-label="Zoom out">−</button>
            <span>{zoom}%</span>
            <button type="button" onClick={() => setZoom((z) => Math.min(160, z + 15))} aria-label="Zoom in">+</button>
            <button type="button" onClick={() => setZoom(100)}>Reset</button>
          </div>
        )}
      </div>

      {connectedNodes.length === 0 && !showCatalog ? (
        <p className="pg-empty">No providers connected yet. Enable Catalog orbit to explore available providers.</p>
      ) : viewMode === "roster" ? (
        <div className="pg-roster">
          {visibleNodes.length === 0 ? (
            <p className="pg-empty">No providers match this filter.</p>
          ) : (
            visibleNodes.map((n) => (
              <button
                key={n.key}
                type="button"
                className={selected === n.key ? "pg-roster-row is-selected" : "pg-roster-row"}
                onClick={() => setSelected(n.key)}
              >
                <img src={n.logo} alt="" className="pg-roster-logo" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                <span className="pg-roster-name">{n.displayName}</span>
                <span className="pg-roster-meta">Ring {RINGS.findIndex((r) => r.r === n.ring) + 1}</span>
                <span className={n.active ? "pg-roster-state is-active" : "pg-roster-state"}>{n.active ? "Active" : n.connected ? "Connected" : "Catalog"}</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div className="pg-canvas">
          <div className="pg-canvas-inner" style={{ width: `${zoom}%` }}>
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={`Orbital hexagon graph of ${connectedNodes.length} connected providers`}>
              <g className="pg-lattice" aria-hidden="true">
                {LATTICE.map((c) => <polygon key={`${c.x},${c.y}`} points={c.points} />)}
                {RINGS.map((ring, i) => <circle key={ring.r} cx={CX} cy={CY} r={ring.r} className="pg-orbit is-track" data-ring={i + 1} />)}
                <circle cx={CX} cy={CY} r={MEMORY_RING} className={memoryOn ? "pg-orbit is-memory" : "pg-orbit"} />
                {memoryOn && MEMORY_TICKS.map((p, i) => (
                  <circle key={i} cx={p.x} cy={p.y} r="2.5" className="pg-mem-dot" />
                ))}
              </g>
              <g className="pg-edges">
                {connectedNodes.filter((n) => visibleKeys.has(n.key)).map((n) => (
                  <line key={n.key} x1={CX} y1={CY} x2={n.x} y2={n.y} className={n.active ? "pg-edge is-active" : "pg-edge"} />
                ))}
                {memoryArcs.map((arc, i) => (
                  <path key={i} d={arcPath(arc.r, arc.a1, arc.a2)} className="pg-arc" />
                ))}
              </g>
              <g className="pg-nodes">
                {allNodes.map((n) => {
                  const dimmed = !visibleKeys.has(n.key);
                  const isSelected = selected === n.key;
                  return (
                    <g
                      key={n.key}
                      className={`pg-node${n.active && pulseOn ? " is-pulsing" : ""}${dimmed ? " is-dimmed" : ""}${isSelected ? " is-selected" : ""}${n.connected ? "" : " is-catalog"}`}
                      onClick={() => setSelected(n.key)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(n.key); } }}
                    >
                      <title>{`${n.displayName}${n.active ? ", active" : n.connected ? ", connected" : ", available in catalog"}`}</title>
                      {isSelected && <polygon points={hexPoints(n.x, n.y, NODE_R + 6)} className="pg-select-ring" />}
                      <polygon points={hexPoints(n.x + 3, n.y + 3, NODE_R)} className="pg-hex-shadow" />
                      <polygon points={hexPoints(n.x, n.y, NODE_R)} className={n.active ? "pg-hex is-active" : "pg-hex"} />
                      <text x={n.x} y={n.y + 6} textAnchor="middle" className="pg-initial" aria-hidden="true">{String(n.displayName || "P").slice(0, 1).toUpperCase()}</text>
                      <rect x={n.x - 15} y={n.y - 15} width="30" height="30" rx="7" className="pg-logo-plate" />
                      <image href={n.logo} x={n.x - 13} y={n.y - 13} width="26" height="26" preserveAspectRatio="xMidYMid meet" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                      {splitLabel(n.displayName).map((line, li) => (
                        <text key={li} x={n.x} y={n.y + 42 + li * 15} textAnchor="middle" className="pg-label">{line}</text>
                      ))}
                    </g>
                  );
                })}
              </g>
              <g className="pg-hub">
                <title>9Router hub</title>
                <polygon points={hexPoints(CX + 4, CY + 4, HUB_R)} className="pg-hex-shadow" />
                <polygon points={hexPoints(CX, CY, HUB_R)} className="pg-hub-hex" />
                <rect x={CX - 21} y={CY - 33} width="42" height="42" rx="9" className="pg-logo-plate" />
                <image href="/providers/v11/9router-logo.png" x={CX - 19} y={CY - 30} width="38" height="38" preserveAspectRatio="xMidYMid meet" />
                <text x={CX} y={CY + 30} textAnchor="middle" className="pg-hub-label">9Router</text>
              </g>
            </svg>
          </div>
        </div>
      )}

      {selectedNode && (
        <div className="pg-inspector">
          <div className="pg-inspector-main">
            <img src={selectedNode.logo} alt="" className="pg-inspector-logo" onError={(e) => { e.currentTarget.style.display = "none"; }} />
            <div>
              <strong>{selectedNode.displayName}</strong>
              <span>
                {selectedNode.connected ? "Connected" : "Available in catalog"} · Ring {RINGS.findIndex((r) => r.r === selectedNode.ring) + 1} · {selectedNode.active ? "Active now" : "Idle"}
              </span>
            </div>
          </div>
          <div className="pg-inspector-actions">
            <Link className="pg-inspector-link" href={selectedNode.connected ? `/dashboard/providers/${encodeURIComponent(selectedNode.id || selectedNode.key)}` : `/dashboard/providers/new?provider=${encodeURIComponent(selectedNode.id || "")}`}>
              {selectedNode.connected ? "Open connection" : "Connect provider"}
            </Link>
            <button type="button" className="pg-inspector-close" onClick={() => setSelected(null)} aria-label="Close details">×</button>
          </div>
        </div>
      )}

      <footer className="pg-legend">
        <span><i className="pg-dot is-active" />Active route</span>
        <span><i className="pg-dot" />Connected</span>
        <span><i className="pg-dot is-catalog" />Catalog</span>
        <span className="pg-note">{memoryOn ? "Memory on, orbit links saved in 9Router" : "Visual only"}</span>
      </footer>
    </section>
  );
}
