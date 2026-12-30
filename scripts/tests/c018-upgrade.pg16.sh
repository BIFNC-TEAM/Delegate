#!/usr/bin/env bash
# Rehearse both pinned migration histories, without using any configured database.
# Requires the candidate's generated Prisma client, Node, pnpm and local PG16 image.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
export LC_ALL=C NODE_ENV=test CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1
export DELEGATE_WORKBENCH_PUBLICATION=false OPENVIKING_ENABLED=false
unset DATABASE_URL DELEGATE_POSTGRES_E2E_ALLOW_REMOTE
scratch=$(mktemp -d "${TMPDIR:-/tmp}/c018-upgrade.XXXXXXXX")
container=
cleanup() {
  if [[ -n $container ]]; then docker stop "$container" >/dev/null; fi
  rm -rf -- "${scratch:?}"
}
trap cleanup EXIT

# Check the bytes Prisma records, not just the number of migrations.
manifest() {
  node - "$1" "$2" <<'JS'
const fs = require("node:fs"), { createHash } = require("node:crypto");
const dir = process.argv[2] + "/migrations";
const names = fs.readdirSync(dir).filter(n => fs.statSync(dir + "/" + n).isDirectory()).sort();
if (names.length !== Number(process.argv[3])) throw Error("Unexpected migration count " + names.length);
for (const name of names) {
  const hash = createHash("sha256").update(fs.readFileSync(dir + "/" + name + "/migration.sql")).digest("hex");
  console.log(name + "|" + hash);
}
JS
}

history() {
  local lane=$1 ref=$2 count=$3
  mkdir "$scratch/$lane"
  git archive "$ref" prisma/schema.prisma prisma/migrations | tar -x -C "$scratch/$lane"
  manifest "$scratch/$lane/prisma" "$count" > "$scratch/$lane.manifest"
  # Each historical file must still exist with identical contents.
  comm -23 "$scratch/$lane.manifest" "$scratch/target.manifest" > "$scratch/changed"
  if [[ -s $scratch/changed ]]; then echo "Changed historical migrations on $lane"; cat "$scratch/changed"; exit 1; fi
  echo "$lane $ref preserved=$count"
}

sql() {
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"
}
expect() {
  local value
  value=$(sql -c "$1")
  if [[ $value != "$2" ]]; then
    echo "Unexpected result '$value', expected '$2' in $db for $1" >&2
    exit 1
  fi
}
check_history() {
  sql -c 'SELECT migration_name, checksum FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"' > "$scratch/applied"
  diff -u "$scratch/$1.manifest" "$scratch/applied"
  expect 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL' 0
}
deploy() {
  node_modules/.bin/prisma migrate deploy --schema "$1/schema.prisma"
}
schema() {
  # Normalize only the random psql restriction key emitted by recent pg_dump.
  docker exec "$container" pg_dump -U postgres -d "${1:-$db}" --schema-only --no-owner --no-privileges \
    | sed -E '/^\\(un)?restrict /d'
}
canonical_schema() {
  # PostgreSQL re-parses CHECKs and trigger WHEN expressions on restore
  # (e.g. BETWEEN is expanded into two predicates). Round-trip the complete
  # DDL once through the same server rather than ignoring any of these objects.
  local copy=c018_${1}_schema_test
  docker exec "$container" createdb -U postgres "$copy"
  docker exec "$container" pg_dump -U postgres -d "$db" --schema-only --no-owner --no-privileges \
    | docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$copy" >/dev/null
  schema "$copy"
}

# Read every original column from all fixture rows, even after new columns
# have appeared. Compare exact values rather than checking only row counts.
record_projection() {
  sql > "$scratch/projection.sql" <<'SQL'
SELECT format('SELECT %L, to_jsonb(t) FROM (SELECT %s FROM %I WHERE %I LIKE ''c018-%%'') t ORDER BY 2;',
    table_name, string_agg(quote_ident(column_name), ',' ORDER BY ordinal_position), table_name,
    CASE table_name WHEN 'WorkspaceVersion' THEN 'versionId'
      WHEN 'RepresentativeVersionResource' THEN 'publishedVersionId' ELSE 'id' END)
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN (
  'Owner','OwnerIdentityLink','Representative','KnowledgePack','KnowledgeAsset','KnowledgeAssetRepresentative',
  'RepresentativeVersion','RepresentativeVersionResource','AudienceIdentity','Contact','Conversation','WorkspaceRevision','WorkspaceSnapshot',
  'WorkspaceVersion','ConversationEpisode','Message','ApprovalRequest','HandoffRequest','InboxTask','InboxFeedback',
  'ServicePaymentOrder','ServiceEntitlementAccount','ServiceEntitlementLedgerEntry')
GROUP BY table_name ORDER BY table_name;
SQL
  sql < "$scratch/projection.sql" > "$scratch/original"
  [[ $(wc -l < "$scratch/original") -eq $1 ]]
}

