"use client";

import { useEffect, useRef, useState } from "react";
import "./service-request-controls.css";
import { formatHtmlLang, type Locale } from "./locale";
import { requestConversationDisplay, requestConversationCanonical, type RequestViewer } from "./service-request-speakers";
export { requestConversationDisplay, requestConversationCanonical } from "./service-request-speakers";

const copy = {
  zh: {
    moreInformation: "补充信息",
    requestText: "申请正文",
    chooseAnswer: "选择回答",
    option: "选项",
    removeOption: "删除选项",
    version: "版本",
    answerFailed: "已保存你的回答。可以重试，无需重新填写。",
    answerHeld: "已保存你的回答。恢复 AI 接待后可以继续整理。",
    answerSaved: "对外代理正在整理你的申请。",
    retryPreparation: "重试整理",
    cancelPreparation: "取消准备",
    moreNeeded: "代表需要你补充信息 · 尚未创建申请",
    required: "（必填）",
    optional: "（可选）",
    answerPlaceholder: "可以先选择，再补充具体信息；也可以直接填写答案",
    choiceHint: "选择选项不会自动发送，填写完成后点击提交。",
    submitDetails: "提交补充信息",
    reviewDraft: "检查申请草稿",
    reviewFollowUp: "检查补问草稿",
    reviewUpdated: "检查补充后的申请",
    checking: "正在核对提交状态…",
    notSent: "尚未发送",
    replyOptions: "对方可选的回复",
    reserved: "固定选项", back: "返回预览", discard: "放弃修改", placeholder: "输入回复选项",
    remove: "移除",
    addOption: "＋ 添加选项",
    cancelDraft: "取消草稿",
    saveDraft: "保存修改",
    unsavedDraft: "保存后仍需确认发送。",
    submitting: "已确认，正在提交申请…",
    working: "正在处理…",
    confirm: "确认并发送申请",
    ownerQuestion: "创建者需要你补充信息",
    questionToVisitor: "向访客补问",
    reviewReply: "请检查并发送你的补充回复。",
    submitted: "已提交的申请",
    visitorToOwner: "访客 → 创建者",
    ownerToVisitor: "创建者 → 访客",
    previous: "← 上一条申请",
    next: "查看后继申请 →",
    savedReply: "已保存的实际回复",
    waitingForReply: "等待对方回复。",
    historyOnly: "此项已处理，仅供查看历史。",
    chooseReply: "选择你的回复",
    answerOwner: "回答创建者的问题",
    askVisitor: "请填写需要访客补充的问题",
    enterDetails: "请填写你的补充信息",
    generateDraft: "生成草稿，检查后发送",
  },
  en: {
    moreInformation: "Additional information",
    requestText: "Request details",
    chooseAnswer: "Choose an answer",
    option: "Option",
    removeOption: "Remove option",
    version: "Revision",
    answerFailed: "Your answer was saved, but preparation could not finish. You can retry without answering again.",
    answerHeld: "Your answer was saved. You can retry preparation when AI service resumes.",
    answerSaved: "Additional information saved. The representative is preparing the next step.",
    retryPreparation: "Retry preparation",
    cancelPreparation: "Cancel preparation",
    moreNeeded: "More information is needed · No request created",
    required: " (required)",
    optional: " (optional)",
    answerPlaceholder: "Choose an answer and add details, or enter an answer directly",
    choiceHint: "Choosing an option does not send it. Submit when you are ready.",
    submitDetails: "Submit additional information",
    reviewDraft: "Review request draft",
    reviewFollowUp: "Review follow-up draft",
    reviewUpdated: "Review updated request",
    checking: "Checking submission status…",
    notSent: "Not sent",
    replyOptions: "Reply options for the recipient",
    reserved: "Fixed options", back: "Back to preview", discard: "Discard edits", placeholder: "Enter a reply option",
    remove: "Remove",
    addOption: "+ Add an option",
    cancelDraft: "Cancel draft",
    saveDraft: "Save changes",
    unsavedDraft: "Save your changes before confirming and sending.",
    submitting: "Confirmed. Submitting request…",
    working: "Working…",
    confirm: "Confirm and send request",
    ownerQuestion: "Question from the owner",
    questionToVisitor: "Question for the visitor",
    reviewReply: "Review and send your reply.",
    submitted: "Submitted request",
    visitorToOwner: "Visitor → Owner",
    ownerToVisitor: "Owner → Visitor",
    previous: "← Previous request",
    next: "View next request →",
    savedReply: "Saved reply",
    waitingForReply: "Waiting for a reply.",
    historyOnly: "This request has been handled and is read-only.",
    chooseReply: "Choose your reply",
    answerOwner: "Answer the owner's question",
    askVisitor: "Enter your question for the visitor",
    enterDetails: "Enter additional information",
    generateDraft: "Prepare draft for review",
  },
};

