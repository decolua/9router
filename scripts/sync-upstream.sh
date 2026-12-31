#!/usr/bin/env bash
# Sync fork: fast-forward master from upstream, then merge master into the feature branch.
# Usage: scripts/sync-upstream.sh [--push]   (pushes only with --push)
set -euo pipefail

FEATURE_BRANCH="${FEATURE_BRANCH:-feat/quota-pause-threshold}"
PUSH=0; [[ "${1:-}" == "--push" ]] && PUSH=1

[[ -z "$(git status --porcelain --untracked-files=no)" ]] || { echo "Working tree not clean" >&2; exit 1; }

git checkout master
git fetch upstream master
git merge --ff-only upstream/master

git checkout "$FEATURE_BRANCH"
if ! git merge master; then
  echo "Conflicts: resolve (usually keep both sides), then 'git commit --no-edit'." >&2
  exit 1
fi

if (( PUSH )); then
  git push origin master "$FEATURE_BRANCH"
else
  echo "Done. Review, then: git push origin master $FEATURE_BRANCH  (or rerun with --push)"
fi
echo "Reminder: if package.json changed, reinstall deps in Docker, not locally."
