// Explicit PostgreSQL gate. Requires a disposable, migrated and seeded c013 database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createAppSession, revokeAppSession } from "../src/app-sessions";
import { reconcileLogtoIdentityLifecycleState } from "../src/logto-lifecycle";
import { assignConversationOperator, returnConversationToAi } from "../src/conversation-platform";
import { prisma as db } from "../src/prisma";
import {
  getFileUploadAvailability,
  submitFileTask,
  changeFileTask,
  listFileTasks,
  claimFileStep,
  finishFileStep,
} from "../src/file-tasks";
const target = new URL(process.env.DATABASE_URL!);
import { prepareFileRepresentative, workspaceFileFixture } from "./file-tasks-fixture";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { initializeWorkspaceDraft, saveWorkspaceDraft, readWorkspaceDraft } from "../src/workspace/editor";
if (!workspaceFileFixture(target)) assert.deepEqual([target.host, target.pathname], ["127.0.0.1:25413", "/c013test"]);
const pinned = workspaceFileFixture(target) && process.env.DELEGATE_FILE_PIN_TEST === "--files";
await prepareFileRepresentative();
const rep = await db.representative.findUniqueOrThrow({ where: { slug: "lin-founder-rep" } });
const repId = rep.id;
const scope = { representativeId: repId, ownerId: rep.ownerId, versionId: rep.activeVersionId! };
const s1 = pinned ? await db.$transaction(async tx => {
  await initializeWorkspaceDraft(tx, rep, rep);
  return createPublishedInstructions(tx, scope);
}) : null;
async function changeInstructions(marker: string, versionId = scope.versionId) {
  const target = { slug: rep.slug, ownerId: rep.ownerId };
  const { representative } = await readWorkspaceDraft(target);
  await saveWorkspaceDraft(target, { action: "save", scope: "representative", operationId: randomUUID(),
    expectedRevision: representative.revisionId, selection: { owner: false, representative: true }, text: "[开]\n# Style\n" + marker });
  const next = { ...scope, versionId };
  const preview = await db.$transaction(tx => previewInstructions(tx, next, { mode: "personal" }));
  assert.equal(preview.change, "runtime");
  const result = await db.$transaction(tx => confirmInstructions(tx, next, { previewId: preview.previewId, operationId: randomUUID() }));
  return result.snapshotId;
}
const id = randomUUID();
const user = await db.audienceIdentity.create({ data: { audienceKey: id, status: "REGISTERED" } });
const link = await db.identityLink.create({
  data: {
    audienceIdentityId: user.id,
    provider: "LOGTO",
    providerSubject: id,
    verifiedAt: new Date(),
    assuranceLevel: "PLATFORM_VERIFIED",
  },
});
const contact = await db.contact.create({ data: { representativeId: repId, audienceIdentityId: user.id } });
const conv = await db.conversation.create({
  data: {
    representativeId: repId,
    audienceIdentityId: user.id,
    contactId: contact.id,
    channelThreadId: "web:" + id,
    channel: "PRIVATE_CHAT",
    sourceChannel: "web",
  },
});
const actor = { representativeId: repId, identityId: user.id, linkId: link.id, thread: "web:" + id };
const request = {
  conversationId: conv.id,
  requestId: id,
  fileName: "a.csv",
  objectKey: "test/" + id,
  checksum: "a".repeat(64),
  sizeBytes: 100,
  columns: { dates: ["日期", "记录时间"], numbers: ["体重", "年龄"] },
  text: "计算均值",
};
const create = () => submitFileTask(actor, { ...request, objectKey: randomUUID(), requestId: randomUUID() });
const answer = (taskId: string, text = "体重", version = 1) =>
  changeFileTask(actor, { action: "answer", taskId, version, text, choices: {} });
