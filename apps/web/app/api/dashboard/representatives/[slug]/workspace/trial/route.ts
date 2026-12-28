import { NextResponse } from "next/server";
import { runInstructionTrial } from "@delegate/web-data/workspace-trial";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";
import { withPrivateNoStore } from "../../../../../private-response";

const reply = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return reply({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    if (new URL(request.url).search) return reply({ code: "WORKSPACE_INVALID" }, 400);
    const data: unknown = await request.json().catch(() => null);
    return reply(await runInstructionTrial({ ownerId: session.ownerId, slug }, data, request.signal));
  } catch (error) {
    const denied = dashboardAuthErrorResponse(error);
    if (denied) return denied;
    if (error instanceof WorkspaceEditorError) return reply({ code: error.code }, error.code === "WORKSPACE_INVALID" ? 400 : 409);
    return reply({ code: "WORKSPACE_UNAVAILABLE" }, 503);
  }
}
