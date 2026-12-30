"use client";
import { AssistantAnswer } from "./assistant-answer";
import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpLeft,
  Bot,
  FileCheck,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";
import {
  boundaryLabels,
  previewProfile,
  type OwnerChange,
} from "@delegate/domain/representative-knowledge-settings";
import type { RepresentativeSetupSnapshot as Draft } from "./dashboard-representative-setup";
import type { OwnerDialogResult } from "@delegate/model-runtime";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import {
  examples,
  parseDirectOwnerCommand,
  parseRuleOrStyle,
  proposeField,
  type parseOwnerCommand,
  proposeBoundary,
  proposeFaq,
  type Suggestion,
} from "./representative-owner-commands";
import { ToneActivation, toneSource, type ToneControl, type ToneEdit } from "./workspace-tone";
import "./representative-owner-dialog.css";

export type OwnerEntry = {
  faq?: { question: string; answer: string; fingerprint: string };
};
type Pending = Suggestion & { fingerprint: string; version: number; toneEdit?: ToneEdit };
type Message = { text: string; owner: boolean };
type Clarification = Extract<OwnerChange, { kind: "boundary" }>;
type Receipt = {
  title: string;
  kind: OwnerChange["kind"];
  published: boolean | null;
  revisionId?: string;
};
export type OwnerConversation = {
  messages: Message[];
  text: string;
  proposal: Pending | null;
  clarify: Clarification | null;
  result: Receipt | null;
  lastFaq?: OwnerEntry["faq"];
};
// A route change can remount the dashboard. Keep one creator's conversations
// in this tab's memory until reload, without writing them to browser storage.
let pageSessions:
  | { ownerId: string; conversations: Map<string, OwnerConversation> }
  | undefined;
