import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import {
  acceptInboundConversationMessage, assignConversationOperator, controlPublicAudienceTask, setConversationResolution,
  claimNextGenerationWorkItem, getPublicGenerationRunSnapshot, getPublicConversationHistory,
  GenerationWorkLeaseLostError, markGenerationDeliveryComplete, pinGenerationAgentVariant, prepareGenerationMessageChannelDelivery,
} from "../src/conversation-platform";
import { createMockRechargeOrder, completeMockRechargeAndPurchaseAgentTokens } from "../src/agent-wallet-recharge";
import { reserveConversationWalletUsage } from "../src/agent-wallet-usage-charge";
import { AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE } from "../src/service-entitlements";
import { finalizeComputeApprovalConversation } from "../src/compute-conversation-results";
import { buildWebAudienceKey, buildWebConversationThreadId, resolveWebAudienceContact, resolveWebAudienceConversation } from "../src/web-audience";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { resolvePublicAudiencePrincipal } from "../src/public-audience-principal";
import { createRepresentative, getRepresentativeRuntimeAuthoritySnapshot, getRepresentativeRuntimeSetupSnapshot, updateRepresentativeSetup } from "../src/representative-setup";
import { v2ApprovalAccess } from "../src/v2-approval-access";
import { publishWorkbenchRelease } from "./workbench-release-fixture";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { getTechnicalApprovals } from "../src/technical-approvals";
import { getPublicConversationArtifactDownload } from "../src/public-compute-artifacts";
import { resolveRepresentativeComputeApproval } from "../src/compute";
import { buildAgentCapabilities } from "../../../apps/conversation-worker/src/agent-capabilities";
import { deliverGenerationOutput } from "../../../apps/conversation-worker/src/generation-delivery";
import { computeBrokerConfig } from "../../../apps/compute-broker/src/config";
import { prisma as brokerDb } from "../../../apps/compute-broker/src/prisma";
import { createComputeSession } from "../../../apps/compute-broker/src/sessions";
import { getCodeExecutionPreflight } from "../../../apps/compute-broker/src/policy";
import { executeTool, processNextApprovedExecution, resolveApproval } from "../../../apps/compute-broker/src/executions";
import * as leases from "../../../apps/compute-broker/src/sandbox-leases";
import type { SandboxProvider } from "../../../apps/compute-broker/src/sandbox-provider";

const enabled = process.env.DELEGATE_LOCAL_DOCKER_APPROVAL_E2E === "1";
const postgresEnabled = process.env.DELEGATE_V2_APPROVAL_POSTGRES_E2E === "1";
if (postgresEnabled) {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || !db.pathname.endsWith("_test"))
    throw new Error("C018 approval tests require a disposable local PostgreSQL test database");
}
const image = process.env.DELEGATE_LOCAL_PYTHON_TEST_IMAGE;
if (enabled) {
  const db = new URL(process.env.DATABASE_URL ?? "");
  const store = new URL(process.env.ARTIFACT_STORE_ENDPOINT ?? "");
  if (!image || !/^[a-z0-9_.:/-]+$/.test(image) || !db.pathname.endsWith("_test")
    || db.hostname !== "127.0.0.1" || store.hostname !== "127.0.0.1" || !process.env.ARTIFACT_STORE_BUCKET?.startsWith("qa-"))
    throw new Error("isolated services and preloaded image required");
}
const source = "print(sum([104, 218, 690]))";
const prompt = "请在隔离环境中用 Python 计算 104、218 和 690 的和，并把结果保存到 result.txt。";
const configBefore = { ...computeBrokerConfig.tencent };
const dispatch = vi.fn<NonNullable<SandboxProvider["executeIsolatedPython"]>>(async input => {
  expect(input.request.source).toBe(source);
  expect(input.inputs).toHaveLength(0);
  await input.beforeDispatch("/tmp/local-test");
  const result = await promisify(execFile)("docker", [
    "run", "--pull=never", "--rm", "--network=none", "--read-only", "--user=65534:65534", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--memory=96m", "--cpus=0.5", "--pids-limit=16",
    "--entrypoint=/usr/local/bin/python3", image!, "-I", "-S", "-c", source,
  ], { timeout: 30000, signal: input.signal });
  return { profile: "delegate.aio.single-python.v1", termination: "exit", exitCode: 0, cleanupConfirmed: true, ...result };
});

// Only the remote provider transport is substituted. Run a fixed calculation in an
// isolated Docker container, then use the application's real artifact writer/reader.
const bridge = createServer(async (incoming, outgoing) => {
  try {
    if (incoming.headers.authorization !== `Bearer ${process.env.COMPUTE_BROKER_INTERNAL_TOKEN}`) { outgoing.writeHead(403).end(); return; }
    const segments = (incoming.url ?? "").split("/").filter(Boolean);
    const chunks = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const response = segments.at(-1) === "sessions" ? await createComputeSession(body)
      : segments.at(-1) === "features" ? { rejectApprovalWait: 1, v2Approval: 1, pythonConfigured: true }
      : segments.at(-1) === "code-preflight" ? await getCodeExecutionPreflight(segments.at(-2)!)
      : segments.at(-1) === "executions" ? await executeTool(segments.at(-2)!, body)
      : segments.at(-1) === "resolve" ? await resolveApproval(segments.at(-2)!, body) : null;
    outgoing.writeHead(response ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(response));
  } catch (e) {
    if (!(e instanceof Error && e.message === "approval_request_already_resolved")) console.error("approval integration failed");
    outgoing.writeHead(500).end();
  }
});

