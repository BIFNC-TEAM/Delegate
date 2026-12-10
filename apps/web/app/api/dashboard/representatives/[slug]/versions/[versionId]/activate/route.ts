import { NextResponse } from "next/server";

import {
  activateRepresentativeVersion,
  WorkbenchPublicationConflict,
  assertOwnerCanManageSkills,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../../../auth";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ slug: string; versionId: string }> },
) {
  const { slug, versionId } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
    const version = await activateRepresentativeVersion({
      representativeSlug: slug,
      versionId,
      activatedBy: session?.ownerId || "Owner",
      ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
    });
    return NextResponse.json({ version });
  } catch (error) {
    if (error instanceof WorkbenchPublicationConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to activate representative version." },
      { status: 500 },
    );
  }
}
