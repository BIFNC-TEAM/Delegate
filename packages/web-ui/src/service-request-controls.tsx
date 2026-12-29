"use client";

import { useRef, useState } from "react";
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
    answerFailed: "答案已保存，但代表尚未完成整理。可以重试，无需再次回答。",
    answerHeld: "答案已保存，当前由人工接待。恢复 AI 接待后可以重试整理。",
    answerSaved: "补充信息已保存，等待代表整理下一步。",
    retryPreparation: "重试整理",
    cancelPreparation: "取消准备",
    moreNeeded: "代表需要你补充信息 · 尚未创建申请",
    answerWaiting: "答案已保存，等待代表整理下一步。",
    required: "（必填）",
    optional: "（可选）",
    answerPlaceholder: "可以先选择，再补充具体信息；也可以直接填写答案",
    choiceHint: "选择选项不会自动发送，填写完成后点击提交。",
    submitDetails: "提交补充信息",
    preview: "发送前预览",
    reviewDraft: "检查申请草稿",
    reviewFollowUp: "检查补问草稿",
    reviewUpdated: "检查补充后的申请",
    checking: "正在核对提交状态…",
    notSent: "尚未发送",
    replyOptions: "提供给对方的回复选项",
    reserved: "系统保留",
    remove: "移除",
    addOption: "＋ 添加普通选项",
    cancelDraft: "取消草稿",
    saveDraft: "保存修改，再检查确认",
    unsavedDraft: "当前修改尚未保存，保存后再确认发送。",
    submitting: "已确认，正在提交申请…",
    working: "正在处理…",
    confirm: "确认并发送申请",
    ownerQuestion: "来自 Owner 的补问",
    questionToVisitor: "向访客补问",
    reviewReply: "请检查并发送你的补充回复。",
    submitted: "已提交的申请",
    visitorToOwner: "访客 → owner",
    ownerToVisitor: "owner → 访客",
    previous: "← 上一条申请",
    next: "查看后继申请 →",
    savedReply: "已保存的实际回复",
    waitingForReply: "等待对方回复。",
    historyOnly: "此项已处理，仅供查看历史。",
    chooseReply: "选择你的回复",
    answerOwner: "回答 owner 的问题",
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
    answerWaiting: "Answer saved. The representative is preparing the next step.",
    required: " (required)",
    optional: " (optional)",
    answerPlaceholder: "Choose an answer and add details, or enter an answer directly",
    choiceHint: "Choosing an option does not send it. Submit when you are ready.",
    submitDetails: "Submit additional information",
    preview: "Preview before sending",
    reviewDraft: "Review request draft",
    reviewFollowUp: "Review follow-up draft",
    reviewUpdated: "Review updated request",
    checking: "Checking submission status…",
    notSent: "Not sent",
    replyOptions: "Reply options for the recipient",
    reserved: "Reserved",
    remove: "Remove",
    addOption: "+ Add an option",
    cancelDraft: "Cancel draft",
    saveDraft: "Save changes for review",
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

