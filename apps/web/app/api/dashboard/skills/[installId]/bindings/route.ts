import { NextResponse } from "next/server";

import {
  assertOwnerCanManageSkills,
  bindingChange,
  setWorkspaceSkillRepresentativeBinding,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../auth";
import { workspaceSkillApiErrorResponse } from "../../errors";

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ installId: string }> },
) {
  const { installId } = await params;
  const body = (await request.json().catch(() => null)) as {
    representativeSlug?: unknown;
    enabled?: unknown;
  } | null;
  const representativeSlug = typeof body?.representativeSlug === "string"
    ? body.representativeSlug.trim()
    : "";
  const change = bindingChange.safeParse(body);
  if (!installId.trim() || !representativeSlug || !change.success) {
    return NextResponse.json(
      { error: "Refresh skill settings and include the revision and operation ID." },
      { status: 400 },
    );
  }

  try {
    const session = await requireDashboardRepresentativeAccess(representativeSlug);
    if (!session?.ownerId && process.env.DATABASE_URL?.trim()) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401 });
    }
    if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
    const binding = await setWorkspaceSkillRepresentativeBinding({
      ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
      installId,
      representativeSlug,
      ...change.data,
      changedBy: session?.ownerId ?? "local-owner",
    });
    return NextResponse.json({ binding });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return workspaceSkillApiErrorResponse(
      error,
      "Failed to update skill binding.",
    );
  }
}
