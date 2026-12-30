import { createHash } from "node:crypto";
import {
  GenerationRunStatus,
  MessageDeliveryStatus,
  MessageSenderType,
} from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  message: { findFirst: vi.fn() },
  generationRun: { findFirst: vi.fn() },
  conversation: { findFirst: vi.fn() },
  outboxEvent: { findFirst: vi.fn() },
  checkPreviewContext: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("../src/agent-context-authorization", () => ({ assertAgentContextForExecution: mocks.checkPreviewContext }));

vi.mock("../src/prisma", () => ({
  prisma: {
    generationRun: mocks.generationRun,
    message: mocks.message,
    $queryRaw: mocks.queryRaw,
    conversation: mocks.conversation,
    outboxEvent: mocks.outboxEvent,
  },
}));

import {
  getPublicConversationHistory,
  getPublicGenerationRunSnapshot,
  getPublicReplyFile,
  isSourceIndependentDeliveryAuthorized,
  resolvePublicWebAnswerSourceDisclosure,
  shouldFailOpenMemoryUseForSourceIndependentResponse,
} from "../src/conversation-platform";

describe("visitor intake progress in public history", () => {
  it.each([
    ["QUEUED", "pending"], ["PROCESSING", "pending"], ["COMPLETED", undefined],
    ["WAITING_HUMAN", "held"], ["WAITING_APPROVAL", "approval"], ["CANCELED", "failed"],
    ["FAILED", "failed"], ["FAILED", "pending"],
    ["unrelated", undefined], ["human", "held"], ["ordinary", undefined], ["system", "pending"], ["answered", undefined],
  ] as const)("projects %s as %s without exposing the run", async (status, expected) => {
    mocks.outboxEvent.findFirst.mockResolvedValue(status === "FAILED" && expected === "pending" ? { id: "retry" } : null);
    mocks.conversation.findFirst.mockResolvedValue({
      id: "chat", state: "ACTIVE", assignments: status === "human" ? [{}] : [], episodes: [],
      generationRuns: [{ id: "private-run", inputMessageId: status === "unrelated" ? "other" : "input",
        status: ["unrelated", "ordinary", "human", "system", "answered"].includes(status) ? "PROCESSING" : status }],
      messages: [
        ...(status === "system" ? [historyMessageFixture({ senderType: MessageSenderType.SYSTEM })] : []),
        ...(status === "answered" ? [historyMessageFixture()] : []),
        historyMessageFixture({ id: "input", senderType: MessageSenderType.AUDIENCE, outputForGenerationRuns: [],
        content: status === "ordinary" ? null : { serviceRequest: { version: 1, type: "intake" } } })],
    });
    const history = await getPublicConversationHistory({ representativeSlug: "rep", audienceIdentityId: "visitor", audienceId: "session" });
    expect(history.messages[0]?.intakeState).toBe(expected);
    expect(JSON.stringify(history)).not.toContain("private-run");
  });
});