const cancel = (taskId: string) => changeFileTask(actor, { action: "cancel", taskId });
// Denied, approval-only and revoked requests must not write objects even
// when an earlier read of the public page allowed file preparation.
assert.equal(await getFileUploadAvailability(rep.slug), "preparation_only");
const before = await db.fileTaskSource.count({ where: { conversationId: conv.id } });
let writes = 0;
async function deniedUpload() {
  assert.equal(await getFileUploadAvailability(rep.slug), "disabled");
  await assert.rejects(submitFileTask(actor, request, async () => { writes++; }), { code: "blocked" });
  assert.equal(writes, 0);
  assert.equal(await db.fileTaskSource.count({ where: { conversationId: conv.id } }), before);
  assert.equal(await db.fileTask.count({ where: { conversationId: conv.id } }), 0);
  assert.equal(await db.generationRun.count({ where: { conversationId: conv.id } }), 0);
  assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: conv.id } })).freeRepliesUsed, 0);
}
await db.representative.update({ where: { id: repId }, data: { computeEnabled: false } });
await deniedUpload();
await db.representative.update({ where: { id: repId }, data: { computeEnabled: true } });
const profile = await db.capabilityPolicyProfile.findFirstOrThrow({
  where: { representativeId: repId, isDefault: true, isManaged: false },
  orderBy: { createdAt: "asc" },
});
for (const capability of ["read", "exec", "write"]) {
  const where = { id: profile.id + "_" + capability + "_owner_mode" };
  await db.capabilityPolicyRule.update({ where, data: { decision: "ASK" } });
  await deniedUpload();
  await db.capabilityPolicyRule.update({ where, data: { decision: "ALLOW" } });
}
assert.equal(await getFileUploadAvailability(rep.slug), "preparation_only");
console.log("PASS disabled and approval-only CSV tasks leave no records, writes or usage");
const [a, b] = await Promise.all([submitFileTask(actor, request), submitFileTask(actor, request)]);
assert.equal(a.id, b.id);
assert.equal(a.status, "waiting_user");
assert.equal((await listFileTasks(actor, false))[0]?.id, a.id);
await assert.rejects(submitFileTask(actor, { ...request, checksum: "b".repeat(64) }), { code: "conflict" });
const task = await db.fileTask.findUniqueOrThrow({ where: { id: a.id } });
assert.equal(task.workspaceSnapshotId, s1);
if (workspaceFileFixture(target)) {
  const { rotateDuringFileWait } = await import("./workspace-platform-dispatch");
  await rotateDuringFileWait(async () => {
    const current = await db.representative.findUniqueOrThrow({ where: { id: repId } });
    assert.equal(current.activeVersionId, scope.versionId);
    assert.equal(current.publicationSequence, task.publicationSequence);
    assert.equal(current.workspaceSequence, rep.workspaceSequence);
    assert.deepEqual(await db.fileTask.findUniqueOrThrow({ where: { id: task.id } }), task);
  });
}
const s2 = pinned ? await changeInstructions("S2") : null;
if (pinned) {
  assert.notEqual(s1, s2);
  assert.equal((await db.conversationEpisode.findUniqueOrThrow({ where: { id: task.episodeId } })).workspaceSnapshotId, s1);
  assert.equal((await db.representative.findUniqueOrThrow({ where: { id: repId } })).publicationSequence, task.publicationSequence);
  assert.equal((await db.representative.findUniqueOrThrow({ where: { id: repId } })).workspaceSequence, rep.workspaceSequence + 1);
}
assert.equal(task.waitUntil!.valueOf() - task.firstWaitAt!.valueOf(), 3600000);
assert.equal((await listFileTasks({ ...actor, thread: "web:other" }, false)).length, 0);
assert.equal((await listFileTasks({ ...actor, thread: "web:other" }, true))[0]?.id, a.id);
await assert.rejects(changeFileTask({ ...actor, identityId: "other" }, { action: "cancel", taskId: a.id }));
const [first, second] = await Promise.all([answer(a.id), answer(a.id, "年龄")]);
assert.deepEqual(first.confirmed, second.confirmed);
assert.equal(first.status, "queued");
assert.deepEqual((await answer(a.id)).confirmed, first.confirmed);
assert.equal(await db.outboxEvent.count({ where: { aggregateId: a.id } }), 1);
const claim = await claimFileStep();
assert.ok(claim);
assert.equal(claim.workspaceSnapshotId, s1);
const wake = await db.outboxEvent.findUniqueOrThrow({ where: { id: claim.eventId } });
assert.equal(wake.eventType, pinned ? "file.workspace.handoff" : "file.handoff");
if (pinned) {
  assert.deepEqual(wake.payload, { workspaceSnapshotId: s1, publicationSequence: task.publicationSequence, versionId: task.versionId });
  await assert.rejects(db.outboxEvent.update({ where: { id: wake.id }, data: { eventType: "file.handoff" } }), /immutable file handoff/);
  await assert.rejects(db.fileTask.update({ where: { id: task.id }, data: { workspaceSnapshotId: s2 } }));
}
assert.equal(await claimFileStep(), null);
await cancel(a.id);
await finishFileStep(claim);
assert.equal((await answer(a.id)).status, "cancelled");
console.log("PASS replay, identity, 1h, competing answers, single event, stale claim");

