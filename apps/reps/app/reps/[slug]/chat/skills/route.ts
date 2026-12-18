import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getPublicRepresentativeRuntime, listPublicClawHubSkillCatalog } from "@delegate/web-data";
import {
  publicAudiencePrincipalErrorStatus,
  resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie,
} from "../../public-principal";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const offset = Number(new URL(request.url).searchParams.get("offset") ?? 0);
  const options = { headers: { "Cache-Control": "private, no-store" } };
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) {
    return NextResponse.json({ error: "invalid_skill_offset" }, { ...options, status: 400 });
  }
  try {
    const runtime = await getPublicRepresentativeRuntime(slug);
    if (runtime.status !== "available") {
      return NextResponse.json({ error: "skill_catalog_unavailable" }, { ...options, status: 404 });
    }
    const audience = await resolvePublicAudienceRequestPrincipal({ representativeSlug: slug, cookieStore: await cookies() });
    await audience.revalidate();
    const catalog = await listPublicClawHubSkillCatalog({
      representativeSlug: slug,
      audienceIdentityId: audience.principal.audienceIdentityId,
      audienceId: audience.principal.audienceId,
    }, offset);
    const response = NextResponse.json(catalog, options);
    setPublicAudienceSessionCookie(response, request, slug, audience.sessionState);
    return response;
  } catch (error) {
    return NextResponse.json({ error: "skill_catalog_unavailable" },
      { ...options, status: publicAudiencePrincipalErrorStatus(error) ?? 503 });
  }
}
