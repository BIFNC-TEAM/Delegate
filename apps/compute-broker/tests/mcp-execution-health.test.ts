import { AgentContextUnavailableError } from "@delegate/runtime";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
  const session = {
    id: "session", representativeId: "rep", conversationId: "conversation", generationRunId: "run",
    requestedBy: "AUDIENCE", representative: { slug: "fixture" },
  };
  const binding = {
    id: "binding", slug: "orders", configRevision: 1, transportKind: "STREAMABLE_HTTP",
    approvalRequired: false,
  };
  let execution: Record<string, unknown>;
  const db = {
    $queryRaw: vi.fn(),
    generationRun: { findUnique: async () => ({ conversationId: session.conversationId, contextSnapshot: {} }) },
    toolExecution: {
      create: async ({ data }: { data: Record<string, unknown> }) => (execution = { id: "execution", ...data }),
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(execution, data);
        return { count: 1 };
      },
      findUniqueOrThrow: async () => execution,
    },
    computeSession: { update: async () => session },
    eventAudit: { create: vi.fn() },
  };
  let generation = 0n;
  return {
    session, binding, authorize: vi.fn(), remote: vi.fn(),
    begin: vi.fn(async () => ({ requestGeneration: ++generation })),
    failure: vi.fn(),
    prisma: { ...db, $transaction: (operation: (tx: typeof db) => Promise<unknown>) => operation(db) },
  };
});

vi.mock("../src/prisma", () => ({ prisma: fixture.prisma }));
vi.mock("../src/policy", () => ({
  evaluateExecutionRequest: async (_sessionId: string, input: unknown) => ({
    input, mcpBinding: fixture.binding, serverVerifiedReadOnlyMcp: true,
    context: {
      session: fixture.session, runtimeAuthority: { mcpBindings: [] }, audienceAuthorization: {},
    },
    decision: { decision: "allow", reason: "fixture" }, sessionSubagentId: "mcp-agent",
  }),
}));
vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(),
  assertAgentContextForExecution: fixture.authorize, captureAgentExecutionSources: vi.fn(),
}));
vi.mock("../src/mcp-bindings", async original => ({
  ...await original<typeof import("../src/mcp-bindings")>(),
  loadRepresentativeMcpBinding: async () => fixture.binding,
  resolveMcpToolName: () => ({ toolName: "lookup" }),
  beginRepresentativeMcpBindingHealthObservation: fixture.begin,
  recordRepresentativeMcpBindingFailure: fixture.failure,
}));
vi.mock("../src/mcp-provider-operation", () => ({
  pinMcpProviderOperation: async () => ({ contract: { mode: "natural_read" } }),
  assertMcpProviderOperationCurrent: vi.fn(),
}));
vi.mock("../src/mcp", async original => ({
  ...await original<typeof import("../src/mcp")>(),
  callRemoteMcpTool: async ({ authorize, onBeforeConnect }: {
    authorize?: () => Promise<void>;
    onBeforeConnect?: () => Promise<void>;
  }) => {
    await authorize?.();
    await onBeforeConnect?.();
    return fixture.remote();
  },
}));
vi.mock("../src/lifecycle-hooks", () => ({ computeLifecycleHooks: { emit: vi.fn() } }));
vi.mock("../src/billing", () => ({
  recordExecutionCosts: async () => ({ computeCostCents: 0, browserCostCents: 0, providerCostCents: 0, mcpCostCents: 0, storageCostCents: 0 }),
}));
vi.mock("../src/serializers", async original => ({
  ...await original<typeof import("../src/serializers")>(),
  serializeSession: (session: unknown) => session, serializeExecution: (execution: unknown) => execution,
}));
vi.mock("@delegate/compute-protocol", async original => ({
  ...await original<typeof import("@delegate/compute-protocol")>(),
  executeToolResponseSchema: { parse: (response: unknown) => response },
}));

afterEach(() => vi.unstubAllEnvs());

it("keeps consecutive MCP timeouts adjacent across a local authorization outage", async () => {
  vi.stubEnv("COMPUTE_BROKER_INTERNAL_TOKEN", "fixture");
  const { executeTool } = await import("../src/executions");
  const { McpTransportError } = await import("../src/mcp");
  fixture.remote.mockImplementation(async () => {
    throw new McpTransportError("timeout", "streamable_http", 1, false);
  });
  const lookup = () => executeTool(fixture.session.id, { capability: "mcp", bindingId: fixture.binding.id, toolName: "lookup" });

  await expect(lookup()).resolves.toMatchObject({ outcome: "failed" });
  expect(fixture.begin).toHaveBeenCalledTimes(1);
  expect(fixture.failure).toHaveBeenCalledExactlyOnceWith({
    observation: { requestGeneration: 1n }, failureReason: "mcp_timeout",
  });

  fixture.authorize.mockRejectedValueOnce(new AgentContextUnavailableError());
  await expect(lookup()).resolves.toMatchObject({ outcome: "failed", execution: { transportOutcome: "confirmed_not_sent" } });
  expect(fixture.remote).toHaveBeenCalledTimes(1);
  expect(fixture.begin).toHaveBeenCalledTimes(1);
  expect(fixture.failure).toHaveBeenCalledTimes(1);

  fixture.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new AgentContextUnavailableError());
  await expect(lookup()).resolves.toMatchObject({ outcome: "failed", execution: { transportOutcome: "confirmed_not_sent" } });
  expect(fixture.remote).toHaveBeenCalledTimes(1);
  expect(fixture.begin).toHaveBeenCalledTimes(1);
  expect(fixture.failure).toHaveBeenCalledTimes(1);

  await expect(lookup()).resolves.toMatchObject({ outcome: "failed" });
  expect(fixture.remote).toHaveBeenCalledTimes(2);
  expect(fixture.failure).toHaveBeenCalledTimes(2);
  expect(fixture.failure).toHaveBeenNthCalledWith(2, {
    observation: { requestGeneration: 2n }, failureReason: "mcp_timeout",
  });
});