const weekly = await submitFileTask(actor, {
  ...request,
  objectKey: randomUUID(),
  requestId: randomUUID(),
  text: "生成每周均值报告",
});
const partial = await answer(weekly.id, "日期用记录时间，计算体重，每周从周一开始。");
assert.deepEqual(
  partial.fields.map((f) => f.key),
  ["tail"],
);
assert.equal(partial.deadline, weekly.deadline);
assert.equal((await answer(weekly.id, "年龄")).confirmed.value, "体重");
await assert.rejects(answer(weekly.id, "年龄", 2), { code: "invalid_answer" });
const operator = { representativeSlug: rep.slug, conversationId: conv.id, operatorId: rep.ownerId, operatorName: "Synthetic owner" };
const resume = (taskId: string) => changeFileTask(actor, { action: "resume", taskId });
const readTask = (id: string) => db.fileTask.findUniqueOrThrow({ where: { id } });
const eventsFor = (aggregateId: string) => db.outboxEvent.findMany({ where: { aggregateId } });
{
  const waiting = await readTask(weekly.id);
  await assignConversationOperator(operator);
  assert.deepEqual(await readTask(weekly.id), waiting);
  const during = (await listFileTasks(actor, false)).find(t => t.id === weekly.id)!;
  assert.equal(during.human, true);
  assert.equal(during.status, "waiting_user");
  assert.equal(during.deadline, partial.deadline);
  assert.deepEqual(during.fields, partial.fields);
  await assert.rejects(create(), { code: "blocked" });
  assert.equal((await answer(weekly.id, "保留", 2)).status, "queued");
  const queued = await readTask(weekly.id);
  const pending = await eventsFor(weekly.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.status, "PENDING");
  await returnConversationToAi(operator);
  await db.conversation.update({ where: { id: conv.id }, data: { state: "NEEDS_HUMAN" } });
  assert.deepEqual(await readTask(weekly.id), queued);
  assert.deepEqual(await eventsFor(weekly.id), pending);
  const inProgress = await claimFileStep();
  assert.ok(inProgress);
  assert.equal(inProgress.workspaceSnapshotId, s2);
  const processing = await readTask(weekly.id);
  const claimed = await eventsFor(weekly.id);
  await assignConversationOperator(operator);
  assert.deepEqual(await readTask(weekly.id), processing);
  assert.deepEqual(await eventsFor(weekly.id), claimed);
  assert.equal(await claimFileStep(), null);
  await finishFileStep(inProgress);
  assert.equal((await answer(weekly.id)).status, "unavailable");
  assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: conv.id } })).state, "HUMAN_ACTIVE");
  await returnConversationToAi(operator);
  assert.equal(await claimFileStep(), null);
  assert.equal((await eventsFor(weekly.id)).length, 1);
  console.log("PASS takeover keeps original question, answer, queue, snapshot and lease through terminal handoff");

  const legacy = await create();
  await db.fileTask.update({ where: { id: legacy.id }, data: { status: "paused", pausedFrom: "waiting_user" } });
  await assignConversationOperator(operator);
  assert.equal((await resume(legacy.id)).status, "paused");
  await returnConversationToAi(operator);
  assert.equal((await answer(legacy.id)).status, "paused");
  assert.equal((await resume(legacy.id)).deadline, legacy.deadline);
  assert.equal((await answer(legacy.id)).status, "queued");
  await cancel(legacy.id);
  assert.equal(await claimFileStep(), null);
  console.log("PASS pre-migration paused task requires explicit recovery without deadline extension");
}
const direct = await submitFileTask(actor, {
  ...request,
  requestId: randomUUID(),
  objectKey: randomUUID(),
  text: "记录数",
});
assert.equal(direct.status, "queued");
await db.fileTask.update({ where: { id: direct.id }, data: { stepDeadline: new Date(0) } });
const expiredDirect = await answer(direct.id);
assert.equal(expiredDirect.status, "expired");
assert.deepEqual(expiredDirect.fields, []);
const locked = await create();
let blocked: Promise<unknown> | undefined;
await db.$transaction(async (tx) => {
  await tx.$executeRaw`UPDATE "FileTask" SET "waitUntil"=clock_timestamp()+interval '350 milliseconds' WHERE id=${locked.id}`;
  blocked = answer(locked.id);
  await tx.$executeRaw`SELECT pg_sleep(0.55)`;
});
assert.equal(((await blocked) as { status: string }).status, "expired");
const atLimit = await create();
await db.$executeRaw`UPDATE "FileTask" SET "waitUntil"=clock_timestamp() WHERE id=${atLimit.id}`;
assert.equal((await answer(atLimit.id)).status, "expired");
assert.equal(
  await db.fileTaskQuestion.count({
    where: { taskId: { in: [locked.id, atLimit.id] }, answeredAt: { not: null } },
  }),
  0,
);
const revoked = await create();
const { sourceId } = await db.fileTask.findUniqueOrThrow({ where: { id: revoked.id } });
await db.fileTaskSource.update({ where: { id: sourceId }, data: { revokedAt: new Date() } });
await assert.rejects(answer(revoked.id), { code: "not_found" });
const race = await create();
await Promise.all([cancel(race.id), answer(race.id)]);
assert.equal((await answer(race.id)).status, "cancelled");
assert.equal(await claimFileStep(), null);
console.log("PASS lock across deadline, expired, source revocation, answer vs cancel");

