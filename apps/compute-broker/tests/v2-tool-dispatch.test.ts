import { beforeEach, describe, expect, it, vi } from "vitest";

// Keep the real request schema, policy stack, normalization/reconstruction,
// approved queue, and final dispatch transaction. No provider goes on the wire.
const f = vi.hoisted(() => {
  vi.stubEnv("COMPUTE_BROKER_INTERNAL_TOKEN", "local-fixture");
  const session = {
    id: "session", representativeId: "rep", representativeVersionId: "version",
    generationRunId: "run", conversationId: "conversation", contactId: "contact",
    createdAt: new Date(), expiresAt: new Date(Date.now() + 600_000),
    requestedBy: "AUDIENCE", runnerType: "DOCKER", subagentId: "",
    representative: { id: "rep", slug: "fixture", owner: { capabilityProfiles: [] }, capabilityProfiles: [] },
    contact: { computeTrustTier: null }, conversation: { channel: "PRIVATE_CHAT" },
    policyProfile: {
      id: "profile", representativeId: "rep", name: "Default", isDefault: true, enabled: true,
      isManaged: false, managedScope: "REPRESENTATIVE_DEFAULT", precedence: 0,
      defaultDecision: "ASK", maxSessionMinutes: 15, maxParallelSessions: 1,
      maxCommandSeconds: 60, artifactRetentionDays: 7, networkMode: "FULL",
      networkAllowlist: [], filesystemMode: "WORKSPACE_ONLY", rules: [],
    },
  };
  const binding = {
    id: "binding", slug: "deepwiki", serverUrl: "https://mcp.deepwiki.com/mcp", maxRetries: 3,
    configRevision: 1, transportKind: "STREAMABLE_HTTP", approvalRequired: false, estimatedTokensPerCall: 0,
    allowedToolNames: ["ask_question"], toolDefinitions: [{
      exactToolName: "ask_question", bindingRevision: 1, inputSchema: { type: "object" },
      bindingDefinitionHash: "sha256:" + "e".repeat(64),
      toolSchemaHash: "5f937ca02cb792c59d6f31b22d1e09db2a6412ee27b8e180a04c0bb38a24cd24",
    }],
  };
  const modes = { browser: "ask", mcp: "ask" };
  const authority = {
    representativeVersionId: "version", mcpBindings: [binding],
    compute: { enabled: true, defaultPolicyMode: "ask", maxSessionMinutes: 15, autoApproveTokenLimit: 0,
      artifactRetentionDays: 7, networkMode: "full", networkAllowlist: [], filesystemMode: "workspace_only",
      capabilityModes: modes },
  };
  const action: Record<string, unknown> = {};
  const approval: Record<string, unknown> = {};
  const loadAction = async () => ({ ...action });
  const db = {
    $executeRaw: vi.fn(), $queryRaw: vi.fn(async () => [{ id: "rep" }]),
    computeSession: { findUnique: async () => session, update: async () => session, updateMany: vi.fn() },
    eventAudit: { create: vi.fn() },
    approvalRequest: { findUnique: async () => approval, findUniqueOrThrow: async () => approval, updateMany: vi.fn(async () => ({ count: 0 })) },
    toolExecution: {
      findMany: async () => action.status === "QUEUED" ? [await loadAction()] : [],
      findUnique: loadAction, findUniqueOrThrow: loadAction, findFirst: loadAction,
      updateMany: async ({ data }: { data: object }) => { Object.assign(action, data); return { count: 1 }; },
    },
  };
  return {
    session, action, approval, binding, authority, modes, beforeSend: vi.fn(), healthFailure: vi.fn(), bill: vi.fn(), finish: vi.fn(),
    send: vi.fn(async (_marker: unknown) => { throw new Error("lost_reply"); }),
    prisma: { ...db, $transaction: (callback: (tx: typeof db) => unknown) => callback(db) },
  };
});

