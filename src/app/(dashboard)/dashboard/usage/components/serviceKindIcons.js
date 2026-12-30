// Pure SVG icon registry, tail-truncation, and compact-badge layout formatter
// for ProviderTopology active edge animations (zero Next.js / DOM dependencies).

export const MAX_MODEL_LABEL_LEN = 27;
export const MAX_EDGE_PILLS = 3;
export const PILL_SCALE = 1.15;
export const TRANSIT_DUR_SEC = 1.5;

export const COMPACT_BADGE_GEOMETRY = Object.freeze({
  height: 21,
  rx: 6,
  innerRx: 5,
  innerInset: 0.75,
  padX: 6.5,
  iconSize: 12,
  iconViewBoxSize: 16,
  iconScale: 0.75,
  iconToTextGap: 5,
  fontSize: 11.5,
  fontWeight: 600,
  strokeWidth: 1.5,
  tintOpacity: 0.14,
  charWidthFactor: 0.62,
  badgeGap: 5,
  subBadgeHeight: 16,
  subBadgeRx: 8,
  subBadgeFontSize: 11,
  scale: PILL_SCALE,
});

export const SERVICE_KIND_ICONS = Object.freeze({
  llm: Object.freeze({
    id: "llm",
    label: "LLM",
    color: "#3B82F6",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M8 1.8l1.45 4.05L13.5 7.3l-4.05 1.45L8 12.8l-1.45-4.05L2.5 7.3l4.05-1.45Z",
          strokeWidth: 1.35,
          strokeLinejoin: "round",
        },
      },
      {
        tag: "path",
        attrs: {
          d: "M12.7 2.2v2.2M11.6 3.3h2.2",
          strokeWidth: 1.2,
          strokeLinecap: "round",
        },
      },
    ]),
  }),
  embedding: Object.freeze({
    id: "embedding",
    label: "Embedding",
    color: "#14B8A6",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M4.8 3H3v10h1.8M11.2 3H13v10h-1.8",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        },
      },
      { tag: "circle", attrs: { cx: 6.4, cy: 6, r: 1.05, fill: "currentColor", stroke: "none" } },
      { tag: "circle", attrs: { cx: 9.6, cy: 6, r: 1.05, fill: "currentColor", stroke: "none" } },
      { tag: "circle", attrs: { cx: 6.4, cy: 10, r: 1.05, fill: "currentColor", stroke: "none" } },
      { tag: "circle", attrs: { cx: 9.6, cy: 10, r: 1.05, fill: "currentColor", stroke: "none" } },
    ]),
  }),
  systemone: Object.freeze({
    id: "systemone",
    label: "System One",
    color: "#818CF8",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M9.1 1.6L3.4 9h4.4l-.9 5.4L12.6 7H8.2l.9-5.4Z",
          strokeWidth: 1.35,
          strokeLinejoin: "round",
        },
      },
    ]),
  }),
  webFetch: Object.freeze({
    id: "webFetch",
    label: "Web Fetch",
    color: "#06B6D4",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      { tag: "circle", attrs: { cx: 8, cy: 8, r: 5.6, strokeWidth: 1.35 } },
      {
        tag: "path",
        attrs: {
          d: "M2.6 8h10.8M8 2.4c1.65 1.55 2.45 3.45 2.45 5.6S9.65 12.05 8 13.6C6.35 12.05 5.55 10.15 5.55 8S6.35 3.95 8 2.4Z",
          strokeWidth: 1.2,
        },
      },
    ]),
  }),
  webSearch: Object.freeze({
    id: "webSearch",
    label: "Web Search",
    color: "#0EA5E9",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      { tag: "circle", attrs: { cx: 7, cy: 7, r: 4.3, strokeWidth: 1.4 } },
      { tag: "path", attrs: { d: "M10.2 10.2L13.7 13.7", strokeWidth: 1.5, strokeLinecap: "round" } },
      { tag: "circle", attrs: { cx: 7, cy: 7, r: 1.2, fill: "currentColor", stroke: "none" } },
    ]),
  }),
  music: Object.freeze({
    id: "music",
    label: "Music",
    color: "#EC4899",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M6.2 11.6V4.2l6.8-1.5v7.4",
          strokeWidth: 1.35,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        },
      },
      { tag: "circle", attrs: { cx: 4.5, cy: 11.6, r: 1.75, strokeWidth: 1.3 } },
      { tag: "circle", attrs: { cx: 11.3, cy: 10.1, r: 1.75, strokeWidth: 1.3 } },
    ]),
  }),
  image: Object.freeze({
    id: "image",
    label: "Image",
    color: "#F59E0B",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      { tag: "rect", attrs: { x: 2.2, y: 3.2, width: 11.6, height: 9.6, rx: 1.6, strokeWidth: 1.35 } },
      {
        tag: "path",
        attrs: {
          d: "M2.5 10.8l3.1-3 2.5 2.4 2.1-1.9 3.3 2.8",
          strokeWidth: 1.25,
          strokeLinejoin: "round",
        },
      },
      { tag: "circle", attrs: { cx: 10.8, cy: 6.1, r: 1, fill: "currentColor", stroke: "none" } },
    ]),
  }),
  imageToText: Object.freeze({
    id: "imageToText",
    label: "Image to Text",
    color: "#A855F7",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M2 5V3.1h2M12 3.1h2V5M14 11v1.9h-2M4 12.9H2V11",
          strokeWidth: 1.3,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        },
      },
      {
        tag: "path",
        attrs: {
          d: "M3.9 8s1.7-2.6 4.1-2.6S12.1 8 12.1 8s-1.7 2.6-4.1 2.6S3.9 8 3.9 8Z",
          strokeWidth: 1.25,
        },
      },
      { tag: "circle", attrs: { cx: 8, cy: 8, r: 1.15, fill: "currentColor", stroke: "none" } },
    ]),
  }),
  tts: Object.freeze({
    id: "tts",
    label: "TTS",
    color: "#10B981",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      {
        tag: "path",
        attrs: {
          d: "M2.6 6.2h2.5L8.6 3.5v9L5.1 9.8H2.6Z",
          strokeWidth: 1.3,
          strokeLinejoin: "round",
        },
      },
      {
        tag: "path",
        attrs: {
          d: "M10.9 5.8a3.1 3.1 0 0 1 0 4.4M12.7 4a5.6 5.6 0 0 1 0 8",
          strokeWidth: 1.3,
          strokeLinecap: "round",
        },
      },
    ]),
  }),
  stt: Object.freeze({
    id: "stt",
    label: "STT",
    color: "#F97316",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      { tag: "rect", attrs: { x: 6, y: 2.2, width: 4, height: 6.8, rx: 2, strokeWidth: 1.35 } },
      {
        tag: "path",
        attrs: {
          d: "M3.8 7.5a4.2 4.2 0 0 0 8.4 0M8 11.7v2.1M5.7 13.8h4.6",
          strokeWidth: 1.3,
          strokeLinecap: "round",
        },
      },
    ]),
  }),
  video: Object.freeze({
    id: "video",
    label: "Video",
    color: "#EF4444",
    viewBox: "0 0 16 16",
    elements: Object.freeze([
      { tag: "rect", attrs: { x: 2, y: 4, width: 8.6, height: 8, rx: 1.5, strokeWidth: 1.35 } },
      {
        tag: "path",
        attrs: {
          d: "M10.6 6.8l3.4-2v6.4l-3.4-2",
          strokeWidth: 1.3,
          strokeLinejoin: "round",
        },
      },
    ]),
  }),
});

