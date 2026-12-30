import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getPublicReplyFile, getPublicRepresentativeRuntime } from "@delegate/web-data";
import {
  publicAudiencePrincipalErrorStatus,
  resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie,
} from "../../../../public-principal";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; runId: string }> },
) {
  const { slug, runId } = await params;
  const headers = { "Cache-Control": "private, no-store" };
  const denied = (status = 404) => new NextResponse(null, { status, headers });
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available") return denied(runtime.status === "paused" ? 423 : 404);
  try {
    const audience = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug, cookieStore: await cookies(),
    });
    const file = await getPublicReplyFile({
      representativeSlug: slug, runId, audienceId: audience.principal.audienceId,
      audienceIdentityId: audience.principal.audienceIdentityId,
    });
    if (!file) return denied();
    await audience.revalidate();
    const response = new NextResponse(file.text, {
      headers: {
        ...headers,
        "Content-Type": file.fileName.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file.fileName}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
      },
    });
    setPublicAudienceSessionCookie(response, request, slug, audience.sessionState);
    return response;
  } catch (error) {
    const status = publicAudiencePrincipalErrorStatus(error);
    if (!status) throw error;
    return denied(status);
  }
}