vi.mock("../src/prisma", () => ({ prisma: f.prisma }));
vi.mock("../src/runtime-authority", () => ({ loadComputeRuntimeAuthority: async () => f.authority }));
vi.mock("../src/entitlements", () => ({ requireAudienceGenerationRunAuthorization: async () => ({ kind: "free" }) }));
vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(), v2ApprovalAccess: async () => "eligible",
  assertAgentContextForExecution: vi.fn(), captureAgentExecutionSources: vi.fn(), finalizeComputeApprovalConversation: f.finish,
}));
vi.mock("../src/v2-approval", () => ({ isV2Approval: () => true, assertV2Approval: vi.fn() }));
vi.mock("../src/logical-actions", async original => ({
  ...await original<typeof import("../src/logical-actions")>(), assertLogicalActionDispatch: vi.fn(),
  prepareLogicalAction: async ({ executionData, payloadHash }: { executionData: object; payloadHash: string }) => {
    Object.assign(f.action, executionData, { id: "execution", requestPayloadHash: payloadHash, status: "BLOCKED",
      approvalRequestId: "approval", transportOutcome: null, semanticOutcome: null });
    return { kind: "reserved", execution: { ...f.action } };
  },
}));
vi.mock("../src/approvals", () => ({
  createApprovalRequestForExecution: async (input: { executionId: string }) => Object.assign(f.approval, {
    id: "approval", toolExecutionId: input.executionId, status: "PENDING", matchedPolicyRuleId: null, ...input,
  }),
}));
vi.mock("../src/leases", () => ({ ensureComputeSessionLease: async () => { f.beforeSend(f.action.transportOutcome); return f.session; } }));
vi.mock("../src/runner", () => ({ runRunnerExecution: () => f.send(f.action.transportOutcome) }));
vi.mock("../src/browser-sessions", () => ({ recordBrowserNavigation: vi.fn() }));
vi.mock("../src/mcp-bindings", async original => ({
  ...await original<typeof import("../src/mcp-bindings")>(), loadRepresentativeMcpBinding: async () => f.binding,
  beginRepresentativeMcpBindingHealthObservation: async () => ({ requestGeneration: 1n }),
  recordRepresentativeMcpBindingFailure: f.healthFailure,
}));
vi.mock("../src/mcp-provider-operation", () => ({
  pinMcpProviderOperation: async () => ({ contract: { mode: "natural_read" } }), assertMcpProviderOperationCurrent: vi.fn(),
}));
vi.mock("../src/mcp", async original => ({
  ...await original<typeof import("../src/mcp")>(),
  callRemoteMcpTool: async (params: { authorize(): Promise<void>; onBeforeConnect(): Promise<void>; onBeforeToolCall(): Promise<void>; binding: { maxRetries: number } }) => {
    await params.authorize();
    await params.onBeforeConnect();
    await params.authorize();
    f.beforeSend(f.action.transportOutcome, params.binding.maxRetries);
    await params.onBeforeToolCall();
    return f.send(f.action.transportOutcome);
  },
}));
vi.mock("../src/lifecycle-hooks", () => ({ computeLifecycleHooks: { emit: vi.fn() } }));
vi.mock("../src/billing", () => ({ recordExecutionCosts: f.bill }));
vi.mock("../src/serializers", async original => ({
  ...await original<typeof import("../src/serializers")>(),
  serializeSession: (row: unknown) => row, serializeExecution: (row: unknown) => row, serializeApprovalRequest: (row: unknown) => row,
}));
vi.mock("@delegate/compute-protocol", async original => ({
  ...await original<typeof import("@delegate/compute-protocol")>(), executeToolResponseSchema: { parse: (row: unknown) => row },
}));

import { executeTool, processNextApprovedExecution, resolveApproval } from "../src/executions";

describe.each(["browser", "mcp"] as const)("V2 approved %s dispatch", capability => {
  beforeEach(async () => {
    vi.clearAllMocks();
    f.bill.mockImplementation(async input => input);
    f.modes[capability] = "ask";
    f.session.subagentId = capability === "browser" ? "browser-agent" : "compute-agent";
    const response = await executeTool(f.session.id, {
      capability, subagentId: f.session.subagentId, logicalAction: { version: 1, ordinal: 1 }, v2Approval: "supported",
      generationWorkLease: { outboxId: "outbox", leaseAttempt: 1 },
      ...(capability === "browser" ? { url: "https://fixture.invalid/" } : { bindingId: f.binding.id, toolName: "ask_question", toolArguments: {} }),
    });
    expect(response.outcome).toBe("pending_approval");
    if (capability === "mcp") expect(f.approval.mcpApproval).toEqual({
      mcpBindingId: f.binding.id, mcpRevision: 1, mcpToolName: "ask_question",
      mcpSchemaHash: f.binding.toolDefinitions[0]!.toolSchemaHash, mcpDefinitionHash: "e".repeat(64),
    });
    expect(f.send).not.toHaveBeenCalled();
    Object.assign(f.approval, { status: "APPROVED", resolvedBy: "owner" });
    f.action.status = "QUEUED";
  });

  it("persists a possible send before handing off and never replays a lost reply", async () => {
    expect(await processNextApprovedExecution()).toBe(true);
    expect(f.send, JSON.stringify(f.finish.mock.calls)).toHaveBeenCalledExactlyOnceWith("outcome_unknown");
    expect(f.beforeSend.mock.calls[0]?.[0]).toBe("confirmed_not_sent");
    if (capability === "mcp") expect(f.beforeSend.mock.calls[0]?.[1]).toBe(0);
    expect(f.action).toMatchObject({ status: "FAILED", transportOutcome: "outcome_unknown", semanticOutcome: "unknown" });
    expect(await processNextApprovedExecution()).toBe(false);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("rechecks a narrowed policy immediately before sending, without charging for a denied submission", async () => {
    f.beforeSend.mockImplementationOnce(() => { f.modes[capability] = "deny"; });
    expect(await processNextApprovedExecution()).toBe(true);
    expect(f.beforeSend, JSON.stringify(f.finish.mock.calls)).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.action).toMatchObject({ status: "FAILED", transportOutcome: "confirmed_not_sent", semanticOutcome: "failed" });
    expect(f.healthFailure).not.toHaveBeenCalled();
    expect(f.bill).toHaveBeenCalledWith(expect.objectContaining({ computeCostCents: 0, wallMs: 0 }));
  });

  it("rejects the approval itself if this operation is currently forbidden", async () => {
    Object.assign(f.approval, { status: "PENDING", workspaceSkillReleaseId: null, resolvedBy: null });
    f.action.status = "BLOCKED";
    f.modes[capability] = "deny";
    await expect(resolveApproval("approval", { resolution: "approved", resolvedBy: "owner" }))
      .rejects.toThrow("v2_approval_scope_changed");
    expect(f.prisma.$queryRaw).toHaveBeenCalledBefore(f.prisma.$executeRaw);
    expect(f.prisma.approvalRequest.updateMany).not.toHaveBeenCalled();
    f.modes[capability] = "ask";
    expect(await processNextApprovedExecution()).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
  });
});