export type Option = { id: string; label: string; action: "accept" | "reject" | "complete" | "continue" | "other" };
export type Item = { itemId: string; content: string; summary: string; ruleIds: string[]; options: Option[] };
export type Preparation = { visitorName?: string; ownerName?: string; id: string; revision: number; mode: string; status: string; parentId: string | null; expiresAt?: string | null; createdAt?: string; confirmationPending?: boolean; checkingConfirmation?: boolean; publicationState?: "pending" | "failed"; clarificationState?: "pending" | "failed" | "held"; payload: { items: Item[]; awaitingAgent?: boolean; question?: string; choices?: { id: string; label: string; requiresText?: boolean; inputPlaceholder?: string }[] } };
export type RequestRow = { visitorName?: string; ownerName?: string; id: string; parentId: string | null; direction: string; status: string; content: string; summary: string; displayContent?: string; displaySummary?: string; options: Option[]; createdAt: string; reply: { action?: string; text?: string; selectedOptionLabel?: string } | null };
export type Perform = (body: Record<string, unknown>) => Promise<unknown>;
const zhStatusLabels: Record<string, string> = { pending: "待回复", accepted: "已同意", rejected: "已拒绝", completed: "已处理", disabled: "历史申请 · 已失效", clarifying: "待补充信息", draft: "草稿 · 尚未发送", published: "已发布", canceled: "已取消" };
const enStatusLabels: Record<string, string> = {
  pending: "Awaiting reply", accepted: "Accepted", rejected: "Declined",
  completed: "Answered", disabled: "Archived · inactive", clarifying: "More information needed",
  draft: "Draft · not sent", published: "Submitted", canceled: "Canceled",
};

export function requestStatusLabel(status: string, locale: Locale) {
  return (locale === "zh" ? zhStatusLabels : enStatusLabels)[status] ?? status;
}

export function preparationStatusLabel(p: Preparation, locale: Locale) {
  if (p.checkingConfirmation) return copy[locale].checking;
  if (p.confirmationPending) return copy[locale].submitting;
  return requestStatusLabel(p.status, locale);
}

function replyLabel(reply: NonNullable<RequestRow["reply"]>, locale: Locale): string {
  if (reply.selectedOptionLabel) return reply.selectedOptionLabel;
  switch (reply.action) {
    case "follow_up": return locale === "zh" ? "补问" : "Follow-up question";
    case "answer": return locale === "zh" ? "补充回复" : "Additional details";
    case "accepted":
    case "rejected":
    case "completed": return requestStatusLabel(reply.action, locale);
    default: return "";
  }
}

export function requestOptionLabel(option: Pick<Option, "id" | "label">, locale: Locale) {
  if (locale === "en") {
    if (option.id === "reject") return "Decline";
    if (option.id === "other") return "Other";
  }
  return option.label;
}

function key() { return crypto.randomUUID(); }

