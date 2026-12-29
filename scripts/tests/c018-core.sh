#!/usr/bin/env bash
# Run from a checkout with dependencies and the Prisma client already installed.
# --browser adds component tests. --inbox runs the extended PostgreSQL and live Next/Chromium checks.
# --attachments drops a real chat receipt after the file commits, then retries in Chromium.
# --plaza checks the public directory, recommendation budget and live prices in Chromium.
# --citations checks numbered follow-ups and source downloads across publication changes.
# --approval-http races signed visitor and owner requests with the Broker and Web delivery.
# Browser modes use Playwright and Chromium (see public-handoff.browser.mjs).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --browser && $1 != --inbox && $1 != --attachments && $1 != --plaza && $1 != --citations && $1 != --approval-http ) ]]; then
  echo "Usage: bash scripts/tests/c018-core.sh [--browser|--inbox|--attachments|--plaza|--citations|--approval-http]" >&2
  exit 2
fi

endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{(index .Endpoints "docker").Host}}')}
[[ $endpoint == unix:///* && -S ${endpoint#unix://} ]] || { echo "Local Docker socket required" >&2; exit 2; }
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export DOCKER_HOST="$endpoint"
db=delegate_commerce_migration_audit_c018_test
if [[ ${1:-} == --attachments || ${1:-} == --plaza || ${1:-} == --citations ]]; then db=c018_flow_http_test; fi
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

if [[ ${1:-} == --attachments || ${1:-} == --plaza || ${1:-} == --citations ]]; then
  DELEGATE_WORKBENCH_PUBLICATION=true DELEGATE_LOCAL_TRACE_ENABLED=0 NODE_ENV=development \
    pnpm exec tsx --tsconfig tsconfig.base.json scripts/tests/c018-flow-http.mts "$1"
  exit 0
fi

if [[ ${1:-} == --approval-http ]]; then
  DELEGATE_C018_APPROVAL_HTTP=1 pnpm --filter @delegate/web-data exec vitest run \
    --no-file-parallelism --hookTimeout=120000 --testTimeout=120000 \
    tests/postgres-v2-approval.integration.test.ts -t 'C018 approval HTTP'
  exit 0
fi

if [[ ${1:-} == --inbox ]]; then
  # Workers claim the oldest job globally. Clone the freshly migrated empty
  # database before writing any fixture so no suite can claim another's work.
  for target in c018_reminders_test c018_channels_test c018_flow_http_test; do
    docker exec "$container" createdb -U postgres -T "$db" "$target"
  done
  export DELEGATE_SERVICE_REQUEST_E2E=1 DELEGATE_LOCAL_TRACE_ENABLED=0
  tests=(pnpm exec vitest run --no-file-parallelism --testTimeout=30000 --hookTimeout=30000)
  "${tests[@]}" packages/web-data/tests/postgres-{workbench-inbox,c008-review-fixes,service-requests,conversation-service-requests,c008-policy-recovery}.integration.test.ts
  DATABASE_URL="${DATABASE_URL%/*}/c018_reminders_test" "${tests[@]}" \
    packages/web-data/tests/postgres-c018-reminders.integration.test.ts \
    apps/workflow-runner/tests/postgres-c018-follow-up.integration.test.ts
  DATABASE_URL="${DATABASE_URL%/*}/c018_channels_test" DELEGATE_C018_CHANNEL_TEST=1 \
    MATRIX_HOMESERVER_URL=http://127.0.0.1:1 "${tests[@]}" \
    scripts/tests/c018-channel-delivery.postgres.test.ts \
    apps/bot/tests/postgres-telegram-mention.integration.test.ts \
    packages/web-data/tests/postgres-private-channel-replay.integration.test.ts
  DATABASE_URL="${DATABASE_URL%/*}/c018_flow_http_test" DELEGATE_WORKBENCH_PUBLICATION=true \
    NODE_ENV=development pnpm exec tsx --tsconfig tsconfig.base.json scripts/tests/c018-flow-http.mts --inbox
  exit 0
fi

# Dedicated file handoff runs the real scheduler and requires an empty outbox.
# The HTTP race suite above must never run automatically in the shared database.
unset DELEGATE_C018_APPROVAL_HTTP
docker exec "$container" createdb -U postgres -T "$db" c018_file_approval_test
DATABASE_URL="${DATABASE_URL%/*}/c018_file_approval_test" DELEGATE_C018_FILE_APPROVAL=1 pnpm --filter @delegate/web-data exec vitest run \
  --no-file-parallelism --testTimeout=30000 tests/postgres-c018-file-approval.integration.test.ts

status=0
pnpm exec vitest run --no-file-parallelism -t C018 \
  apps/conversation-worker/tests/agent-capabilities.test.ts \
  apps/conversation-worker/tests/processor-v2.test.ts \
  apps/web/tests/faq-suggestions-route.test.ts \
  apps/web/tests/workbench-inbox-list.test.ts \
  packages/model-runtime/tests/faq-suggestions.test.ts \
  packages/model-runtime/tests/v2-runtime.test.ts \
  apps/web/tests/dashboard-conversation-handoff-route.test.ts \
  apps/reps/tests/plaza-recommend-route.test.ts \
  apps/reps/tests/public-original-download-route.test.ts \
  apps/reps/tests/public-handoff-request.test.ts \
  apps/reps/tests/public-chat-memory-disclosure-security.test.ts \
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
