import type { ConversationDetailSnapshot, ConversationInboxSnapshot } from "@delegate/web-data";

type Message = ConversationDetailSnapshot["messages"][number];
type Task = ConversationInboxSnapshot["pending"][number];

type Entry =
  | { kind: "message"; message: Message }
  | { kind: "pending"; task: Task; hasReply: boolean }
  | { kind: "handled"; task: Task; hasReply: boolean };

// An exact request event already represents the submission. Render its live
// card in place. Never match a reply, a draft, or a similar-looking message.
export function inboxTimeline(messages: Message[], pending: Task[], handled: Task[]): Entry[] {
  const rows: { at: number; order: number; entry: Entry }[] = [];
  const submissions = new Map<string, number>();
  const replies = new Set<string>();
  const positions = new Map<string, number>();
  messages.forEach((message, i) => {
    positions.set(message.id, i);
    const event = message.serviceRequest;
    if (message.senderType !== "system" || message.redactedAt || !event?.requestId) return;
    if (event.type === "request") submissions.set("service:" + event.requestId, i);
    // A follow-up carries its own request ID and points back to the answered card.
    if (event.type === "request" && event.parentId) replies.add("service:" + event.parentId);
    if (event.type === "reply") replies.add("service:" + event.requestId);
  });
  const replaced = new Set<number>();
  const seen = new Set<string>();
  function add(task: Task, kind: "pending" | "handled") {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    const index = submissions.get(task.id);
    const anchor = index ?? (task.sourceMessageId ? positions.get(task.sourceMessageId) : undefined);
    if (index !== undefined) replaced.add(index);
    rows.push({
      at: Date.parse(anchor === undefined ? task.createdAt : messages[anchor]!.createdAt),
      order: anchor === undefined ? messages.length : anchor + 0.5,
      entry: { kind, task, hasReply: replies.has(task.id) },
    });
  }
  pending.forEach(task => add(task, "pending"));
  handled.forEach(task => add(task, "handled"));
  messages.forEach((message, i) => {
    if (!replaced.has(i)) rows.push({
      at: Date.parse(message.createdAt), order: i, entry: {kind: "message", message},
    });
  });
  return rows.sort((a, b) => a.at - b.at || a.order - b.order).map(row => row.entry);
}
