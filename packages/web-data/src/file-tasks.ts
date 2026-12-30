import { pinForGeneration } from "./workspace/generation";
import { createHash } from "node:crypto";
import type { FileTask } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./prisma";
import { runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";
import {
  fileOperation,
  resolveFileFields,
  type FileOperation,
  type FileAnswers,
  type FileField,
} from "./file-task-fields";
import {
  authorizeSource,
  canPrepare,
  clock,
  current,
  deadline,
  effectiveStatus,
  fail,
  FileTaskError,
  hasCredit,
  lockScope,
  type BoundSource,
  type FileActor,
  type Scope,
  type Tx,
} from "./file-task-access";

export { FileTaskError, type FileActor };
export { getFileUploadAvailability } from "./file-task-access";
const id = z.string().trim().min(1).max(128);
const text = z.string().max(2000);
const operation = z.enum(["mean", "weekly", "count", "edges"]);
export const fileTaskCommandSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("answer"),
      taskId: id,
      version: z.number().int().positive(),
      choices: z.record(z.string(), id).default({}),
      text: text.default(""),
    })
    .strict(),
  z
    .object({ action: z.literal("start"), taskId: id, requestId: id, operation, text: text.default("") })
    .strict(),
  z
    .object({
      action: z.literal("restart"),
      taskId: id,
      requestId: id,
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ action: z.literal("cancel"), taskId: id }).strict(),
  z.object({ action: z.literal("resume"), taskId: id }).strict(),
]);
type Command = z.output<typeof fileTaskCommandSchema>;
type Upload = {
  conversationId: string;
  requestId: string;
  fileName: string;
  objectKey: string;
  sizeBytes: number;
  checksum: string;
  columns: { dates: string[]; numbers: string[] };
  text: string;
};
const fingerprint = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const eventKey = (taskId: string) => "file:handoff:" + taskId;
function transaction<T>(fn: (tx: Tx) => Promise<T>) {
  return runWithPrismaWriteConflictRetry(() => prisma.$transaction(fn, { timeout: 15000 }));
}

async function present(tx: Tx, s: Scope, t: FileTask, source: BoundSource) {
  const q = t.questionVersion
    ? await tx.fileTaskQuestion.findUnique({
        where: { taskId_version: { taskId: t.id, version: t.questionVersion } },
      })
    : null;
  const status = effectiveStatus(t, s, await clock(tx));
  const inConversation = current(s, t);
  return {
    id: t.id,
    fileName: source.fileName,
    ...(inConversation && status !== "blocked" && t.originalText ? { requestText: t.originalText } : {}),
    operation: t.operation,
    status,
    version: t.questionVersion,
    fields:
      q && !q.answeredAt && (status === "waiting_user" || status === "expired")
        ? (q.fields as FileField[])
        : [],
    confirmed: t.confirmed as FileAnswers,
    deadline: deadline(t)?.toISOString() ?? null,
    revision: s.rep.publicationSequence,
    publicationChanged: t.publicationSequence !== s.rep.publicationSequence,
    human: s.human,
    current: inConversation,
    createdAt: t.createdAt.toISOString(),
  };
}

