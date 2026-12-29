import { NextResponse } from "next/server";
import { ownerDialogInput, runOwnerDialog } from "@delegate/model-runtime";
import { assertOwnerCanManageSkills, RepresentativeAccessError } from "@delegate/web-data";
import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../auth";
import { readBody } from "../../../read-bounded-json";
import { withPrivateNoStore } from "../../../../private-response";

const reply = (body: unknown, status = 200) =>
  withPrivateNoStore(NextResponse.json(body, { status }));

async function requireDialogManager(slug: string, expectedOwnerId?: string) {
  const ownerId = (await requireDashboardRepresentativeAccess(slug))?.ownerId?.trim();
  if (!ownerId) throw new RepresentativeAccessError("请先登录创建者账号，再和代表对话。", 401);
  if (expectedOwnerId && ownerId !== expectedOwnerId)
    throw new RepresentativeAccessError("登录账号已变更，请重新打开管理对话。", 403);
  await assertOwnerCanManageSkills(ownerId);
  return ownerId;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const ownerId = await requireDialogManager(slug);
    const body = await readBody(request).catch(() => ({
      tooLarge: false,
      value: undefined,
    }));
    if (body.tooLarge)
      return reply({ error: "这次发送的内容太长，请缩短后重试。" }, 413);
    const parsed = ownerDialogInput.safeParse(body.value);
    if (!parsed.success)
      return reply({ error: "对话内容超出范围，请重新发送。" }, 400);
    // Access can change while the client streams its draft to the server.
    await requireDialogManager(slug, ownerId);
    try {
      return reply(await runOwnerDialog(parsed.data, request.signal));
    } catch {
      return reply({ error: "这次没有收到完整的模型回复，请重试。" }, 502);
    }
  } catch (error) {
    return (
      dashboardAuthErrorResponse(error) ??
      reply({ error: "无法确认当前代表的访问权限。" }, 503)
    );
  }
}