check_data() {
  sql < "$scratch/projection.sql" > "$scratch/actual"
  diff -u "$scratch/original" "$scratch/actual"
}

restore() {
  local lane=$1 rows=$2
  deploy "$scratch/$lane/prisma" > /dev/null
  check_history "$lane"
  sql < scripts/tests/c018-upgrade.fixture.sql
  record_projection "$rows"
  canonical_schema old > "$scratch/old.schema"
  # The archive never leaves the container's tmpfs. The source stays untouched.
  docker exec "$container" pg_dump -U postgres -Fc -d "$db" -f /var/lib/postgresql/data/fixture.dump
  db=c018_${lane}_test
  docker exec "$container" createdb -U postgres "$db"
  docker exec "$container" pg_restore -U postgres -d "$db" --single-transaction /var/lib/postgresql/data/fixture.dump
  export DATABASE_URL="postgresql://postgres:$password@$address/$db"
  check_history "$lane"
  schema > "$scratch/restored.schema"
  diff -u "$scratch/old.schema" "$scratch/restored.schema"
  check_data
  echo "$lane restored on a fresh database, schema and $rows historical rows matched"
}

failure_recovery() {
  [[ $db == c018_dev_test ]]
  local migration=20261124090000_representative_knowledge_settings
  local missing="SELECT count(*) FROM information_schema.columns WHERE table_name='KnowledgePack' AND column_name='workbenchSettings'"
  expect "$missing" 0
  # Stop *after* the single ALTER has run but before its transaction commits.
  sql <<'SQL'
CREATE FUNCTION c018_fail_alter() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM pg_event_trigger_ddl_commands() WHERE objid = '"KnowledgePack"'::regclass) THEN
    RAISE EXCEPTION 'c018_knockout';
  END IF;
END $$;
CREATE EVENT TRIGGER c018_fail_once ON ddl_command_end WHEN TAG IN ('ALTER TABLE')
  EXECUTE FUNCTION c018_fail_alter();
SQL
  if deploy prisma > "$scratch/failure" 2>&1; then echo "Expected injected failure"; exit 1; fi
  grep -q 'P3018' "$scratch/failure"
  grep -q 'c018_knockout' "$scratch/failure"
  expect "$missing" 0
  expect "SELECT count(*) FROM _prisma_migrations WHERE migration_name='$migration'
    AND finished_at IS NULL AND rolled_back_at IS NULL" 1
  if deploy prisma > "$scratch/retry" 2>&1; then echo "Expected unresolved migration to block deploy"; exit 1; fi
  grep -q 'P3009' "$scratch/retry"
  check_data
  sql -c 'DROP EVENT TRIGGER c018_fail_once; DROP FUNCTION c018_fail_alter();'
  schema > "$scratch/recovered.schema"
  diff -u "$scratch/old.schema" "$scratch/recovered.schema"
  node_modules/.bin/prisma migrate resolve --rolled-back "$migration" --schema prisma/schema.prisma > /dev/null
  expect "SELECT count(*) FROM _prisma_migrations WHERE migration_name='$migration' AND rolled_back_at IS NOT NULL" 1
  check_history dev
  echo "dev recovered P3018, P3009 and one rolled-back record, no partial DDL or historical row change"
}

compare_candidate() {
  local lane=$1
  local order='workbenchSettings,serviceBoundaries'
  if [[ $lane == dev ]]; then order='serviceBoundaries,workbenchSettings'; fi
  expect "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns
    WHERE table_schema='public' AND table_name='KnowledgePack' AND column_name IN ('workbenchSettings','serviceBoundaries')
      AND is_nullable='YES' AND data_type='jsonb' AND column_default IS NULL" "$order"
  echo "$lane KnowledgePack physical order=$order (nullable jsonb, no default)"
  canonical_schema candidate > "$scratch/$lane.schema"
  if [[ $lane == empty ]]; then return; fi
  if [[ $lane == dev ]]; then
    # The Nov 24 migration is retroactive on dev. Permit only those two
    # exact column definitions to be reversed, never change the database.
    sed '/^CREATE TABLE public\."KnowledgePack" (/,/^);$/ {
      s/^    "serviceBoundaries" jsonb,$/    "workbenchSettings" jsonb,/
      s/^    "workbenchSettings" jsonb$/    "serviceBoundaries" jsonb/
    }' "$scratch/dev.schema" > "$scratch/dev.by-name"
    diff -u "$scratch/empty.schema" "$scratch/dev.by-name"
  else
    diff -u "$scratch/empty.schema" "$scratch/$lane.schema"
  fi
  check_data
  node --input-type=module - "$lane" <<'JS'
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
const client = new PrismaClient();
try {
  const pack = await client.knowledgePack.findUniqueOrThrow({ where: { id: "c018-pack" } });
  assert.equal(pack.serviceBoundaries.boundaries[0].id, "appointment");
  assert.equal(pack.serviceBoundaries.files, undefined);
  if (process.argv[2] === "dev") assert.equal(pack.workbenchSettings, null);
  else assert.deepEqual(pack.workbenchSettings.files, [{ id: "c018-asset", allowDownload: true }]);
} finally {
  await client.$disconnect();
}
JS
}