function useBrokerBridge(executeIsolatedPython: NonNullable<SandboxProvider["executeIsolatedPython"]>) {
  beforeAll(async () => {
    vi.stubEnv("DELEGATE_V2_APPROVAL_WAIT", "true");
    vi.stubEnv("DELEGATE_ACCOUNT_SESSION_MODE", "legacy");
    Object.assign(computeBrokerConfig.tencent, { apiKey: "synthetic", domain: "synthetic.invalid", allInOneTool: "test-adapter" });
    const provider: SandboxProvider = {
      kind: "tencent", start: async input => ({ id: input.sandboxLeaseId, provider: "tencent", providerSandboxId: "test-" + input.sandboxLeaseId,
        runnerType: "docker", leaseId: input.sandboxLeaseId, containerId: null, containerName: null, sessionRoot: "/home/user/workspace" }),
      execute: async () => { throw new Error("unavailable"); }, executeIsolatedPython, delete: vi.fn(), stop: vi.fn(),
    };
    vi.spyOn(leases, "createConfiguredProviderRegistry").mockReturnValue({ create: async () => provider, configured: () => true, resolveLegacyProvider: () => "tencent" } as never);
    await new Promise<void>(resolve => bridge.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("COMPUTE_BROKER_URL", `http://127.0.0.1:${(bridge.address() as { port: number }).port}`);
  });
  afterAll(async () => {
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.assign(computeBrokerConfig.tencent, configBefore);
    await Promise.all([prisma.$disconnect(), brokerDb.$disconnect()]);
  });
}

(enabled ? describe : describe.skip)("V2 approval / real PostgreSQL, local object store and Docker, simulated cloud transport", () => {
  useBrokerBridge(dispatch);
  it("recovers from durable state, authorizes once, delivers one verified file only to the original visitor", async () => {
    const f = await fixture();
    await expect(getTechnicalApprovals(f.slug, randomUUID())).rejects.toThrow();
    await expect(resolveApproval(f.id, { resolution: "approved", resolvedBy: randomUUID() })).rejects.toThrow("scope_changed");
    const snapshot = await getTechnicalApprovals(f.slug, f.actor);
    expect(snapshot.items).toMatchObject([{ id: f.id, status: "PENDING" }]);
    expect(JSON.stringify(snapshot)).not.toContain(source);
    // Reconnect from durable state, without the original model turn, then race two approvals and two dispatchers.
    await Promise.all([prisma.$disconnect(), brokerDb.$disconnect()]);
    const decisions = await Promise.allSettled([f.approve(), f.approve()]);
    expect(decisions.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const dispatched = await Promise.all([f.run(), f.run()]);
    expect(dispatched.filter(Boolean)).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await f.run()).toBeFalsy();
    const done = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: { include: { attachments: true } } } });
    expect(done.outputMessage?.text).toContain("执行完成");
    expect(done.outputMessage?.attachments).toMatchObject([{ fileName: "result.txt" }]);
    expect(done.status).toBe("COMPLETED");
    const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    expect(outbox.payload).toMatchObject({ deliveryOnly: true });
    await prisma.outboxEvent.update({ where: { id: outbox.id }, data: { status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60000) } });
    await deliverGenerationOutput({ config: {} as never, item: { runId: f.runId, conversationId: done.conversationId, outboxId: outbox.id,
      leaseAttempt: 1, channel: "web", userText: prompt, deliveryOnly: true, outputMessageId: done.outputMessageId } as never,
      outputMessageId: done.outputMessageId!, text: done.outputMessage!.text! });
    expect(await prisma.message.findUnique({ where: { id: done.outputMessageId! } })).toMatchObject({ deliveryStatus: "SENT" });
    const download = (audienceIdentityId: string) => getPublicConversationArtifactDownload({
      representativeSlug: f.slug, artifactId: done.outputMessage!.attachments[0]!.objectKey!, audienceIdentityId,
    });
    expect(await download(randomUUID())).toBeNull();
    expect((await download(f.audienceId))?.buffer.toString()).toBe("1012\n");
    const audit = await prisma.eventAudit.findMany({ where: { representativeId: f.repId } });
    expect(audit.map(row => row.type)).toEqual(expect.arrayContaining(["APPROVAL_REQUESTED", "APPROVAL_RESOLVED"]));
  }, 60000);
  it.each(["episode", "stop"])("gates unsent real output by original task and authority after %s", async cause => {
    const f = await fixture("paid");
    await f.approve();
    await f.run();
    const artifact = await prisma.artifact.findFirstOrThrow({ where: { toolExecutionId: f.executionId, kind: "FILE" } });
    const scope = { representativeSlug: f.slug, audienceIdentityId: f.audienceId, audienceId: f.audienceKey };
    const download = () => getPublicConversationArtifactDownload({ ...scope, artifactId: artifact.id });
    const status = (runId?: string) => controlPublicAudienceTask({ ...scope, kind: "status", ...(runId ? { runId } : {}) });
    expect(await download()).toBeNull();
    if (cause === "episode") {
      await setConversationResolution({ representativeSlug: f.slug, conversationId: f.conversationId, operatorId: f.actor, resolved: true });
    } else {
      await controlPublicAudienceTask({ ...scope, kind: "cancel", runId: f.runId });
    }
    expect(await status()).not.toHaveProperty("attachments");
    const detail = await status(f.runId);
    if (cause === "episode") {
      expect(detail).toMatchObject({ attachments: [{ id: artifact.id,
        url: "/reps/" + f.slug + "/chat/artifacts/" + artifact.id + "/download" }] });
      expect((await download())?.buffer.toString()).toBe("1012\n");
      await prisma.identityLink.updateMany({ where: { audienceIdentityId: f.audienceId }, data: { revokedAt: new Date() } });
    }
    expect(await status(f.runId)).not.toHaveProperty("attachments");
    expect(await download()).toBeNull();
    expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } }))
      .toMatchObject({ status: "RELEASED", releasedTokenAmount: 40 });
    expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: f.conversationId, contentType: "TOOL_RESULT", deliveryStatus: "SENT" } })).toBe(0);
  }, 60000);
  it.each(["reject", "cancel", "expired", "tamper", "revoked", "unknown"])("stops safely on %s", async scenario => {
    const f = await fixture();
    if (scenario === "reject") await resolveApproval(f.id, { resolution: "rejected", resolvedBy: f.actor });
    if (scenario === "cancel") {
      const result = await controlPublicAudienceTask({ representativeSlug: f.slug, audienceIdentityId: f.audienceId,
        audienceId: f.audienceKey, runId: f.runId, kind: "cancel" });
      expect(result.outcome).toBe("cancel_requested");
      expect(await prisma.generationRun.findUnique({ where: { id: f.runId } })).toMatchObject({ status: "CANCELED" });
    }
    if (scenario === "expired") {
      await prisma.approvalRequest.update({ where: { id: f.id }, data: { expiresAt: new Date(0) } });
      const history = await getTechnicalApprovals(f.slug, f.actor);
      expect(history.items).toMatchObject([{ id: f.id, status: "EXPIRED" }]);
    }
    if (scenario === "tamper") await prisma.toolExecution.update({ where: { id: f.executionId }, data: { requestPayload: "{}" } });
    // Freeze the action first, then change authority or lose the transport receipt.
    if (scenario === "revoked" || scenario === "unknown") {
      await f.approve();
      if (scenario === "revoked") await prisma.representative.update({ where: { id: f.repId }, data: { computeEnabled: false } });
      else dispatch.mockImplementationOnce(async input => { await input.beforeDispatch("/tmp/local-test"); throw new Error("lost"); });
      await f.run();
      const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: true } });
      expect(run.outputMessage?.text).toContain(scenario === "unknown" ? "尚未确认" : "失败");
    }
    await expect(resolveApproval(f.id, { resolution: "approved", resolvedBy: f.actor })).rejects.toThrow();
    expect(await f.run()).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(scenario === "unknown" ? 1 : 0);
    expect(await prisma.artifact.count({ where: { representativeId: f.repId } })).toBe(0);
  }, 30000);
});

type Scenario = "anonymous" | "legacy" | "registered" | "paid" | "trial";
type EligibleScenario = Exclude<Scenario, "anonymous" | "legacy">;

