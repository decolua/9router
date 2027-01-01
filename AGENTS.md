<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

---

## 9Router Enforcement Rules (Cấp 1 - Mechanically Enforced)

### 1. Verification Gate (Required CI)
**Every PR MUST pass `./tools/verify.sh --fast` before merge.**
- Runs on PRs via `.github/workflows/verify-gate.yml`
- Full verification runs on `main`/`master` push
- Exit code 0 = PASS, non-zero = BLOCKED

### 2. Code Review Requirements (CODEOWNERS)
**Critical files require review from @v01dgrace:**
- `.github/CODEOWNERS` — this file
- `tools/verify.sh` — verification gate
- `.github/workflows/verify-gate.yml` — CI config
- `eslint.config.mjs` / `package.json` / `pnpm-lock.yaml` — lint/deps
- `tests/__baseline__/*` — test regression baselines
- `src/lib/auth/`, `src/lib/db/`, `src/app/api/auth|keys|settings/` — security
- `open-sse/providers/registry/`, `open-sse/translator/index.js` — provider/translator registry
- `cli/hooks/`, `cli/scripts/` — CLI critical paths
- `CHANGELOG.md` — versioning

### 3. Monotonic Quality Gates (No Regressions)
| Gate | Enforcement | Failure = BLOCK |
|------|-------------|-----------------|
| ESLint errors | `--max-warnings=0` on diff vs baseline | New errors |
| Test regression | `verify-no-regression.mjs` vs `known-fails.txt` | New pass→fail |
| Provider registry | `verify-providers.mjs` byte-for-byte | Any field drift |
| Alias/OAuth baselines | `verify-alias.mjs`, `verify-oauth-urls.mjs` | Snapshot mismatch |
| ESLint suppressions | No new `eslint-disable` comments in diff | New suppression |
| Dependency vulns | `npm audit --audit-level=high` | High/critical |

### 4. Architecture Conformance
- `dependency-cruiser` (if config exists) enforces module boundaries
- Provider registry is **auto-generated** — never hand-edit `open-sse/providers/registry/index.js`
- Translators **self-register** — must import in `open-sse/translator/index.js`
- Config-driven constants only — no hardcoded values/models in logic

### 5. Worker/Review Protocol
- Worker agents CANNOT conclude "done" or open PR until:
  1. `./tools/verify.sh --fast` passes
  2. Architecture review (Standards + Spec axes) completes
  3. `simplify` + `clean-code` runs on changed files
- Pre-merge: `/code-review` + `/clean-code` mandatory

### 6. Security-First Review
- Audit authentication, credential/token storage, header manipulation, SSRF **before** functional logic
- Include explicit security warnings in PR reviews

---

## Quick Reference

```bash
# Local verification (fast)
./tools/verify.sh --fast

# Full verification (pre-push)
./tools/verify.sh

# Test regression check only
cd tests && npx vitest run --reporter=json --outputFile=../tests/__baseline__/current.json
node ../tests/__baseline__/verify-no-regression.mjs ../tests/__baseline__/current.json

# Provider registry check
node tests/__baseline__/verify-providers.mjs

# Lint check
npx eslint . --max-warnings=0
```
