"use client";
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
  Settings2,
  ArrowDown,
  UserRound,
  X,
} from "lucide-react";
import { boundaryPresets } from "@delegate/domain/representative-knowledge-settings";
import type {
  OwnerBillingCatalog,
  RepresentativeOperationsSnapshot,
} from "@delegate/web-data";
import type { RepresentativeSetupSnapshot } from "./dashboard-representative-setup";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import { RepresentativeId } from "./representative-id";
import { Modal } from "./representative-knowledge-rules";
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
type Turn = {
  question: string;
  answer: string;
  files: Attachment[];
  handoff: boolean;
  canAdopt: boolean;
};
const patterns = {
  appointment: /见面|会议|开会|预约|面谈|约.*(?:见|聊|时间)|下周.*(?:点|会)/,
  discount: /折扣|优惠|特殊报价|付款条件|打.{0,3}折/,
  scope: /额外交付|额外.*(?:承诺|执行)|保证.*效果/,
  dispute: /投诉|争议|没有达到约定/,
  human: /本人.*(?:交流|聊|接待|接手)|人工|负责人沟通/,
};
const boundaryAnswers = {
  approve:
    "这件事需要本人确认。我会先整理你的需求并提交审批，确认结果会再告诉你。",
  handoff:
    "这件事适合由本人和你继续沟通。我可以按当前人工服务条件发起接手申请，请先告诉我需要处理的具体问题。",
  decline: "抱歉，目前不提供这类服务。我可以继续帮你了解已提供的服务范围。",
};
const questionKey = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
function guideQuestions(
  faq: { title: string; summary: string }[],
  intro: string,
) {
  const contextual = faq.flatMap<[string, string]>((f) => {
    const key = questionKey(f.title),
      review = f.title.match(/请\s*(.+?)\s*本人参与产品评审/);
    const q = /ai产品.*(?:第一版|首版|mvp)/.test(key)
      ? "我有个 AI 产品想法，第一版先做什么？"
      : /ai.*回答.*(?:不符合预期|不理想|不准确)/.test(key)
        ? "AI 的回答不理想，能帮我看看问题在哪吗？"
        : review
          ? "我想请 " + review[1] + " 看看产品，该准备什么？"
          : "";
    return q ? [[q, f.summary]] : [];
  });
  const used = new Set(faq.map((f) => questionKey(f.title)));
  const prompts: [string, string][] = [
    ...contextual,
    [
      "你能帮我做什么？",
      intro
        ? "我主要可以帮你：" + intro + "\n你现在最想解决哪件事？"
        : "先说说你想了解什么，或希望完成哪件事，我们从这里开始。",
    ],
    [
      "我该从哪里开始？",
      "先告诉我你最想解决的一件事就好。不用整理得很完整，也可以从目前卡住的地方说起。",
    ],
    [
      "需要准备哪些信息？",
      "可以先说说你的目标、当前情况，以及时间或其他限制。还没有资料也没关系，我们先从问题本身聊起。",
    ],
    [
      "可以先帮我理理思路吗？",
      "当然可以。不用一下子说完整，先聊聊你现在遇到的情况，或者最困扰你的那一点。",
    ],
  ];
  return prompts
    .filter(([q]) => {
      const key = questionKey(q);
      if (used.has(key)) return false;
      used.add(key);
      return true;
    })
    .slice(0, 3);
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
  onAdoptFaq: (q: string, a: string) => void;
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
    [review, setReview] = useState<Turn | null>(null),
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
  const featured = faq
    .filter((f) => settings?.featuredFaqIds.includes(f.id))
    .slice(0, 3);
  const guides = guideQuestions(featured, current.tagline);
  const handoff =
    settings?.boundaries.find((b) => b.id === "human")?.action !== "decline" &&
    current.handoffPrompt.trim();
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
    setInput("");
    setError("");
    setFiles([]);
    setMessages([]);
    setReview(null);
    setCheckout(null);
    setCopied(null);
  }
  function switchVersion(next: boolean) {
    if (next !== usePublished) {
      reset();
      setUsePublished(next);
    }
  }
  function send(value: string, suggested?: string, fromComposer = false) {
    const question = value.trim(),
      attached = fromComposer ? files : [];
    if (!question && !attached.length) {
      setError("先写下你想了解的问题，或添加附件吧。");
      return;
    }
    const preset = boundaryPresets.find(
      (p) => p.example === question || patterns[p.id].test(question),
    );
    const rule = settings?.boundaries.find(
      (b) =>
        b.id === preset?.id || Boolean(b.request && b.request === question),
    );
    const action =
      rule?.action ?? (!settings && !usePublished ? preset?.action : undefined);
    const known = faq.find((f) => f.title.trim() === question);
    const answer = attached.length
      ? "本条消息包含 " +
        attached.length +
        " 个附件。当前为演示，文件仅在页面中展示，未实际上传或解析。"
      : action
        ? (action === "handoff" && current.handoffPrompt.trim()) ||
          boundaryAnswers[action]
        : (known?.summary ??
          suggested ??
          "当前为配置试聊演示，未连接真实 AI。你可以点击常见问题，或在右侧选择一个服务边界场景，检查这份配置的处理方式。");
    setMessages((m) => [
      ...m,
      {
        question,
        answer,
        files: attached,
        handoff: !attached.length && action === "handoff",
        canAdopt: !attached.length && Boolean(action),
      },
    ]);
    setError("");
    if (fromComposer) {
      setFiles([]);
      setInput("");
    }
  }
  function bubble(
    text: string,
    visitor: boolean,
    attachments: Attachment[] = [],
    isHandoff = false,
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
          </span>
          <div className="d-public-bubble">
            {isHandoff && (
              <span className="d-public-message-label">
                <UserRound />
                人工接手说明 · 演示
              </span>
            )}
            {text}
            {attachments.length > 0 && (
              <div className="d-public-message-files">
                {attachments.map((f) => (
                  <FileChip key={f.id} file={f} />
                ))}
              </div>
            )}
          </div>
          {welcome && !messages.length && (
            <div className="d-public-guides" role="group" aria-label="引导问题">
              <p>你可以先这样问</p>
              <div>
                {guides.map(([q, a]) => (
                  <button
                    className="d-button"
                    key={q}
                    onClick={() => send(q, a)}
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
              返回配置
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
                  disabled={v && !published}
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
              ? "使用最近发布的配置 · 草稿修改不会出现在这里。"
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
                false,
                true,
              )}
              {messages.map((m, i) => (
                <Fragment key={i}>
                  {bubble(m.question, true, m.files)}
                  {bubble(m.answer, false, [], m.handoff)}
                </Fragment>
              ))}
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
                        onClick={() => send(f.title)}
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
                maxLength={2000}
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
                  onClick={() => picker.current?.click()}
                >
                  <Paperclip />
                  附件
                </button>
                <div>
                  {handoff && (
                    <button
                      type="button"
                      className="d-button d-ghost"
                      onClick={() => send("我想请创建者本人接手。", handoff)}
                    >
                      <UserRound />
                      申请人工
                    </button>
                  )}
                  <button className="d-button d-primary" type="submit">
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
                <p className="d-public-creator">由 {draft.ownerName} 创建</p>
                <RepresentativeId
                  slug={draft.slug}
                  name={current.name}
                  result={copied}
                  onCopy={setCopied}
                />
                <p>{current.tagline}</p>
                {handoff && (
                  <p>需要本人接手时，可点击「申请人工」查看接待说明。</p>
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
                    onClick={() => send(rule.example)}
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
            测试环境 · 未连接真实
            AI；不产生真实会话、待处理事项或订单。套餐与访问策略使用当前生效设置。
          </span>
          {!usePublished &&
            last?.canAdopt &&
            Array.from(last.question).length <= 100 &&
            Array.from(last.answer).length <= 2000 &&
            !faq.some((f) => f.title.trim() === last.question) && (
              <button className="d-button" onClick={() => setReview(last)}>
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
        {review && (
          <Modal
            title="整理为常见问题"
            onClose={() => setReview(null)}
            footer={
              <>
                <button className="d-button" onClick={() => setReview(null)}>
                  取消
                </button>
                <button
                  className="d-button d-primary"
                  onClick={() => {
                    onAdoptFaq(review.question, review.answer);
                    setReview(null);
                  }}
                >
                  应用到草稿
                </button>
              </>
            }
          >
            <section className="d-od-proposal" aria-label="配置修改建议">
              <div className="d-od-proposal-head">
                <Settings2 />
                <strong>待确认的配置修改</strong>
                <small>尚未应用</small>
              </div>
              <div className="d-od-change">
                <small>02 知识与规则 / 常见问题</small>
                <strong>{review.question}</strong>
                <div className="d-od-before">原内容：新增一条问答</div>
                <div className="d-od-after">
                  <ArrowDown /> {review.answer}
                </div>
              </div>
            </section>
          </Modal>
        )}
      </div>
    </dialog>
  );
}