const version = await create();
const selecting = await submitFileTask(actor, {
  ...request,
  requestId: randomUUID(),
  objectKey: randomUUID(),
  text: "",
});
const oldSession = { ...actor, thread: "web:rotated" };
await assert.rejects(
  changeFileTask({ ...actor, representativeId: "other" }, { action: "cancel", taskId: version.id }),
  { code: "not_found" },
);
const version2 = await db.representativeVersion.findUniqueOrThrow({ where: { id: rep.activeVersionId! } });
const version3 = await db.representativeVersion.create({
  data: {
    representativeId: repId,
    versionNumber: 100 + (await db.representativeVersion.count()),
    snapshot: { ...(version2.snapshot as object), knowledge: { faq: [{ question: "Policy", answer: "Updated" }] } },
  },
});
const publish = (activeVersionId: string) =>
  db.representative.update({ where: { id: repId }, data: { activeVersionId } });
const queuedBeforePublish = await create();
assert.equal((await answer(queuedBeforePublish.id)).status, "queued");
await publish(version3.id);
const s3 = pinned ? await db.$transaction(tx => createPublishedInstructions(tx, { ...scope, versionId: version3.id })) : null;
await db.$disconnect();
const queuedClaim = await claimFileStep();
assert.equal(queuedClaim?.taskId, queuedBeforePublish.id);
assert.equal(queuedClaim?.workspaceSnapshotId, s2);
await finishFileStep(queuedClaim!);
assert.equal((await answer(queuedBeforePublish.id)).status, "unavailable");
console.log("PASS answer before publication uses the queued pin after reconnect");
const changed = await changeFileTask(oldSession, {
  action: "answer",
  taskId: version.id,
  version: 1,
  text: "体重",
  choices: {},
});
const reopened = await listFileTasks(oldSession, true);
assert.equal(reopened.find((t) => t.id === selecting.id)?.status, "version_changed");
const sel = await db.fileTask.findUniqueOrThrow({ where: { id: selecting.id } });
await db.fileTaskSource.update({ where: { id: sel.sourceId }, data: { revokedAt: new Date() } });
await assert.rejects(
  changeFileTask(oldSession, {
    action: "restart",
    taskId: sel.id,
    requestId: randomUUID(),
    revision: changed.revision,
  }),
  { code: "not_found" },
);
const reopening = {
  action: "restart",
  taskId: atLimit.id,
  requestId: randomUUID(),
  revision: changed.revision,
} as const;
const againAfterExpiry = await changeFileTask(actor, reopening);
if (pinned) {
  const s4 = await changeInstructions("S4", version3.id);
  assert.notEqual(s3, s4);
  const replay = await changeFileTask(actor, reopening);
  assert.equal(replay.id, againAfterExpiry.id);
  const saved = await db.fileTask.findUniqueOrThrow({ where: { id: replay.id } });
  assert.equal(saved.workspaceSnapshotId, s3);
  assert.equal(saved.versionId, version3.id);
  assert.equal(saved.episodeId, task.episodeId);
  assert.equal(saved.sourceId, (await db.fileTask.findUniqueOrThrow({ where: { id: atLimit.id } })).sourceId);
  assert.equal((await db.conversationEpisode.findUniqueOrThrow({ where: { id: saved.episodeId } })).workspaceSnapshotId, s1);
  console.log("PASS file restart replay pins original attachment, episode and reviewed snapshot");
}
assert.equal(againAfterExpiry.status, "waiting_user");
assert.notEqual(againAfterExpiry.id, atLimit.id);
assert.equal((await answer(atLimit.id)).status, "expired");
const fresh = await create();
assert.equal(fresh.status, "waiting_user");
assert.equal(changed.status, "version_changed");
const restart = (revision: number) =>
  changeFileTask(actor, { action: "restart", taskId: version.id, requestId: randomUUID(), revision });
