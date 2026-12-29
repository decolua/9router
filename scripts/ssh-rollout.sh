#!/usr/bin/env bash
set -euo pipefail

cd -- "$1"
image=$2
sha=$3
[[ "$image" =~ ^ghcr\.io/[a-z0-9-]+/9router-development:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}@sha256:[0-9a-f]{64}$ && "$sha" =~ ^[0-9a-f]{40}$ ]]
[[ -f docker-compose.yml && -f .env && ! -L .env ]] || {
  echo 'Deployment directory needs docker-compose.yml and a regular .env file (not a symlink).' >&2
  exit 1
}
exec 9>.9router-deploy.lock
flock -w 30 9

compose() { docker compose --env-file .env -f docker-compose.yml "$@"; }
healthy() {
  curl -fsS --max-time 5 --retry 30 --retry-all-errors --retry-delay 2 http://127.0.0.1:20128/api/health
}

export NINEROUTER_IMAGE="$image"
[[ "$(compose config --format json | jq -er '.services["9router"].image')" == "$image" ]] || {
  echo 'Compose does not use NINEROUTER_IMAGE for service 9router.' >&2
  exit 1
}
compose pull 9router
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" == "$sha" ]]

previous_container=$(compose ps -aq 9router)
previous_image=
if [[ -n "$previous_container" ]]; then
  previous_id=$(docker inspect --format '{{.Image}}' "$previous_container")
  previous_image=9router-rollback:development
  docker image tag "$previous_id" "$previous_image"
fi

umask 077
state=$(mktemp .env.9router.XXXXXX)
changed=false
cleanup() {
  local status=$?
  rm -f -- "$state"
  if (( status != 0 )) && [[ "$changed" == true ]]; then
    if [[ -n "$previous_image" ]]; then
      echo 'Deployment failed; restoring previous container image.' >&2
      NINEROUTER_IMAGE="$previous_image" compose up -d --no-deps --pull never 9router && healthy ||
        echo 'Rollback failed; inspect 9router on the server.' >&2
    else
      compose stop 9router || echo 'Could not stop failed 9router container.' >&2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Replace only rollout-managed entries; leave all other runtime settings alone.
awk '!/^NINEROUTER_IMAGE=.* # managed by 9router CD[[:space:]]*$/' .env > "$state"
printf 'NINEROUTER_IMAGE=%s # managed by 9router CD\n' "$image" >> "$state"
compose up -d --no-recreate headroom
changed=true
compose up -d --no-deps --pull never 9router
healthy
mv -f -- "$state" .env
changed=false
# ponytail: image rollback only; restore SQLite from an operator backup if a migration is incompatible.
