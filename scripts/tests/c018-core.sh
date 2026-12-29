#!/usr/bin/env bash
# Run from a checkout with dependencies and the Prisma client already installed.
# The optional browser tests use Playwright and Chromium (see public-handoff.browser.mjs).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --browser ) ]]; then
  echo "Usage: bash scripts/tests/c018-core.sh [--browser]" >&2
  exit 2
fi

db=delegate_commerce_migration_audit_c018_test
password="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
container="$(docker run --rm --detach --pull=never --tmpfs /var/lib/postgresql/data:rw \
  --label delegate.test=c018 --env POSTGRES_DB="$db" --env POSTGRES_PASSWORD="$password" \
  --publish 127.0.0.1::5432 postgres:16-alpine)"
trap 'docker stop "$container" >/dev/null' EXIT
for attempt in {1..30}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d "$db" >/dev/null; then
    break
  fi
  if [[ $attempt == 30 ]]; then
    echo "C018 PostgreSQL did not become ready." >&2
    exit 2
  fi
  sleep 1
done
address="$(docker port "$container" 5432/tcp)"
[[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]] || exit 2
export DATABASE_URL="postgresql://postgres:$password@$address/$db"
pnpm exec prisma migrate deploy --schema prisma/schema.prisma | tail -n 2

# Only the selected PostgreSQL suites use this disposable database. The V2
# fixture hosts its own loopback bridge and substitutes Python and object storage.
export DELEGATE_POSTGRES_E2E=1 DELEGATE_INBOX_E2E=1 DELEGATE_ONBOARDING_E2E=1
export DELEGATE_V2_APPROVAL_POSTGRES_E2E=1 DELEGATE_LOCAL_DOCKER_APPROVAL_E2E=0
export DELEGATE_WORKBENCH_PUBLICATION=false SANDBOX_PROVIDER=tencent SANDBOX_ROUTING_MODE=legacy
export COMPUTE_BROKER_INTERNAL_TOKEN="c018-broker-$password" PUBLIC_CHAT_RATE_LIMIT_SECRET="c018-chat-$password"

status=0
pnpm exec vitest run --no-file-parallelism -t C018 \
  apps/conversation-worker/tests/agent-capabilities.test.ts \
  apps/web/tests/faq-suggestions-route.test.ts \
  apps/web/tests/workbench-inbox-list.test.ts \
  packages/model-runtime/tests/faq-suggestions.test.ts \
  apps/web/tests/dashboard-conversation-handoff-route.test.ts \
  apps/reps/tests/plaza-recommend-route.test.ts \
  apps/reps/tests/public-original-download-route.test.ts \
  apps/reps/tests/public-handoff-request.test.ts \
  packages/web-data/tests/appointment-date.test.ts \
  packages/web-data/tests/postgres-{representative-onboarding,workbench-inbox,commerce-closure,v2-approval}.integration.test.ts \
  || status=1

# Keep all browser surfaces covered even when a different slice is still red.
if [[ ${1:-} == --browser ]]; then
  node --test --test-concurrency=1 apps/reps/tests/public-handoff.browser.mjs \
    apps/web/tests/{representative-pricing,workbench-inbox-handoff,faq-suggestions}.browser.mjs || status=1
else
  echo "Browser tests omitted. Re-run with --browser to include handoff, pricing and FAQ." >&2
fi
exit "$status"
