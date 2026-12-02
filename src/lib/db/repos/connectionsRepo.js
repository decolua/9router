import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (patch?.testStatus !== "active") return patch;

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  return normalized;
}

function rowToConn(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

function upsert(db, c) {
  const r = connToRow(c);
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}


async function upsertD1(db, connection) {
  const r = connToRow(connection);
  await db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

async function reorderD1(db, providerId) {
  const rows = await db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId]);
  const list = rows.map(rowToConn);
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    return pDiff || (new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  });
  const ops = [];
  list.forEach((connection, index) => {
    const priority = index + 1;
    if ((connection.priority || 0) !== priority) {
      ops.push({ sql: `UPDATE providerConnections SET priority = ? WHERE id = ?`, params: [priority, connection.id] });
    }
  });
  if (ops.length) await db.batch(ops);
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

export async function getProviderConnections(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.provider) { where.push("provider = ?"); params.push(filter.provider); }
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = await db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
function reorderInTx(db, providerId) {
  const list = db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId]).map(rowToConn);
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    if (pDiff !== 0) return pDiff;
    return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  });
  list.forEach((c, i) => {
    const want = i + 1;
    if ((c.priority || 0) !== want) {
      db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [want, c.id]);
    }
  });
}

export async function createProviderConnection(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();

  if (db.driver === "cloudflare-d1") {
    const isApikey = data.authType === "apikey" && !!data.name;
    const rows = await db.all(
      isApikey
        ? `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`
        : `SELECT * FROM providerConnections WHERE provider = ?`,
      isApikey ? [data.provider, "apikey", data.name] : [data.provider]
    );
    const all = rows.map(rowToConn);
    const countRow = await db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider]);
    const poolSize = countRow?.n ?? all.length;
    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find((conn) => {
        if (conn.authType !== "oauth" || conn.email !== data.email) return false;
        if (data.provider === "codex") return !!incomingWs && !!conn.providerSpecificData?.chatgptAccountId && incomingWs === conn.providerSpecificData.chatgptAccountId;
        const existingWs = conn.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs || existingWs) return false;
        const existingUsername = conn.providerSpecificData?.username;
        if (incomingUsername && existingUsername) return incomingUsername === existingUsername;
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find((conn) => conn.authType === "apikey" && conn.name === data.name);
    }
    if (existing) {
      if (data.allowOverwrite === false) {
        const err = new Error(`A connection named "${existing.name}" already exists for provider "${data.provider}". Pass allowOverwrite: true to replace it.`);
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: now };
      await upsertD1(db, merged);
      return merged;
    }
    let connectionName = data.name || null;
    if (!connectionName && (data.authType === "oauth" || data.authType === "access_token")) {
      connectionName = deriveConnectionName(data, data.email || `Account ${poolSize + 1}`);
    }
    let connectionPriority = data.priority;
    if (!connectionPriority) {
      const maxRow = await db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }
    const conn = {
      id: uuidv4(), provider: data.provider, authType: data.authType || "oauth",
      name: connectionName, priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now, updatedAt: now,
    };
    for (const field of OPTIONAL_FIELDS) {
      if (data[field] !== undefined && data[field] !== null) conn[field] = data[field];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length) conn.providerSpecificData = data.providerSpecificData;
    if (data.email !== undefined) conn.email = data.email;
    await upsertD1(db, conn);
    return conn;
  }

  let result;
  db.transaction(() => {
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? db.all(`SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`, [data.provider, "apikey", data.name]).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find((conn) => {
        if (conn.authType !== "oauth" || conn.email !== data.email) return false;
        if (data.provider === "codex") {
          const existingWs = conn.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }
        const existingWs = conn.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs || existingWs) return false;
        const existingUsername = conn.providerSpecificData?.username;
        if (incomingUsername && existingUsername) return incomingUsername === existingUsername;
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find((conn) => conn.authType === "apikey" && conn.name === data.name);
    }
    if (existing) {
      if (data.allowOverwrite === false) {
        const err = new Error(`A connection named "${existing.name}" already exists for provider "${data.provider}". Pass allowOverwrite: true to replace it.`);
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: now };
      upsert(db, merged);
      result = merged;
      return;
    }

    let connectionName = data.name || null;
    if (!connectionName && (data.authType === "oauth" || data.authType === "access_token")) {
      connectionName = deriveConnectionName(data, data.email || `Account ${poolSize + 1}`);
    }
    let connectionPriority = data.priority;
    if (!connectionPriority) {
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }
    const conn = {
      id: uuidv4(), provider: data.provider, authType: data.authType || "oauth",
      name: connectionName, priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now, updatedAt: now,
    };
    for (const field of OPTIONAL_FIELDS) {
      if (data[field] !== undefined && data[field] !== null) conn[field] = data[field];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length) conn.providerSpecificData = data.providerSpecificData;
    if (data.email !== undefined) conn.email = data.email;
    upsert(db, conn);
    result = conn;
  });
  return result;
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  const db = await getAdapter();
  if (db.driver !== "cloudflare-d1") {
    let result;
    db.transaction(() => {
      const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
      if (!row) { result = null; return; }
      const existing = rowToConn(row);
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
      upsert(db, merged);
      if (data.priority !== undefined) reorderInTx(db, existing.provider);
      result = merged;
    });
    return result;
  }
  // Optimistic compare-and-swap: preserve concurrent OAuth refresh-token updates.
  const baseFields = new Set(["id", "provider", "authType", "name", "email", "priority", "isActive", "createdAt", "updatedAt"]);
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return null;
    const existing = rowToConn(row);
    const normalized = resetHealthStateOnActivation(existing, data);
    const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
    const patch = Object.fromEntries(Object.entries(normalized).filter(([key]) => !baseFields.has(key)));
    const result = await db.run(
      `UPDATE providerConnections
       SET provider = ?, authType = ?, name = ?, email = ?, priority = ?, isActive = ?,
           data = json_patch(data, ?), updatedAt = ?
       WHERE id = ? AND updatedAt = ? AND data = ?`,
      [merged.provider, merged.authType, merged.name ?? null, merged.email ?? null,
       merged.priority ?? null, merged.isActive === false ? 0 : 1, stringifyJson(patch),
       merged.updatedAt, id, row.updatedAt, row.data]
    );
    if (result?.meta?.changes > 0) {
      if (data.priority !== undefined) await reorderD1(db, existing.provider);
      return merged;
    }
  }
  throw new Error("[DB] Connection changed concurrently; retry the update.");
}

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
  if (db.driver !== "cloudflare-d1") {
    let ok = false;
    db.transaction(() => {
      const row = db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
      if (!row) return;
      db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
      reorderInTx(db, row.provider);
      ok = true;
    });
    return ok;
  }
  const row = await db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
  if (!row) return false;
  await db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
  await reorderD1(db, row.provider);
  return true;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = await db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  await db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  return before?.n || 0;
}

export async function reorderProviderConnections(providerId) {
  const db = await getAdapter();
  if (db.driver === "cloudflare-d1") return reorderD1(db, providerId);
  db.transaction(() => reorderInTx(db, providerId));
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
  ];
  let cleaned = 0;
  const rows = await db.all(`SELECT * FROM providerConnections`);
  const ops = [];
  for (const row of rows) {
    const conn = rowToConn(row);
    let dirty = false;
    for (const field of fieldsToCheck) {
      if (conn[field] === null || conn[field] === undefined) {
        if (field in conn) { delete conn[field]; cleaned++; dirty = true; }
      }
    }
    if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
      delete conn.providerSpecificData;
      cleaned++;
      dirty = true;
    }
    if (dirty) {
      if (db.driver === "cloudflare-d1") {
        const r = connToRow(conn);
        ops.push({ sql: `UPDATE providerConnections SET data = ?, updatedAt = ? WHERE id = ?`, params: [r.data, r.updatedAt, r.id] });
      } else {
        upsert(db, conn);
      }
    }
  }
  if (ops.length) await db.batch(ops);
  return cleaned;
}