export function clarificationAnswer(p: Preparation, selectedId: string, text: string): Record<string, unknown> | null {
  const choice = p.payload.choices?.find(c => c.id === selectedId);
  if ((selectedId && !choice) || (!choice && !text.trim()) || (choice?.requiresText && !text.trim())) return null;
  return { operation: "clarify", id: p.id, revision: p.revision, ...(choice ? { selectedOptionId: choice.id } : {}), ...(text.trim() ? { text: text.trim() } : {}) };
}

type ReplyOption = Pick<Option, "id" | "label">;
const fixed = (option: ReplyOption) => option.id === "reject" || option.id === "other";

export function ReplyOptions({ title, options, disabled, onChange, locale }: {
  title: string; options: ReplyOption[]; disabled: boolean; onChange: (next: ReplyOption[]) => void; locale: Locale;
}) {
  const t = copy[locale];
  const editable = options.filter(o => !fixed(o));
  const reserved = options.filter(fixed);
  const focusNew = useRef(false);
  const lastInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusNew.current) lastInput.current?.focus();
    focusNew.current = false;
  }, [editable.length]);
  return <div className="sr-options" role="group" aria-label={title}>
    <div className="sr-options-title">
      <span>{title}</span>
      <button type="button" className="sr-add" disabled={disabled || editable.length >= 10}
        onClick={() => {
          focusNew.current = true;
          onChange([...editable, { id: "custom-" + key().slice(0, 8), label: "" }, ...reserved]);
        }}>{t.addOption}</button>
    </div>
    {editable.map((option, i) => <div className="sr-option-edit" key={option.id}>
      <input aria-label={t.option + " " + (i + 1)} value={option.label}
        ref={i === editable.length - 1 ? lastInput : undefined} placeholder={t.placeholder}
        disabled={disabled} required maxLength={500}
        onChange={e => onChange(options.map(o => o === option ? { ...o, label: e.target.value } : o))} />
      <button type="button" className="sr-remove" title={t.remove}
        aria-label={t.removeOption + " " + (option.label || i + 1)} disabled={disabled}
        onClick={() => onChange(options.filter(o => o !== option))}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M6 6l12 12M6 18 18 6"/></svg>
      </button>
    </div>)}
    {reserved.length > 0 && <div className="sr-fixed">
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
      {t.reserved}{reserved.map(o => <span key={o.id}>{requestOptionLabel(o, locale)}</span>)}
    </div>}
  </div>;
}