export async function listFileTasks(actor: FileActor, recover: boolean) {
  const rows = await prisma.fileTask.findMany({
    where: {
      identityId: actor.identityId,
      representativeId: actor.representativeId,
      linkId: actor.linkId,
      source: { revokedAt: null, expiresAt: { gt: new Date() } },
    },
    orderBy: { createdAt: "desc" },
    select: { conversationId: true, id: true },
  });
  const result: Awaited<ReturnType<typeof present>>[] = [];
  for (const conversationId of new Set(rows.map((r) => r.conversationId))) {
    try {
      const tasks = await transaction(async (tx) => {
        const s = await lockScope(tx, actor, conversationId);
        if (!recover && s.conv.channelThreadId !== actor.thread) return [];
        const found = await tx.fileTask.findMany({
          where: {
            conversationId,
            id: { in: rows.filter((r) => r.conversationId === conversationId).map((r) => r.id) },
          },
        });
        const visible = [];
        for (const t of found) {
          if (!recover && !current(s, t)) continue;
          try {
            visible.push(await present(tx, s, t, await authorizeSource(tx, s, t)));
          } catch (e) {
            if (!(e instanceof FileTaskError && e.code === "not_found")) throw e;
          }
        }
        return visible;
      });
      result.push(...tasks);
    } catch (e) {
      if (!(e instanceof FileTaskError && e.code === "not_found")) throw e;
    }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function replay(tx: Tx, s: Scope, requestId: string, hash: string) {
  const t = await tx.fileTask.findUnique({
    where: {
      identityId_representativeId_requestId: {
        identityId: s.actor.identityId,
        representativeId: s.rep.id,
        requestId,
      },
    },
  });
  if (!t) return null;
  if (t.fingerprint !== hash || t.conversationId !== s.conv.id) fail("conflict");
  return present(tx, s, t, await authorizeSource(tx, s, t));
}

const fileEvent = (t: FileTask) => t.workspaceSnapshotId ? "file.workspace.handoff" : "file.handoff";
function fileSnapshot(tx: Tx, s: Scope) {
  return pinForGeneration(tx, { representativeId: s.rep.id, versionId: s.versionId, mapping: s.rep.activeVersion });
}

async function openEpisode(tx: Tx, s: Scope, workspaceSnapshotId: string | null) {
  if (s.human) fail("blocked");
  if (s.latest && !["RESOLVED", "ARCHIVED", "FAILED"].includes(s.latest.status)) {
    // The episode identifies the conversation stage. File processing pins
    // its own active publication without rewriting an ongoing chat run.
    return s.latest.id;
  }
  const episode = await tx.conversationEpisode.create({
    data: {
      conversationId: s.conv.id,
      representativeVersionId: s.versionId, workspaceSnapshotId,
      sequence: (s.latest?.sequence ?? 0) + 1,
    },
  });
  await tx.conversation.update({ where: { id: s.conv.id }, data: { activeEpisodeId: episode.id } });
  s.latest = episode;
  return episode.id;
}

async function enqueue(tx: Tx, t: FileTask, now: Date) {
  // One durable wake-up per step. Recovering a legacy pause reuses the
  // same event and never resets the prior claim counter.
  await tx.outboxEvent.upsert({
    where: { idempotencyKey: eventKey(t.id) },
    create: {
      conversationId: t.conversationId,
      aggregateType: "file_task",
      aggregateId: t.id,
      eventType: fileEvent(t),
      payload: t.workspaceSnapshotId ? { versionId: t.versionId, workspaceSnapshotId: t.workspaceSnapshotId,
        publicationSequence: t.publicationSequence } : {},
      idempotencyKey: eventKey(t.id),
      availableAt: now,
    },
    update: { status: "PENDING", processedAt: null, availableAt: now },
  });
}
function waitMs() {
  const seconds = Number(process.env.FILE_TASK_WAIT_SECONDS ?? 3600);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 31536000 ? seconds * 1000 : 3600000;
}
async function advance(
  tx: Tx,
  s: Scope,
  t: FileTask,
  source: BoundSource,
  choices: FileAnswers,
  input: string,
  answer: boolean,
) {
  const prior = t.confirmed as FileAnswers;
  const { confirmed, fields, conflict } = resolveFileFields({
    operation: operation.parse(t.operation),
    columns: source.columns as Upload["columns"],
    confirmed: prior,
    choices,
    text: input,
    answering: answer,
  });
  if (conflict || (answer && Object.keys(confirmed).length <= Object.keys(prior).length))
    fail("invalid_answer");
  const credit = await hasCredit(tx, s);
  await s.actor.revalidate?.();
  const now = await clock(tx);
  if (now >= source.expiresAt) fail("not_found");
  if (t.waitUntil && now >= t.waitUntil) return expire(tx, t);
  if (answer) {
    const accepted = await tx.fileTaskQuestion.updateMany({
      where: { taskId: t.id, version: t.questionVersion, answeredAt: null },
      data: { answeredAt: now, answer: confirmed },
    });
    if (accepted.count !== 1) fail("conflict");
  }
  if (fields.length) {
    const version = t.questionVersion + 1;
    await tx.fileTaskQuestion.create({ data: { taskId: t.id, version, fields } });
    return tx.fileTask.update({
      where: { id: t.id },
      data: {
        confirmed,
        status: "waiting_user",
        step: "parameters",
        questionVersion: version,
        firstWaitAt: t.firstWaitAt ?? now,
        waitUntil: t.waitUntil ?? new Date(Math.min(+source.expiresAt, +now + waitMs())),
      },
    });
  }
  const next = await tx.fileTask.update({
    where: { id: t.id },
    data: {
      confirmed,
      status: credit ? "queued" : "credit_required",
      step: "handoff",
      stepDeadline: t.stepDeadline ?? new Date(Math.min(+source.expiresAt, +now + 300000)),
    },
  });
  if (credit) await enqueue(tx, next, now);
  return next;
}

async function create(
  tx: Tx,
  s: Scope,
  source: BoundSource,
  episodeId: string,
  requestId: string,
  hash: string,
  op: FileOperation | null,
  originalText: string,
  workspaceSnapshotId: string | null,
  parent?: string,
) {
  if (s.human || !(await canPrepare(tx, s))) fail("blocked");
  if (op && !(await hasCredit(tx, s))) fail("credit_required");
  const t = await tx.fileTask.create({
    data: {
      identityId: s.actor.identityId,
      accountId: s.accountId,
      linkId: s.actor.linkId,
      ownerId: s.rep.ownerId,
      conversationId: s.conv.id,
      episodeId,
      representativeId: s.rep.id,
      versionId: s.versionId,
      workspaceSnapshotId,
      publicationSequence: s.rep.publicationSequence,
      requestId,
      fingerprint: hash,
      originalText,
      sourceId: source.id,
      operation: op,
      status: "uploaded",
      step: "select",
      confirmed: {},
      restartedFrom: parent ?? null,
    },
  });
  return present(tx, s, op ? await advance(tx, s, t, source, {}, originalText, false) : t, source);
}

export function submitFileTask(actor: FileActor, input: Upload, store?: () => Promise<void>) {
  return transaction(async (tx) => {
    const s = await lockScope(tx, actor, input.conversationId);
    if (s.conv.channelThreadId !== actor.thread) fail("not_found");
    const hash = fingerprint(
      "upload",
      input.conversationId,
      input.fileName,
      input.sizeBytes,
      input.checksum,
      input.text,
    );
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(13, hashtext(${actor.identityId + ":" + actor.representativeId + ":" + input.requestId}))`;
    const prior = await replay(tx, s, input.requestId, hash);
    if (prior) return prior;
    const pin = await fileSnapshot(tx, s);
    const episodeId = await openEpisode(tx, s, pin);
    const { fileName, sizeBytes, checksum, objectKey, columns } = input;
    const source = await tx.fileTaskSource.create({
      data: {
        conversationId: s.conv.id,
        identityId: actor.identityId,
        representativeId: s.rep.id,
        episodeId,
        fileName,
        sizeBytes,
        checksum,
        objectKey,
        columns,
        expiresAt: new Date(+(await clock(tx)) + s.rep.computeArtifactRetentionDays * 86400000),
      },
    });
    const task = await create(
      tx,
      s,
      source,
      episodeId,
      input.requestId,
      hash,
      fileOperation(input.text),
      input.text,
      pin,
    );
    await store?.();
    await actor.revalidate?.();
    return task;
  });
}

async function expire(tx: Tx, t: FileTask) {
  await closeEvent(tx, t.id);
  return tx.fileTask.update({ where: { id: t.id }, data: { status: "expired" } });
}
async function closeEvent(tx: Tx, taskId: string) {
  await tx.outboxEvent.updateMany({
    where: { idempotencyKey: eventKey(taskId), status: { not: "PROCESSED" } },
    data: { status: "PROCESSED", processedAt: await clock(tx) },
  });
}

async function lockedTask(tx: Tx, actor: FileActor, taskId: string) {
  const scope = await tx.fileTask.findFirst({
    where: { id: taskId, identityId: actor.identityId, representativeId: actor.representativeId },
    select: { conversationId: true },
  });
  if (!scope) fail("not_found");
  const s = await lockScope(tx, actor, scope.conversationId);
  await tx.$executeRaw`SELECT id FROM "FileTask" WHERE id=${taskId} FOR UPDATE`;
  const t = await tx.fileTask.findUniqueOrThrow({ where: { id: taskId } });
  const source = await authorizeSource(tx, s, t);
  return { s, t, source };
}

export function changeFileTask(actor: FileActor, c: Command) {
  return transaction(async (tx) => {
    const { s, t, source } = await lockedTask(tx, actor, c.taskId);
    const show = (task: FileTask) => present(tx, s, task, source);
    const now = await clock(tx);
    const status = effectiveStatus(t, s, now);
    if (c.action === "start" || c.action === "restart") {
      const restarting = c.action === "restart";
      const op = restarting ? operation.nullable().parse(t.operation) : c.operation;
      const input = restarting ? t.originalText : c.text;
      const hash = fingerprint(
        c.action,
        s.conv.id,
        t.id,
        source.id,
        source.checksum,
        op,
        input,
        restarting ? c.revision : null,
      );
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(13, hashtext(${actor.identityId + ":" + actor.representativeId + ":" + c.requestId}))`;
      const prior = await replay(tx, s, c.requestId, hash);
      if (prior) return prior;
      if (restarting) {
        const existing = await tx.fileTask.findUnique({
          where: {
            restartedFrom_publicationSequence: { restartedFrom: t.id, publicationSequence: c.revision },
          },
        });
        if (existing) return present(tx, s, existing, await authorizeSource(tx, s, existing));
        const closed =
          current(s, t) &&
          ["expired", "unavailable"].includes(status) &&
          t.publicationSequence !== s.rep.publicationSequence;
        if ((!closed && status !== "version_changed") || c.revision !== s.rep.publicationSequence)
          fail("conflict");
        if (!closed) await tx.fileTask.update({ where: { id: t.id }, data: { status: "restarted" } });
        else if (status === "expired" && t.status !== "expired") await expire(tx, t);
      } else if (
        !current(s, t) ||
        !["uploaded", "expired", "unavailable"].includes(status) ||
        t.publicationSequence !== s.rep.publicationSequence
      )
        fail("conflict");
      return create(tx, s, source, t.episodeId, c.requestId, hash, op, input, await fileSnapshot(tx, s), restarting ? t.id : undefined);
    }
    if (status === "expired" && t.status !== "expired") return show(await expire(tx, t));
    if (["cancelled", "restarted", "unavailable", "blocked", "expired"].includes(status)) return show(t);
    if (c.action === "cancel") {
      await closeEvent(tx, t.id);
      return show(
        await tx.fileTask.update({ where: { id: t.id }, data: { status: "cancelled", cancelledAt: now } }),
      );
    }
    // Human chat still permits answering an existing question or retrying
    // after replenishing credit. Keep the legacy pause recovery guard.
    if (status === "version_changed" || (s.human && status === "paused")) return show(t);
    if (!(await canPrepare(tx, s, t.versionId))) fail("blocked");
    if (c.action === "resume") {
      if (!["paused", "credit_required"].includes(t.status)) return show(t);
      const restore = t.pausedFrom ?? t.status;
      const handoff = ["processing", "queued", "credit_required"].includes(restore);
      // A publication during a human pause also invalidates a pending
      // selection, question or request for credits. Unpause to show it.
      const changed = t.publicationSequence !== s.rep.publicationSequence && restore === "credit_required";
      const next = handoff && !changed ? ((await hasCredit(tx, s)) ? "queued" : "credit_required") : restore;
      const at = await clock(tx);
      if (+at >= +(deadline(t) ?? source.expiresAt)) return show(await expire(tx, t));
      if (next === "queued") await enqueue(tx, t, at);
      return show(
        await tx.fileTask.update({ where: { id: t.id }, data: { status: next, pausedFrom: null } }),
      );
    }
    if (status !== "waiting_user" || t.questionVersion !== c.version) return show(t);
    return show(await advance(tx, s, t, source, c.choices, c.text, true));
  });
}

type Claim = { taskId: string; eventId: string; attempt: number; workspaceSnapshotId: string | null };
async function work(tx: Tx, taskId: string, eventId: string, claim?: Claim) {
  const task = await tx.fileTask.findUnique({ where: { id: taskId } });
  if (!task) {
    await closeEvent(tx, taskId);
    return null;
  }
  const actor = {
    identityId: task.identityId,
    linkId: task.linkId,
    representativeId: task.representativeId,
    thread: "",
  };
  let bound;
  try {
    bound = await lockedTask(tx, actor, taskId);
  } catch (e) {
    if (!(e instanceof FileTaskError)) throw e;
    await tx.fileTask.updateMany({
      where: { id: taskId, status: { in: ["queued", "processing"] } },
      data: { status: "blocked" },
    });
    await closeEvent(tx, taskId);
    return null;
  }
  const { s, t } = bound;
  const event = await tx.outboxEvent.findFirst({
    where: { id: eventId, idempotencyKey: eventKey(t.id), aggregateId: t.id, eventType: fileEvent(t) },
  });
  if (!event) return null;
  if (!["queued", "processing"].includes(t.status)) {
    await closeEvent(tx, t.id);
    return null;
  }
  if (
    claim &&
    (event.status !== "PROCESSING" || event.attemptCount !== claim.attempt || t.status !== "processing" ||
      claim.workspaceSnapshotId !== t.workspaceSnapshotId)
  )
    return null;
  if (!claim && !["PENDING", "PROCESSING"].includes(event.status)) return null;
  const allowed = await canPrepare(tx, s, t.versionId);
  const credit = await hasCredit(tx, s);
  const now = await clock(tx);
  if (claim ? event.availableAt <= now : event.availableAt > now) return null;
  if (!t.stepDeadline || now >= t.stepDeadline) {
    await expire(tx, t);
    return null;
  }
  if (!allowed || !credit || claim) {
    // No compute adapter is connected in stage 1. Never grant a dispatch
    // lease, create a generation, or settle usage for this handoff.
    await tx.fileTask.update({
      where: { id: t.id },
      data: { status: !allowed ? "blocked" : !credit ? "credit_required" : "unavailable" },
    });
    await closeEvent(tx, t.id);
    return null;
  }
  await tx.fileTask.update({ where: { id: t.id }, data: { status: "processing" } });
  const claimed = await tx.outboxEvent.update({
    where: { id: event.id },
    data: { status: "PROCESSING", attemptCount: { increment: 1 }, availableAt: new Date(+now + 30000) },
  });
  return { taskId, eventId, attempt: claimed.attemptCount, workspaceSnapshotId: t.workspaceSnapshotId };
}

export async function claimFileStep() {
  return transaction(async (tx) => {
    const e = await tx.outboxEvent.findFirst({
      where: {
        eventType: { in: ["file.handoff", "file.workspace.handoff"] },
        aggregateType: "file_task",
        status: { in: ["PENDING", "PROCESSING"] },
        availableAt: { lte: await clock(tx) },
      },
      orderBy: { availableAt: "asc" },
    });
    return e ? work(tx, e.aggregateId, e.id) : null;
  });
}
export async function finishFileStep(claim: Claim) {
  await transaction((tx) => work(tx, claim.taskId, claim.eventId, claim));
}
export async function processFileHandoff() {
  const claim = await claimFileStep();
  if (claim) await finishFileStep(claim);
}
