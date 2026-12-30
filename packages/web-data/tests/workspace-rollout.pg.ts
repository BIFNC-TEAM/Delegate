import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma as db } from "../src/prisma";
import { acceptInboundConversationMessage, claimNextGenerationWorkItem } from "../src/conversation-platform";
import { createRepresentative, getPublicRepresentativeRuntime } from "../src/representative-setup";
import { backfillWorkspaceBatch, currentExecution, readWorkspacePin } from "../src/workspace/history";
import { changeLiveInstructions } from "../src/workspace/live";
import { confirmInstructions, previewInstructions } from "../src/workspace/activation";
import { setup, edit, newChat } from "./workspace-activation-fixture";

const url = new URL(process.env.DATABASE_URL!);
assert(process.env.DELEGATE_WORKSPACE_PG_TEST === "1" && url.hostname === "127.0.0.1" && url.pathname === "/workspace_test");
const ownerId = "legacy-owner";
const representativeId = "legacy-rep";
const slug = "legacy-shop";

async function reconcile() {
  const rep = await db.representative.findUniqueOrThrow({ where: { slug } });
  assert.equal(rep.ownerId, ownerId);
  assert.equal(rep.id, representativeId);
  assert.equal(rep.activeVersionId, "legacy-v3");
  const view = await getPublicRepresentativeRuntime(slug);
  assert.equal(view.status, "available");
  assert.equal(view.setup.name, "Shop");
  assert.equal(await db.representativeChannelBinding.count({ where: { representativeId, kind: "WEB" } }), 1);
  assert.equal(await db.representativeSkillPack.count({ where: { representativeId } }), 0);
  assert.equal(await db.conversation.count({ where: { id: "thread", representativeId } }), 1);
  assert.equal(await db.conversationEpisode.count({ where: { id: "episode", conversationId: "thread",
    representativeVersionId: rep.activeVersionId, workspaceSnapshotId: null } }), 1);
  assert.equal(await db.generationRun.count({ where: { id: "before", status: "QUEUED", inputMessageId: "question",
    representativeVersionId: rep.activeVersionId, workspaceSnapshotId: null } }), 1);
  assert.equal(await db.outboxEvent.count({ where: { id: "queued", eventType: "generation.requested",
    aggregateId: "before", status: "PENDING" } }), 1);
  assert.equal(await db.representativeVersion.count({ where: { representativeId, status: "PUBLISHED" } }),
    process.argv[2] === "backfill" ? 3 : 4);
}

async function interrupted() {
  await reconcile();
  assert.deepEqual(await backfillWorkspaceBatch(db, { ownerId, limit: 1 }), { created: 1, missing: 2, next: "legacy-v1" });
  // Fail in the middle of the next page. No partially inserted basis may remain.
  await db.$executeRawUnsafe(`CREATE FUNCTION fail_legacy_mapping() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test interrupt'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER fail_mapping BEFORE INSERT ON "WorkspaceVersion"
    FOR EACH ROW WHEN (NEW."versionId" = 'legacy-v3') EXECUTE FUNCTION fail_legacy_mapping()`);
  await assert.rejects(backfillWorkspaceBatch(db, { ownerId, limit: 2, after: "legacy-v1" }), /test interrupt/);
  await db.$executeRawUnsafe('DROP TRIGGER fail_mapping ON "WorkspaceVersion"');
  for (const count of [await db.workspaceVersion.count(), await db.workspaceRevision.count(),
    await db.workspaceSnapshot.count()]) assert.equal(count, 2);
  // A concurrent historical import sorts behind the saved cursor.
  await db.representativeVersion.create({ data: { id: "early-v0", representativeId, versionNumber: 0,
    snapshot: { identity: { displayName: "Early" }, skills: [] } } });
}

async function resume() {
  await reconcile();
  const [page, sibling] = await Promise.all([
    backfillWorkspaceBatch(db, { ownerId, limit: 2, after: "legacy-v1" }),
    createRepresentative({ ownerName: "Shop", representativeName: "New" }, { ownerId, operationId: randomUUID() }),
  ]);
  assert.deepEqual(page, { created: 1, missing: 1, next: null });
  const fill = () => backfillWorkspaceBatch(db, { ownerId, limit: 20 });
  const both = await Promise.all([fill(), fill()]);
  assert.equal(both[0].created + both[1].created, 1);
  assert.deepEqual(await fill(), { created: 0, missing: 0, next: null });
  assert.equal(await db.workspaceVersion.count({ where: { representativeId: sibling.id } }), 0);
  const rows = await db.workspaceVersion.findMany({ where: { ownerId, representativeId } });
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.currentId, row.publishedId);
    const pin = await readWorkspacePin(db, { ownerId, representativeId, versionId: row.versionId, snapshotId: row.currentId });
    assert.deepEqual(pin.content, { format: "legacy", versionId: row.versionId, patches: [],
      chain: { platform: "platform", owner: ownerId, representative: representativeId } });
  }

  const t = await setup("[开]\n# Local\nRETAIN", true, "[开]\n# Sales\nSHARED_SALES");
  const inbound = await newChat(t);
  const old = (await acceptInboundConversationMessage(inbound)).run!;
  assert.ok(old.workspaceSnapshotId);
  await edit(t, "representative", "[开]\n# Local\nRETAIN", false);
  const pending = await db.$transaction(tx => previewInstructions(tx, t, { mode: "personal" }));
  await db.$transaction(tx => confirmInstructions(tx, t, { operationId: randomUUID(), previewId: pending.previewId! }));
  const next = (await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() })).run!;
  assert.notEqual(old.workspaceSnapshotId, next.workspaceSnapshotId);
  const events = await db.outboxEvent.findMany({ where: { eventType: "generation.requested" } });
  assert.deepEqual(events.map(e => e.aggregateId), ["before"]);
  assert.equal(await db.outboxEvent.count({ where: { eventType: "generation.workspace.requested" } }), 2);
  await db.$executeRawUnsafe('CREATE ROLE workspace_frozen_reader NOLOGIN');
  await db.$executeRawUnsafe('GRANT SELECT ON ALL TABLES IN SCHEMA public TO workspace_frozen_reader');
}

