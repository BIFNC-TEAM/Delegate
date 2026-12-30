import { resolvePublicChatClientAddress } from "../public-client-address";
import { publicCheckoutScope, publicDraftScope } from "../public-checkout-scope";
import { isCsv } from "../csv-file";
import { withLocalTrace, localTraceEvent, localTraceEventLazy, markLocalTraceSensitive } from "@delegate/runtime/local-trace";
import { createHash, randomUUID } from "node:crypto";

import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { demoRepresentative } from "@delegate/domain";
import { publicSkillSelectionPrefix } from "@delegate/web-data/public-skill-selection";
import { parseTaskControlCommand } from "@delegate/runtime";
import {
  createV2ModelBindingFromEnv,
  delegateAgentV2,
} from "@delegate/model-runtime/v2";
import {
  acceptInboundConversationMessage,
  controlPublicAudienceTask,
  AgentWalletReconciliationError,
  buildWebAudienceExternalUserId,
  checkPublicClawHubSkillSelection,
  ConversationIngressValidationError,
  getUserAgentWalletBalance,
  getPublicConversationHistory,
  getPublicRepresentativeAccess,
  getPublicRepresentativeRuntime,
  resolvePublicAudienceWalletExternalUserId,
  enforcePublicChatNetworkAdmission,
  enforcePublicChatPrincipalAdmission,
  deleteArtifactObject,
  PublicChatRateLimitError,
  findWebAttachmentReplay,
  resolveWebAudienceContact,
  resolveWebAudienceConversation,
  ServiceCreditRequiredError,
  validateInboundConversationPayload,
  writeArtifactObject,
  type PublicAudiencePrincipal,
} from "@delegate/web-data";

import {
  deriveTierUsage,
  normalizePublicChatRequest,
  publicMemoryDisclosureMatches,
  resolvePublicChatTier,
} from "../public-chat";
import {
  assertPublicAudienceResourceOwner,
  publicAudiencePrincipalErrorStatus,
  type PublicAudienceRequestPrincipal,
  resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie,
} from "../public-principal";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const runtime = await getPublicRepresentativeAccess(slug);
  if (runtime.status !== "available") return publicRuntimeError(runtime.status);

  try {
    const audienceRequest = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug,
      cookieStore: await cookies(),
    });
    const { principal, sessionState } = audienceRequest;
    const changed = checkChatScope(request, slug, audienceRequest, false);
    if (changed) return changed;
    let history = { state: "new", humanActive: false, freeRepliesUsed: 0, messages: [] as Array<unknown> };
    try {
      history = await getPublicConversationHistory({
        representativeSlug: slug,
        audienceIdentityId: principal.audienceIdentityId,
        audienceId: principal.audienceId,
      });
    } catch (error) {
    localTraceEvent("http.error", { error });
      if (!shouldUseNonPersistentDemoChat(error, slug)) throw error;
    }
    const externalUserId = await resolvePublicWalletExternalUserId({
      principal,
      representativeSlug: slug,
    });

    const response = NextResponse.json({
      ...history,
      usage: await derivePublicWalletUsage({
        representativeId: runtime.setup.id,
        externalUserId,
        freeRepliesUsed: history.freeRepliesUsed,
        freeReplyLimit: runtime.setup.contract.freeReplyLimit,
        accessMode: runtime.accessMode,
      }),
    });
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Delegate-Draft-Scope", publicDraftScope(slug, sessionState.audienceId));
    setPublicAudienceSessionCookie(response, request, slug, sessionState);
    return response;
  } catch (error) {
    localTraceEvent("http.error", { error });
    const principalError = publicPrincipalErrorResponse(error);
    if (principalError) return principalError;
    const reconciliationError = walletReconciliationErrorResponse(error);
    if (reconciliationError) return reconciliationError;
    throw error;
  }
}

export async function POST(request: Request, context: { params: Promise<{ slug: string }> }) {
  const { slug } = await context.params;
  return withLocalTrace("http", { slug, method: "POST" }, async () => {
    localTraceEvent("http.received", { contentType: request.headers.get("content-type"), contentLength: request.headers.get("content-length") });
    const response = await postChat(request, context);
    await localTraceEventLazy("http.response", async () => ({ status: response.status, body: await response.clone().json().catch(() => null) }));
    return response;
  });
}

