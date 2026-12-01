"use client";

import { useRef, useState } from "react";
import "./service-request-controls.css";
import { requestConversationDisplay, requestConversationCanonical, type RequestViewer } from "./service-request-speakers";
export { requestConversationDisplay, requestConversationCanonical } from "./service-request-speakers";

export type Option = { id: string; label: string; action: "accept" | "reject" | "complete" | "continue" | "other" };
export type Item = { itemId: string; content: string; summary: string; ruleIds: string[]; options: Option[] };
export type Preparation = { visitorName?: string; ownerName?: string; id: string; revision: number; mode: string; status: string; parentId: string | null; expiresAt?: string | null; createdAt?: string; confirmationPending?: boolean; publicationState?: "pending" | "failed"; clarificationState?: "pending" | "failed" | "held"; payload: { items: Item[]; awaitingAgent?: boolean; question?: string; choices?: { id: string; label: string; requiresText?: boolean; inputPlaceholder?: string }[] } };
export type RequestRow = { visitorName?: string; ownerName?: string; id: string; parentId: string | null; direction: string; status: string; content: string; summary: string; displayContent?: string; displaySummary?: string; options: Option[]; createdAt: string; reply: { action?: string; text?: string; selectedOptionLabel?: string } | null };
export type Perform = (body: Record<string, unknown>) => Promise<unknown>;
export const statusLabels: Record<string, string> = { pending: "待回复", accepted: "已同意", rejected: "已拒绝", completed: "已处理", disabled: "历史申请 · 已失效", clarifying: "待补充信息", draft: "草稿 · 尚未发送", published: "已发布", canceled: "已取消" };
function key() { return crypto.randomUUID(); }

export function clarificationAnswer(p: Preparation, selectedId: string, text: string): Record<string, unknown> | null {
  const choice = p.payload.choices?.find(c => c.id === selectedId);
  if ((selectedId && !choice) || (!choice && !text.trim()) || (choice?.requiresText && !text.trim())) return null;
  return { operation: "clarify", id: p.id, revision: p.revision, ...(choice ? { selectedOptionId: choice.id } : {}), ...(text.trim() ? { text: text.trim() } : {}) };
}

