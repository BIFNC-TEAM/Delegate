#!/usr/bin/env bash
set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIXTURE_CONTAINER="delegate-chat-citations-$$"
FIXTURE_DATABASE=delegate_citation_test
FIXTURE_PASSWORD=chat_citations_fixture_only
FIXTURE_STARTED=false
cleanup() {
  if [[ "$FIXTURE_STARTED" == true ]]; then docker stop "$FIXTURE_CONTAINER" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

docker run --rm --detach --name "$FIXTURE_CONTAINER" \
  --env "POSTGRES_PASSWORD=$FIXTURE_PASSWORD" --env "POSTGRES_DB=$FIXTURE_DATABASE" \
  --publish 127.0.0.1::5432 --health-cmd="pg_isready -h 127.0.0.1 -U postgres -d $FIXTURE_DATABASE" \
  --health-interval=1s --health-timeout=2s --health-retries=30 postgres:16-alpine >/dev/null
FIXTURE_STARTED=true

for _ in {1..35}; do
  if [[ "$(docker inspect --format '{{.State.Health.Status}}' "$FIXTURE_CONTAINER")" == healthy ]]; then break; fi
  sleep 1
done
if [[ "$(docker inspect --format '{{.State.Health.Status}}' "$FIXTURE_CONTAINER")" != healthy ]]; then
  docker logs "$FIXTURE_CONTAINER"
  exit 1
fi

FIXTURE_PORT="$(docker port "$FIXTURE_CONTAINER" 5432/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
export DATABASE_URL="postgresql://postgres:${FIXTURE_PASSWORD}@127.0.0.1:${FIXTURE_PORT}/${FIXTURE_DATABASE}"
export DELEGATE_CITATION_POSTGRES_E2E=1
export DELEGATE_POSTGRES_E2E=1
pnpm --dir "$REPO_ROOT" db:deploy
node "$REPO_ROOT/scripts/tests/postgres-test-gate.mjs" "Chat citations and delivery PostgreSQL" "$REPO_ROOT/packages/web-data" \
  tests/postgres-citation-persistence.integration.test.ts \
  tests/postgres-citation-history.integration.test.ts \
  tests/postgres-citation-identity-merge.integration.test.ts \
  tests/postgres-knowledge-passages.integration.test.ts \
  tests/postgres-public-citation-sources.integration.test.ts \
  tests/postgres-citation-delivery.integration.test.ts \
  tests/postgres-private-channel-memory-delivery-extraction-ordering.integration.test.ts \
  tests/generation-delivery-reconciliation.test.ts