verify_candidate() {
  local lane=$1
  deploy prisma > /dev/null
  check_history target
  compare_candidate "$lane"
  # No consent inferred from a prior workbench's unversioned allowDownload flag.
  expect 'SELECT count(*) FROM "WorkbenchDownloadGrant"' 0
  expect 'SELECT count(*) FROM "Lead"' 0
  expect 'SELECT count(*) FROM pg_index WHERE NOT indisvalid OR NOT indisready' 0
  schema > "$scratch/first.schema"
  sql -c 'SELECT * FROM _prisma_migrations ORDER BY id' > "$scratch/first"
  deploy prisma > /dev/null
  sql -c 'SELECT * FROM _prisma_migrations ORDER BY id' > "$scratch/repeated"
  diff -u "$scratch/first" "$scratch/repeated"
  schema > "$scratch/repeated.schema"
  diff -u "$scratch/first.schema" "$scratch/repeated.schema"
  echo "$lane 212 active migration checksums, repeat deploy and schema by name matched"
  DELEGATE_SEED_POSTGRES_E2E=1 DELEGATE_INBOX_E2E=1 node_modules/.bin/vitest run \
    --no-file-parallelism --testTimeout=120000 --hookTimeout=30000 \
    --reporter=json --outputFile="$scratch/tests.json" \
    scripts/tests/prisma-seed.postgres.test.ts packages/web-data/tests/postgres-workbench-inbox.integration.test.ts \
    -t 'creates the demo workspace once|C018 checks each forbidden SQL change'
  node - "$scratch/tests.json" <<'JS'
const report = require(process.argv[2]);
const passed = report.testResults.flatMap(s => s.assertionResults.filter(t => t.status === "passed").map(t => t.title));
for (const prefix of ["creates the demo workspace once", "C018 checks each forbidden SQL change"]) {
  if (!passed.some(title => title.startsWith(prefix))) throw Error("Missing test: " + prefix);
}
JS
  if [[ $lane != empty ]]; then check_data; fi
  echo "$lane double seed, knowledge publication guard and post-test reconciliation passed"
}

rehearse() {
  local lane=$1 password address db
  db=c018_${lane}_source_test
  if [[ $lane == empty ]]; then db=c018_empty_test; fi
  password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
  container=$(docker run --rm -d --pull=never --tmpfs /var/lib/postgresql/data:rw \
    --label delegate.test=c018-upgrade --publish 127.0.0.1::5432 \
    -e POSTGRES_DB="$db" -e POSTGRES_PASSWORD="$password" postgres:16-alpine)
  for attempt in {1..35}; do
    if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d "$db" >/dev/null; then break; fi
    if [[ $attempt == 35 ]]; then echo "PostgreSQL did not start"; exit 1; fi
    sleep 1
  done
  address=$(docker port "$container" 5432/tcp)
  [[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]]
  export DATABASE_URL="postgresql://postgres:$password@$address/$db"
  expect "SELECT current_setting('server_version_num')::int / 10000" 16
  echo "$lane PostgreSQL $(sql -c 'SHOW server_version')"
  case $lane in
    dev) restore dev 22; failure_recovery ;;
    workbench) restore workbench 21 ;;
  esac
  verify_candidate "$lane"
  docker stop "$container" >/dev/null
  container=
}

manifest prisma 212 > "$scratch/target.manifest"
history dev 21465730b68a94b89f7ad07b1cca576e5ef56df1 206
history workbench 4794e1a94ab434308cb6ede7005ee9ce3b023f51 196
for lane in empty dev workbench; do rehearse "$lane"; done
echo "C018 three-path upgrade rehearsal passed"
