import { NextResponse } from "next/server";
import {
  getDefaultSkills, readSkillSetup, setDefaultSkill, setPatchChoice, SkillSetupError,
} from "@delegate/web-data/workspace-skill-defaults";
import { dashboardAuthErrorResponse } from "../auth";
import { withPrivateNoStore } from "../../private-response";

export const response = (data: unknown, status = 200) => withPrivateNoStore(NextResponse.json(data, { status }));

export function skillSelection(
  request: Request, authorize: () => Promise<{ ownerId?: string | null } | null>, slug?: string,
) {
  return privateSkillResponse(async () => {
    const session = await authorize();
    if (!session?.ownerId) return response({ code: "WORKSPACE_UNAUTHORIZED" }, 401);
    const { ownerId } = session;
    if (new URL(request.url).searchParams.size) return response({ code: "WORKSPACE_INVALID" }, 400);
    if (request.method === "GET") {
      return response(slug === undefined ? await getDefaultSkills(ownerId) : await readSkillSetup({ ownerId, slug }));
    }
    const input: unknown = await request.json().catch(() => null);
    return response(slug === undefined ? await setDefaultSkill(ownerId, input) : await setPatchChoice({ ownerId, slug }, input));
  });
}

export async function privateSkillResponse(operation: () => Promise<Response>) {
  try {
    return await operation();
  } catch (error) {
    const denied = dashboardAuthErrorResponse(error);
    if (denied) return denied;
    if (error instanceof SkillSetupError) {
      const code = error.status === 400 ? "WORKSPACE_INVALID" : error.status === 404 ? "WORKSPACE_NOT_FOUND" : "WORKSPACE_CONFLICT";
      return response({ code }, error.status);
    }
    return response({ code: "WORKSPACE_UNAVAILABLE" }, 500);
  }
}
