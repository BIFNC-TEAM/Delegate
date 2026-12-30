"use client";
import { AssistantAnswer } from "./assistant-answer";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  Eye,
  File as FileIcon,
  Image as ImageIcon,
  Table2,
  FileText,
  Info,
  Link,
  MessagesSquare,
  Package,
  Paperclip,
  RotateCcw,
  UserRound,
  X,
} from "lucide-react";
import { requestsHumanContact, boundaryPresets, featuredQuestions, previewProfile, visitorGuides } from "@delegate/domain/representative-knowledge-settings";
import type {
  OwnerBillingCatalog,
  RepresentativeOperationsSnapshot,
} from "@delegate/web-data";
import type { RepresentativeSetupSnapshot } from "./dashboard-representative-setup";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import { RepresentativeId } from "./representative-id";
import {
  PreviewCheckout,
  PreviewOffer,
} from "./representative-preview-commerce";
import {
  PreviewSettings,
  type PreviewAsset,
} from "./representative-preview-settings";

type Product = OwnerBillingCatalog["products"][number];
type Attachment = { id: string; name: string; size: number };
type Receipt = { version: number; snapshotId: string; basis: string; historyProof: string };
type Turn = {
  question: string;
  answer: string;
  files: Attachment[];
  receipt?: Receipt;
  simulation?: "approve" | "handoff";
  canAdopt: boolean;
  fingerprint?:string;
};

type Exchange = Pick<Turn, "question" | "answer" | "receipt">;

function historyPair(turn: Exchange) {
  return [
    { owner: true, text: turn.question.trim().slice(0, 1500) },
    { owner: false, text: turn.answer.trim().slice(0, 1500) },
  ];
}

// The server signs a rolling window. Stop at a different basis even if a
// previous snapshot comes back, and never include local simulations.
export function publishedPreviewRequest(version: number, turns: readonly Exchange[]) {
  const recent: Exchange[] = [];
  let last: Receipt | undefined;
  for (let i = turns.length - 1; i >= 0 && recent.length < 5; i--) {
    const turn = turns[i]!;
    if (!turn.receipt) continue;
    last ??= turn.receipt;
    if (turn.receipt.version !== version || turn.receipt.basis !== last.basis ||
        turn.receipt.snapshotId !== last.snapshotId) break;
    recent.unshift(turn);
  }
  return {
    source: { type: "published", version,
      ...(last && recent.length ? { basis: last.basis, historyProof: last.historyProof } : {}) },
    history: recent.flatMap(historyPair),
  };
}

const unavailableSnapshot = "暂时无法核验正式版快照，请重新打开预览后再试。";

