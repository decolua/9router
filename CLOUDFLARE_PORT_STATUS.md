# Cloudflare Workers port status

Branch: `cloudflare-port`

## Implemented

- OpenNext Cloudflare build, preview, deploy and upload scripts are configured.
- Wrangler binds the existing D1 database as `DB` and uses `migrations/`.
- `migrations/0001_initial.sql` creates the initial application schema.
- The database driver now selects Cloudflare D1 in a Workers request context and skips the filesystem-backed SQLite migration runner there. Local SQLite paths are loaded lazily only for Node.js fallback.
- Async D1 repository paths are implemented for settings, API keys, provider connections, provider nodes, proxy pools, combos, aliases, disabled models, pricing, usage history, request details, and KV helpers.
- Database export/import has a D1-specific async path.
- D1 usage daily aggregates use compare-and-swap updates to reduce lost increments under concurrent writes.
- Provider connection D1 updates use optimistic concurrency to protect concurrent OAuth token refreshes.
- Dashboard JWT and initial password resolution support Cloudflare Worker secrets.
- Host-only routes that require local files, child processes, tunnels, or local listeners are explicitly blocked with HTTP 501 in Workers.
- A GitHub Actions workflow builds OpenNext, applies D1 migrations to a local test database, and dry-runs the Worker bundle.

## Required Worker secrets

Set both secrets before enabling dashboard login:

- `JWT_SECRET`
- `INITIAL_PASSWORD`

See [CLOUDFLARE_DEPLOY.md](./CLOUDFLARE_DEPLOY.md) for commands and deployment prerequisites.

## Remaining validation before production

- A successful CI run for the latest commit is still required. Earlier runs exposed and helped fix a connection-repository syntax error and a Bun-only SQLite bundling dependency; those earlier runs are not successful final validation.
- Verify the latest D1 migration SQL and Worker dry-run in CI.
- Deploy first to a staging Worker, then smoke-test login, provider connection CRUD, API-key validation, LLM API routing, usage history, and database export/import.
- D1 create/deduplication flows still include read-then-write behavior; concurrent duplicate connection creation should be load-tested.
- Observability detail writes use a buffered timer and do not yet integrate with Workers `waitUntil()`; treat request-detail logging as best-effort until validated.
- Workers cannot provide a persistent host filesystem, arbitrary child processes, local proxy listeners, desktop/browser automation, or the local updater. Those features must stay disabled or run on a separate Node.js host.

## Deployment status

**Not yet certified for production deployment.** The D1 adapter is wired into the Worker runtime, but a successful latest build and a staging runtime smoke test are still required. Do not apply migrations to the remote production database or deploy production traffic until those checks pass.
