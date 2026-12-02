# Cloudflare Workers port status

Branch: `cloudflare-port`

## Implemented

- OpenNext Cloudflare build, preview, deploy and upload scripts are configured.
- `open-next.config.ts` is present in the project root.
- Wrangler binds the existing D1 database as `DB` and uses `migrations/`.
- `migrations/0001_initial.sql` creates the initial application schema.
- The database driver selects Cloudflare D1 in a Workers request context and skips the filesystem-backed SQLite migration runner there. Local SQLite paths are loaded lazily only for Node.js fallback.
- Async D1 repository paths are implemented for settings, API keys, provider connections, provider nodes, proxy pools, combos, aliases, disabled models, pricing, usage history, request details, and KV helpers.
- Database export/import has a D1-specific async path.
- D1 usage daily aggregates use compare-and-swap updates to reduce lost increments under concurrent writes.
- Provider connection D1 updates use optimistic concurrency to protect concurrent OAuth token refreshes.
- Dashboard JWT and initial password resolution support Cloudflare Worker secrets.
- Host-only routes that require local files, child processes, tunnels, or local listeners are explicitly blocked with HTTP 501 in Workers.
- GitHub Actions builds OpenNext, applies D1 migrations to a local test database, and dry-runs the Worker bundle.

## Required Worker secrets

Set both secrets before enabling dashboard login:

- `JWT_SECRET`
- `INITIAL_PASSWORD`

See [CLOUDFLARE_DEPLOY.md](./CLOUDFLARE_DEPLOY.md) for deployment prerequisites.

## Validation status

- GitHub Actions run for commit `9fc86f2837b1bef96b557a02416b1a3e74aceaff` completed successfully.
- OpenNext Cloudflare build passed.
- Local D1 migration validation passed.
- Cloudflare Worker bundle dry-run passed.
- A staging runtime smoke test is still required for login, provider connection CRUD, API-key validation, LLM API routing, usage history, and database export/import.
- D1 create/deduplication flows still include read-then-write behavior; concurrent duplicate connection creation should be load-tested.
- Observability detail writes use a buffered timer and do not yet integrate with Workers `waitUntil()`; treat request-detail logging as best-effort until validated.
- Workers cannot provide a persistent host filesystem, arbitrary child processes, local proxy listeners, desktop/browser automation, or the local updater. Those features must stay disabled or run on a separate Node.js host.

## Deployment status

**Build validation passed; production deployment is not yet certified.** Deploy first to a staging Worker and smoke-test it. Do not apply migrations to the remote production database or deploy production traffic until the staging checks pass.
