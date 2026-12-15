import { z } from "zod";

const receiptSchema = z.object({ results: z.array(z.object({ request: z.object({
  id: z.string().trim().min(1), direction: z.literal("visitor_to_owner"),
  status: z.enum(["pending", "accepted", "rejected", "completed", "disabled"]),
}) })).min(1) });

/** Only a host publication result may produce this success message. Never use
 * the preparation id or model prose as evidence of a formal application. */
export function publishedServiceRequestText(value: unknown, preparationId: string, recovered = false): string | null {
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.results.some(r => r.request.id === preparationId)) return null;
  if (recovered) return `原申请已发出。\n\n${parsed.data.results.map(({ request }) => `申请编号：${request.id}`).join("\n")}\n\n请在申请记录查看当前状态。`;
  const labels = { pending: "待 owner 审批", accepted: "已同意", rejected: "已拒绝", completed: "已处理", disabled: "已失效" };
  return `申请已成功发布。\n\n${parsed.data.results.map(({ request }) => `申请编号：${request.id}\n当前状态：${labels[request.status]}`).join("\n\n")}\n\n此草稿已结束，后续结果会在对话中更新。`;
}
