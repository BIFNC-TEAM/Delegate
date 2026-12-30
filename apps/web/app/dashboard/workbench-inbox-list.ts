import type { Locale } from "@delegate/web-ui";
import { inboxPreviewText } from "./inbox-system-text";
import type { ConversationInboxSnapshot as Inbox } from "@delegate/web-data";

export type InboxTab = "all" | "pending" | "leads" | "handled";
export type InboxFilter = "all" | "unread" | "suggested" | "human" | "ai";
export type LeadFilter = "active" | "new" | "linked" | "dismissed" | "all";
type Item = Inbox["conversations"][number];
type Request = Inbox["pending"][number];
type Lead = Inbox["leads"][number];

export function leadState(lead: Lead, handled: Set<string>) {
  if (lead.ignored || lead.status === "archived") return "dismissed";
  if (lead.status === "won" || lead.status === "lost") return lead.status;
  if (lead.handoffRequestId)
    return handled.has(lead.handoffRequestId) ? "handled" : "linked";
  return "new";
}

export function inboxRows(
  data: Inbox,
  tab: InboxTab,
  filter: InboxFilter,
  leadFilter: LeadFilter,
  search: string,
  matchingMessages: Set<string>,
  locale: Locale = "zh",
) {
  const contacts = new Map(data.conversations.map((c) => [c.id, c]));
  const suggested = new Set(
    data.pending
      .filter(
        (p) =>
          p.kind !== "approval" &&
          p.conversationId &&
          !contacts.get(p.conversationId)?.assignedOperatorName,
      )
      .map((p) => p.conversationId),
  );
  const handled = new Set((data.handled ?? []).map((p) => p.id));
  const activeLeadCount = data.leads.filter((l) =>
    ["new", "linked"].includes(leadState(l, handled)),
  ).length;
  type Row = {
    id: string;
    contact?: Item | undefined;
    name: string;
    summary: string;
    time: string;
    request?: Request;
    lead?: Lead;
  };
  let rows: Row[];
  if (tab === "pending" || tab === "handled") {
    rows = (tab === "pending" ? data.pending : (data.handled ?? [])).map(
      (r) => ({
        id: r.id,
        contact: contacts.get(r.conversationId ?? ""),
        name: r.contactName,
        summary: r.summary || r.reason,
        time: r.createdAt,
        request: r,
      }),
    );
  } else if (tab === "leads") {
    rows = data.leads
      .filter((l) => {
        const state = leadState(l, handled);
        return (
          leadFilter === "all" ||
          (leadFilter === "active"
            ? state === "new" || state === "linked"
            : leadFilter === "linked"
              ? state === "linked" || state === "handled"
              : state === leadFilter)
        );
      })
      .map((l) => ({
        id: l.id,
        contact: contacts.get(l.conversationId ?? ""),
        name: l.contactName,
        summary: l.title,
        time: l.updatedAt,
        lead: l,
      }));
  } else {
    rows = data.conversations.map((c) => ({
      id: c.id,
      contact: c,
      name: c.contactName,
      summary: inboxPreviewText(c, locale),
      time: c.lastMessageAt,
    }));
  }
  const query = search.trim().toLowerCase();
  const requestTitles = new Map<string, string>();
  if (query)
    for (const r of [...data.pending, ...(data.handled ?? [])]) {
      if (r.conversationId)
        requestTitles.set(
          r.conversationId,
          [requestTitles.get(r.conversationId), r.reason, r.summary].join(" "),
        );
    }
  rows = rows.filter(({ contact: c, name, summary, request, lead }) => {
    if (
      (filter === "unread" && !c?.unreadCount) ||
      (filter === "suggested" && !suggested.has(c?.id)) ||
      (filter === "human" && !c?.assignedOperatorName) ||
      (filter === "ai" && (!c || c.assignedOperatorName))
    )
      return false;
    // Message previews can be older than the server's visibility check.
    // Only localized system labels need a lookup the raw message query cannot do.
    const systemLabel = c?.lastSenderType === "system" ? inboxPreviewText(c, locale) : undefined;
    return (
      !query ||
      (c && matchingMessages.has(c.id)) ||
      [
        name,
        request || lead ? summary : undefined,
        c?.contactHandle,
        systemLabel !== c?.lastMessage ? systemLabel : undefined,
        request?.reason,
        lead?.summary,
        lead?.kind,
        requestTitles.get(c?.id ?? ""),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query)
    );
  });
  return { rows, suggested, activeLeadCount, handled };
}

export async function inboxRequest<T>(
  url: string,
  options?: RequestInit,
): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "会话暂时无法读取，请重试。");
  }
  return response.json();
}
