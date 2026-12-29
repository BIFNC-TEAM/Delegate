import { commitBody, reviewBody } from "@delegate/web-data/workspace-publication";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { NextResponse } from "next/server";
import { deliveryBudgetResponse } from "./delivery-budget";

import {
  assertOwnerCanManageSkills,
  getRepresentativeOperationsSnapshot,
  listWorkbenchDownloads,
  publishRepresentativeVersion,
  previewRepresentativeVersion,
  WorkbenchPublicationConflict,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    const snapshot = await getRepresentativeOperationsSnapshot({
      representativeSlug: slug,
      includePublicationPreview: new URL(request.url).searchParams.get("preview") === "1",
      ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
    });
    if (!snapshot) return NextResponse.json({ error: "Representative not found." }, { status: 404 });
    if (snapshot.publishedPreview?.knowledgeSettings?.files.some(file => file.allowDownload)) {
      snapshot.publishedPreview.downloadableIds = (await listWorkbenchDownloads(slug)).map(file => file.id);
    }
    return NextResponse.json(snapshot);
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load representative versions." },
      { status: 500 },
    );
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    const headers = { "Cache-Control": "private, no-store" };
    if (!session?.ownerId) return NextResponse.json({ error: "Sign in to publish." }, { status: 401, headers });
    await assertOwnerCanManageSkills(session.ownerId);
    const body = await request.json().catch(() => null);
    const parsed = reviewBody.or(commitBody).safeParse(body);
    if (!parsed.success || new URL(request.url).search) {
      return NextResponse.json({ code: "publication_invalid", error: "Review the current draft before confirming." }, { status: 400, headers });
    }
    if (parsed.data.authorizeKnowledgeSync === true &&
      request.headers.get("origin") !== new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL || request.url).origin) {
      return NextResponse.json({ error: "请在工作台重新确认知识检索授权。" }, { status: 403, headers });
    }
    const target = { representativeSlug: slug, ownerId: session.ownerId };
    const { action, authorizeKnowledgeSync, ...fields } = parsed.data;
    const requestFields = { ...fields, ...(authorizeKnowledgeSync ? { authorizeKnowledgeSync: true } : {}) };
    if (action === "preview") {
      const review = await previewRepresentativeVersion({ ...target, ...requestFields });
      return NextResponse.json({ review }, { headers });
    }
    const { id, versionNumber } = await publishRepresentativeVersion({ ...target, ...requestFields, publishedBy: session.ownerId });
    return NextResponse.json({ version: { id, versionNumber } }, { status: 201, headers });
  } catch (error) {
    if (error instanceof WorkbenchPublicationConflict) return NextResponse.json({error:error.message},{status:409});
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof WorkspaceEditorError) {
      return NextResponse.json({ code: error.code, error: "Review the saved setup, selected changes and current release again." }, { status: 409 });
    }
    const budget = deliveryBudgetResponse(error);
    if (budget) return budget;
    if (error instanceof Error && error.message.startsWith("Skill verification is unavailable.")) {
      return NextResponse.json({ code: "skill_verification_unavailable", error: error.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: "Failed to verify publication. Check the saved draft and retry." },
      { status: 500 },
    );
  }
}
