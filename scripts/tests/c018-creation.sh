#!/usr/bin/env bash
# Isolated local profile, onboarding and dashboard browser regression.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --release && $1 != --preview ) ]]; then
  echo "Usage: bash scripts/tests/c018-creation.sh [--release|--preview]" >&2
  exit 2
fi
db=delegate_post_test
password="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
container="$(docker run --rm --detach --pull=never --tmpfs /var/lib/postgresql/data:rw \
  --label delegate.test=c018-creation --env POSTGRES_DB="$db" --env POSTGRES_PASSWORD="$password" \
  --publish 127.0.0.1::5432 postgres:16-alpine)"
trap 'docker stop "$container" >/dev/null' EXIT
for attempt in {1..30}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d "$db" >/dev/null; then break; fi
  [[ $attempt != 30 ]] || exit 2
  sleep 1
done
address="$(docker port "$container" 5432/tcp)"
[[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]] || exit 2
export C018_DISPOSABLE_PORT="${address##*:}"
export DATABASE_URL="postgresql://postgres:$password@$address/$db"
export DELEGATE_WORKBENCH_PUBLICATION=true DELEGATE_LOCAL_TRACE_ENABLED=0
export COMPUTE_BROKER_INTERNAL_TOKEN="c018-broker-$password" PUBLIC_CHAT_RATE_LIMIT_SECRET="c018-chat-$password"
pnpm exec prisma migrate deploy --schema prisma/schema.prisma | tail -n 2
if [[ ${1:-} == --release || ${1:-} == --preview ]]; then
  NODE_ENV=development pnpm exec tsx --tsconfig tsconfig.base.json scripts/tests/c018-release-runner.mts "$1"
else
  NODE_ENV=development pnpm exec tsx --tsconfig tsconfig.base.json scripts/tests/c018-creation-http.mts
fi