await publish(version2.id);
await assert.rejects(restart(changed.revision), { code: "conflict" });
const again = await answer(version.id);
assert.equal(again.status, "version_changed");
const [v1, v2] = await Promise.all([restart(again.revision), restart(again.revision)]);
assert.equal(v1.id, v2.id);
assert.notEqual(v1.id, version.id);
assert.equal((await answer(version.id)).status, "restarted");
assert.equal(await db.outboxEvent.count({ where: { aggregateId: version.id } }), 0);
console.log("PASS A-B-A publication, stale confirmation, competing restart");

const limited = await create();
await db.representative.update({ where: { id: repId }, data: { accessMode: "CREDITS_ONLY" } });
await assert.rejects(create(), { code: "credit_required" });
assert.equal((await answer(limited.id)).status, "credit_required");
assert.equal(await claimFileStep(), null);
await db.serviceEntitlementAccount.create({
  data: {
    representativeId: repId,
    audienceIdentityId: user.id,
    productCode: "agent-wallet:service-credit:v1",
    grantedUnits: 1,
    remainingUnits: 1,
  },
});
await assignConversationOperator(operator);
assert.equal((await resume(limited.id)).status, "queued");
await returnConversationToAi(operator);
const [one, two] = await Promise.all([claimFileStep(), claimFileStep()]);
assert.equal([one, two].filter(Boolean).length, 1);
const firstClaim = (one ?? two)!;
await db.outboxEvent.update({ where: { id: firstClaim.eventId }, data: { availableAt: new Date(0) } });
await db.$disconnect();
const secondClaim: Awaited<ReturnType<typeof claimFileStep>> = workspaceFileFixture(target)
  ? JSON.parse(execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./file-worker-claim.pg.ts", import.meta.url))],
    { encoding: "utf8", timeout: 15000 })) : await claimFileStep();
