#!/usr/bin/env bash
# 9Router verification gate — runs all quality/architecture/security checks
# Exit code 0 = PASS, non-zero = BLOCKED
# Usage: ./tools/verify.sh [--fast]
#   --fast: skip slow checks (full build, knip, npm audit), used for local iteration

set -euo pipefail
IFS=$'\n\t'

FAST_MODE=false
if [[ "${1:-}" == "--fast" ]]; then
  FAST_MODE=true
fi

MODE_LABEL="FULL"
if $FAST_MODE; then
  MODE_LABEL="FAST"
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "🔍 9Router Verification Gate"
echo "   Mode: $MODE_LABEL"
echo "   Root: $ROOT"
echo ""

# Track results
PASSED=0
SKIPPED=0
FAILED=0
FAILED_CHECKS=()

run_check() {
  local name="$1"
  shift
  echo "▶ $name"
  if "$@"; then
    echo "  ✅ PASS"
    PASSED=$((PASSED + 1))
  else
    echo "  ❌ FAIL"
    FAILED_CHECKS+=("$name")
    FAILED=$((FAILED + 1))
  fi
}

skip() {
  local name="$1"
  local reason="$2"
  echo "▶ $name"
  echo "  ⏭️  SKIPPED: $reason"
  SKIPPED=$((SKIPPED + 1))
}

# Resolve base ref for diff-based checks without mutating the working tree
get_changed_files() {
  local base_ref=""
  if git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
    base_ref="HEAD~1"
  elif git rev-parse --verify HEAD >/dev/null 2>&1; then
    base_ref="HEAD"
  fi

  {
    if [[ -n "$base_ref" && "$base_ref" != "HEAD" ]]; then
      git diff --name-only --diff-filter=ACMR "$base_ref"..HEAD 2>/dev/null || true
    fi
    git diff --name-only --diff-filter=ACMR HEAD 2>/dev/null || true
  } | sort -u
}

check_build() {
  npm run build >/dev/null 2>&1
}

check_eslint_diff() {
  local files=()
  while IFS= read -r file; do
    [[ -z "$file" ]] && continue
    case "$file" in
      *.js|*.jsx|*.mjs|*.cjs|*.ts|*.tsx)
        [[ -f "$file" ]] && files+=("$file")
        ;;
    esac
  done < <(get_changed_files)

  if [[ ${#files[@]} -eq 0 ]]; then
    echo "  No changed JS/TS files in diff"
    return 0
  fi

  echo "  Linting ${#files[@]} changed file(s) with --max-warnings=0"
  npx eslint --max-warnings=0 "${files[@]}"
}

check_eslint_suppressions() {
  local hits=""
  hits=$(
    {
      if git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
        git diff -U0 HEAD~1..HEAD -- ':!*.md' ':!tools/verify.sh' ':!.claude/**' 2>/dev/null || true
      fi
      git diff -U0 HEAD -- ':!*.md' ':!tools/verify.sh' ':!.claude/**' 2>/dev/null || true
    } | grep -E '^\+[^+].*eslint-disable' || true
  )

  if [[ -n "$hits" ]]; then
    echo "  Found new eslint-disable comment(s) in diff:"
    echo "$hits" | sed 's/^/    /'
    return 1
  fi
  return 0
}

check_depcruise() {
  npx dependency-cruiser --validate
}

check_knip() {
  npx knip
}

check_test_regression() {
  (cd tests && npx vitest run --reporter=json --outputFile=../tests/__baseline__/current.json >/dev/null 2>&1) || true
  node tests/__baseline__/verify-no-regression.mjs tests/__baseline__/current.json
}

check_providers() {
  node tests/__baseline__/verify-providers.mjs
}

check_alias() {
  node tests/__baseline__/verify-alias.mjs
}

check_oauth_urls() {
  node tests/__baseline__/verify-oauth-urls.mjs
}

check_security_audit() {
  node scripts/security-audit.mjs
}

check_npm_audit() {
  npm audit --audit-level=high
}

check_secrets() {
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks detect --source=. --no-banner --exit-code=1
  elif command -v trufflehog >/dev/null 2>&1; then
    trufflehog filesystem . --fail
  else
    echo "  gitleaks/trufflehog not installed — skipping"
    return 0
  fi
}

# 1. Type-check / Next.js build
if ! $FAST_MODE; then
  run_check "TypeScript/Next.js build" check_build
else
  skip "TypeScript/Next.js build" "fast mode"
fi

# 2. Lint (ESLint on changed files with --max-warnings=0; non-mutating)
run_check "ESLint (changed files, --max-warnings=0)" check_eslint_diff

# 3. Architecture conformance (dependency-cruiser if configured)
if [[ -f .dependency-cruiser.js ]] || [[ -f dependency-cruiser.config.js ]]; then
  if command -v depcruise >/dev/null 2>&1 || npx dependency-cruiser --version >/dev/null 2>&1; then
    run_check "dependency-cruiser" check_depcruise
  else
    skip "dependency-cruiser" "not installed"
  fi
else
  skip "dependency-cruiser" "no config file"
fi

# 4. Monotonic ESLint suppression count (no new eslint-disable lines in diff)
run_check "No new eslint-disable comments" check_eslint_suppressions

# 5. Duplicate/unused code check (knip if available)
if $FAST_MODE; then
  skip "Unused exports/deps (knip)" "fast mode"
elif npx knip --version >/dev/null 2>&1; then
  run_check "Unused exports/deps (knip)" check_knip
else
  skip "Unused exports/deps (knip)" "not installed"
fi

# 6. Test regression gate (compare against known-fails baseline)
run_check "Test regression gate" check_test_regression

# 7. Provider registry byte-for-byte verification
run_check "Provider registry integrity" check_providers

# 8. Alias baseline verification
run_check "Model alias baseline" check_alias

# 9. OAuth URL baseline verification
run_check "OAuth URL baseline" check_oauth_urls

# 10. Security audit (custom script if exists)
if [[ -f scripts/security-audit.mjs ]]; then
  run_check "Security audit" check_security_audit
else
  skip "Security audit" "no script"
fi

# 11. Dependency vulnerability scan (npm audit)
if ! $FAST_MODE; then
  run_check "npm audit (no high/critical)" check_npm_audit
else
  skip "npm audit" "fast mode"
fi

# 12. Secrets scan
run_check "No secrets (gitleaks/trufflehog if available)" check_secrets

# Summary
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📊 Verification Summary"
echo "   ✅ Passed:  $PASSED"
echo "   ⏭️  Skipped: $SKIPPED"
echo "   ❌ Failed:  $FAILED"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

if [[ $FAILED -gt 0 ]]; then
  echo ""
  echo "❌ FAILED CHECKS:"
  for c in "${FAILED_CHECKS[@]}"; do
    echo "   - $c"
  done
  echo ""
  echo "🛑 VERIFICATION BLOCKED"
  exit 1
fi

echo ""
echo "✅ ALL CHECKS PASSED"
exit 0
