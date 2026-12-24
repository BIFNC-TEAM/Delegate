import { NextResponse } from "next/server";

import {
  assertOwnerCanManageSkills,
  getRepresentativeOperationsSnapshot,
  listWorkbenchDownloads,
  publishRepresentativeVersion,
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
    if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
    const body = (await request.json().catch(() => ({}))) as {
      changeSummary?: unknown;
      expectedRevision?: unknown;
      expectedOwnerName?: unknown;
      expectedLatestVersion?: unknown;
      expectedActiveVersion?: unknown;
    };
    if (
      body.changeSummary !== undefined
      && body.changeSummary !== null
      && typeof body.changeSummary !== "string"
    ) {
      return NextResponse.json(
        { error: "Change summary must be a string." },
        { status: 400 },
      );
    }
    const changeSummary =
      typeof body.changeSummary === "string" ? body.changeSummary.trim() : "";
    if (changeSummary.length > 1000) {
      return NextResponse.json(
        { error: "Change summary is too long." },
        { status: 400 },
      );
    }
    const version = await publishRepresentativeVersion({
      representativeSlug: slug,
      publishedBy: session?.ownerId || "Owner",
      ...(typeof body.expectedOwnerName === "string" ? {expectedOwnerName: body.expectedOwnerName} : {}),
      ...(Number.isSafeInteger(body.expectedRevision) ? {expectedRevision: Number(body.expectedRevision)} : {}),
      ...(Number.isSafeInteger(body.expectedActiveVersion) ? {expectedActiveVersion:Number(body.expectedActiveVersion)} : {}),
      ...(Number.isSafeInteger(body.expectedLatestVersion) ? {expectedLatestVersion: Number(body.expectedLatestVersion)} : {}),
      ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
      ...(changeSummary ? { changeSummary } : {}),
    });
    return NextResponse.json({ version }, { status: 201 });
  } catch (error) {
    if (error instanceof WorkbenchPublicationConflict) return NextResponse.json({error:error.message},{status:409});
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to publish representative version." },
      { status: 500 },
    );
  }
}