async function restart() {
  await reconcile();
  const old = await db.$queryRaw<{ login: boolean; claim: boolean; enable: boolean }[]>`
    SELECT rolcanlogin AS login, has_table_privilege(rolname, '"OutboxEvent"', 'UPDATE') AS claim,
      has_table_privilege(rolname, '"Representative"', 'UPDATE') AS enable
    FROM pg_roles WHERE rolname = 'workspace_old_service'`;
  assert.deepEqual(old, [{ login: false, claim: false, enable: false }]);
  const newer = await db.workspaceVersion.findFirstOrThrow({ where: { ownerId: { not: ownerId } } });
  const snapshot = await db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL ROLE workspace_frozen_reader");
    return currentExecution(tx, newer);
  });
  assert.match(snapshot.prompt, /RETAIN/);
  assert.doesNotMatch(snapshot.prompt, /SHARED_SALES/);
  await assert.rejects(db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL ROLE workspace_frozen_reader");
    await tx.workspaceVersion.update({ where: { versionId: newer.versionId }, data: { currentId: newer.publishedId } });
  }), /permission denied/);
  // Use the representative created by the pre-migration SQL, not a new one.
  const original = { ownerId, representativeId, slug, versionId: "legacy-v3" };
  const local = await edit(original, "representative", "[开]\n# Task\nFIRST_MIGRATED", false);
  const plan = await changeLiveInstructions(original, { action: "preview", mode: "personal", revisionId: local.revisionId });
  assert(plan.action === "preview" && plan.previewId);
  assert.doesNotMatch(plan.currentText, /Personal draft|FIRST_MIGRATED/);
  const update = await changeLiveInstructions(original, { action: "confirm", versionId: original.versionId,
    previewId: plan.previewId, operationId: randomUUID() });
  assert(update.action === "confirmed");
  await reconcile();
  const legacy = await claimNextGenerationWorkItem();
  if (!legacy) throw Error("Legacy claim failed: " + (await db.outboxEvent.findUniqueOrThrow({
    where: { id: "queued" }, select: { lastError: true },
  })).lastError);
  assert.equal(legacy.runId, "before");
  assert.equal(legacy?.representativeName, "Shop");
  assert(!legacy.workspaceExecution);
  const previous = await claimNextGenerationWorkItem();
  const next = await claimNextGenerationWorkItem();
  assert.match(previous?.workspaceExecution?.prompt ?? "", /SHARED_SALES/);
  assert.equal(next?.workspaceExecution?.snapshotId, snapshot.snapshotId);
  assert.equal(next?.workspaceExecution?.prompt, snapshot.prompt);
  assert.equal(await claimNextGenerationWorkItem(), null);
  const after = (await acceptInboundConversationMessage(await newChat(original))).run!;
  assert.equal(after.representativeVersionId, original.versionId);
  assert.equal(after.workspaceSnapshotId, update.snapshotId);
  const migrated = await claimNextGenerationWorkItem();
  if (!migrated) {
    // Report only queue state from this synthetic rollout. Never reschedule a failed claim.
    const state = await db.$queryRaw`
      SELECT status, "attemptCount", "availableAt" <= NOW() AS due, "lastError"
      FROM "OutboxEvent" WHERE "aggregateType" = 'generation_run' AND "aggregateId" = ${after.id}
    `;
    throw Error("Migrated claim failed: " + JSON.stringify(state));
  }
  assert.equal(migrated.runId, after.id);
  assert.match(migrated?.workspaceExecution?.prompt ?? "", /FIRST_MIGRATED/);
  assert.doesNotMatch(migrated?.workspaceExecution?.prompt ?? "", /Personal draft/);
}

try {
  const step = process.argv[2];
  if (step === "backfill") await interrupted();
  else if (step === "resume") await resume();
  else if (step === "read") await restart();
  else throw Error("Unexpected migration step");
  console.info("Workspace rollout passed:", step);
} finally {
  await db.$disconnect();
}
