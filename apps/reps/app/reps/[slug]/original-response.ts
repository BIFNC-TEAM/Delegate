import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { PublicMaterialAccessError } from "@delegate/web-data";
import { publicAudiencePrincipalErrorStatus, resolvePublicAudienceRequestPrincipal } from "./public-principal";

export function originalError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "private, no-store" } });
}

type Download = { kind: "redirect"; url: string; processingVersion: number }
  | { kind: "bytes"; bytes: Uint8Array; contentType: string; fileName: string; processingVersion?: number };

export async function authenticatedOriginal(
  slug: string,
  load: (visitor: { audienceIdentityId: string; audienceId: string }) => Promise<Download>,
) {
  try {
    const visitor = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug, cookieStore: await cookies(), authenticatedRead: true,
    });
    if (visitor?.principal.mode !== "authenticated") return originalError("请先登录再下载原件。", 401);
    const file = await load(visitor.principal);
    await visitor.revalidate();
    const response = file.kind === "redirect"
      ? NextResponse.redirect(file.url, 307)
      : new NextResponse(Buffer.from(file.bytes), {
          headers: {
            "Content-Type": file.contentType,
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
            "X-Content-Type-Options": "nosniff",
          },
        });
    response.headers.set("Cache-Control", "private, no-store");
    if (file.processingVersion !== undefined) {
      response.headers.set("X-Delegate-Material-Version", String(file.processingVersion));
    }
    return response;
  } catch (error) {
    const status = publicAudiencePrincipalErrorStatus(error);
    if (status) return originalError(status === 401 ? "请先登录再下载原件。" : "无法核验访客身份。", status);
    if (error instanceof PublicMaterialAccessError) return originalError(error.message, error.statusCode);
    return originalError("资料暂时不可用。", 503);
  }
}
