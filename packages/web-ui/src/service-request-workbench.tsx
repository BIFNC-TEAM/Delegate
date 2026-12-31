"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import "./service-request-workbench.css";
import { buildLocalizedHref, formatHtmlLang, type Locale } from "./locale";
import { ReplyOptions, PreparationEditor, RequestDetail, type Preparation, type RequestRow, type Perform, preparationStatusLabel, requestStatusLabel, requestOperationKey, acknowledgeOperationKeys } from "./service-request-controls";
import { requestErrorsAfterRefresh, requestWorkflowErrorMessage } from "./service-request-errors";

const copy = {
  zh: {
    pending: (count: number) => `${count} 条待你回复`,
    backDashboard: "← 返回工作台",
    backRepresentative: "← 返回代表主页",
    workspace: "申请工作区",
    messages: "对话消息",
    example: "请说明你想申请的服务和具体需求",
    records: "申请记录",
    unavailable: "服务暂时不可用，请刷新后重试。",
    submitting: "已确认，正在提交申请。请等待提交结果。",
    prepared: "草稿已准备，请检查后确认发送。",
    sending: "正在发送…",
    preparing: "代表正在整理你的申请…",
    adding: "代表正在整理补充信息…",
    waitingApproval: "正在等待审批。",
    preparationFailed: "本次整理未完成，请检查对话后重试。",
    saved: "已保存。",
    savedForHuman: "补充信息已保存，当前仍由人工接待。",
    savedForPreparation: "补充信息已保存，代表正在整理。",
    intakeReceived: "申请诉求已接收，等待代表澄清或准备草稿。",
    intakeHeld: "消息已保存，当前由人工接待。",
    approvals: "申请审批",
    prepare: "服务申请",
    ownerIntro: "查看诉求、提出补问，并对最新申请作出决定。",
    visitorIntro: "可以让对外代理帮你整理草稿，也可以直接填写并提交申请。",
    ownerRole: "创建者工作区",
    visitorRole: "访客申请",
    disclosure: "记忆与隐私说明",
    chatWithRep: "与代表对话",
    refresh: "刷新状态",
    signIn: " 前往登录 →",
    loading: "正在加载申请…",
    conversation: "对话",
    conversationHint: "你可以补充信息、修改草稿。确认发送后，申请才会提交审批。",
    start: "先说说你需要什么帮助。",
    describe: "向代表说明你的申请",
    draftRequest: "让代表准备申请",
    noRequests: "还没有正式提交的申请。",
    visitorToOwner: "访客 → 创建者",
    ownerToVisitor: "创建者 → 访客",
    loadMore: "加载更多申请",
    returnToDraft: "返回对话，继续补充或确认草稿 →",
    stages: "申请如何推进",
    detailsStep: "补齐关键信息",
    reviewStep: "检查并确认草稿",
    ownerStep: "创建者审核或提出补问",
    followUpStep: "补充后生成新的关联申请",
    resultStep: "查看最新申请的处理结果",
    chainHint: "正式发送后，正文与选项固定。后续补充保留在申请记录中。",
    you: "你",
    ownerFollowUp: "创建者 · 补充问题",
    operator: "人工接待者",
    system: "系统",
    representative: "代表",
    laterMessage: " · 请在后续消息继续",
    viewChain: "查看申请记录",
    openDraft: "代表 · 待继续的申请",
    agree: "同意",
    manualForm: "直接填写申请",
    needsApproval: "需创建者审批",
    needsHuman: "需要人工接管",
    unavailableCategory: "不提供服务",
    noCategory: "当前没有此类已发布服务。",
    categoryHint: "此类不提供业务申请入口。需要人工时，可通过代表的人工入口联系。",
    scope: "申请范围",
    requestContent: "申请内容",
    replyOptions: "创建者可选择的回复",
    submit: "提交申请",
  },
  en: {
    pending: (count: number) => `${count} awaiting your reply`,
    backDashboard: "← Back to dashboard",
    backRepresentative: "← Back to representative",
    workspace: "Request workspace",
    messages: "Conversation messages",
    example: "Describe the service you need and any specific requirements",
    records: "Requests",
    unavailable: "The request service is temporarily unavailable. Refresh and try again.",
    submitting: "Confirmed. Your request is being submitted.",
    prepared: "The draft is ready. Review it before sending.",
    sending: "Sending…",
    preparing: "The representative is preparing your request…",
    adding: "The representative is reviewing your additional details…",
    waitingApproval: "Waiting for approval.",
    preparationFailed: "Preparation did not finish. Check the conversation and try again.",
    saved: "Your changes were saved.",
    savedForHuman: "Additional information saved. A human is still assisting you.",
    savedForPreparation: "Additional information saved. The representative is preparing your request.",
    intakeReceived: "Your message was received. The representative will ask for details or prepare a draft.",
    intakeHeld: "Your message was saved. A human is assisting you.",
    approvals: "Request approvals",
    prepare: "Prepare a request with the representative",
    ownerIntro: "Review requests, ask for more information, and make a decision.",
    visitorIntro: "Prepare a draft in chat or send a request directly using the form.",
    ownerRole: "Owner workspace",
    visitorRole: "Visitor requests",
    disclosure: "Memory and privacy",
    chatWithRep: "Chat with the representative",
    refresh: "Refresh status",
    signIn: " Sign in →",
    loading: "Loading requests…",
    conversation: "Conversation",
    conversationHint: "Add details and edit your draft here. Confirm and send it to submit your request for review.",
    start: "Start by describing the help you need.",
    describe: "Describe your request to the representative",
    draftRequest: "Have the representative prepare a draft",
    noRequests: "No requests have been submitted yet.",
    visitorToOwner: "Visitor → Owner",
    ownerToVisitor: "Owner → Visitor",
    loadMore: "Load more requests",
    returnToDraft: "Return to the conversation to add details or confirm a draft →",
    stages: "How requests work",
    detailsStep: "Provide the details",
    reviewStep: "Review and confirm the draft",
    ownerStep: "The owner reviews the request or asks a follow-up question",
    followUpStep: "Add information and prepare a follow-up request",
    resultStep: "Check the outcome of the latest request",
    chainHint: "Details and options are fixed once submitted. Follow-ups stay linked to the request.",
    you: "You",
    ownerFollowUp: "Owner · Follow-up question",
    operator: "Human representative",
    system: "System",
    representative: "Representative",
    laterMessage: " · Continue in a later message",
    viewChain: "View request history",
    openDraft: "Representative · Draft to continue",
    agree: "Agree",
    manualForm: "Fill out a request",
    needsApproval: "Requires owner review",
    needsHuman: "Requires a human",
    unavailableCategory: "Unavailable services",
    noCategory: "No published services in this category.",
    categoryHint: "You cannot send requests in this category. Use the representative’s contact option if you need a human.",
    scope: "Service category",
    requestContent: "Request details",
    replyOptions: "Reply options for the owner",
    submit: "Submit request",
  },
};

