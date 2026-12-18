// Recalculate stored usage costs with the current pricing resolver + cost math.
// Also rebuilds usageDaily from usageHistory so the dashboard and API agree.
//
// Usage (run inside the 9router container/host so the local timezone matches):
//   node scripts/recalc-usage-costs.mjs --dry-run
//   node scripts/recalc-usage-costs.mjs --apply
//   node scripts/recalc-usage-costs.mjs --apply --data-dir /data/9router
//
// --dry-run is the default. --apply creates a timestamped SQLite backup beside
// data.sqlite and updates usageHistory + usageDaily in one transaction.
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flagValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const apply = args.includes("--apply");
const jsonOutput = args.includes("--json");
const dataDirArg = flagValue("--data-dir");
if (dataDirArg) process.env.DATA_DIR = dataDirArg;

const here = path.dirname(fileURLToPath(import.meta.url));
register(new URL("./recalc-usage-loader.mjs", import.meta.url).href);

const { getAdapter } = await import("@/lib/db/driver.js");
const { DATA_FILE } = await import("@/lib/db/paths.js");
const { getPricingForModel } = await import("@/lib/db/repos/pricingRepo.js");
const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
const { aggregateEntryToDay, getLocalDateKey } = await import("@/lib/db/repos/usageRepo.js");
const { parseJson, stringifyJson } = await import("@/lib/db/helpers/jsonCol.js");

const db = await getAdapter();
const rows = db.all(
  `SELECT id, timestamp, provider, model, connectionId, apiKey, endpoint, status, tokens, cost
   FROM usageHistory ORDER BY id`
);

const pricingCache = new Map();
async function pricingFor(provider, model) {
  const key = `${provider || ""}\u0000${model || ""}`;
  if (!pricingCache.has(key)) pricingCache.set(key, await getPricingForModel(provider, model));
  return pricingCache.get(key);
}

const emptyDay = () => ({
  requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
  byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
});

const modelTotals = new Map();
const providerTotals = new Map();
const unresolved = new Map();
const daily = new Map();
const updates = [];

let oldTotal = 0;
let newTotal = 0;

for (let i = 0; i < rows.length; i++) {
  const row = rows[i];
  const tokens = parseJson(row.tokens, {}) || {};
  const oldCost = Number(row.cost) || 0;
  const pricing = await pricingFor(row.provider, row.model);
  const newCost = pricing ? calculateCostFromTokens(tokens, pricing) : 0;
  oldTotal += oldCost;
  newTotal += newCost;

  if (Math.abs(newCost - oldCost) > 1e-12) updates.push([newCost, row.id]);

  const modelKey = `${row.provider || "(none)"} | ${row.model || "(none)"}`;
  let m = modelTotals.get(modelKey);
  if (!m) {
    m = { requests: 0, oldCost: 0, newCost: 0, changed: 0, unpriced: 0 };
    modelTotals.set(modelKey, m);
  }
  m.requests += 1;
  m.oldCost += oldCost;
  m.newCost += newCost;
  if (Math.abs(newCost - oldCost) > 1e-12) m.changed += 1;
  if (!pricing) {
    m.unpriced += 1;
    unresolved.set(modelKey, (unresolved.get(modelKey) || 0) + 1);
  }

  const provKey = row.provider || "(none)";
  let p = providerTotals.get(provKey);
  if (!p) {
    p = { requests: 0, oldCost: 0, newCost: 0, changed: 0 };
    providerTotals.set(provKey, p);
  }
  p.requests += 1;
  p.oldCost += oldCost;
  p.newCost += newCost;
  if (Math.abs(newCost - oldCost) > 1e-12) p.changed += 1;

  const dateKey = getLocalDateKey(row.timestamp);
  let day = daily.get(dateKey);
  if (!day) daily.set(dateKey, (day = emptyDay()));
  aggregateEntryToDay(day, {
    provider: row.provider,
    model: row.model,
    connectionId: row.connectionId,
    apiKey: row.apiKey,
    endpoint: row.endpoint,
    tokens,
    cost: newCost,
  });

  if ((i + 1) % 10000 === 0) console.error(`processed ${i + 1}/${rows.length}`);
}