export function PreparationEditor({ preparation: p, busy, perform, embedded = false, role = "visitor", locale = "zh" }: { preparation: Preparation; busy: boolean; perform: Perform; embedded?: boolean; role?: RequestViewer; locale?: Locale }) {
  const t = copy[locale];
  const [items, setItems] = useState(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  const [text, setText] = useState("");
  const [selectedChoiceId, setSelectedChoiceId] = useState("");
  const answerInput = useRef<HTMLTextAreaElement>(null);
  const selectedChoice = p.payload.choices?.find(c => c.id === selectedChoiceId);
  const answer = clarificationAnswer(p, selectedChoiceId, text);
  const dirty = JSON.stringify(items) !== JSON.stringify(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  if (p.checkingConfirmation) return <section className={embedded ? "sr-inline-card" : "sr-panel"}>
    <p role="status">{t.checking}</p>
    {items.map((item, index) => <p key={index}>{item.content}</p>)}
  </section>;
  const waiting = Boolean(p.payload.awaitingAgent);
  if (p.status === "clarifying" && waiting) return <section className={embedded ? "sr-inline-card" : "sr-panel"}>
    <p role={p.clarificationState === "failed" ? "alert" : "status"}>{p.clarificationState === "failed" ? t.answerFailed : p.clarificationState === "held" ? t.answerHeld : t.answerSaved}</p>
    <div className="sr-actions">{p.clarificationState === "failed" && <button type="button" disabled={busy} onClick={() => void perform({ operation: "retry_clarification", id: p.id, revision: p.revision })}>{t.retryPreparation}</button>}<button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelPreparation}</button></div>
  </section>;
  if (p.status === "clarifying") return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-clarification`}>
    <span className="sr-eyebrow">{t.moreNeeded}</span><h2>{p.payload.question}</h2>
    {waiting && <p role="status">{t.answerWaiting}</p>}
    <div className="sr-actions" role="group" aria-label={t.chooseAnswer}>{p.payload.choices?.map(choice => <button type="button" className="sr-choice" aria-pressed={selectedChoiceId === choice.id} disabled={busy || waiting} key={choice.id} onClick={() => { setSelectedChoiceId(choice.id); if (choice.requiresText) answerInput.current?.focus(); }}>{choice.label}</button>)}</div>
    <form onSubmit={e => { e.preventDefault(); if (answer) void perform(answer); }}>
      <label htmlFor={`answer-${p.id}`}>{t.moreInformation}{selectedChoice?.requiresText ? t.required : t.optional}</label>
      <textarea ref={answerInput} id={`answer-${p.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required={Boolean(selectedChoice?.requiresText)} disabled={busy || waiting} placeholder={selectedChoice?.inputPlaceholder || t.answerPlaceholder} />
      <p className="sr-muted">{t.choiceHint}</p>
      <button disabled={busy || waiting || !answer}>{t.submitDetails}</button>
      <button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelPreparation}</button>
    </form>
  </section>;
  return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-draft`}><div className="sr-section-heading"><div><span className="sr-eyebrow">{t.preview}</span><h2>{p.mode === "initial" ? t.reviewDraft : p.mode === "follow_up" ? t.reviewFollowUp : t.reviewUpdated}</h2></div><span className="sr-status">{p.confirmationPending ? t.submitting : role === "owner" ? `${t.version} ${p.revision}` : t.notSent}</span></div>
    {items.map((item, index) => <div className="sr-draft-item" key={index}><label htmlFor={`content-${p.id}-${index}`}>{t.requestText}{items.length > 1 ? ` ${index + 1}` : ""}</label><textarea disabled={busy || p.confirmationPending} id={`content-${p.id}-${index}`} value={item.content} onChange={e => setItems(items.map((v, i) => i === index ? { ...v, content: e.target.value } : v))} maxLength={8000} /><fieldset><legend>{t.replyOptions}</legend>{item.options.map((option, oi) => <div className="sr-option-edit" key={option.id}><input disabled={busy || p.confirmationPending} aria-label={`${t.option} ${oi + 1}`} value={requestOptionLabel(option, locale)} readOnly={["reject", "other"].includes(option.id)} onChange={e => setItems(items.map((v, i) => i === index ? { ...v, options: v.options.map((o, j) => j === oi ? { ...o, label: e.target.value } : o) } : v))} maxLength={500} />{["reject", "other"].includes(option.id) ? <small>{t.reserved}</small> : <button aria-label={`${t.removeOption} ${option.label}`} disabled={busy || p.confirmationPending} onClick={() => setItems(items.map((v, i) => i === index ? { ...v, options: v.options.filter((_, j) => j !== oi) } : v))}>{t.remove}</button>}</div>)}<button disabled={busy || p.confirmationPending || item.options.filter(o => !["reject", "other"].includes(o.id)).length >= 10} onClick={() => setItems(items.map((v, i) => i === index ? { ...v, options: [...v.options.filter(o => !["reject", "other"].includes(o.id)), { id: `custom-${key().slice(0, 8)}`, label: "" }, ...v.options.filter(o => ["reject", "other"].includes(o.id))] } : v))}>{t.addOption}</button></fieldset></div>)}
    <div className="sr-actions"><button disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>{t.cancelDraft}</button>{dirty ? <button className="sr-primary" disabled={busy || p.confirmationPending || items.some(i => !i.content.trim() || i.options.some(o => !o.label.trim()))} onClick={() => void perform({ operation: "edit", id: p.id, revision: p.revision, items: items.map(item => ({ ...item, content: requestConversationCanonical(item.content, role, p) })) })}>{t.saveDraft}</button> : <button className="sr-primary" disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "confirm", id: p.id, revision: p.revision })}>{p.confirmationPending ? t.submitting : busy ? t.working : t.confirm}</button>}</div>
    {dirty && <p className="sr-muted">{t.unsavedDraft}</p>}
  </section>;
}
export function RequestDetail({ row, canAct, role, busy, perform, rows, select, embedded = false, preparations = [], locale = "zh" }: { row: RequestRow; canAct: boolean; role: RequestViewer; busy: boolean; perform: Perform; rows: RequestRow[]; select: (id: string) => void; embedded?: boolean; preparations?: Preparation[]; locale?: Locale }) {
  const t = copy[locale];
  const [text, setText] = useState(""); const [other, setOther] = useState(false);
  const successor = rows.find(r => r.parentId === row.id);
  const heading = row.direction === "owner_to_visitor"
    ? role === "owner" ? t.questionToVisitor : t.ownerQuestion
    : t.submitted;
  const recipient = row.direction === (role === "owner" ? "visitor_to_owner" : "owner_to_visitor");
  return <article className={embedded ? "sr-inline-detail" : "sr-detail"}><div className="sr-section-heading"><h3>{heading}</h3><span className={`sr-status sr-${row.status}`}>{requestStatusLabel(row.status, locale)}</span></div>{!embedded && role === "owner" && <code>{row.id}</code>}<p className="sr-request-content">{requestConversationDisplay(row.displayContent ?? row.content, role, row)}</p><p className="sr-muted">{new Date(row.createdAt).toLocaleString(formatHtmlLang(locale))} · {row.direction === "visitor_to_owner" ? t.visitorToOwner : t.ownerToVisitor}</p>
    <div className="sr-chain">{row.parentId && <button onClick={() => select(row.parentId!)}>{t.previous}</button>}{successor && <button onClick={() => select(successor.id)}>{t.next}</button>}</div>
    {row.reply && <div className="sr-reply"><strong>{t.savedReply}</strong><p>{replyLabel(row.reply, locale)} {row.reply.text}</p></div>}
    {!canAct && <p className="sr-muted">{row.status !== "pending" ? t.historyOnly : recipient ? t.reviewReply : t.waitingForReply}</p>}
    {canAct && preparations.length === 0 && <><h3>{role === "owner" ? t.chooseReply : t.answerOwner}</h3><div className="sr-actions">{row.options.map(option => <button key={option.id} disabled={busy} className={option.action === "accept" ? "sr-primary" : ""} onClick={() => {
      if (option.action === "other") { setOther(true); return; }
      setOther(false); void perform(["continue"].includes(option.action) ? { operation: "preview", parentId: row.id, selectedOptionId: option.id } : { operation: "select", id: row.id, selectedOptionId: option.id });
    }}>{requestOptionLabel(option, locale)}</button>)}</div>{other && <form onSubmit={e => { e.preventDefault(); void perform({ operation: "preview", parentId: row.id, selectedOptionId: "other", text }); }}><label htmlFor={`other-${row.id}`}>{role === "owner" ? t.askVisitor : t.enterDetails}</label><textarea id={`other-${row.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required /><button disabled={busy || !text.trim()} className="sr-primary">{t.generateDraft}</button></form>}</>}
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
