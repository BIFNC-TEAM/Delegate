import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { startConversationWorkerLoops } from "../../../apps/conversation-worker/src/scheduler";
import { signDelegateAuthSession, verifyDelegateAuthSession } from "../src/auth-session";
import { inspectCsv } from "../src/file-task-fields";
import { changeFileTask, submitFileTask } from "../src/file-tasks";
import { prisma } from "../src/prisma";
import { resolvePublicAudiencePrincipal } from "../src/public-audience-principal";
import {
  createRepresentative, getRepresentativeRuntimeAuthoritySnapshot, updateRepresentativeSetup,
} from "../src/representative-setup";
import { AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE } from "../src/service-entitlements";
import { buildWebConversationThreadId } from "../src/web-audience";
import { registeredRequestVisitor } from "./c008-postgres-fixture";
import { publishWorkbenchRelease } from "./workbench-release-fixture";

const enabled = process.env.DELEGATE_C018_FILE_APPROVAL === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL ?? "");
  if (target.protocol !== "postgresql:" || target.hostname !== "127.0.0.1" || target.pathname !== "/c018_file_approval_test") {
    throw new Error("C018 file approvals require an isolated loopback PostgreSQL test database");
  }
}

describe.skipIf(!enabled)("C018 independent CSV tasks with Web V2 approval enabled", () => {
  beforeAll(async () => {
    // The scheduler claims work globally. Never consume another suite's events.
    expect(await prisma.outboxEvent.count()).toBe(0);
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    vi.stubEnv("DELEGATE_V2_APPROVAL_WAIT", "true");
    vi.stubEnv("DELEGATE_ACCOUNT_SESSION_MODE", "legacy");
    vi.stubEnv("OPENVIKING_ENABLED", "false");
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  it.each(["allow", "ask", "ask after enqueue"] as const)(
    "keeps the file handoff outside approval and billing with exec set to %s", async mode => {
      const { actor, conversationId, credit, checkMode } = await fixture(mode === "ask" ? "ask" : "allow");
      const bytes = Buffer.from("体重,年龄\n60,26\n62,27\n");
      const upload = () => submitFileTask(actor, {
        conversationId, requestId: randomUUID(), fileName: "sample.csv", objectKey: "test/" + randomUUID(),
        sizeBytes: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"),
        columns: inspectCsv(bytes), text: "计算均值",
      });
      if (mode === "ask") {
        await expect(upload()).rejects.toMatchObject({ code: "blocked" });
        expect(await prisma.fileTask.count({ where: { conversationId } })).toBe(0);
        expect(await prisma.outboxEvent.count({ where: { conversationId } })).toBe(0);
      } else {
        const task = await upload();
        expect(task.status).toBe("waiting_user");
        expect(await prisma.approvalRequest.count({ where: { conversationId } })).toBe(0);
        const answer = { action: "answer" as const, taskId: task.id, version: task.version, choices: {}, text: "体重" };
        expect((await changeFileTask(actor, answer)).status).toBe("queued");
        const events = () => prisma.outboxEvent.findMany({ where: { conversationId } });
        const wake = { aggregateType: "file_task", aggregateId: task.id, eventType: "file.workspace.handoff" };
        expect(await events()).toMatchObject([{ ...wake, status: "PENDING", attemptCount: 0 }]);
        if (mode === "ask after enqueue") {
          const profile = await prisma.capabilityPolicyProfile.findFirstOrThrow({
            where: { representativeId: actor.representativeId, isDefault: true, isManaged: false },
          });
          await prisma.capabilityPolicyRule.update({ where: { id: profile.id + "_exec_owner_mode" },
            data: { decision: "ASK", requiresHumanApproval: true } });
          await checkMode("ask");
        }
        await runConversationTick();
        // The current file lane performs admission and handoff only. It has no compute adapter.
        const terminal = mode === "allow" ? "unavailable" : "blocked";
        expect(await prisma.fileTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
          status: terminal, workspaceSnapshotId: expect.any(String),
        });
        expect((await changeFileTask(actor, answer)).status).toBe(terminal);
        await runConversationTick();
        expect(await events()).toMatchObject([{ ...wake, status: "PROCESSED", attemptCount: mode === "allow" ? 1 : 0 }]);
      }

      expect(await prisma.approvalRequest.count({ where: { representativeId: actor.representativeId } })).toBe(0);
      expect(await prisma.generationRun.count({ where: { conversationId } })).toBe(0);
      expect(await prisma.computeSession.count({ where: { representativeId: actor.representativeId } })).toBe(0);
      expect(await prisma.message.count({ where: { conversationId,
        content: { path: ["kind"], equals: "compute_approval_pending" } } })).toBe(0);
      const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
      expect(conversation.state).not.toBe("WAITING_APPROVAL");
      expect(conversation.freeRepliesUsed).toBe(0);
      expect(await prisma.agentUsageCharge.count({ where: { representativeId: actor.representativeId } })).toBe(0);
      expect(await prisma.serviceEntitlementAccount.findUniqueOrThrow({ where: { id: credit.id } })).toEqual(credit);
      expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { entitlementAccountId: credit.id } })).toBe(0);
    }, 30_000,
  );
});