type Message = { intakeState?: "pending" | "failed" | "held" | "approval"; id: string; text: string; citationRanges?: { id: string; start: number; end: number }[]; senderType?: string; role?: string; serviceRequest?: { type: string; preparationId?: string; requestId?: string } | null };
type RequestView = "conversation" | "applications";
type Snapshot = { conversationId?: string; preparations: Preparation[]; requests: { items: RequestRow[]; nextCursor?: string | null }; catalog?: { items: { id: string; label: string; action: string; canApply: boolean }[] } };
const empty: Snapshot = { preparations: [], requests: { items: [] } };

type RequestNotice = {
  text: string;
  requestId: string | undefined;
  intakeMessageId?: string;
  confirmationId?: string;
  clarificationId?: string;
};

export function requestNoticeText(notice: RequestNotice | undefined, currentId: string | undefined, preparations: Preparation[], messages: Message[] = []) {
  if (!notice || notice.requestId !== currentId) return "";
  if (notice.intakeMessageId) {
    const index = messages.findIndex(message => message.id === notice.intakeMessageId);
    if (index >= 0 && messages.slice(index + 1).some(m => m.senderType !== "audience" && m.role !== "user")) return "";
  }
  if (notice.confirmationId && !preparations.some(p => p.id === notice.confirmationId && p.confirmationPending)) return "";
  if (notice.clarificationId && !preparations.some(p => p.id === notice.clarificationId
    && p.status === "clarifying" && p.payload.awaitingAgent && p.clarificationState !== "failed")) return "";
  return notice.text;
}

