// Public API barrel - all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, createProxyPools, updateProxyPool, deleteProxyPool,
  deleteProxyPools,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, recordApiKeyUsageInWindow,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
 } from "./repos/aliasRepo.js";

 // Model overrides + custom model (studio) virtual models
export {
  getStudioModels, getStudioModel, setStudioModel, deleteStudioModel,
  getModelOverrides, setModelOverride, deleteModelOverride,
} from "./repos/modelEditorRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData,
  getSparks,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Error Logs
export {
  recordErrorLog, getErrorLogs, clearErrorLogs,
} from "./repos/errorLogRepo.js";

// Export/import full DB

// Restores the catch-all scopes: every kv entry, the log/history tables and the
// meta counters a backup carries. Shared by the full and the progressive importer.
const RAW_TABLES = ["securityEvents", "accessEvents", "requestDetails", "errorLogs", "notifications", "settingsHistory"];
const SAFE_META_KEYS = ["skills", "totalRequestsLifetime"];

function restoreCatchAll(db, payload, stringifyJson) {
  if (payload.kvScopes && typeof payload.kvScopes === "object") {
    for (const [scope, entries] of Object.entries(payload.kvScopes)) {
      if (!entries || typeof entries !== "object") continue;
      db.run(`DELETE FROM kv WHERE scope = ?`, [scope]);
      for (const [key, value] of Object.entries(entries)) {
        db.run(
          `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
          [scope, key, stringifyJson(value)]
        );
      }
    }
  }

  if (payload.tables && typeof payload.tables === "object") {
    for (const table of RAW_TABLES) {
      const rows = payload.tables[table];
      if (!Array.isArray(rows)) continue;
      const cols = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
      if (!cols.length) continue;
      db.run(`DELETE FROM ${table}`);
      for (const row of rows) {
        const keys = cols.filter((c) => row[c] !== undefined);
        if (!keys.length) continue;
        db.run(
          `INSERT INTO ${table}(${keys.join(", ")}) VALUES(${keys.map(() => "?").join(", ")})`,
          keys.map((k) => row[k])
        );
      }
    }
  }

  if (payload.meta && typeof payload.meta === "object") {
    for (const key of SAFE_META_KEYS) {
      if (payload.meta[key] === undefined) continue;
      db.run(
        `INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [key, String(payload.meta[key])]
      );
    }
  }
}

export async function exportDb(options = null) {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const isIncluded = (key) => {
    if (!options) return true;
    if (Array.isArray(options)) return options.length === 0 || options.includes(key);
    if (typeof options === "object") return options[key] !== false;
    return true;
  };

  const out = {};

  if (isIncluded("settings")) {
    out.settings = await exportSettings();
    // Skills live in the _meta table, not a kv scope, so a plain settings dump
    // would silently drop every instruction pack on restore.
    const skillRow = db.get(`SELECT value FROM _meta WHERE key = 'skills'`);
    out.skills = skillRow ? parseJson(skillRow.value, []) : [];
  }
  if (isIncluded("providers")) {
    out.providerConnections = db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt }));
    out.providerNodes = db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt }));
    out.proxyPools = db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt }));
  }
  if (isIncluded("apiKeys")) {
    out.apiKeys = db.all(`SELECT * FROM apiKeys`).map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      machineId: r.machineId,
      isActive: r.isActive === 1,
      createdAt: r.createdAt,
      tokenLimit: r.tokenLimit,
      usedTokens: r.usedTokens,
      limitKind: r.limitKind || "tokens",
      requestLimit: Number(r.requestLimit) || 0,
      usedRequests: Number(r.usedRequests) || 0,
      resetInterval: r.resetInterval,
      lastResetAt: r.lastResetAt,
      allowedModels: r.allowedModels,
      rpmLimit: r.rpmLimit,
      tpmLimit: r.tpmLimit,
      // The cap is configuration and belongs in a backup; the counter beside it is
      // runtime state, carried along so a restore does not silently reset spend.
      dailyCostLimit: Number(r.dailyCostLimit) || 0,
      costSpent: Number(r.costSpent) || 0,
      costDay: r.costDay || "",
      expiresAt: r.expiresAt || null,
      systemPrompt: r.systemPrompt || "",
      permissions: r.permissions || "",
      createdBy: r.createdBy || "",
      keyGroup: r.keyGroup || "",
      accessRestricted: r.accessRestricted === 1,
      accessAllow: r.accessAllow || "",
      monthlyCostLimit: Number(r.monthlyCostLimit) || 0,
      costMonthSpent: Number(r.costMonthSpent) || 0,
      costMonth: r.costMonth || "",
    }));
  }
  if (isIncluded("combos")) {
    out.combos = db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt }));
  }
  if (isIncluded("usage")) {
    out.usageHistory = db.all(`SELECT * FROM usageHistory ORDER BY id`);
    out.usageDaily = db.all(`SELECT * FROM usageDaily`);
  }
  if (isIncluded("customModels")) {
    out.modelAliases = {};
    out.customModels = [];
    out.mitmAlias = {};
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  }
  if (isIncluded("pricing")) {
    out.modelOverrides = {};
    out.pricing = {};
    out.disabledModels = {};
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelOverrides'`)) out.modelOverrides[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'disabledModels'`)) out.disabledModels[r.key] = parseJson(r.value, []);
  }
  // Everything else the database holds. Sections above are curated views; these
  // capture the rest verbatim so a restore never silently loses config or history.
  // A section-aware caller (e.g. the auto-backup selection) must not have its
  // exclusions re-carried by the catch-all, so kv scopes owned by an excluded
  // section are dropped here.
  const SECTION_KV_SCOPES = {
    customModels: ["modelAliases", "customModels", "mitmAlias"],
    pricing: ["pricing", "modelOverrides", "disabledModels"],
    autoBackup: ["autoBackup"],
  };
  const excludedScopes = options && typeof options === "object" && !Array.isArray(options)
    ? new Set(Object.entries(SECTION_KV_SCOPES).flatMap(([sec, scopes]) => options[sec] === false ? scopes : []))
    : null;
  out.kvScopes = {};
  for (const r of db.all(`SELECT scope, key, value FROM kv`)) {
    if (excludedScopes?.has(r.scope)) continue;
    (out.kvScopes[r.scope] ||= {})[r.key] = parseJson(r.value);
  }
  // Log/history tables form their own section so a scoped backup can skip them.
  if (isIncluded("logs")) {
    out.tables = {};
    for (const table of ["securityEvents", "accessEvents", "requestDetails", "errorLogs", "notifications", "settingsHistory"]) {
      try { out.tables[table] = db.all(`SELECT * FROM ${table}`); } catch { out.tables[table] = []; }
    }
  }
  out.meta = {};
  for (const key of ["skills", "totalRequestsLifetime"]) {
    const row = db.get(`SELECT value FROM _meta WHERE key = ?`, [key]);
    if (row) out.meta[key] = row.value;
  }

  if (isIncluded("autoBackup")) {
    out.autoBackup = {};
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'autoBackup'`)) out.autoBackup[r.key] = parseJson(r.value);
  }

  return out;
}

export async function getDbSummary() {
  const sectionMeta = {
    settings: { label: "Settings & System Config", keys: ["settings"], default: true, isHeavy: false },
    providers: { label: "Provider Connections & Custom Nodes", keys: ["providerConnections", "providerNodes", "proxyPools"], default: true, isHeavy: false },
    apiKeys: { label: "API Keys & Quota Limits", keys: ["apiKeys"], default: true, isHeavy: false },
    combos: { label: "Combos & Custom Routing", keys: ["combos"], default: true, isHeavy: false },
    customModels: { label: "Custom Models & Aliases", keys: ["customModels", "modelAliases", "mitmAlias"], default: true, isHeavy: false },
    pricing: { label: "Pricing & Model Overrides", keys: ["pricing", "modelOverrides", "disabledModels"], default: true, isHeavy: false },
    usage: { label: "Usage History & Logs", keys: ["usageHistory", "usageDaily"], default: false, isHeavy: true },
    logs: { label: "Security, Request & Notification Logs", keys: ["securityEvents", "accessEvents", "requestDetails", "errorLogs", "notifications", "settingsHistory"], default: false, isHeavy: true },
  };

  const sections = {};
  let totalBytes = 0;

  for (const [secKey, meta] of Object.entries(sectionMeta)) {
    const data = await exportDb([secKey]);
    const jsonStr = JSON.stringify(data);
    const bytes = Buffer.byteLength(jsonStr, "utf8");

    let count = 0;
    for (const k of meta.keys) {
      const val = data[k];
      if (Array.isArray(val)) count += val.length;
      else if (val && typeof val === "object") count += Object.keys(val).length;
    }

    sections[secKey] = {
      key: secKey,
      label: meta.label,
      bytes,
      count,
      default: meta.default,
      isHeavy: meta.isHeavy,
    };
    totalBytes += bytes;
  }

  return { sections, totalBytes };
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  // Snapshot existing apiKeys BEFORE wiping, so we can fill in missing fields from backup
  const existingApiKeys = {};
  for (const r of db.all(`SELECT * FROM apiKeys`)) {
    existingApiKeys[r.id] = r;
  }

  db.transaction(() => {
    // Selectively wipe and restore only sections present in payload (allows partial backups & backward compatibility)
    if (payload.settings !== undefined) {
      db.run(`DELETE FROM settings`);
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    if (payload.skills !== undefined) {
      db.run(
        `INSERT INTO _meta(key, value) VALUES('skills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [stringifyJson(payload.skills)]
      );
    }

    restoreCatchAll(db, payload, stringifyJson);


    if (payload.skills !== undefined) {
      db.run(
        `INSERT INTO _meta(key, value) VALUES('skills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [stringifyJson(payload.skills)]
      );
    }

    restoreCatchAll(db, payload, stringifyJson);


    if (payload.skills !== undefined) {
      db.run(
        `INSERT INTO _meta(key, value) VALUES('skills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [stringifyJson(payload.skills)]
      );
    }

    restoreCatchAll(db, payload, stringifyJson);


    if (payload.skills !== undefined) {
      db.run(
        `INSERT INTO _meta(key, value) VALUES('skills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [stringifyJson(payload.skills)]
      );
    }

    restoreCatchAll(db, payload, stringifyJson);


    if (payload.providerConnections !== undefined) {
      db.run(`DELETE FROM providerConnections`);
      for (const c of payload.providerConnections || []) {
        const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
        db.run(
          `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.providerNodes !== undefined) {
      db.run(`DELETE FROM providerNodes`);
      for (const n of payload.providerNodes || []) {
        const { id, type, name, createdAt, updatedAt, ...rest } = n;
        db.run(
          `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.proxyPools !== undefined) {
      db.run(`DELETE FROM proxyPools`);
      for (const p of payload.proxyPools || []) {
        const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
        db.run(
          `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.apiKeys !== undefined) {
      db.run(`DELETE FROM apiKeys`);
      for (const k of payload.apiKeys || []) {
        const prev = existingApiKeys[k.id] || {};
        const tokenLimit = k.tokenLimit !== undefined ? Number(k.tokenLimit) : (prev.tokenLimit !== undefined ? Number(prev.tokenLimit) : 0);
        const usedTokens = k.usedTokens !== undefined ? Number(k.usedTokens) : (prev.usedTokens !== undefined ? Number(prev.usedTokens) : 0);
        const limitKind = k.limitKind !== undefined ? k.limitKind : (prev.limitKind || "tokens");
        const requestLimit = k.requestLimit !== undefined ? Number(k.requestLimit) : (prev.requestLimit !== undefined ? Number(prev.requestLimit) : 0);
        const usedRequests = k.usedRequests !== undefined ? Number(k.usedRequests) : (prev.usedRequests !== undefined ? Number(prev.usedRequests) : 0);
        const resetInterval = k.resetInterval !== undefined ? k.resetInterval : (prev.resetInterval || "never");
        const lastResetAt = k.lastResetAt !== undefined ? k.lastResetAt : (prev.lastResetAt || null);
        const allowedModels = k.allowedModels !== undefined ? k.allowedModels : (prev.allowedModels || "*");
        const rpmLimit = k.rpmLimit !== undefined ? Number(k.rpmLimit) : (prev.rpmLimit !== undefined ? Number(prev.rpmLimit) : 0);
        const tpmLimit = k.tpmLimit !== undefined ? Number(k.tpmLimit) : (prev.tpmLimit !== undefined ? Number(prev.tpmLimit) : 0);
        // A backup written before the cost cap existed carries none of these, so the
        // live counter wins over an absent field instead of being zeroed by the restore.
        const dailyCostLimit = k.dailyCostLimit !== undefined ? Number(k.dailyCostLimit) : (prev.dailyCostLimit !== undefined ? Number(prev.dailyCostLimit) : 0);
        const costSpent = k.costSpent !== undefined ? Number(k.costSpent) : (prev.costSpent !== undefined ? Number(prev.costSpent) : 0);
        const costDay = k.costDay !== undefined ? k.costDay : (prev.costDay || "");
        // The whitelist feature is gone; the column survives, so a restore must
        // still pass a value for it.
        const ipWhitelist = "";
        const expiresAt = k.expiresAt !== undefined ? k.expiresAt : (prev.expiresAt || null);
        const systemPrompt = k.systemPrompt !== undefined ? k.systemPrompt : (prev.systemPrompt || "");
        const permissions = k.permissions !== undefined ? k.permissions : (prev.permissions || "");
        const createdBy = k.createdBy !== undefined ? k.createdBy : (prev.createdBy || "");
        const keyGroup = k.keyGroup !== undefined ? k.keyGroup : (prev.keyGroup || "");
        const accessRestricted = k.accessRestricted !== undefined ? (k.accessRestricted ? 1 : 0) : (prev.accessRestricted || 0);
        const accessAllow = k.accessAllow !== undefined ? k.accessAllow : (prev.accessAllow || "");
        const monthlyCostLimit = k.monthlyCostLimit !== undefined ? Number(k.monthlyCostLimit) : (prev.monthlyCostLimit !== undefined ? Number(prev.monthlyCostLimit) : 0);
        const costMonthSpent = k.costMonthSpent !== undefined ? Number(k.costMonthSpent) : (prev.costMonthSpent !== undefined ? Number(prev.costMonthSpent) : 0);
        const costMonth = k.costMonth !== undefined ? k.costMonth : (prev.costMonth || "");

        db.run(
          `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, tokenLimit, usedTokens, limitKind, requestLimit, usedRequests, resetInterval, lastResetAt, allowedModels, rpmLimit, tpmLimit, dailyCostLimit, costSpent, costDay, ipWhitelist, expiresAt, systemPrompt, permissions, createdBy, keyGroup, accessRestricted, accessAllow, monthlyCostLimit, costMonthSpent, costMonth) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            k.id,
            k.key,
            k.name || null,
            k.machineId || null,
            k.isActive === false ? 0 : 1,
            k.createdAt || new Date().toISOString(),
            tokenLimit,
            usedTokens,
            limitKind,
            requestLimit,
            usedRequests,
            resetInterval,
            lastResetAt,
            allowedModels,
            rpmLimit,
            tpmLimit,
            dailyCostLimit,
            costSpent,
            costDay,
            ipWhitelist,
            expiresAt,
            systemPrompt,
            permissions,
            createdBy,
            keyGroup,
            accessRestricted,
            accessAllow,
            monthlyCostLimit,
            costMonthSpent,
            costMonth,
          ]
        );
      }
    }

    if (payload.combos !== undefined) {
      db.run(`DELETE FROM combos`);
      for (const c of payload.combos || []) {
        db.run(
          `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.usageHistory !== undefined) {
      db.run(`DELETE FROM usageHistory`);
      for (const h of payload.usageHistory || []) {
        db.run(
          `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            h.timestamp || new Date().toISOString(),
            h.provider || null,
            h.model || null,
            h.connectionId || null,
            h.apiKey || null,
            h.endpoint || null,
            h.promptTokens || 0,
            h.completionTokens || 0,
            h.cost || 0,
            h.status || null,
            h.tokens || null,
            h.meta || null,
          ]
        );
      }
    }

    if (payload.usageDaily !== undefined) {
      db.run(`DELETE FROM usageDaily`);
      for (const d of payload.usageDaily || []) {
        db.run(
          `INSERT OR REPLACE INTO usageDaily(dateKey, data) VALUES(?, ?)`,
          [d.dateKey, typeof d.data === "string" ? d.data : stringifyJson(d.data)]
        );
      }
    }

    if (payload.modelAliases !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'modelAliases'`);
      for (const [a, m] of Object.entries(payload.modelAliases || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
      }
    }

    if (payload.customModels !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'customModels'`);
      for (const m of payload.customModels || []) {
        const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
      }
    }

    if (payload.mitmAlias !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'mitmAlias'`);
      for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
      }
    }
    if (payload.pricing !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing'`);
      for (const [provider, models] of Object.entries(payload.pricing || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
      }
    }

    if (payload.modelOverrides !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'modelOverrides'`);
      for (const [k, v] of Object.entries(payload.modelOverrides || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelOverrides', ?, ?)`, [k, stringifyJson(v)]);
      }
    }

    if (payload.disabledModels !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'disabledModels'`);
      for (const [provider, ids] of Object.entries(payload.disabledModels || {})) {
        db.run(`INSERT INTO kv(scope, key, value) VALUES('disabledModels', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`, [provider, stringifyJson(ids || [])]);
      }
    }


    // autoBackup rides in its own KV scope. Only touch it when the backup actually
    // carries the section: an old or partial backup must not reset the schedule.
    if (payload.autoBackup !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'autoBackup'`);
      for (const [key, value] of Object.entries(payload.autoBackup || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', ?, ?)`, [key, stringifyJson(value)]);
      }
    }
  });

  return await exportDb();
}

// Progressive variant of importDb used by background import jobs. Same restore
// logic split into one transaction per section, with a progress callback and a
// macrotask yield between sections so the event loop stays responsive.
// importDb and exportDb above are intentionally left unchanged.
export async function importDbProgressive(payload, onProgress) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  // Snapshot existing apiKeys BEFORE wiping, so we can fill in missing fields from backup
  const existingApiKeys = {};
  for (const r of db.all(`SELECT * FROM apiKeys`)) {
    existingApiKeys[r.id] = r;
  }

  const has = (key) => payload[key] !== undefined;
  const stageNames = [
    ["settings", ["settings"]],
    ["providers", ["providerConnections", "providerNodes", "proxyPools"]],
    ["apiKeys", ["apiKeys"]],
    ["combos", ["combos"]],
    ["usage", ["usageHistory", "usageDaily"]],
    ["customModels", ["modelAliases", "customModels", "mitmAlias"]],
    ["pricing", ["pricing", "modelOverrides", "disabledModels"]],
    ["autoBackup", ["autoBackup"]],
  ];
  const stages = stageNames.filter(([, keys]) => keys.some(has));
  const total = stages.length;
  let done = 0;

  const emit = (currentSection) => {
    if (typeof onProgress === "function") {
      onProgress({
        done,
        total,
        percent: total === 0 ? 100 : Math.round((done / total) * 100),
        currentSection,
      });
    }
  };

  const yieldToEventLoop = () => new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });

  const finishStage = async (name, index) => {
    done += 1;
    emit(index + 1 < stages.length ? stages[index + 1][0] : "done");
    await yieldToEventLoop();
  };

  if (total === 0) {
    emit("done");
    return await exportDb();
  }
  emit(stages[0][0]);

  if (has("settings")) {
    db.transaction(() => {
      db.run(`DELETE FROM settings`);
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    });
    await finishStage("settings", stages.findIndex(([name]) => name === "settings"));
  }

  if (has("providerConnections") || has("providerNodes") || has("proxyPools")) {
    db.transaction(() => {
      if (payload.providerConnections !== undefined) {
        db.run(`DELETE FROM providerConnections`);
        for (const c of payload.providerConnections || []) {
          const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
          db.run(
            `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
          );
        }
      }

      if (payload.providerNodes !== undefined) {
        db.run(`DELETE FROM providerNodes`);
        for (const n of payload.providerNodes || []) {
          const { id, type, name, createdAt, updatedAt, ...rest } = n;
          db.run(
            `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
            [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
          );
        }
      }

      if (payload.proxyPools !== undefined) {
        db.run(`DELETE FROM proxyPools`);
        for (const p of payload.proxyPools || []) {
          const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
          db.run(
            `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
            [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
          );
        }
      }
    });
    await finishStage("providers", stages.findIndex(([name]) => name === "providers"));
  }

  if (has("apiKeys")) {
    db.transaction(() => {
      db.run(`DELETE FROM apiKeys`);
      for (const k of payload.apiKeys || []) {
        const prev = existingApiKeys[k.id] || {};
        const tokenLimit = k.tokenLimit !== undefined ? Number(k.tokenLimit) : (prev.tokenLimit !== undefined ? Number(prev.tokenLimit) : 0);
        const usedTokens = k.usedTokens !== undefined ? Number(k.usedTokens) : (prev.usedTokens !== undefined ? Number(prev.usedTokens) : 0);
        const limitKind = k.limitKind !== undefined ? k.limitKind : (prev.limitKind || "tokens");
        const requestLimit = k.requestLimit !== undefined ? Number(k.requestLimit) : (prev.requestLimit !== undefined ? Number(prev.requestLimit) : 0);
        const usedRequests = k.usedRequests !== undefined ? Number(k.usedRequests) : (prev.usedRequests !== undefined ? Number(prev.usedRequests) : 0);
        const resetInterval = k.resetInterval !== undefined ? k.resetInterval : (prev.resetInterval || "never");
        const lastResetAt = k.lastResetAt !== undefined ? k.lastResetAt : (prev.lastResetAt || null);
        const allowedModels = k.allowedModels !== undefined ? k.allowedModels : (prev.allowedModels || "*");
        const rpmLimit = k.rpmLimit !== undefined ? Number(k.rpmLimit) : (prev.rpmLimit !== undefined ? Number(prev.rpmLimit) : 0);
        const tpmLimit = k.tpmLimit !== undefined ? Number(k.tpmLimit) : (prev.tpmLimit !== undefined ? Number(prev.tpmLimit) : 0);
        // A backup written before the cost cap existed carries none of these, so the
        // live counter wins over an absent field instead of being zeroed by the restore.
        const dailyCostLimit = k.dailyCostLimit !== undefined ? Number(k.dailyCostLimit) : (prev.dailyCostLimit !== undefined ? Number(prev.dailyCostLimit) : 0);
        const costSpent = k.costSpent !== undefined ? Number(k.costSpent) : (prev.costSpent !== undefined ? Number(prev.costSpent) : 0);
        const costDay = k.costDay !== undefined ? k.costDay : (prev.costDay || "");
        // The whitelist feature is gone; the column survives, so a restore must
        // still pass a value for it.
        const ipWhitelist = "";
        const expiresAt = k.expiresAt !== undefined ? k.expiresAt : (prev.expiresAt || null);
        const systemPrompt = k.systemPrompt !== undefined ? k.systemPrompt : (prev.systemPrompt || "");
        const permissions = k.permissions !== undefined ? k.permissions : (prev.permissions || "");
        const createdBy = k.createdBy !== undefined ? k.createdBy : (prev.createdBy || "");
        const keyGroup = k.keyGroup !== undefined ? k.keyGroup : (prev.keyGroup || "");
        const accessRestricted = k.accessRestricted !== undefined ? (k.accessRestricted ? 1 : 0) : (prev.accessRestricted || 0);
        const accessAllow = k.accessAllow !== undefined ? k.accessAllow : (prev.accessAllow || "");
        const monthlyCostLimit = k.monthlyCostLimit !== undefined ? Number(k.monthlyCostLimit) : (prev.monthlyCostLimit !== undefined ? Number(prev.monthlyCostLimit) : 0);
        const costMonthSpent = k.costMonthSpent !== undefined ? Number(k.costMonthSpent) : (prev.costMonthSpent !== undefined ? Number(prev.costMonthSpent) : 0);
        const costMonth = k.costMonth !== undefined ? k.costMonth : (prev.costMonth || "");

        db.run(
          `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, tokenLimit, usedTokens, limitKind, requestLimit, usedRequests, resetInterval, lastResetAt, allowedModels, rpmLimit, tpmLimit, dailyCostLimit, costSpent, costDay, ipWhitelist, expiresAt, systemPrompt, permissions, createdBy, keyGroup, accessRestricted, accessAllow, monthlyCostLimit, costMonthSpent, costMonth) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            k.id,
            k.key,
            k.name || null,
            k.machineId || null,
            k.isActive === false ? 0 : 1,
            k.createdAt || new Date().toISOString(),
            tokenLimit,
            usedTokens,
            limitKind,
            requestLimit,
            usedRequests,
            resetInterval,
            lastResetAt,
            allowedModels,
            rpmLimit,
            tpmLimit,
            dailyCostLimit,
            costSpent,
            costDay,
            ipWhitelist,
            expiresAt,
            systemPrompt,
            permissions,
            createdBy,
            keyGroup,
            accessRestricted,
            accessAllow,
            monthlyCostLimit,
            costMonthSpent,
            costMonth,
          ]
        );
      }
    });
    await finishStage("apiKeys", stages.findIndex(([name]) => name === "apiKeys"));
  }

  if (has("combos")) {
    db.transaction(() => {
      db.run(`DELETE FROM combos`);
      for (const c of payload.combos || []) {
        db.run(
          `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
        );
      }
    });
    await finishStage("combos", stages.findIndex(([name]) => name === "combos"));
  }

  if (has("usageHistory") || has("usageDaily")) {
    db.transaction(() => {
      if (payload.usageHistory !== undefined) {
        db.run(`DELETE FROM usageHistory`);
        for (const h of payload.usageHistory || []) {
          db.run(
            `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              h.timestamp || new Date().toISOString(),
              h.provider || null,
              h.model || null,
              h.connectionId || null,
              h.apiKey || null,
              h.endpoint || null,
              h.promptTokens || 0,
              h.completionTokens || 0,
              h.cost || 0,
              h.status || null,
              h.tokens || null,
              h.meta || null,
            ]
          );
        }
      }

      if (payload.usageDaily !== undefined) {
        db.run(`DELETE FROM usageDaily`);
        for (const d of payload.usageDaily || []) {
          db.run(
            `INSERT OR REPLACE INTO usageDaily(dateKey, data) VALUES(?, ?)`,
            [d.dateKey, typeof d.data === "string" ? d.data : stringifyJson(d.data)]
          );
        }
      }
    });
    await finishStage("usage", stages.findIndex(([name]) => name === "usage"));
  }

  if (has("modelAliases") || has("customModels") || has("mitmAlias")) {
    db.transaction(() => {
      if (payload.modelAliases !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'modelAliases'`);
        for (const [a, m] of Object.entries(payload.modelAliases || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
        }
      }

      if (payload.customModels !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'customModels'`);
        for (const m of payload.customModels || []) {
          const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
        }
      }

      if (payload.mitmAlias !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'mitmAlias'`);
        for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
        }
      }
    });
    await finishStage("customModels", stages.findIndex(([name]) => name === "customModels"));
  }

  if (has("pricing") || has("modelOverrides") || has("disabledModels")) {
    db.transaction(() => {
      if (payload.pricing !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'pricing'`);
        for (const [provider, models] of Object.entries(payload.pricing || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
        }
      }

      if (payload.modelOverrides !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'modelOverrides'`);
        for (const [k, v] of Object.entries(payload.modelOverrides || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelOverrides', ?, ?)`, [k, stringifyJson(v)]);
        }
      }

      if (payload.disabledModels !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'disabledModels'`);
        for (const [provider, ids] of Object.entries(payload.disabledModels || {})) {
          db.run(`INSERT INTO kv(scope, key, value) VALUES('disabledModels', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`, [provider, stringifyJson(ids || [])]);
        }
      }
    });
    await finishStage("pricing", stages.findIndex(([name]) => name === "pricing"));
  }

  if (has("autoBackup")) {
    db.transaction(() => {
      db.run(`DELETE FROM kv WHERE scope = 'autoBackup'`);
      for (const [key, value] of Object.entries(payload.autoBackup || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', ?, ?)`, [key, stringifyJson(value)]);
      }
    });
    await finishStage("autoBackup", stages.findIndex(([name]) => name === "autoBackup"));
  }

  // Catch-all data (kvScopes like autoBackup's own schedule, log tables, meta)
  // also belongs to progressive imports: a backup that carries it must not
  // silently drop it just because it has no dedicated stage.
  if (payload.kvScopes !== undefined || payload.meta !== undefined) {
    db.transaction(() => {
      restoreCatchAll(db, payload, stringifyJson);
    })();
  }

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}