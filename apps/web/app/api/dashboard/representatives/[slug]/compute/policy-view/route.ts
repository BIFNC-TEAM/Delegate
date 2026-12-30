import { NextResponse } from "next/server";
import { getRepresentativeComputePolicyView, disableRepresentativeCompute } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../../auth";
import { readBody } from "../../../../read-bounded-json";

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
    const { tooLarge, value: body } = await readBody(request);
    if (tooLarge) return NextResponse.json({ error: "Request too large." }, { status: 413, headers });
    const stopRunning = body && typeof body === "object" && "stopRunning" in body && body.stopRunning === true;
    const origin = request.headers.get("origin");
    if ((stopRunning || origin !== null) && origin !== new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL || request.url).origin) {
      return NextResponse.json({ error: "Invalid request origin." }, { status: 403, headers });
    }
    return NextResponse.json(await disableRepresentativeCompute(session.ownerId, slug, body), { headers });
  } catch (error) {
    const auth = dashboardAuthErrorResponse(error);
    if (auth) return auth;
    return NextResponse.json({ error: "Refresh the policy and verify compute status." }, { status: 409, headers });
  }
}
