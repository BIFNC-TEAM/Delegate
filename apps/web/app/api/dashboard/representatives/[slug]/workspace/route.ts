import { NextResponse } from "next/server";
import { readWorkspaceDraft, saveWorkspaceDraft, WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../auth";
import { withPrivateNoStore } from "../../../../private-response";

type Context = { params: Promise<{ slug: string }> };
const response = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

async function run({ params }: Context, request?: Request) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    const target = { slug, ownerId: session.ownerId };
    if (!request) return response(await readWorkspaceDraft(target));
    const payload: unknown = await request.json().catch(() => null);
    if (!payload) return response({ code: "WORKSPACE_INVALID" }, 400);
    return response(await saveWorkspaceDraft(target, payload));
  } catch (error) {
    const denied = dashboardAuthErrorResponse(error);
    if (denied) return denied;
    if (error instanceof WorkspaceEditorError) {
      return response({ code: error.code }, error.code === "WORKSPACE_INVALID" ? 400 : 409);
    }
    return response({ code: "WORKSPACE_UNAVAILABLE" }, 500);
  }
}

export function GET(_request: Request, context: Context) {
  return run(context);
}

export function POST(request: Request, context: Context) {
  return run(context, request);
}