async function postChat(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const declaredLength = Number.parseInt(
      request.headers.get("content-length") ?? "0",
      10,
    );
    if (Number.isFinite(declaredLength) && declaredLength > 21 * 1024 * 1024) {
      return privateJson(
        {
          error: "Chat request exceeds the 21 MB transport limit.",
          code: "chat_payload_too_large",
        },
        413,
      );
    }
    if (process.env.DATABASE_URL?.trim()) {
      await enforcePublicChatNetworkAdmission({
        clientAddress: resolvePublicChatClientAddress(request),
      });
    }
    const { body, attachmentFiles } = await readPublicChatRequest(request);
    if (body.message.startsWith("$@")) markLocalTraceSensitive();
    localTraceEvent("http.parsed", { body, attachments: attachmentFiles.map(file => ({ name: file.name, size: file.size, type: file.type })) });
    const numericSlug = /^\d{7}$/.test(slug);
    if (numericSlug) {
      // Exempt only the skill selector and one delimiter. Extra whitespace
      // counts against the prompt limit, and admission still checks the full wire message.
      const prefix = publicSkillSelectionPrefix.exec(body.message)?.[0];
      const prefixLength = prefix ? prefix.trimEnd().length + (prefix.endsWith("\r\n") ? 2 : 1) : 0;
      if (body.message.length - prefixLength > 2000) {
        return privateJson({ error: "单条消息不能超过 2000 字。", code: "message_too_long" }, 400);
      }
    }
    if (!body.message && (!numericSlug || !attachmentFiles.length)) {
      return privateJson({ error: "Message is required." }, 400);
    }
    const control = parseTaskControlCommand(body.message);
    if (control) {
      if (attachmentFiles.length) return privateJson({ error: "Task controls do not accept attachments.", code: "task_control_attachments_not_allowed" }, 400);
      const audienceRequest = await resolvePublicAudienceRequestPrincipal({ representativeSlug: slug, cookieStore: await cookies() });
      const changed = checkChatScope(request, slug, audienceRequest, false);
      if (changed) return changed;
      await audienceRequest.revalidate();
      const result = await controlPublicAudienceTask({ representativeSlug: slug, audienceIdentityId: audienceRequest.principal.audienceIdentityId, audienceId: audienceRequest.principal.audienceId, ...control });
      const response = privateJson({
        status: "completed",
        reply: { role: "assistant", text: result.text,
          ...("attachments" in result ? { attachments: result.attachments } : {}) },
        taskControl: { outcome: result.outcome, tasks: result.tasks },
      }, 200);
      setPublicAudienceSessionCookie(response, request, slug, audienceRequest.sessionState);
      return response;
    }
    const runtime = await getPublicRepresentativeRuntime(slug);
    if (runtime.status !== "available") return publicRuntimeError(runtime.status);
    const workbench = numericSlug && runtime.setup.id.startsWith("onboarding-");
    if (workbench && attachmentFiles.some(isCsv)) {
      return privateJson({ error: "请登录后使用 CSV 文件任务入口单独上传。", code: "csv_requires_file_task" }, 400);
    }
    if (!body.message) {
      if (!workbench) return privateJson({ error: "Message is required." }, 400);
      // The conversation store requires text. Keep attachment-only turns neutral.
      body.message = "[附件]";
    }
    if (!publicMemoryDisclosureMatches(
      body.memoryDisclosure,
      runtime.governedMemoryDisclosure,
    )) {
      return privateJson(
        {
          error: "Memory policy changed. Review the updated disclosure before sending.",
          code: "memory_disclosure_stale",
          governedMemoryDisclosure: runtime.governedMemoryDisclosure,
        },
        409,
      );
    }

    const { principal, sessionState, v2ApprovalAuth } =
      await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug,
      cookieStore: await cookies(),
    });

    const changed = checkChatScope(request, slug, { principal, sessionState }, attachmentFiles.length > 0);
    if (changed) return changed;

    if (process.env.DATABASE_URL?.trim()) {
      await enforcePublicChatPrincipalAdmission({
        representativeId: runtime.setup.id,
        audienceIdentityId: principal.audienceIdentityId,
      });
    }

    let replayOnly = false;
    if (body.message.startsWith("$@")) {
      const validSelection = await checkPublicClawHubSkillSelection({
        representativeSlug: slug,
        audienceIdentityId: principal.audienceIdentityId,
        audienceId: principal.audienceId,
      }, body.message).catch(() => false);
      // A committed attachment can outlive the catalog that signed its selector.
      // Compare its bytes under the conversation lock without writing another object.
      replayOnly = !validSelection && workbench && attachmentFiles.length > 0 && !!body.clientMessageId;
      if (!validSelection && !replayOnly) {
        const unavailable = privateJson({ error: "The selected skill is unavailable.", code: "skill_selection_unavailable" }, 409);
        setPublicAudienceSessionCookie(unavailable, request, slug, sessionState);
        return unavailable;
      }
    }

    try {
      const prior = replayOnly && body.clientMessageId ? await findWebAttachmentReplay({
        representativeId: runtime.setup.id,
        audienceId: principal.audienceId,
        audienceIdentityId: principal.audienceIdentityId,
        clientMessageId: body.clientMessageId,
      }) : null;
      if (replayOnly && !prior?.contact) {
        throw new ConversationIngressValidationError("skill_selection_unavailable", 409);
      }
      const contact = prior?.contact ?? await resolveWebAudienceContact({
        representativeId: runtime.setup.id,
        representativeSlug: slug,
        audienceId: principal.audienceId,
      });
      assertPublicAudienceResourceOwner(
        principal,
        contact.audienceIdentityId,
      );
      const conversation = prior ?? await resolveWebAudienceConversation({
        representativeId: runtime.setup.id,
        contactId: contact.id,
        audienceId: principal.audienceId,
      });
      assertPublicAudienceResourceOwner(
        principal,
        conversation.audienceIdentityId,
      );
      const clientMessageId =
        body.clientMessageId || `web:${principal.audienceId}:${Date.now()}`;
      if (attachmentFiles.length && !process.env.DATABASE_URL?.trim()) {
        return privateJson(
          {
            error: "Attachments require the persistent conversation service.",
            code: "attachments_unavailable",
          },
          503,
        );
      }
      const externalUserId = await resolvePublicWalletExternalUserId({
        principal,
        representativeSlug: slug,
      });
      let accepted: Awaited<ReturnType<typeof acceptInboundConversationMessage>>;
      let uploadedAttachments: Awaited<ReturnType<typeof preparePublicChatAttachments>> = [];
      try {
        uploadedAttachments = await preparePublicChatAttachments({
          replayOnly,
          representativeId: runtime.setup.id,
          audienceIdentityId: principal.audienceIdentityId,
          clientMessageId,
          message: body.message,
          files: attachmentFiles,
        });
        accepted = await acceptInboundConversationMessage({
          representativeSlug: slug,
          conversationId: conversation.id,
          ...(replayOnly ? { replayOnly: true } : {}),
          text: body.message,
          senderId: principal.audienceId,
          ...(principal.sourceIdentityLinkId
            ? { sourceIdentityLinkId: principal.sourceIdentityLinkId, ...(v2ApprovalAuth ? { v2ApprovalAuth } : {}) }
            : {}),
          senderDisplayName:
            contact.displayName || contact.username || "Web visitor",
          clientMessageId,
          channel: "web",
          ...(uploadedAttachments.length
            ? { attachments: uploadedAttachments }
            : {}),
          walletBilling: {
            externalUserId,
            representativeId: runtime.setup.id,
            accessMode: runtime.accessMode,
            freeReplyLimit: runtime.setup.contract.freeReplyLimit,
            tokenAmount: 1,
            idempotencyKey: `public_chat:${conversation.id}:${clientMessageId}:reserve`,
          },
        });
        if (accepted.replayed && !replayOnly) await cleanupPublicChatAttachments(uploadedAttachments);
      } catch (acceptError) {
        if (!replayOnly) await cleanupPublicChatAttachments(uploadedAttachments);
        if (acceptError instanceof ServiceCreditRequiredError) {
          const usage = await derivePublicWalletUsage({
            representativeId: runtime.setup.id,
            externalUserId,
            freeRepliesUsed: acceptError.effectiveFreeRepliesUsed,
            freeReplyLimit: runtime.setup.contract.freeReplyLimit,
            accessMode: runtime.accessMode,
          });
          const response = privateJson(
            {
              error: acceptError.message,
              code: "service_credit_required",
              tier: resolvePublicChatTier(usage),
              usage,
            },
            402,
          );
          setPublicAudienceSessionCookie(
            response,
            request,
            slug,
            sessionState,
          );
          return response;
        }
        throw acceptError;
      }
      const usage = await derivePublicWalletUsage({
        representativeId: runtime.setup.id,
        externalUserId,
        freeRepliesUsed: conversation.freeRepliesUsed,
        freeReplyLimit: runtime.setup.contract.freeReplyLimit,
        accessMode: runtime.accessMode,
      });
      const response = NextResponse.json(
        {
          status: accepted.heldForOperator ? "waiting_human" : "queued",
          heldForOperator: accepted.heldForOperator,
          ...(accepted.run ? { runId: accepted.run.id } : {}),
          tier: resolvePublicChatTier(usage),
          usage,
        },
        { status: 202 },
      );
      response.headers.set("Cache-Control", "private, no-store");
      setPublicAudienceSessionCookie(
        response,
        request,
        slug,
        sessionState,
      );
      return response;
    } catch (error) {
    localTraceEvent("http.error", { error });
      if (!shouldUseNonPersistentDemoChat(error, slug)) throw error;
    }

    // The offline demo has no published workspace. A profile is display data.
    const usage = deriveTierUsage({
      freeRepliesUsed: 0,
      freeReplyLimit: runtime.setup.contract.freeReplyLimit,
    });
    const modelBinding = createV2ModelBindingFromEnv();
    if (!modelBinding.ok) {
      return privateJson({
        error: modelBinding.reason,
        code: "pi_model_unavailable",
      }, 503);
    }
    if (runtime.setup.agentBehavior?.answerScope === "owner_and_domain" || runtime.setup.agentBehavior?.knowledgePolicy === "domain_only") {
      return privateJson({ error: "The configured mandatory review is not available in V2.", code: "agent_policy_unavailable" }, 503);
    }
    const requestId = `demo-${principal.audienceId}-${Date.now()}`;
    const timezone = process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai";
    const piResult = await delegateAgentV2.run({
      requestId, sessionId: principal.audienceId, scope: requestId, userText: body.message, timezone,
      model: modelBinding.binding, tools: [], authorize: async () => undefined,
      context: { traceId: requestId, runId: requestId, sessionId: principal.audienceId, timezone, attachments: [], idempotencyKey: requestId },
      instructions: "This nonpersistent demo has no knowledge or execution tools. Explain unavailable capabilities and never imply a real lookup or action.",
      budget: { activeMs: 30000, finalReserveMs: 5000, modelTurns: 2 },
    });
    if (piResult.status === "failed" || piResult.status === "cancelled") {
      return privateJson({
        error: piResult.error ?? "Pi Agent did not complete the response.",
        code: piResult.status === "cancelled" ? "pi_run_cancelled" : "pi_run_failed",
      }, piResult.status === "cancelled" ? 499 : 502);
    }
    const response = NextResponse.json({
      status: piResult.status,
      reply: {
        role: "assistant",
        text: piResult.text,
        sourceDisclosure: "general_model",
      },
      tier: resolvePublicChatTier(usage),
      usage,
    });
    response.headers.set("Cache-Control", "private, no-store");
    setPublicAudienceSessionCookie(response, request, slug, sessionState);
    return response;
  } catch (error) {
    localTraceEvent("http.error", { error });
    if (error instanceof Error && error.message === "public_task_control_conflict") return privateJson({ error: "Task state changed. Check its current state before trying again.", code: "task_control_conflict" }, 409);
    if (error instanceof ConversationIngressValidationError) {
      if (error.message === "skill_selection_unavailable") {
        return privateJson({ error: "The selected skill is unavailable. Refresh the skill list.", code: error.message }, 409);
      }
      return privateJson(
        {
          error: error.message,
          code: "invalid_chat_payload",
        },
        error.statusCode,
      );
    }
    if (error instanceof PublicChatRateLimitError) {
      const response = privateJson(
        {
          error: "Too many chat requests. Please try again later.",
          code: "public_chat_rate_limited",
          scope: error.scope,
        },
        429,
      );
      response.headers.set("Retry-After", String(error.retryAfterSeconds));
      return response;
    }
    const principalError = publicPrincipalErrorResponse(error);
    if (principalError) return principalError;
    const reconciliationError = walletReconciliationErrorResponse(error);
    if (reconciliationError) return reconciliationError;
    console.error("Failed to accept public chat message.", error);
    return NextResponse.json(
      { error: "Failed to accept chat message." },
      {
        status: 500,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
}

async function readPublicChatRequest(request: Request) {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return {
      body: normalizePublicChatRequest(await request.json()),
      attachmentFiles: [] as File[],
    };
  }
  const form = await request.formData();
  const memoryDisclosureValue = form.get("memoryDisclosure");
  let memoryDisclosure: unknown = null;
  if (typeof memoryDisclosureValue === "string" && memoryDisclosureValue.trim()) {
    try {
      memoryDisclosure = JSON.parse(memoryDisclosureValue);
    } catch {
      memoryDisclosure = null;
    }
  }
  const attachmentFiles = form.getAll("attachments").filter(
    (value): value is File => typeof File !== "undefined" && value instanceof File,
  );
  return {
    body: normalizePublicChatRequest({
      message: form.get("message"),
      clientMessageId: form.get("clientMessageId"),
      memoryDisclosure,
    }),
    attachmentFiles,
  };
}

async function preparePublicChatAttachments(input: {
  replayOnly: boolean;
  representativeId: string;
  audienceIdentityId: string;
  clientMessageId: string;
  message: string;
  files: File[];
}) {
  if (!input.files.length) return [];
  const attachmentDrafts = await Promise.all(input.files.map(async (file) => ({
    fileName: file.name,
    mimeType: resolvePublicChatAttachmentMimeType(file.name, file.type),
    sizeBytes: file.size,
    body: Buffer.from(await file.arrayBuffer()),
  })));
  // Give each attempt its own keys: cleanup of a retry or a conflicting
  // payload must never delete an attachment of the committed message.
  const scopeHash = createHash("sha256")
    .update(randomUUID())
    .update(`${input.representativeId}:${input.audienceIdentityId}:${input.clientMessageId}`)
    .digest("hex");
  const validated = validateInboundConversationPayload({
    representativeSlug: "public-upload-validation",
    conversationId: "public-upload-validation",
    text: input.message,
    clientMessageId: input.clientMessageId,
    channel: "web",
    attachments: attachmentDrafts.map((attachment, index) => ({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      objectKey: `conversation-inputs/${input.representativeId}/${scopeHash}/${index}`,
    })),
  });
  const uploaded: Array<{
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    objectKey: string;
    checksum: string;
  }> = [];
  try {
    for (const [index, attachment] of attachmentDrafts.entries()) {
      const checksum = createHash("sha256").update(attachment.body).digest("hex");
      const objectKey = `${validated[index]!.objectKey}-${checksum}`;
      if (!input.replayOnly) await writeArtifactObject({
        objectKey,
        body: attachment.body,
        contentType: attachment.mimeType,
      });
      uploaded.push({
        fileName: validated[index]!.fileName,
        mimeType: validated[index]!.mimeType,
        sizeBytes: validated[index]!.sizeBytes,
        objectKey,
        checksum,
      });
    }
    return uploaded;
  } catch (error) {
    localTraceEvent("http.error", { error });
    if (!input.replayOnly) await cleanupPublicChatAttachments(uploaded);
    throw error;
  }
}

function resolvePublicChatAttachmentMimeType(
  fileName: string,
  reportedType: string,
) {
  const normalized = reportedType.trim().toLowerCase();
  if (normalized && normalized !== "application/octet-stream") return normalized;
  const extension = fileName.toLowerCase().split(".").pop();
  return extension === "json"
    ? "application/json"
    : extension === "pdf"
      ? "application/pdf"
      : extension === "jpg" || extension === "jpeg"
        ? "image/jpeg"
        : extension === "png"
          ? "image/png"
          : extension === "webp"
            ? "image/webp"
            : extension === "csv"
              ? "text/csv"
              : extension === "md" || extension === "markdown"
                ? "text/markdown"
                : extension === "txt"
                  ? "text/plain"
                  : "application/octet-stream";
}

async function cleanupPublicChatAttachments(
  attachments: Array<{ objectKey: string }>,
) {
  await Promise.allSettled(
    attachments.map((attachment) => deleteArtifactObject(attachment.objectKey)),
  );
}

export { resolvePublicChatClientAddress } from "../public-client-address";

async function derivePublicWalletUsage(input: {
  representativeId: string;
  externalUserId: string;
  freeRepliesUsed: number;
  freeReplyLimit: number;
  accessMode: "FREE" | "TRIAL_THEN_CREDITS" | "CREDITS_ONLY";
}) {
  const balance = process.env.DATABASE_URL?.trim()
    ? await getUserAgentWalletBalance({
        externalUserId: input.externalUserId,
        representativeId: input.representativeId,
      })
    : null;
  return {
    ...deriveTierUsage({
      freeRepliesUsed: input.freeRepliesUsed,
      freeReplyLimit:
        input.accessMode === "CREDITS_ONLY" ? 0 : input.freeReplyLimit,
      serviceCreditsAvailable: balance?.availableTokenAmount ?? 0,
      serviceCreditsReserved: balance?.reservedTokenAmount ?? 0,
      serviceCreditsPurchased: balance?.totalPurchasedTokenAmount ?? 0,
    }),
    accessMode: input.accessMode,
    unlimitedFreeAccess: input.accessMode === "FREE",
  };
}

async function resolvePublicWalletExternalUserId(input: {
  principal: PublicAudiencePrincipal;
  representativeSlug: string;
}) {
  if (!process.env.DATABASE_URL?.trim()) {
    return buildWebAudienceExternalUserId(
      input.representativeSlug,
      input.principal.audienceId,
    );
  }
  return resolvePublicAudienceWalletExternalUserId({
    audienceIdentityId: input.principal.audienceIdentityId,
    representativeSlug: input.representativeSlug,
    audienceId: input.principal.audienceId,
  });
}

// Comparison markers bind a browser draft to the page that displayed it.
// They never replace authentication. Older clients supplied neither marker.
function checkChatScope(
  request: Request, slug: string,
  { principal, sessionState }: Pick<PublicAudienceRequestPrincipal, "principal" | "sessionState">,
  hasFiles: boolean,
) {
  const draft = request.headers.get("X-Delegate-Draft-Scope");
  const account = request.headers.get("X-Delegate-Checkout-Scope");
  if (draft === null && account === null) return null;
  const expectedAccount = principal.mode === "authenticated"
    ? publicCheckoutScope(slug, principal.audienceIdentityId) : "anonymous";
  if (draft === publicDraftScope(slug, sessionState.audienceId) && account === expectedAccount) return null;
  return privateJson(hasFiles
    ? { error: "访客身份已变化，请刷新页面并重新选择附件。", code: "attachment_scope_changed" }
    : { error: "访客身份已变化，请刷新页面后再操作。", code: "chat_scope_changed" }, 409);
}

function privateJson(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function publicRuntimeError(status: Exclude<Awaited<ReturnType<typeof getPublicRepresentativeRuntime>>["status"], "available">) {
  if (status === "not_found") return NextResponse.json({ error: "Representative not found." }, { status: 404 });
  if (status === "paused") return NextResponse.json({ error: "This representative is temporarily paused." }, { status: 423 });
  return NextResponse.json({ error: "This representative is not publicly available." }, { status: 404 });
}

function publicPrincipalErrorResponse(error: unknown) {
  const status = publicAudiencePrincipalErrorStatus(error);
  if (!status) return null;
  return privateJson(
    {
      error:
        status === 401
          ? "Authentication required."
          : "Audience account requires reconciliation.",
    },
    status,
  );
}

function walletReconciliationErrorResponse(error: unknown) {
  if (!(error instanceof AgentWalletReconciliationError)) return null;
  return privateJson(
    {
      error: "Wallet balance requires reconciliation.",
      code: "wallet_reconciliation_required",
    },
    409,
  );
}

function shouldUseNonPersistentDemoChat(error: unknown, representativeSlug: string): boolean {
  return process.env.NODE_ENV !== "production"
    && !process.env.DATABASE_URL?.trim()
    && representativeSlug === demoRepresentative.slug
    && isPrismaUnavailableError(error);
}

function isPrismaUnavailableError(error: unknown): boolean {
  return error instanceof Error && /Can't reach database server|DATABASE_URL|P1001/i.test(error.message);
}
