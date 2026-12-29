import { isAgentBehaviorSupportedByV2, type AgentBehavior } from "@delegate/domain";
import type { OwnerBillingCatalog, RepresentativeOperationsSnapshot } from "@delegate/web-data";
import { pricingIssue, restrictedPriceConflict } from "@delegate/web-data/workbench-price-check";

export const workbenchAnswerHint = "请在“基本信息”中将回答范围设为“允许通用问答和公开查询”，专业知识依据选择“先查授权资料”或“通用解释可直答”，保存草稿后再发布。";

export function publicationAnswerIssue(
  saved: AgentBehavior | undefined,
  checks: ReadonlyArray<{ id: string; complete: boolean }>,
) {
  // Setup and operations are read separately. Neither stale response may
  // override an incompatible policy observed in the other.
  if (!isAgentBehaviorSupportedByV2(saved)) return workbenchAnswerHint;
  const policy = checks.find(check => check.id === "answer_policy");
  if (!policy) return "暂时无法核验回答规则，请重新检查。";
  return policy.complete ? "" : "回答规则已变化，请刷新页面后在“基本信息”中核对。";
}

export function publicationPriceReadiness(
  mode: RepresentativeOperationsSnapshot["publicationPricing"] | "loading",
  catalog: OwnerBillingCatalog | null,
  error: string,
) {
  if (!error && mode === "catalog" && catalog) {
    const issue = pricingIssue(catalog);
    return { ok: !issue, waiting: false, note: issue || "当前生效设置无权益冲突", catalog };
  }
  const waiting = !error && (mode === "loading" || mode === "catalog");
  const ok = !error && mode === "passed";
  const note = error || (waiting ? "正在检查价格与人工权益…" : ok ? "价格与人工权益校验通过"
    : mode === "blocked" ? restrictedPriceConflict : "暂时无法核验价格与人工权益，请重新检查。");
  return { ok, waiting, note, catalog: null };
}

// Match the server's workbench exemptions without weakening legacy releases.
export function publicationReadiness(id: string, checks: ReadonlyArray<{id: string; complete: boolean}>) {
  const optional = (key: string) => id.startsWith("onboarding-") && (key === "knowledge" || key === "channel");
  const required = checks.filter(check => !optional(check.id));
  const completed = required.filter(check => check.complete).length;
  return { optional, required: required.length, completed, ready: required.length > 0 && completed === required.length };
}

// Publication conflicts can carry a reason alone. Keep an unreadable success
// as a lost receipt so confirmation retries use the same operation ID.
export async function readPublicationResponse<T>(response: Response): Promise<T> {
  if (response.ok) return response.json();
  const payload = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  if (payload?.code === "knowledge_not_ready")
    throw new Error("资料尚未就绪，请在“知识与规则”中检查关联文件并重新预览。");
  if (payload?.code === "answer_policy_unsupported")
    throw new Error("当前回答规则不支持发布。" + workbenchAnswerHint);
  throw new Error(typeof payload?.error === "string" ? payload.error : "未能核验发布信息，请刷新后重试。");
}