export function ownerDialogSessions(ownerId: string) {
  if (typeof window === "undefined")
    return new Map<string, OwnerConversation>();
  if (pageSessions?.ownerId !== ownerId)
    pageSessions = { ownerId, conversations: new Map() };
  return pageSessions.conversations;
}
type Props = {
  sessions: Map<string, OwnerConversation>;
  entry: OwnerEntry | null;
  draft: Draft;
  version: number;
  canPublish: boolean;
  tone: ToneControl;
  onClose: () => void;
  onApply: (
    p: Pending,
    publish: boolean,
  ) => Promise<{ published: boolean | null; warning?: string }>;
  onTest: () => void;
  onView: (kind: OwnerChange["kind"]) => void;
};
export function OwnerDialog({
  sessions,
  entry,
  draft,
  version,
  canPublish: allowPublish,
  tone,
  onClose,
  onApply,
  onTest,
  onView,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null),
    body = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    opened = useRef<OwnerEntry | null>(null),
    inFlight = useRef(false);
  const previous = sessions.get(draft.id);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [messages, setMessages] = useState<Message[]>(
    () => previous?.messages ?? [],
  );
  const [text, setText] = useState(() => previous?.text ?? "");
  const [proposal, setProposal] = useState<Pending | null>(
    () => previous?.proposal ?? null,
  );
  const canPublish = allowPublish && proposal?.change.kind !== "tone";
  const [clarify, setClarify] = useState<Clarification | null>(
    () => previous?.clarify ?? null,
  );
  const [result, setResult] = useState<Receipt | null>(
    () => previous?.result ?? null,
  );
  const [lastFaq, setLastFaq] = useState<OwnerEntry["faq"]>(
    () => previous?.lastFaq,
  );
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (messages.length || text || proposal || result || lastFaq)
      sessions.set(draft.id, {
        messages,
        text,
        proposal,
        clarify,
        result,
        lastFaq,
      });
    else sessions.delete(draft.id);
  }, [sessions, draft.id, messages, text, proposal, clarify, result, lastFaq]);
  function reviewFaq(f: NonNullable<OwnerEntry["faq"]>) {
    return f.fingerprint === JSON.stringify({ ...draft, tone: tone.current?.value ?? "" })
      ? proposeFaq(f.question, f.answer, draft)
      : { message: "配置已发生变化，请先重新测试这个问题，再整理为常见问题。" };
  }
  function say(value: string, owner = false) {
    setMessages((prev) => [...prev, { text: value, owner }].slice(-30));
  }
  function accept(parsed: ReturnType<typeof parseOwnerCommand>) {
    setConfirmPublish(false);
    setResult(null);
    setError("");
    if (parsed.proposal?.change.kind === "tone") {
      if (!tone.current?.editable || tone.edit || tone.editorBusy || tone.saving) {
        parsed = { message: "暂时无法从对话修改语气。请在高级设置核对指令来源、开关、语气长度和手写格式，并处理未保存的输入。" };
      } else {
        parsed = { ...parsed, proposal: { ...parsed.proposal,
          location: draft.name + " · " + toneSource(tone.current) + " → 本代表 AGENTS.md / 基础配置 / 语气",
        } };
      }
    }
    say(parsed.message);
    setClarify(parsed.clarify ?? null);
    setProposal(
      parsed.proposal
        ? { ...parsed.proposal, fingerprint: JSON.stringify(draft), version,
            ...(parsed.proposal.change.kind === "tone" && tone.current?.editable ? {
              toneEdit: { value: parsed.proposal.change.value, expectedRevision: tone.current.revision, operationId: crypto.randomUUID() },
            } : {}) }
        : null,
    );
  }
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!entry) {
      setConfirmPublish(false);
      el.close();
      opened.current = null;
      return;
    }
    if (!el.open) {
      el.showModal();
      input.current?.focus();
    }
    if (opened.current === entry) return;
    opened.current = entry;
    if (entry.faq) {
      setLastFaq(entry.faq);
      accept(reviewFaq(entry.faq));
    }
  }, [entry, draft, version]);
  useEffect(() => {
    if (body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [messages, result, error, entry]);
  const requestRef = useRef<AbortController | null>(null);
  const [thinking, setThinking] = useState(false);
  useEffect(() => () => requestRef.current?.abort(), []);
  async function send() {
    if (inFlight.current) return;
    const value = text.trim();
    if (!value) {
      setError("请先输入问题或想调整的内容。");
      return;
    }
    say(value, true);
    setText("");
    if (
      lastFaq &&
      /^(?:把|将|请)?(?:刚才的?|这条|这次)?(?:问答|试聊|答复)?(?:整理|加入|添加)(?:成|为|到)?常见问题[。！!]?$/u.test(
        value,
      )
    ) {
      accept(reviewFaq(lastFaq));
      return;
    }
    if (/(?:技能|补丁|skill\b)/iu.test(value) && /修改|调整|设置|更改|改为|改成|添加|补充|删除|语气|表达风格/u.test(value)) {
      accept({ message: "请在高级设置的「技能与补充」中选择要改的技能，核对版本后编辑该技能的补充指令。" });
      return;
    }
    // A direct profile change is independent of the workspace instruction.
    const effective = { ...draft, tone: tone.current?.value ?? "" };
    const direct = parseDirectOwnerCommand(value, effective);
    if (direct && direct.proposal?.change.kind !== "tone") {
      accept(direct);
      return;
    }
    // Never ask the model to reason about a stale, truncated or synthetic
    // replacement for the active instruction.
    const reason = !tone.current ? (tone.failed ? "无法读取工作指令，请核对权限后重试。" : "正在读取工作指令，请稍后重试。")
      : !tone.current.value ? "请先在高级设置核对指令来源、开关和手写基础配置。"
      : tone.current.value.length > 600 ? "当前语气超过管理对话的 600 字限制，请在高级设置中核对完整指令。"
      : tone.edit || tone.editorBusy || tone.saving ? "请先处理尚未保存的语气或工作指令。" : "";
    if (reason) {
      setMessages(previous => previous.slice(0, -1));
      setText(value);
      setError(reason);
      return;
    }
    if (direct) {
      accept(direct);
      return;
    }
    const parsed = parseRuleOrStyle(value, effective);
    const instruction = !/假设|假如|模拟|试聊|怎么|如何|为什么|试问|帮我回答|解释|请问|吗[。！!]*$|[?？]/.test(value)
      && /以后|都|设置|改成|改为|审批|拒绝|先让我|转人工|接手|不提供|先问我|不接受/.test(value);
    if (instruction && (parsed.clarify || parsed.proposal?.change.kind === "boundary" || parsed.handled)) {
      accept(parsed);
      return;
    }
    const controller = new AbortController();
    requestRef.current = controller;
    inFlight.current = true;
    setBusy(true);
    setThinking(true);
    setError("");
    setProposal(null);
    setResult(null);
    setClarify(null);
    setConfirmPublish(false);
    try {
      // Prefer an exact FAQ match even when a large draft has more entries than fit in one turn.
      const response = await fetch(
        "/api/dashboard/representatives/" +
          encodeURIComponent(draft.slug) +
          "/owner-dialog",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            question: value,
            history: messages
              .slice(-10)
              .map((m) => ({ ...m, text: m.text.slice(0, 1500) })),
            draft: previewProfile(effective, draft.ownerName, value),
          }),
        },
      );
      if (!response.ok)
        throw new Error(
          response.status === 401
            ? "请先登录创建者账号，再和代表对话。"
            : response.status === 403
              ? "当前账号无权管理这位代表。"
              : (await response.json()).error,
        );
      const result: OwnerDialogResult = await response.json();
      if (controller.signal.aborted) return;
      if (result.type === "reply") {
        accept({ message: result.text });
        return;
      }
      const change = result.change;
      if (/(?:代理|代表|助手|你)(?:的)?(?:名称|名字)|改名|更名/.test(value) && change.kind !== "name") {
        accept({ message: "无法确认要使用的新名称，草稿未修改。请直接说“把名称改为……”并附上完整名称。" });
        return;
      }
      if (change.kind === "boundary") {
        if (parsed.clarify?.ruleId === change.ruleId) {
          accept({ ...parsed, clarify: change });
          return;
        }
        accept(proposeBoundary(change, draft));
        return;
      }
      accept(proposeField(change, effective));
    } catch (error) {
      setText(value);
      setMessages((previous) => previous.slice(0, -1));
      if (!controller.signal.aborted)
        setError(
          error instanceof Error && !(error instanceof TypeError)
            ? error.message
            : "连接失败，请重试。",
        );
    } finally {
      inFlight.current = false;
      requestRef.current = null;
      setBusy(false);
      setThinking(false);
    }
  }
  function closeDialog() {
    if (requestRef.current) {
      requestRef.current.abort();
      onClose();
    } else if (!inFlight.current) onClose();
  }
  async function apply(publish: boolean) {
    if (inFlight.current || !proposal) return;
    if (
      proposal.version !== version ||
      proposal.fingerprint !== JSON.stringify(draft)
    ) {
      setError("配置或发布版本已变化，请重新发送指令。");
      setProposal(null);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (proposal.change.kind === "tone") {
        if (!proposal.toneEdit) throw new Error("旧建议没有工作指令版本，请重新发送。");
        const revisionId = await tone.save(proposal.toneEdit);
        setResult({ title: proposal.title, kind: "tone", published: false, revisionId });
        setProposal(null);
        return;
      }
      const outcome = await onApply(proposal, publish);
      setResult({
        title: proposal.title,
        kind: proposal.change.kind,
        published: outcome.published,
      });
      setProposal(null);
      if (outcome.warning) setError(outcome.warning);
    } catch (e) {
      setError(
        e instanceof TypeError
          ? "未收到保存结果，请检查网络并刷新草稿，确认后再重试。"
          : e instanceof Error
            ? e.message
            : "未能保存，请重试。",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="d-owner-dialog"
      aria-labelledby="d-owner-title"
      onCancel={(e) => {
        e.preventDefault();
        closeDialog();
      }}
    >
      <header className="d-od-header">
        <RepresentativeAvatar url={draft.avatarUrl} name={draft.name} />
        <div>
          <h2 id="d-owner-title">与我的对外代理对话</h2>
          <p>{draft.name}</p>
        </div>
        <button
          className="d-button d-ghost"
          disabled={busy && !thinking}
          aria-label="关闭管理对话"
          onClick={closeDialog}
        >
          <X />
        </button>
      </header>
      <div className="d-od-context">
        <strong>
          ID <code>{draft.slug}</code> · 仅创建者可管理
        </strong>
        <span>{version ? "已发布 v" + version : "尚未发布"}</span>
      </div>
      <p className="d-od-mode-note">告诉它要怎样调整，确认修改卡片后再应用。</p>
      <div
        ref={body}
        className="d-od-body"
        role="region"
        aria-label="创建者对话内容"
      >
        {!messages.length && (
          <>
            <div className="d-od-welcome">
              <Sparkles />
              <h3>用一句话，调整你的对外代理</h3>
              <p>
                可以修改名称、简介、语言、风格、服务边界和人工接待说明，也可以整理常见问题。每次修改都需你确认。
              </p>
            </div>
            <div className="d-od-suggestions">
              {examples.map((v) => (
                <button
                  key={v}
                  className="d-button"
                  onClick={() => {
                    setText(v);
                    input.current?.focus();
                  }}
                >
                  {v}
                  <ArrowUpLeft />
                </button>
              ))}
            </div>
          </>
        )}
        {messages.map((m, i) => (
          <div
            key={i}
            className={
              "d-od-message " + (m.owner ? "is-owner" : "is-assistant")
            }
          >
            <span className="d-od-avatar">{m.owner ? "我" : <Bot />}</span>
            <div className="d-od-bubble">{m.owner ? m.text : <AssistantAnswer text={m.text} />}</div>
          </div>
        ))}
        {clarify && (
          <div className="d-od-proposal">
            <div className="d-od-change">
              <strong>确认适用范围</strong>
              <p>
                将「见面与会议安排」统一设为：{boundaryLabels[clarify.action]}。
              </p>
            </div>
            <div className="d-od-actions">
              <button
                className="d-button d-ghost"
                onClick={() => accept({ message: "好的，保留当前规则。" })}
              >
                暂不修改
              </button>
              <button
                className="d-button d-primary"
                onClick={() => {
                  say("线下见面和线上会议都包括。", true);
                  accept(proposeBoundary(clarify, draft));
                }}
              >
                包含线上会议，一起调整
              </button>
            </div>
          </div>
        )}
        {proposal && !(confirmPublish && canPublish) && (
          <section className="d-od-proposal" aria-label="配置修改建议">
            <div className="d-od-proposal-head">
              <Settings2 />
              <strong>待确认的配置修改</strong>
              <small>尚未应用</small>
            </div>
            <div className="d-od-change">
              <small>{proposal.location}</small>
              <strong>{proposal.title}</strong>
              <div className="d-od-before">原内容：{proposal.before}</div>
              <div className="d-od-after">
                <ArrowDown /> {proposal.after}
              </div>
            </div>
            {proposal.reply && (
              <div className="d-od-response">
                <small>回复示例</small>
                {proposal.reply}
              </div>
            )}
            <div className="d-od-effect">
              {proposal.change.kind === "tone"
                ? <p>只改本代表的语气草稿。Owner 指令、其他代表和线上回复保持不变。</p>
                : <>
                  <p>发布后用于新请求。已有会话和待处理事项保持原状态。</p>
                  {!canPublish && <p>请先加入草稿，再到发布检查中确认完整版本。</p>}
                </>}
            </div>
            <div className="d-od-actions">
              <button
                className="d-button d-ghost"
                disabled={busy}
                onClick={() =>
                  accept({ message: "已取消这次建议，配置没有变化。" })
                }
              >
                取消
              </button>
              <button
                className={"d-button" + (canPublish ? "" : " d-primary")}
                disabled={busy}
                onClick={() => void apply(false)}
              >
                应用到草稿
              </button>
              {canPublish && (
                <button
                  className="d-button d-primary"
                  disabled={busy}
                  onClick={() => setConfirmPublish(true)}
                >
                  保存并预览发布
                </button>
              )}
            </div>
          </section>
        )}
        {proposal && confirmPublish && canPublish && (
          <section className="d-od-proposal" aria-label="保存并前往发布检查">
            <div className="d-od-change">
              <strong>保存并前往发布检查？</strong>
              <p>「{proposal.title}」将先保存到草稿，核对完整发布内容并确认后才会生效。</p>
              <p className="d-help">如需开启知识检索，请在发布预览中明确授权。</p>
            </div>
            <div className="d-od-actions">
              <button
                className="d-button"
                disabled={busy}
                onClick={() => setConfirmPublish(false)}
              >
                返回修改
              </button>
              <button
                className="d-button d-primary"
                disabled={busy}
                onClick={() => void apply(true)}
              >
                保存并前往发布检查
              </button>
            </div>
          </section>
        )}
        {result && (
          <div className="d-od-success">
            <FileCheck />
            <strong>
              {result.published
                ? "已发布新版本"
                : result.published === null
                  ? "草稿已保存，发布结果待确认"
                  : "已应用到当前草稿"}
            </strong>
            <p>
              {result.title} ·{" "}
              {result.published
                ? "新的对话将使用更新后的配置。"
                : result.published === null
                  ? "尚未收到发布确认。"
                  : "本次修改已保存到草稿。"}
            </p>
            {result.revisionId && tone.live && <ToneActivation
              key={result.revisionId} control={tone} revisionId={result.revisionId} />}
            <div className="d-row">
              <button className="d-button d-primary" onClick={onTest}>
                测试这次修改 <ArrowRight />
              </button>
              <button className="d-button" onClick={() => onView(result.kind)}>
                查看配置
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="d-od-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <form
        className="d-od-compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label className="sr-only" htmlFor="d-owner-input">
          输入管理指令
        </label>
        <textarea
          ref={input}
          id="d-owner-input"
          rows={2}
          maxLength={1000}
          disabled={busy}
          placeholder="例如：涉及特殊报价的事，都先让我审批…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (
              (e.ctrlKey || e.metaKey) &&
              e.key === "Enter" &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="d-od-compose-actions">
          <span>
            可试问，也可调整配置
            <br />
            对话记录仅保留在本次页面中
          </span>
          <button type="submit" className="d-button d-primary" disabled={busy}>
            {thinking ? "正在回复…" : "发送"} <ArrowUp />
          </button>
        </div>
      </form>
    </dialog>
  );
}