function key() { return crypto.randomUUID(); }

function hasRequestReceipt(body: Record<string, unknown>, value: Record<string, unknown>) {
  const { status, messageId, results } = value;
  switch (body.operation) {
    case "form":
      return Array.isArray(body.items) && Array.isArray(results) && results.length > 0 && results.length === body.items.length
        && results.every(item => item?.status === "created" && typeof item.request?.id === "string" && item.request.id.trim());
    case "intake":
    case "clarify":
      return status === "accepted" && typeof messageId === "string" && messageId.trim().length > 0;
    case "preview":
    case "edit": return status === "draft";
    case "confirm": return status === "draft" || status === "published" || status === "pending";
    case "cancel": return status === "canceled";
    case "select": return status === "completed" || status === "rejected";
    case "retry_clarification": return status === "clarifying" || status === "draft" || status === "published";
    default: return false;
  }
}

type RequestFetch = (url: string, init: RequestInit) => Promise<Response>;

async function read(url: string, body?: Record<string, unknown>, signal?: AbortSignal, requestFetch: RequestFetch = fetch) {
  const response = await requestFetch(url, { method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}), headers: body ? { "Content-Type": "application/json" } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(value?.error ?? "request_failed"), { status: response.status });
  // A malformed 2xx may follow a committed write. Keep the key and ask the user to check its status.
  if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value || (body && !hasRequestReceipt(body, value))) {
    throw new Error("request_workflow_unavailable");
  }
  return value;
}

export async function readRequestSnapshot(endpoint: string, signal?: AbortSignal, requestFetch?: RequestFetch): Promise<Snapshot> {
  const result = await read(endpoint, undefined, signal, requestFetch);
  if (!Array.isArray(result.preparations) || !Array.isArray(result.requests?.items)) {
    throw new Error("request_workflow_unavailable");
  }
  return result;
}

export async function postRequestOperation(endpoint: string, body: Record<string, unknown>, keys: Map<string, string>, requestFetch?: RequestFetch) {
  const keyed = ["form", "preview", "clarify"].includes(String(body.operation));
  const result = await read(endpoint, keyed ? { ...body, key: requestOperationKey(keys, body) } : body, undefined, requestFetch);
  acknowledgeOperationKeys(keys, body);
  return result;
}

type ReplyRenderer = { renderReply?: ((message: Message) => ReactNode) | undefined };

