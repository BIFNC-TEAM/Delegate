import type { Preparation } from "@delegate/web-ui/service-request-controls";

export function isRequestConfirmationText(text: string): boolean {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replace(/[。！!，,、\s]/g, "");
  return ["确认", "确认发送", "确认提交", "确认发布", "确认并发送", "确认并发送申请", "确认提交申请", "提交申请", "发送申请", "confirm", "confirmandsend"].includes(normalized);
}

export function requestTextConfirmation(preparations: Preparation[], selectedKey: string | null, text: string, editing: boolean, displayedKey?: string | null):
  { operation: "confirm"; id: string; revision: number; text: string } | { error: string } | null {
  if (!isRequestConfirmationText(text)) return null;
  if (editing) return { error: "请先保存草稿修改，再确认发送。" };
  const eligible = preparations.filter(p => p.status === "draft" && !p.confirmationPending && !p.publicationState);
  if (selectedKey && displayedKey && selectedKey !== displayedKey) return { error: "此前选中的事项已变化，请重新选择并检查当前草稿。" };
  const currentKey = displayedKey ?? selectedKey;
  const bound = currentKey ? eligible.find(p => `preparation:${p.id}` === currentKey) : undefined;
  if (currentKey && !bound) return { error: "当前面板不是可确认的草稿，请先选择并检查要发送的草稿。" };
  if (!selectedKey && eligible.length > 1) return { error: "有多份待确认草稿，请先在面板中选择要发送的草稿。" };
  const current = bound ?? (eligible.length === 1 ? eligible[0] : undefined);
  if (!current) return { error: "当前没有已保存的待确认草稿；已发布或已取消的草稿不会重复发送。" };
  return { operation: "confirm", id: current.id, revision: current.revision, text: text.trim() };
}
