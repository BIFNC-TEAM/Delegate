import { NextResponse } from "next/server";
import { assertOwnerCanManageSkills, recordClawHubWorkspaceVerdictDenial } from "@delegate/web-data";
import { ClawHubTextReleaseError, fetchClawHubTextRelease } from "@delegate/registry";
import { withPrivateNoStore } from "../../../private-response";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../auth";
import { workspaceSkillApiErrorResponse } from "../errors";

async function preview(slug: string, version: string) {
  const result = await fetchClawHubTextRelease({ slug, timeoutMs: 15000, ...(version ? { version } : {}) });
  const { ownerHandle, version: exact, contentDigest, scanCheckedAt, verdictObservedAt } = result;
  return {
    slug: result.slug, ownerHandle, version: exact, contentDigest, scanCheckedAt, verdictObservedAt,
    files: [
      { path: "SKILL.md", size: Buffer.byteLength(result.instructions), reason: "instructions" },
      ...result.textResources.map(({path, size}) => ({ path, size,
        reason: result.contentIndex.required.includes(path) ? "required" :
          Object.values(result.contentIndex.scenes).some(paths => paths.includes(path)) ? "scene" : "reference" })),
    ],
    excluded: result.excluded,
    piCompatibility: result.piCompatibility,
  };
}

// Only coalesce the same public read. Every request authorizes separately and installs always refetch.
const inflight = new Map<string, ReturnType<typeof preview>>();
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const rep = params.get("rep")?.trim();
  const slug = params.get("slug")?.trim();
  const version = params.get("version")?.trim() ?? "";
  if (!rep || !slug || slug.length > 200 || version.length > 64) {
    return withPrivateNoStore(NextResponse.json({ code: "clawhub_request_invalid" }, { status: 400 }));
  }
  try {
    const session = await requireDashboardRepresentativeAccess(rep);
    if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
    const key = JSON.stringify([slug, version]);
    let check = inflight.get(key);
    if (!check) {
      if (inflight.size >= 8) return withPrivateNoStore(NextResponse.json({ code: "clawhub_busy" }, { status: 429 }));
      check = preview(slug, version).finally(() => inflight.delete(key));
      inflight.set(key, check);
    }
    // Only the registry read is shared. A verified denial must invalidate
    // the matching cached verdict in each caller's own workspace.
    const result = await check.catch(async error => {
      const denial = error instanceof ClawHubTextReleaseError ? error.officialDenial : undefined;
      if (session?.ownerId && denial && (!version || denial.version === version)
        && [denial.slug, "@" + denial.ownerHandle + "/" + denial.slug].includes(slug.toLowerCase())) {
        await recordClawHubWorkspaceVerdictDenial({ ownerId: session.ownerId, ...denial });
      }
      throw error;
    });
    return withPrivateNoStore(NextResponse.json(result));
  } catch (error) {
    return withPrivateNoStore(dashboardAuthErrorResponse(error) ??
      workspaceSkillApiErrorResponse(error, "Unable to check this release."));
  }
}