async function requestApproval(scenario: Scenario, auth: "signed" | "missing" | "expired" | "session" = "signed") {
  vi.clearAllMocks();
  const execMode = "ASK", writeMode = "ASK";
  const owner = await prisma.owner.create({ data: { displayName: "Synthetic Python owner" } });
  const rep = await prisma.representative.create({ data: { ownerId: owner.id, ...(scenario !== "legacy"
    ? { id: `onboarding-${randomUUID()}`, slug: String(randomInt(1000000, 10000000)), claimStatus: "CLAIMED" as const }
    : { slug: `isolated-python-${randomUUID()}` }), displayName: "Synthetic", roleSummary: "Test", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "Test", allowedSkills: [], actionGate: {}, computeEnabled: true, computeDefaultPolicyMode: "ALLOW", computeNetworkMode: "FULL", computeFilesystemMode: "EPHEMERAL_FULL", computeAutoApproveTokenLimit: 10000 } });
  await prisma.capabilityPolicyProfile.create({ data: { representativeId: rep.id, name: "Synthetic", isDefault: true, defaultDecision: "ALLOW", networkMode: "FULL", filesystemMode: "EPHEMERAL_FULL", rules: { create: [{ id: `${rep.id}_exec_owner_mode`, capability: "EXEC", decision: execMode }, { id: `${rep.id}_write_owner_mode`, capability: "WRITE", decision: writeMode }] } } });
  const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1, snapshot: { compute: { enabled: true, defaultPolicyMode: "allow", baseImage: rep.computeBaseImage, maxSessionMinutes: 15, autoApproveTokenLimit: 10000, artifactRetentionDays: 14, networkMode: "full", networkAllowlist: [], filesystemMode: "ephemeral_full", capabilityModes: { exec: execMode.toLowerCase(), read: "allow", write: writeMode.toLowerCase(), process: "allow", browser: "allow", mcp: "allow" } } } } });
  await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
  const subject = randomUUID(), issuer = "https://synthetic.invalid";
  const audience = await prisma.audienceIdentity.create({ data: { audienceKey: randomUUID(),
    status: scenario === "anonymous" ? "ANONYMOUS" : "REGISTERED",
    ...(scenario !== "anonymous" ? { account: { create: { authIdentities: { create: {
      provider: "LOGTO", issuer, subject,
      verifiedAt: new Date(), lastAuthenticatedAt: new Date(),
    } } } } } : {}), } });
  const link = scenario === "anonymous" || auth === "missing" ? undefined : await prisma.identityLink.create({ data: {
    audienceIdentityId: audience.id, provider: "LOGTO", issuer, providerSubject: subject,
    verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED",
  } });
  const expiresAt = Math.floor(Date.now() / 1000) + (auth === "expired" ? -1 : 1800);
  const appSession = auth === "session" ? await prisma.appSession.create({ data: {
    accountId: audience.accountId!, authIdentityId: (await prisma.authIdentity.findFirstOrThrow({ where: { subject } })).id,
    application: "PUBLIC_REPRESENTATIVES", publicAudienceId: audience.audienceKey,
    tokenHash: randomBytes(32), idleExpiresAt: new Date(expiresAt * 1000), absoluteExpiresAt: new Date(expiresAt * 1000),
  } }) : null;
  const contact = await prisma.contact.create({ data: { representativeId: rep.id, audienceIdentityId: audience.id, sourceChannel: "web",
    ...(scenario === "paid" || scenario === "trial" ? { externalUserId: audience.audienceKey } : {}) } });
  const conversation = await prisma.conversation.create({ data: { representativeId: rep.id, contactId: contact.id,
    audienceIdentityId: audience.id, channelThreadId: buildWebConversationThreadId(audience.audienceKey),
    channel: "PRIVATE_CHAT", sourceChannel: "web", freeRepliesUsed: scenario === "trial" ? 3 : 0 } });
  const web = await prisma.representativeChannelBinding.create({ data: { representativeId: rep.id, kind: "WEB", healthStatus: "HEALTHY" } });
  await prisma.conversationChannelBinding.create({ data: { conversationId: conversation.id, representativeBindingId: web.id, kind: "WEB", externalConversationId: "web:" + conversation.id } });
  const episode = await prisma.conversationEpisode.create({ data: { conversationId: conversation.id, sequence: 1, representativeVersionId: version.id } });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { activeEpisodeId: episode.id } });
  const episodeBinding = { episodeId: episode.id };
  const message = await prisma.message.create({ data: { conversationId: conversation.id, ...episodeBinding, senderType: "AUDIENCE", senderId: audience.audienceKey, sourceIdentityLinkId: link?.id ?? null, text: prompt } });
  const run = await prisma.generationRun.create({ data: { conversationId: conversation.id, ...episodeBinding, inputMessageId: message.id, representativeVersionId: version.id, idempotencyKey: randomUUID(), status: "PROCESSING", contextSnapshot: { agentVariant: "v2", piActionIdentityVersion: 1,
    ...(scenario !== "anonymous" ? { v2ApprovalAuth: { expiresAt, ...(appSession ? { appSessionId: appSession.id } : {}) } } : {}),
  }, runtimePolicySnapshot: { billingMode: "free" } } });
  if (scenario === "paid") {
    const externalUserId = audience.audienceKey;
    const representativeId = rep.id;
    await prisma.agentWallet.create({ data: { representativeId, currency: "CNY", tokenUnitPriceCents: 10, creatorRevenueShareBps: 2000 } });
    const order = await createMockRechargeOrder({
      externalUserId, audienceIdentityId: audience.id, representativeId, productCode: AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE,
      amountCents: 1000, currency: "CNY", idempotencyKey: randomUUID(),
    });
    await completeMockRechargeAndPurchaseAgentTokens({
      rechargeOrderId: order.id, externalUserId, representativeId, amountCents: 1000,
      providerEventId: randomUUID(), purchaseIdempotencyKey: randomUUID(),
    });
    const { usageCharge } = await reserveConversationWalletUsage({
      externalUserId, audienceIdentityId: audience.id, representativeId, conversationId: conversation.id,
      generationRunId: run.id, tokenAmount: 40, idempotencyKey: randomUUID(),
    });
    await prisma.generationRun.update({ where: { id: run.id }, data: { runtimePolicySnapshot: {
      billingMode: "service_credit", walletReservation: { usageChargeId: usageCharge.id, tokenAmount: 40 },
    } } });
  }
  const outbox = await prisma.outboxEvent.create({ data: { aggregateType: "generation_run", aggregateId: run.id, eventType: "generation.requested", payload: {}, status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 300000), idempotencyKey: randomUUID() } });
  const compute = { enabled: true, baseImage: rep.computeBaseImage, capabilityModes: { exec: "ask", write: "ask" } };
  const { id, result } = await requestPython({ rep, version, conversation, contact, audience, run, outbox,
    setup: { id: rep.id, compute, skillPacks: [] } as never, authority: { representativeVersionId: version.id, mcpBindings: [], compute } as never });
  return { id, result, run, outbox, rep, owner, audience, conversation, episode, appSession };
}

async function requestPython({ rep, version, conversation, contact, audience, run, outbox, setup, authority }: {
  rep: { id: string; slug: string }; version: { id: string }; conversation: { id: string }; contact: { id: string };
  audience: { id: string }; run: { id: string }; outbox: { id: string };
} & Pick<Parameters<typeof buildAgentCapabilities>[0], "setup" | "authority">) {
  await createAgentContextAuthorization({ runId: run.id, outboxId: outbox.id, leaseAttempt: 1, representativeId: rep.id,
    representativeVersionId: version.id, conversationId: conversation.id, contactId: contact.id, audienceIdentityId: audience.id,
    sourceChannel: "web", userText: prompt, history: [], restoring: false });
  let id = "";
  const adapters = buildAgentCapabilities({
    config: {} as never, v2Approval: true,
    item: { representativeSlug: rep.slug, representativeVersionId: version.id, runId: run.id, conversationId: conversation.id, contactId: contact.id,
      audienceIdentityId: audience.id, channel: "web", userText: prompt, inputAttachments: [] } as never,
    setup, authority,
    leaseGuard: { confirmOwned: async () => undefined } as never, workLease: { outboxId: outbox.id, leaseAttempt: 1 },
    computeAttachments: [], onMemoryUse: () => undefined, onPendingApproval: approvalId => { id = approvalId; },
  });
  const result = await adapters.sandbox!.execute({ language: "python", code: source, attachmentIds: [],
    expectedOutputs: ["result.txt"], timeoutMs: 5000, signal: new AbortController().signal,
    context: { traceId: "test", runId: run.id, sessionId: conversation.id, timezone: "Asia/Shanghai", attachments: [],
      logicalAction: { version: 1, ordinal: 1 }, idempotencyKey: randomUUID() } });
  return { id, result };
}

