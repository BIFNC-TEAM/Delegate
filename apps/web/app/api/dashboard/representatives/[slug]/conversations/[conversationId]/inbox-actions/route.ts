import {
  InboxActionError,
  inboxActionSchema,
  performInboxAction,
} from "@delegate/web-data";
import {
  requireDashboardInboxAccess,
  dashboardAuthErrorResponse,
} from "../../../../../auth";
import { readBody } from "../../../../../read-bounded-json";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string; conversationId: string }> },
) {
  try {
    const { slug, conversationId } = await params;
    const session = await requireDashboardInboxAccess(slug);
    if (!session?.ownerId)
      return Response.json({ error: "请先登录。" }, { status: 401 });
    const body = await readBody(request);
    if (body.tooLarge)
      return Response.json({ error: "提交内容过长。" }, { status: 413 });
    const input = inboxActionSchema.safeParse(body.value);
    if (!input.success)
      return Response.json(
        { error: "请检查填写的内容和字数。" },
        { status: 400 },
      );
    return Response.json(
      await performInboxAction(
        slug,
        conversationId,
        session.ownerId,
        input.data,
      ),
    );
  } catch (error) {
    return (
      dashboardAuthErrorResponse(error) ??
      (error instanceof InboxActionError
        ? Response.json({ error: error.message }, { status: error.status })
        : Response.json({ error: "暂时无法保存，请重试。" }, { status: 500 }))
    );
  }
}
