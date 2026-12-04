#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
FIXTURE_CONTAINER="delegate-service-requests-pg16-${PPID}-$$-${RANDOM}"
FIXTURE_STARTED=false
cleanup() {
  local result=$?
  trap - EXIT
  if [[ "$FIXTURE_STARTED" == true ]]; then
    if ! docker stop "$FIXTURE_CONTAINER" >/dev/null 2>&1; then
      printf 'Failed to clean up this service-request fixture: %s\n' "$FIXTURE_CONTAINER" >&2
      if [[ "$result" == 0 ]]; then result=1; fi
    fi
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for dependency in docker pnpm node; do
  command -v "$dependency" >/dev/null 2>&1 || {
    printf '%s is required for the service-request PostgreSQL gate.\n' "$dependency" >&2
    exit 2
  }
done
[[ "$(pnpm --version)" == "10.23.0" ]] || { printf 'Use project pnpm 10.23.0.\n' >&2; exit 2; }
FIXTURE_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
FIXTURE_STARTED=true
POSTGRES_PASSWORD="$FIXTURE_PASSWORD" docker run --rm --detach --name "$FIXTURE_CONTAINER" \
  --env POSTGRES_PASSWORD --env POSTGRES_DB=delegate_service_requests_test \
  --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=512m \
  --publish 127.0.0.1::5432 \
  --health-cmd='pg_isready -U postgres -d delegate_service_requests_test' \
  --health-interval=1s --health-timeout=2s --health-retries=30 postgres:16-alpine >/dev/null

FIXTURE_READY=false
for _ in {1..35}; do
  if [[ "$(docker inspect --format '{{.State.Health.Status}}' "$FIXTURE_CONTAINER")" == healthy ]]; then
    FIXTURE_READY=true
    break
  fi
  sleep 1
done
[[ "$FIXTURE_READY" == true ]] || { printf 'PostgreSQL fixture readiness timed out.\n' >&2; exit 3; }
FIXTURE_STORAGE="$(docker inspect --format '{{index .HostConfig.Tmpfs "/var/lib/postgresql/data"}}' "$FIXTURE_CONTAINER")"
[[ "$FIXTURE_STORAGE" == 'rw,noexec,nosuid,size=512m' ]] || { printf 'Fixture storage must be the configured tmpfs.\n' >&2; exit 3; }
FIXTURE_PORT="$(docker port "$FIXTURE_CONTAINER" 5432/tcp)"
FIXTURE_PORT="${FIXTURE_PORT##*:}"
[[ "$FIXTURE_PORT" =~ ^[0-9]+$ ]] || { printf 'Invalid loopback fixture port.\n' >&2; exit 3; }
FIXTURE_DATABASE_URL="postgresql://postgres:${FIXTURE_PASSWORD}@127.0.0.1:${FIXTURE_PORT}/delegate_service_requests_test"

printf 'phase=deploy_all_migrations fixture=%s storage=tmpfs\n' "$FIXTURE_CONTAINER"
DATABASE_URL="$FIXTURE_DATABASE_URL" pnpm --dir "$REPO_ROOT" db:deploy >/dev/null
printf 'phase=run_service_request_postgres_gate\n'
DATABASE_URL="$FIXTURE_DATABASE_URL" DELEGATE_SERVICE_REQUEST_E2E=1 \
  pnpm --dir "$REPO_ROOT" --filter @delegate/web-data test:postgres:service-requests
