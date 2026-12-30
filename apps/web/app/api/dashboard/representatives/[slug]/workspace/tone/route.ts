import { NextResponse } from "next/server";
import { readWorkspaceTone, saveWorkspaceTone, WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";
import { readBody } from "../../../../read-bounded-json";
import { withPrivateNoStore } from "../../../../../private-response";

type Context = { params: Promise<{ slug: string }> };
const response = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

async function run(request: Request, { params }: Context, write: boolean) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    if (new URL(request.url).search) return response({ code: "WORKSPACE_INVALID" }, 400);
    const target = { slug, ownerId: session.ownerId };
    if (!write) return response(await readWorkspaceTone(target));
    const body = await readBody(request).catch(() => null);
    if (body?.tooLarge) return response({ code: "WORKSPACE_INVALID" }, 413);
    if (body?.value == null) return response({ code: "WORKSPACE_INVALID" }, 400);
    return response(await saveWorkspaceTone(target, body.value));
  } catch (error) {
    const denied = dashboardAuthErrorResponse(error);
    if (denied) return denied;
    if (error instanceof WorkspaceEditorError) {
      return response({ code: error.code }, error.code === "WORKSPACE_INVALID" ? 400 : 409);
    }
    return response({ code: "WORKSPACE_UNAVAILABLE" }, 503);
  }
}

export function GET(request: Request, context: Context) {
  return run(request, context, false);
}

export function PUT(request: Request, context: Context) {
  return run(request, context, true);
}