export function PreparationEditor({ onBack, preparation: p, busy, perform, embedded = false, role = "visitor", locale = "zh" }: { onBack?: (() => void) | undefined; preparation: Preparation; busy: boolean; perform: Perform; embedded?: boolean; role?: RequestViewer; locale?: Locale }) {
  const t = copy[locale];
  const [items, setItems] = useState(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  const [text, setText] = useState("");
  const [selectedChoiceId, setSelectedChoiceId] = useState("");
  const answerInput = useRef<HTMLTextAreaElement>(null);
  const selectedChoice = p.payload.choices?.find(c => c.id === selectedChoiceId);
  const answer = clarificationAnswer(p, selectedChoiceId, text);
  const dirty = JSON.stringify(items) !== JSON.stringify(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  const [sendingAnswer, setSendingAnswer] = useState(false);
  if (p.checkingConfirmation) return <section className={embedded ? "sr-inline-card" : "sr-panel"}>
    <p role="status">{t.checking}</p>
    {items.map((item, index) => <p key={index}>{item.content}</p>)}
  </section>;
  const waiting = Boolean(p.payload.awaitingAgent);
  if (p.status === "clarifying" && waiting) return <section className={embedded ? "sr-inline-card sr-waiting" : "sr-panel sr-waiting"}>
    <p role={p.clarificationState === "failed" ? "alert" : "status"}>{p.clarificationState === "failed" ? t.answerFailed : p.clarificationState === "held" ? t.answerHeld : t.answerSaved}</p>
    <div className="sr-actions sr-footer">{p.clarificationState === "failed" && <button type="button" className="sr-primary" disabled={busy} onClick={() => void perform({ operation: "retry_clarification", id: p.id, revision: p.revision })}>{t.retryPreparation}</button>}<button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelPreparation}</button></div>
  </section>;
  if (p.status === "clarifying") return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-clarification`}>
    <span className="sr-eyebrow">{t.moreNeeded}</span><h2>{p.payload.question}</h2>
    <div className="sr-actions sr-choices" role="group" aria-label={t.chooseAnswer}>{p.payload.choices?.map(choice => <button type="button" className="sr-choice" aria-pressed={selectedChoiceId === choice.id} disabled={busy || waiting} key={choice.id} onClick={() => { setSelectedChoiceId(choice.id); if (choice.requiresText) answerInput.current?.focus(); }}>{choice.label}</button>)}</div>
    <form onSubmit={async e => {
      e.preventDefault();
      if (!answer || busy || sendingAnswer) return;
      setSendingAnswer(true);
      try { await perform(answer); } finally { setSendingAnswer(false); }
    }}>
      <label htmlFor={`answer-${p.id}`}>{t.moreInformation}{selectedChoice?.requiresText ? t.required : t.optional}</label>
      <textarea ref={answerInput} id={`answer-${p.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required={Boolean(selectedChoice?.requiresText)} disabled={busy || waiting} placeholder={selectedChoice?.inputPlaceholder || t.answerPlaceholder} />
      <p className="sr-muted">{t.choiceHint}</p>
      <div className="sr-actions sr-footer">
      <button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelPreparation}</button>
      <button className="sr-primary" disabled={busy || waiting || !answer} aria-live="polite">{sendingAnswer ? t.working : t.submitDetails}</button></div>
    </form>
  </section>;
  return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-draft`}>{!onBack && <div className="sr-section-heading"><h2>{p.mode === "initial" ? t.reviewDraft : p.mode === "follow_up" ? t.reviewFollowUp : t.reviewUpdated}</h2><span className="sr-status">{p.confirmationPending ? t.submitting : role === "owner" ? `${t.version} ${p.revision}` : t.notSent}</span></div>}
    {items.map((item, index) => <div className="sr-draft-item" key={index}><label htmlFor={`content-${p.id}-${index}`}>{t.requestText}{items.length > 1 ? ` ${index + 1}` : ""}</label><textarea disabled={busy || p.confirmationPending} id={`content-${p.id}-${index}`} value={item.content} onChange={e => setItems(items.map((v, i) => i === index ? { ...v, content: e.target.value } : v))} maxLength={8000} />
      <ReplyOptions title={t.replyOptions} locale={locale} options={item.options}
        disabled={busy || !!p.confirmationPending}
        onChange={options => setItems(items.map((v, i) => i === index ? { ...v, options } : v))} />
    </div>)}
    <div className="sr-actions sr-footer">
      <button type="button" className="sr-cancel" disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelDraft}</button>
      {dirty && <span className="sr-muted">{t.unsavedDraft}</span>}
      {onBack && <button type="button" disabled={busy} onClick={onBack}>{dirty ? t.discard : t.back}</button>}
      {dirty ? <button className="sr-primary" disabled={busy || p.confirmationPending || items.some(i => !i.content.trim() || i.options.some(o => !o.label.trim()))} onClick={() => void perform({ operation: "edit", id: p.id, revision: p.revision, items: items.map(item => ({ ...item, content: requestConversationCanonical(item.content, role, p) })) })}>{t.saveDraft}</button> : !onBack && <button className="sr-primary" disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "confirm", id: p.id, revision: p.revision })}>{p.confirmationPending ? t.submitting : busy ? t.working : t.confirm}</button>}</div>
  </section>;
}
export function RequestDetail({ compact = false, row, canAct, role, busy, perform, rows, select, embedded = false, preparations = [], locale = "zh" }: { compact?: boolean; row: RequestRow; canAct: boolean; role: RequestViewer; busy: boolean; perform: Perform; rows: RequestRow[]; select: (id: string) => void; embedded?: boolean; preparations?: Preparation[]; locale?: Locale }) {
  const t = copy[locale];
  const [text, setText] = useState(""); const [other, setOther] = useState(false);
  const successor = rows.find(r => r.parentId === row.id);
  const heading = row.direction === "owner_to_visitor"
    ? role === "owner" ? t.questionToVisitor : t.ownerQuestion
    : t.submitted;
  const recipient = row.direction === (role === "owner" ? "visitor_to_owner" : "owner_to_visitor");
  return <article className={embedded ? "sr-inline-detail" : "sr-detail"}>
    {!compact && <><div className="sr-section-heading"><h3>{heading}</h3><span className={`sr-status sr-${row.status}`}>{requestStatusLabel(row.status, locale)}</span></div>{!embedded && role === "owner" && <details className="sr-reference"><summary>{locale === "zh" ? "申请编号" : "Request ID"}</summary><code>{row.id}</code></details>}</>}
    <p className="sr-request-content">{requestConversationDisplay(row.displayContent ?? row.content, role, row)}</p>
    {!compact && <><p className="sr-muted">{new Date(row.createdAt).toLocaleString(formatHtmlLang(locale))} · {row.direction === "visitor_to_owner" ? t.visitorToOwner : t.ownerToVisitor}</p>
    <div className="sr-chain">{row.parentId && <button onClick={() => select(row.parentId!)}>{t.previous}</button>}{successor && <button onClick={() => select(successor.id)}>{t.next}</button>}</div></>}
    {row.reply && <div className="sr-reply"><strong>{t.savedReply}</strong><p>{replyLabel(row.reply, locale)} {row.reply.text}</p></div>}
    {!canAct && <p className="sr-muted">{row.status !== "pending" ? t.historyOnly : recipient ? t.reviewReply : t.waitingForReply}</p>}
    {canAct && preparations.length === 0 && <>{!compact && <h3>{role === "owner" ? t.chooseReply : t.answerOwner}</h3>}<div className="sr-actions" role="group" aria-label={role === "owner" ? t.chooseReply : t.answerOwner}>{row.options.map(option => <button aria-pressed={option.action === "other" ? other : undefined} data-action={option.action} key={option.id} disabled={busy} className={option.action === "accept" ? "sr-primary" : ""} onClick={() => {
      if (option.action === "other") { setOther(true); return; }
      setOther(false); void perform(["continue"].includes(option.action) ? { operation: "preview", parentId: row.id, selectedOptionId: option.id } : { operation: "select", id: row.id, selectedOptionId: option.id });
    }}>{requestOptionLabel(option, locale)}</button>)}</div>{other && <form onSubmit={e => { e.preventDefault(); void perform({ operation: "preview", parentId: row.id, selectedOptionId: "other", text }); }}><label htmlFor={`other-${row.id}`}>{role === "owner" ? t.askVisitor : t.enterDetails}</label><textarea id={`other-${row.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required /><div className="sr-actions sr-footer"><button disabled={busy || !text.trim()} className="sr-primary">{t.generateDraft}</button></div></form>}</>}
    {preparations.map(p => <PreparationEditor key={`${p.id}:${p.revision}:${p.visitorName}:${p.ownerName}`} preparation={p} busy={busy} perform={perform} role={role} locale={locale} embedded />)}
  </article>;
}

/** Keep a key for an unacknowledged retry; a new user operation after a
 * confirmed result/cancellation must not replay the previous preview/form. */
export function requestOperationKey(cache: Map<string, string>, body: Record<string, unknown>, create = () => crypto.randomUUID()): string {
  const signature = JSON.stringify(body);
  const value = cache.get(signature) ?? create();
  cache.set(signature, value);
  return value;
}
export function acknowledgeOperationKeys(cache: Map<string, string>, body: Record<string, unknown>) {
  if (body.operation !== "preview") cache.clear();
}
