# Cloudflare Workers deployment

Target branch: `cloudflare-port`

This project is still under Cloudflare compatibility validation. Do not deploy to production until the Cloudflare build workflow and D1 migration validation both pass.

## Existing resources

- Worker name: `xielszz-9router`
- D1 database: `xielszz-9router-db`
- D1 database ID: `d6a39803-d507-42ce-82b8-7dcc16dc54d3`
- D1 binding: `DB`

## Required secret

Dashboard authentication requires stable `JWT_SECRET` and `INITIAL_PASSWORD` secrets in the Worker environment. Do not commit either value to Git.

Generate a secret locally:

```sh
openssl rand -hex 32
```

Set both with Wrangler:

```sh
npx wrangler secret put JWT_SECRET
npx wrangler secret put INITIAL_PASSWORD
```

If using the Cloudflare dashboard instead, add Worker secrets named `JWT_SECRET` (long random value) and `INITIAL_PASSWORD` (your own strong dashboard password).

## Deployment commands

Run these only after the build and migration checks are green:

```sh
npm install
npx wrangler d1 migrations apply xielszz-9router-db --remote
npm run deploy:cloudflare
```

## Important feature limitations

Cloudflare Workers does not provide a persistent host filesystem or support arbitrary child processes, local proxy listeners, or desktop/browser automation. Features that depend on those capabilities (for example local tunnels, MITM listeners, updater processes, and filesystem-backed runtime downloads) must remain disabled or be moved to a separate Node.js host. The Workers build succeeding alone does not certify every 9Router feature for runtime operation.

D1 read/modify/write flows for usage summaries and some key/value settings still require concurrency-focused validation. Verify authentication, provider connection management, API routing, usage tracking, and database export/import in a staging Worker before switching production traffic.
