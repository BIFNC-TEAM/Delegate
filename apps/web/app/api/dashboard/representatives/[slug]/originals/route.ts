import { NextResponse } from "next/server";
import { z } from "zod";
import {
  assertOwnerCanManageSkills,
  confirmWorkbenchOriginal,
  reviewWorkbenchOriginal,
  WorkbenchPublicationConflict,
} from "@delegate/web-data";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../auth";
import { readBody } from "../../../read-bounded-json";

const fields = { assetId: z.string().trim().min(1).max(100), allow: z.boolean() };
const command = z.discriminatedUnion("action", [
  z.strictObject({ ...fields, action: z.literal("preview"), expectedVersionNumber: z.number().int().positive() }),
  z.strictObject({
    ...fields, action: z.literal("confirm"), previewId: z.string().uuid(), operationId: z.string().uuid(),
  }),
]);
const headers = { "Cache-Control": "private, no-store" };

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return NextResponse.json({ error: "请先登录。" }, { status: 401, headers });
    await assertOwnerCanManageSkills(session.ownerId);
    const origin = new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL || request.url).origin;
    if (request.headers.get("origin") !== origin) {
      return NextResponse.json({ error: "请在工作台确认下载权限。" }, { status: 403, headers });
    }
    const body = await readBody(request);
    if (body.tooLarge) return NextResponse.json({ error: "请求过大。" }, { status: 413, headers });
    const parsed = command.safeParse(body.value);
    if (!parsed.success || new URL(request.url).search) {
      return NextResponse.json({ error: "请重新核对原件和下载权限。" }, { status: 400, headers });
    }
    const input = { ownerId: session.ownerId, representativeSlug: slug,
      assetId: parsed.data.assetId, allow: parsed.data.allow };
    if (parsed.data.action === "preview") {
      return NextResponse.json({ review: await reviewWorkbenchOriginal({ ...input, expectedVersionNumber: parsed.data.expectedVersionNumber }) }, { headers });
    }
    const { previewId, operationId } = parsed.data;
    const result = await confirmWorkbenchOriginal({ ...input, previewId, operationId });
    return NextResponse.json({ allowed: result.allowed }, { headers });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof WorkspaceEditorError || error instanceof WorkbenchPublicationConflict) {
      return NextResponse.json({
        error: error instanceof WorkbenchPublicationConflict ? error.message : "原件、版本或权限已变化，请重新核对。",
      }, { status: 409, headers });
    }
    return NextResponse.json({ error: "暂时无法确认下载权限，请稍后重试。" }, { status: 500, headers });
  }
}
