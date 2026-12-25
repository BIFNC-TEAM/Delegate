"use client";
import { useEffect, useRef, useState } from "react";
import {
  Bell,
  CircleCheck,
  LockKeyhole,
  MessageSquare,
  Pencil,
  X,
} from "lucide-react";
import type { ConversationDetailSnapshot } from "@delegate/web-data";
import type { Locale } from "@delegate/web-ui";
import { inboxSystemText } from "./inbox-system-text";
import { inboxRequest } from "./workbench-inbox-list";

type Message = ConversationDetailSnapshot["messages"][number];
type Record = NonNullable<Message["notice"]> & {authorName?: string};
type Kind = "correction" | "suggestion";
export type FeedbackView =
  | { mode: "visitor" }
  | { mode: Kind | "history" | "suggestions"; message: Message }
  | { mode: "notice"; record: Record };
export function MessageTools({
  message,
  open,
}: {
  message: Message;
  open: (view: FeedbackView) => void;
}) {
  const suggestions =
    message.feedback?.filter((r) => r.kind === "suggestion").length ?? 0;
  return (
    <>
      {message.feedback?.some((r) => r.kind === "correction") && (
        <div className="d-inbox-corrected-label">
          <CircleCheck />
          委托人已纠正 ·{" "}
          <button
            className="d-button d-ghost"
            onClick={() => open({ mode: "history", message })}
          >
            查看修正记录
          </button>
        </div>
      )}
      <div className="d-inbox-message-tools">
        {suggestions > 0 && (
          <button
            className="d-button d-ghost d-inbox-suggestion-label"
            onClick={() => open({ mode: "suggestions", message })}
          >
            内部建议 {suggestions}
          </button>
        )}
        <button
          className="d-button d-ghost"
          onClick={() => open({ mode: "correction", message })}
        >
          <Pencil />
          纠正
        </button>
        <button
          className="d-button d-ghost"
          onClick={() => open({ mode: "suggestion", message })}
        >
          <MessageSquare />
          建议
        </button>
      </div>
    </>
  );
}
export function FeedbackNotice({
  record,
  time,
  open,
}: {
  record: Record;
  time: string;
  open: (view: FeedbackView) => void;
}) {
  return (
    <div className="d-inbox-correction-notice">
      <div>
        <strong>委托人已对消息进行修正</strong>
        <small>{time} · 原始回复与修正内容均可查看</small>
      </div>
      <button
        className="d-button d-ghost"
        onClick={() => open({ mode: "notice", record })}
      >
        点击查看详情
      </button>
    </div>
  );
}
export function FeedbackDialog({
  locale,
  view,
  messages,
  name,
  agent,
  url,
  close,
  saved,
  time,
}: {
  locale: Locale;
  view: FeedbackView;
  messages: Message[];
  name: string;
  agent: string;
  url: string;
  close: () => void;
  saved: () => void;
  time: (iso: string) => string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  const message = "message" in view ? view.message : undefined,
    suggestion = view.mode === "suggestion";
  const editing = view.mode === "correction" || suggestion;
  const [text, setText] = useState(message?.publicText ?? message?.text ?? ""),
    [note, setNote] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const requestKey = useRef(crypto.randomUUID()),
    lock = useRef(false);
  const [notice, setNotice] = useState<Record | null>(null);
  const record = notice ?? (view.mode === "notice" ? view.record : null);
  const records = record
    ? [record]
    : (message?.feedback?.filter(
        (r) =>
          r.kind ===
          (view.mode === "suggestions" ? "suggestion" : "correction"),
      ) ?? []);
  const title = record
    ? "消息修正详情"
    : {
        correction: "纠正这条回复",
        suggestion: "给这条回复提建议",
        history: "回复修正记录",
        suggestions: "内部改进建议",
        visitor: "访客视角预览",
        notice: "消息修正详情",
      }[view.mode];
  async function save() {
    if (!message || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await inboxRequest(url + "/inbox-actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: view.mode,
          messageId: message.id,
          requestKey: requestKey.current,
          revision:
            message.feedback?.find((r) => r.kind === "correction")?.sequence ??
            0,
          text,
          note,
        }),
      });
      saved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog
      className="d-feedback-dialog"
      data-mode={view.mode}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      aria-labelledby="d-feedback-title"
    >
      <header className="d-feedback-head">
        <div>
          <h2 id="d-feedback-title">{title}</h2>
          <p>
            {name}的服务记录 · {agent}
          </p>
        </div>
        <button
          aria-label="关闭对话框"
          disabled={busy}
          className="d-button d-ghost"
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="d-feedback-body">
        {editing && message ? (
          <>
            <div className="d-feedback-target">
              <header>
                <strong>当前回复</strong>
                <time>{time(message.createdAt)}</time>
              </header>
              <p>{message.publicText ?? message.text}</p>
            </div>
            <p
              className={
                "d-feedback-mode-note" + (suggestion ? " is-suggestion" : "")
              }
            >
              {suggestion ? <LockKeyhole /> : <Bell />}
              {suggestion
                ? "仅内部可见，不通知访客，不修改已发送回复或配置。"
                : "提交后向访客展示修正提醒，可查看修正前后的内容；原始回复会保留。"}
            </p>
            <label className="d-field">
              {suggestion ? "建议改写为" : "修正后的回复"}
              <textarea
                className="d-feedback-text"
                rows={5}
                maxLength={2000}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <label className="d-field">
              {suggestion
                ? "改进说明（选填，仅内部可见）"
                : "修正说明（选填，访客可见）"}
              <textarea
                rows={2}
                maxLength={1000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            {error && (
              <p role="alert" className="d-feedback-error">
                {error}
              </p>
            )}
          </>
        ) : view.mode === "visitor" && !record ? (
          <div className="d-feedback-visitor-shell">
            <header>
              <strong>{agent}</strong>
              <small>对外代理</small>
            </header>
            <div className="d-feedback-visitor-messages">
              {messages
                .filter((m) => m.publicText !== undefined)
                .map((m) =>
                  m.notice ? (
                    <FeedbackNotice
                      key={m.id}
                      record={m.notice}
                      time={time(m.createdAt)}
                      open={(v) => {
                        if (v.mode === "notice") setNotice(v.record);
                      }}
                    />
                  ) : (
                    <article
                      key={m.id}
                      className={
                        "d-feedback-visitor-message is-" +
                        {
                          audience: "visitor",
                          representative: "agent",
                          operator: "owner",
                          system: "system",
                          tool: "system",
                        }[m.senderType]
                      }
                    >
                      <small>
                        {m.senderType === "audience"
                          ? "你"
                          : m.senderType === "operator"
                            ? "委托人"
                            : m.senderType === "representative"
                              ? agent
                              : "系统"}{" "}
                        · {time(m.createdAt)}
                      </small>
                      <p>{m.senderType === "system" && m.publicText ? inboxSystemText(m.publicText, locale, "visitor") : m.publicText}</p>
                      {m.attachments.map((f) => (
                        <small key={f.id}>{f.fileName}</small>
                      ))}
                      {m.feedback?.some((r) => r.kind === "correction") && (
                        <small className="d-inbox-corrected-label">
                          委托人已纠正
                        </small>
                      )}
                    </article>
                  ),
                )}
            </div>
          </div>
        ) : (
          records.map((r) => (
            <section
              className={
                "d-feedback-record" +
                (r.kind === "suggestion" ? " is-suggestion" : "")
              }
              key={r.sequence}
            >
              <header>
                <strong>
                  {r.kind === "suggestion"
                    ? "内部建议"
                    : "第 " + r.sequence + " 次修正"}
                </strong>
                <small>{("authorName" in r && r.authorName) || "委托人"} · {time(r.createdAt)}</small>
              </header>
              <div className="d-feedback-comparison">
                <div>
                  <strong>
                    {r.kind === "suggestion" ? "当前回复" : "修正前"}
                  </strong>
                  <p>{r.before}</p>
                </div>
                <div>
                  <strong>
                    {r.kind === "suggestion" ? "建议改写" : "修正后"}
                  </strong>
                  <p>{r.after}</p>
                </div>
              </div>
              {r.note && <p className="d-feedback-reason">{r.note}</p>}
            </section>
          ))
        )}
      </div>
      <footer className="d-feedback-footer">
        <button
          className="d-button"
          onClick={() => (notice ? setNotice(null) : close())}
          disabled={busy}
        >
          {notice
            ? "返回服务记录"
            : editing
              ? "取消"
              : view.mode === "visitor"
                ? "返回工作台"
                : "关闭"}
        </button>
        {editing && (
          <button className="d-button d-primary" onClick={save} disabled={busy}>
            {suggestion ? "保存内部建议" : "提交纠正并提醒访客"}
          </button>
        )}
      </footer>
    </dialog>
  );
}
