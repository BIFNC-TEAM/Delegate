import { NextResponse } from "next/server";

import { listConversationInboxSnapshot, findConversationsContainingMessage, inboxListRevision } from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardInboxAccess,
} from "../../../auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  try {
    const session = await requireDashboardInboxAccess(slug);
    const query = new URL(request.url).searchParams.get("messageQuery")?.trim();
    if (query) {
      if (!session?.ownerId) return NextResponse.json({ error: "请先登录。" }, {status:401});
      if (query.length > 200) return NextResponse.json({error:"搜索词过长。"},{status:400});
      return NextResponse.json(await findConversationsContainingMessage(slug, session.ownerId, query),{headers:{"Cache-Control":"private, no-store"}});
    }
    const headers: Record<string,string> = {"Cache-Control":"private, no-store"};
    if (session?.ownerId && new URL(request.url).searchParams.has("poll")) {
      headers.ETag = await inboxListRevision(slug, session.ownerId);
      if (request.headers.get("If-None-Match") === headers.ETag) return new Response(null, {status:304, headers});
    }
    const snapshot = await listConversationInboxSnapshot(
      slug,
      session?.ownerId || "local-owner",
      session?.ownerId,
    );
    if (!snapshot) {
      return NextResponse.json({ error: "Representative not found." }, { status: 404 });
    }
    return NextResponse.json(snapshot, {headers});
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to load conversations." },
      { status: 500 },
    );
  }
}
