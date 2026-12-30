"use client";

import { useMemo, useState, useEffect, useCallback, useRef } from "react";
import PropTypes from "prop-types";
import {
  ReactFlow,
  Handle,
  Position,
  Controls,
  BaseEdge,
  getBezierPath,
  useStore,
  useUpdateNodeInternals,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";
import {
  MAX_EDGE_PILLS,
  PILL_SCALE,
  TRANSIT_DUR_SEC,
  prepareEdgeFlowPills,
} from "./serviceKindIcons";

const MONO_FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
const BADGE_SHADOW_FILTER = "drop-shadow(0 1px 5px rgba(0,0,0,0.28))";

// Energy orbs + electric sparks along active edges
const KAME_PARTICLE_COUNT = 3;
const SPARK_COUNT = 2;

function getProviderConfig(providerId) {
  return AI_PROVIDERS[providerId] || { color: "#6b7280", name: providerId };
}

function getProviderImageUrl(providerId) {
  return getProviderIconSrc(providerId);
}

// Custom provider node - rectangle with image + name
function ProviderNode({ data }) {
  const { label, color, imageUrl, textIcon, active } = data;
  const [imgError, setImgError] = useState(false);
  return (
    <div
      className="flex items-center gap-2.5 px-4 py-2.5 rounded-[14px] border bg-surface transition-[border-color,box-shadow] duration-300"
      style={{
        borderColor: active ? color : "var(--color-border)",
        boxShadow: active ? `0 0 0 3px ${color}18, 0 0 22px ${color}38` : "none",
        minWidth: "150px",
      }}
    >
      <Handle type="target" position={Position.Top} id="top" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Bottom} id="bottom" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Left} id="left" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Right} id="right" className="!bg-transparent !border-0 !w-0 !h-0" />

      {/* Provider icon */}
      <div
        className="w-8 h-8 rounded-md flex items-center justify-center shrink-0"
        style={{ backgroundColor: `${color}15` }}
      >
        {imageUrl && !imgError ? (
          <img
            src={imageUrl}
            alt={label}
            className="w-6 h-6 rounded-sm object-contain"
            loading="lazy"
            decoding="async"
            onError={() => {
              const m = imageUrl?.match(/^\/providers\/([^/]+)\.png$/i);
              if (m) markProviderIconMissing(m[1]);
              setImgError(true);
            }}
          />
        ) : (
          <span className="text-sm font-bold" style={{ color }}>{textIcon}</span>
        )}
      </div>

      {/* Provider name */}
      <span className="text-sm font-medium truncate" style={{ color: active ? color : "var(--color-text-main)" }}>
        {label}
      </span>
      <span className="sr-only">{active ? "Active" : "Idle"}</span>

      {/* Active indicator */}
      {active && (
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-60" style={{ backgroundColor: color }} />
          <span className="relative inline-flex h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
        </span>
      )}
    </div>
  );
}

ProviderNode.propTypes = {
  data: PropTypes.object.isRequired,
};

function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return reduced;
}

// Center 9Router node — pulse/glow on card only (no expanding rings)
function RouterNode({ data }) {
  const powering = (data.activeCount || 0) > 0;
  return (
    <div
      className={`relative z-[1] flex items-center justify-center px-5 py-3 rounded-[16px] border min-w-[130px] ${
        powering
          ? "topology-router-core border-primary bg-gradient-to-br from-primary/25 via-amber-400/20 to-cyan-400/25"
          : "border-border bg-surface"
      }`}
    >
      {powering && <span aria-hidden className="topology-router-aura" />}
      <Handle type="source" position={Position.Top} id="top" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Bottom} id="bottom" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Left} id="left" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Right} id="right" className="!bg-transparent !border-0 !w-0 !h-0" />

      <img
        src="/favicon.svg"
        alt="9Router"
        className={`w-6 h-6 mr-2 ${powering ? "topology-router-icon" : ""}`}
        loading="lazy"
        decoding="async"
      />
      <span className={`text-sm font-bold ${powering ? "topology-router-label text-primary" : "text-text-main"}`}>
        9Router
      </span>
      {data.activeCount > 0 && (
        <span className="topology-router-badge ml-2 px-1.5 py-0.5 rounded-full bg-brand-600 text-white text-xs font-bold tabular-nums">
          {data.activeCount}
        </span>
      )}
    </div>
  );
}

RouterNode.propTypes = {
  data: PropTypes.object.isRequired,
};