function PreviewRequest({ kind, question, packageRequired, prompt, reviewHours }: {
  kind: "approve" | "handoff";
  question: string;
  packageRequired: boolean;
  prompt: string | undefined;
  reviewHours: number | undefined;
}) {
  const [detail, setDetail] = useState(question);
  const [state, setState] = useState<"draft" | "sent" | "cancelled">("draft");
  const approval = kind === "approve";
  return (
    <div className="d-preview-request">
      <strong><UserRound size={15} />{approval ? "本人审批" : "人工接待"} · 模拟申请</strong>
      {state === "draft" ? <>
        <label>申请内容
          <textarea rows={2} value={detail} maxLength={2000}
            placeholder={approval ? "填写时间、主题和需要确认的事项" : "请描述需要本人处理的问题"}
            onChange={event => setDetail(event.target.value)} />
        </label>
        <small>正式申请需登录。{!approval && packageRequired && "本次按有可用人工次数预览，正式转接需要有效套餐权益。"}仅在此页演示，不通知创建者、不扣额度。</small>
        <div>
          <button type="button" className="d-button" onClick={() => setState("cancelled")}>取消</button>
          <button type="button" className="d-button d-primary" disabled={!detail.trim() || detail.length > 2000}
            onClick={() => setState("sent")}>确认模拟申请</button>
        </div>
      </> : <div role="status">{state === "cancelled" ? "已取消模拟申请" : <>
        <span>{detail.trim()}</span>
        <b>{approval ? "模拟已提交 · 等待本人审批" : "模拟已提交 · 等待人工接待"}</b>
        {!approval && prompt?.trim() && <span>{prompt.trim()}</span>}
        {!approval && reviewHours !== undefined && reviewHours > 0 && (
          <small>人工评估时窗为 {reviewHours} 小时，实际接待时间以对方确认为准。</small>
        )}
        <small>仅供预览，未创建真实申请。</small>
      </>}</div>}
    </div>
  );
}
function FileChip({
  file,
  onRemove,
}: {
  file: Attachment;
  onRemove?: () => void;
}) {
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const Icon = ["png", "jpg", "jpeg", "webp", "gif", "heic", "svg"].includes(
    extension,
  )
    ? ImageIcon
    : ["xls", "xlsx", "csv"].includes(extension)
      ? Table2
      : ["pdf", "doc", "docx", "txt", "md", "ppt", "pptx"].includes(extension)
        ? FileText
        : FileIcon;
  const size =
    file.size < 1024
      ? file.size + " B"
      : file.size < 1048576
        ? (file.size / 1024).toFixed(1) + " KB"
        : file.size < 1073741824
          ? (file.size / 1048576).toFixed(1) + " MB"
          : (file.size / 1073741824).toFixed(1) + " GB";
  return (
    <div className="d-public-file">
      <span className="d-public-file-icon">
        <Icon />
      </span>
      <div className="d-public-file-meta">
        <strong title={file.name}>{file.name}</strong>
        <span>{size}</span>
      </div>
      {onRemove && (
        <button
          type="button"
          className="d-button d-ghost"
          aria-label={"移除附件 " + file.name}
          onClick={onRemove}
        >
          <X />
        </button>
      )}
    </div>
  );
}

