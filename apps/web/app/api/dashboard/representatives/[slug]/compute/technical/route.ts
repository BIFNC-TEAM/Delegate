import { NextResponse } from "next/server";
import { getTechnicalApprovals } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";
import { withPrivateNoStore } from "../../../../../private-response";

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return withPrivateNoStore(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    return withPrivateNoStore(NextResponse.json(await getTechnicalApprovals(slug, session.ownerId)));
  } catch (error) {
    return withPrivateNoStore(dashboardAuthErrorResponse(error) ?? NextResponse.json({ error: "unavailable" }, { status: 503 }));
  }
}
