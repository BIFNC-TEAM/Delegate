import { NextResponse } from "next/server";
import { z } from "zod";

import {
  archiveKnowledgeAsset,
  enqueueKnowledgeIngestion,
  enqueueKnowledgeIndexRecovery,
  KnowledgeLibraryError,
  queueKnowledgeAssetProcessing,
  resolveKnowledgeLibraryOwnerId,
  retryKnowledgeMemory,
  retryWorkbenchKnowledgeFile,
} from "@delegate/web-data";

import { requireDashboardApiOwnerSession } from "../../../auth";
import { withPrivateNoStore } from "../../../../private-response";
import { knowledgeErrorResponse } from "../../route";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["reprocess", "archive", "restore", "retry_index"]) }),
  z.object({ action: z.literal("retry_memory"), attemptId: z.string().min(1), reason: z.string().trim().max(2_000).optional() }),
]);
type RouteContext = { params: Promise<{ assetId: string }> };

export async function POST(request: Request, context: RouteContext) {
  const filesOnly = new URL(request.url).searchParams.get("view") === "files";
  let exposeUnexpectedError = false;
  try {
    const session = await requireDashboardApiOwnerSession();
    const { assetId } = await context.params;
    const input = actionSchema.parse(await request.json());
    const { action } = input;
    if (filesOnly) {
      if (!session?.ownerId) throw new KnowledgeLibraryError("Authentication required.", 401);
      if (action !== "reprocess" && action !== "retry_index") throw new KnowledgeLibraryError("请核对重试操作。", 400);
      const { id, status } = await retryWorkbenchKnowledgeFile(session.ownerId, assetId, action);
      return withPrivateNoStore(NextResponse.json({ asset: { id, status } }, { status: 202 }));
    }
    if (action === "retry_index") {
      if (!session?.ownerId) throw new KnowledgeLibraryError("Authentication required.", 401);
      return withPrivateNoStore(NextResponse.json({ asset: await enqueueKnowledgeIndexRecovery(session.ownerId, assetId) }, { status: 202 }));
    }
    if (action === "retry_memory") {
      if (!session?.ownerId) throw new KnowledgeLibraryError("Authentication required.", 401);
      const tasks = await retryKnowledgeMemory(session.ownerId, assetId, input.attemptId, input.reason);
      return withPrivateNoStore(NextResponse.json({ tasks }, { status: 202 }));
    }
    exposeUnexpectedError = true;
    const ownerId = await resolveKnowledgeLibraryOwnerId(session?.ownerId, request.headers.get("x-delegate-representative"));
    if (action === "reprocess") {
      const queued = await queueKnowledgeAssetProcessing(ownerId, assetId);
      if (queued.queued) {
        await enqueueKnowledgeIngestion(ownerId, assetId);
      }
      return NextResponse.json({ asset: queued.asset }, { status: 202 });
    }
    const asset = await archiveKnowledgeAsset(ownerId, assetId, action === "archive");
    return NextResponse.json({ asset });
  } catch (error) {
    if (filesOnly) return withPrivateNoStore(knowledgeErrorResponse(error, "文件处理失败，请重新检查状态。", false));
    return knowledgeErrorResponse(error, "Failed to run knowledge action.", exposeUnexpectedError);
  }
}