export function PublicationPreview({
  draft,
  published,
  version,
  dirty,
  catalog,
  pricingStatus,
  onClose,
  assets,
  linkedIds,
  representativeBaseUrl,
  onAdoptFaq,
  ownerPreview,
}: {
  draft: RepresentativeSetupSnapshot;
  published: RepresentativeOperationsSnapshot["publishedPreview"];
  version: number | undefined;
  dirty: boolean;
  catalog: OwnerBillingCatalog | null;
  pricingStatus: string;
  onClose: () => void;
  assets: PreviewAsset[];
  linkedIds: string[];
  representativeBaseUrl: string;
  onAdoptFaq: (q: string, a: string, fingerprint:string) => void;
 ownerPreview:boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    transcript = useRef<HTMLDivElement>(null),
    picker = useRef<HTMLInputElement>(null),
    composer = useRef<HTMLTextAreaElement>(null);
  const [usePublished, setUsePublished] = useState(false),
    [input, setInput] = useState(""),
    [error, setError] = useState(""),
    [files, setFiles] = useState<Attachment[]>([]),
    [messages, setMessages] = useState<Turn[]>([]),
    [checkout, setCheckout] = useState<Product | null>(null),
    [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    const el = transcript.current;
    if (el) el.scrollTop = messages.length ? el.scrollHeight : 0;
  }, [messages]);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const current = usePublished && published ? published : draft,
    settings = current.knowledgeSettings,
    faq = current.knowledgePack.faq;
  const featured = featuredQuestions(faq, settings?.featuredFaqIds);
  const guides = visitorGuides(current.tagline, featured.map(f => f.title), true);
  const [pending, setPending] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => {
    if (pending && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [pending]);
  const handoff =
    (catalog?.representative.humanInLoop ?? draft.humanInLoop) &&
    settings?.boundaries.find((b) => b.id === "human")?.action !== "decline";
  const last = messages.at(-1);
  const offers = catalog?.products.filter(
    (p) =>
      p.kind === "SERVICE_PACKAGE" &&
      p.status === "ACTIVE" &&
      p.activePriceVersion,
  );
  const canBuy =
    catalog?.representative.accessMode === "CREDITS_ONLY" ||
    (catalog?.representative.accessMode === "TRIAL_THEN_CREDITS" &&
      catalog.representative.freeReplyLimit > 0);
  function reset() {
    active.current?.abort();
    active.current = null;
    setPending(null);
    setInput("");
    setError("");
    setFiles([]);
    setMessages([]);
    setCheckout(null);
    setCopied(null);
  }
  function switchVersion(next: boolean) {
    if (next !== usePublished) {
      reset();
      setUsePublished(next);
    }
  }
  async function send(value: string, humanButton = false, fromComposer = false) {
    if (active.current) return;
    if (usePublished && (!version || !published)) {
      setError(unavailableSnapshot);
      return;
    }
    const question = value.trim();
    const attached = fromComposer ? files : [];
    if (!question && !attached.length) {
      setError("先写下你想了解的问题，或添加附件吧。");
      return;
    }
    setError("");
    const known = faq.find(f => f.title.trim() === question);
    const exact = boundaryPresets.find(p => p.example === question);
    const intent = humanButton ? "human" : exact?.id ?? (known ? undefined
      : /(?:开个?会|会议|见面|面谈)/u.test(question) && /想约|申请|预约|约个|安排|改到|下午|上午|晚上|\d+点|[0-9]+:[0-9]+/u.test(question)
      ? "appointment" : requestsHumanContact(question) ? "human" : undefined);
    const rule = (!humanButton && settings?.boundaries.find(b => b.request && b.request === question))
      || settings?.boundaries.find(b => b.id === intent);
    const action = usePublished && known && !humanButton ? undefined : rule?.action ?? (!settings && !usePublished
      ? boundaryPresets.find(p => p.id === intent)?.action : undefined);
    const unavailable = action === "handoff" && !(catalog?.representative.humanInLoop ?? draft.humanInLoop);
    const simulation = !attached.length && !unavailable && (action === "handoff" || action === "approve")
      ? action : undefined;
    const fingerprint = JSON.stringify(draft);
    let receipt: Receipt | undefined;
    let answer = attached.length
      ? "本条消息包含 " + attached.length + " 个附件。预览不会上传或解析附件。"
      : unavailable ? "当前未开放人工接待，可以继续向对外代理提问。"
      : action === "decline" ? "抱歉，目前不提供这类服务。我可以继续帮你了解已提供的服务范围。"
      : action === "approve" ? "这件事需要本人确认。请核对申请内容，补充时间或主题后模拟提交。"
      : action === "handoff" ? "请核对需要本人处理的问题，再模拟提交人工接待申请。"
      : usePublished ? undefined : known?.summary;
    if (!answer) {
      if (!usePublished && (!draft.tone.trim() || draft.tone.length > 600)) {
        setError("请先在高级设置核对语气来源和长度。草稿试聊需要可读取且不超过 600 字的语气。");
        return;
      }
      const controller = new AbortController();
      active.current = controller;
      setPending(question);
      try {
        const { source, history } = usePublished
          ? publishedPreviewRequest(version!, messages)
          : {
              source: { type: "draft", profile: previewProfile(draft, draft.ownerName, question),
                fileIds: settings?.files.map(f => f.id) ?? linkedIds },
              history: messages.filter(m => !m.files.length && !m.simulation).slice(-5).flatMap(historyPair),
            };
        const response = await fetch("/api/dashboard/representatives/" +
          encodeURIComponent(draft.slug) + "/preview", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source, history, question }), signal: controller.signal,
        });
        const data = response.ok ? await response.json() : null;
        if (active.current !== controller) return;
        if (!response.ok || typeof data?.text !== "string" || !data.text.trim()) {
          setError(response.status === 409 ? (usePublished ? unavailableSnapshot : "测试版本已变化，请重新打开预览。")
            : response.status === 401 ? "请先登录创建者账号再试聊。"
            : response.status === 403 ? "当前账号无权试聊，请核对代表的管理权限。"
            : "试聊暂时不可用，请稍后重试。");
          return;
        }
        if (usePublished) {
          const { snapshotId, basis, historyProof } = data;
          if (data.version !== version || ![snapshotId, basis, historyProof].every(v => typeof v === "string" && v.trim())) {
            setError(unavailableSnapshot);
            return;
          }
          receipt = { version: data.version, snapshotId, basis, historyProof };
        }
        answer = String(data.text).trim();
      } catch {
        if (active.current === controller) setError("试聊暂时不可用，请稍后重试。");
        return;
      } finally {
        if (active.current === controller) {
          active.current = null;
          setPending(null);
        }
      }
    }
    const canAdopt = !usePublished && !attached.length && !known && !action;
    const turn: Turn = {
      question, answer, files: attached, ...(simulation ? {simulation} : {}),
      ...(receipt ? { receipt } : {}),
      canAdopt, ...(canAdopt ? { fingerprint } : {}),
    };
    setMessages(previous => [...previous, turn]);
    if (fromComposer) {
      setFiles([]);
      setInput("");
    }
  }
  function bubble(
    text: string,
    visitor: boolean,
    attachments: Attachment[] = [],
    turn?: Turn,
    welcome = false,
  ) {
    return (
      <div className={"d-public-message" + (visitor ? " is-visitor" : "")}>
        {visitor ? (
          <span className="d-public-avatar is-visitor">访</span>
        ) : (
          <RepresentativeAvatar
            name={current.name}
            url={current.avatarUrl}
            className="d-public-avatar"
          />
        )}
        <div className="d-public-message-content">
          <span className="d-public-speaker">
            {visitor ? "你" : current.name}
            {usePublished && turn && (turn.receipt
              ? <> · v{turn.receipt.version} · 快照 <bdi style={{ overflowWrap: "anywhere" }}>{turn.receipt.snapshotId}</bdi></>
              : " · 本地模拟，未核验快照")}
          </span>
          <div className="d-public-bubble">
            {visitor ? text : <AssistantAnswer text={text} />}
            {turn?.simulation && <PreviewRequest
              kind={turn.simulation}
              question={turn.question}
              prompt={current.handoffPrompt}
              reviewHours={"contract" in current ? current.contract.handoffWindowHours : current.handoffWindowHours}
              packageRequired={(catalog?.representative.handoffAccessMode ?? draft.handoffAccessMode) === "PACKAGE_REQUIRED"}
            />}
            {attachments.length > 0 && (
              <div className="d-public-message-files">
                {attachments.map((f) => (
                  <FileChip key={f.id} file={f} />
                ))}
              </div>
            )}
          </div>
          {welcome && !messages.length && !pending && (
            <div className="d-public-guides" role="group" aria-label="引导问题">
              <p>你可以先这样问</p>
              <div>
                {guides.map((q) => (
                  <button
                    className="d-button"
                    key={q}
                    onClick={() => send(q)}
                  >
                    <span>{q}</span>
                    <ArrowUpRight />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <dialog
      ref={dialog}
      className="d-preview-dialog"
      aria-label="预览与测试"
      onCancel={(e) => {
        if (e.target === dialog.current) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="d-public-page d-unified-preview">
        <header className="d-preview-toolbar">
          <div className="d-preview-heading">
            <button className="d-button d-ghost" onClick={onClose}>
              <ArrowLeft />
              {ownerPreview?"返回管理对话":"返回配置"}
            </button>
            <h1>预览与测试</h1>
          </div>
          <div className="d-preview-tools">
            <div
              className="d-preview-source"
              role="group"
              aria-label="选择测试版本"
            >
              {[false, true].map((v) => (
                <button
                  key={String(v)}
                  disabled={v && (!published || !version)}
                  aria-pressed={v === usePublished}
                  className={
                    "d-button" + (v === usePublished ? " d-is-selected" : "")
                  }
                  onClick={() => switchVersion(v)}
                >
                  {v
                    ? "已发布版本" + (version ? " · v" + version : "")
                    : "当前草稿"}
                </button>
              ))}
            </div>
            <button className="d-button d-ghost" onClick={reset}>
              <RotateCcw />
              重新试聊
            </button>
          </div>
          <p>
            {usePublished
              ? "每轮试聊使用当时生效的快照。模拟操作不会调用模型。"
              : (dirty ? "包含尚未保存的修改" : "使用当前编辑内容") +
                " · 仅测试，不保存或发布。"}
            {!published && " 尚未发布，暂不能切换已发布版本。"}
          </p>
        </header>
        <div className="d-public-layout">
          <section className="d-public-chat" aria-label="与对外代理交流">
            <header className="d-public-agent-header">
              <RepresentativeAvatar
                name={current.name}
                url={current.avatarUrl}
                className="d-public-avatar large"
              />
              <div>
                <h1>{current.name}</h1>
                {current.tagline && (
                  <p className="d-public-service-intro" title={current.tagline}>
                    {current.tagline}
                  </p>
                )}
                <div className="d-service-address">
                  <span>
                    <Link />
                    <code>
                      {representativeBaseUrl +
                        "/reps/" +
                        encodeURIComponent(draft.slug)}
                    </code>
                  </span>
                  <small>地址示意</small>
                </div>
              </div>
              <span className="d-public-state">访客体验</span>
            </header>
            <div
              ref={transcript}
              className="d-public-transcript"
              role="log"
              aria-live="polite"
            >
              {bubble(
                "你好，我是" +
                  current.name +
                  "。有什么想了解的，或者需要我帮你做的？直接说就好。",
                false,
                [],
                undefined,
                true,
              )}
              {messages.map((m, i) => (
                <Fragment key={i}>
                  {bubble(m.question, true, m.files)}
                  {bubble(m.answer, false, [], m)}
                </Fragment>
              ))}
              {pending && <>{bubble(pending, true)}{bubble('正在回复…', false)}</>}
            </div>
            <form
              className="d-public-compose"
              onSubmit={(e) => {
                e.preventDefault();
                send(input, undefined, true);
              }}
            >
              {featured.length > 0 && (
                <section className="d-public-faq">
                  <h2>
                    <MessagesSquare />
                    常见问题
                  </h2>
                  <div className="d-public-prompts">
                    {featured.map((f, i) => (
                      <button
                        className="d-button"
                        type="button"
                        key={f.id}
                        title={f.title}
                        disabled={!!pending} onClick={() => send(f.title)}
                      >
                        <span className="d-public-faq-number">{i + 1}</span>
                        <span>{f.title}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {files.length > 0 && (
                <section className="d-public-attachments">
                  <div className="d-public-attachments-heading">
                    待发送附件 <span>{files.length}</span>
                  </div>
                  <div className="d-public-attachment-list">
                    {files.map((f) => (
                      <FileChip
                        key={f.id}
                        file={f}
                        onRemove={() =>
                          setFiles((prev) => prev.filter((a) => a.id !== f.id))
                        }
                      />
                    ))}
                  </div>
                  <p>演示：附件不会实际上传或解析。</p>
                </section>
              )}
              <label
                htmlFor="publication-question"
                className="d-public-question-label"
              >
                向对外代理提问
              </label>
              <textarea
                ref={composer}
                id="publication-question"
                rows={2}
                maxLength={2000} readOnly={!!pending}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="说说你的问题，或希望完成什么…"
              />
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                aria-label="选择附件，可多选"
                onChange={(e) => {
                  const added = Array.from(e.target.files ?? []).map((f) => ({
                    id: crypto.randomUUID(),
                    name: f.name,
                    size: f.size,
                  }));
                  setFiles((prev) => [...prev, ...added]);
                  setError("");
                  e.target.value = "";
                }}
              />
              {error && (
                <p className="d-public-input-error" role="alert">
                  {error}
                </p>
              )}
              <div className="d-public-compose-actions">
                <button
                  type="button"
                  className="d-button d-public-attach-button"
                  disabled={!!pending} onClick={() => picker.current?.click()}
                >
                  <Paperclip />
                  附件
                </button>
                <div>
                  {handoff && (
                    <button
                      type="button"
                      className="d-button d-ghost"
                      disabled={!!pending} onClick={() => send(input.trim() || "我想请创建者本人接手。", true, !!input.trim())}
                    >
                      <UserRound />
                      申请人工
                    </button>
                  )}
                  <button className="d-button d-primary" type="submit" disabled={!!pending}>
                    发送 <ArrowUp />
                  </button>
                </div>
              </div>
            </form>
          </section>
          <aside className="d-public-services" aria-label="服务套餐">
            <header className="d-public-services-heading">
              <div>
                <Package />
                <h2>服务套餐</h2>
              </div>
              <span>当前生效价格</span>
            </header>
            <div className="d-public-offer-list">
              {offers?.length ? (
                offers.map((p) => (
                  <PreviewOffer
                    key={p.id}
                    product={p}
                    {...(canBuy ? { onPurchase: () => setCheckout(p) } : {})}
                  />
                ))
              ) : (
                <p className="d-public-offers-empty">
                  {catalog
                    ? "暂无在售套餐"
                    : pricingStatus || "正在读取价格配置…"}
                </p>
              )}
            </div>
            <details className="d-public-about-details">
              <summary>
                关于对外代理 <ChevronDown />
              </summary>
              <div>
                <strong>{current.name}</strong>
                {current.ownerName && <p className="d-public-creator">由 {current.ownerName} 创建</p>}
                <RepresentativeId
                  slug={draft.slug}
                  name={current.name}
                  result={copied}
                  onCopy={setCopied}
                />
                <p>{current.tagline}</p>
                {handoff && (
                  <p>需要本人接手时，可点击「申请人工」模拟提交申请。</p>
                )}
              </div>
            </details>
            <details className="d-preview-boundaries" open>
              <summary>
                测试服务边界 <ChevronDown />
              </summary>
              <p>选择一个场景，看看这份配置会怎样处理。</p>
              <div>
                {boundaryPresets.map((rule) => (
                  <button
                    className="d-button d-ghost"
                    key={rule.id}
                    disabled={!!pending} onClick={() => send(rule.example)}
                  >
                    {rule.name}
                    <ArrowUpRight />
                  </button>
                ))}
              </div>
            </details>
            <PreviewSettings
              current={current}
              assets={assets}
              linkedIds={linkedIds}
              published={usePublished}
            />
            <div className="d-public-version">
              <Eye />
              {usePublished ? "已发布版本 · v" + version : "当前草稿"}
            </div>
          </aside>
        </div>
        <footer className="d-public-demo">
          <Info />
          <span>
            测试环境 · 不产生真实会话、待处理事项或订单，不消耗访客额度。套餐与访问策略使用当前生效设置。
          </span>
          {!usePublished &&
            !pending && !error && last?.canAdopt && last.fingerprint &&
            Array.from(last.question).length <= 100 &&
            Array.from(last.answer).length <= 2000 &&
            !faq.some((f) => f.title.trim() === last.question) && (
              <button className="d-button" onClick={() => onAdoptFaq(last.question,last.answer,last.fingerprint!)}>
                整理为常见问题
              </button>
            )}
        </footer>
        {checkout && (
          <PreviewCheckout
            product={checkout}
            name={current.name}
            onClose={() => setCheckout(null)}
            onChat={() => {
              setCheckout(null);
              requestAnimationFrame(() => composer.current?.focus());
            }}
          />
        )}
      </div>
    </dialog>
  );
}