describe("public Web answer source disclosure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkPreviewContext.mockResolvedValue(undefined);
  });

  it("quarantines old tool markup and related metadata from SSE and restored history, not visitor input", async () => {
    const text = '开场 <｜｜DSML｜｜ invoke name="read_authorized_knowledge">private-marker';
    const unsafe = { text, content: { citationProtocol: "reference-v1",
      publicSources: [{ kind: "mcp", title: "private-marker" }] },
      citations: [{ title: "private-marker", memoryUseItem: { id: "item", useRun: { generationRunId: "run-1" } } }] };
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({ outputMessage: outputMessageFixture(unsafe) }));
    mocks.conversation.findFirst.mockResolvedValue({ state: "WAITING_USER", freeRepliesUsed: 1, assignments: [], episodes: [],
      messages: [historyMessageFixture(unsafe), historyMessageFixture({ text, senderType: MessageSenderType.AUDIENCE })] });
    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);
    const history = await getPublicConversationHistory(publicRunInput);
    expect(history.messages[0]?.text).toBe(text);
    for (const message of [snapshot?.message, history.messages[1]]) {
      expect(message).toMatchObject({ text: "本次未能生成有效回答，请重试。", sources: [], citations: [] });
      expect(message).not.toHaveProperty("displayAck");
      expect(message).not.toHaveProperty("citationRanges");
      expect(JSON.stringify(message)).not.toContain("private-marker");
    }
  });

  it.each(["Original answer", '<｜｜DSML｜｜ invoke name="read_authorized_knowledge">private-marker'])(
    "shows the same corrected answer without stale evidence in live and restored messages (%s)", async text => {
      const after = "委托人已核实新规则";
      const old = { text, inboxFeedback: [{ after }],
        citations: [{ title: "private-marker", memoryUseItem: { id: "item", useRun: { generationRunId: "run-1" } } }],
        attachments: [{ id: "file", fileName: "private-marker" }] };
      const notice = { kind: "correction", before: text, after, note: "规则已更新", sequence: 1,
        createdAt: new Date(), message: historyMessageFixture(old) };
      mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({ outputMessage: outputMessageFixture(old) }));
      mocks.conversation.findFirst.mockResolvedValue({ state: "WAITING_USER", freeRepliesUsed: 1, assignments: [], episodes: [],
        messages: [historyMessageFixture({ id: "notice", text: "委托人修正了一条回复。",
          senderType: MessageSenderType.SYSTEM, feedbackNotice: notice }), historyMessageFixture(old)] });
      const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);
      const history = await getPublicConversationHistory(publicRunInput);
      for (const message of [snapshot?.message, history.messages[0]]) {
        expect(message).toMatchObject({ text: after, corrected: true, citations: [], attachments: [], sources: [] });
        expect(message).not.toHaveProperty("displayAck");
        expect(message).not.toHaveProperty("sourceDisclosure");
      }
      expect(history.messages[1]).toMatchObject({ correctionNotice: {
        before: text === "Original answer" ? text : "本次未能生成有效回答，请重试。", after, note: notice.note,
      } });
      expect(JSON.stringify([snapshot, history])).not.toContain("private-marker");
    },
  );

  it("does not recover a quarantined historical tool response via its existing text download", async () => {
    for (const text of ['<｜｜DSML｜｜ invoke name="read_authorized_knowledge">private-marker', "普通交付结果"]) {
      mocks.message.findFirst.mockResolvedValue({ text, attachments: [
        { fileName: "result.md", checksum: createHash("sha256").update(text).digest("hex") },
      ] });
      expect(await getPublicReplyFile(publicRunInput)).toEqual(
        text === "普通交付结果" ? { text, fileName: "result.md" } : null,
      );
    }
  });

  it("does not revert to the original reply after the corrected message expires", async () => {
    const old = { text: "expired-original", retentionExpiresAt: new Date(0), inboxFeedback: [{ after: "expired-correction" }] };
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({ outputMessage: outputMessageFixture(old) }));
    mocks.conversation.findFirst.mockResolvedValue({ state: "WAITING_USER", freeRepliesUsed: 1, assignments: [], episodes: [],
      messages: [historyMessageFixture(old)] });
    expect(await getPublicGenerationRunSnapshot(publicRunInput)).not.toHaveProperty("message");
    expect((await getPublicConversationHistory(publicRunInput)).messages).toEqual([]);
  });

  it("projects only the current lease progress and removes it on completion", async () => {
    const progress = { sequence: 3, stage: "browser", startedAt: "2026-10-14T08:00:00Z", updatedAt: "2026-10-14T08:00:02Z", leaseAttempt: 1, toolArguments: "PRIVATE" };
    const fixture = generationRunFixture({ status: GenerationRunStatus.PROCESSING, outputMessage: null,
      conversation: { outboxEvents: [{ status: "PROCESSING", processedAt: null, attemptCount: 1 }] },
      contextSnapshot: { piProgress: progress } });
    mocks.generationRun.findFirst.mockResolvedValue(fixture);
    const result = await getPublicGenerationRunSnapshot(publicRunInput);
    expect(result?.progress?.stage).toBe("browser");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    mocks.generationRun.findFirst.mockResolvedValue({ ...fixture,
      conversation: { outboxEvents: [{ status: "PROCESSING", processedAt: null, attemptCount: 2 }] },
    });
    expect(await getPublicGenerationRunSnapshot(publicRunInput)).not.toHaveProperty("progress");
    mocks.generationRun.findFirst.mockResolvedValue({ ...fixture, status: GenerationRunStatus.COMPLETED });
    expect(await getPublicGenerationRunSnapshot(publicRunInput)).not.toHaveProperty("progress");
  });

  it("returns a labeled active draft only after rechecking its context", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      status: GenerationRunStatus.PROCESSING, outputMessage: null,
      conversation: { outboxEvents: [{ status: "PROCESSING", processedAt: null, attemptCount: 1 }] },
      contextSnapshot: { piExecutionProtocol: "goal_v2", agentContextAuthorization: {},
        piStream: { version: 2, sequence: 2, text: "UNVERIFIED_DRAFT", phase: "verifying", leaseAttempt: 1, updatedAt: new Date().toISOString() } },
    }));
    expect(await getPublicGenerationRunSnapshot(publicRunInput)).not.toHaveProperty("stream");
    const snapshot = await getPublicGenerationRunSnapshot({ ...publicRunInput, allowDraftPreview: true });
    expect(snapshot?.stream).toMatchObject({ text: "UNVERIFIED_DRAFT", phase: "verifying" });
    expect(snapshot).not.toHaveProperty("message"); expect(mocks.checkPreviewContext).toHaveBeenCalledWith("run-1");
    mocks.checkPreviewContext.mockRejectedValueOnce(new Error("revoked"));
    expect(await getPublicGenerationRunSnapshot({ ...publicRunInput, allowDraftPreview: true })).not.toHaveProperty("stream");
  });

  it.each(["<", "<｜｜D", "begin <｜｜DSML｜｜ invoke", '<invoke name="hidden">'])("withholds unsafe historical stream fragments %s", text => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      status: GenerationRunStatus.PROCESSING, outputMessage: null,
      conversation: { outboxEvents: [{ status: "PROCESSING", processedAt: null, attemptCount: 1 }] },
      contextSnapshot: { piExecutionProtocol: "goal_v2", agentContextAuthorization: {},
        piStream: { version: 2, sequence: 2, text, phase: "verifying", leaseAttempt: 1, updatedAt: new Date().toISOString() } },
    }));
    return expect(getPublicGenerationRunSnapshot({ ...publicRunInput, allowDraftPreview: true })).resolves.toMatchObject({ stream: { text: "" } });
  });

  it.each(["completed", "failed", "canceled", "stale_lease", "untracked", "unlabeled"])("does not expose a %s draft", async mode => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      status: mode === "completed" ? GenerationRunStatus.COMPLETED : mode === "failed" ? GenerationRunStatus.FAILED : mode === "canceled" ? GenerationRunStatus.CANCELED : GenerationRunStatus.PROCESSING,
      outputMessage: null,
      conversation: { outboxEvents: [{ status: "PROCESSING", processedAt: null, attemptCount: mode === "stale_lease" ? 2 : 1 }] },
      contextSnapshot: { piExecutionProtocol: "goal_v2", ...(mode !== "untracked" ? { agentContextAuthorization: {} } : {}),
        piStream: { version: mode === "unlabeled" ? 1 : 2, sequence: 2, text: "MUST_NOT_LEAK", ...(mode !== "unlabeled" ? { phase: "verifying", leaseAttempt: 1 } : {}), updatedAt: new Date().toISOString() } },
    }));
    expect(await getPublicGenerationRunSnapshot({ ...publicRunInput, allowDraftPreview: true })).not.toHaveProperty("stream");
  });

  it("admits only server-marked source-independent recovery delivery for the same run", () => {
    const content = {
      intent: "turn_plan_v3_source_unavailable",
      deliveryControl: {
        sourceIndependentDelivery: true,
        sourceIndependentPublicRecovery: true,
        recoveryCode: "v3_required_source_not_found",
        generationRunId: "run-1",
      },
    };

    expect(isSourceIndependentDeliveryAuthorized(content, "run-1")).toBe(true);
    expect(isSourceIndependentDeliveryAuthorized(content, "run-other")).toBe(false);
    expect(isSourceIndependentDeliveryAuthorized({
      deliveryControl: {
        sourceIndependentDelivery: true,
        generationRunId: "run-1",
      },
    }, "run-1")).toBe(false);
  });

  it("does not fail an open memory-use run before an empty public recovery finalizes it", () => {
    expect(shouldFailOpenMemoryUseForSourceIndependentResponse({
      evidenceIndependentSystemFailure: false,
      sourceIndependentPublicRecovery: true,
      memoryUseOutcome: "completed",
    })).toBe(false);
    expect(shouldFailOpenMemoryUseForSourceIndependentResponse({
      evidenceIndependentSystemFailure: false,
      sourceIndependentPublicRecovery: true,
    })).toBe(true);
    expect(shouldFailOpenMemoryUseForSourceIndependentResponse({
      evidenceIndependentSystemFailure: true,
      sourceIndependentPublicRecovery: false,
    })).toBe(true);
  });

  it.each([
    {
      name: "a model answer without authorized sources",
      input: {
        modelGenerated: true,
        hasAuthorizedCitation: false,
      },
      expected: "general_model",
    },
    {
      name: "an answer with injected authorized context",
      input: {
        modelGenerated: true,
        hasAuthorizedCitation: false,
      },
      expected: "general_model",
    },
    {
      name: "an answer with an authorized citation",
      input: {
        modelGenerated: true,
        hasAuthorizedCitation: true,
      },
      expected: "authorized_knowledge_or_memory",
    },
    {
      name: "a model answer grounded in a verified tool result",
      input: {
        modelGenerated: true,
        hasAuthorizedCitation: false,
        hasVerifiedToolEvidence: true,
      },
      expected: null,
    },
    {
      name: "a deterministic fallback",
      input: {
        modelGenerated: false,
        hasAuthorizedCitation: false,
      },
      expected: null,
    },
    {
      name: "a same-conversation recent recall",
      input: {
        modelGenerated: false,
        hasAuthorizedCitation: false,
        sameConversationRecall: true,
      },
      expected: "same_conversation",
    },
    {
      name: "an unverified tool fallback",
      input: {
        modelGenerated: true,
        hasAuthorizedCitation: false,
        unverifiedToolFallback: true,
      },
      expected: "unverified_tool_fallback",
    },
  ])("classifies $name", ({ input, expected }) => {
    expect(resolvePublicWebAnswerSourceDisclosure(input)).toBe(expected);
  });

  it("returns the same selected sources in terminal SSE and restored old history", async () => {
    const sources = [{ kind: "web", title: "example.com", domain: "example.com", url: "https://example.com/", access: "page" }, { kind: "mcp", title: "Open-Meteo" }];
    const content = { intent: "pi_agent", publicSources: sources };
    const citations = [{ title: "地理教材", excerpt: null, memoryUseItem: { id: "memory-use-item", sourceKind: "PUBLIC_KNOWLEDGE", useRun: { generationRunId: "run-1" } } }];
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({ outputMessage: outputMessageFixture({ content, citations }) }));
    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);
    expect(snapshot?.message?.sources).toEqual(sources);
    expect(snapshot?.message?.citations).toEqual([{ title: "地理教材", kind: "knowledge" }]);
    mocks.conversation.findFirst.mockResolvedValue({ state: "WAITING_USER", freeRepliesUsed: 4, assignments: [], episodes: [], messages: [historyMessageFixture({ content, citations })] });
    const history = await getPublicConversationHistory({ representativeSlug: "delegate", audienceIdentityId: "identity-1", audienceId: "audience-1" });
    expect(history.messages[0]?.sources).toEqual(snapshot?.message?.sources);
    expect(history.messages[0]?.citations).toEqual(snapshot?.message?.citations);
  });

  it("checks legacy citation access once per page and omits revoked titles, excerpts and display receipts", async () => {
    const allowed = { knowledgeAssetId: "approved", title: "公开片单", excerpt: "片长 45 分钟", memoryUseItem: null };
    const privateSource = { knowledgeAssetId: "withdrawn", title: "private-marker", excerpt: "private-excerpt",
      memoryUseItem: { id: "item", sourceKind: "PUBLIC_KNOWLEDGE", useRun: { generationRunId: "run-1" } } };
    mocks.queryRaw.mockResolvedValue([{ assetId: allowed.knowledgeAssetId }]);
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      conversation: { representativeId: "rep", outboxEvents: [] },
      outputMessage: outputMessageFixture({ citations: [privateSource, allowed] }),
    }));
    mocks.conversation.findFirst.mockResolvedValue({ representativeId: "rep", state: "WAITING_USER", freeRepliesUsed: 1, assignments: [], episodes: [],
      messages: [historyMessageFixture({ citations: [privateSource, allowed] }), historyMessageFixture({ id: "other", citations: [privateSource] })] });
    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    const history = await getPublicConversationHistory(publicRunInput);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    expect(history.messages[0]?.citations).toEqual([]);
    expect(history.messages[0]?.sourceDisclosure).not.toEqual("authorized_knowledge_or_memory");
    for (const message of [snapshot?.message, history.messages[1]]) {
      expect(message?.citations).toEqual([{ title: allowed.title, excerpt: allowed.excerpt, kind: "authorized" }]);
      expect(message).not.toHaveProperty("displayAck");
    }
    expect(JSON.stringify([snapshot, history])).not.toContain("private-");
  });

  it("adds the marker to a source-free model run snapshot", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(
      generationRunFixture(),
    );

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message).toMatchObject({
      text: "A general answer.",
      sourceDisclosure: "general_model",
      citations: [],
    });
    expect(
      mocks.generationRun.findFirst.mock.calls[0]![0].include,
    ).not.toHaveProperty("memoryUseRun");
  });

  it("does not expose a retryable failed attempt as an SSE terminal state", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      status: GenerationRunStatus.FAILED,
      errorCode: "provider_failed",
      errorMessage: "first attempt failed",
      outputMessage: null,
      conversation: {
        outboxEvents: [{ status: "PENDING", processedAt: null }],
      },
    }));

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot).toMatchObject({ id: "run-1", status: "processing" });
    expect(snapshot).not.toHaveProperty("errorCode");
    expect(snapshot).not.toHaveProperty("errorMessage");
  });

  it("marks an unverified tool fallback for the dedicated footer", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      outputMessage: outputMessageFixture({
        content: { intent: "turn_plan_v3_stable_general_fallback" },
      }),
    }));

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message).toMatchObject({
      text: "A general answer.",
      sourceDisclosure: "unverified_tool_fallback",
    });
  });

  it("moves a legacy inline tool-fallback disclosure into the footer marker", async () => {
    const legacyDisclosure =
      "来源说明：外部工具本轮未执行，以下内容由通用模型根据已有知识概括；未核验相关项目或仓库的最新内容，也未引用已授权知识或记忆。";
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      outputMessage: outputMessageFixture({
        text: `${legacyDisclosure}\n\nA2A 是智能体互操作协议。`,
        content: { intent: "compute" },
      }),
    }));

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message).toMatchObject({
      text: "A2A 是智能体互操作协议。",
      sourceDisclosure: "unverified_tool_fallback",
    });
  });

  it("marks a run with an authorized citation using one public source note", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(generationRunFixture({
      outputMessage: outputMessageFixture({
        citations: [{
          title: "Published FAQ",
          excerpt: null,
          memoryUseItem: null,
        }],
      }),
    }));

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message?.sourceDisclosure)
      .toBe("authorized_knowledge_or_memory");
  });

  it.each([
    {
      name: "a deterministic fallback",
      overrides: {
        contextSnapshot: {
          runtimeOutcome: {
            version: 1,
            mode: "fallback",
            fallbackReason: "model_unavailable",
          },
        },
      },
    },
  ])("does not mark a run with $name", async ({ overrides }) => {
    mocks.generationRun.findFirst.mockResolvedValue(
      generationRunFixture(overrides),
    );

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message).not.toHaveProperty("sourceDisclosure");
  });

  it("hides a persisted answer after its memory delivery fence is revoked", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(
      generationRunFixture({
        outputMessage: outputMessageFixture({
          deliveryStatus: MessageDeliveryStatus.CANCELED,
          failureCode: "generation_memory_delivery_source_revoked",
          text: "A personalized answer that must not be exposed.",
          citations: [{
            title: "本人历史信息",
            excerpt: null,
            memoryUseItem: { id: "use-item-1" },
          }],
        }),
      }),
    );

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot).toMatchObject({
      id: "run-1",
      status: "canceled",
    });
    expect(snapshot).not.toHaveProperty("message");
  });

  it("marks a deterministic current-episode recall as same-conversation context", async () => {
    mocks.generationRun.findFirst.mockResolvedValue(
      generationRunFixture({
        contextSnapshot: {
          runtimeOutcome: {
            version: 1,
            mode: "fallback",
            fallbackReason: "policy_fallback",
          },
        },
        outputMessage: outputMessageFixture({
          content: { intent: "conversation_recent_recall" },
          text: "你上一条说的是：中学地理学习计划",
        }),
      }),
    );

    const snapshot = await getPublicGenerationRunSnapshot(publicRunInput);

    expect(snapshot?.message).toMatchObject({
      sourceDisclosure: "same_conversation",
    });
  });

  it("restores the same factual markers in persisted Web history", async () => {
    mocks.conversation.findFirst.mockResolvedValue({
      state: "WAITING_USER",
      freeRepliesUsed: 4,
      assignments: [],
      episodes: [],
      delegationTasks: [],
      messages: [
        historyMessageFixture({
          id: "revoked-memory-output",
          deliveryStatus: MessageDeliveryStatus.CANCELED,
          failureCode: "generation_memory_delivery_source_revoked",
          text: "A personalized answer that must remain hidden.",
        }),
        historyMessageFixture({
          id: "operator",
          senderType: MessageSenderType.OPERATOR,
        }),
        historyMessageFixture({
          id: "cited",
          citations: [{
            title: "本人历史信息",
            excerpt: null,
            memoryUseItem: null,
          }],
        }),
        historyMessageFixture({
          id: "injected",
          outputForGenerationRuns: [{
            contextSnapshot: modelRuntimeOutcome,
            inputMessage: { clientMessageId: "visitor-message-injected" },
            memoryUseRun: { items: [{ id: "use-item-2" }] },
          }],
        }),
        historyMessageFixture({ id: "general-model" }),
      ],
    });

    const history = await getPublicConversationHistory({
      representativeSlug: "delegate",
      audienceIdentityId: "identity-1",
      audienceId: "audience-1",
    });

    expect(history.messages.map((message) => ({
      id: message.id,
      sourceDisclosure: message.sourceDisclosure,
    }))).toEqual([
      { id: "general-model", sourceDisclosure: "general_model" },
      { id: "injected", sourceDisclosure: "general_model" },
      { id: "cited", sourceDisclosure: "authorized_knowledge_or_memory" },
      { id: "operator", sourceDisclosure: undefined },
    ]);
    expect(
      mocks.conversation.findFirst.mock.calls[0]![0].include.messages.include
        .outputForGenerationRuns.select,
    ).not.toHaveProperty("memoryUseRun");
    expect(
      mocks.conversation.findFirst.mock.calls[0]![0].include.messages.include
        .outputForGenerationRuns.select.inputMessage.select,
    ).toEqual({ clientMessageId: true });
    expect(history.messages.find((message) => message.id === "injected"))
      .toMatchObject({
        generationInputClientMessageId: "visitor-message-injected",
      });
    expect(JSON.stringify(history)).not.toContain(
      "A personalized answer that must remain hidden.",
    );
  });

  it("loads the newest bounded message window and returns it chronologically", async () => {
    mocks.conversation.findFirst.mockResolvedValue({
      state: "WAITING_USER",
      freeRepliesUsed: 4,
      assignments: [],
      episodes: [],
      delegationTasks: [],
      messages: [
        historyMessageFixture({
          id: "newest",
          text: "最新回复",
          createdAt: new Date("2026-08-19T01:27:25.000Z"),
        }),
        historyMessageFixture({
          id: "previous",
          senderType: MessageSenderType.AUDIENCE,
          text: "最新问题",
          createdAt: new Date("2026-08-19T01:27:07.000Z"),
        }),
      ],
    });

    const history = await getPublicConversationHistory({
      representativeSlug: "delegate",
      audienceIdentityId: "identity-1",
      audienceId: "audience-1",
      limit: 2,
    });

    expect(
      mocks.conversation.findFirst.mock.calls[0]![0].include.messages,
    ).toMatchObject({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 2,
    });
    expect(history.messages.map((message) => message.id)).toEqual([
      "previous",
      "newest",
    ]);
  });

  it("does not expose the retired Planner or Delegation progress contract", async () => {
    mocks.conversation.findFirst.mockResolvedValue({
      state: "WAITING_USER",
      freeRepliesUsed: 1,
      assignments: [],
      episodes: [],
      messages: [historyMessageFixture({
        id: "latest-audience-message",
        senderType: MessageSenderType.AUDIENCE,
      })],
      generationRuns: [],
    });

    const history = await getPublicConversationHistory({
      representativeSlug: "delegate",
      audienceIdentityId: "identity-1",
      audienceId: "audience-1",
    });

    expect(history).not.toHaveProperty("taskProgress");
    expect(history).not.toHaveProperty("turnProgress");
  });

});

