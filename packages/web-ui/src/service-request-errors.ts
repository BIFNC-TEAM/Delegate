import type { Locale } from "./locale";

const messages: Readonly<Record<string, Record<Locale, string>>> = {
  authentication_required: {
    zh: "请登录后继续申请或回复。",
    en: "Sign in to continue with the request or reply.",
  },
  confirmation_required: {
    zh: "请先检查并确认当前草稿。",
    en: "Review and confirm the current draft first.",
  },
  revision_conflict: {
    zh: "草稿已更新，请检查最新版本。",
    en: "The draft changed. Review the latest version.",
  },
  state_conflict: {
    zh: "这条申请已处理，请查看最新状态。",
    en: "This request was already handled. Check its latest status.",
  },
  preparation_state_conflict: {
    zh: "草稿已处理，请查看最新状态。",
    en: "This draft was already handled. Check its latest status.",
  },
  invalid_operation: {
    zh: "请检查必填内容和选项。",
    en: "Check the required information and options.",
  },
  invalid_answer: {
    zh: "请填写补充信息。",
    en: "Enter the additional information.",
  },
  invalid_options: {
    zh: "请检查回复选项。",
    en: "Check the reply options.",
  },
  duplicate_options: {
    zh: "回复选项不能重复。",
    en: "Reply options must be unique.",
  },
  additional_information_required: {
    zh: "该选项还需补充具体信息，请填写后再提交。",
    en: "This option requires more information. Add it before submitting.",
  },
  request_not_permitted: {
    zh: "当前服务类别不接受申请，请保留内容并查看可申请的类别。",
    en: "This service category does not accept requests right now. Keep your details and check the available categories.",
  },
  clarification_already_answered: {
    zh: "答案已保存，请等待代表整理。",
    en: "Your answer was saved. Wait for the representative to continue.",
  },
  clarification_in_progress: {
    zh: "代表仍在整理，请等待当前任务完成。",
    en: "The representative is preparing your request. Wait for the current step to finish.",
  },
  transaction_retry_exhausted: {
    zh: "服务冲突重试后仍未成功，内容已保留，请稍后重试。",
    en: "The operation could not be saved after a conflict. Your content was kept. Try again later.",
  },
  idempotency_conflict: {
    zh: "本次提交与已保存的操作不同，请先刷新查看最新状态。",
    en: "This submission differs from the saved operation. Refresh to check the latest status.",
  },
  human_control_active: {
    zh: "当前由人工接待，可通过独立申请表单提交。",
    en: "A human is assisting you. Use the manual form to submit a request.",
  },
  version_conflict: {
    zh: "服务版本已更新，请刷新后重新准备。",
    en: "The service changed. Refresh and prepare the request again.",
  },
  payload_too_large: {
    zh: "提交内容太长，请缩短后重试。",
    en: "The submission is too large. Shorten it and try again.",
  },
  too_many_requests: {
    zh: "本次申请条目过多，请减少条目后重试。",
    en: "There are too many items in this submission. Reduce the number and try again.",
  },
  chain_too_long: {
    zh: "这条申请的历史过长，暂时无法生成后续草稿。",
    en: "The request has too much history to prepare another draft.",
  },
  public_chat_rate_limited: {
    zh: "操作过于频繁，请稍后再试。",
    en: "Too many requests. Wait a moment before trying again.",
  },
  request_summary_timeout: {
    zh: "生成补充草稿超时，回复未发送。请核对已填写的回复，再重新生成草稿。",
    en: "Preparing your follow-up draft timed out. Your reply was not sent. Review your reply and try again.",
  },
  request_workflow_unavailable: {
    zh: "服务暂时不可用，请先刷新查看申请状态，再决定是否重试。",
    en: "The service is temporarily unavailable. Refresh to check the request status before trying again.",
  },
};

export function requestWorkflowErrorMessage(error: unknown, locale: Locale, fallback: string): string {
  const code = error instanceof Error ? error.message : error;
  return typeof code === "string" && Object.hasOwn(messages, code) ? messages[code]![locale] : fallback;
}

export function requestErrorsAfterRefresh(
  previous: { operation: string; refresh: string },
  source: "manual" | "background",
  refresh = "",
) {
  return { operation: source === "manual" && !refresh ? "" : previous.operation, refresh };
}
