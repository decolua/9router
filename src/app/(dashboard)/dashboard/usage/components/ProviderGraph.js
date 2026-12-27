"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AI_PROVIDERS, FREE_PROVIDERS } from "@/shared/constants/providers";

// Simple force-directed graph: no rings, no orbits. Providers gather around
// the 9Router hub and saved models sit near the provider that called them,
// like a linked note graph. All motion is a small white dot travelling along
// the curved links.
const VIEW_W = 840;
const VIEW_H = 760;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
const HUB_R = 42;

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < String(s || "").length; i++) {
    h ^= String(s).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed) {
  let s = seed >>> 0 || 1337;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function curveBetween(x1, y1, x2, y2, bend = 24) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const side = Math.sin((Math.atan2(dy, dx) + 1.1) * 2) >= 0 ? 1 : -1;
  const qx = (x1 + x2) / 2 - (dy / len) * bend * side;
  const qy = (y1 + y2) / 2 + (dx / len) * bend * side;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

function providerNameOf(p) {
  return AI_PROVIDERS[p?.id]?.name || FREE_PROVIDERS[p?.id]?.name || p?.nodeName || p?.name || p?.id || "Provider";
}

function splitLabel(name, width = 13) {
  const s = String(name || "provider").trim();
  if (s.length <= width) return [s];
  const words = s.split(/[\s@/:.-]+/).flatMap((w) => (w.length > width ? [w.slice(0, width), w.slice(width)] : [w]));
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length <= width) {
      cur = (cur + " " + w).trim();
    } else {
      if (cur) lines.push(cur);
      cur = w.length > width ? w.slice(0, width) : w;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 2);
}

const DOT_GRID = (() => {
  const dots = [];
  for (let x = 28; x < VIEW_W; x += 32) {
    for (let y = 28; y < VIEW_H; y += 32) dots.push({ x, y });
  }
  return dots;
})();

function relaxLayout(items) {
  const rng = seededRandom(hashString(items.map((n) => n.key).join("|")));
  const nodes = items.map((n, i) => {
    const angle = i * 2.399963 + rng() * 0.8;
    const radius = 150 + rng() * 190;
    return {
      ...n,
      x: CX + Math.cos(angle) * radius * 1.12,
      y: CY + Math.sin(angle) * radius * 0.94,
      vx: 0,
      vy: 0,
    };
  });
  for (let step = 0; step < 110; step++) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        const d2 = dx * dx + dy * dy + 1;
        if (d2 > 36000) continue;
        const d = Math.sqrt(d2);
        const force = 1700 / d2;
        a.vx += (dx / d) * force;
        a.vy += (dy / d) * force;
        b.vx -= (dx / d) * force;
        b.vy -= (dy / d) * force;
      }
      const hx = a.x - CX;
      const hy = a.y - CY;
      const hd = Math.hypot(hx, hy) || 1;
      const clear = a.kind === "provider" ? 132 : 168;
      if (hd < clear) {
        const f = (clear - hd) * 0.06;
        a.vx += (hx / hd) * f;
        a.vy += (hy / hd) * f;
      }
      if (a.kind === "provider") {
        const target = 210 + (hashString(a.key) % 11) * 13;
        const f = (target - hd) * 0.004;
        a.vx -= (hx / hd) * f;
        a.vy -= (hy / hd) * f;
      } else {
        const parent = nodes.find(
          (p) => p.kind === "provider" && (p.id === a.provider || p.displayName === a.provider || p.key === a.provider)
        );
        if (parent) {
          const pdx = parent.x - a.x;
          const pdy = parent.y - a.y;
          const pd = Math.hypot(pdx, pdy) || 1;
          const f = (pd - 88) * 0.01;
          a.vx += (pdx / pd) * f;
          a.vy += (pdy / pd) * f;
        } else {
          const f = (265 - hd) * 0.004;
          a.vx -= (hx / hd) * f;
          a.vy -= (hy / hd) * f;
        }
      }
      a.vx *= 0.78;
      a.vy *= 0.78;
      a.x = Math.max(58, Math.min(VIEW_W - 58, a.x + a.vx));
      a.y = Math.max(46, Math.min(VIEW_H - 62, a.y + a.vy));
    }
  }
  return nodes;
}

