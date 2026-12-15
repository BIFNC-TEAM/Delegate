import { NextResponse } from "next/server";
import { ownerDialogInput, runOwnerDialog } from "@delegate/model-runtime";
import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../auth";
import { readBody } from "../../../read-bounded-json";
import { withPrivateNoStore } from "../../../../private-response";

const reply = (body: unknown, status = 200) =>
  withPrivateNoStore(NextResponse.json(body, { status }));
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId)
      return reply({ error: "请先登录创建者账号，再和代表对话。" }, 401);
  } catch (error) {
    return (
      dashboardAuthErrorResponse(error) ??
      reply({ error: "无法确认当前代表的访问权限。" }, 503)
    );
  }
  const body = await readBody(request).catch(() => ({
    tooLarge: false,
    value: undefined,
  }));
  if (body.tooLarge)
    return reply({ error: "这次发送的内容太长，请缩短后重试。" }, 413);
  const parsed = ownerDialogInput.safeParse(body.value);
  if (!parsed.success)
    return reply({ error: "对话内容超出范围，请重新发送。" }, 400);
  try {
    return reply(await runOwnerDialog(parsed.data, request.signal));
  } catch {
    return reply({ error: "这次没有收到完整的模型回复，请重试。" }, 502);
  }
}