async function fixture(scenario: EligibleScenario = "registered", provider = dispatch) {
  const { id, result, run, outbox, rep, owner, audience, conversation, episode } = await requestApproval(scenario);
  expect(result.status).toBe("pending_approval");
  expect(provider).not.toHaveBeenCalled();
  const persisted = await prisma.approvalRequest.findUniqueOrThrow({ where: { id } });
  expect(await prisma.generationRun.findUnique({ where: { id: run.id } })).toMatchObject({ status: "WAITING_APPROVAL" });
  expect(await prisma.outboxEvent.findUnique({ where: { id: outbox.id } })).toMatchObject({ status: "PROCESSED" });
  return { id, repId: rep.id, slug: rep.slug, actor: owner.id, audienceKey: audience.audienceKey, audienceId: audience.id,
    conversationId: conversation.id, episodeId: episode.id,
    runId: run.id, executionId: persisted.toolExecutionId!, run: () => processNextApprovedExecution(id),
    approve: () => resolveRepresentativeComputeApproval({ representativeSlug: rep.slug, approvalId: id, resolvedBy: owner.id, resolution: "approved" }) };
}

type ApprovalFixture = Awaited<ReturnType<typeof fixture>>;

(postgresEnabled ? describe : describe.skip)("C018 Web V2 approval / PostgreSQL, simulated Python receipt and object storage", () => {
  const python = vi.fn<NonNullable<SandboxProvider["executeIsolatedPython"]>>();
  useBrokerBridge(python);
  beforeAll(() => {
    // Keep the real broker's artifact rows and access scope. No external bucket or sandbox is used.
    vi.spyOn(S3Client.prototype, "send").mockResolvedValue(undefined);
  });
  beforeEach(() => { python.mockReset(); });
  const pending = (scenario: EligibleScenario) => fixture(scenario, python);

  // Only enter the race after the broker has persisted the dispatch fence.
  // Re-await the operation outside the broker, which catches provider errors.
  async function beforeReceipt<T>(f: ApprovalFixture, operation: () => Promise<T>) {
    let observed: Promise<T> | undefined;
    python.mockImplementationOnce(async input => {
      await input.beforeDispatch("/tmp/local-test");
      observed = operation();
      await observed;
      return { profile: "delegate.aio.single-python.v1", termination: "exit", exitCode: 0,
        cleanupConfirmed: true, stdout: "1012\n", stderr: "" };
    });
    await f.run();
    expect(python).toHaveBeenCalledOnce();
    expect(observed).toBeDefined();
    return await observed!;
  }

  it("parks a verified Web turn from a newly created and published workbench representative", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "测试委托人" } });
    const rep = await createRepresentative({ ownerName: owner.displayName, representativeName: "测试顾问",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "测试顾问", services: "数据分析",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId: owner.id });
    const knowledgeSettings = defaultKnowledgeSettings([]);
    knowledgeSettings.channels = { publicMode: true, groupActivation: "always" };
    await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: rep.slug,
      input: { ...rep, knowledgeSettings, compute: { ...rep.compute, enabled: true, filesystemMode: "ephemeral_full",
        capabilityModes: { ...rep.compute.capabilityModes, exec: "ask", write: "ask" } } }, syncOpenViking: false });
    const previous = process.env.DELEGATE_WORKBENCH_PUBLICATION;
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    const version = await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId: owner.id, publishedBy: owner.id })
      .finally(() => vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", previous));
    const setup = await getRepresentativeRuntimeSetupSnapshot(rep.slug, version.id);
    const authority = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, version.id);
    expect(authority?.compute).toMatchObject({ enabled: true, capabilityModes: { exec: "ask", write: "ask" } });

    const audienceId = randomUUID(), issuer = "https://synthetic.invalid", subject = randomUUID();
    const audience = await prisma.audienceIdentity.create({ data: { audienceKey: buildWebAudienceKey(audienceId), status: "REGISTERED" } });
    const link = await prisma.identityLink.create({ data: { audienceIdentityId: audience.id, provider: "LOGTO", issuer,
      providerSubject: subject, verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED" } });
    const now = Math.floor(Date.now() / 1000), expiresAt = now + 1800;
    const principal = await resolvePublicAudiencePrincipal({ audienceId, verifiedAuthSession: {
      version: 1, actor: "audience", provider: "logto", issuer, subject, audienceId, audienceIdentityId: audience.id,
      issuedAt: now - 1, expiresAt,
    } });
    const contact = await resolveWebAudienceContact({ representativeId: rep.id, representativeSlug: rep.slug, audienceId });
    const conversation = await resolveWebAudienceConversation({ representativeId: rep.id, contactId: contact.id, audienceId });
    const received = await acceptInboundConversationMessage({
      representativeSlug: rep.slug, conversationId: conversation.id, text: prompt, channel: "web", clientMessageId: randomUUID(),
      senderId: principal.audienceId, sourceIdentityLinkId: principal.sourceIdentityLinkId!, v2ApprovalAuth: { expiresAt },
      walletBilling: { representativeId: rep.id, externalUserId: audienceId, freeReplyLimit: rep.contract.freeReplyLimit,
        tokenAmount: 1, idempotencyKey: randomUUID() },
    });
    expect(received.message.sourceIdentityLinkId).toBe(link.id);
    expect(received.run).toMatchObject({ inputMessageId: received.message.id, representativeVersionId: version.id,
      contextSnapshot: { v2ApprovalAuth: { expiresAt } } });
    // Claim just this message. Other scenarios may have queued their own delivery work.
    const run = await prisma.generationRun.update({ where: { id: received.run!.id, status: "QUEUED" }, data: { status: "PROCESSING" } });
    const outbox = await prisma.outboxEvent.update({ where: { idempotencyKey: `generation.requested:${run.id}`, status: "PENDING" },
      data: { status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 300000) } });
    await expect(pinGenerationAgentVariant({ runId: run.id, outboxId: outbox.id, leaseAttempt: 1 })).resolves.toBe("v2");
    const scope = { runId: run.id, representativeId: rep.id, conversationId: conversation.id, contactId: contact.id,
      versionId: version.id, audienceIdentityId: audience.id };
    await expect(v2ApprovalAccess(scope)).resolves.toBe("eligible");
    const { id, result } = await requestPython({ rep, version, conversation, contact, audience, run, outbox, setup: setup!, authority });
    expect(result.status).toBe("pending_approval");
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
      maximumApprovedEffect: { ...scope, messageId: received.message.id, episodeId: received.message.episodeId },
    });
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "WAITING_APPROVAL" });
    expect((await getTechnicalApprovals(rep.slug, owner.id)).items).toMatchObject([{ id, status: "PENDING" }]);
    expect(python).not.toHaveBeenCalled();
  });

  it.each(["missing", "expired"] as const)("does not infer login from a registered account with %s evidence", async evidence => {
    const { id, run } = await requestApproval("registered", evidence);
    expect(id).toBe("");
    expect(await prisma.approvalRequest.count({ where: { generationRunId: run.id } })).toBe(0);
    expect(python).not.toHaveBeenCalled();
  });

  it.each([["false", "false"], ["false", "true"], ["true", "false"], ["true", "true"]])(
    "gates new waits independently of publication (wait %s, publish %s)", async (wait, publication) => {
      const previous = process.env.DELEGATE_WORKBENCH_PUBLICATION;
      vi.stubEnv("DELEGATE_V2_APPROVAL_WAIT", wait);
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", publication);
      try {
        const { id, run } = await requestApproval("registered");
        expect(Boolean(id)).toBe(wait === "true");
        expect(await prisma.approvalRequest.count({ where: { generationRunId: run.id } })).toBe(wait === "true" ? 1 : 0);
        expect(python).not.toHaveBeenCalled();
      } finally {
        vi.stubEnv("DELEGATE_V2_APPROVAL_WAIT", "true");
        vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", previous);
      }
    },
  );

  it.each(["approve", "dispatch"] as const)("rechecks the original account session at %s", async stage => {
    vi.stubEnv("DELEGATE_ACCOUNT_SESSION_MODE", "enforce");
    try {
      const { id, appSession, owner } = await requestApproval("registered", "session");
      expect(id).toBeTruthy();
      const approve = () => resolveApproval(id, { resolution: "approved", resolvedBy: owner.id });
      if (stage === "dispatch") await approve();
      await prisma.appSession.update({ where: { id: appSession!.id }, data: { revokedAt: new Date(), revokedReason: "test_logout" } });
      if (stage === "approve") await expect(approve()).rejects.toThrow("scope_changed");
      await processNextApprovedExecution(id);
      expect(python).not.toHaveBeenCalled();
    } finally { vi.stubEnv("DELEGATE_ACCOUNT_SESSION_MODE", "legacy"); }
  });

  it.each(["anonymous", "legacy"] as const)("rejects new V2 approval waits for %s even with an identity ID", async scenario => {
    const { run, conversation, result, id } = await requestApproval(scenario);
    expect(python).not.toHaveBeenCalled();
    expect(await prisma.approvalRequest.count({ where: { generationRunId: run.id } })).toBe(0);
    expect(id).toBe("");
    expect(result.status).not.toBe("pending_approval");
    expect(await prisma.message.count({ where: { conversationId: conversation.id,
      content: { path: ["kind"], equals: "compute_approval_pending" } } })).toBe(0);
    expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: run.id } })).status).not.toBe("WAITING_APPROVAL");
  }, 30000);

  it.each(["normal", "takeover"] as const)("delivers a successful receipt once after dispatch (%s)", async mode => {
    const f = await pending("registered");
    await f.approve();
    await beforeReceipt(f, async () => {
      if (mode === "takeover") await assignConversationOperator({
        representativeSlug: f.slug, conversationId: f.conversationId, operatorId: f.actor, operatorName: "Owner",
      });
    });
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: true } });
    expect(run.status).toBe("COMPLETED");
    expect(run.outputMessage).toMatchObject({
      contentType: "TOOL_RESULT", episodeId: f.episodeId, conversationId: f.conversationId,
      content: { approvalId: f.id, outcome: "completed" },
    });
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    expect(event.payload).toMatchObject({ deliveryOnly: true, outputMessageId: run.outputMessageId });
    await prisma.outboxEvent.update({ where: { id: event.id }, data: {
      status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60000),
    } });
    await deliverGenerationOutput({ config: {} as never, item: {
      runId: f.runId, conversationId: f.conversationId, outboxId: event.id, leaseAttempt: 1, channel: "web",
      userText: prompt, deliveryOnly: true, outputMessageId: run.outputMessageId,
    } as never, outputMessageId: run.outputMessageId!, text: run.outputMessage!.text! });
    await finalizeComputeApprovalConversation({ approvalId: f.id, outcome: "completed" });
    expect(await f.run()).toBe(false);
    expect(python).toHaveBeenCalledOnce();
    expect(await prisma.message.findMany({ where: { conversationId: f.conversationId, contentType: "TOOL_RESULT" },
      include: { attachments: true } })).toMatchObject([{
      id: run.outputMessageId, deliveryStatus: "SENT", attachments: [{ fileName: "result.txt" }],
    }]);
    expect(await prisma.outboxEvent.count({ where: { aggregateId: f.runId, status: "PENDING" } })).toBe(0);
    if (mode === "takeover") {
      expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } }))
        .toMatchObject({ state: "HUMAN_ACTIVE", assignedOperatorId: f.actor });
      expect(await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: f.episodeId } }))
        .toMatchObject({ status: "HUMAN_ACTIVE" });
    }
  }, 30000);

  it.each(["queued", "dispatched"] as const)("releases credits only when /cancel can rule out dispatch (%s)", async stage => {
    const f = await pending("paid");
    await f.approve();
    const readCharge = () => prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId },
      include: { entitlementAccount: true } });
    const charge = await readCharge();
    expect(charge).toMatchObject({ status: "RESERVED", reservedTokenAmount: 40, entitlementAccount: { reservedUnits: 40 } });
    const cancel = async () => {
      const input = { representativeSlug: f.slug, audienceIdentityId: f.audienceId,
        audienceId: f.audienceKey, runId: f.runId, kind: "cancel" as const };
      const first = await controlPublicAudienceTask(input);
      await controlPublicAudienceTask(input);
      return { first, after: await readCharge(), releases: await prisma.serviceEntitlementLedgerEntry.count({
        where: { generationRunId: f.runId, kind: "RELEASE" },
      }) };
    };
    const { first, after, releases } = stage === "queued" ? await cancel() : await beforeReceipt(f, cancel);
    expect(first.outcome).toBe("cancel_requested");
    expect(after.entitlementAccount?.reservedUnits).toBe(stage === "queued" ? 0 : 40);
    expect(after).toMatchObject(stage === "queued"
      ? { id: charge.id, status: "RELEASED", releasedTokenAmount: 40 }
      : { id: charge.id, status: "RESERVED", releasedTokenAmount: 0 });
    expect(releases).toBe(stage === "queued" ? 1 : 0);
    await f.run();
    expect(python).toHaveBeenCalledTimes(stage === "queued" ? 0 : 1);
    expect(await prisma.outboxEvent.count({ where: { aggregateId: f.runId, status: "PENDING" } })).toBe(0);
  }, 30000);

  const cancelWeb = (f: ApprovalFixture) => controlPublicAudienceTask({
    representativeSlug: f.slug, audienceId: f.audienceKey, audienceIdentityId: f.audienceId, runId: f.runId, kind: "cancel",
  });
  const endEpisode = (f: ApprovalFixture) => setConversationResolution({
    representativeSlug: f.slug, conversationId: f.conversationId, operatorId: f.actor, resolved: true,
  });
  const takeover = (f: ApprovalFixture) => assignConversationOperator({
    representativeSlug: f.slug, conversationId: f.conversationId, operatorId: f.actor, operatorName: "Owner",
  });
  const checkNoDelivery = async (f: ApprovalFixture) => {
    expect(await prisma.message.count({ where: { conversationId: f.conversationId,
      contentType: "TOOL_RESULT", deliveryStatus: { in: ["SENT", "QUEUED", "PROCESSING"] } } })).toBe(0);
    expect(await prisma.outboxEvent.count({ where: { aggregateId: f.runId, status: { in: ["PENDING", "PROCESSING"] } } })).toBe(0);
  };

  it("keeps approval and paid reservation through takeover before approval", async () => {
    const f = await pending("paid");
    await takeover(f);
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ status: "PENDING" });
    expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "RESERVED" });
    await f.approve();
    await beforeReceipt(f, async () => {});
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ status: "COMPLETED" });
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).toMatchObject({ state: "HUMAN_ACTIVE" });
  }, 30000);

  it.each(["pending", "queued", "dispatched"])("closes only the old episode work (%s)", async stage => {
    const f = await pending("paid");
    if (stage !== "pending") await f.approve();
    if (stage === "dispatched") {
      await beforeReceipt(f, async () => {
        await endEpisode(f);
        expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "RESERVED" });
      });
    } else {
      await endEpisode(f);
      const next = await acceptInboundConversationMessage({
        representativeSlug: f.slug, conversationId: f.conversationId, text: "另开新问题。",
        channel: "web", clientMessageId: randomUUID(),
      });
      expect(next.message.episodeId).not.toBe(f.episodeId);
      await expect(f.approve()).rejects.toThrow();
      expect(await f.run()).toBe(false);
      expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } }))
        .toMatchObject({ activeEpisodeId: next.message.episodeId, state: "AI_QUEUED" });
    }
    expect(python).toHaveBeenCalledTimes(stage === "dispatched" ? 1 : 0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: f.id } })).status).not.toBe("PENDING");
    expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: f.executionId } })).toMatchObject({
      status: stage === "dispatched" ? "SUCCEEDED" : "CANCELED",
    });
    expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "RELEASED" });
    expect(await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: f.episodeId } })).toMatchObject({ status: "RESOLVED" });
    await checkNoDelivery(f);
  }, 30000);

  it.each(["queued", "prepared", "owner prepared"])("stops unsent Web output once (%s)", async stage => {
    const f = await pending("paid");
    await f.approve();
    await beforeReceipt(f, async () => {});
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } });
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    const delivery = { conversationId: f.conversationId, runId: f.runId, outboxId: event.id, leaseAttempt: 1, outputMessageId: run.outputMessageId! };
    const scope = { representativeSlug: f.slug, audienceId: f.audienceKey, audienceIdentityId: f.audienceId, runId: f.runId };
    const hidden = async () => {
      const snapshot = await getPublicGenerationRunSnapshot(scope);
      expect(snapshot).toBeTruthy();
      expect(snapshot?.message).toBeUndefined();
      expect(JSON.stringify(await getPublicConversationHistory(scope))).not.toContain(run.outputMessageId!);
    };
    await hidden();
    if (stage !== "queued") {
      await prisma.outboxEvent.update({ where: { id: event.id }, data: { status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60000) } });
      const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
      await hidden();
      if (stage === "owner prepared") {
        const { stopTechnicalApproval } = await import("../src/technical-approvals");
        await expect(stopTechnicalApproval({ ownerId: f.actor, representativeSlug: f.slug, approvalId: f.id }))
          .resolves.toMatchObject({ outcome: "stop_requested" });
      } else expect((await cancelWeb(f)).outcome).toBe("cancel_requested");
      expect(await prisma.messageDeliveryAttempt.findFirstOrThrow({ where: { messageId: run.outputMessageId! } }))
        .toMatchObject({ status: "CANCELED", attemptPhase: "CANCELED_BEFORE_START", leaseToken: null, leaseExpiresAt: null });
      await expect(markGenerationDeliveryComplete({ ...delivery, deliveryAdmission })).rejects.toThrow();
    } else {
      expect((await cancelWeb(f)).outcome).toBe("cancel_requested");
    }
    await hidden();
    await cancelWeb(f);
    await finalizeComputeApprovalConversation({ approvalId: f.id, outcome: "completed" });
    expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    await checkNoDelivery(f);
  }, 30000);

  it.each(["stop", "revocation"])("retains the original charge on an unknown receipt and reconciles a late terminal receipt once (%s)", async reason => {
    const f = await pending("paid");
    await f.approve();
    python.mockImplementationOnce(async input => {
      await input.beforeDispatch("/tmp/local-test");
      if (reason === "stop") await cancelWeb(f);
      else await prisma.identityLink.updateMany({ where: { audienceIdentityId: f.audienceId }, data: { revokedAt: new Date() } });
      throw new Error("transport lost");
    });
    await f.run();
    expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "RESERVED" });
    if (reason === "revocation") {
      expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).errorCode).toBe("v2_delivery_revoked");
      await prisma.identityLink.updateMany({ where: { audienceIdentityId: f.audienceId }, data: { revokedAt: null } });
    }
    expect(await f.run()).toBe(false);
    await prisma.toolExecution.update({ where: { id: f.executionId }, data: {
      status: "FAILED", transportOutcome: "response_received", semanticOutcome: "failed",
    } });
    for (let i = 0; i < 2; i++) await finalizeComputeApprovalConversation({ approvalId: f.id, outcome: "failed" });
    expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    expect(python).toHaveBeenCalledOnce();
    await checkNoDelivery(f);
  }, 30000);

  it("allows only the original Owner to stop an approved operation by id", async () => {
    const f = await pending("paid");
    await f.approve();
    const input = { ownerId: f.actor, representativeSlug: f.slug, approvalId: f.id };
    const { stopTechnicalApproval } = await import("../src/technical-approvals");
    await expect(stopTechnicalApproval({ ...input, ownerId: randomUUID() })).rejects.toThrow();
    expect((await getTechnicalApprovals(f.slug, f.actor)).items[0]).toMatchObject({ canStop: true });
    await expect(stopTechnicalApproval(input)).resolves.toMatchObject({ outcome: "stop_requested" });
    await stopTechnicalApproval(input);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).state).toBe("WAITING_USER");
    expect((await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: f.episodeId } })).status).toBe("WAITING_USER");
    await f.run();
    expect(python).not.toHaveBeenCalled();
    expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    await checkNoDelivery(f);
  }, 30000);

  it.each([false, true])("invalidates old approvals across disable and re-enable (restore %s)", async restoring => {
    const f = await pending("paid");
    await f.approve();
    const { applyReleasedAccess } = await import("../src/representative-setup");
    const version = await prisma.representativeVersion.findFirstOrThrow({ where: { representativeId: f.repId } });
    const { compute } = version.snapshot as { compute: Record<string, unknown> };
    const publish = (enabled: boolean) => prisma.$transaction(tx => applyReleasedAccess(tx, f.repId, f.actor,
      { publicMode: true, compute: { ...compute, enabled } }, !enabled && restoring));
    await publish(false);
    await publish(true);
    expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).status).toBe("CANCELED");
    expect(await f.run()).toBe(false);
    expect(python).not.toHaveBeenCalled();
  });

  it("does not invalidate an unrelated wait on an original-file permission revision", async () => {
    const f = await pending("registered");
    await prisma.representative.update({ where: { id: f.repId }, data: { workspaceAuthoritySequence: { increment: 1 } } });
    await f.approve();
    await beforeReceipt(f, async () => {});
  });

  it("preserves an execution receipt after only compute was disabled in flight", async () => {
    const f = await pending("registered");
    await f.approve();
    await beforeReceipt(f, () => prisma.representative.update({ where: { id: f.repId }, data: { computeEnabled: false } }));
    expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: f.executionId } })).toMatchObject({ status: "SUCCEEDED" });
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: true } }))
      .toMatchObject({ status: "COMPLETED", outputMessage: { content: { outcome: "completed" } } });
  }, 30000);

  it.each(["queued", "dispatched", "explicit stop"] as const)("withdraws compute at %s without conflating revoke and stop", async stage => {
    const f = await pending("paid");
    await f.approve();
    const { disableRepresentativeCompute } = await import("../src/compute-policy-view");
    const rep = await prisma.representative.findUniqueOrThrow({ where: { id: f.repId } });
    const request = { action: "disable", versionId: rep.activeVersionId, operationId: randomUUID(),
      authoritySequence: rep.workspaceAuthoritySequence, ...(stage === "explicit stop" ? { stopRunning: true } : {}) };
    const disable = () => disableRepresentativeCompute(f.actor, f.slug, request);
    if (stage === "queued") {
      await disable();
      await prisma.representative.update({ where: { id: f.repId }, data: { computeEnabled: true } });
      await f.run();
      expect(python).not.toHaveBeenCalled();
    } else {
      await beforeReceipt(f, async () => {
        await disable();
        expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "RESERVED" });
      });
    }
    await disable();
    if (stage === "dispatched") {
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: true } }))
        .toMatchObject({ status: "COMPLETED", outputMessage: { content: { outcome: "completed" } } });
    } else {
      await checkNoDelivery(f);
      expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    }
  }, 30000);

  it("stops a claimed execution before its dispatch marker", async () => {
    const f = await pending("paid");
    await f.approve();
    let submitted = false;
    python.mockImplementationOnce(async input => {
      await cancelWeb(f);
      await input.beforeDispatch("/tmp/local-test");
      submitted = true;
      throw new Error("unexpected submission");
    });
    await f.run();
    expect(python).toHaveBeenCalledOnce();
    expect(submitted).toBe(false);
    expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: f.executionId } })).toMatchObject({ status: "CANCELED" });
    expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    await checkNoDelivery(f);
  }, 30000);

  it.each(["pause", "takeover", "identity revoked", "episode closed"])("rechecks the last Web delivery step (%s)", async stage => {
    const f = await pending("paid");
    if (stage === "pause") await prisma.representative.update({ where: { id: f.repId }, data: { lifecycleState: "PAUSED" } });
    await f.approve();
    await beforeReceipt(f, async () => {});
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } });
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    // Pin both eligibility and order, independent of host/DB clock skew
    // and events left by other scenarios in the shared fixture database.
    await prisma.outboxEvent.update({ where: { id: event.id }, data: { availableAt: new Date(0), createdAt: new Date(1), attemptCount: 0 } });
    await expect(claimNextGenerationWorkItem()).resolves.toMatchObject({ outboxId: event.id, deliveryOnly: true });
    const delivery = { conversationId: f.conversationId, runId: f.runId, outboxId: event.id, leaseAttempt: 1, outputMessageId: run.outputMessageId! };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
    if (stage === "takeover") await takeover(f);
    if (stage === "identity revoked") await prisma.identityLink.updateMany({ where: { audienceIdentityId: f.audienceId }, data: { revokedAt: new Date() } });
    if (stage === "episode closed") await endEpisode(f);
    const sent = markGenerationDeliveryComplete({ ...delivery, deliveryAdmission });
    if (stage === "pause" || stage === "takeover") {
      await sent;
      expect(await prisma.message.findUniqueOrThrow({ where: { id: run.outputMessageId! } })).toMatchObject({ deliveryStatus: "SENT" });
      const snapshot = await getPublicGenerationRunSnapshot({ representativeSlug: f.slug, audienceId: f.audienceKey,
        audienceIdentityId: f.audienceId, runId: f.runId });
      expect(snapshot?.message?.id).toBe(run.outputMessageId);
      expect((await cancelWeb(f)).outcome).toBe("unchanged");
      expect(await prisma.agentUsageCharge.findFirstOrThrow({ where: { generationRunId: f.runId } })).toMatchObject({ status: "SETTLED" });
    } else {
      await expect(sent).rejects.toThrow();
      await checkNoDelivery(f);
      expect(await prisma.serviceEntitlementLedgerEntry.count({ where: { generationRunId: f.runId, kind: "RELEASE" } })).toBe(1);
    }
  }, 30000);

  it("requires a target for multiple tasks and preserves the remaining wait", async () => {
    const f = await pending("paid");
    const scope = { representativeSlug: f.slug, audienceId: f.audienceKey, audienceIdentityId: f.audienceId, kind: "cancel" as const };
    const other = await prisma.message.create({ data: { conversationId: f.conversationId, episodeId: f.episodeId,
      senderType: "AUDIENCE", senderId: f.audienceKey, text: "another task" } });
    await prisma.generationRun.create({ data: { conversationId: f.conversationId, episodeId: f.episodeId,
      inputMessageId: other.id, idempotencyKey: randomUUID(), status: "WAITING_APPROVAL" } });
    await expect(controlPublicAudienceTask({ ...scope, audienceIdentityId: randomUUID(), runId: f.runId }))
      .resolves.toMatchObject({ outcome: "not_found", tasks: [] });
    await expect(controlPublicAudienceTask(scope)).resolves.toMatchObject({ outcome: "needs_target" });
    await expect(cancelWeb(f)).resolves.toMatchObject({ outcome: "cancel_requested", tasks: [{ id: f.runId, status: "canceled" }] });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).state).toBe("WAITING_APPROVAL");
  }, 30000);

  it("rechecks organization authority if revoked while a stop waits on the conversation", async () => {
    const f = await pending("paid");
    const org = await prisma.organization.create({ data: { slug: randomUUID(), displayName: "Approval team" } });
    await prisma.owner.update({ where: { id: f.actor }, data: { organizationId: org.id } });
    await prisma.organizationMember.create({ data: { ownerId: f.actor, organizationId: org.id, displayName: "Approver",
      canApproveCompute: true, canManagePolicies: false } });
    const { stopTechnicalApproval } = await import("../src/technical-approvals");
    const stop = () => stopTechnicalApproval({ ownerId: f.actor, representativeSlug: f.slug, approvalId: f.id });
    let result!: ReturnType<typeof stop>;
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${f.conversationId}))`;
      result = stop();
      for (let i = 0; ; i++) {
        const [lock] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS(
          SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND objid=hashtext(${f.conversationId})::oid) AS waiting`;
        if (lock?.waiting) break;
        if (i === 100) throw new Error("stop did not reach the conversation lock");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await tx.organizationMember.update({ where: { ownerId: f.actor }, data: { canApproveCompute: false } });
    });
    await expect(result).rejects.toThrow(/permission/);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("PENDING");
    await prisma.organizationMember.update({ where: { ownerId: f.actor }, data: { canApproveCompute: true } });
    await expect(stop()).resolves.toMatchObject({ outcome: "stop_requested" });
  });

  const used = async (f: ApprovalFixture) =>
    (await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed;

  async function finishFourthReply(f: ApprovalFixture) {
    await f.approve();
    await beforeReceipt(f, async () => {});
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId }, include: { outputMessage: true } });
    expect(run).toMatchObject({ status: "COMPLETED", outputMessage: {
      deliveryStatus: "QUEUED", contentType: "TOOL_RESULT", content: { outcome: "completed" },
    } });
    return run.outputMessage!.id;
  }

  function anotherInquiry(f: ApprovalFixture) {
    return {
      representativeSlug: f.slug, conversationId: f.conversationId, channel: "web" as const,
      text: "请解释另一道题。", clientMessageId: randomUUID(),
      walletBilling: { externalUserId: f.audienceKey, representativeId: f.repId,
        freeReplyLimit: 4, tokenAmount: 1, idempotencyKey: randomUUID() },
    };
  }

  it.each(["waiting for approval", "waiting for delivery"])("holds the last trial slot while %s", async stage => {
    const f = await pending("trial");
    if (stage === "waiting for delivery") await finishFourthReply(f);
    expect(await used(f)).toBe(3);
    const fifth = anotherInquiry(f);
    await expect(acceptInboundConversationMessage(fifth)).rejects.toMatchObject({
      code: "SERVICE_CREDIT_REQUIRED", effectiveFreeRepliesUsed: 4,
    });
    expect(await prisma.generationRun.count({ where: { conversationId: f.conversationId } })).toBe(1);
    expect(await used(f)).toBe(3);
    if (stage === "waiting for approval") {
      await resolveApproval(f.id, { resolution: "rejected", resolvedBy: f.actor });
      expect(await used(f)).toBe(3);
      expect((await acceptInboundConversationMessage(fifth)).run?.runtimePolicySnapshot).toMatchObject({ billingMode: "free" });
    }
  }, 30000);

  it.each(["approval", "delivery"])("keeps the fifth inquiry paid across a restart and cancellation or rejection during %s", async stage => {
    const f = await pending("trial");
    const billing = { externalUserId: f.audienceKey, representativeId: f.repId, currency: "CNY", amountCents: 1000 };
    await prisma.agentWallet.create({ data: { representativeId: f.repId, currency: "CNY",
      tokenUnitPriceCents: 10, creatorRevenueShareBps: 2000 } });
    const order = await createMockRechargeOrder({ ...billing, audienceIdentityId: f.audienceId,
      productCode: AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE, idempotencyKey: randomUUID() });
    await completeMockRechargeAndPurchaseAgentTokens({ ...billing, rechargeOrderId: order.id,
      providerEventId: randomUUID(), purchaseIdempotencyKey: randomUUID() });
    if (stage === "delivery") await finishFourthReply(f);
    await Promise.all([prisma.$disconnect(), brokerDb.$disconnect()]);
    const fifth = anotherInquiry(f);
    const paid = await acceptInboundConversationMessage(fifth);
    expect(paid.run?.runtimePolicySnapshot).toMatchObject({ billingMode: "service_credit", walletReservation: { tokenAmount: 1 } });
    if (stage === "delivery") await cancelWeb(f);
    else await resolveApproval(f.id, { resolution: "rejected", resolvedBy: f.actor });
    const replay = await acceptInboundConversationMessage(fifth);
    expect(replay).toMatchObject({ replayed: true, run: { id: paid.run!.id, runtimePolicySnapshot: paid.run!.runtimePolicySnapshot } });
    expect(await prisma.agentUsageCharge.findMany({ where: { generationRunId: paid.run!.id } }))
      .toMatchObject([{ status: "RESERVED", reservedTokenAmount: 1 }]);
    expect(await used(f)).toBe(3);
    expect((await acceptInboundConversationMessage(anotherInquiry(f))).run?.runtimePolicySnapshot)
      .toMatchObject({ billingMode: "free" });
  }, 30000);

  it.each(["cancel", "expire"])("makes the last trial slot available to only one concurrent inquiry after %s", async action => {
    const f = await pending("trial");
    if (action === "cancel") {
      const cancel = () => controlPublicAudienceTask({ representativeSlug: f.slug, audienceIdentityId: f.audienceId,
        audienceId: f.audienceKey, runId: f.runId, kind: "cancel" });
      expect((await cancel()).outcome).toBe("cancel_requested");
      await cancel();
    } else {
      await prisma.approvalRequest.update({ where: { id: f.id }, data: { expiresAt: new Date(0) } });
      await expect(resolveApproval(f.id, { resolution: "approved", resolvedBy: f.actor })).rejects.toThrow("approval_request_expired");
    }
    const outcomes = await Promise.allSettled([1, 2].map(() => acceptInboundConversationMessage(anotherInquiry(f))));
    expect(outcomes.filter(r => r.status === "fulfilled")).toMatchObject([
      { value: { run: { runtimePolicySnapshot: { billingMode: "free" } } } },
    ]);
    expect(outcomes.filter(r => r.status === "rejected")).toMatchObject([
      { reason: { code: "SERVICE_CREDIT_REQUIRED", effectiveFreeRepliesUsed: 4 } },
    ]);
    expect(await used(f)).toBe(3);
    expect(python).not.toHaveBeenCalled();
  }, 30000);

  it("holds the fourth slot through a delivery retry and releases it on confirmed terminal failure", async () => {
    const { retryGenerationDelivery } = await import("../src/conversation-platform");
    const f = await pending("trial");
    const outputMessageId = await finishFourthReply(f);
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    const fifth = anotherInquiry(f);
    for (const leaseAttempt of [1, 5]) {
      await prisma.outboxEvent.update({ where: { id: event.id }, data: {
        status: "PROCESSING", attemptCount: leaseAttempt, availableAt: new Date(Date.now() + 60000),
      } });
      const coordinates = { runId: f.runId, conversationId: f.conversationId, outputMessageId, outboxId: event.id, leaseAttempt };
      await prepareGenerationMessageChannelDelivery(coordinates);
      await retryGenerationDelivery({ ...coordinates, errorMessage: "synthetic failure before delivery", providerRejected: true });
      if (leaseAttempt === 1) {
        await expect(acceptInboundConversationMessage(fifth)).rejects.toMatchObject({
          code: "SERVICE_CREDIT_REQUIRED", effectiveFreeRepliesUsed: 4,
        });
      }
    }
    expect((await acceptInboundConversationMessage(fifth)).run?.runtimePolicySnapshot).toMatchObject({ billingMode: "free" });
    expect(await used(f)).toBe(3);
    expect(python).toHaveBeenCalledOnce();
  }, 30000);

  it("counts the fourth free reply once on successful delivery even when the receipt is replayed", async () => {
    const f = await pending("trial");
    const outputMessageId = await finishFourthReply(f);
    expect(await used(f)).toBe(3);
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: f.runId, status: "PENDING" } });
    await prisma.outboxEvent.update({ where: { id: event.id }, data: {
      status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60000),
    } });
    const coordinates = { runId: f.runId, conversationId: f.conversationId, outputMessageId, outboxId: event.id, leaseAttempt: 1 };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    const receipt = { ...coordinates, deliveryAdmission };
    await markGenerationDeliveryComplete(receipt);
    expect(await used(f)).toBe(4);
    await markGenerationDeliveryComplete(receipt).catch(error => {
      expect(error).toBeInstanceOf(GenerationWorkLeaseLostError);
    });
    expect(await used(f)).toBe(4);
    expect(await prisma.agentUsageCharge.count({ where: { generationRunId: f.runId } })).toBe(0);
  }, 30000);

  it("keeps a late receipt on its original task after the conversation opens a new episode", async () => {
    const f = await pending("registered");
    await f.approve();
    const next = await beforeReceipt(f, () => prisma.$transaction(async tx => {
      await tx.conversationEpisode.update({ where: { id: f.episodeId }, data: { status: "RESOLVED", endedAt: new Date() } });
      await tx.conversation.update({ where: { id: f.conversationId }, data: { state: "RESOLVED" } });
      const received = await acceptInboundConversationMessage({
        representativeSlug: f.slug, conversationId: f.conversationId, text: "新问题，请另外回答。",
        channel: "web", clientMessageId: randomUUID(),
      }, tx);
      return received.message;
    }));
    expect(next.episodeId).toBeTruthy();
    expect(next.episodeId).not.toBe(f.episodeId);
    await finalizeComputeApprovalConversation({ approvalId: f.id, outcome: "completed" });
    expect(await prisma.toolExecution.findUniqueOrThrow({ where: { id: f.executionId } }))
      .toMatchObject({ status: "SUCCEEDED", approvalRequestId: f.id });
    expect(await prisma.artifact.count({ where: { toolExecutionId: f.executionId, kind: "FILE" } })).toBe(1);
    const artifact = await prisma.artifact.findFirstOrThrow({ where: { toolExecutionId: f.executionId, kind: "FILE" } });
    const control = { representativeSlug: f.slug, audienceIdentityId: f.audienceId, audienceId: f.audienceKey, kind: "status" as const };
    expect(await controlPublicAudienceTask(control)).not.toHaveProperty("attachments");
    expect(await controlPublicAudienceTask({ ...control, runId: f.runId })).toMatchObject({
      attachments: [{ id: artifact.id, url: "/reps/" + f.slug + "/chat/artifacts/" + artifact.id + "/download" }] });
    expect((await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: f.episodeId } })).status).toBe("RESOLVED");
    expect((await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: next.episodeId! } })).status).toBe("ACTIVE");
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } }))
      .toMatchObject({ state: "AI_QUEUED", activeEpisodeId: next.episodeId });
    expect(await prisma.outboxEvent.count({ where: { aggregateId: f.runId, status: "PENDING" } })).toBe(0);
    expect(await prisma.message.count({ where: { conversationId: f.conversationId, contentType: "TOOL_RESULT",
      deliveryStatus: { in: ["SENT", "QUEUED"] } } })).toBe(0);
  }, 30000);
});
