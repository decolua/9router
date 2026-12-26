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
  const rows = db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Internal sync reorder - must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) - see createProviderConnection.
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


// OAuth providers whose token response carries no email (kimi, nous, codebuddy,
// minimax-code, …) used to insert a fresh row on every login: with no identity
// the dedupe branch above can never match, so re-authorising the same account
// piled up duplicates and the pool showed "unknown" entries. Tokens are usually
// JWTs, so fall back to their claims before giving up on identity.
function decodeJwtClaims(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return null;
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function deriveOauthIdentity(data) {
  if (data.authType !== "oauth") return data;
  if (data.email) return data;
  const claims =
    decodeJwtClaims(data.idToken) ||
    decodeJwtClaims(data.id_token) ||
    decodeJwtClaims(data.accessToken) ||
    null;
  if (!claims) return data;
  const email =
    (typeof claims.email === "string" && claims.email) ||
    (typeof claims.preferred_username === "string" && claims.preferred_username.includes("@")
      ? claims.preferred_username
      : null) ||
    (typeof claims.sub === "string" && claims.sub ? `${data.provider}-user-${claims.sub}` : null);
  if (!email) return data;
  return {
    ...data,
    email,
    displayName:
      data.displayName ||
      (typeof claims.email === "string" ? claims.email : undefined) ||
      (typeof claims.name === "string" ? claims.name : undefined),
    providerSpecificData: {
      ...(data.providerSpecificData || {}),
      identitySource: "jwt-claims",
      ...(typeof claims.sub === "string" ? { subjectId: claims.sub } : {}),
    },
  };
}

export async function createProviderConnection(input) {
  const data = deriveOauthIdentity(input);
  const db = await getAdapter();
  const now = new Date().toISOString();
  let result;

  db.transaction(() => {
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key - the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [data.provider, "apikey", data.name]
        ).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find(c => {
        if (c.authType !== "oauth" || c.email !== data.email) return false;

        // Codex/OpenAI can issue multiple OAuth grants for the same email.
        // Refresh tokens are rotated single-use; collapsing a new login onto an
        // existing bare-email row overwrites the first account's token pair and
        // makes it look "invalid" after adding a second account. Only update an
        // existing Codex row when both rows expose the same ChatGPT account ID.
        if (data.provider === "codex") {
          const existingWs = c.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }

        // Workspace providers use workspace ID when both sides have it
        const existingWs = c.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs && !existingWs) return false;
        if (!incomingWs && existingWs) return false;
        // Non-workspace providers: match on (email + username) so cross-IdP
        // accounts don't overwrite each other. Require username on both sides
        // - if only one side has it, treat as a distinct identity rather than
        // collapsing onto the bare-email fallback (which would re-introduce
        // the cross-IdP overwrite).
        const existingUsername = c.providerSpecificData?.username;
        if (incomingUsername && existingUsername) {
          return incomingUsername === existingUsername;
        }
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find(c => c.authType === "apikey" && c.name === data.name);
    }
    // access_token: never dedup - user manages duplicates manually

    // Legacy OAuth rows were stored without an email (the old freepi flow
    // returned {} when /me/stats failed), so an email-only dedupe can never
    // match them and every re-authorise appended a duplicate. Fall back to the
    // provider-side handle / subject those rows do carry.
    if (!existing && data.authType === "oauth") {
      const incomingHandle = data.providerSpecificData?.handle;
      const incomingSubject =
        data.providerSpecificData?.subjectId || data.providerSpecificData?.subject;
      if (incomingHandle || incomingSubject) {
        existing = all.find((c) => {
          if (c.authType !== "oauth" || c.email) return false;
          const psd = c.providerSpecificData || {};
          if (incomingHandle && psd.handle === incomingHandle) return true;
          return Boolean(
            incomingSubject &&
              (psd.subjectId === incomingSubject || psd.subject === incomingSubject),
          );
        });
        if (existing) {
          // Adopt the derived identity so the next login matches on email.
          existing = { ...existing, email: data.email };
        }
      }
    }

    if (existing) {
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (data.allowOverwrite === false) {
        const err = new Error(
          `A connection named "${existing.name}" already exists for provider "${data.provider}". ` +
          `Pass allowOverwrite: true to replace it.`
        );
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
      // MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
      // apikey path no longer has the whole pool in memory, and the aggregate
      // is served by the index instead of a row scan. #4311
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }

    const conn = {
      id: uuidv4(),
      provider: data.provider,
      authType: data.authType || "oauth",
      name: connectionName,
      priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now,
      updatedAt: now,
    };
    for (const f of OPTIONAL_FIELDS) {
      if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length > 0) {
      conn.providerSpecificData = data.providerSpecificData;
    }
    if (data.email !== undefined) conn.email = data.email;

    upsert(db, conn);
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert - O(pool) -
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  return result;
}

// Critical: OAuth refresh token race - atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  const db = await getAdapter();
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

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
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

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  return before?.n || 0;
}

export async function reorderProviderConnections(providerId) {
  const db = await getAdapter();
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
  db.transaction(() => {
    const rows = db.all(`SELECT * FROM providerConnections`);
    for (const row of rows) {
      const conn = rowToConn(row);
      let dirty = false;
      for (const f of fieldsToCheck) {
        if (conn[f] === null || conn[f] === undefined) {
          if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
        }
      }
      if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
        delete conn.providerSpecificData;
        cleaned++;
        dirty = true;
      }
      if (dirty) upsert(db, conn);
    }
  });
  return cleaned;
}

const DEAD_TEST_STATUSES = new Set(["unavailable", "error", "expired", "invalid"]);
const DEAD_ERROR_CODES = new Set([401, 402, 403]);
const DEAD_ERROR_PATTERNS = [
  "quota", "insufficient", "exhausted", "out of credits", "no credits",
  "invalid token", "token revoked", "token expired", "account suspended",
  "balance is insufficient", "payment required", "unauthorized",
];

function isDeadConnection(conn) {
  if (!conn) return false;
  // Never prune a connection an operator just re-authorized.
  if (conn.testStatus === "active") return false;
  if (conn.testStatus && DEAD_TEST_STATUSES.has(String(conn.testStatus).toLowerCase())) return true;
  const code = Number(conn.errorCode);
  if (Number.isFinite(code) && DEAD_ERROR_CODES.has(code)) return true;
  const msg = String(conn.lastError || "").toLowerCase();
  if (msg && DEAD_ERROR_PATTERNS.some((p) => msg.includes(p))) return true;
  return false;
}

/**
 * Delete provider connections that are provably unusable: failed test status,
 * 401/402/403 error codes, or an error message that says the credential/quota is
 * gone. Anything ambiguous (network error, rate limit, timeout) is kept, a bad
 * afternoon at the provider must not wipe the account list.
 */
export async function pruneDeadProviderConnections({ includeWeb = true, dryRun = false } = {}) {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM providerConnections`);
  const removed = [];
  for (const row of rows) {
    if (!includeWeb && String(row.authType || "").toLowerCase() === "cookie") continue;
    const conn = rowToConn(row);
    if (!isDeadConnection(conn)) continue;
    removed.push({ id: conn.id, name: conn.name || conn.email || conn.id, provider: conn.provider, testStatus: conn.testStatus || null, errorCode: conn.errorCode ?? null });
  }
  if (!dryRun && removed.length) {
    const ids = removed.map((r) => r.id);
    db.transaction(() => {
      for (const id of ids) db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    });
  }
  return { count: removed.length, removed, dryRun };
}

export { isDeadConnection };

/**
 * Bulk add API key connections for one provider, returning per-entry results.
 * Reuses createProviderConnection so sealing, normalization and priority
 * assignment stay identical to a single-key add.
 */
export async function bulkCreateProviderConnections(provider, keys = []) {
  const existing = await getProviderConnections({ provider });
  const seen = new Set(existing.map((c) => String(c.apiKey || "").trim()).filter(Boolean));
  const created = [];
  const failed = [];
  const duplicates = [];

  for (let i = 0; i < keys.length; i++) {
    const entry = keys[i] || {};
    const apiKey = String(entry.apiKey || "").trim();
    const name = String(entry.name || `Key ${i + 1}`).trim();
    if (!apiKey) {
      failed.push({ index: i, error: "Empty API key" });
      continue;
    }
    if (seen.has(apiKey)) {
      duplicates.push({ index: i, name, error: "Duplicate API key" });
      continue;
    }
    try {
      const conn = await createProviderConnection({
        provider,
        authType: "apikey",
        name,
        apiKey,
        providerSpecificData: entry.providerSpecificData || {},
      });
      seen.add(apiKey);
      created.push(conn.id);
    } catch (err) {
      failed.push({ index: i, name, error: err?.message || "Insert failed" });
    }
  }
  return { created, failed, duplicates };
}