function FlowCompactBadgeBody({ pill, transform }) {
  return (
    <g transform={transform}>
      <title>{pill.title}</title>
      <rect
        x={-pill.width / 2}
        y={-pill.height / 2}
        width={pill.width}
        height={pill.height}
        rx={pill.rx}
        fill="var(--color-surface)"
        stroke={pill.color}
        strokeWidth={pill.strokeWidth}
      />
      <rect
        x={-pill.width / 2 + pill.innerInset}
        y={-pill.height / 2 + pill.innerInset}
        width={pill.width - pill.innerInset * 2}
        height={pill.height - pill.innerInset * 2}
        rx={pill.innerRx}
        fill={pill.color}
        fillOpacity={pill.tintOpacity}
      />
      <g
        transform={`translate(${pill.iconX}, -6) scale(${pill.iconScale})`}
        fill="none"
        stroke={pill.color}
        color={pill.color}
      >
        {pill.iconElements.map((el, idx) => {
          const Tag = el.tag;
          return <Tag key={idx} {...el.attrs} />;
        })}
      </g>
      {pill.label && (
        <text
          x={pill.textX}
          y={0.5}
          dominantBaseline="central"
          fontSize={pill.fontSize}
          fontWeight={pill.fontWeight}
          fill="var(--color-text-main)"
          style={{ fontFamily: MONO_FONT_FAMILY }}
        >
          {pill.label}
        </text>
      )}
      {pill.countLabel && (
        <>
          <rect
            x={pill.countX}
            y={-pill.subBadgeHeight / 2}
            width={pill.countWidth}
            height={pill.subBadgeHeight}
            rx={pill.subBadgeRx}
            fill={pill.color}
            fillOpacity={0.24}
            stroke={pill.color}
            strokeWidth={0.9}
          />
          <text
            x={pill.countX + pill.countWidth / 2}
            y={0.5}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={pill.subBadgeFontSize}
            fontWeight={700}
            fill="var(--color-text-main)"
            style={{ fontFamily: MONO_FONT_FAMILY }}
          >
            {pill.countLabel}
          </text>
        </>
      )}
      {pill.overflowLabel && (
        <>
          <rect
            x={pill.overflowX}
            y={-pill.subBadgeHeight / 2}
            width={pill.overflowWidth}
            height={pill.subBadgeHeight}
            rx={pill.subBadgeRx}
            fill="#e56a4a"
            fillOpacity={0.92}
          />
          <text
            x={pill.overflowX + pill.overflowWidth / 2}
            y={0.5}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={pill.subBadgeFontSize}
            fontWeight={700}
            fill="#ffffff"
            style={{ fontFamily: MONO_FONT_FAMILY }}
          >
            {pill.overflowLabel}
          </text>
        </>
      )}
    </g>
  );
}

FlowCompactBadgeBody.propTypes = {
  pill: PropTypes.object.isRequired,
  transform: PropTypes.string,
};

