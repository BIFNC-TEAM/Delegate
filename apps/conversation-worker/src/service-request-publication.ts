import { z } from "zod";

const receiptSchema = z.object({ results: z.array(z.object({ request: z.object({
  id: z.string().min(1), direction: z.literal("visitor_to_owner"),
  content: z.string().min(1), status: z.enum(["pending", "accepted", "rejected", "completed", "disabled"]),
}) })).min(1) });

/** Only a host publication result may produce this success message. Never use
 * the preparation id or model prose as evidence of a formal application. */
export function publishedServiceRequestText(value: unknown, preparationId: string): string {
  const receipt = receiptSchema.parse(value);
  if (receipt.results.some(r => r.request.id === preparationId)) throw new Error("invalid_publication_receipt");
  const labels = { pending: "待 owner 审批", accepted: "已同意", rejected: "已拒绝", completed: "已处理", disabled: "已失效" };
  return `申请已成功发布。\n\n${receipt.results.map(({ request }) => `申请编号：${request.id}\n当前状态：${labels[request.status]}`).join("\n\n")}\n\n此草稿已结束，后续结果会在对话中更新。`;
}
