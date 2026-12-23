import { NextResponse } from "next/server";
import { getRepresentativeComputePolicyView, disableRepresentativeCompute } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    await requireDashboardRepresentativeAccess(slug);
    const view = await getRepresentativeComputePolicyView(slug);
    return NextResponse.json(view ?? { error: "Representative not found." }, {
      status: view ? 200 : 404, headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json({ error: "Current compute policy is unavailable." }, {
      status: 503, headers: { "Cache-Control": "private, no-store" },
    });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const { slug } = await params;
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return NextResponse.json({ error: "Sign in to disable compute." }, { status: 401, headers });
    const body = await request.json().catch(() => null);
    return NextResponse.json(await disableRepresentativeCompute(session.ownerId, slug, body), { headers });
  } catch (error) {
    const auth = dashboardAuthErrorResponse(error);
    if (auth) return auth;
    return NextResponse.json({ error: "Refresh the policy and verify compute status." }, { status: 409, headers });
  }
}
