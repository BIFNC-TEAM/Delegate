import type { Locale } from "@delegate/web-ui";
import type { Preparation } from "@delegate/web-ui/service-request-controls";

export const requestConfirmationLabel = {
  zh: "确认并发送申请",
  en: "Confirm and send request",
} as const;

const confirmationPhrases = new Set([
  "确认", "确认发送", "确认提交", "确认发布", "确认并发送", "确认提交申请", "提交申请", "发送申请",
  "confirm", "confirm and send",
  ...Object.values(requestConfirmationLabel).map(label => label.toLowerCase()),
]);

const copy = {
  zh: {
    editing: "请先保存草稿修改，再确认发送。",
    selectionChanged: "此前选中的事项已变化，请重新选择并检查当前草稿。",
    notConfirmable: "当前面板不是可确认的草稿，请先选择并检查要发送的草稿。",
    multipleDrafts: "有多份待确认草稿，请先在面板中选择要发送的草稿。",
    noDraft: "当前没有已保存的待确认草稿；已发布或已取消的草稿不会重复发送。",
    busy: "正在处理当前申请，请稍后再确认。",
    loading: "正在读取当前申请草稿，请稍后再确认。",
    attachments: "确认草稿时请先移除聊天附件；附件不会被静默加入已检查的申请。",
  },
  en: {
    editing: "Save your draft changes before confirming.",
    selectionChanged: "The selected item changed. Select and review the current draft again.",
    notConfirmable: "Choose and review a draft before confirming.",
    multipleDrafts: "More than one draft is awaiting confirmation. Choose the draft to send.",
    noDraft: "There is no saved draft awaiting confirmation. Submitted or canceled drafts will not be sent again.",
    busy: "The current request is being processed. Try confirming again in a moment.",
    loading: "Loading the current request draft. Try confirming again in a moment.",
    attachments: "Remove chat attachments before confirming. Attachments will not be added to the reviewed request.",
  },
};

export function isRequestConfirmationText(text: string): boolean {
  const phrase = text.trim().toLowerCase()
    .replace(/[\p{Zs}\t]+/gu, " ")
    .replace(/ ?[.。]$/u, "")
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "");
  return confirmationPhrases.has(phrase);
}

export function requestTextConfirmation(preparations: Preparation[], selectedKey: string | null, text: string, editing: boolean, displayedKey?: string | null, locale: Locale = "zh"):
  { operation: "confirm"; id: string; revision: number; text: string } | { error: string } | null {
  const t = copy[locale];
  if (!isRequestConfirmationText(text)) return null;
  if (editing) return { error: t.editing };
  const eligible = preparations.filter(p => p.status === "draft" && !p.confirmationPending && !p.publicationState);
  if (selectedKey && displayedKey && selectedKey !== displayedKey) return { error: t.selectionChanged };
  const currentKey = displayedKey ?? selectedKey;
  const bound = currentKey ? eligible.find(p => `preparation:${p.id}` === currentKey) : undefined;
  if (currentKey && !bound) return { error: t.notConfirmable };
  if (!selectedKey && eligible.length > 1) return { error: t.multipleDrafts };
  const current = bound ?? (eligible.length === 1 ? eligible[0] : undefined);
  if (!current) return { error: t.noDraft };
  return { operation: "confirm", id: current.id, revision: current.revision, text: text.trim() };
}

export function routeRequestTextConfirmation(input: {
  preparations: Preparation[]; selectedKey: string | null; displayedKey?: string | null;
  text: string; editing: boolean; busy: boolean; ready: boolean; hasAttachments: boolean; locale?: Locale;
}): { type: "chat" } | { type: "blocked"; error: string } |
  { type: "confirm"; operation: { operation: "confirm"; id: string; revision: number; text: string } } {
  const t = copy[input.locale ?? "zh"];
  if (!isRequestConfirmationText(input.text)) return { type: "chat" };
  if (input.busy) return { type: "blocked", error: t.busy };
  if (!input.ready) return { type: "blocked", error: t.loading };
  const active = input.preparations.some(p => p.status === "draft" || p.status === "clarifying");
  if (!active && !input.selectedKey && !input.displayedKey && !input.editing) return { type: "chat" };
  if (input.hasAttachments) return { type: "blocked", error: t.attachments };
  const operation = requestTextConfirmation(input.preparations, input.selectedKey, input.text, input.editing, input.displayedKey, input.locale);
  if (!operation) return { type: "chat" };
  return "error" in operation ? { type: "blocked", error: operation.error } : { type: "confirm", operation };
}
