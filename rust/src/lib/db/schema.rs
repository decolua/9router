type Table = (&'static str, &'static [(&'static str, &'static str)], &'static [&'static str]);

pub const TABLES: &[Table] = &[
    (
        "_meta",
        &[("key", "TEXT PRIMARY KEY"), ("value", "TEXT NOT NULL")],
        &[],
    ),
    (
        "settings",
        &[
            ("id", "INTEGER PRIMARY KEY CHECK (id = 1)"),
            ("data", "TEXT NOT NULL"),
        ],
        &[],
    ),
    (
        "providerConnections",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("provider", "TEXT NOT NULL"),
            ("authType", "TEXT NOT NULL"),
            ("name", "TEXT"),
            ("email", "TEXT"),
            ("priority", "INTEGER"),
            ("isActive", "INTEGER DEFAULT 1"),
            ("data", "TEXT NOT NULL"),
            ("createdAt", "TEXT NOT NULL"),
            ("updatedAt", "TEXT NOT NULL"),
        ],
        &[
            "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
            "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
            "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
        ],
    ),
    (
        "providerNodes",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("type", "TEXT"),
            ("name", "TEXT"),
            ("data", "TEXT NOT NULL"),
            ("createdAt", "TEXT NOT NULL"),
            ("updatedAt", "TEXT NOT NULL"),
        ],
        &["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
    ),
    (
        "proxyPools",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("isActive", "INTEGER DEFAULT 1"),
            ("testStatus", "TEXT"),
            ("data", "TEXT NOT NULL"),
            ("createdAt", "TEXT NOT NULL"),
            ("updatedAt", "TEXT NOT NULL"),
        ],
        &[
            "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
            "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
        ],
    ),
    (
        "apiKeys",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("key", "TEXT UNIQUE NOT NULL"),
            ("name", "TEXT"),
            ("machineId", "TEXT"),
            ("isActive", "INTEGER DEFAULT 1"),
            ("createdAt", "TEXT NOT NULL"),
            ("accessRestricted", "INTEGER DEFAULT 0"),
            ("accessAllow", "TEXT"),
            ("note", "TEXT"),
            ("limitType", "TEXT"),
            ("limitValue", "REAL"),
            ("limitReset", "TEXT"),
            ("expiresAt", "TEXT"),
        ],
        &["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
    ),
    (
        "combos",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("name", "TEXT UNIQUE NOT NULL"),
            ("kind", "TEXT"),
            ("models", "TEXT NOT NULL"),
            ("createdAt", "TEXT NOT NULL"),
            ("updatedAt", "TEXT NOT NULL"),
        ],
        &["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
    ),
    (
        "kv",
        &[
            ("scope", "TEXT NOT NULL"),
            ("key", "TEXT NOT NULL"),
            ("value", "TEXT NOT NULL"),
        ],
        &["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
    ),
    (
        "thinkingCache",
        &[
            ("key", "TEXT PRIMARY KEY"),
            ("kind", "TEXT NOT NULL"),
            ("expiresAt", "INTEGER NOT NULL"),
            ("sizeBytes", "INTEGER NOT NULL"),
            ("payload", "TEXT NOT NULL"),
        ],
        &["CREATE INDEX IF NOT EXISTS idx_thinking_expiry ON thinkingCache(expiresAt, sizeBytes)"],
    ),
    (
        "usageHistory",
        &[
            ("id", "INTEGER PRIMARY KEY AUTOINCREMENT"),
            ("timestamp", "TEXT NOT NULL"),
            ("provider", "TEXT"),
            ("model", "TEXT"),
            ("connectionId", "TEXT"),
            ("apiKey", "TEXT"),
            ("endpoint", "TEXT"),
            ("promptTokens", "INTEGER DEFAULT 0"),
            ("completionTokens", "INTEGER DEFAULT 0"),
            ("cost", "REAL DEFAULT 0"),
            ("status", "TEXT"),
            ("tokens", "TEXT"),
            ("meta", "TEXT"),
        ],
        &[
            "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
            "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
            "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
            "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
            "CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp)",
        ],
    ),
    (
        "usageDaily",
        &[("dateKey", "TEXT PRIMARY KEY"), ("data", "TEXT NOT NULL")],
        &[],
    ),
    (
        "requestDetails",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("timestamp", "TEXT NOT NULL"),
            ("provider", "TEXT"),
            ("model", "TEXT"),
            ("connectionId", "TEXT"),
            ("status", "TEXT"),
            ("data", "TEXT NOT NULL"),
        ],
        &[
            "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
            "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
            "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
            "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
        ],
    ),
];

pub(super) fn requires_existing_value(table: &str, column: &str) -> bool {
    column == "isActive"
        || match table {
            "apiKeys" => !matches!(column, "name" | "note" | "updatedAt"),
            "combos" => matches!(column, "kind" | "tools" | "maxTools"),
            "usageHistory" => matches!(column, "apiKey" | "promptTokens" | "completionTokens" | "cost" | "tokens"),
            _ => false,
        }
}

// Only for recognizing and repairing existing v2 databases, never for migrating v1.
pub const V2_EXTENSIONS: &[Table] = &[
    (
        "apiKeys",
        &[
            ("kind", "TEXT DEFAULT 'llm'"),
            ("tokenLimit", "INTEGER DEFAULT 0"),
            ("usedTokens", "INTEGER DEFAULT 0"),
            ("allowedModels", "TEXT"),
            ("updatedAt", "TEXT"),
        ],
        &["CREATE INDEX idx_ak_kind ON apiKeys(kind)"],
    ),
    (
        "combos",
        &[
            ("tools", "TEXT"),
            ("maxTools", "INTEGER"),
            ("isActive", "INTEGER DEFAULT 0"),
        ],
        &[],
    ),
    (
        "mcpServers",
        &[
            ("id", "TEXT PRIMARY KEY"),
            ("name", "TEXT NOT NULL"),
            ("type", "TEXT NOT NULL"),
            ("isActive", "INTEGER DEFAULT 1"),
            ("testStatus", "TEXT"),
            ("data", "TEXT NOT NULL"),
            ("createdAt", "TEXT NOT NULL"),
            ("updatedAt", "TEXT NOT NULL"),
        ],
        &[
            "CREATE INDEX idx_ms_active ON mcpServers(isActive)",
            "CREATE INDEX idx_ms_type ON mcpServers(type)",
        ],
    ),
];