const round = (n) => Math.round(n * 1e6) / 1e6;
const sortedModels = [...modelTotals.entries()]
  .map(([key, v]) => ({ key, ...v }))
  .sort((a, b) => Math.abs(b.newCost - b.oldCost) - Math.abs(a.newCost - a.oldCost));
const sortedProviders = [...providerTotals.entries()]
  .map(([provider, v]) => ({ provider, ...v }))
  .sort((a, b) => Math.abs(b.newCost - b.oldCost) - Math.abs(a.newCost - a.oldCost));

const report = {
  mode: apply ? "apply" : "dry-run",
  dbFile: DATA_FILE,
  rows: rows.length,
  updates: updates.length,
  days: daily.size,
  oldTotal: round(oldTotal),
  newTotal: round(newTotal),
  delta: round(newTotal - oldTotal),
  providers: sortedProviders.map((p) => ({
    provider: p.provider,
    requests: p.requests,
    changedRows: p.changed,
    oldCost: round(p.oldCost),
    newCost: round(p.newCost),
    delta: round(p.newCost - p.oldCost),
  })),
  topModels: sortedModels.slice(0, 25).map((m) => ({
    model: m.key,
    requests: m.requests,
    changedRows: m.changed,
    unpricedRows: m.unpriced,
    oldCost: round(m.oldCost),
    newCost: round(m.newCost),
    delta: round(m.newCost - m.oldCost),
  })),
  unpricedModels: [...unresolved.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([model, count]) => ({ model, rows: count })),
};

if (!apply) {
  if (jsonOutput) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`[dry-run] ${rows.length} rows, ${updates.length} would change, ${daily.size} days`);
    console.log(`[dry-run] total $${report.oldTotal.toFixed(4)} -> $${report.newTotal.toFixed(4)} (${report.delta >= 0 ? "+" : ""}${report.delta.toFixed(4)})`);
    console.log("\nBy provider:");
    console.table(report.providers.map((p) => ({
      provider: p.provider,
      requests: p.requests,
      old: p.oldCost.toFixed(4),
      new: p.newCost.toFixed(4),
      delta: p.delta.toFixed(4),
    })));
    console.log("\nTop model changes:");
    console.table(report.topModels.slice(0, 15).map((m) => ({
      model: m.model,
      old: m.oldCost.toFixed(4),
      new: m.newCost.toFixed(4),
      delta: m.delta.toFixed(4),
      unpriced: m.unpricedRows,
    })));
    if (report.unpricedModels.length) {
      console.log("\nUnpriced models:");
      console.table(report.unpricedModels);
    }
  }
  process.exit(0);
}

// --- apply ---
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = `${DATA_FILE}.bak-recalc-${stamp}`;
try {
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
} catch {
  try { db.checkpoint?.(); } catch {}
  fs.copyFileSync(DATA_FILE, backupPath);
}
console.error(`[apply] backup created: ${backupPath}`);

db.transaction(() => {
  for (const [cost, id] of updates) {
    db.run(`UPDATE usageHistory SET cost = ? WHERE id = ?`, [cost, id]);
  }
  db.run(`DELETE FROM usageDaily`);
  for (const [dateKey, day] of daily) {
    db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`, [dateKey, stringifyJson(day)]);
  }

  const historySum = Number(db.get(`SELECT COALESCE(SUM(cost), 0) AS total FROM usageHistory`)?.total || 0);
  const dailySum = [...daily.values()].reduce((sum, day) => sum + (Number(day.cost) || 0), 0);
  const tolerance = Math.max(1e-6, Math.abs(historySum) * 1e-9);
  if (Math.abs(historySum - dailySum) > tolerance) {
    throw new Error(`usageDaily mismatch after rebuild: history=${historySum} daily=${dailySum}`);
  }
});

report.backup = backupPath;
if (jsonOutput) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`[apply] updated ${updates.length} usageHistory rows and rebuilt ${daily.size} usageDaily days`);
  console.log(`[apply] total $${report.oldTotal.toFixed(4)} -> $${report.newTotal.toFixed(4)}`);
  console.log(`[apply] backup: ${backupPath}`);
}
process.exit(0);
