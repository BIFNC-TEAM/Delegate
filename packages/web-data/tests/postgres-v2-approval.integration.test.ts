import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { controlPublicAudienceTask } from "../src/conversation-platform";
import { buildWebConversationThreadId } from "../src/web-audience";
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

(enabled ? describe : describe.skip)("V2 approval / real PostgreSQL, local object store and Docker, simulated cloud transport", () => {
  beforeAll(async () => {
    Object.assign(computeBrokerConfig.tencent, { apiKey: "synthetic", domain: "synthetic.invalid", allInOneTool: "test-adapter" });
    const provider: SandboxProvider = {
      kind: "tencent", start: async input => ({ id: input.sandboxLeaseId, provider: "tencent", providerSandboxId: "test-" + input.sandboxLeaseId,
        runnerType: "docker", leaseId: input.sandboxLeaseId, containerId: null, containerName: null, sessionRoot: "/home/user/workspace" }),
      execute: async () => { throw new Error("unavailable"); }, executeIsolatedPython: dispatch, delete: vi.fn(), stop: vi.fn(),
    };
    vi.spyOn(leases, "createConfiguredProviderRegistry").mockReturnValue({ create: async () => provider, configured: () => true, resolveLegacyProvider: () => "tencent" } as never);
    await new Promise<void>(resolve => bridge.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("COMPUTE_BROKER_URL", `http://127.0.0.1:${(bridge.address() as { port: number }).port}`);
  });
  afterAll(async () => {
    bridge.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.assign(computeBrokerConfig.tencent, configBefore);
    await Promise.all([prisma.$disconnect(), brokerDb.$disconnect()]);
  });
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

async function fixture() {
  vi.clearAllMocks();
  const execMode = "ASK", writeMode = "ASK";
  const owner = await prisma.owner.create({ data: { displayName: "Synthetic Python owner" } });
  const rep = await prisma.representative.create({ data: { ownerId: owner.id, slug: `isolated-python-${randomUUID()}`, displayName: "Synthetic", roleSummary: "Test", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "Test", allowedSkills: [], actionGate: {}, computeEnabled: true, computeDefaultPolicyMode: "ALLOW", computeNetworkMode: "FULL", computeFilesystemMode: "EPHEMERAL_FULL", computeAutoApproveTokenLimit: 10000 } });
  await prisma.capabilityPolicyProfile.create({ data: { representativeId: rep.id, name: "Synthetic", isDefault: true, defaultDecision: "ALLOW", networkMode: "FULL", filesystemMode: "EPHEMERAL_FULL", rules: { create: [{ id: `${rep.id}_exec_owner_mode`, capability: "EXEC", decision: execMode }, { id: `${rep.id}_write_owner_mode`, capability: "WRITE", decision: writeMode }] } } });
  const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1, snapshot: { compute: { enabled: true, defaultPolicyMode: "allow", baseImage: rep.computeBaseImage, maxSessionMinutes: 15, autoApproveTokenLimit: 10000, artifactRetentionDays: 14, networkMode: "full", networkAllowlist: [], filesystemMode: "ephemeral_full", capabilityModes: { exec: execMode.toLowerCase(), read: "allow", write: writeMode.toLowerCase(), process: "allow", browser: "allow", mcp: "allow" } } } } });
  await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
  const audience = await prisma.audienceIdentity.create({ data: { audienceKey: randomUUID(), status: "REGISTERED" } });
  const contact = await prisma.contact.create({ data: { representativeId: rep.id, audienceIdentityId: audience.id, sourceChannel: "web" } });
  const conversation = await prisma.conversation.create({ data: { representativeId: rep.id, contactId: contact.id, audienceIdentityId: audience.id, channelThreadId: buildWebConversationThreadId(audience.audienceKey), channel: "PRIVATE_CHAT", sourceChannel: "web" } });
  const web = await prisma.representativeChannelBinding.create({ data: { representativeId: rep.id, kind: "WEB", healthStatus: "HEALTHY" } });
  await prisma.conversationChannelBinding.create({ data: { conversationId: conversation.id, representativeBindingId: web.id, kind: "WEB", externalConversationId: "web:" + conversation.id } });
  await prisma.conversationEpisode.create({ data: { conversationId: conversation.id, sequence: 1, representativeVersionId: version.id } });
  const message = await prisma.message.create({ data: { conversationId: conversation.id, senderType: "AUDIENCE", text: prompt } });
  const run = await prisma.generationRun.create({ data: { conversationId: conversation.id, inputMessageId: message.id, representativeVersionId: version.id, idempotencyKey: randomUUID(), status: "PROCESSING", contextSnapshot: { agentVariant: "v2", piActionIdentityVersion: 1 }, runtimePolicySnapshot: { billingMode: "free" } } });
  const outbox = await prisma.outboxEvent.create({ data: { aggregateType: "generation_run", aggregateId: run.id, eventType: "generation.requested", payload: {}, status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 300000), idempotencyKey: randomUUID() } });
  await createAgentContextAuthorization({ runId: run.id, outboxId: outbox.id, leaseAttempt: 1, representativeId: rep.id,
    representativeVersionId: version.id, conversationId: conversation.id, contactId: contact.id, audienceIdentityId: audience.id,
    sourceChannel: "web", userText: prompt, history: [], restoring: false });
  let id = "";
  const compute = { enabled: true, baseImage: rep.computeBaseImage, capabilityModes: { exec: "ask", write: "ask" } };
  const adapters = buildAgentCapabilities({
    config: {} as never, v2Approval: true,
    item: { representativeSlug: rep.slug, runId: run.id, conversationId: conversation.id, contactId: contact.id,
      audienceIdentityId: audience.id, channel: "web", userText: prompt, inputAttachments: [] } as never,
    setup: { id: rep.id, compute, skillPacks: [] } as never, authority: { mcpBindings: [], compute } as never,
    leaseGuard: { confirmOwned: async () => undefined } as never, workLease: { outboxId: outbox.id, leaseAttempt: 1 },
    computeAttachments: [], onMemoryUse: () => undefined, onPendingApproval: approvalId => { id = approvalId; },
  });
  const result = await adapters.sandbox!.execute({ language: "python", code: source, attachmentIds: [],
    expectedOutputs: ["result.txt"], timeoutMs: 5000, signal: new AbortController().signal,
    context: { traceId: "test", runId: run.id, sessionId: conversation.id, timezone: "Asia/Shanghai", attachments: [],
      logicalAction: { version: 1, ordinal: 1 }, idempotencyKey: randomUUID() } });
  expect(result.status).toBe("pending_approval");
  expect(dispatch).not.toHaveBeenCalled();
  const persisted = await prisma.approvalRequest.findUniqueOrThrow({ where: { id } });
  expect(await prisma.generationRun.findUnique({ where: { id: run.id } })).toMatchObject({ status: "WAITING_APPROVAL" });
  expect(await prisma.outboxEvent.findUnique({ where: { id: outbox.id } })).toMatchObject({ status: "PROCESSED" });
  return { id, repId: rep.id, slug: rep.slug, actor: owner.id, audienceKey: audience.audienceKey, audienceId: audience.id,
    runId: run.id, executionId: persisted.toolExecutionId!, run: () => processNextApprovedExecution(id),
    approve: () => resolveRepresentativeComputeApproval({ representativeSlug: rep.slug, approvalId: id, resolvedBy: owner.id, resolution: "approved" }) };
}
