import { NextResponse } from "next/server";
import { readDraftHistory, readWorkspaceDraft, saveWorkspaceDraft, WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../auth";
import { withPrivateNoStore } from "../../../../private-response";

type Context = { params: Promise<{ slug: string }> };
const response = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

async function run({ params }: Context, request: Request, write: boolean) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    const target = { slug, ownerId: session.ownerId };
    const queryParams = new URL(request.url).searchParams;
    if (!write && !queryParams.size) return response(await readWorkspaceDraft(target));
    if (queryParams.size) {
      const query = Object.fromEntries(queryParams);
      if (write || Object.keys(query).length !== queryParams.size) return response({ code: "WORKSPACE_INVALID" }, 400);
      return response(await readDraftHistory(target, query));
    }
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

export function GET(request: Request, context: Context) {
  return run(context, request, false);
}

export function POST(request: Request, context: Context) {
  return run(context, request, true);
}
