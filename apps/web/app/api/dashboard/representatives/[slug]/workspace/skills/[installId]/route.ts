import { readPatch, savePatch } from "@delegate/web-data/workspace-patches";
import { requireDashboardRepresentativeAccess } from "../../../../../auth";
import { privateSkillResponse, response } from "../../../../../skills/selection";

type Context = { params: Promise<{ slug: string; installId: string }> };

function patch(request: Request, { params }: Context) {
  return privateSkillResponse(async () => {
    const { slug, installId } = await params;
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    const target = { slug, installId, ownerId: session.ownerId };
    const search = new URL(request.url).searchParams;
    if (request.method === "GET") {
      const query = Object.fromEntries(search);
      if (Object.keys(query).length !== search.size) return response({ code: "WORKSPACE_INVALID" }, 400);
      return response(await readPatch(target, query));
    }
    if (search.size) return response({ code: "WORKSPACE_INVALID" }, 400);
    return response(await savePatch(target, await request.json().catch(() => null)));
  });
}

export const GET = patch;
export const POST = patch;
