import { demoRepresentative } from "@delegate/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acceptInboundConversationMessage: vi.fn(),
  checkPublicClawHubSkillSelection: vi.fn(),
  buildRepresentativeRuntimeProfile: vi.fn(),
  buildWebAudienceExternalUserId: vi.fn(),
  cookies: vi.fn(),
  deleteArtifactObject: vi.fn(),
  enforcePublicChatNetworkAdmission: vi.fn(),
  enforcePublicChatPrincipalAdmission: vi.fn(),
  runAgent: vi.fn(),
  getPublicRepresentativeRuntime: vi.fn(),
  getUserAgentWalletBalance: vi.fn(),
  resolvePublicAudienceRequestPrincipal: vi.fn(),
  resolvePublicAudienceWalletExternalUserId: vi.fn(),
  resolveWebAudienceContact: vi.fn(),
  resolveWebAudienceConversation: vi.fn(),
  setPublicAudienceSessionCookie: vi.fn(),
  validateInboundConversationPayload: vi.fn(),
  writeArtifactObject: vi.fn(),
  PublicChatRateLimitError: class PublicChatRateLimitError extends Error {
    constructor(
      readonly scope: "network_minute" | "audience_minute" | "representative_day",
      readonly retryAfterSeconds: number,
    ) {
      super("rate limited");
    }
  },
}));

vi.mock("next/headers", () => ({
  cookies: mocks.cookies,
}));

vi.mock("@delegate/model-runtime/v2", async original => ({
  ...await original<typeof import("@delegate/model-runtime/v2")>(), delegateAgentV2: { run: mocks.runAgent },
}));

vi.mock("@delegate/runtime", async (original) => ({
  ...(await original<typeof import("@delegate/runtime")>()),
}));

vi.mock("@delegate/web-data", () => ({
  acceptInboundConversationMessage: mocks.acceptInboundConversationMessage,
  checkPublicClawHubSkillSelection: mocks.checkPublicClawHubSkillSelection,
  AgentWalletReconciliationError: class AgentWalletReconciliationError extends Error {},
  buildRepresentativeRuntimeProfile: mocks.buildRepresentativeRuntimeProfile,
  buildWebAudienceExternalUserId: mocks.buildWebAudienceExternalUserId,
  deleteArtifactObject: mocks.deleteArtifactObject,
  enforcePublicChatNetworkAdmission: mocks.enforcePublicChatNetworkAdmission,
  enforcePublicChatPrincipalAdmission: mocks.enforcePublicChatPrincipalAdmission,
  ConversationIngressValidationError: class ConversationIngressValidationError extends Error {
    readonly statusCode = 422;
  },
  getPublicConversationHistory: vi.fn(),
  getPublicRepresentativeRuntime: mocks.getPublicRepresentativeRuntime,
  getPublicRepresentativeAccess: mocks.getPublicRepresentativeRuntime,
  getUserAgentWalletBalance: mocks.getUserAgentWalletBalance,
  PublicChatRateLimitError: mocks.PublicChatRateLimitError,
  resolvePublicAudienceWalletExternalUserId:
    mocks.resolvePublicAudienceWalletExternalUserId,
  resolveWebAudienceContact: mocks.resolveWebAudienceContact,
  resolveWebAudienceConversation: mocks.resolveWebAudienceConversation,
  ServiceCreditRequiredError: class ServiceCreditRequiredError extends Error {},
  validateInboundConversationPayload: mocks.validateInboundConversationPayload,
  writeArtifactObject: mocks.writeArtifactObject,
}));

vi.mock("../app/reps/[slug]/public-principal", () => ({
  assertPublicAudienceResourceOwner: vi.fn(),
  publicAudiencePrincipalErrorStatus: vi.fn(() => null),
  resolvePublicAudienceRequestPrincipal:
    mocks.resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie: mocks.setPublicAudienceSessionCookie,
}));

import {
  POST as postPublicChat,
  resolvePublicChatClientAddress,
} from "../app/reps/[slug]/chat/route";