assert.ok(secondClaim);
assert.equal(secondClaim.taskId, firstClaim.taskId);
assert.equal(secondClaim.eventId, firstClaim.eventId);
assert.equal(secondClaim.attempt, firstClaim.attempt + 1);
assert.equal(secondClaim.workspaceSnapshotId, s2);
assert.equal(firstClaim.workspaceSnapshotId, secondClaim.workspaceSnapshotId);
await finishFileStep(firstClaim);
await finishFileStep(secondClaim);
assert.equal((await answer(limited.id)).status, "unavailable");
assert.equal(await db.generationRun.count({ where: { conversationId: conv.id } }), 0);
assert.equal(await db.agentUsageCharge.count(), 0);
assert.equal(
  await db.serviceEntitlementLedgerEntry.count({
    where: { entitlementAccount: { audienceIdentityId: user.id } },
  }),
  0,
);
console.log("PASS zero credits, replenish one, reclaim, no generation, reservation or settlement");
await db.representative.update({ where: { id: repId }, data: { accessMode: "FREE" } });
const interrupted = { ...request, requestId: randomUUID(), objectKey: randomUUID() };
await assert.rejects(
  submitFileTask(actor, interrupted, async () => {
    throw Error("interrupted");
  }),
  /interrupted/,
);
assert.equal(await db.fileTask.count({ where: { requestId: interrupted.requestId } }), 0);
const held = await submitFileTask(actor, interrupted);
await db.$disconnect();
assert.equal((await submitFileTask(actor, interrupted)).id, held.id);
let late: ReturnType<typeof answer> | undefined;
await db.$transaction(async (tx) => {
  await tx.representative.update({ where: { id: repId }, data: { activeVersionId: version3.id } });
  late = answer(held.id);
  await tx.$executeRaw`SELECT pg_sleep(0.15)`;
});
assert.equal((await late)!.status, "version_changed");
assert.equal(await db.outboxEvent.count({ where: { aggregateId: held.id } }), 0);
await publish(version2.id);
const stay = await create();
await db.conversationEpisode.create({
  data: { sequence: 2, conversationId: conv.id, representativeVersionId: rep.activeVersionId, workspaceSnapshotId: s2 },
});
assert.equal((await listFileTasks(actor, false)).length, 0);
assert.ok((await listFileTasks(actor, true)).some((t) => t.id === stay.id));
await assert.rejects(
  changeFileTask(actor, {
    action: "start",
    taskId: stay.id,
    operation: "mean",
    text: "",
    requestId: randomUUID(),
  }),
  { code: "conflict" },
);
assert.equal((await answer(stay.id)).status, "queued");
const currentClaim = await claimFileStep();
assert.ok(currentClaim);
await db.identityLink.update({ where: { id: link.id }, data: { revokedAt: new Date() } });
await finishFileStep(currentClaim);
assert.equal((await db.fileTask.findUniqueOrThrow({ where: { id: stay.id } })).status, "blocked");
console.log("PASS rollback, reconnect, concurrent publish, new episode isolation, revoked claim");

// A suspended login leaves both the account and the legacy link active.
const issuer = "https://c013.example.invalid";
const subject = randomUUID();
const account = await db.account.create({ data: { audienceIdentity: { connect: { id: user.id } } } });
const login = await db.authIdentity.create({
  data: {
    accountId: account.id,
    provider: "LOGTO",
    issuer,
    subject,
    verifiedAt: new Date(),
    lastAuthenticatedAt: new Date(),
  },
});
await db.authIdentity.create({
  data: {
    accountId: account.id,
    provider: "LOGTO",
    issuer,
    subject: randomUUID(),
    verifiedAt: new Date(),
    lastAuthenticatedAt: new Date(),
  },
});
const verified = await db.identityLink.create({
  data: {
    audienceIdentityId: user.id,
    provider: "LOGTO",
    issuer,
    providerSubject: subject,
    verifiedAt: new Date(),
    assuranceLevel: "PLATFORM_VERIFIED",
  },
});
const registered = { ...actor, linkId: verified.id };
const queue = () =>
  submitFileTask(registered, {
    ...request,
    text: "记录数",
    requestId: randomUUID(),
    objectKey: randomUUID(),
  });
const taskStatus = async (taskId: string) =>
  (await db.fileTask.findUniqueOrThrow({ where: { id: taskId } })).status;
const application = "PUBLIC_REPRESENTATIVES";
const session = await createAppSession({
  application,
  accountId: account.id,
  authIdentityId: login.id,
  publicAudienceId: id,
});
const signedOut = await queue();
assert.ok(await revokeAppSession({ application, token: session.token }));
const afterLogout = await claimFileStep();
assert.ok(afterLogout && afterLogout.taskId === signedOut.id);
await finishFileStep(afterLogout);
assert.equal(await taskStatus(signedOut.id), "unavailable");

const processing = await queue();
const inFlight = await claimFileStep();
assert.ok(inFlight && inFlight.taskId === processing.id);
const pending = await queue();
const suspended = await reconcileLogtoIdentityLifecycleState({
  issuer,
  providerSubject: subject,
  state: "SUSPENDED",
});
assert.equal(suspended.effect, "SUSPENDED");
assert.equal((await db.account.findUniqueOrThrow({ where: { id: account.id } })).status, "ACTIVE");
assert.equal((await db.identityLink.findUniqueOrThrow({ where: { id: verified.id } })).revokedAt, null);
await finishFileStep(inFlight);
const afterSuspension = await claimFileStep();
assert.deepEqual(
  [await taskStatus(processing.id), await taskStatus(pending.id), !!afterSuspension],
  ["blocked", "blocked", false],
);
await assert.rejects(queue(), { code: "not_found" });
console.log("PASS logout allowed, suspended login denied before and after claim and at admission");
await db.$disconnect();
