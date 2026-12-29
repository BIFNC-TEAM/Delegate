import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxProvider } from "../../../apps/compute-broker/src/sandbox-provider";
import { reconcileApprovalConversationResults } from "../../../apps/compute-broker/src/approved-execution-loop";
import { assignConversationOperator, getPublicConversationHistory, markGenerationDeliveryComplete,
  prepareGenerationMessageChannelDelivery } from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { startApprovalHttp, type ApprovalTask } from "./c018-approval-http";

type Python = NonNullable<SandboxProvider["executeIsolatedPython"]>;
type Charge = "RESERVED" | "RELEASED" | "SETTLED";
const actors = ["visitor", "owner"] as const;
const changed = { visitor: "cancel_requested", owner: "stop_requested" };

async function assertBilling(task: ApprovalTask, status: Charge) {
  const charges = await prisma.agentUsageCharge.findMany({ where: { generationRunId: task.runId },
    include: { entitlementAccount: true, userAgentWallet: true } });
  const reserved = status === "RESERVED" ? 40 : 0;
  expect(charges).toMatchObject([{
    status, settledTokenAmount: status === "SETTLED" ? 40 : 0, releasedTokenAmount: status === "RELEASED" ? 40 : 0,
    entitlementAccount: { reservedUnits: reserved }, userAgentWallet: { reservedTokenAmount: reserved },
  }]);
  const charge = charges[0]!;
  expect(charge.entitlementAccount!.remainingUnits).toBe(charge.userAgentWallet!.availableTokenAmount);
  const entitlement = await prisma.serviceEntitlementLedgerEntry.findMany({ where: { generationRunId: task.runId } });
  const wallet = await prisma.walletLedgerEntry.findMany({ where: { usageChargeId: charge.id } });
  const kinds = status === "SETTLED" ? ["RESERVE", "CONSUME"] : status === "RELEASED" ? ["RESERVE", "RELEASE"] : ["RESERVE"];
  expect(entitlement.map(e => e.kind).sort()).toEqual(kinds.sort());
  for (const entry of entitlement) {
    expect(entry).toMatchObject({ entitlementAccountId: charge.entitlementAccountId, units: 40,
      reservedAfter: entry.kind === "RESERVE" ? 40 : 0 });
  }
  const reserve = entitlement.find(entry => entry.kind === "RESERVE")!;
  expect(charge.entitlementAccount!.remainingUnits).toBe(reserve.balanceAfter + (status === "RELEASED" ? 40 : 0));
  const groups = ["usage_reservation", ...(status === "RESERVED" ? [] : [status === "RELEASED" ? "usage_release" : "usage_settlement"])];
  expect(new Set(wallet.map(entry => entry.eventGroupId))).toEqual(new Set(groups.map(group => group + ":" + charge.id)));
  expect(wallet.filter(entry => entry.accountType === "SERVICE_CREDIT_DEFERRED").map(entry => entry.entryKind).sort())
    .toEqual(kinds.map(kind => "SERVICE_CREDIT_" + (kind === "CONSUME" ? "SETTLE" : kind)).sort());
  expect(wallet.reduce((sum, entry) => sum + entry.tokenAmount, 0)).toBe(status === "SETTLED" ? -40 : 0);
  return { chargeId: charge.id, entryIds: [...entitlement, ...wallet].map(entry => entry.id).sort() };
}

async function reconcileTwice(task: ApprovalTask, status: Charge) {
  await reconcileApprovalConversationResults();
  const first = await assertBilling(task, status);
  await reconcileApprovalConversationResults();
  expect(await assertBilling(task, status)).toEqual(first);
  expect(await task.run()).toBe(false);
}

