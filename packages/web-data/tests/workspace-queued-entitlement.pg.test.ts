import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  acceptInboundConversationMessage, assignConversationOperator, controlPublicAudienceTask,
  editConversationMessage, redactConversationMessage,
} from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { purchaseAgentTokens } from "../src/agent-wallet-token-purchase";
import {
  AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE, grantServiceEntitlement, reserveConversationEntitlement,
} from "../src/service-entitlements";
import { buildWebConversationThreadId } from "../src/web-audience";
import { confirmInstructions, previewInstructions } from "../src/workspace/activation";
import { edit, newChat, setup } from "./workspace-activation-fixture";

// No worker runs against this isolated database. A job that has already claimed
// dispatch authority needs separate receipt checks in the joint c016 suite.
const postgres = describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1");
postgres.each(["pass", "wallet"] as const)("queued message before dispatch (%s)", funding => {
  it.each(["redact", "cancel", "takeover", "dispatch uncertainty"] as const)(
    "keeps the reservation and instruction identity correct on edit and %s",
    async stop => {
      const target = await setup("[开]\n# Tone\nFirst");
      const inbound = await newChat(target);
      const { conversationId, representativeSlug } = inbound;
      const audienceId = randomUUID();
      const wallet = funding === "wallet";
      const identity = await prisma.audienceIdentity.create({
        data: { audienceKey: "web:" + audienceId, status: "REGISTERED" },
      });
      const thread = await prisma.conversation.update({
        where: { id: conversationId }, data: { audienceIdentityId: identity.id, sourceChannel: "web",
          channelThreadId: buildWebConversationThreadId(audienceId) },
      });
      const externalUserId = randomUUID();
      const { representativeId } = target;
      await prisma.contact.update({ where: { id: thread.contactId }, data: { audienceIdentityId: identity.id, externalUserId } });
      const account = { representativeId, audienceIdentityId: identity.id,
        productCode: wallet ? AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE : "plan:pass" };
      if (wallet) {
        await prisma.owner.update({ where: { id: target.ownerId }, data: { creatorVerificationStatus: "VERIFIED" } });
        await prisma.representative.update({ where: { id: representativeId },
          data: { accessMode: "CREDITS_ONLY", claimStatus: "CLAIMED" } });
        await prisma.userWallet.create({ data: { audienceIdentityId: identity.id, externalUserId, currency: "CNY", cashBalanceCents: 1 } });
        await prisma.agentWallet.create({ data: { representativeId, currency: "CNY", tokenUnitPriceCents: 1, creatorRevenueShareBps: 2000 } });
        await purchaseAgentTokens({ externalUserId, representativeId, amountCents: 1, idempotencyKey: randomUUID() });
      } else {
        await grantServiceEntitlement({ ...account, operationKey: randomUUID(), units: 1 });
      }
      const { message, run } = await acceptInboundConversationMessage({ ...inbound,
        ...(wallet ? { walletBilling: { externalUserId, representativeId, tokenAmount: 1, freeReplyLimit: 0, idempotencyKey: randomUUID() } } : {}),
      });
      if (!run?.workspaceSnapshotId) throw new Error("Expected queued workspace snapshot");
      expect(run.status).toBe("QUEUED");
      if (!wallet) {
        expect(await reserveConversationEntitlement({ ...account, generationRunId: run.id, productCodes: [account.productCode] })).toBeTruthy();
      }
      const charges = () => prisma.agentUsageCharge.findMany({ where: { representativeId } });
      const before = await charges();
      if (wallet) expect(before).toMatchObject([{ generationRunId: run.id, status: "RESERVED" }]);
      else expect(before).toHaveLength(0);

      await edit(target, "representative", "[开]\n# Tone\nSecond");
      const plan = await prisma.$transaction(tx => previewInstructions(tx, target, { mode: "personal" }));
      const changed = await prisma.$transaction(tx => confirmInstructions(tx, target, {
        previewId: plan.previewId!, operationId: randomUUID(),
      }));
      expect(changed.snapshotId).toBeTruthy();
      expect(changed.snapshotId).not.toBe(run.workspaceSnapshotId);
      const source = { representativeSlug, conversationId, messageId: message.id };
      const revise = () => editConversationMessage({ ...source, text: "Revised", editedBy: identity.id });
      if (stop === "dispatch uncertainty") {
        await prisma.generationRun.update({ where: { id: run.id }, data: { status: "PROCESSING" } });
        const session = await prisma.computeSession.create({ data: {
          representativeId, representativeVersionId: run.representativeVersionId, conversationId,
          contactId: thread.contactId, generationRunId: run.id, requestedBy: "AUDIENCE",
          baseImage: "test-only", leaseTokenHash: randomUUID(), subagentId: "compute-agent",
        } });
        const execution = await prisma.toolExecution.create({ data: {
          id: "py_" + randomUUID(), sessionId: session.id, capability: "EXEC", status: "RUNNING",
          requestedCommand: "isolated_python", startedAt: new Date(), transportOutcome: "outcome_unknown",
        } });
        await expect(revise()).rejects.toMatchObject({ statusCode: 409, message: "generation_already_claimed" });
        expect(await prisma.toolExecution.findUnique({ where: { id: execution.id } })).toEqual(execution);
        expect(await prisma.generationRun.findMany({ where: { inputMessageId: message.id } }))
          .toMatchObject([{ id: run.id, status: "PROCESSING", workspaceSnapshotId: run.workspaceSnapshotId }]);
        expect(await prisma.serviceEntitlementAccount.findFirstOrThrow({ where: account }))
          .toMatchObject({ reservedUnits: 1, remainingUnits: 0 });
        expect(await prisma.serviceEntitlementLedgerEntry.findMany({ where: { generationRunId: run.id } }))
          .toMatchObject([{ kind: "RESERVE" }]);
        expect(await charges()).toEqual(before);
        return;
      }
      expect((await revise()).action).toBe("replace_queued_run");
      expect((await revise()).action).toBe("update_only");
      const runs = () => prisma.generationRun.findMany({ where: { inputMessageId: message.id } });
      const pair = await runs();
      expect(pair).toHaveLength(2);
      const next = pair.find(item => item.id !== run.id)!;
      expect(pair.find(item => item.id === run.id)?.status).toBe("CANCELED");
      expect(next).toMatchObject({ status: "QUEUED", workspaceSnapshotId: run.workspaceSnapshotId });
      const balance = () => prisma.serviceEntitlementAccount.findFirstOrThrow({ where: account });
      const ledger = async (generationRunId: string) => (await prisma.serviceEntitlementLedgerEntry.findMany({
        where: { generationRunId }, select: { kind: true },
      })).map(row => row.kind).sort();
      expect(await balance()).toMatchObject({ grantedUnits: 1, remainingUnits: 0, reservedUnits: 1 });
      if (wallet) {
        expect(await charges()).toMatchObject([{ id: before[0]!.id, status: "RESERVED", generationRunId: next.id }]);
      } else {
        expect(await ledger(run.id)).toEqual(["RELEASE", "RESERVE"]);
        expect(await ledger(next.id)).toEqual(["RESERVE"]);
      }

      if (stop === "redact") {
        await redactConversationMessage(source);
      } else if (stop === "cancel") {
        const cancel = () => controlPublicAudienceTask({ kind: "cancel", runId: next.id, representativeSlug,
          audienceIdentityId: identity.id, audienceId });
        expect((await cancel()).outcome).toBe("cancel_requested");
        expect((await cancel()).outcome).toBe("unchanged");
      } else {
        await assignConversationOperator({ conversationId, representativeSlug, operatorId: target.ownerId, operatorName: "Owner" });
      }
      const stopped = await runs();
      expect(stopped).toHaveLength(2);
      for (const job of stopped) {
        const status = stop === "takeover" && job.id === next.id ? "WAITING_HUMAN" : "CANCELED";
        expect(job).toMatchObject({ status, outputMessageId: null, workspaceSnapshotId: run.workspaceSnapshotId });
        if (!wallet) expect(await ledger(job.id)).toEqual(["RELEASE", "RESERVE"]);
        const events = await prisma.outboxEvent.findMany({ where: { aggregateType: "generation_run", aggregateId: job.id } });
        expect(events).toMatchObject([{ status: "PROCESSED", attemptCount: 0 }]);
      }
      const final = await balance();
      expect(final).toMatchObject({ grantedUnits: 1, remainingUnits: 1, reservedUnits: 0 });
      if (wallet) {
        const charge = before[0]!;
        expect(await charges()).toMatchObject([{ id: charge.id, status: "RELEASED", generationRunId: next.id,
          settledTokenAmount: 0, releasedTokenAmount: 1 }]);
        expect(await prisma.userAgentWallet.findUniqueOrThrow({ where: { id: charge.userAgentWalletId! } }))
          .toMatchObject({ availableTokenAmount: 1, reservedTokenAmount: 0, totalConsumedTokenAmount: 0 });
        const transfers = await prisma.walletTransaction.findMany({
          where: { sourceType: "AgentUsageEntitlementTransfer", sourceId: charge.id },
        });
        expect(transfers).toMatchObject([{ metadata: { fromGenerationRunId: run.id, toGenerationRunId: next.id } }]);
        const terminal = await prisma.walletTransaction.findMany({
          where: { sourceType: "AgentUsageCharge", sourceId: charge.id, eventType: { in: ["USAGE_SETTLEMENT", "USAGE_RELEASE"] } },
        });
        expect(terminal).toMatchObject([{ eventType: "USAGE_RELEASE" }]);
        const entries = await prisma.serviceEntitlementLedgerEntry.findMany({ where: { entitlementAccountId: final.id } });
        expect(entries.map(row => row.kind).sort()).toEqual(["GRANT", "RELEASE", "RESERVE"]);
      }
    },
  );
});
