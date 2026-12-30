import { NextResponse } from "next/server";

import {
  assertOwnerCanManageSkills,
  bindingChange,
  setRepresentativeSkillPackEnabled,
} from "@delegate/web-data";
import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../../auth";
import { workspaceSkillApiErrorResponse } from "../../../../skills/errors";

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ slug: string; linkId: string }> },
) {
  const { slug, linkId } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId && process.env.DATABASE_URL?.trim()) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401 });
    }
    if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
    const change = bindingChange.safeParse(await request.json().catch(() => null));
    if (!change.success || change.data.beforeFirstPublish !== undefined) {
      return NextResponse.json({ error: "Refresh skill settings before editing." }, { status: 400 });
    }

    const skillPack = await setRepresentativeSkillPackEnabled({
      ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
      representativeSlug: slug,
      linkId,
      ...change.data,
    });

    return NextResponse.json({ skillPack });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) {
      return authResponse;
    }

    return workspaceSkillApiErrorResponse(error, "Failed to update representative skill pack.");
  }
}