async function runConversationTick() {
  // Keep the production conversation lane, including the file step and the ordinary queue poll.
  const idle = async () => ({ processed: false as const });
  const worker = startConversationWorkerLoops({ port: 3000, pollMs: 60_000 }, {
    processMemoryExtraction: idle, processMemoryLifecycle: idle, processProjectionWrite: idle,
    processProjectionDelete: idle, processCleanup: idle, processReconciliation: idle,
  });
  try {
    await vi.waitFor(() => expect(worker.snapshot().conversation.lastCompletedAt).not.toBeNull(), { timeout: 5000 });
    expect(worker.snapshot().conversation).toMatchObject({ lastErrorCode: null, lastProcessedAt: null });
  } finally {
    worker.stop();
  }
}

async function fixture(exec: "allow" | "ask") {
  const owner = await prisma.owner.create({ data: { displayName: "文件任务测试委托人" } });
  const rep = await createRepresentative({ ownerName: owner.displayName, representativeName: "文件顾问",
    onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "文件顾问", services: "数据分析",
      tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId: owner.id });
  const knowledgeSettings = defaultKnowledgeSettings([]);
  knowledgeSettings.channels = { publicMode: true, groupActivation: "always" };
  await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: rep.slug,
    input: { ...rep, knowledgeSettings, compute: { ...rep.compute, enabled: true, filesystemMode: "ephemeral_full",
      capabilityModes: { ...rep.compute.capabilityModes, read: "allow", write: "allow", exec } } }, syncOpenViking: false });
  const version = await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId: owner.id, publishedBy: owner.id });
  const checkMode = async (expected: "allow" | "ask") => {
    const authority = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, version.id);
    expect(authority?.compute).toMatchObject({ enabled: true, capabilityModes: { read: "allow", write: "allow", exec: expected } });
  };
  await checkMode(exec);

  const { audience, audienceId, context } = await registeredRequestVisitor(rep);
  const secret = randomUUID();
  const issuedAt = Math.floor(Date.now() / 1000) - 1;
  const cookie = signDelegateAuthSession({ actor: "audience", provider: "logto", version: 1,
    issuedAt, expiresAt: issuedAt + 1200, issuer: "https://synthetic.invalid", subject: audienceId,
    audienceId, audienceIdentityId: audience.id }, secret);
  const principal = await resolvePublicAudiencePrincipal({ audienceId, verifiedAuthSession: verifyDelegateAuthSession(cookie, secret) });
  expect(principal).toMatchObject({ mode: "authenticated", sourceIdentityLinkId: context.sourceIdentityLinkId });
  const actor = { representativeId: rep.id, identityId: principal.audienceIdentityId,
    linkId: context.sourceIdentityLinkId, thread: buildWebConversationThreadId(audienceId) };
  // A valid paid balance makes an accidental reservation observable.
  await prisma.representative.update({ where: { id: rep.id }, data: { accessMode: "CREDITS_ONLY" } });
  const credit = await prisma.serviceEntitlementAccount.create({ data: {
    audienceIdentityId: audience.id, representativeId: rep.id,
    productCode: AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE, grantedUnits: 1, remainingUnits: 1,
  } });
  return { actor, conversationId: context.conversationId, credit, checkMode };
}