// Active: soft glass glow + flowing light + traveling service-kind icon & leaf model badge.
// Idle/error: solid BaseEdge.
export function TopologyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style = {},
  data,
}) {
  const [edgePath, rawLabelX, rawLabelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const labelX = Number.isFinite(rawLabelX) ? rawLabelX : 0;
  const labelY = Number.isFinite(rawLabelY) ? rawLabelY : 0;
  const active = !!data?.active;
  const reduceMotion = !!data?.reduceMotion;
  const stroke = style.stroke || "var(--color-border)";
  const gradientId = `topology-gradient-${id}`;

  if (!active) {
    return <BaseEdge id={id} path={edgePath} style={{ ...style, stroke }} />;
  }

  const rawActivities = Array.isArray(data?.activities) ? data.activities : [];
  const { pills } = prepareEdgeFlowPills(
    rawActivities,
    reduceMotion ? 1 : MAX_EDGE_PILLS
  );

  return (
    <g className="topology-edge-electric">
      <defs>
        <linearGradient
          id={gradientId}
          gradientUnits="userSpaceOnUse"
          x1={sourceX}
          y1={sourceY}
          x2={targetX}
          y2={targetY}
        >
          <stop offset="0%" stopColor="var(--color-primary)" />
          <stop offset="55%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      {/* Outer glow */}
      <path
        d={edgePath}
        fill="none"
        stroke={`url(#${gradientId})`}
        strokeWidth={10}
        strokeOpacity={0.32}
        strokeLinecap="round"
        className={reduceMotion ? undefined : "topology-edge-halo"}
      />
      {/* Mid plasma */}
      <path
        d={edgePath}
        fill="none"
        stroke={`url(#${gradientId})`}
        strokeWidth={5}
        strokeOpacity={0.9}
        strokeLinecap="round"
        className={reduceMotion ? undefined : "topology-edge-plasma"}
      />
      {/* Hot white core */}
      <BaseEdge
        id={id}
        path={edgePath}
        style={{ stroke: "#f8fafc", strokeWidth: 2.4, opacity: 1 }}
        className={reduceMotion ? undefined : "topology-edge-kame"}
      />
      {!reduceMotion && (
        <>
          {/* Energy orbs */}
          {Array.from({ length: KAME_PARTICLE_COUNT }, (_, i) => (
            <circle
              key={`${id}-p-${i}`}
              r={i % 2 === 0 ? 4 : 2.5}
              fill={i % 3 === 0 ? "#fde047" : i % 3 === 1 ? "#67e8f9" : "#fff"}
              opacity={0.95}
            >
              <animateMotion dur={`${0.4 + i * 0.08}s`} repeatCount="indefinite" path={edgePath} begin={`${i * 0.09}s`} />
            </circle>
          ))}
          {/* Electric sparks */}
          {Array.from({ length: SPARK_COUNT }, (_, i) => (
            <circle key={`${id}-s-${i}`} r={1.8} fill="#e0f2fe" opacity={0}>
              <animate
                attributeName="opacity"
                values="0;1;0;0;1;0"
                dur={`${0.35 + (i % 3) * 0.1}s`}
                begin={`${i * 0.07}s`}
                repeatCount="indefinite"
              />
              <animateMotion dur={`${0.28 + i * 0.05}s`} repeatCount="indefinite" path={edgePath} begin={`${i * 0.11}s`} />
            </circle>
          ))}
        </>
      )}
      {reduceMotion
        ? pills[0] && (
            <g
              className="topology-flow-pill"
              transform={`translate(${labelX}, ${labelY}) scale(${PILL_SCALE})`}
              style={{ filter: BADGE_SHADOW_FILTER }}
            >
              <FlowCompactBadgeBody pill={pills[0]} />
            </g>
          )
        : pills.map((pill) => (
            <g
              key={`${id}-pill-${pill.key}`}
              className="topology-flow-pill"
              style={{ filter: BADGE_SHADOW_FILTER }}
            >
              <animateMotion
                dur={`${TRANSIT_DUR_SEC}s`}
                repeatCount="indefinite"
                path={edgePath}
                begin={pill.begin}
              />
              <FlowCompactBadgeBody pill={pill} transform={`scale(${PILL_SCALE})`} />
            </g>
          ))}
    </g>
  );
}

TopologyEdge.propTypes = {
  id: PropTypes.string,
  sourceX: PropTypes.number,
  sourceY: PropTypes.number,
  targetX: PropTypes.number,
  targetY: PropTypes.number,
  sourcePosition: PropTypes.string,
  targetPosition: PropTypes.string,
  style: PropTypes.object,
  data: PropTypes.object,
};

const nodeTypes = { provider: ProviderNode, router: RouterNode };
const edgeTypes = { topology: TopologyEdge };

// Grace period before forcing a DOM re-measure of nodes xyflow lost track of.
const REMEASURE_DELAY_MS = 250;

// Ids of rendered nodes that xyflow has no handle bounds for (= not measured).
const unmeasuredNodeIds = (s) => {
  const ids = [];
  s.nodeLookup.forEach((n) => {
    if (!n.hidden && !n.internals.handleBounds) ids.push(n.id);
  });
  return ids.join(",");
};

// Safety net, rendered inside <ReactFlow>. xyflow re-measures a node only when
// its ResizeObserver reports a size change. When it drops a node's measurement
// right after that observer already reported the current size, nothing ever
// fires again: the node stays `visibility: hidden` and its edges are never
// drawn, while the DOM element itself has a perfectly good size. Seen as
// "canvas blank, only the 9Router chip comes back on a request" (the router's
// badge changes its size; provider chips never change size). If nodes are
// still unmeasured after a short grace period, measure them straight from the
// DOM instead of waiting for a resize that will not come.
function MeasurementGuard() {
  const missing = useStore(unmeasuredNodeIds);
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    if (!missing) return undefined;
    const id = setTimeout(() => updateNodeInternals(missing.split(",")), REMEASURE_DELAY_MS);
    return () => clearTimeout(id);
  }, [missing, updateNodeInternals]);
  return null;
}

