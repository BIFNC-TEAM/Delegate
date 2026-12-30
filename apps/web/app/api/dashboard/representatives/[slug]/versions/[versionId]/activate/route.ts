import { RestoreUnavailable, restoreBody } from "@delegate/web-data/workspace-restore";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { NextResponse } from "next/server";
import { deliveryBudgetResponse } from "../../delivery-budget";

import {
  activateRepresentativeVersion,
  listRepresentativeRevisions,
  previewRepresentativeRestore,
  WorkbenchPublicationConflict,
  assertOwnerCanManageSkills,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../../../auth";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string; versionId: string }> },
) {
  const { slug, versionId } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    const headers = { "Cache-Control": "private, no-store" };
    if (!session?.ownerId) return NextResponse.json({ error: "Sign in to restore." }, { status: 401, headers });
    await assertOwnerCanManageSkills(session.ownerId);
    const parsed = restoreBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success || new URL(request.url).search) {
      return NextResponse.json({ code: "restore_invalid", error: "Preview and confirm the selected revision." }, { status: 400, headers });
    }
    const scope = { representativeSlug: slug, versionId, ownerId: session.ownerId };
    if (parsed.data.action === "list") {
      return NextResponse.json({ revisions: await listRepresentativeRevisions(scope) }, { headers });
    }
    const { action, ...body } = parsed.data;
    if (action === "preview") {
      return NextResponse.json({ review: await previewRepresentativeRestore({ ...scope, ...body }) }, { headers });
    }
    const version = await activateRepresentativeVersion({ ...scope, ...body, activatedBy: session.ownerId });
    return NextResponse.json({ version }, { headers });
  } catch (error) {
    if (error instanceof WorkbenchPublicationConflict) return NextResponse.json(
      { code: error.code, error: error.message }, { status: 409, headers: { "Cache-Control": "private, no-store" } },
    );
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    const budget = deliveryBudgetResponse(error);
    if (budget) return budget;
    if (error instanceof RestoreUnavailable) {
      return NextResponse.json({ code: error.reason, item: error.item, error: "Release no longer authorized." },
        { status: 409, headers: { "Cache-Control": "private, no-store" } });
    }
    const code = error instanceof WorkspaceEditorError ? error.code : "restore_unavailable";
    return NextResponse.json({ code, error: "Check the release, access and skill availability, then preview again." },
      { status: 409, headers: { "Cache-Control": "private, no-store" } });
  }
}
