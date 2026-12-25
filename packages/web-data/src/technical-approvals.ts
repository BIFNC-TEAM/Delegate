import { toolExecutionRequestSchema } from "@delegate/compute-protocol";
import { assertOwnerCanAccessRepresentative, assertOwnerCanApproveCompute } from "./owner-access";
import { callComputeBroker } from "./compute-client";
import { prisma } from "./prisma";

/** Project only operation scope, never program source, raw arguments, file
 * contents, capability credentials or the entire generation snapshot. */
export function describeTechnicalOperation(payload: unknown) {
  try {
    const action = toolExecutionRequestSchema.parse(typeof payload === "string" ? JSON.parse(payload) : payload);
    if (!action.v2Approval || !action.logicalAction) return;
    if (action.isolatedPython) {
      const job = action.isolatedPython;
      const output = job.outputFileName ? `生成文件「${job.outputFileName}」并发回原会话` : "将计算结果发回原会话";
      return { title: "运行一次 Python 计算", scope: `在断网的临时环境中运行，最长 ${job.timeoutMs / 1000} 秒。${output}。`,
        inputs: job.inputs.map(file => file.fileName) };
    }
    if (action.capability === "browser" && action.url && action.browserMode === "deterministic" && !action.allowMutations) {
      const url = new URL(action.url);
      return { title: "浏览公开网页", scope: `单次访问 ${url.origin}，站点会收到访问请求。页面截图仅交付原会话。`, inputs: [] };
    }
    if (action.capability === "mcp" && action.toolName) {
      return { title: "调用外部工具", scope: `通过 ${action.bindingSlug || "已绑定服务"} 调用 ${action.toolName}。参数将发送给外部服务，可能改变服务中的数据。`,
        inputs: Object.keys(action.toolArguments ?? {}).slice(0, 32).map(k => k.slice(0, 100)) };
    }
  } catch { /* Unsafe or legacy data is never offered for approval. */ }
}

export async function getTechnicalApprovals(slug: string, ownerId: string) {
  const rep = await assertOwnerCanAccessRepresentative({ representativeSlug: slug, ownerId });
  await assertOwnerCanApproveCompute(ownerId);
  const where = { representativeId: rep.id, workspaceSkillReleaseId: null, toolExecutionId: { not: null },
    maximumApprovedEffect: { path: ["protocol"], equals: "v2_web_action" } };
  const select = { id: true, status: true, toolExecutionId: true, requestedAt: true, expiresAt: true,
    resolvedBy: true, requestPayloadHash: true, conversationId: true, generationRunId: true, sessionId: true,
    contact: { select: { displayName: true } } } as const;
  // Delayed expiry jobs must not fill the pending page with expired requests.
  const now = new Date();
  const [pending, recent, host] = await Promise.all([
    prisma.approvalRequest.findMany({ where: { ...where, status: "PENDING", expiresAt: { gt: now } },
      select, orderBy: { requestedAt: "asc" }, take: 50 }),
    prisma.approvalRequest.findMany({ where: { ...where, OR: [
      { status: { not: "PENDING" } }, { expiresAt: null }, { expiresAt: { lte: now } },
    ] }, select, orderBy: { requestedAt: "desc" }, take: 10 }),
    callComputeBroker<{ v2Approval?: number; pythonConfigured?: boolean }>("/internal/compute/features",
      { method: "GET", signal: AbortSignal.timeout(3000) }).catch(() => null),
  ]);
  const rows = [...new Map([...pending, ...recent].map(row => [row.id, row])).values()];
  const actions = rows.length ? await prisma.toolExecution.findMany({
    where: { id: { in: rows.flatMap(row => row.toolExecutionId ?? []) }, session: { representativeId: rep.id } },
    select: { id: true, status: true, transportOutcome: true, semanticOutcome: true, requestPayload: true,
      approvalRequestId: true, sessionId: true, requestPayloadHash: true },
  }) : [];
  const byId = new Map(actions.map(a => [a.id, a]));
  return {
    available: host?.v2Approval === 1, pythonConfigured: host?.pythonConfigured === true,
    items: rows.flatMap(row => {
      const action = byId.get(row.toolExecutionId ?? "");
      if (!action || action.sessionId !== row.sessionId || action.approvalRequestId !== row.id
        || !row.requestPayloadHash || action.requestPayloadHash !== row.requestPayloadHash) return [];
      const operation = describeTechnicalOperation(action.requestPayload);
      if (!operation) return [];
      const status = row.status === "PENDING" && (!row.expiresAt || row.expiresAt <= new Date()) ? "EXPIRED"
        : row.resolvedBy === "audience" ? "WITHDRAWN"
        : row.status !== "APPROVED" ? row.status
        : action.transportOutcome === "outcome_unknown" || action.semanticOutcome === "unknown" ? "UNKNOWN" : action.status;
      return [{ ...operation, id: row.id, status, requestedAt: row.requestedAt.toISOString(),
        expiresAt: row.expiresAt?.toISOString(), visitor: row.contact?.displayName || "访客",
        conversation: row.conversationId?.slice(-6), fingerprint: row.requestPayloadHash.slice(0, 12) }];
    }),
  };
}