export function countVisibleActiveProviders(providers = [], activeSet = new Set()) {
  const set = activeSet instanceof Set
    ? activeSet
    : new Set(Array.from(activeSet || [], (id) => String(id).toLowerCase()));
  return (providers || []).reduce(
    (n, p) => n + (p?.provider && set.has(p.provider.toLowerCase()) ? 1 : 0),
    0
  );
}

// Place N nodes evenly along an ellipse around the router center.
export function buildLayout(providers, activeSet, errorSet, reduceMotion = false, activeActivities = []) {
  const nodeW = 180;
  const nodeH = 30;
  const routerW = 120;
  const routerH = 44;
  const nodeGap = 24;

  const mergedActiveSet = new Set(
    Array.from(activeSet || [], (id) => String(id).toLowerCase())
  );
  const activitiesByProvider = new Map();
  for (const item of activeActivities || []) {
    if (!item || typeof item !== "object" || typeof item.provider !== "string") continue;
    const provKey = item.provider.trim().toLowerCase();
    if (!provKey) continue;
    mergedActiveSet.add(provKey);
    if (!activitiesByProvider.has(provKey)) activitiesByProvider.set(provKey, []);
    activitiesByProvider.get(provKey).push(item);
  }

  const count = providers.length;

  // Compute rx so arc spacing between nodes >= nodeW + nodeGap
  const minRx = ((nodeW + nodeGap) * count) / (2 * Math.PI);
  const rx = Math.max(320, minRx);
  const ry = Math.max(200, rx * 0.55); // ellipse ratio ~0.55
  if (count === 0) {
    return {
      nodes: [{ id: "router", type: "router", position: { x: 0, y: 0 }, data: { activeCount: 0 }, draggable: false }],
      edges: [],
    };
  }

  const nodes = [];
  const edges = [];

  const visibleActiveCount = countVisibleActiveProviders(providers, mergedActiveSet);
  nodes.push({
    id: "router",
    type: "router",
    position: { x: -routerW / 2, y: -routerH / 2 },
    data: { activeCount: visibleActiveCount },
    draggable: false,
  });

  const edgeStyle = (active, error) => {
    if (error) return { stroke: "#ef4444", strokeWidth: 2.5, opacity: 0.9 };
    if (active) return { stroke: "#22d3ee", strokeWidth: 3.5, opacity: 1 };
    return { stroke: "var(--color-border)", strokeWidth: 1, opacity: 0.6 };
  };

  providers.forEach((p, i) => {
    const provKey = p.provider?.toLowerCase();
    const config = getProviderConfig(p.provider);
    const active = mergedActiveSet.has(provKey);
    const error = !active && errorSet.has(provKey);
    const providerFlows = (provKey && activitiesByProvider.get(provKey)) || [];
    const edgeActivities = active && providerFlows.length === 0
      ? [{ provider: provKey, model: "", serviceKind: "llm", count: 1 }]
      : providerFlows;
    const nodeId = `provider-${p.provider}`;
    const data = {
      label: (config.name !== p.provider ? config.name : null) || p.nodeName || p.name || p.provider,
      color: config.color || "#6b7280",
      imageUrl: getProviderImageUrl(p.provider),
      textIcon: config.textIcon || (p.provider || "?").slice(0, 2).toUpperCase(),
      active,
    };

    // Distribute evenly starting from top (−π/2), clockwise
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
    const cx = rx * Math.cos(angle);
    const cy = ry * Math.sin(angle);

    // Pick router handle closest to the node direction
    let sourceHandle, targetHandle;
    if (Math.abs(angle + Math.PI / 2) < Math.PI / 4 || Math.abs(angle - 3 * Math.PI / 2) < Math.PI / 4) {
      sourceHandle = "top"; targetHandle = "bottom";
    } else if (Math.abs(angle - Math.PI / 2) < Math.PI / 4) {
      sourceHandle = "bottom"; targetHandle = "top";
    } else if (cx > 0) {
      sourceHandle = "right"; targetHandle = "left";
    } else {
      sourceHandle = "left"; targetHandle = "right";
    }

    nodes.push({
      id: nodeId,
      type: "provider",
      position: { x: cx - nodeW / 2, y: cy - nodeH / 2 },
      data,
      draggable: false,
    });

    edges.push({
      id: `e-${nodeId}`,
      type: "topology",
      source: "router",
      sourceHandle,
      target: nodeId,
      targetHandle,
      animated: false,
      data: { active, reduceMotion, activities: edgeActivities },
      style: edgeStyle(active, error),
    });
  });

  return { nodes, edges };
}

