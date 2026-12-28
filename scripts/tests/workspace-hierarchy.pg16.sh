#!/usr/bin/env bash
# The database is disposable. Never use a developer's DATABASE_URL.
set -euo pipefail
cd "$(dirname "$0")/../.."
name="delegate-workspace-test-$$"
password="$(openssl rand -hex 20)"
docker run --rm -d --name "$name" --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data --env POSTGRES_PASSWORD="$password" \
  --env POSTGRES_DB=workspace_test postgres:16-alpine >/dev/null
trap 'docker stop "$name" >/dev/null' EXIT
port=$(docker port "$name" 5432/tcp | sed 's/^127\.0\.0\.1://')
[[ "$port" =~ ^[0-9]+$ ]]
for _ in {1..40}; do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d workspace_test >/dev/null; then break; fi
  sleep 1
done
export DATABASE_URL="postgresql://postgres:${password}@127.0.0.1:${port}/workspace_test"
if [[ "${1:-}" == "--rollout" ]]; then
  stage=$(mktemp -d)
  trap 'docker stop "$name" >/dev/null; rm -rf -- "$stage"' EXIT
  mkdir "$stage/migrations"
  cp prisma/schema.prisma "$stage/"
  cp prisma/migrations/migration_lock.toml "$stage/migrations/"
  for change in prisma/migrations/[0-9]*; do
    [[ "${change##*/}" < "20261223110000_workspace_snapshots" ]] || break
    cp -R "$change" "$stage/migrations/"
  done
  pnpm exec prisma migrate deploy --schema "$stage/schema.prisma" | tail -4
  run_rollout_sql() { docker exec -i "$name" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d workspace_test "$@"; }
  run_rollout_sql <scripts/tests/workspace-before-rollout.sql
  docker exec "$name" psql -X -U workspace_old_service -d workspace_test -Atc 'SELECT current_user'
  run_rollout_sql -c 'ALTER ROLE workspace_old_service NOLOGIN; REVOKE ALL ON ALL TABLES IN SCHEMA public FROM workspace_old_service; REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM workspace_old_service;'
  test "$(run_rollout_sql -Atc "SELECT count(*) FROM pg_stat_activity WHERE usename='workspace_old_service'")" = 0
  if docker exec "$name" psql -X -U workspace_old_service -d workspace_test -Atc 'SELECT current_user' 2>/dev/null; then
    echo "Old service unexpectedly reconnected" >&2
    exit 1
  fi
fi
pnpm exec prisma migrate deploy | tail -4
if [[ "${1:-}" == "--rollout" ]]; then
  for step in backfill resume read; do
    DELEGATE_WORKSPACE_PG_TEST=1 pnpm --filter @delegate/web-data exec tsx tests/workspace-rollout.pg.ts "$step"
  done
  exit 0
fi
if [[ "${1:-}" == "--files" || "${1:-}" == "--legacy-files" ]]; then
  pnpm db:seed
  DELEGATE_WORKSPACE_PG_TEST=1 DELEGATE_FILE_PIN_TEST="$1" pnpm --filter @delegate/web-data exec tsx tests/file-tasks.pg.ts
  exit 0
fi
# Run legacy queue regressions alone so neither suite can claim the other's jobs.
if [[ "${1:-}" == "--queue" ]]; then
  DELEGATE_SERVICE_REQUEST_E2E=1 pnpm --filter @delegate/web-data exec vitest run tests/postgres-c008-policy-recovery.integration.test.ts
  exit 0
fi
export DELEGATE_WORKSPACE_PG_TEST=1 DELEGATE_POSTGRES_E2E=1
if [[ "${1:-}" == "--recovery" ]]; then
  DELEGATE_WORKSPACE_RECOVERY=1 pnpm --filter @delegate/web-data exec vitest run --no-file-parallelism tests/workspace-recovery.pg.test.ts
  exit 0
fi
if [[ "${1:-}" == "--catalog" ]]; then
  metrics=$(mktemp)
  trap 'docker stop "$name" >/dev/null; rm -f -- "$metrics"' EXIT
  DELEGATE_CATALOG_REPORT="$metrics" pnpm --filter @delegate/reps exec vitest run tests/workspace-catalog.pg.test.ts
  cat "$metrics"
  exit 0
fi
if [[ "${1:-}" == "--scale" ]]; then
  metrics=$(mktemp)
  trap 'docker stop "$name" >/dev/null; rm -f -- "$metrics"' EXIT
  DELEGATE_SCALE_CONTAINER="$name" DELEGATE_SCALE_REPORT="$metrics" pnpm --filter @delegate/web-data exec vitest run --no-file-parallelism tests/workspace-scale.pg.test.ts
  cat "$metrics"
  exit 0
fi
pnpm --filter @delegate/web-data exec vitest run --no-file-parallelism tests/workspace-hierarchy.pg.test.ts tests/workspace-publication.pg.test.ts tests/workspace-defaults.pg.test.ts tests/workspace-activation.pg.test.ts tests/workspace-queued-entitlement.pg.test.ts \
  tests/postgres-agent-behavior.integration.test.ts tests/postgres-owner-policy-preservation.integration.test.ts
if [[ "${1:-}" == "--publication" ]]; then
  pnpm --filter @delegate/web-data test:postgres:openviking
  DELEGATE_SERVICE_REQUEST_E2E=1 pnpm --filter @delegate/web-data exec vitest run tests/postgres-service-requests.integration.test.ts
fi
if [[ "${1:-}" == "--skills" ]]; then
  pnpm --filter @delegate/web-data test:postgres:skills
fi
if [[ "${1:-}" == "--http" || "${1:-}" == "--http-browser" ]]; then
  if [[ "$1" == "--http-browser" ]]; then
    : "${DELEGATE_TEST_PLAYWRIGHT_ROOT:?Browser verification requires a Playwright installation}"
  fi
  pnpm exec tsx scripts/tests/workspace-http.ts required
  pnpm exec tsx scripts/tests/workspace-http.ts optional
fi
