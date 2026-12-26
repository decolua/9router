export const USAGE_VALUE_COLUMNS = {
  tokens: [
    { field: "promptTokens", label: "Input" },
    { field: "cachedTokens", label: "Cached" },
    { field: "completionTokens", label: "Output" },
    { field: "totalTokens", label: "Total" },
  ],
  costs: [
    { field: "inputCost", label: "Input" },
    { field: "cachedCost", label: "Cached" },
    { field: "outputCost", label: "Output" },
    { field: "cost", label: "Total" },
  ],
};

export function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const totalCost = data.cost || 0;
      // ponytail: cost split is a token-share allocation of the (rate-accurate)
      // server total, not a per-rate recompute. cached is a subset of prompt, so
      // peel it out of the input share. Upgrade to a stored per-component cost
      // breakdown if exact cached-rate cost display is needed.
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      const inputCost = totalTokens > 0 ? nonCachedInput * (totalCost / totalTokens) : 0;
      const cachedCost = totalTokens > 0 ? cachedTokens * (totalCost / totalTokens) : 0;
      const outputCost = totalTokens > 0 ? (data.completionTokens || 0) * (totalCost / totalTokens) : 0;
      return { ...data, key, totalTokens, totalCost, inputCost, cachedCost, outputCost, pending: pendingMap[key] || 0 };
    })
    .sort((a, b) => {
      let valA = a[sortBy];
      let valB = b[sortBy];
      if (typeof valA === "string") valA = valA.toLowerCase();
      if (typeof valB === "string") valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
}

export function getGroupKey(item, keyField) {
  switch (keyField) {
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.apiKeyMasked ? `${item.keyName} (${item.apiKeyMasked})` : item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

export function groupDataByKey(data, keyField) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  data.forEach((item) => {
    const gk = getGroupKey(item, keyField);
    if (!groups[gk]) {
      groups[gk] = {
        groupKey: gk,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    s.inputCost += item.inputCost || 0;
    s.cachedCost += item.cachedCost || 0;
    s.outputCost += item.outputCost || 0;
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  return Object.values(groups);
}

function compareValues(valA, valB, sortOrder) {
  const missA = valA === null || valA === undefined;
  const missB = valB === null || valB === undefined;
  if (missA || missB) {
    if (missA && missB) return 0;
    return (missA ? -1 : 1) * (sortOrder === "asc" ? 1 : -1);
  }
  if (typeof valA === "string") valA = valA.toLowerCase();
  if (typeof valB === "string") valB = valB.toLowerCase();
  if (valA < valB) return sortOrder === "asc" ? -1 : 1;
  if (valA > valB) return sortOrder === "asc" ? 1 : -1;
  return 0;
}

export function buildUsageGroups(dataMap, pendingMap, sortBy, sortOrder, keyField) {
  const groups = groupDataByKey(sortData(dataMap, pendingMap, sortBy, sortOrder), keyField);
  if (sortBy === keyField) {
    return groups.sort((a, b) => compareValues(a.groupKey, b.groupKey, sortOrder));
  }
  if (groups.length && Object.hasOwn(groups[0].summary, sortBy)) {
    return groups.sort((a, b) => compareValues(a.summary[sortBy], b.summary[sortBy], sortOrder));
  }
  return groups;
}

/** Totals and models of one API key, from the usage stats rows that belong to it. */
export function keyDetails(byApiKey, keyId) {
  const models = Object.values(byApiKey || {}).filter((row) => row.keyId === keyId).sort((a, b) => b.cost - a.cost || b.requests - a.requests);
  const sum = (field) => models.reduce((total, row) => total + (row[field] || 0), 0);
  const lastUsed = models.reduce((last, row) => (!last || new Date(row.lastUsed) > new Date(last) ? row.lastUsed : last), null);
  return { models, requests: sum("requests"), input: sum("promptTokens"), cached: sum("cachedTokens"), output: sum("completionTokens"), cost: sum("cost"), lastUsed };
}

/** Cost and tokens of the last 1, 7 and 30 days and all of `days`, which has one entry per day and ends today. */
export function periodTotals(days) {
  return [["Today", 1], ["7 days", 7], ["30 days", 30], ["All time", days.length]].map(([label, count]) => {
    const part = days.slice(Math.max(0, days.length - count));
    return { label, cost: part.reduce((sum, day) => sum + (day.cost || 0), 0), tokens: part.reduce((sum, day) => sum + (day.tokens || 0), 0) };
  });
}

/**
 * Pie geometry in a 100 x 100 box for `items` ({ name, cost, tokens }), biggest first. Each slice gets its `share` in
 * percent, an SVG `path`, and a `label` ({ x, y, size, lines, full }) when text fits inside, else null.
 * An item marked `last` comes after the others, whatever its size.
 */
export function pieSlices(items) {
  const cost = items.reduce((sum, item) => sum + item.cost, 0);
  const tokens = items.reduce((sum, item) => sum + item.tokens, 0);
  const at = (turn, radius) => [50 + radius * Math.sin(2 * Math.PI * turn), 50 - radius * Math.cos(2 * Math.PI * turn)].map((n) => Math.round(n * 100) / 100);
  let start = 0;
  const slices = [...items].sort((a, b) => !!a.last - !!b.last || b.cost - a.cost || b.tokens - a.tokens).map((item) => {
    const part = cost > 0 ? item.cost / cost : 0;
    const end = start + part;
    const path = part > 0.9999
      ? "M50 1A49 49 0 1 1 50 99A49 49 0 1 1 50 1Z"
      : `M50 50L${at(start, 49).join(" ")}A49 49 0 ${part > 0.5 ? 1 : 0} 1 ${at(end, 49).join(" ")}Z`;

    // Long names break once, after the dash or space nearest to their middle.
    const lines = [item.name];
    if (item.name.length > 12) {
      const breaks = [...item.name].flatMap((c, i) => (c === "-" || c === " " ? [i + 1] : [])).filter((i) => i < item.name.length);
      if (breaks.length) {
        const cut = breaks.reduce((best, i) => (Math.abs(i - item.name.length / 2) < Math.abs(best - item.name.length / 2) ? i : best));
        lines.splice(0, 1, item.name.slice(0, cut).trim(), item.name.slice(cut));
      }
    }
    const width = Math.min(32, 66 * Math.sin(Math.min(Math.PI * part, Math.PI / 2)));
    const size = Math.min(4.8, width / (0.6 * Math.max(9, ...lines.map((line) => line.length))));
    const [x, y] = at(start + part / 2, 33);
    const label = part >= 0.07 && size >= 3 ? { x, y, size: Math.round(size * 100) / 100, lines, full: part >= 0.17 } : null;
    start = end;
    return { ...item, share: part * 100, path, label };
  });
  return { slices, cost, tokens };
}

/** Pie items for one weekly Claude limit, in percent of it: `people`, the rest of the use as `restName`, and what is left. */
export function claudePieItems(used, byKey, people, restName) {
  const items = people.map(({ id, name, color }) => ({ id, name, color, cost: byKey[id] || 0, tokens: 0 }));
  const rest = used - items.reduce((sum, item) => sum + item.cost, 0);
  if (rest >= 0.5) items.push({ name: restName, color: "var(--color-text-muted)", cost: rest, tokens: 0 });
  return [...items, { name: "Left", color: "var(--color-border)", cost: Math.max(0, 100 - used), tokens: 0, last: true }];
}

/** Pie items per model name, whatever route or provider served it. The smallest are added up as "Other". */
export function modelPieItems(byModel, limit = 7) {
  const names = new Map();
  for (const row of Object.values(byModel || {})) {
    const name = String(row.rawModel || "unknown").split("/").pop();
    const item = names.get(name) || { name, cost: 0, tokens: 0 };
    item.cost += row.cost || 0;
    item.tokens += (row.promptTokens || 0) + (row.completionTokens || 0);
    names.set(name, item);
  }
  const sorted = [...names.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  const shown = sorted.slice(0, limit).map((item, i) => ({ ...item, color: `var(--chart-${i + 1})` }));
  const rest = sorted.slice(limit);
  if (rest.length) {
    shown.push({
      name: `Other (${rest.length})`, color: "var(--color-text-muted)",
      cost: rest.reduce((sum, item) => sum + item.cost, 0), tokens: rest.reduce((sum, item) => sum + item.tokens, 0),
    });
  }
  return shown;
}
