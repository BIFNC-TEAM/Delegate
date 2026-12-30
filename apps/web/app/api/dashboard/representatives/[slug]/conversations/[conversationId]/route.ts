import { NextResponse } from "next/server";

import {
  addConversationInternalNote,
  completeInboxHandoff,
  InboxActionError,
  assignConversationOperator,
  getConversationDetailSnapshot,
  markConversationRead,
  returnConversationToAi,
  sendOperatorConversationMessage,
  setConversationResolution,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardInboxAccess,
} from "../../../../auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; conversationId: string }> },
) {
  const { slug, conversationId } = await params;
  try {
    const session = await requireDashboardInboxAccess(slug);
    const query = new URL(request.url).searchParams;
    const id = query.get("before");
    const messageId=query.get("message");
    if(messageId && (id || messageId.length>160))return NextResponse.json({error:"无效的消息位置。"},{status:400});
    const at = new Date(query.get("at") ?? "");
    if (id && (!Number.isFinite(at.getTime()) || id.length > 160)) return NextResponse.json({ error: "无效的消息位置。" }, {status:400});
    const detail = await getConversationDetailSnapshot(
      slug,
      conversationId,
      session?.ownerId,
      id ? { id, at, legacyTurns: query.get("legacy") === "1" } : undefined,
      ...(messageId?[messageId]:[]),
    );
    if (!detail) return NextResponse.json({ error: "Conversation not found." }, { status: 404 });
    return NextResponse.json(detail, {headers: {"Cache-Control": "private, no-store"}});
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load conversation." },
      { status: 500 },
    );
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ slug: string; conversationId: string }> },
) {
  const { slug, conversationId } = await params;
  try {
    const session = await requireDashboardInboxAccess(slug);
    const body = (await request.json().catch(() => null)) as {
      action?: "assign" | "return_to_ai" | "mark_read" | "resolve" | "reopen" | "complete_handoff";
      handoffId?: string;
      readCursor?: string;
      operatorName?: string;
      handoffSummary?: string;
    } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "无效的会话操作。" }, { status: 400 });
    }
    if (body.handoffId !== undefined && (typeof body.handoffId !== "string"
      || !body.handoffId || body.handoffId.length > 191 || /[\s\p{Cc}]/u.test(body.handoffId))) {
      return NextResponse.json({ error: "无效的人工申请编号。" }, { status: 400 });
    }
    // Missing means the operator saw no direct request. Never look up a newer one here.
    const expectedHandoffId = body.handoffId ?? null;
    const operatorId = session?.ownerId || "local-owner";
    const operatorName = body.operatorName?.trim() || "Owner";

    if (body.action === "complete_handoff") {
      if (!session?.ownerId) return NextResponse.json({ error: "请先登录。" }, { status: 401 });
      if (!body.handoffId) return NextResponse.json({ error: "请选择待处理事项。" }, { status: 400 });
      await completeInboxHandoff(slug, conversationId, body.handoffId, session.ownerId);
      return NextResponse.json({ completed: true });
    }

    if (body.action === "assign") {
      const assignment = await assignConversationOperator({
        representativeSlug: slug,
        conversationId,
        expectedHandoffId,
        operatorId,
        operatorName,
      });
      return NextResponse.json({ assignment });
    }

    if (body.action === "return_to_ai") {
      const result = await returnConversationToAi({
        representativeSlug: slug,
        conversationId,
        expectedHandoffId,
        operatorId,
        ...(body.handoffSummary ? { handoffSummary: body.handoffSummary } : {}),
      });
      return NextResponse.json(result);
    }

    if (body.action === "mark_read") {
      if (body.readCursor && !Number.isFinite(Date.parse(body.readCursor))) return NextResponse.json({error:"Invalid read cursor."},{status:400});
      const result = await markConversationRead({
        representativeSlug: slug,
        conversationId,
        operatorId,
        ...(body.readCursor ? {readCursor: body.readCursor} : {}),
      });
      return NextResponse.json(result);
    }

    if (body.action === "resolve" || body.action === "reopen") {
      const result = await setConversationResolution({
        representativeSlug: slug,
        conversationId,
        expectedHandoffId,
        operatorId,
        resolved: body.action === "resolve",
        ...(body.handoffSummary ? { reason: body.handoffSummary } : {}),
      });
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: "Unsupported conversation action." }, { status: 400 });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof InboxActionError)
      return NextResponse.json({ error: error.message }, { status: error.status });
    if (
      error
      && typeof error === "object"
      && "code" in error
      && (error.code === "HANDOFF_DISABLED" || error.code === "HANDOFF_ENTITLEMENT_REQUIRED")
    ) {
      return NextResponse.json({error: error.code === "HANDOFF_DISABLED"
        ? "当前代表尚未开启人工接待。"
        : "当前代表的人工服务需要套餐权益，请先由访客发起符合条件的人工申请。"}, { status: 409 });
    }
    if (
      error
      && typeof error === "object"
      && "code" in error
      && (
        error.code === "CONVERSATION_WORK_IN_FLIGHT"
      )
    ) {
      const code = error.code;
      return NextResponse.json(
        {
          error: error instanceof Error
            ? error.message
            : "Conversation work is currently in flight.",
          code,
        },
        { status: 409 },
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update conversation." },
      { status: 500 },
    );
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string; conversationId: string }> },
) {
  const { slug, conversationId } = await params;
  try {
    const session = await requireDashboardInboxAccess(slug);
    const body = (await request.json()) as {
      kind?: "reply" | "note";
      text?: string;
      operatorName?: string;
      clientMessageId?: string;
    };
    const operatorId = session?.ownerId || "local-owner";
    const operatorName = body.operatorName?.trim() || "Owner";
    if (body.kind === "reply") {
      if (typeof body.text !== "string" || !body.text.trim() || body.text.trim().length > 2000) {
        return NextResponse.json({ error: "回复请输入 1 至 2000 字。" }, { status: 400 });
      }
      const message = await sendOperatorConversationMessage({
        representativeSlug: slug,
        conversationId,
        operatorId,
        operatorName,
        text: body.text || "",
        ...(body.clientMessageId ? { clientMessageId: body.clientMessageId } : {}),
      });
      return NextResponse.json({ message }, { status: 201 });
    }
    if (body.kind === "note") {
      const note = await addConversationInternalNote({
        representativeSlug: slug,
        conversationId,
        authorId: operatorId,
        authorName: operatorName,
        text: body.text || "",
      });
      return NextResponse.json({ note }, { status: 201 });
    }
    return NextResponse.json({ error: "Unsupported conversation message kind." }, { status: 400 });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update conversation." },
      { status: 500 },
    );
  }
}
