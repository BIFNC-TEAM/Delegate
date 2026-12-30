import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { generateServiceRequestOptions, summarizeServiceRequest, ServiceRequestSummaryTimeoutError } from "@delegate/model-runtime";
import { getPublicRepresentativeRuntime, prepareWebServiceRequestContext, readWebServiceRequestContext, publishedRequestCatalog, listPreparations, queryWorkflowRequests, prisma,
  enforcePublicChatNetworkAdmission, enforcePublicChatPrincipalAdmission, PublicChatRateLimitError,
  executeParsedConversationRequestOperation, parseConversationRequestOperation, parseRequestWorkflowJson, serviceRequestPublicResult, ServiceRequestError } from "@delegate/web-data";
import { resolvePublicAudienceRequestPrincipal, publicAudiencePrincipalErrorStatus, setPublicAudienceSessionCookie } from "../public-principal";
import { resolvePublicChatClientAddress } from "../public-client-address";
import { publicCheckoutScope, publicDraftScope } from "../public-checkout-scope";

async function handle(request: Request, params: Promise<{ slug: string }>) {
  try {
    if (request.method === "POST" && process.env.DATABASE_URL?.trim()) {
      await enforcePublicChatNetworkAdmission({ clientAddress: resolvePublicChatClientAddress(request) });
    }
    const { slug } = await params;
    const runtime = await getPublicRepresentativeRuntime(slug);
    if (runtime.status !== "available") return response({ error: "representative_unavailable" }, 404);
    const identityInput = { representativeSlug: slug, cookieStore: await cookies() };
    const principal = request.method === "GET"
      ? await resolvePublicAudienceRequestPrincipal({ ...identityInput, authenticatedRead: true })
      : await resolvePublicAudienceRequestPrincipal(identityInput);
    await principal?.revalidate();
    if (principal?.principal.mode !== "authenticated") return response({ error: "authentication_required", suggestedActions: [{ type: "login" }] }, 401);
    const identity = { slug, audienceId: principal.principal.audienceId, audienceIdentityId: principal.principal.audienceIdentityId };
    // Compare only after session verification and before reading a selected
    // request or preparing a conversation. Legacy clients send neither marker.
    const account = publicCheckoutScope(slug, identity.audienceIdentityId);
    // Match chat history exactly. The data principal normalizes case, but
    // the signed browser id is opaque and distinguishes draft sessions.
    const draft = publicDraftScope(slug, principal.sessionState.audienceId);
    const shownAccount = request.headers.get("X-Delegate-Checkout-Scope");
    const shownDraft = request.headers.get("X-Delegate-Draft-Scope");
    if ((shownAccount !== null || shownDraft !== null) && (shownAccount !== account || shownDraft !== draft)) {
      return response({ error: "request_scope_changed" }, 403);
    }
    let result: unknown;
    if (request.method === "GET") {
      const context = await readWebServiceRequestContext(identity);
      const representative = await prisma.representative.findUniqueOrThrow({ where: { slug }, select: { id: true, activeVersionId: true } });
      const versionId = representative.activeVersionId;
      // A fresh browser may have no thread yet. Submitted requests belong
      // to the signed-in visitor and this representative, drafts to the thread.
      const priorRequest = !context && identity.audienceIdentityId
        ? await prisma.serviceRequest.findFirst({
            where: { representativeId: representative.id, audienceIdentityId: identity.audienceIdentityId },
            select: { contactId: true },
          })
        : null;
      const reader = context?.actor ?? (priorRequest ? {
        role: "visitor" as const,
        representativeId: representative.id,
        audienceIdentityId: identity.audienceIdentityId,
        contactId: priorRequest.contactId,
      } : null);
      const [catalog, preparations, requests] = await Promise.all([
        versionId ? publishedRequestCatalog(representative.id, versionId) : { items: [] },
        context ? listPreparations(context) : [],
        reader ? queryWorkflowRequests(reader, new URL(request.url).searchParams) : { items: [], nextCursor: null },
      ]);
      result = { conversationId: context?.conversationId ?? null, catalog, preparations, requests };
    } else {
      const operation = parseConversationRequestOperation(await parseRequestWorkflowJson(request));
      if (process.env.DATABASE_URL?.trim() && ["intake", "form", "clarify", "retry_clarification", "preview", "confirm"].includes(operation.operation)) {
        await enforcePublicChatPrincipalAdmission({ representativeId: runtime.setup.id, audienceIdentityId: principal.principal.audienceIdentityId });
      }
      const context = { ...await prepareWebServiceRequestContext(identity),
        ...(principal.principal.sourceIdentityLinkId ? { sourceIdentityLinkId: principal.principal.sourceIdentityLinkId } : {}) };
      result = await executeParsedConversationRequestOperation({ actor: context.actor, context, generateOptions: generateServiceRequestOptions,
        summarize: async input => {
          // Only this model step precedes the draft write. An unrelated timeout
          // during persistence or confirmation may have an unknown outcome.
          const summary = await summarizeServiceRequest(input).catch(error => {
            if (error instanceof ServiceRequestSummaryTimeoutError) throw new ServiceRequestError("request_summary_timeout", 503);
            throw error;
          });
          await principal.revalidate();
          return summary;
        } }, operation);
    }
    await principal.revalidate();
    const output = response(result);
    if (request.method === "GET") {
      output.headers.set("X-Delegate-Checkout-Scope", account);
      output.headers.set("X-Delegate-Draft-Scope", draft);
    }
    setPublicAudienceSessionCookie(output, request, slug, principal.sessionState);
    return output;
  } catch (error) {
    if (error instanceof PublicChatRateLimitError) {
      const output = response({ error: "public_chat_rate_limited", scope: error.scope }, 429);
      output.headers.set("Retry-After", String(error.retryAfterSeconds));
      return output;
    }
    if (!(error instanceof ServiceRequestError) && error instanceof Error) console.warn("request_workflow_failed", error.name, error.stack?.split("\n").slice(1, 3).join("\n"));
    return response({ error: error instanceof ServiceRequestError ? error.code : "request_workflow_unavailable" },
      publicAudiencePrincipalErrorStatus(error) ?? (error instanceof ServiceRequestError ? error.status : 503));
  }
}
function response(value: unknown, status = 200) { return NextResponse.json(serviceRequestPublicResult(value), { status, headers: { "Cache-Control": "private, no-store" } }); }
export function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) { return handle(request, params); }
export function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) { return handle(request, params); }
