// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup - it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 17;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      tokenLimit: "INTEGER DEFAULT 0",
      usedTokens: "INTEGER DEFAULT 0",
      resetInterval: "TEXT DEFAULT 'never'",
      lastResetAt: "TEXT",
      allowedModels: "TEXT DEFAULT '*'",
      rpmLimit: "INTEGER DEFAULT 0",
      tpmLimit: "INTEGER DEFAULT 0",
      ipWhitelist: "TEXT DEFAULT ''",
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT DEFAULT ''",
      expiresAt: "TEXT",
      systemPrompt: "TEXT DEFAULT ''",
      permissions: "TEXT DEFAULT ''",
      createdBy: "TEXT DEFAULT ''",
      keyGroup: "TEXT DEFAULT ''",
      // One key is bounded by exactly one kind of budget: tokens, money, or requests.
      // Three caps can be stored at once (a key may switch later without losing the
      // other numbers) but only the selected one is enforced, so a key can never be
      // blocked by a limit the owner meant to replace.
      limitKind: "TEXT DEFAULT 'tokens'",
      requestLimit: "INTEGER DEFAULT 0",
      usedRequests: "INTEGER DEFAULT 0",
      dailyCostLimit: "REAL DEFAULT 0",
      costSpent: "REAL DEFAULT 0",
      costDay: "TEXT DEFAULT ''",
      // Monthly cap rides alongside the daily one: same limitKind gate, but the
      // counter is stamped with the UTC month so yesterday's spend never blocks.
      monthlyCostLimit: "REAL DEFAULT 0",
      costMonthSpent: "REAL DEFAULT 0",
      costMonth: "TEXT DEFAULT ''",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      // 0 means auto: the window follows the largest member model.
      contextWindow: "INTEGER DEFAULT 0",
      // Per-combo daily money cap, accrued from usage rows whose requested model
      // is this combo name. 0 disables the cap.
      dailyCostLimit: "REAL DEFAULT 0",
      costSpent: "REAL DEFAULT 0",
      costDay: "TEXT DEFAULT ''",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  // Persistent security trail. loginLimiter kept failures in a Map that died
  // with the process, so repeated probing across restarts was invisible.
  securityEvents: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      at: "TEXT NOT NULL",
      type: "TEXT NOT NULL",
      severity: "TEXT NOT NULL",
      ip: "TEXT NOT NULL",
      actor: "TEXT",
      method: "TEXT",
      path: "TEXT",
      status: "INTEGER DEFAULT 0",
      detail: "TEXT",
      userAgent: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_se_at ON securityEvents(at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_se_severity ON securityEvents(severity)",
      "CREATE INDEX IF NOT EXISTS idx_se_type ON securityEvents(type)",
    ],
  },
  // Recent dashboard/API traffic (excluding LLM streams), trimmed in place.
  accessEvents: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      at: "TEXT NOT NULL",
      method: "TEXT",
      path: "TEXT",
      status: "INTEGER DEFAULT 0",
      ms: "INTEGER DEFAULT 0",
      ip: "TEXT",
      role: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ae_at ON accessEvents(at DESC)"],
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
  errorLogs: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      endpoint: "TEXT",
      statusCode: "INTEGER",
      errorMessage: "TEXT NOT NULL",
      errorType: "TEXT",
      stack: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_el_ts ON errorLogs(timestamp DESC)"],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
