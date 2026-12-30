"use client";
import { AssistantAnswer } from "./assistant-answer";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  Eye,
  Info,
  ScanSearch,
  ShieldCheck,
  Shield,
  ArrowDown,
  FileText,
  MessagesSquare,
  UserRound,
} from "lucide-react";
import type {
  ConversationInboxSnapshot as Inbox,
  ConversationDetailSnapshot as Detail,
} from "@delegate/web-data";
import type { Locale } from "@delegate/web-ui";
import { formatMessageTime } from "./dashboard-time";
import { inboxSystemText } from "./inbox-system-text";
import { inboxTimeline } from "./workbench-inbox-timeline";
import { inboxRequest } from "./workbench-inbox-list";
import {
  FeedbackDialog,
  FeedbackNotice,
  MessageTools,
  type FeedbackView,
} from "./workbench-inbox-feedback";

export type ReplyDraft = { text: string; key: string };

type Props = {
  contact: Inbox["conversations"][number];
  initial: Detail | null;
  base: string;
  zone: string;
  locale: Locale;
  ownerId: string;
  revision: number;
  refresh: () => void;
  draft: ReplyDraft | undefined;
  onEdit: (text: string) => void;
  onSent: (key: string) => void;
  pending: Inbox["pending"];
  handled: Inbox["pending"];
  lead: Inbox["leads"][number] | undefined;
  mobileOpen: boolean;
  markRead: boolean;
  onBack: () => void;
  selectedTask?: string | undefined;
  onTask: (id: string, done: boolean) => void;
  onConversation: () => void;
};

