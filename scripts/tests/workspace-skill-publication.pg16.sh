#!/usr/bin/env bash
# Only a disposable local database. The application DATABASE_URL is never used.
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
name="delegate-workspace-skills-$$"
password="$(openssl rand -hex 20)"
docker run --pull=never --rm --detach --name "$name" --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data --env POSTGRES_PASSWORD="$password" \
  --env POSTGRES_DB=workspace_skills_test postgres:16-alpine >/dev/null
trap 'docker stop "$name" >/dev/null' EXIT
port="$(docker port "$name" 5432/tcp | sed 's/^127\.0\.0\.1://')"
[[ "$port" =~ ^[0-9]+$ ]]
for _ in {1..40}; do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d workspace_skills_test >/dev/null; then break; fi
  sleep 1
done
export DATABASE_URL="postgresql://postgres:${password}@127.0.0.1:${port}/workspace_skills_test"
pnpm exec prisma migrate deploy | tail -4
export DELEGATE_POSTGRES_E2E=1
pnpm --filter @delegate/web-data exec vitest run --no-file-parallelism --disableConsoleIntercept \
  tests/postgres-skill-concurrency.integration.test.ts tests/postgres-skill-trust.integration.test.ts \
  tests/postgres-runtime-release-pin.integration.test.ts tests/postgres-workspace-audit.integration.test.ts \
  tests/postgres-skill-catalog.integration.test.ts \
  tests/postgres-clawhub-trial.integration.test.ts tests/postgres-clawhub-text-skill.integration.test.ts
