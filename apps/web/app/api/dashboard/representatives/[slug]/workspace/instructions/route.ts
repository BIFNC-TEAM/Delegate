import { NextResponse } from "next/server";
import { changeSharedInstructions } from "@delegate/web-data/workspace-impact";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { changeLiveInstructions, SkillDeliveryBudgetError, SkillVerificationError } from "@delegate/web-data/workspace-live";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";
import { withPrivateNoStore } from "../../../../../private-response";

const response = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    if (new URL(request.url).search) return response({ code: "WORKSPACE_INVALID" }, 400);
    const payload: unknown = await request.json().catch(() => null);
    const target = { slug, ownerId: session.ownerId };
    if (payload && typeof payload === "object" && "action" in payload && (payload.action === "impact" || payload.action === "apply")) {
      return response(await changeSharedInstructions(target, payload));
    }
    return response(await changeLiveInstructions(target, payload));
  } catch (error) {
    const denied = dashboardAuthErrorResponse(error);
    if (denied) return denied;
    if (error instanceof SkillDeliveryBudgetError) return response({ code: "WORKSPACE_BUDGET", source: error.source }, 422);
    if (error instanceof SkillVerificationError) return response({ code: "WORKSPACE_SKILL_UNAVAILABLE" }, 422);
    if (error instanceof WorkspaceEditorError) {
      return response({ code: error.code }, error.code === "WORKSPACE_INVALID" ? 400 : 409);
    }
    return response({ code: "WORKSPACE_UNAVAILABLE" }, 503);
  }
}