const publicRunInput = {
  representativeSlug: "delegate",
  runId: "run-1",
  audienceIdentityId: "identity-1",
  audienceId: "audience-1",
};

const modelRuntimeOutcome = {
  runtimeOutcome: { version: 1, mode: "model" },
};

function generationRunFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    status: GenerationRunStatus.COMPLETED,
    startedAt: new Date("2026-08-05T02:59:00.000Z"),
    errorCode: null,
    errorMessage: null,
    contextSnapshot: modelRuntimeOutcome,
    outputMessage: outputMessageFixture(),
    conversation: { outboxEvents: [] },
    delegationTask: null,
    turnPlans: [],
    ...overrides,
  };
}

function outputMessageFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "message-output-1",
    text: "A general answer.",
    content: null,
    deliveryStatus: MessageDeliveryStatus.SENT,
    failureCode: null,
    createdAt: new Date("2026-08-05T03:00:00.000Z"),
    citations: [],
    attachments: [],
    ...overrides,
  };
}

function historyMessageFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "message-output-1",
    senderType: MessageSenderType.REPRESENTATIVE,
    senderDisplayName: "Delegate",
    text: "A general answer.",
    content: null,
    deliveryStatus: MessageDeliveryStatus.SENT,
    failureCode: null,
    createdAt: new Date("2026-08-05T03:00:00.000Z"),
    citations: [],
    attachments: [],
    outputForGenerationRuns: [{
      contextSnapshot: modelRuntimeOutcome,
      inputMessage: { clientMessageId: "visitor-message-1" },
    }],
    ...overrides,
  };
}
