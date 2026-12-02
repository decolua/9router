/**
 * Cloudflare D1 adapter primitives.
 *
 * D1 is asynchronous. This adapter intentionally exposes async methods and
 * does not emulate SQLite's synchronous transaction() API. Repository
 * functions must await get/all/run and use batch() for atomic write groups
 * before this adapter is selected by driver.js.
 */
export function createCloudflareD1Adapter(database) {
  if (!database || typeof database.prepare !== "function" || typeof database.batch !== "function") {
    throw new TypeError("[DB] Invalid Cloudflare D1 binding");
  }

  const prepare = (sql, params = []) => {
    const statement = database.prepare(sql);
    return params.length ? statement.bind(...params) : statement;
  };

  return {
    driver: "cloudflare-d1",

    async get(sql, params = []) {
      return await prepare(sql, params).first();
    },

    async all(sql, params = []) {
      const result = await prepare(sql, params).all();
      return result?.results || [];
    },

    async run(sql, params = []) {
      return await prepare(sql, params).run();
    },

    async exec(sql) {
      return await database.exec(sql);
    },

    async batch(operations) {
      if (!Array.isArray(operations) || operations.length === 0) return [];
      const statements = operations.map(({ sql, params = [] }) => prepare(sql, params));
      return await database.batch(statements);
    },

    // D1 does not support interactive transactions. A batch is atomic and
    // should be used when all statements are known before execution.
    transaction() {
      throw new Error(
        "[DB] Interactive SQLite transactions are not supported by Cloudflare D1. " +
        "Refactor this operation to use awaited queries and db.batch()."
      );
    },
  };
}

/**
 * Resolve the D1 binding from the OpenNext request context.
 * Keep this lazy so Node/Bun development never imports Cloudflare runtime code.
 */
export async function getCloudflareD1Adapter() {
  const { getCloudflareContext } = await import("@opennextjs/cloudflare");
  const context = getCloudflareContext();
  const database = context?.env?.DB;
  if (!database) {
    throw new Error(
      "[DB] Cloudflare D1 binding 'DB' is unavailable. Check wrangler.jsonc and run inside the Workers runtime."
    );
  }
  return createCloudflareD1Adapter(database);
}