export function normalizeServiceKind(kind) {
  const clean = typeof kind === "string" ? kind.trim() : "";
  if (clean === "ttm") return "music";
  return Object.hasOwn(SERVICE_KIND_ICONS, clean) ? clean : "llm";
}

export function getServiceKindMeta(kind) {
  return SERVICE_KIND_ICONS[normalizeServiceKind(kind)];
}

export function truncateModelLabel(model, maxLen = MAX_MODEL_LABEL_LEN) {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw) return "";
  if (raw.length <= maxLen) return raw;
  if (raw.includes("/")) {
    const tail = raw.slice(raw.lastIndexOf("/") + 1);
    if (tail.length <= maxLen) return tail;
    return `${tail.slice(0, Math.max(4, maxLen - 1))}…`;
  }
  return `${raw.slice(0, Math.max(4, maxLen - 1))}…`;
}

function estimateMonoWidth(text, fontSize) {
  if (!text) return 0;
  return text.length * fontSize * COMPACT_BADGE_GEOMETRY.charWidthFactor;
}

function formatFlowTitle(flow) {
  const base = flow.model ? `${flow.serviceKind}: ${flow.model}` : flow.serviceKind;
  return flow.count > 1 ? `${base} ×${flow.count}` : base;
}

export function prepareEdgeFlowPills(activities = [], maxPills = MAX_EDGE_PILLS) {
  const safeMax = Number.isInteger(maxPills) && maxPills > 0 ? maxPills : MAX_EDGE_PILLS;
  const deduped = new Map();

  for (const item of activities || []) {
    if (!item || typeof item !== "object") continue;
    const serviceKind = normalizeServiceKind(item.serviceKind);
    const model = typeof item.model === "string" ? item.model.trim() : "";
    const count = Number.isFinite(item.count) && item.count > 0 ? Math.floor(item.count) : 1;
    const key = `${serviceKind}|${model}`;
    const existing = deduped.get(key);
    if (existing) {
      existing.count += count;
    } else {
      deduped.set(key, { key, serviceKind, model, count });
    }
  }

  const sorted = [...deduped.values()].sort(
    (a, b) => a.serviceKind.localeCompare(b.serviceKind) || a.model.localeCompare(b.model)
  );

  const shown = sorted.slice(0, safeMax);
  const overflowCount = Math.max(0, sorted.length - safeMax);
  const g = COMPACT_BADGE_GEOMETRY;

  const pills = shown.map((flow, idx) => {
    const meta = getServiceKindMeta(flow.serviceKind);
    const isLast = idx === shown.length - 1;
    const pillOverflow = isLast ? overflowCount : 0;
    const label = truncateModelLabel(flow.model, MAX_MODEL_LABEL_LEN);
    const countLabel = flow.count > 1 ? `×${flow.count}` : "";
    const overflowLabel = pillOverflow > 0 ? `+${pillOverflow}` : "";

    const gap = label ? g.iconToTextGap : 0;
    const textWidth = estimateMonoWidth(label, g.fontSize);
    const countWidth = countLabel
      ? Math.max(20, estimateMonoWidth(countLabel, g.subBadgeFontSize) + 8)
      : 0;
    const overflowWidth = overflowLabel
      ? Math.max(20, estimateMonoWidth(overflowLabel, g.subBadgeFontSize) + 8)
      : 0;

    let innerWidth = g.iconSize + gap + textWidth;
    if (countWidth) innerWidth += g.badgeGap + countWidth;
    if (overflowWidth) innerWidth += g.badgeGap + overflowWidth;

    const width = Math.ceil(g.padX * 2 + innerWidth);
    const height = g.height;

    let cursorX = -width / 2 + g.padX;
    const iconX = Number(cursorX.toFixed(2));
    cursorX += g.iconSize;

    let textX = null;
    if (label) {
      cursorX += gap;
      textX = Number(cursorX.toFixed(2));
      cursorX += textWidth;
    }

    let countX = null;
    if (countWidth) {
      cursorX += g.badgeGap;
      countX = Number(cursorX.toFixed(2));
      cursorX += countWidth;
    }

    let overflowX = null;
    if (overflowWidth) {
      cursorX += g.badgeGap;
      overflowX = Number(cursorX.toFixed(2));
    }

    const beginSec = +(idx * (TRANSIT_DUR_SEC / MAX_EDGE_PILLS)).toFixed(2);
    const title = safeMax === 1 && sorted.length > 1
      ? sorted.map(formatFlowTitle).join(" | ")
      : `${formatFlowTitle(flow)}${pillOverflow > 0 ? ` (+${pillOverflow} more)` : ""}`;

    return {
      key: flow.key,
      serviceKind: flow.serviceKind,
      model: flow.model,
      label,
      count: flow.count,
      countLabel,
      overflowCount: pillOverflow,
      overflowLabel,
      color: meta.color,
      iconElements: meta.elements,
      width,
      height,
      rx: g.rx,
      innerRx: g.innerRx,
      innerInset: g.innerInset,
      strokeWidth: g.strokeWidth,
      tintOpacity: g.tintOpacity,
      fontSize: g.fontSize,
      fontWeight: g.fontWeight,
      subBadgeHeight: g.subBadgeHeight,
      subBadgeRx: g.subBadgeRx,
      subBadgeFontSize: g.subBadgeFontSize,
      iconScale: g.iconScale,
      iconX,
      textX,
      countX,
      countWidth: Number(countWidth.toFixed(2)),
      overflowX,
      overflowWidth: Number(overflowWidth.toFixed(2)),
      scale: PILL_SCALE,
      dur: `${TRANSIT_DUR_SEC}s`,
      beginSec,
      begin: `${beginSec}s`,
      title,
    };
  });

  return { pills, overflowCount, totalFlows: sorted.length };
}