export function ServiceRequestWorkbench({ slug, role, endpoint, backHref, memoryDisclosure, locale = "zh", renderReply, requestFetch }: ReplyRenderer & { requestFetch?: RequestFetch; slug: string; role: "visitor" | "owner"; endpoint: string; backHref: string; memoryDisclosure?: string; locale?: Locale }) {
  const t = copy[locale];
  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const [messages, setMessages] = useState<Message[]>([]);
  const [errors, setErrors] = useState({ operation: "", refresh: "" });
  function setError(operation: string) { setErrors({ operation, refresh: "" }); }
  const [feedback, setNotice] = useState<RequestNotice>();
  const [login, setLogin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [phase, setPhase] = useState<"sending" | "preparing" | "adding" | "held" | null>(null);
  const [chatText, setChatText] = useState("");
  const [tab, setTab] = useState<RequestView>(role === "visitor" ? "conversation" : "applications");
  const viewId = useId();
  const conversationTab = useRef<HTMLButtonElement>(null);
  const applicationsTab = useRef<HTMLButtonElement>(null);
  const epoch = useRef(0);
  const loadedPages = useRef(1);
  const selectedId = useRef<string | null>(null);
  const busyRef = useRef(false);
  const operationKeys = useRef(new Map<string, string>());
  const chatSubmission = useRef<{ text: string; id: string } | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const sendRow = useRef<HTMLDivElement>(null);
  const submittedAtScroll = useRef<number | null>(null);
  const followTimeline = useRef(true);
  const refreshing = useRef(false);
  const reload = useCallback(async (source: "manual" | "background" = "background", signal?: AbortSignal) => {
    refreshing.current = true;
    const generation = ++epoch.current;
    try {
      const result = await readRequestSnapshot(endpoint, signal, requestFetch);
      let cursor = result.requests.nextCursor;
      const seen = new Set<string>();
      for (let page = 1; page < loadedPages.current && cursor; page++) {
        if (seen.has(cursor)) throw new Error("invalid_cursor");
        seen.add(cursor);
        const next = await readRequestSnapshot(`${endpoint}?${new URLSearchParams({ cursor })}`, signal, requestFetch);
        result.requests.items.push(...next.requests.items);
        cursor = next.requests.nextCursor;
      }
      result.requests.nextCursor = cursor ?? null;
      if (selectedId.current) {
        try {
          const detail = await readRequestSnapshot(`${endpoint}?${new URLSearchParams({ id: selectedId.current })}`, signal, requestFetch);
          const merged = new Map(result.requests.items.map(row => [row.id, row]));
          detail.requests.items.forEach(row => merged.set(row.id, row));
          result.requests.items = [...merged.values()];
        } catch (error) {
          if (generation !== epoch.current) return;
          if ((error as { status?: number }).status !== 404) throw error;
          selectedId.current = null;
          setSelected(null);
        }
      }
      if (generation !== epoch.current) return;
      if (role === "visitor") {
        const history = await read(`/reps/${encodeURIComponent(slug)}/chat`, undefined, signal, requestFetch);
        if (generation !== epoch.current) return;
        if (!Array.isArray(history?.messages)) throw new Error("invalid_response");
        setMessages(history.messages);
      }
      // Expose the draft only after both reads agree on the visitor.
      setSnapshot(result); setLogin(false); setLoaded(true);
      setErrors(previous => requestErrorsAfterRefresh(previous, source));
    } catch (cause) {
      if (signal?.aborted || generation !== epoch.current) return;
      const e = cause as Error & { status?: number };
      if (e.status === 401 || e.status === 403) { setSnapshot(empty); setMessages([]); setLogin(e.status === 401); }
      const failure = requestWorkflowErrorMessage(cause, locale, t.unavailable);
      setErrors(previous => requestErrorsAfterRefresh(previous, source, failure));
      // First load must establish the visitor before accepting any draft.
      // A later transient failure must leave that visitor's input intact.
      if (role === "owner") setLoaded(true);
    } finally {
      if (generation === epoch.current) refreshing.current = false;
    }
  }, [endpoint, role, slug, locale, t.unavailable, requestFetch]);
  useEffect(() => {
    const controller = new AbortController();
    if (!busyRef.current) void reload("background", controller.signal);
    const timer = setInterval(() => { if (document.visibilityState === "visible" && !busyRef.current && !refreshing.current) void reload("background", controller.signal); }, 2500);
    return () => { controller.abort(); clearInterval(timer); ++epoch.current; refreshing.current = false; };
  }, [reload]);
  async function perform(body: Record<string, unknown>) {
    if (busyRef.current) return;
    const supplement = body.operation === "clarify" || body.operation === "retry_clarification";
    if (supplement) setPhase("sending");
    busyRef.current = true; ++epoch.current; refreshing.current = false; followTimeline.current = true; setBusy(true); setError(""); setNotice(undefined);
    try {
      // Only an authoritative workflow read may re-enable the old draft.
      // This also covers a lost receipt followed by an unsuccessful refresh.
      if (body.operation === "confirm") setSnapshot(previous => ({
        ...previous,
        preparations: previous.preparations.map(p => p.id === body.id && p.revision === body.revision
          ? { ...p, checkingConfirmation: true } : p),
      }));
      const result = await postRequestOperation(endpoint, body, operationKeys.current, requestFetch);
      const requestId = current?.id;
      if (supplement) setPhase(result.heldForOperator ? "held" : "adding");
      if (body.operation === "confirm" && result.status === "draft") {
        setNotice({ requestId, text: t.submitting, confirmationId: String(body.id) });
      } else if (body.operation === "clarify") {
        setNotice({ requestId, text: result.heldForOperator ? t.savedForHuman : t.savedForPreparation, clarificationId: String(body.id) });
      } else {
        setNotice({ requestId, text: body.operation === "preview" ? t.prepared : t.saved });
      }
      await reload();
      return result;
    } catch (cause) {
      const e = cause as Error & { status?: number };
      setError(requestWorkflowErrorMessage(cause, locale, t.unavailable));
      if (e.status === 401) { setLogin(true); setSnapshot(empty); setMessages([]); }
      await reload();
      return null;
    }
    finally { setPhase(null); busyRef.current = false; setBusy(false); }
  }
  async function sendChat(event: FormEvent) {
    event.preventDefault();
    const text = chatText.trim();
    if (!text || busyRef.current) return;
    busyRef.current = true;
    ++epoch.current;
    refreshing.current = false;
    submittedAtScroll.current = window.scrollY;
    followTimeline.current = true;
    setBusy(true); setError(""); setNotice(undefined); setPhase("sending");
    try {
      if (!chatSubmission.current || chatSubmission.current.text !== text) chatSubmission.current = { text, id: key() };
      const response = await read(endpoint, { operation: "intake", text, key: chatSubmission.current.id }, undefined, requestFetch);
      setPhase(response.heldForOperator ? "held" : "preparing");
      setChatText(""); chatSubmission.current = null;
      setNotice({ requestId: current?.id, intakeMessageId: response.messageId, text: response.heldForOperator ? t.intakeHeld : t.intakeReceived });
      await reload();
    } catch (cause) { setError(requestWorkflowErrorMessage(cause, locale, t.unavailable)); }
    finally { setPhase(null); busyRef.current = false; setBusy(false); }
  }
  const canReceive = (r: RequestRow) => r.status === "pending" && r.direction === (role === "owner" ? "visitor_to_owner" : "owner_to_visitor");
  const rows = snapshot.requests.items;
  const current = rows.find(r => r.id === selected) ?? rows.find(canReceive) ?? rows[0];
  const preparations = snapshot.preparations.filter(p => ["draft", "clarifying"].includes(p.status));
  const error = [...new Set([errors.operation, errors.refresh])].filter(Boolean).join(" ");
  const notice = requestNoticeText(feedback, current?.id, preparations, messages);
  const replyDraft = preparations.some(p => p.parentId === current?.id);
  // POST acknowledges delivery only. Polling also restores progress after navigation.
  const intakeState = messages.filter(message =>
    message.serviceRequest || (message.senderType !== "system" && message.senderType !== "tool")).at(-1)?.intakeState;
  const adding = preparations.some(p => p.status === "clarifying" && p.clarificationState === "pending");
  const progress = phase ?? (intakeState === "pending" ? "preparing" : adding ? "adding" : intakeState);
  const inline = role === "visitor" && tab === "conversation" && loaded && !login;
  const inlineNotice = inline && Boolean(feedback?.intakeMessageId || feedback?.clarificationId);
  const failure = error || (progress === "failed" ? t.preparationFailed : "");
  const processing = progress === "sending" || progress === "preparing" || progress === "adding";
  const progressText = processing ? t[progress] : progress === "held" ? t.intakeHeld : progress === "approval" ? t.waitingApproval : "";
  const timelineVersion = `${messages.at(-1)?.id ?? ""}:${preparations.map(p => `${p.id}:${p.revision}:${p.status}:${p.confirmationPending}`).join(",")}`;
  useEffect(() => {
    if (tab === "conversation" && followTimeline.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [timelineVersion, tab]);
  useEffect(() => {
    if (busy || submittedAtScroll.current === null) return;
    // The first long message can push the composer below the fold. Follow it
    // once, without snapping back on polls or if the visitor scrolled away.
    const stayed = Math.abs(window.scrollY - submittedAtScroll.current) < 8;
    submittedAtScroll.current = null;
    if (stayed && followTimeline.current && sendRow.current && sendRow.current.getBoundingClientRect().bottom > window.innerHeight - 56) {
      sendRow.current.scrollIntoView({ block: "nearest" });
    }
  }, [busy]);
  function selectRequest(id: string) {
    if (id !== current?.id) { setNotice(undefined); setError(""); }
    selectedId.current = id; setSelected(id);
    // A read ahead of an in-flight confirmation could restore the old draft.
    // The operation's own refresh picks up this selection after its response.
    if (!busyRef.current) void reload();
  }
  function switchView(view: RequestView) {
    setTab(view);
    (view === "conversation" ? conversationTab : applicationsTab).current?.focus();
  }
  function handleTabKey(event: KeyboardEvent<HTMLButtonElement>, view: RequestView) {
    const { key } = event;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    event.preventDefault();
    if (key === "Home") switchView("conversation");
    else if (key === "End") switchView("applications");
    else switchView(view === "conversation" ? "applications" : "conversation");
  }
  function viewRequest(id: string) { selectRequest(id); switchView("applications"); }
  async function refreshRecords(action: "refresh" | "load-more") {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    if (action === "load-more") loadedPages.current++;
    try { await reload(action === "refresh" ? "manual" : "background"); }
    finally { busyRef.current = false; setBusy(false); }
  }
  const pending = rows.filter(canReceive).length;
  const loginHref = role === "visitor" ? buildLocalizedHref(`/reps/${encodeURIComponent(slug)}/auth/login?returnTo=${encodeURIComponent(buildLocalizedHref(`/reps/${encodeURIComponent(slug)}/requests`, locale))}`, locale) : `/auth/login?returnTo=${encodeURIComponent(`/dashboard/representatives/${slug}/requests`)}`;
  return <main className="sr-workbench localized-shell" data-locale={locale} lang={formatHtmlLang(locale)}>
    <header className="sr-header"><div><a className="sr-back" href={backHref}>{role === "owner" ? t.backDashboard : t.backRepresentative}</a><h1>{role === "owner" ? t.approvals : t.prepare}</h1><p className="sr-muted">{role === "owner" ? t.ownerIntro : t.visitorIntro}</p></div><span className="sr-role">{role === "owner" ? t.ownerRole : t.visitorRole}</span></header>
    {role === "visitor" && memoryDisclosure && <details className="sr-memory-disclosure">
      <summary>{t.disclosure}</summary>
      <p>{memoryDisclosure}</p>
    </details>}
    <div className="sr-toolbar" data-role={role}>
      {role === "visitor" && <div className="sr-view-tabs" role="tablist" aria-label={t.workspace}>
        <button type="button" role="tab" id={`${viewId}-conversation-tab`} aria-controls={`${viewId}-conversation-panel`}
          aria-selected={tab === "conversation"} tabIndex={tab === "conversation" ? 0 : -1}
          ref={conversationTab} onKeyDown={event => handleTabKey(event, "conversation")} onClick={() => switchView("conversation")}>
          {t.chatWithRep}
        </button>
        <button type="button" role="tab" id={`${viewId}-applications-tab`} aria-controls={`${viewId}-applications-panel`}
          aria-selected={tab === "applications"} tabIndex={tab === "applications" ? 0 : -1}
          ref={applicationsTab} onKeyDown={event => handleTabKey(event, "applications")} onClick={() => switchView("applications")}>
          {t.records} <span>{rows.length}</span>
        </button>
      </div>}
      <span className="sr-muted">{t.pending(pending)}</span><button onClick={() => void refreshRecords("refresh")} disabled={busy}>{t.refresh}</button>
    </div>
    {!inline && error && <div role="alert" className="sr-feedback sr-error">{error}{login && <a href={loginHref}>{t.signIn}</a>}</div>}
    {notice && !inlineNotice && <div role="status" className="sr-feedback">{notice}</div>}
    {!loaded && !error && <p role="status">{t.loading}</p>}
    <div className="sr-grid" data-view={tab} hidden={login || !loaded}>
      {role === "visitor" && <section className="sr-main" role="tabpanel" id={`${viewId}-conversation-panel`}
        aria-labelledby={`${viewId}-conversation-tab`} hidden={tab !== "conversation"} tabIndex={0}>
      {!login && loaded && tab === "conversation" && (
        <section className="sr-panel sr-conversation"><h2>{t.conversation}</h2><p className="sr-muted">{t.conversationHint}</p><div ref={timeline} className="sr-timeline" aria-label={t.messages} onScroll={e => { const el = e.currentTarget; followTimeline.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          {!messages.length && <p className="sr-empty">{t.start}</p>}
          <ServiceRequestConversation renderReply={renderReply} messages={messages} preparations={snapshot.preparations} rows={rows} busy={busy} perform={perform} select={viewRequest} locale={locale} />
        </div>
        <form onSubmit={sendChat} className="sr-composer">
          <label htmlFor="sr-chat">{t.describe}</label>
          <textarea id="sr-chat" value={chatText} onChange={e => setChatText(e.target.value)} maxLength={8000}
            readOnly={phase === "sending"} placeholder={t.example} required />
          {failure && <div role="alert" className="sr-feedback sr-error">{failure}</div>}
          <div ref={sendRow} className="sr-send-row">
            <span role="status" aria-atomic="true" className="sr-progress" data-active={processing && !failure}>
              {!failure && (progressText || (inlineNotice ? notice : ""))}
            </span>
            <button className="sr-primary" disabled={busy || !chatText.trim()}>{t.draftRequest}</button>
          </div>
        </form>
        </section>
      )}</section>}
      <section className="sr-main" role={role === "visitor" ? "tabpanel" : undefined}
        id={role === "visitor" ? `${viewId}-applications-panel` : undefined}
        aria-labelledby={role === "visitor" ? `${viewId}-applications-tab` : undefined}
        hidden={tab !== "applications"} tabIndex={role === "visitor" ? 0 : undefined}>
      {!login && loaded && tab === "applications" && <section className="sr-panel sr-history"><div className="sr-records"><h2 className="sr-view-title">{t.records} {role === "owner" && <span>{rows.length}</span>}</h2>{!rows.length && <p className="sr-empty">{t.noRequests}</p>}<div className="sr-request-list">{rows.map(row => <button key={row.id} onClick={() => selectRequest(row.id)} aria-pressed={current?.id === row.id}><span><strong>{row.displaySummary ?? row.summary}</strong><small>{row.direction === "visitor_to_owner" ? t.visitorToOwner : t.ownerToVisitor} · {new Date(row.createdAt).toLocaleDateString(formatHtmlLang(locale), {month: "short", day: "numeric"})}</small></span><span className={`sr-status sr-${row.status}`}>{requestStatusLabel(row.status, locale)}</span></button>)}</div>
        {snapshot.requests.nextCursor && <button disabled={busy} onClick={() => void refreshRecords("load-more")}>{t.loadMore}</button>}
        {role === "visitor" && preparations.length > 0 && <button onClick={() => switchView("conversation")}>{t.returnToDraft}</button>}
        </div>
        {current && <RequestDetail key={current.id} row={current} canAct={canReceive(current) && !(role === "visitor" && replyDraft)} role={role} busy={busy} perform={perform} rows={rows} select={selectRequest} locale={locale} preparations={role === "owner" ? preparations.filter(p => p.parentId === current.id) : []} />}
      </section>}
    </section><aside className="sr-aside"><section className="sr-panel"><h2>{t.stages}</h2><ol className="sr-steps"><li>{t.detailsStep}</li><li>{t.reviewStep}</li><li>{t.ownerStep}</li><li>{t.followUpStep}</li><li>{t.resultStep}</li></ol><p className="sr-muted">{t.chainHint}</p></section>
      {!login && loaded && role === "visitor" && snapshot.catalog && <ApplicationForm locale={locale} catalog={snapshot.catalog.items} busy={busy} perform={perform} />}
    </aside></div>
  </main>;
}

export function ServiceRequestConversation({ messages, preparations, rows, busy, perform, select, locale = "zh", renderReply }: ReplyRenderer & { messages: Message[]; preparations: Preparation[]; rows: RequestRow[]; busy: boolean; perform: Perform; select: (id: string) => void; locale?: Locale }) {
  const t = copy[locale];
  const active = preparations.filter(p => ["draft", "clarifying"].includes(p.status));
  // Replies and confirmations reference the preparation but never own its editor.
  const preparationAnchors = new Map<string, string>();
  for (const message of messages) {
    const interaction = message.serviceRequest;
    if (interaction?.preparationId && ["clarification", "draft"].includes(interaction.type)) preparationAnchors.set(interaction.preparationId, message.id);
  }
  return <>
          {messages.map(message => {
            const interaction = message.serviceRequest;
            const preparation = preparations.find(p => p.id === interaction?.preparationId);
            const editable = preparation && active.includes(preparation) && preparationAnchors.get(preparation.id) === message.id;
            const request = rows.find(r => r.id === interaction?.requestId);
            const visitor = message.senderType === "audience" || message.role === "user";
            return <article key={message.id} data-message-id={message.id} className={`sr-message ${visitor ? "sr-visitor-message" : ""} ${editable || request ? "sr-interaction-message" : ""}`}>
              <strong className="sr-message-author">{visitor ? t.you : request?.direction === "owner_to_visitor" && interaction?.type === "request" ? t.ownerFollowUp : message.senderType === "operator" ? t.operator : message.senderType === "system" ? t.system : t.representative}</strong>
              {editable ? <PreparationEditor key={`${preparation.id}:${preparation.revision}:${preparation.visitorName}:${preparation.ownerName}`} preparation={preparation} busy={busy} perform={perform} locale={locale} embedded />
                : request && interaction?.type === "request" ? <RequestDetail row={request} canAct={request.status === "pending" && request.direction === "owner_to_visitor" && !active.some(p => p.parentId === request.id)} role="visitor" busy={busy} perform={perform} rows={rows} select={select} locale={locale} embedded />
                : <>{renderReply && !visitor && !interaction && message.senderType === "representative"
                  ? renderReply(message)
                  : <p>{message.text}</p>}{preparation && ["draft", "clarification"].includes(interaction?.type ?? "") && <span className="sr-status">{preparationStatusLabel(preparation, locale)}{["draft", "clarifying"].includes(preparation.status) ? t.laterMessage : ""}</span>}{request && <><span className={`sr-status sr-${request.status}`}>{requestStatusLabel(request.status, locale)}</span><button onClick={() => select(request.id)}>{t.viewChain}</button></>}</>}
            </article>;
          })}
          {active.filter(p => !preparationAnchors.has(p.id)).map(p => <article className="sr-message sr-interaction-message" key={p.id}><strong className="sr-message-author">{t.openDraft}</strong><PreparationEditor key={`${p.id}:${p.revision}:${p.visitorName}:${p.ownerName}`} preparation={p} busy={busy} perform={perform} locale={locale} embedded /></article>)}
  </>;
}

function ApplicationForm({ catalog, busy, perform, locale }: { catalog: NonNullable<Snapshot["catalog"]>["items"]; busy: boolean; perform: Perform; locale: Locale }) {
  const t = copy[locale];
  const [category, setCategory] = useState("approve"); const [rule, setRule] = useState(""); const [text, setText] = useState(""); const [labels, setLabels] = useState([t.agree]);
  const available = catalog.filter(c => c.action === category);
  const currentRule = available.find(c => c.id === rule) ?? available[0];
  return <section className="sr-panel sr-manual"><h2>{t.manualForm}</h2><div className="sr-categories">{[["approve", t.needsApproval], ["handoff", t.needsHuman], ["decline", t.unavailableCategory]].map(([value, label]) => <button key={value} aria-pressed={category === value} onClick={() => setCategory(value!)}>{label}</button>)}</div>
    {!available.length && <p className="sr-empty">{t.noCategory}</p>}
    {!!available.length && (category !== "approve" ? <><ul>{available.map(c => <li key={c.id}>{c.label}</li>)}</ul><p className="sr-muted">{t.categoryHint}</p></> : <form onSubmit={async e => { e.preventDefault(); if (!currentRule) return; const result = await perform({ operation: "form", items: [{ content: text, ruleIds: [currentRule.id], options: labels.map((label, i) => ({ id: `manual-${i}`, label })) }] }); if (result) setText(""); }}><label htmlFor="sr-scope">{t.scope}</label><select id="sr-scope" value={currentRule?.id ?? ""} onChange={e => setRule(e.target.value)}>{available.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select><label htmlFor="sr-form-content">{t.requestContent}</label><textarea id="sr-form-content" value={text} onChange={e => setText(e.target.value)} maxLength={8000} required />
      <ReplyOptions title={t.replyOptions} locale={locale} disabled={busy}
        options={[...labels.map((label, i) => ({ id: "manual-" + i, label })), { id: "reject", label: "拒绝" }, { id: "other", label: "其他" }]}
        onChange={options => setLabels(options.filter(o => o.id !== "reject" && o.id !== "other").map(o => o.label))} />
      <p className="sr-muted">{locale === "zh" ? "提交后将直接发送给创建者，内容无法修改。" : "This sends the request immediately. You cannot edit it after submission."}</p>
      <button className="sr-primary" disabled={busy || !currentRule || !text.trim() || labels.some(l => !l.trim())}>{t.submit}</button></form>)}
  </section>;
}