export function PreparationEditor({ preparation: p, busy, perform, embedded = false, role = "visitor" }: { preparation: Preparation; busy: boolean; perform: Perform; embedded?: boolean; role?: RequestViewer }) {
  const [items, setItems] = useState(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  const [text, setText] = useState("");
  const [selectedChoiceId, setSelectedChoiceId] = useState("");
  const answerInput = useRef<HTMLTextAreaElement>(null);
  const selectedChoice = p.payload.choices?.find(c => c.id === selectedChoiceId);
  const answer = clarificationAnswer(p, selectedChoiceId, text);
  const dirty = JSON.stringify(items) !== JSON.stringify(p.payload.items.map(item => ({ content: requestConversationDisplay(item.content, role, p), options: item.options.map(({ id, label }) => ({ id, label })) })));
  const waiting = Boolean(p.payload.awaitingAgent);
  if (p.status === "clarifying" && waiting) return <section className={embedded ? "sr-inline-card" : "sr-panel"}>
    <p role={p.clarificationState === "failed" ? "alert" : "status"}>{p.clarificationState === "failed" ? "答案已保存，但代表尚未完成整理。可以重试，无需再次回答。" : p.clarificationState === "held" ? "答案已保存，当前由人工接待。恢复 AI 接待后可以重试整理。" : "补充信息已保存，等待代表整理下一步。"}</p>
    <div className="sr-actions">{p.clarificationState === "failed" && <button type="button" disabled={busy} onClick={() => void perform({ operation: "retry_clarification", id: p.id, revision: p.revision })}>重试整理</button>}<button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>取消准备</button></div>
  </section>;
  if (p.status === "clarifying") return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-clarification`}>
    <span className="sr-eyebrow">代表需要你补充信息 · 尚未创建申请</span><h2>{p.payload.question}</h2>
    {waiting && <p role="status">答案已保存，等待代表整理下一步。</p>}
    <div className="sr-actions" role="group" aria-label="选择回答">{p.payload.choices?.map(choice => <button type="button" className="sr-choice" aria-pressed={selectedChoiceId === choice.id} disabled={busy || waiting} key={choice.id} onClick={() => { setSelectedChoiceId(choice.id); if (choice.requiresText) answerInput.current?.focus(); }}>{choice.label}</button>)}</div>
    <form onSubmit={e => { e.preventDefault(); if (answer) void perform(answer); }}>
      <label htmlFor={`answer-${p.id}`}>补充信息{selectedChoice?.requiresText ? "（必填）" : "（可选）"}</label>
      <textarea ref={answerInput} id={`answer-${p.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required={Boolean(selectedChoice?.requiresText)} disabled={busy || waiting} placeholder={selectedChoice?.inputPlaceholder || "可以先选择，再补充具体信息；也可以直接填写答案"} />
      <p className="sr-muted">选择选项不会自动发送，填写完成后点击提交。</p>
      <button disabled={busy || waiting || !answer}>提交补充信息</button>
      <button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>取消准备</button>
    </form>
  </section>;
  return <section className={`${embedded ? "sr-inline-card" : "sr-panel"} sr-draft`}><div className="sr-section-heading"><div><span className="sr-eyebrow">发送前预览</span><h2>{p.mode === "initial" ? "检查申请草稿" : p.mode === "follow_up" ? "检查补问草稿" : "检查补充后的申请"}</h2></div><span className="sr-status">{role === "owner" ? `版本 ${p.revision}` : "尚未发送"}</span></div>
    {items.map((item, index) => <div className="sr-draft-item" key={index}><label htmlFor={`content-${p.id}-${index}`}>申请正文{items.length > 1 ? ` ${index + 1}` : ""}</label><textarea disabled={busy || p.confirmationPending} id={`content-${p.id}-${index}`} value={item.content} onChange={e => setItems(items.map((v, i) => i === index ? { ...v, content: e.target.value } : v))} maxLength={8000} /><fieldset><legend>提供给对方的回复选项</legend>{item.options.map((option, oi) => <div className="sr-option-edit" key={option.id}><input disabled={busy || p.confirmationPending} aria-label={`选项 ${oi + 1}`} value={option.label} readOnly={["reject", "other"].includes(option.id)} onChange={e => setItems(items.map((v, i) => i === index ? { ...v, options: v.options.map((o, j) => j === oi ? { ...o, label: e.target.value } : o) } : v))} maxLength={500} />{["reject", "other"].includes(option.id) ? <small>系统保留</small> : <button aria-label={`删除选项 ${option.label}`} disabled={busy || p.confirmationPending} onClick={() => setItems(items.map((v, i) => i === index ? { ...v, options: v.options.filter((_, j) => j !== oi) } : v))}>移除</button>}</div>)}<button disabled={busy || p.confirmationPending || item.options.filter(o => !["reject", "other"].includes(o.id)).length >= 10} onClick={() => setItems(items.map((v, i) => i === index ? { ...v, options: [...v.options.filter(o => !["reject", "other"].includes(o.id)), { id: `custom-${key().slice(0, 8)}`, label: "" }, ...v.options.filter(o => ["reject", "other"].includes(o.id))] } : v))}>＋ 添加普通选项</button></fieldset></div>)}
    <div className="sr-actions"><button disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>取消草稿</button>{dirty ? <button className="sr-primary" disabled={busy || p.confirmationPending || items.some(i => !i.content.trim() || i.options.some(o => !o.label.trim()))} onClick={() => void perform({ operation: "edit", id: p.id, revision: p.revision, items: items.map(item => ({ ...item, content: requestConversationCanonical(item.content, role, p) })) })}>保存修改，再检查确认</button> : <button className="sr-primary" disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "confirm", id: p.id, revision: p.revision })}>{p.confirmationPending ? "已确认，正在提交申请…" : busy ? "正在处理…" : "确认并发送申请"}</button>}</div>{dirty && <p className="sr-muted">当前修改尚未保存，保存后再确认发送。</p>}
  </section>;
}
export function RequestDetail({ row, canAct, role, busy, perform, rows, select, embedded = false, preparations = [] }: { row: RequestRow; canAct: boolean; role: RequestViewer; busy: boolean; perform: Perform; rows: RequestRow[]; select: (id: string) => void; embedded?: boolean; preparations?: Preparation[] }) {
  const [text, setText] = useState(""); const [other, setOther] = useState(false);
  const successor = rows.find(r => r.parentId === row.id);
  return <article className={embedded ? "sr-inline-detail" : "sr-detail"}><div className="sr-section-heading"><h3>{row.direction === "owner_to_visitor" ? "owner需要你补充信息" : "已提交的申请"}</h3><span className={`sr-status sr-${row.status}`}>{statusLabels[row.status] ?? row.status}</span></div>{!embedded && role === "owner" && <code>{row.id}</code>}<p className="sr-request-content">{requestConversationDisplay(row.displayContent ?? row.content, role, row)}</p><p className="sr-muted">{new Date(row.createdAt).toLocaleString("zh-CN")} · {row.direction === "visitor_to_owner" ? "访客 → owner" : "owner → 访客"}</p>
    <div className="sr-chain">{row.parentId && <button onClick={() => select(row.parentId!)}>← 上一条申请</button>}{successor && <button onClick={() => select(successor.id)}>查看后继申请 →</button>}</div>
    {row.reply && <div className="sr-reply"><strong>已保存的实际回复</strong><p>{row.reply.selectedOptionLabel ?? statusLabels[row.reply.action ?? ""] ?? row.reply.action} {row.reply.text}</p></div>}
    {!canAct && <p className="sr-muted">{row.status === "pending" ? "等待对方回复。" : "此项已处理，仅供查看历史。"}</p>}
    {canAct && preparations.length === 0 && <><h3>{role === "owner" ? "选择你的回复" : "回答 owner 的问题"}</h3><div className="sr-actions">{row.options.map(option => <button key={option.id} disabled={busy} className={option.action === "accept" ? "sr-primary" : ""} onClick={() => {
      if (option.action === "other") { setOther(true); return; }
      setOther(false); void perform(["continue"].includes(option.action) ? { operation: "preview", parentId: row.id, selectedOptionId: option.id } : { operation: "select", id: row.id, selectedOptionId: option.id });
    }}>{option.label}</button>)}</div>{other && <form onSubmit={e => { e.preventDefault(); void perform({ operation: "preview", parentId: row.id, selectedOptionId: "other", text }); }}><label htmlFor={`other-${row.id}`}>{role === "owner" ? "请填写需要访客补充的问题" : "请填写你的补充信息"}</label><textarea id={`other-${row.id}`} value={text} onChange={e => setText(e.target.value)} maxLength={8000} required /><button disabled={busy || !text.trim()} className="sr-primary">生成草稿，检查后发送</button></form>}</>}
    {preparations.map(p => <PreparationEditor key={`${p.id}:${p.revision}:${p.visitorName}:${p.ownerName}`} preparation={p} busy={busy} perform={perform} role={role} embedded />)}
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