export function InboxThread({
  contact,
  initial,
  base,
  zone,
  locale,
  ownerId,
  revision,
  refresh,
  draft,
  onEdit,
  onSent,
  pending,
  handled,
  lead,
  mobileOpen,
  markRead,
  onBack,
  onConversation,
  onTask,
  selectedTask,
}: Props) {
  const [detail, setDetail] = useState(initial),
    [error, setError] = useState(""),
    [readError, setReadError] = useState("");
  const text = draft?.text ?? "";
  const [busy, setBusy] = useState(false);
  const [expanded, expand] = useState<string[]>([]);
  useEffect(() => {
    if (selectedTask) expand([selectedTask]);
  }, [selectedTask]);
  const [view, setView] = useState<FeedbackView | null>(null),
    [banner, setBanner] = useState("");
  const [decision, setDecision] = useState<{
    task: string;
    outcome: "accept" | "decline" | "follow_up";
    optionId?: string;
    key?: string;
    preview?: { id: string; revision: number; payload: { items: { options: { label: string }[] }[] } };
    text: string;
  } | null>(null);
  const [highlight, setHighlight] = useState("");
  const [older, setOlder] = useState<Detail["messages"]>([]);
  const [hasEarlier, setHasEarlier] = useState(true),
    [paging, setPaging] = useState(false);
  const pageLock = useRef(false),
    lastMarked = useRef("");
  const lock = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const url = base + "/" + encodeURIComponent(contact.id),
    cursor = contact.readCursor ?? contact.lastMessageAt;
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      try {
        const record = await inboxRequest<Detail>(url, {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setDetail(record);
        setReadError("");
        if (
          markRead &&
          contact.unreadCount &&
          lastMarked.current !== cursor &&
          (mobileOpen || !window.matchMedia("(max-width:700px)").matches)
        ) {
          const result = await inboxRequest<{ readAt: string | null }>(url, {
            method: "PATCH",
            signal: abort.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "mark_read", readCursor: cursor }),
          });
          // The list poll updates the count. A newer message will arrive with a different cursor.
          if (result.readAt && !abort.signal.aborted) {
            lastMarked.current = cursor;
            refresh();
          }
        }
      } catch (e) {
        if (!abort.signal.aborted)
          setReadError(e instanceof Error ? e.message : "无法读取会话。");
      }
    }
    void load();
    return () => abort.abort();
  }, [
    url,
    cursor,
    contact.episodeState,
    contact.detailRevision,
    contact.assignedOperatorName,
    contact.unreadCount,
    revision,
    mobileOpen,
    markRead,
    refresh,
  ]);
  const mine =
    detail?.assignment?.operatorId ===
    (ownerId === "local" ? "local-owner" : ownerId);
  const human = !!detail?.assignment;
  const messages = [
    ...new Map(
      [...older, ...(detail?.messages ?? [])].map((m) => [m.id, m]),
    ).values(),
  ];
  const timeline = inboxTimeline(messages, pending, handled);
  const scroll = useRef<HTMLDivElement>(null);
  const lastJump = useRef("");
  const showingLead = Boolean(lead);
  const taskKey = selectedTask ?? (showingLead ? "lead" : "chat");
  const ready = !!detail;
  const positioned = useRef("");
  function jumpToTask(id: string) {
    const box = scroll.current;
    const card = document.getElementById("inbox-task-" + id);
    if (!box || !card || !box.contains(card)) return;
    box.scrollTop += card.getBoundingClientRect().top - box.getBoundingClientRect().top - 20;
    card.focus({preventScroll: true});
    lastJump.current = id;
  }
  useEffect(() => {
    const narrow = window.matchMedia("(max-width:700px)").matches;
    if (narrow && !mobileOpen) {
      positioned.current = "";
      return;
    }
    if (!ready || positioned.current === taskKey || !scroll.current) return;
    const box = scroll.current;
    const frame = requestAnimationFrame(() => {
      if (narrow) box.closest(".d-inbox-detail")?.scrollIntoView({ block: "start" });
      if (selectedTask) jumpToTask(selectedTask);
      else box.scrollTop = showingLead ? 0 : box.scrollHeight;
      positioned.current = taskKey;
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, taskKey, selectedTask, showingLead, mobileOpen]);
  function nextTask() {
    const ids = timeline.flatMap(row => row.kind === "pending" ? [row.task.id] : []);
    const id = ids[(ids.indexOf(lastJump.current) + 1) % ids.length];
    if (!id) return;
    expand(old => old.includes(id) ? old : [...old, id]);
    requestAnimationFrame(() => jumpToTask(id));
  }
  async function loadEarlier() {
    if (pageLock.current || !messages[0]) return;
    pageLock.current = true;
    setPaging(true);
    setError("");
    try {
      const first = messages[0];
      const query = new URLSearchParams({
        before: first.id,
        at: first.createdAt,
        legacy: detail?.legacyTurns ? "1" : "0",
      });
      const page = await inboxRequest<Detail>(url + "?" + query);
      if (mounted.current) {
        setOlder((old) => [...page.messages, ...old]);
        setHasEarlier(page.messages.length === 200);
      }
    } catch (e) {
      if (mounted.current)
        setError(e instanceof Error ? e.message : "之前的消息暂时无法读取。");
    } finally {
      pageLock.current = false;
      if (mounted.current) setPaging(false);
    }
  }
  async function sendDecision(row: Inbox["pending"][number], cancel = false) {
    if (!decision || decision.task !== row.id || lock.current) return;
    if (!row.serviceRequest) {
      const result = await inboxAction({ action: "decide", taskId: row.id, outcome: decision.outcome, text: decision.text });
      if (result) {
        setDecision(null);
        onTask(row.id, true);
      }
      return;
    }
    const endpoint = base.replace(/\/conversations$/, "/request-workflow");
    const send = <T,>(data: object) => inboxRequest<T>(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (cancel && decision.preview) {
        await send({ operation: "cancel", id: decision.preview.id, revision: decision.preview.revision });
        if (mounted.current) setDecision(null);
        return;
      }
      if (decision.outcome !== "follow_up") {
        await send({ operation: "select", id: row.serviceRequest.id, selectedOptionId: decision.optionId, text: decision.text });
      } else if (decision.preview) {
        await send({ operation: "confirm", id: decision.preview.id, revision: decision.preview.revision });
      } else {
        const preview = await send<NonNullable<typeof decision.preview>>({
          operation: "preview", parentId: row.serviceRequest.id, key: decision.key, text: decision.text,
        });
        if (mounted.current) setDecision({ ...decision, preview });
        return;
      }
      if (mounted.current) {
        setDecision(null);
        refresh();
        onTask(row.id, true);
      }
    } catch (e) {
      if (mounted.current) {
        const conflict = e instanceof Error && ["state_conflict", "revision_conflict"].includes(e.message);
        setError(conflict ? "这条申请刚刚有更新，请查看最新状态。" : "申请处理失败，请重试。");
        refresh();
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function inboxAction(data: object) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await inboxRequest<{ id: string }>(
        url + "/inbox-actions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
      );
      refresh();
      return result;
    } catch (e) {
      if (mounted.current)
        setError(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function locate(id: string) {
    const focus = () => {
      const element = document.getElementById("inbox-msg-" + id);
      if (element) {
        element.scrollIntoView({ block: "center" });
        element.focus({ preventScroll: true });
        setHighlight(id);
        return true;
      }
      return false;
    };
    if (focus() || pageLock.current) return;
    pageLock.current = true;
    setPaging(true);
    setError("");
    try {
      let first = messages[0];
      while (first && mounted.current) {
        const query = new URLSearchParams({
          before: first.id,
          at: first.createdAt,
        });
        const page = await inboxRequest<Detail>(url + "?" + query);
        if (!mounted.current) return;
        setOlder((old) => [...page.messages, ...old]);
        if (page.messages.some((m) => m.id === id)) {
          requestAnimationFrame(focus);
          return;
        }
        if (page.messages.length < 200 || page.messages[0]?.id === first.id)
          break;
        first = page.messages[0];
      }
      setError("来源消息已不可用。");
    } catch (e) {
      if (mounted.current)
        setError(e instanceof Error ? e.message : "无法定位消息。");
    } finally {
      pageLock.current = false;
      if (mounted.current) setPaging(false);
    }
  }
  // The list and detail poll independently. A selected handoff identifies
  // its own request, even if the detail now describes a newer application.
  function handoffReceipt(task?: Inbox["pending"][number]) {
    if (task?.kind === "handoff") return task.directHandoff ? task.id : undefined;
    return detail?.activeHandoffId;
  }
  const selectedRequest = pending.find(task => task.id === selectedTask)
    ?? handled.find(task => task.id === selectedTask);
  async function act(
    action: "assign" | "return_to_ai" | "reply" | "complete_handoff",
    handoffId?: string,
  ) {
    const sending = action === "reply" ? draft : undefined;
    if (
      lock.current ||
      !detail ||
      (action === "reply" && (!mine || !sending?.text.trim()))
    )
      return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await inboxRequest(url, {
        method: sending ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          sending
            ? {
                kind: "reply",
                text: sending.text.trim(),
                clientMessageId: sending.key,
              }
            : { action, handoffId },
        ),
      });
      if (sending) onSent(sending.key);
      refresh();
      if (mounted.current) setDetail(await inboxRequest<Detail>(url));
    } catch (e) {
      if (mounted.current)
        setError(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const messageTime = (iso: string) => formatMessageTime(iso, locale, zone);
  return (
    <section
      className="d-inbox-detail"
      aria-label={contact.contactName + "的会话"}
    >
      <header className="d-inbox-thread-head">
        <button
          aria-label="返回会话列表"
          className="d-button d-ghost d-inbox-back"
          onClick={onBack}
        >
          <ArrowLeft />
        </button>
        <span className="d-inbox-avatar slate">
          {Array.from(contact.contactName)[0]}
        </span>
        <div className="d-inbox-thread-title">
          <h2>{contact.contactName}</h2>
          <p>
            {[
              contact.contactHandle,
              contact.channel === "web" ? "网页" : contact.channel,
              human
                ? mine
                  ? "你正在接待"
                  : detail?.assignment?.operatorName + " 正在接待"
                : "对外代理接待中",
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="d-inbox-thread-actions">
          {pending.length > 0 && (
            <button type="button" className="d-button d-inbox-jump" onClick={nextTask}
              title={pending.length > 1 ? "依次定位待处理事项" : "定位待处理事项"}>
              <ShieldCheck />待处理 {pending.length}
            </button>
          )}
          {!lead && (
            <button
              className="d-button d-ghost"
              onClick={() => setView({ mode: "visitor" })}
            >
              <Eye />
              访客视角
            </button>
          )}
          {lead ? (
            <button className="d-button" onClick={onConversation}>
              <MessagesSquare /> 查看会话
            </button>
          ) : (
            <button
              className="d-button"
              disabled={busy || !detail || (human && !mine)}
              onClick={() => act(human ? "return_to_ai" : "assign", handoffReceipt(selectedRequest))}
            >
              {human ? <Bot /> : <UserRound />}
              {human ? "交还对外代理" : "人工接管"}
            </button>
          )}
        </div>
      </header>
      {(error || readError) && (
        <p className="d-error" role="alert">
          {error || readError}{" "}
          {readError && (
            <button className="d-button d-ghost" onClick={refresh}>
              重试
            </button>
          )}
        </p>
      )}
      {banner && (
        <div className="d-inbox-feedback-banner" role="status">
          <span>
            <CircleCheck />
            {banner}
          </span>
        </div>
      )}
      <div className="d-inbox-thread-scroll" ref={scroll}>
        {lead && (
          <section className="d-lead-card">
            <header className="d-lead-card-head">
              <div>
                <ScanSearch />
              </div>
              <div>
                <small>
                  {lead.source ?? "服务记录"} · {lead.kind}
                </small>
                <h3>{lead.title}</h3>
              </div>
            </header>
            <p className="d-lead-summary">{lead.summary}</p>
            {lead.evidence && (
              <>
                <dl className="d-lead-facts">
                  <div>
                    <dt>识别依据</dt>
                    <dd>访客在消息中明确提出业务需求。</dd>
                  </div>
                </dl>
                <section className="d-lead-evidence">
                  <h4>来源记录</h4>
                  <blockquote>
                    {lead.evidence.text}
                    <small>
                      {contact.contactName} ·{" "}
                      {messageTime(lead.evidence.createdAt)}
                    </small>
                  </blockquote>
                  <button
                    className="d-button d-ghost"
                    disabled={paging}
                    onClick={() => void locate(lead.evidence!.id)}
                  >
                    定位这条消息 <ArrowDown />
                  </button>
                </section>
                <p className="d-lead-caution">
                  <Info />
                  服务范围、预算和安排仍需向访客确认。
                </p>
              </>
            )}
          </section>
        )}
        <div className="d-inbox-messages" role="log" aria-label="会话消息">
          {hasEarlier && detail?.messages.length === 200 && (
            <button
              className="d-button d-ghost"
              disabled={paging}
              onClick={loadEarlier}
            >
              查看更早的消息
            </button>
          )}
          {timeline.map(entry => {
            if (entry.kind === "pending") {
              const r = entry.task;
              return (
                <section className="d-inbox-request" key={r.id} id={"inbox-task-" + r.id} tabIndex={-1}>
                  <button
                    className="d-inbox-request-toggle"
                    aria-expanded={expanded.includes(r.id)}
                    onClick={() =>
                      expand((old) =>
                        old.includes(r.id)
                          ? old.filter((id) => id !== r.id)
                          : [...old, r.id],
                      )
                    }
                  >
                    {r.kind === "approval" ? <ShieldCheck /> : <UserRound />}
                    <span>
                      <small>
                        {r.kind === "approval" ? "待审批" : r.kind === "lead" ? "待跟进" : "待接待"} · {messageTime(r.createdAt)}
                      </small>
                      <strong>{r.title || r.summary || r.reason}</strong>
                    </span>
                    {expanded.includes(r.id) ? <ChevronUp /> : <ChevronDown />}
                  </button>
                  {expanded.includes(r.id) && (
                    <div className="d-inbox-request-body">
                      {r.title && r.title !== r.summary && <p>{r.summary}</p>}
                      <dl className="d-inbox-request-grid">
                        {r.reason && r.reason !== r.boundary && r.reason !== r.summary && (
                          <div>
                            <dt>触发原因</dt>
                            <dd>{r.reason}</dd>
                          </div>
                        )}
                        {r.files && r.files.length > 0 && (
                          <div>
                            <dt>相关材料</dt>
                            <dd>{r.files.join("、")}</dd>
                          </div>
                        )}
                        {r.sourceMessageId && (
                          <div>
                            <dt>来源消息</dt>
                            <dd>
                              <button
                                className="d-button d-ghost"
                                onClick={() => void locate(r.sourceMessageId!)}
                              >
                                定位这条消息 <ArrowDown />
                              </button>
                            </dd>
                          </div>
                        )}
                      </dl>
                      {(r.kind === "lead" || r.boundary) && (
                        <div className="d-inbox-boundary">
                          <Shield />
                          {r.kind === "lead"
                            ? "来源：商业线索 · 由你加入待处理"
                            : "触发服务边界：" + r.boundary}
                        </div>
                      )}
                      {r.kind === "approval" ? (
                        decision?.task === r.id ? (
                          <div className="d-inbox-decision">
                            <label className="d-field">
                              <span className="d-label">
                                {decision.outcome === "follow_up" ? "请访客补充的信息" : decision.outcome === "accept"
                                  ? "确认后发送给用户"
                                  : "向用户说明原因"}
                              </span>
                              <textarea
                                rows={3}
                                maxLength={1200}
                                readOnly={!!decision.preview || busy}
                                value={decision.text}
                                onChange={(e) =>
                                  setDecision({ ...decision, key: crypto.randomUUID(), text: e.target.value })
                                }
                              />
                            </label>
                            {decision.preview && (
                              <div className="d-inbox-answer-options">
                                <span>访客可选项</span>
                                {decision.preview.payload.items[0]?.options.map((option, i) =>
                                  <span key={i}>{option.label}</span>
                                )}
                              </div>
                            )}
                            <div className="d-row">
                              <button
                                className="d-button"
                                onClick={() => decision.preview ? void sendDecision(r, true) : setDecision(null)}
                                disabled={busy}
                              >
                                返回
                              </button>
                              <button
                                className="d-button d-primary"
                                disabled={busy || !decision.text.trim()}
                                onClick={() => void sendDecision(r)}
                              >
                                {busy ? "处理中…" : decision.outcome === "follow_up" ? (decision.preview ? "确认发送" : "预览补问")
                                  : decision.outcome === "accept" ? "确认并回复" : "拒绝并回复"}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="d-row">
                            {(r.serviceRequest?.options ?? [
                              { id: "accept", label: "同意", action: "accept" },
                              { id: "reject", label: "拒绝", action: "reject" },
                            ]).map(option => {
                              const decline = option.action === "reject";
                              const ask = option.action === "other";
                              const accept = option.label === "同意";
                              return (
                                <button
                                  key={option.id}
                                  className={decline || ask ? "d-button" : "d-button d-primary"}
                                  disabled={busy}
                                  onClick={() => setDecision({
                                    task: r.id, optionId: option.id, key: crypto.randomUUID(),
                                    outcome: ask ? "follow_up" : decline ? "decline" : "accept",
                                    text: ask ? "" : decline ? "暂时无法接受这项申请。" : accept ? "已同意你的申请。" : option.label,
                                  })}
                                >
                                  {ask ? "请访客补充" : decline ? "暂不接受" : accept ? "同意申请" : option.label}
                                </button>
                              );
                            })}
                            {!human && (
                              <button
                                className="d-button d-ghost"
                                disabled={busy}
                                onClick={() => act("assign", handoffReceipt(r))}
                              >
                                先接管沟通
                              </button>
                            )}
                          </div>
                        )
                      ) : (
                        <div className="d-row">
                          {mine ? (
                            <button
                              className="d-button d-primary"
                              disabled={
                                busy ||
                                (r.kind !== "lead" &&
                                  r.status !== "accepted" &&
                                  r.status !== "closed")
                              }
                              onClick={() =>
                                r.kind === "lead"
                                  ? void inboxAction({
                                      action: "finish_lead",
                                      taskId: r.id,
                                    })
                                  : void act("complete_handoff", r.id)
                              }
                            >
                              标记已处理
                            </button>
                          ) : (
                            <button
                              className="d-button d-primary"
                              disabled={busy || human || !detail}
                              onClick={() => act("assign", handoffReceipt(r))}
                            >
                              <UserRound /> 接管会话
                            </button>
                          )}
                          <span className="d-small">
                            {mine
                              ? "回复访客并确认消息送达后，再标记已处理。"
                              : "接管后，对外代理暂停自动回复。"}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              );
            }
            if (entry.kind === "handled") {
              const r = entry.task;
              return (
                <div className="d-inbox-resolved" data-status={r.status} key={r.id} id={"inbox-task-" + r.id} tabIndex={-1}>
                  {r.status === "decline" || r.status === "withdrawn" || r.status === "superseded"
                    ? <Info /> : <CircleCheck />}
                  <span>
                    <strong>
                      {r.status === "withdrawn" ? "已撤回"
                        : r.status === "superseded" ? "已替换"
                        : r.status === "follow_up" ? "已补问"
                        : r.status === "accept"
                        ? "已同意"
                        : r.status === "decline"
                          ? "已拒绝"
                          : "已处理"}
                    </strong>{" "}
                    · {r.title || r.summary || r.reason}
                    {r.reply && !entry.hasReply && <p>回复访客 · {r.reply}</p>}
                    <small>
                      {r.kind === "lead" ? "加入待办" : "申请"}于 {messageTime(r.createdAt)}
                      {r.decidedAt && " · 处理于 " + messageTime(r.decidedAt)}
                    </small>
                  </span>
                </div>
              );
            }
            const m = entry.message;
            const role = (
              {
                representative: "ai",
                operator: "owner",
                audience: "visitor",
                system: "system",
                tool: "system",
              } as const
            )[m.senderType];
            if (m.notice)
              return (
                <FeedbackNotice
                  key={m.id}
                  time={messageTime(m.createdAt)}
                  record={m.notice}
                  open={setView}
                />
              );
            if (role === "system")
              return (
                <div key={m.id} className="d-inbox-message system" data-request-event={m.serviceRequest?.type}>
                  <time>{messageTime(m.createdAt)}</time>
                  {m.senderType === "system" ? inboxSystemText(m.text, locale) : m.text}
                </div>
              );
            const author =
              role === "ai"
                ? (detail?.representative.displayName ?? "对外代理")
                : role === "owner"
                  ? m.senderDisplayName || "本人"
                  : contact.contactName;
            return (
              <article
                id={"inbox-msg-" + m.id}
                tabIndex={-1}
                key={m.id}
                className={
                  "d-inbox-message " +
                  role +
                  (highlight === m.id ? " d-lead-source-highlight" : "")
                }
              >
                <span
                  className={
                    "d-inbox-avatar " + (role === "ai" ? "blue" : "slate")
                  }
                >
                  {role === "visitor" ? (
                    Array.from(author)[0]
                  ) : role === "ai" ? (
                    <Bot />
                  ) : (
                    <UserRound />
                  )}
                </span>
                <div className="d-inbox-message-body">
                  <div className="d-inbox-message-meta">
                    <span>{author}</span>
                    {role === "ai"
                      ? "对外代理"
                      : role === "owner"
                        ? "人工"
                        : ""}
                    <time>{messageTime(m.createdAt)}</time>
                  </div>
                  <div className="d-inbox-bubble">
                    {m.redactedAt ? "消息已撤回" : role === "ai" ? <AssistantAnswer text={m.text} /> : m.text}
                    {m.attachments.map((f) => (
                      <div key={f.id} className="d-inbox-file">
                        <FileText />
                        {f.downloadUrl ? (
                          <a href={f.downloadUrl}>{f.fileName}</a>
                        ) : (
                          f.fileName
                        )}
                      </div>
                    ))}
                    {!m.feedback?.some((r) => r.kind === "correction") &&
                      m.citations.map((c, i) => (
                        <details key={i}>
                          <summary>{c.title}</summary>
                          {c.excerpt}
                        </details>
                      ))}
                  </div>
                  {m.canGiveFeedback && (
                    <MessageTools message={m} open={setView} />
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </div>
      {view && (
        <FeedbackDialog
          locale={locale}
          view={view}
          messages={messages}
          name={contact.contactName}
          agent={detail?.representative.displayName ?? "对外代理"}
          url={url}
          time={messageTime}
          close={() => setView(null)}
          saved={() => {
            setBanner(
              view.mode === "suggestion"
                ? "内部建议已保存，仅你可见。"
                : "已提交纠正并添加访客提醒。",
            );
            setView(null);
            refresh();
            if (
              "message" in view &&
              older.some((m) => m.id === view.message.id)
            ) {
              void inboxRequest<Detail>(
                url + "?message=" + encodeURIComponent(view.message.id),
              )
                .then((page) => {
                  if (mounted.current)
                    setOlder((old) =>
                      old.map(
                        (m) => page.messages.find((x) => x.id === m.id) ?? m,
                      ),
                    );
                })
                .catch(() => setError("请重新加载修正记录。"));
            }
          }}
        />
      )}
      {lead && (
        <div className="d-lead-actions d-lead-footer">
          {lead.ignored || lead.status === "archived" ? (
            <button
              className="d-button d-primary"
              disabled={busy}
              onClick={() =>
                inboxAction({ action: "restore", leadId: lead.id })
              }
            >
              恢复线索
            </button>
          ) : (
            <>
              {lead.handoffRequestId ? (
                <button
                  className="d-button d-primary"
                  onClick={() =>
                    onTask(
                      lead.handoffRequestId!,
                      handled.some((r) => r.id === lead.handoffRequestId),
                    )
                  }
                >
                  {handled.some((r) => r.id === lead.handoffRequestId)
                    ? "查看处理结果"
                    : "查看待处理"}
                </button>
              ) : (
                !["won", "lost"].includes(lead.status) && (
                  <button
                    className="d-button d-primary"
                    disabled={busy}
                    onClick={async () => {
                      const result = await inboxAction({
                        action: "promote",
                        leadId: lead.id,
                      });
                      if (result) onTask(result.id, false);
                    }}
                  >
                    加入待处理
                  </button>
                )
              )}
              <button
                className="d-button d-ghost"
                disabled={busy}
                onClick={() =>
                  inboxAction({ action: "ignore", leadId: lead.id })
                }
              >
                忽略线索
              </button>
            </>
          )}
        </div>
      )}
      {!lead && (
        <form
          className="d-inbox-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void act("reply");
          }}
        >
          <label className="d-label" htmlFor="workbench-inbox-reply">
            {mine ? "以本人身份回复" : "回复用户"}
          </label>
          <textarea
            id="workbench-inbox-reply"
            disabled={!mine || busy}
            rows={2}
            maxLength={2000}
            placeholder={
              mine
                ? "输入你想回复的内容…"
                : "对外代理正在接待；接管后可直接回复用户。"
            }
            value={text}
            onChange={(e) => onEdit(e.target.value)}
          />
          <div className="d-inbox-compose-footer">
            <span>
              {human ? <UserRound /> : <Bot />}
              {mine
                ? "你正在接待 · 自动回复已暂停"
                : human
                  ? "人工接待中"
                  : "对外代理接待中"}
            </span>
            <button
              type="submit"
              className="d-button d-primary"
              disabled={!mine || busy || !text.trim()}
            >
              发送 <ArrowUp />
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
