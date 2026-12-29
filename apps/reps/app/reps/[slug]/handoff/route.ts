import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  controlPublicAudienceHandoff,
  requestPublicAudienceHandoff,
  enforcePublicChatNetworkAdmission,
  enforcePublicChatPrincipalAdmission,
  PublicChatRateLimitError,
  parseRequestWorkflowJson,
  ServiceRequestError,
  getPublicRepresentativeRuntime,
  PublicAudienceHandoffControlError,
} from "@delegate/web-data";

import {
  publicAudiencePrincipalErrorStatus,
  resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie,
} from "../public-principal";

import { publicCheckoutScope } from "../public-checkout-scope";
import { resolveRepresentativePublicBaseUrl } from "../public-auth";
import { resolvePublicChatClientAddress } from "../public-client-address";

// Only an explicit, same-origin operation can reserve human service. Chat text,
// client-supplied identifiers and model parameters never enter this endpoint.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if (!origin || origin !== resolveRepresentativePublicBaseUrl(request).origin || (site && site !== "same-origin")) {
      return noStoreJson({ code: "forbidden" }, 403);
    }
    await enforcePublicChatNetworkAdmission({ clientAddress: resolvePublicChatClientAddress(request) });
    const { slug } = await params;
    const body = await parseRequestWorkflowJson(request);
    if (!body || typeof body !== "object" || Object.keys(body).length !== 2 ||
        !("action" in body) || body.action !== "request" || !("requestId" in body) ||
        typeof body.requestId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(body.requestId)) {
      return noStoreJson({ code: "invalid_request" }, 400);
    }
    const runtime = await getPublicRepresentativeRuntime(slug);
    if (runtime.status !== "available" || !/^\d{7}$/.test(slug) || !runtime.setup.id.startsWith("onboarding-")) {
      return noStoreJson({ code: "representative_unavailable" }, runtime.status === "paused" ? 423 : 404);
    }
    const auth = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug, cookieStore: await cookies(), authenticatedRead: true,
    });
    const principal = auth?.principal;
    if (!auth || principal?.mode !== "authenticated" || !principal.sourceIdentityLinkId) {
      return noStoreJson({ code: "authentication_required" }, 401);
    }
    if (request.headers.get("X-Delegate-Checkout-Scope") !== publicCheckoutScope(slug, principal.audienceIdentityId)) {
      return noStoreJson({ code: "audience_changed" }, 409);
    }
    await enforcePublicChatPrincipalAdmission({
      representativeId: runtime.setup.id, audienceIdentityId: principal.audienceIdentityId, operation: "new_message",
    });
    await auth.revalidate();
    const result = await requestPublicAudienceHandoff({
      representativeSlug: slug, requestId: body.requestId.toLowerCase(), audienceIdentityId: principal.audienceIdentityId,
      audienceId: principal.audienceId, sourceIdentityLinkId: principal.sourceIdentityLinkId,
    });
    const response = noStoreJson({ status: result.status, replayed: result.replayed, handoffId: result.handoffId });
    setPublicAudienceSessionCookie(response, request, slug, auth.sessionState);
    return response;
  } catch (error) {
    if (publicAudiencePrincipalErrorStatus(error)) return noStoreJson({ code: "authentication_required" }, 401);
    if (error instanceof PublicChatRateLimitError) {
      const response = noStoreJson({ code: "rate_limited" }, 429);
      response.headers.set("Retry-After", String(error.retryAfterSeconds));
      return response;
    }
    if (error instanceof PublicAudienceHandoffControlError) return noStoreJson({ code: error.code }, error.statusCode);
    if (error instanceof ServiceRequestError) return noStoreJson({ code: error.code }, error.status);
    return noStoreJson({ code: "handoff_unavailable" }, 500);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available") {
    return noStoreJson(
      { error: "Representative is not publicly available." },
      runtime.status === "paused" ? 423 : 404,
    );
  }

  try {
    const { action, handoffId } = await readHandoffAction(request);
    const audienceRequest = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug,
      cookieStore: await cookies(),
    });
    const scope = request.headers.get("X-Delegate-Checkout-Scope");
    if (scope !== null && scope !== publicCheckoutScope(slug, audienceRequest.principal.audienceIdentityId)) {
      return noStoreJson({ code: "audience_changed" }, 409);
    }
    await audienceRequest.revalidate();
    const result = await controlPublicAudienceHandoff({
      representativeSlug: slug,
      audienceIdentityId:
        audienceRequest.principal.audienceIdentityId,
      audienceId: audienceRequest.principal.audienceId,
      action,
      ...(handoffId || /^\d{7}$/.test(slug) ? { expectedHandoffId: handoffId } : {}),
    });
    const response = noStoreJson(result);
    setPublicAudienceSessionCookie(
      response,
      request,
      slug,
      audienceRequest.sessionState,
    );
    return response;
  } catch (error) {
    const principalStatus = publicAudiencePrincipalErrorStatus(error);
    if (principalStatus) {
      return noStoreJson(
        { error: "The public conversation session is no longer valid." },
        principalStatus,
      );
    }
    if (error instanceof PublicAudienceHandoffControlError) {
      return noStoreJson(
        { error: error.message, code: error.code },
        error.statusCode,
      );
    }
    return noStoreJson(
      { error: "Unable to update human service right now." },
      500,
    );
  }
}

async function readHandoffAction(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new PublicAudienceHandoffControlError(
      "invalid_request",
      "A JSON request body is required.",
      400,
    );
  }
  const action = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).action
    : null;
  if (action !== "cancel_request" && action !== "end_human_service") {
    throw new PublicAudienceHandoffControlError(
      "invalid_action",
      "Unsupported human-service action.",
      400,
    );
  }
  const handoffId = (body as Record<string, unknown>).handoffId;
  if (handoffId !== undefined && (typeof handoffId !== "string" || !handoffId.trim() || handoffId.length > 191)) {
    throw new PublicAudienceHandoffControlError("invalid_request", "Invalid handoff identifier.", 400);
  }
  return { action, handoffId: handoffId ?? null } as const;
}

function noStoreJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      Pragma: "no-cache",
    },
  });
}