const currentDisclosure = {
  enabled: true,
  shortTermMemoryEnabled: true,
  contactMemoryEnabled: true,
  contactMemoryCrossChannelEnabled: false,
  representativeExperienceEnabled: true,
  automaticExtractionEnabled: true,
  retentionDays: 45,
  expiryAction: "ARCHIVE" as const,
  policyRevision: 2,
  fingerprint: "a".repeat(43),
};

describe("public chat memory disclosure boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DATABASE_URL", "");
    mocks.enforcePublicChatNetworkAdmission.mockReset().mockResolvedValue(undefined);
    mocks.enforcePublicChatPrincipalAdmission.mockReset().mockResolvedValue(undefined);
    mocks.cookies.mockResolvedValue({ get: vi.fn() });
    mocks.getPublicRepresentativeRuntime.mockResolvedValue({
      status: "available",
      accessMode: "CREDITS_ONLY",
      setup: {
        id: "rep-1",
        contract: { freeReplyLimit: 5 },
      },
      governedContextEnabled: true,
      governedMemoryDisclosure: currentDisclosure,
    });
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "anonymous",
        audienceId: "audience-1",
        audienceIdentityId: "identity-1",
      },
      sessionState: {
        audienceId: "audience-1",
        sessionToken: "session-token-long-enough-for-test",
        expiresAt: "2026-08-10T00:00:00.000Z",
      },
    });
    mocks.resolveWebAudienceContact.mockResolvedValue({
      id: "contact-1",
      audienceIdentityId: "identity-1",
      displayName: "Visitor",
      username: null,
    });
    mocks.resolveWebAudienceConversation.mockResolvedValue({
      id: "conversation-1",
      audienceIdentityId: "identity-1",
      freeRepliesUsed: 0,
    });
    mocks.buildWebAudienceExternalUserId.mockReturnValue("wallet-user-1");
    mocks.resolvePublicAudienceWalletExternalUserId.mockResolvedValue("wallet-user-1");
    mocks.getUserAgentWalletBalance.mockResolvedValue(null);
    mocks.validateInboundConversationPayload.mockImplementation(
      (input: { attachments?: unknown[] }) => input.attachments ?? [],
    );
    mocks.writeArtifactObject.mockResolvedValue(undefined);
    mocks.deleteArtifactObject.mockResolvedValue(undefined);
    mocks.acceptInboundConversationMessage.mockResolvedValue({
      heldForOperator: false,
      run: { id: "run-1" },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a stale revision and fingerprint before any identity, write, or processing side effect", async () => {
    const response = await postPublicChat(
      publicChatRequest({
        policyRevision: 1,
        fingerprint: "b".repeat(43),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Memory policy changed. Review the updated disclosure before sending.",
      code: "memory_disclosure_stale",
      governedMemoryDisclosure: currentDisclosure,
    });
    expectNoPostDisclosureSideEffects();
  });

  it("fails closed when the client omits or malforms its disclosure proof", async () => {
    const missingResponse = await postPublicChat(
      publicChatRequest(undefined),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    expect(missingResponse.status).toBe(409);
    expectNoPostDisclosureSideEffects();

    const malformedResponse = await postPublicChat(
      publicChatRequest({
        policyRevision: 2,
        fingerprint: "not-a-sha256-fingerprint",
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    expect(malformedResponse.status).toBe(409);
    expectNoPostDisclosureSideEffects();
  });

  it("rejects the prior extraction disclosure after contact memory is disabled", async () => {
    const disabledDisclosure = {
      enabled: false,
      shortTermMemoryEnabled: false,
      contactMemoryEnabled: false,
      contactMemoryCrossChannelEnabled: false,
      representativeExperienceEnabled: false,
      automaticExtractionEnabled: false,
      retentionDays: null,
      expiryAction: null,
      policyRevision: 3,
      fingerprint: "c".repeat(43),
    };
    mocks.getPublicRepresentativeRuntime.mockResolvedValue({
      status: "available",
      accessMode: "CREDITS_ONLY",
      setup: {
        id: "rep-1",
        contract: { freeReplyLimit: 5 },
      },
      governedContextEnabled: false,
      governedMemoryDisclosure: disabledDisclosure,
    });

    const response = await postPublicChat(
      publicChatRequest({
        policyRevision: currentDisclosure.policyRevision,
        fingerprint: currentDisclosure.fingerprint,
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(expect.objectContaining({
      code: "memory_disclosure_stale",
      governedMemoryDisclosure: expect.objectContaining({
        contactMemoryEnabled: false,
        automaticExtractionEnabled: false,
      }),
    }));
    expectNoPostDisclosureSideEffects();
  });

  it.each([
    { configured: false, modelEnabled: true },
    { configured: false, modelEnabled: false },
    { configured: true, modelEnabled: true },
  ])("never rebuilds a workspace from the public profile during a database outage (configured=$configured, modelEnabled=$modelEnabled)", async ({ configured, modelEnabled }) => {
    vi.stubEnv("DELEGATE_MODEL_ENABLED", String(modelEnabled));
    vi.stubEnv("DATABASE_URL", configured ? "postgresql://delegate.test/delegate" : "");
    vi.stubEnv("DELEGATE_V2_MODEL_ID", "fixture");
    vi.stubEnv("DELEGATE_V2_MODEL_BASE_URL", "https://fixture.invalid/v1");
    vi.stubEnv("DELEGATE_V2_MODEL_API_KEY", "fixture");
    const setup = { id: demoRepresentative.id, name: "CARD_NAME", tagline: "CARD_ROLE", tone: "CARD_TONE",
      languages: ["CARD_LANGUAGE"], handoffPrompt: "CARD_HANDOFF", contract: { freeReplyLimit: 5 } };
    mocks.getPublicRepresentativeRuntime.mockResolvedValueOnce({ status: "available", setup,
      accessMode: "CREDITS_ONLY", governedContextEnabled: true, governedMemoryDisclosure: currentDisclosure });
    mocks.buildRepresentativeRuntimeProfile.mockReturnValue(setup);
    mocks.resolveWebAudienceContact.mockRejectedValueOnce(new Error("P1001"));
    mocks.runAgent.mockResolvedValue({ status: "completed", text: "Demo" });
    const logger = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await postPublicChat(publicChatRequest({ policyRevision: currentDisclosure.policyRevision,
        fingerprint: currentDisclosure.fingerprint }), { params: Promise.resolve({ slug: demoRepresentative.slug }) });
      if (configured) {
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(mocks.runAgent).not.toHaveBeenCalled();
      } else if (!modelEnabled) {
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: "pi_model_unavailable" });
        expect(mocks.runAgent).not.toHaveBeenCalled();
      } else {
        expect(res.status).toBe(200);
        expect(mocks.runAgent).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(mocks.runAgent.mock.calls[0])).not.toContain("CARD_");
        expect(mocks.runAgent.mock.calls[0]![0].tools).toEqual([]);
      }
    } finally {
      logger.mockRestore();
    }
  });

  describe("workbench message length", () => {
    const selection = "$@author/polish~" + "1".repeat(64) + " ";
    const post = (message: string) => postPublicChat(
      publicChatRequest(currentDisclosure, message),
      { params: Promise.resolve({ slug: "1234567" }) },
    );

    it.each(["", selection, "$@author/polish\r\n"])("accepts 2000 characters with prefix %j and preserves the wire message", async prefix => {
      const message = prefix + "问".repeat(2000);
      if (prefix) mocks.checkPublicClawHubSkillSelection.mockResolvedValueOnce(true);
      const response = await post(message);
      expect(response.status).toBe(202);
      if (prefix) expect(mocks.checkPublicClawHubSkillSelection).toHaveBeenCalledWith(expect.anything(), message);
      expect(mocks.acceptInboundConversationMessage).toHaveBeenCalledWith(expect.objectContaining({ text: message }));
    });

    it.each(["", selection])("rejects 2001 characters with prefix %j before accessing visitor data", async prefix => {
      const response = await post(prefix + "问".repeat(2001));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "message_too_long" });
      expectNoPostDisclosureSideEffects();
    });

    it("does not exempt malformed choices or unbounded separator padding from the limit", async () => {
      for (const prefix of ["$@author/polish~bad ", selection + " ".repeat(2000)]) {
        const response = await post(prefix + "问".repeat(2000));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "message_too_long" });
      }
      expectNoPostDisclosureSideEffects();
    });

    it("still rejects an unavailable skill even when its prompt fits the limit", async () => {
      mocks.checkPublicClawHubSkillSelection.mockResolvedValueOnce(false);
      const response = await post(selection + "问".repeat(2000));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "skill_selection_unavailable" });
      expect(mocks.acceptInboundConversationMessage).not.toHaveBeenCalled();
    });
  });

  it("asks for a refresh if the skill choice changes after preflight", async () => {
    const { ConversationIngressValidationError } = await import("@delegate/web-data");
    mocks.checkPublicClawHubSkillSelection.mockResolvedValueOnce(true);
    mocks.acceptInboundConversationMessage.mockRejectedValueOnce(new ConversationIngressValidationError("skill_selection_unavailable"));
    const response = await postPublicChat(publicChatRequest({
      policyRevision: currentDisclosure.policyRevision, fingerprint: currentDisclosure.fingerprint,
    }, "$@author/polish~" + "1".repeat(64) + " rewrite"), { params: Promise.resolve({ slug: "delegate" }) });
    expect(mocks.checkPublicClawHubSkillSelection).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "skill_selection_unavailable", error: expect.stringContaining("Refresh") });
    expect(mocks.runAgent).not.toHaveBeenCalled();
  });

  it("accepts an exact current proof and only then enters the message pipeline", async () => {
    const response = await postPublicChat(
      publicChatRequest({
        policyRevision: currentDisclosure.policyRevision,
        fingerprint: currentDisclosure.fingerprint,
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(202);
    expect(mocks.resolvePublicAudienceRequestPrincipal).toHaveBeenCalledTimes(1);
    expect(mocks.resolveWebAudienceContact).toHaveBeenCalledTimes(1);
    expect(mocks.resolveWebAudienceConversation).toHaveBeenCalledTimes(1);
    expect(mocks.acceptInboundConversationMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        representativeSlug: "delegate",
        conversationId: "conversation-1",
        text: "hello",
        walletBilling: expect.objectContaining({
          accessMode: "CREDITS_ONLY",
          freeReplyLimit: 5,
        }),
      }),
    );
  });

  it("uploads validated multipart attachments and binds only trusted object keys to the message", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://delegate.test/delegate");
    const form = new FormData();
    form.set("message", "请查看附件");
    form.set("clientMessageId", "message-with-file");
    form.set("memoryDisclosure", JSON.stringify({
      policyRevision: currentDisclosure.policyRevision,
      fingerprint: currentDisclosure.fingerprint,
    }));
    form.append(
      "attachments",
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );

    const response = await postPublicChat(
      new Request("http://localhost/reps/delegate/chat", {
        method: "POST",
        body: form,
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(202);
    expect(mocks.writeArtifactObject).toHaveBeenCalledWith({
      objectKey: expect.stringMatching(
        /^conversation-inputs\/rep-1\/[a-f0-9]{64}\/0-[a-f0-9]{64}$/u,
      ),
      body: Buffer.from("hello"),
      contentType: "text/plain",
    });
    expect(mocks.acceptInboundConversationMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "请查看附件",
        attachments: [expect.objectContaining({
          fileName: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          checksum: expect.stringMatching(/^[a-f0-9]{64}$/u),
          objectKey: expect.stringContaining("conversation-inputs/rep-1/"),
        })],
      }),
    );
    expect(mocks.deleteArtifactObject).not.toHaveBeenCalled();
  });

  it("cleans only the retry upload when replaying an accepted message", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://delegate.test/delegate");
    const send = () => {
      const form = new FormData();
      form.set("message", "请查看附件");
      form.set("clientMessageId", "retry-with-file");
      form.set("memoryDisclosure", JSON.stringify({
        policyRevision: currentDisclosure.policyRevision, fingerprint: currentDisclosure.fingerprint,
      }));
      form.append("attachments", new File(["same file"], "notes.txt", { type: "text/plain" }));
      return postPublicChat(new Request("http://localhost/reps/delegate/chat", {
        method: "POST", body: form,
      }), { params: Promise.resolve({ slug: "delegate" }) });
    };
    expect((await send()).status).toBe(202);
    mocks.acceptInboundConversationMessage.mockResolvedValueOnce({
      heldForOperator: false, run: { id: "run-1" }, message: { id: "message-1" }, replayed: true,
    });
    expect((await send()).status).toBe(202);
    const first = mocks.writeArtifactObject.mock.calls[0]![0].objectKey;
    const second = mocks.writeArtifactObject.mock.calls[1]![0].objectKey;
    expect(second).not.toBe(first);
    expect(mocks.deleteArtifactObject).toHaveBeenCalledExactlyOnceWith(second);
  });

  it("rejects a network burst before minting an anonymous principal", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://delegate.test/delegate");
    mocks.enforcePublicChatNetworkAdmission.mockRejectedValue(
      new mocks.PublicChatRateLimitError("network_minute", 17),
    );

    const response = await postPublicChat(
      publicChatRequest({
        policyRevision: currentDisclosure.policyRevision,
        fingerprint: currentDisclosure.fingerprint,
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    expect(await response.json()).toEqual(expect.objectContaining({
      code: "public_chat_rate_limited",
      scope: "network_minute",
    }));
    expect(mocks.getPublicRepresentativeRuntime).not.toHaveBeenCalled();
    expect(mocks.resolvePublicAudienceRequestPrincipal).not.toHaveBeenCalled();
    expect(mocks.acceptInboundConversationMessage).not.toHaveBeenCalled();
  });

  it("rejects an audience burst before resolving chat resources", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://delegate.test/delegate");
    mocks.enforcePublicChatPrincipalAdmission.mockRejectedValue(
      new mocks.PublicChatRateLimitError("audience_minute", 9),
    );

    const response = await postPublicChat(
      publicChatRequest({
        policyRevision: currentDisclosure.policyRevision,
        fingerprint: currentDisclosure.fingerprint,
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(429);
    expect(mocks.resolvePublicAudienceRequestPrincipal).toHaveBeenCalledTimes(1);
    expect(mocks.resolveWebAudienceContact).not.toHaveBeenCalled();
    expect(mocks.acceptInboundConversationMessage).not.toHaveBeenCalled();
  });

  it("only accepts an explicitly trusted client-address header", () => {
    const defaultRequest = new Request("https://delegate.test/chat", {
      headers: {
        "x-forwarded-for": "198.51.100.2, 10.0.0.1",
        "x-real-ip": "203.0.113.7",
      },
    });
    expect(resolvePublicChatClientAddress(defaultRequest)).toBe("203.0.113.7");

    vi.stubEnv("PUBLIC_CHAT_CLIENT_IP_HEADER", "x-forwarded-for");
    expect(resolvePublicChatClientAddress(defaultRequest)).toBe("198.51.100.2");
    expect(resolvePublicChatClientAddress(new Request("https://delegate.test/chat")))
      .toBe("unresolved");
  });
});

function publicChatRequest(
  memoryDisclosure:
    | { policyRevision: number | null; fingerprint: string }
    | undefined,
  message = "hello",
) {
  return new Request("http://localhost/reps/delegate/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message,
      clientMessageId: "message-1",
      ...(memoryDisclosure ? { memoryDisclosure } : {}),
    }),
  });
}

function expectNoPostDisclosureSideEffects() {
  expect(mocks.cookies).not.toHaveBeenCalled();
  expect(mocks.resolvePublicAudienceRequestPrincipal).not.toHaveBeenCalled();
  expect(mocks.resolveWebAudienceContact).not.toHaveBeenCalled();
  expect(mocks.resolveWebAudienceConversation).not.toHaveBeenCalled();
  expect(mocks.resolvePublicAudienceWalletExternalUserId).not.toHaveBeenCalled();
  expect(mocks.getUserAgentWalletBalance).not.toHaveBeenCalled();
  expect(mocks.acceptInboundConversationMessage).not.toHaveBeenCalled();
  expect(mocks.buildRepresentativeRuntimeProfile).not.toHaveBeenCalled();
  expect(mocks.runAgent).not.toHaveBeenCalled();
}