export default function ProviderGraph({ providers = [], activeRequests = [], lastProvider = "" }) {
  const [memories, setMemories] = useState([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);

  useEffect(() => {
    let live = true;
    fetch("/api/usage/memory", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && Array.isArray(d?.items)) setMemories(d.items); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const activeSet = useMemo(() => {
    const set = new Set();
    if (lastProvider) set.add(lastProvider);
    for (const a of activeRequests) {
      if (a.provider) set.add(a.provider);
      if (a.providerName) set.add(a.providerName);
    }
    return set;
  }, [activeRequests, lastProvider]);

  const connectedNodes = useMemo(() => {
    const seen = new Set();
    return providers.filter((p) => {
      const key = p.id || p.nodeName || p.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 36).map((p, i) => {
      const displayName = providerNameOf(p);
      return {
        key: p.id || p.nodeName || p.name,
        id: p.id,
        displayName,
        kind: "provider",
        group: (i % 3) + 1,
        slot: i + 1,
        active: activeSet.has(p.id) || activeSet.has(displayName) || activeSet.has(p.name),
        logo: `/providers/v10/${p.id}.png`,
      };
    });
  }, [providers, activeSet]);

  const memoryNodes = useMemo(() => memories.slice(0, 36).map((m) => {
    const label = String(m.model || m.provider || "model");
    const active = activeSet.has(String(m.provider || "")) ||
      activeRequests.some((a) => a.model === m.model || a.resolvedModel === m.model || a.model === label);
    return {
      key: `memory:${m.key}`,
      label,
      provider: m.provider,
      requests: m.requests,
      kind: "model",
      active,
    };
  }), [memories, activeSet, activeRequests]);

  const graph = useMemo(
    () => relaxLayout([...connectedNodes, ...memoryNodes]),
    [connectedNodes, memoryNodes]
  );
  const providerMap = useMemo(() => new Map(graph.filter((n) => n.kind === "provider").map((n) => [n.key, n])), [graph]);
  const nodeByKey = useMemo(() => new Map(graph.map((n) => [n.key, n])), [graph]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (n) => !q || String(n.displayName).toLowerCase().includes(q) || String(n.id || "").toLowerCase().includes(q);
  }, [query]);
  const visibleNodes = useMemo(() => graph.filter((n) => n.kind === "provider" && matches(n)), [graph, matches]);
  const visibleKeys = useMemo(() => new Set([...visibleNodes.map((n) => n.key), ...graph.filter((n) => n.kind === "model").map((n) => n.key)]), [visibleNodes, graph]);

  const selectedNode = useMemo(() => nodeByKey.get(selected) || null, [nodeByKey, selected]);
  const activeCount = connectedNodes.filter((n) => n.active).length;
  const hubActive = activeCount > 0 || activeRequests.length > 0 || Boolean(lastProvider);

  const links = useMemo(() => {
    const out = [];
    for (const n of graph) {
      if (n.kind === "provider") {
        const d = curveBetween(CX, CY, n.x, n.y, n.active ? 30 : 16);
        out.push({ key: `hub-${n.key}`, d, active: n.active, kind: "provider", dur: "2.4s" });
      } else {
        const parent = graph.find(
          (p) => p.kind === "provider" && (p.id === n.provider || p.displayName === n.provider || p.key === n.provider)
        );
        const target = parent || { x: CX, y: CY };
        const d = curveBetween(target.x, target.y, n.x, n.y, 24);
        out.push({ key: `model-${n.key}`, d, active: Boolean(n.active), kind: "model", dur: "3.2s" });
      }
    }
    return out;
  }, [graph]);

  // Faint links between nearby nodes give the graph its connected web look.
  const crossLinks = useMemo(() => {
    const out = [];
    for (let i = 0; i < graph.length; i++) {
      for (let j = i + 1; j < graph.length; j++) {
        const a = graph[i];
        const b = graph[j];
        if (a.kind === "model" && b.kind === "model") continue;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < 165) out.push({ key: `${a.key}|${b.key}`, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
      }
    }
    return out.slice(0, 28);
  }, [graph]);

  const groupCounts = [1, 2, 3].map((g) => ({ group: g, count: connectedNodes.filter((n) => n.group === g).length }));
  const tones = ["is-yellow", "is-sky", "is-mint"];

  return (
    <section className="pu-shell pu-motion" aria-label="Providers">
      <header className="pu-mast">
        <div className="pu-mast-copy">
          <h2 data-reveal-title>Providers</h2>
        </div>
        <div className="pu-mast-actions">
          <span className="pu-count-tag">{connectedNodes.length} connected · {activeCount} active</span>
        </div>
      </header>

      <div className="pu-readout">
        <div className="pu-figure">
          <span className="pu-figure-label">Connected</span>
          <strong>{connectedNodes.length}</strong>
        </div>
        <div className="pu-figure">
          <span className="pu-figure-label">Active now</span>
          <strong>{activeCount}</strong>
        </div>
        <div className="pu-figure">
          <span className="pu-figure-label">Connections</span>
          <strong>{graph.length}</strong>
        </div>
        <div className="pu-figure">
          <span className="pu-figure-label">Saved models</span>
          <strong>{memoryNodes.length}</strong>
        </div>
      </div>

      <div className="pu-toolbar">
        <input
          type="search"
          className="pu-search"
          placeholder="Filter providers"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter providers"
        />
      </div>

      <div className="pu-body">
        <div className="pu-stage">
          <div className="pu-stage-inner">
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label={`Graph of ${connectedNodes.length} connected providers and ${memoryNodes.length} saved models`}>
              <g className="pg-backdrop" aria-hidden="true">
                {DOT_GRID.map((d, i) => <circle key={i} cx={d.x} cy={d.y} r="1.4" className="pg-grid-dot" />)}
              </g>
              <g aria-hidden="true">
                {crossLinks.map((l) => (
                  <line key={l.key} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} className="pg-cross" />
                ))}
                {links.map((l) => (
                  <g key={l.key}>
                    <path d={l.d} className={`pg-edge ${l.kind === "model" ? "is-model" : ""}${l.active ? " is-active" : ""}`} />
                    {l.active && (
                      <circle r="3.4" className="pg-flow-dot">
                        <animateMotion dur={l.dur} repeatCount="indefinite" path={l.d} />
                      </circle>
                    )}
                  </g>
                ))}
              </g>

              <g className={`pg-hub${hubActive ? " is-active" : ""}`}>
                <title>9Router{hubActive ? ", active" : ""}</title>
                <circle cx={CX} cy={CY} r={HUB_R + 8} className="pg-hub-ring" />
                <circle cx={CX + 2} cy={CY + 2} r={HUB_R} className="pg-hub-shadow" />
                <circle cx={CX} cy={CY} r={HUB_R} className="pg-hub-core" />
                <image href="/providers/v11/9router-logo.png" x={CX - 19} y={CY - 28} width="38" height="38" preserveAspectRatio="xMidYMid meet" />
                <text x={CX} y={CY + 28} textAnchor="middle" className="pg-hub-label">9Router</text>
              </g>

              {graph.map((n) => {
                const dimmed = !visibleKeys.has(n.key);
                if (n.kind === "model") {
                  return (
                    <g key={n.key} transform={`translate(${n.x.toFixed(1)} ${n.y.toFixed(1)})`} className={`pg-node is-model${n.active ? " is-active" : ""}${dimmed ? " is-dimmed" : ""}`}>
                      <title>{`${n.label}${n.active ? ", active" : ""}`}</title>
                      {n.active && <circle r="16" className="pg-model-active-ring" />}
                      <circle cx="1.5" cy="1.5" r="11" className="pg-node-shadow" />
                      <circle r="11" className="pg-model-core" />
                      <text x="0" y="25" textAnchor="middle" className="pg-label is-model">{splitLabel(n.label, 14)[0]}</text>
                    </g>
                  );
                }
                const isSelected = selected === n.key;
                return (
                  <g
                    key={n.key}
                    transform={`translate(${n.x.toFixed(1)} ${n.y.toFixed(1)})`}
                    className={`pg-node${n.active ? " is-active" : ""}${dimmed ? " is-dimmed" : ""}${isSelected ? " is-selected" : ""}`}
                    onClick={() => setSelected(n.key)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(n.key); } }}
                  >
                    <title>{`${n.displayName}${n.active ? ", active" : ", connected"}`}</title>
                    {isSelected && <circle r="26" className="pg-select-ring" />}
                    {n.active && <circle r="22" className="pg-active-ring" />}
                    <circle cx="2" cy="2" r="18" className="pg-node-shadow" />
                    <circle r="18" className="pg-provider-core" />
                    <image href={n.logo} x="-11" y="-11" width="22" height="22" preserveAspectRatio="xMidYMid meet" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                    {splitLabel(n.displayName).map((line, li) => (
                      <text key={li} x="0" y={31 + li * 13} textAnchor="middle" className="pg-label">{line}</text>
                    ))}
                  </g>
                );
              })}
            </svg>
          </div>
        </div>

        <aside className="pu-rail">
          <div className="pu-card">
            <div className="pu-card-head">
              <h3>Groups</h3>
            </div>
            <div className="pu-load-list">
              {groupCounts.map((g, i) => (
                <div key={g.group} className="pu-load-row">
                  <span className="pu-load-meta">
                    <strong>{String(g.group).padStart(2, "0")} Group {g.group}</strong>
                    <span>{g.count}</span>
                  </span>
                  <span className="pu-meter">
                    <i className={`pu-meter-fill ${tones[i]}`} style={{ width: `${Math.min(100, (g.count / Math.max(1, connectedNodes.length)) * 100)}%` }} />
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="pu-card">
            <div className="pu-card-head">
              <h3>Traffic</h3>
            </div>
            <div className="pu-signal-list">
              <div className="pu-signal-row"><span>Active routes</span><strong>{activeCount}</strong></div>
              <div className="pu-signal-row"><span>Last provider</span><strong className="pu-signal-value">{lastProvider || "None recorded"}</strong></div>
              <div className="pu-signal-row"><span>Connections</span><strong>{graph.length}</strong></div>
              <div className="pu-signal-row"><span>Saved models</span><strong>{memoryNodes.length}</strong></div>
            </div>
          </div>

          <div className="pu-card pu-detail">
            <div className="pu-card-head">
              <h3>Details</h3>
            </div>
            {selectedNode && selectedNode.kind === "provider" ? (
              <>
                <div className="pu-detail-identity">
                  <img src={selectedNode.logo} alt="" className="pu-detail-logo" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                  <div>
                    <strong>{selectedNode.displayName}</strong>
                    <span>Connected</span>
                  </div>
                </div>
                <div className="pu-detail-tags">
                  <span>Group {String(selectedNode.group).padStart(2, "0")}</span>
                  <span>Slot {String(selectedNode.slot).padStart(2, "0")}</span>
                  <span>{selectedNode.active ? "Active now" : "Idle"}</span>
                </div>
                <div className="pu-detail-actions">
                  <Link className="pu-action" href={`/dashboard/providers/${encodeURIComponent(selectedNode.id || selectedNode.key)}`}>Open connection</Link>
                  <button type="button" className="pu-close" onClick={() => setSelected(null)} aria-label="Close details">×</button>
                </div>
              </>
            ) : null}
          </div>

        </aside>
      </div>

      <div className="pu-roster-merged">
        <div className="pu-card-head">
          <h3>Provider list</h3>
        </div>
        <div className="pu-roster">
          {visibleNodes.length === 0 && memoryNodes.length === 0 ? (
            <p className="pu-empty">No providers or models recorded yet.</p>
          ) : (
            <>
              {visibleNodes.map((n) => (
                <button
                  key={n.key}
                  type="button"
                  className={selected === n.key ? "pu-roster-row is-selected" : "pu-roster-row"}
                  onClick={() => setSelected(n.key)}
                >
                  <img src={n.logo} alt="" className="pu-roster-logo" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                  <span className="pu-roster-name">{n.displayName}</span>
                  <span className="pu-roster-meta">Group {String(n.group).padStart(2, "0")}</span>
                  <span className={n.active ? "pu-roster-state is-active" : "pu-roster-state"}>{n.active ? "Active" : "Connected"}</span>
                </button>
              ))}
              {memoryNodes.map((m) => (
                <div key={m.key} className="pu-roster-row is-memory">
                  <i className="pu-memory-dot" />
                  <span className="pu-roster-name" title={m.label}>{m.label}</span>
                  <span className="pu-roster-meta">{m.requests} req</span>
                  <span className="pu-roster-state is-memory">Model</span>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
