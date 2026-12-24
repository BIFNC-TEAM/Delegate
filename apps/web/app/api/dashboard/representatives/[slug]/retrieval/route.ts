import { NextResponse } from "next/server";
import { assertOwnerCanManageSkills, workbenchRetrieval } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../auth";
import { withPrivateNoStore } from "../../../../private-response";

type Context = {params: Promise<{slug: string}>};
async function handle(request: Request, context: Context) {
  const {slug} = await context.params;
  const fail = (status: number) => withPrivateNoStore(NextResponse.json({error: "请刷新并核对当前发布版本和检索状态。"}, {status}));
  try {
    const actor = await requireDashboardRepresentativeAccess(slug);
    if (!actor?.ownerId) return fail(401);
    let version: number | undefined;
    if (request.method === "POST") {
      if (new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL || request.url).origin !== request.headers.get("origin")) return fail(403);
      await assertOwnerCanManageSkills(actor.ownerId);
      const body = await request.json().catch(() => null);
      if (body?.confirm !== true || !Number.isSafeInteger(body.version) || body.version < 1) return fail(400);
      version = body.version;
    }
    const state = await workbenchRetrieval(slug, actor.ownerId, version);
    if (!state) return fail(409);
    return withPrivateNoStore(NextResponse.json(state, {status: version ? 202 : 200}));
  } catch (error) { return dashboardAuthErrorResponse(error) ?? fail(503); }
}
export { handle as GET, handle as POST };