export default function ProviderTopology({
  providers = [],
  activeProviders = [],
  activeActivities = [],
  errorProvider = "",
}) {
  const reduceMotion = usePrefersReducedMotion();
  const { nodes: layoutNodes, edges } = useMemo(() => {
    const activeSet = new Set(activeProviders.map((id) => id.toLowerCase()));
    const errorSet = new Set(errorProvider ? [errorProvider.toLowerCase()] : []);
    return buildLayout(providers, activeSet, errorSet, reduceMotion, activeActivities);
  }, [providers, activeProviders, activeActivities, errorProvider, reduceMotion]);

  // Carry xyflow's own measurements across layout rebuilds. buildLayout returns
  // fresh node objects on every activity change; without `measured` on them,
  // xyflow discards each node's size and handle bounds, hides the node and
  // drops its edges until a ResizeObserver re-measure that can be missed
  // (see MeasurementGuard). Persisting the reported dimensions keeps nodes
  // measured, edges drawn and fitView aware of every node.
  const [measuredById, setMeasuredById] = useState({});
  const onNodesChange = useCallback((changes) => {
    const updates = {};
    let any = false;
    for (const c of changes) {
      if (c.type === "dimensions" && c.dimensions?.width > 0 && c.dimensions?.height > 0) {
        updates[c.id] = { width: c.dimensions.width, height: c.dimensions.height };
        any = true;
      }
    }
    if (!any) return;
    setMeasuredById((prev) => {
      const changed = Object.entries(updates).some(([id, d]) => prev[id]?.width !== d.width || prev[id]?.height !== d.height);
      return changed ? { ...prev, ...updates } : prev;
    });
  }, []);
  const nodes = useMemo(
    () => layoutNodes.map((n) => (measuredById[n.id] ? { ...n, measured: measuredById[n.id] } : n)),
    [layoutNodes, measuredById]
  );

  // Stable key — only remount when provider list changes
  const providersKey = useMemo(
    () => providers.map((p) => p.provider).sort().join(","),
    [providers]
  );

  const rfInstance = useRef(null);
  const containerRef = useRef(null);
  const fitOpts = { padding: 0.2, duration: 200 };
  const onInit = useCallback((instance) => {
    rfInstance.current = instance;
    setTimeout(() => instance.fitView(fitOpts), 50);
  }, []);

  // Re-fit on container resize
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let timer;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (rfInstance.current) rfInstance.current.fitView(fitOpts);
      }, 120);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Re-fit when node count/layout changes
  useEffect(() => {
    if (rfInstance.current) {
      const id = setTimeout(() => rfInstance.current.fitView(fitOpts), 50);
      return () => clearTimeout(id);
    }
  }, [nodes.length]);

  return (
    <div ref={containerRef} className="h-[320px] w-full min-w-0 rounded-[14px] lg-surface lg-pane-flow sm:h-[480px]">
      {providers.length === 0 ? (
        <div className="h-full flex items-center justify-center text-text-muted text-sm">
          No providers connected
        </div>
      ) : (
        <ReactFlow
          key={providersKey}
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={fitOpts}
          minZoom={0.1}
          maxZoom={2}
          onInit={onInit}
          proOptions={{ hideAttribution: true }}
          panOnDrag
          zoomOnScroll
          zoomOnPinch
          zoomOnDoubleClick
          preventScrolling={false}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
        >
          <Controls showInteractive={false} className="react-flow-controls-custom" />
          <MeasurementGuard />
        </ReactFlow>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3 px-1 text-[11px] text-text-muted">
        <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-gradient-to-r from-primary to-cyan-400" />Active</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-red-500" />Error</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-border" />Idle</span>
      </div>
    </div>
  );
}

ProviderTopology.propTypes = {
  providers: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    provider: PropTypes.string,
    name: PropTypes.string,
  })),
  activeProviders: PropTypes.arrayOf(PropTypes.string),
  activeActivities: PropTypes.arrayOf(PropTypes.shape({
    provider: PropTypes.string,
    model: PropTypes.string,
    serviceKind: PropTypes.string,
    count: PropTypes.number,
  })),
  errorProvider: PropTypes.string,
};
