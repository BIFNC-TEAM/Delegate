import { NextResponse } from "next/server";
import { generateServiceRequestOptions, summarizeServiceRequest } from "@delegate/model-runtime";
import { getServiceRequestOwnerActor, queryWorkflowRequests, executeConversationRequestOperation, serviceRequestPublicResult, ServiceRequestError, prisma, withServiceRequestPartyNames } from "@delegate/web-data";
import { requireDashboardApiOwnerSession, dashboardAuthErrorResponse } from "../../../auth";
async function handle(request: Request, params: Promise<{ slug: string }>) {
  try {
    const session = await requireDashboardApiOwnerSession();
    if (!session?.ownerId) return response({ error: "authentication_required" }, 401);
    const ownerId = session.ownerId;
    const { slug } = await params;
    const actor = await getServiceRequestOwnerActor(slug, ownerId);
    if (request.method === "GET") {
      const [requests, preparations] = await Promise.all([queryWorkflowRequests(actor, new URL(request.url).searchParams),
        prisma.$transaction(async tx => withServiceRequestPartyNames(tx, await tx.serviceRequestPreparation.findMany({ where: { ownerId, representativeId: actor.representativeId, actorRole: "owner", status: { in: ["draft", "clarifying"] } }, orderBy: { createdAt: "desc" } }))) ]);
      return response({ requests, preparations });
    }
    const body = await request.text();
    if (body.length > 128 * 1024) return response({ error: "payload_too_large" }, 413);
    return response(await executeConversationRequestOperation({ actor, summarize: summarizeServiceRequest, generateOptions: generateServiceRequestOptions }, JSON.parse(body)));
  } catch (error) {
    const auth = dashboardAuthErrorResponse(error);
    if (auth) return auth;
    return response({ error: error instanceof ServiceRequestError ? error.code : error instanceof SyntaxError ? "invalid_json" : "request_workflow_unavailable" }, error instanceof ServiceRequestError ? error.status : error instanceof SyntaxError ? 400 : 503);
  }
}
function response(value: unknown, status = 200) { return NextResponse.json(serviceRequestPublicResult(value), { status, headers: { "Cache-Control": "private, no-store" } }); }
export function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) { return handle(request, params); }
export function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) { return handle(request, params); }