async function assertWebDelivery(task: ApprovalTask, sent: boolean) {
  const rows = await prisma.message.findMany({ where: { conversationId: task.conversationId, contentType: "TOOL_RESULT" } });
  expect(rows.filter(row => row.deliveryStatus === "SENT")).toHaveLength(sent ? 1 : 0);
  expect(rows.every(row => row.deliveryStatus === (sent ? "SENT" : "CANCELED"))).toBe(true);
  const history = await getPublicConversationHistory({ representativeSlug: task.slug, audienceIdentityId: task.audienceId,
    audienceId: task.audienceKey });
  for (const row of rows) expect(history.messages.some(message => message.id === row.id)).toBe(sent);
  expect(await prisma.outboxEvent.count({ where: { aggregateId: task.runId, status: { in: ["PENDING", "PROCESSING", "FAILED"] } } })).toBe(0);
}

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Web publication and both stop paths serialize on this exact conversation.
// Observe each waiter in pg_locks before launching the next, then let PG
// grant the queued locks. No assumption about HTTP or worker latency.
async function raceDelivery(task: ApprovalTask, stop: () => Promise<string>, send: () => Promise<unknown>, stopFirst: boolean) {
  const results: Array<Promise<PromiseSettledResult<unknown>[]>> = [];
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${task.conversationId}))`;
      for (const run of stopFirst ? [stop, send] : [send, stop]) {
        results.push(Promise.allSettled([run()]));
        for (let i = 0; ; i++) {
          const [locked] = await tx.$queryRaw<{ count: number }[]>`
            SELECT count(*)::int AS count FROM pg_locks
            WHERE locktype='advisory' AND NOT granted AND objid=hashtext(${task.conversationId})::oid
              AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`;
          if (locked?.count === results.length) break;
          if (i === 250) throw new Error("Missing delivery or stop waiter " + results.length);
          await delay(10);
        }
      }
    }, { timeout: 10_000 });
  } finally {
    await Promise.all(results);
  }
  const [stopped, delivered] = (await Promise.all(results)).flat();
  return stopFirst ? { stopped, delivered } : { stopped: delivered, delivered: stopped };
}

export function registerApprovalHttpTests(input: {
  useBridge(provider: Python): void;
  pending(provider: ReturnType<typeof vi.fn<Python>>): Promise<ApprovalTask>;
}) {
  describe("C018 approval HTTP", () => {
    const python = vi.fn<Python>();
    const submitted = vi.fn();
    input.useBridge(python);
    let http: Awaited<ReturnType<typeof startApprovalHttp>>;
    beforeAll(async () => {
      vi.spyOn(S3Client.prototype, "send").mockResolvedValue(undefined);
      http = await startApprovalHttp();
    }, 120_000);
    afterAll(async () => { await http?.close(); }, 20_000);
    beforeEach(() => {
      python.mockReset();
      submitted.mockReset();
    });

    async function pending() {
      const task = await input.pending(python);
      const api = await http.bind(task);
      expect(await api.chat("/status " + task.runId)).toMatchObject({
        outcome: "status", tasks: [{ id: task.runId, status: "waiting_approval" }],
      });
      await assertBilling(task, "RESERVED");
      return { task, api };
    }
    async function approved() {
      const f = await pending();
      await f.api.resolve("approved");
      expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: f.task.executionId } })).toMatchObject({
        status: "QUEUED", approvalRequestId: f.task.id, transportOutcome: null,
      });
      return f;
    }
    it("rejects a foreign task, requires a target and stops only that pending action", async () => {
      const { task, api } = await pending();
      const another = await pending();
      const foreign = await assertBilling(another.task, "RESERVED");
      const extra = await prisma.message.create({ data: { conversationId: task.conversationId, episodeId: task.episodeId,
        senderType: "AUDIENCE", senderId: task.audienceKey, text: "Other request" } });
      const second = await prisma.generationRun.create({ data: { conversationId: task.conversationId, episodeId: task.episodeId,
        inputMessageId: extra.id, idempotencyKey: randomUUID(), status: "WAITING_APPROVAL" } });
      expect(await api.chat("/cancel")).toMatchObject({ outcome: "needs_target" });
      expect(await api.chat("/cancel " + another.task.runId)).toEqual({ outcome: "not_found", tasks: [] });
      expect(await another.api.chat("/cancel " + task.runId, task.slug)).toEqual({ outcome: "not_found", tasks: [] });
      await another.api.resolve("stop", task, [403, 404]);
      await assertBilling(task, "RESERVED");
      expect(await api.stop("visitor")).toBe("cancel_requested");
      expect(await api.stop("owner")).toBe("unchanged");
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ status: "WAITING_APPROVAL" });
      expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
        status: "REJECTED", resolvedBy: "audience", toolExecutionId: task.executionId,
      });
      expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: task.executionId } })).toMatchObject({
        status: "CANCELED", transportOutcome: "confirmed_not_sent",
      });
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: task.runId } })).toMatchObject({
        status: "CANCELED", errorCode: "v2_stop_requested",
      });
      expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: another.task.id } })).toMatchObject({
        status: "PENDING", toolExecutionId: another.task.executionId,
      });
      expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: another.task.executionId } })).toMatchObject({ status: "BLOCKED" });
      expect(await assertBilling(another.task, "RESERVED")).toEqual(foreign);
      await reconcileTwice(task, "RELEASED");
      await assertWebDelivery(task, false);
      expect(python).not.toHaveBeenCalled();
    }, 120_000);

    it.each(actors)("stops a claimed execution before its dispatch marker via %s", async actor => {
      const { task, api } = await approved();
      const claimed = latch<void>(), resume = latch<void>();
      python.mockImplementationOnce(async call => {
        claimed.resolve();
        await resume.promise;
        await call.beforeDispatch("/tmp/c018-held");
        submitted();
        throw Error("unexpected submission after stop");
      });
      const worker = task.run();
      try {
        await Promise.race([claimed.promise, worker.then(() => { throw Error("Broker never reached dispatch"); })]);
        expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: task.executionId } }))
          .toMatchObject({ status: "RUNNING", transportOutcome: "confirmed_not_sent" });
        expect(await api.stop(actor)).toBe(changed[actor]);
        expect(await api.stop(actor)).toBe("unchanged");
        await assertBilling(task, "RELEASED");
      } finally {
        resume.resolve();
        await worker;
      }
      await reconcileTwice(task, "RELEASED");
      expect(python).toHaveBeenCalledOnce();
      expect(submitted).not.toHaveBeenCalled();
      await assertWebDelivery(task, false);
    }, 120_000);

    it.each(actors)("keeps both reservations through %s stop, lost response and late receipt", async actor => {
      const { task, api } = await approved();
      const dispatched = latch<AbortSignal>(), drop = latch<void>();
      python.mockImplementationOnce(async call => {
        await call.beforeDispatch("/tmp/c018-sent");
        submitted();
        dispatched.resolve(call.signal);
        await drop.promise;
        throw Error("local provider response lost");
      });
      const worker = task.run();
      try {
        const signal = await Promise.race([dispatched.promise, worker.then(() => { throw Error("No submission"); })]);
        expect(await api.stop(actor)).toBe(changed[actor]);
        if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(5_000) });
        expect(await api.stop(actor)).toBe("unchanged");
        await assertBilling(task, "RESERVED");
      } finally {
        drop.resolve();
        await worker;
      }
      const execution = await prisma.toolExecution.findUniqueOrThrow({ where: { id: task.executionId } });
      expect(execution).toMatchObject({ approvalRequestId: task.id, transportOutcome: "outcome_unknown" });
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: task.runId } })).toMatchObject({
        status: "WAITING_APPROVAL", errorCode: "v2_stop_requested",
      });
      await reconcileTwice(task, "RESERVED");
      // Simulate the provider writing a terminal receipt on the original ID.
      // The actual Broker recovery loop must observe it and release exactly once.
      const terminal = actor === "visitor" ? "SUCCEEDED" : "FAILED";
      await prisma.toolExecution.update({ where: { id: task.executionId }, data: {
        status: terminal, transportOutcome: "response_received", semanticOutcome: terminal === "SUCCEEDED" ? "succeeded" : "failed",
      } });
      await reconcileTwice(task, "RELEASED");
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: task.runId } })).toMatchObject({
        status: "CANCELED", errorCode: "v2_stop_requested",
      });
      expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: task.executionId } })).toMatchObject({
        status: terminal, approvalRequestId: task.id, transportOutcome: "response_received",
      });
      expect(await api.stop(actor)).toBe("unchanged");
      expect(python).toHaveBeenCalledOnce();
      expect(submitted).toHaveBeenCalledOnce();
      await assertWebDelivery(task, false);
    }, 120_000);

    it.each(actors.flatMap(actor => [true, false].map(stopFirst => ({ actor, stopFirst }))))(
      "serializes $actor and Web delivery on the same conversation (stop first: $stopFirst)", async ({ actor, stopFirst }) => {
        const { task, api } = await approved();
        python.mockImplementationOnce(async call => {
          await call.beforeDispatch("/tmp/c018-receipt");
          submitted();
          return { profile: "delegate.aio.single-python.v1", termination: "exit", exitCode: 0,
            stdout: "1012\n", stderr: "", cleanupConfirmed: true };
        });
        expect(await task.run()).toBe(true);
        await assertBilling(task, "RESERVED");
        const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: task.runId } });
        const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: run.id, status: "PENDING" } });
        expect(outbox.payload).toMatchObject({ deliveryOnly: true, outputMessageId: run.outputMessageId });
        await prisma.outboxEvent.update({ where: { id: outbox.id }, data: {
          status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60_000),
        } });
        const coordinates = { runId: task.runId, conversationId: task.conversationId,
          outboxId: outbox.id, leaseAttempt: 1, outputMessageId: run.outputMessageId! };
        const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
        await assignConversationOperator({ representativeSlug: task.slug, conversationId: task.conversationId,
          operatorId: task.actor, operatorName: "Owner" });
        const send = () => markGenerationDeliveryComplete({ ...coordinates, deliveryAdmission });
        const { stopped, delivered } = await raceDelivery(task, () => api.stop(actor), send, stopFirst);
        expect(stopped).toMatchObject({ status: "fulfilled", value: stopFirst ? changed[actor] : "unchanged" });
        expect(delivered?.status).toBe(stopFirst ? "rejected" : "fulfilled");
        expect(await api.stop(actor)).toBe("unchanged");
        const status = stopFirst ? "RELEASED" : "SETTLED";
        const original = await assertBilling(task, status);
        // Replay the same provider receipt after the stop and both queue passes.
        await reconcileTwice(task, status);
        const [duplicate] = await Promise.allSettled([send()]);
        if (stopFirst) expect(duplicate.status).toBe("rejected");
        expect(await assertBilling(task, status)).toEqual(original);
        expect(await prisma.messageDeliveryAttempt.findMany({ where: { messageId: run.outputMessageId! } })).toMatchObject([
          stopFirst ? { status: "CANCELED", attemptPhase: "CANCELED_BEFORE_START" } : { status: "CONFIRMED", attemptPhase: "COMPLETED" },
        ]);
        expect(await prisma.conversation.findUniqueOrThrow({ where: { id: task.conversationId } })).toMatchObject({
          state: "HUMAN_ACTIVE", assignedOperatorId: task.actor,
        });
        expect(python).toHaveBeenCalledOnce();
        expect(submitted).toHaveBeenCalledOnce();
        await assertWebDelivery(task, !stopFirst);
      }, 120_000);
  });
}
