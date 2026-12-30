import { NextResponse } from "next/server";
import { z } from "zod";
import { ownerDialogInput, runOwnerDialog } from "@delegate/model-runtime";
import { readDraftPreviewContext, runPublishedPreview } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../../auth";
import { readBody } from "../../../read-bounded-json";
import { withPrivateNoStore } from "../../../../private-response";

const input = z.object({
  question: z.string().trim().min(1).max(2000),
  history: ownerDialogInput.shape.history,
  source: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("draft"), profile: ownerDialogInput.shape.draft,
      fileIds: z.array(z.string().min(1).max(100)).max(200),
    }).strict(),
    z.object({
      type: z.literal("published"), version: z.number().int().positive(),
      basis: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      historyProof: z.string().max(2048).regex(/^[0-9a-f]{64}(?:\.\d{1,5})*$/).optional(),
    }).strict(),
  ]),
}).strict();

const reply = (body: unknown, status = 200) =>
  withPrivateNoStore(NextResponse.json(body, { status }));

// Deliberately no visitor principal, generation run, outbox, tools or billing.
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    if (!session?.ownerId) return reply({ error: "请先登录创建者账号再试聊。" }, 401);
    const body = await readBody(request);
    if (body.tooLarge) return reply({ error: "测试内容过长，请缩短后重试。" }, 413);
    const parsed = input.safeParse(body.value);
    if (!parsed.success) return reply({ error: "请检查问题和测试配置。" }, 400);
    const { question, history, source } = parsed.data;
    if (source.type === "published") {
      const result = await runPublishedPreview({ ownerId: session.ownerId, slug, source, question, history }, request.signal);
      return result ? reply(result) : reply({ error: "无法核验当前正式版快照，请重新打开预览。" }, 409);
    }
    const context = await readDraftPreviewContext(session.ownerId, slug, source.fileIds, question);
    const draft = source.profile;
    if (!context) return reply({ error: "测试版本已变化，请重新打开预览。" }, 409);
    const result = await runOwnerDialog({ question, history, draft }, request.signal, { documents: context.documents });
    if (result.type === "reply") return reply({ text: result.text });
    return reply({ error: "未收到有效回复，请重试。" }, 502);
  } catch (error) {
    return dashboardAuthErrorResponse(error) ?? reply({ error: "试聊暂时不可用，请稍后重试。" }, 503);
  }
}
