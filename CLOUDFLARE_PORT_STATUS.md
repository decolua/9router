# Cloudflare Workers port status

Branch: `cloudflare-port`

## Infrastructure prepared
- OpenNext Cloudflare build/preview/deploy scripts are present in `package.json`.
- Wrangler binds the D1 database as `env.DB` and uses `migrations/`.
- `migrations/0001_initial.sql` creates the initial 9Router data schema.
- `src/lib/db/adapters/cloudflareD1Adapter.js` provides async D1 `get/all/run/exec/batch` primitives.

## D1-awaitable repository work completed
- `helpers/kvStore.js`
- `repos/apiKeysRepo.js`
- `repos/settingsRepo.js`
- `repos/nodesRepo.js`
- `repos/proxyPoolsRepo.js`
- `repos/combosRepo.js`

These modules now await database reads/writes where updated. Local SQLite remains supported by awaiting its synchronous return values.

## Important: not deploy-ready yet
The D1 adapter is deliberately **not selected by `driver.js` yet**. Other repositories and database entry points still use synchronous SQLite calls and interactive `transaction()`. Selecting D1 before those call sites are migrated would break the app.

Remaining database work includes:
- connections, usage history, request details, pricing, aliases, disabled models, import/export and migration/bootstrap paths;
- removing Node filesystem access from the Worker database initialization path;
- replacing interactive transactions with awaited queries or atomic D1 `batch()` calls;
- auditing database call sites outside `src/lib/db`.

After the database port, the app still needs a Cloudflare build and runtime audit for Node-only features (local files, native SQLite, tunnels, MITM, browser/runtime downloads, and updater services). Those features cannot be assumed to run inside Workers.

## Deployment safety
Do not run `deploy:cloudflare` yet. First finish the D1 port, run the production build/preview, and apply migrations to the remote database only after validation.
