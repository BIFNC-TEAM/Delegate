"use client";

import { publicationAnswerIssue, publicationPriceReadiness, readPublicationResponse } from "./publication-readiness";
import { useEffect, useRef, useState } from "react";
import {
  CircleAlert,
  CircleCheck,
  Eye,
  Globe,
  LockKeyhole,
  MessagesSquare,
  Link,
  ArrowUpRight,
  History,
  Layers,
} from "lucide-react";
import type {
  OwnerBillingCatalog,
  RepresentativeOperationsSnapshot,
} from "@delegate/web-data";
import type { KnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import type {
  RepresentativeSetupSnapshot,
  RepresentativeSetupSectionId,
} from "./dashboard-representative-setup";
import { Modal } from "./representative-knowledge-rules";
import {
  readResponse,
  localizedError,
} from "./dashboard-representative-billing-products";
import { RepresentativeId } from "./representative-id";
import { DraftStatus, WorkbenchNotice } from "./representative-workbench";
import { PublicationDetails, type PublicationReview } from "./publication-details";
import { OriginalPermissions } from "./representative-originals";
import { PublicationPreview } from "./representative-publication-preview";
import "./representative-publication.css";
import { slowFile, useWorkbenchFiles } from "./workbench-files";

type Channels = NonNullable<KnowledgeSettings["channels"]>;
type Props = {
  representativeBaseUrl: string;
  slug: string;
  draft: RepresentativeSetupSnapshot;
  saved: RepresentativeSetupSnapshot;
  linkedIds: string[];
  waitingForLinks: boolean;

  onAdoptFaq:(question:string,answer:string,fingerprint:string)=>void;
  ownerPreview:boolean;
  onReturnToOwner:()=>void;

  saving: boolean;
  dirty: boolean;
  onChange: (channels: Channels) => void;
  onSave: () => void;
  onPublished: () => void;
  onReviewHistory: () => void;
  onNavigate: (section: RepresentativeSetupSectionId) => void;
};

const groupLabels = {
  mention_only: "仅被 @ 时响应",
  reply_or_mention: "被回复或 @ 时响应",
  always: "始终响应",
};

export function RepresentativePublication(p: Props) {
  const [modal, setModal] = useState<
    "preview" | "history" | "confirm" | "success" | "share" | null
  >(null);
  const [ops, setOps] = useState<RepresentativeOperationsSnapshot | null>(null);
  const [price, setPrice] = useState<OwnerBillingCatalog | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [review, setReview] = useState<{
    preview: PublicationReview;
    operationId: string;
    controls: ReturnType<typeof publicationControls>;
  }>();
  const submitting = useRef(false);
  const [publishError, setPublishError] = useState("");
  const [idCopied, setIdCopied] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmedVersion, setConfirmedVersion] = useState(0);
  const [priceError, setPriceError] = useState("");
  const [originalNotice, setOriginalNotice] = useState("");
  const [opsError, setOpsError] = useState("");
  const [detailId, setDetailId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setOriginalNotice(""); }, [p.slug]);
  useEffect(() => {
    const controller = new AbortController();
    const base = "/api/dashboard/representatives/" + encodeURIComponent(p.slug);
    const options = { cache: "no-store", signal: controller.signal } as const;
    setPrice(null);
    setOps(null);
    setPriceError("");
    setOpsError("");
    void fetch(base + "/versions?preview=1", options)
      .then(readResponse<RepresentativeOperationsSnapshot>)
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.representative.id !== p.saved.id)
          throw new Error("未能读取当前代表的发布记录，请重新检查。");
        setOps(data);
        if (data.publicationPricing !== "catalog") return;
        return fetch(base + "/billing-products", options)
          .then(readResponse<OwnerBillingCatalog>)
          .then((catalog) => {
            if (controller.signal.aborted) return;
            if (catalog?.representative.id !== p.saved.id)
              throw new Error("未能读取当前代表的价格配置，请重新检查。");
            setPrice(catalog);
          })
          .catch((error) => {
            if (!controller.signal.aborted) setPriceError(localizedError(error, true));
          });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setOpsError(localizedError(error, true));
      });
    return () => controller.abort();
  }, [p.slug, p.saved.id, p.saved.knowledgePackRevision, p.saved.ownerName, attempt]);

  const channels = p.draft.knowledgeSettings?.channels ?? p.draft;
  const update = (patch: Partial<Channels>) =>
    p.onChange({
      publicMode: channels.publicMode,
      groupActivation: channels.groupActivation,
      ...patch,
    });
  const ids = p.saved.knowledgeSettings?.files.map((f) => f.id) ?? p.linkedIds;
  const {assets, loading, readError} = useWorkbenchFiles(p.slug, JSON.stringify(ids));
  const statusById = new Map(assets.map(file => [file.id, file.status]));
  const processing = ids.filter(id => statusById.get(id) === "processing").length;
  const failed = ids.filter(id => !["ready", "processing"].includes(statusById.get(id) ?? "")).length;
  const missing = processing + failed;
  const delayed = assets.filter(a => ids.includes(a.id) && slowFile(a)).length;
  const checkingFiles = ids.length > 0 && (loading || !!readError);
  const answerIssue = ops ? publicationAnswerIssue(p.saved.agentBehavior, ops.readiness) : "";
  const basicOk = !answerIssue && [p.saved.ownerName, p.saved.name, p.saved.tagline].every(
    (v) => v.trim(),
  );
  const pricing = publicationPriceReadiness(
    !ops && !opsError ? "loading" : ops?.publicationPricing, price, priceError,
  );
  const faqCount = p.saved.knowledgePack.faq.length;
  const rows: {
    section: RepresentativeSetupSectionId;
    name: string;
    ok: boolean;
    waiting?: boolean;
    note: string;
  }[] = [
    {
      section: "basics",
      name: "基本信息",
      ok: basicOk,
      note: basicOk
        ? "名称与简介已填写"
        : answerIssue || "请填写创建者昵称、对外代理名称和简介。",
    },
    {
      section: "knowledge",
      name: "知识与规则",
      ok: !checkingFiles && !missing,
      waiting: ids.length > 0 && (loading || (!readError && !failed && processing > 0)),
      note:
        (ids.length && readError) ||
        (ids.length && loading
          ? "正在检查知识文件…"
          : failed
            ? `${failed} 份文件失败或不可用，请重试或移除关联。${processing ? "另有 " + processing + " 份处理中。" : ""}`
          : processing
            ? `已就绪 ${ids.length - processing}/${ids.length}，还有 ${processing} 份处理中。${delayed ? "处理时间较长，可先做其他设置。若持续未完成，请联系管理员检查解析服务。" : "完成后自动更新。"}`
            : ids.length || faqCount
              ? ids.length + " 份文件，" + faqCount + " 条常见问题，原件下载权限可单独管理"
              : "暂未添加资料，将依据基本信息提供服务。"),
    },
    {
      section: "pricing",
      name: "价格",
      waiting: pricing.waiting,
      ok: pricing.ok,
      note: pricing.note,
    },
  ];
  const skills = ops?.readiness.find((item) => item.id === "skills");
  if (p.saved.compute.enabled || skills?.complete === false)
    rows.push({
      section: "compute",
      name: "任务执行",
      waiting: !ops && !opsError,
      ok: skills?.complete === true,
      note: skills?.complete
        ? "技能与工具已通过治理检查"
        : opsError || "请检查技能绑定和执行权限。",
    });
  const version = ops?.representative.activeVersion;
  const published = ops?.publishedPreview;
  const detail = ops?.versions.find((v) => v.id === detailId);
  function closeModal() {
    setIdCopied(null);
    setDetailId(null);
    setReview(undefined);
    setModal(null);
  }
  const publicStatus = !ops
    ? opsError
      ? "读取失败"
      : "正在读取…"
    : version && !published
      ? "待核对"
      : published?.publicMode && ops.publicWebAvailable
        ? "已开放"
        : "尚未开放";
  const publicUrl =
    p.representativeBaseUrl + "/reps/" + encodeURIComponent(p.slug);
  const latestVersion = ops?.versions[0]?.versionNumber ?? 0;
  const checksPass =
    !!ops && rows.every((row) => row.ok) && !p.dirty && !p.saving;
  // Skill bindings can change independently of the saved knowledge revision.
  // The publication service checks for an unchanged version during preview.
  function publicationControls(authorizeSync: boolean, latestOwner: boolean) {
    return {
      mode: "full" as const,
      expectedRevision: p.saved.knowledgePackRevision,
      expectedOwnerName: p.saved.ownerName,
      expectedLatestVersion: latestVersion,
      expectedActiveVersion: version ?? 0,
      ...(authorizeSync && ops?.canAuthorizeKnowledgeSync ? { authorizeKnowledgeSync: true } : {}),
      ...(latestOwner ? { owner: "latest" as const } : {}),
    };
  }
  const authorizeSync = review?.controls.authorizeKnowledgeSync === true;
  const latestOwner = review?.controls.owner === "latest";
  async function submitPublication(action: "preview" | "confirm", sync = false, latest = false) {
    if (submitting.current || !checksPass || ops?.publicationRestriction !== null) return;
    const controls = publicationControls(sync, latest);
    if (action === "confirm" && (!review || JSON.stringify(controls) !== JSON.stringify(review.controls))) {
      closeModal();
      setPublishError("草稿、线上版本或检索授权已变化，请重新预览。");
      return;
    }
    submitting.current = true;
    setPublishing(true);
    setPublishError("");
    try {
      const response = await fetch("/api/dashboard/representatives/" + encodeURIComponent(p.slug) + "/versions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action, ...controls,
          ...(action === "confirm" && review ? {
            previewId: review.preview.previewId, operationId: review.operationId,
          } : {}),
        }),
      });
      // A lost confirmation response can be retried with the same operation ID.
      if (action === "confirm" && response.status >= 500) {
        setPublishError("尚未收到发布回执。请重试确认，或关闭窗口后核对发布记录。");
        return;
      }
      if (action === "preview") {
        const { review: preview } = await readPublicationResponse<{ review: PublicationReview }>(response);
        if (!preview?.previewId || preview.mode !== "full") throw new Error("未能读取发布预览，请重试。");
        setReview({ preview, controls, operationId: crypto.randomUUID() });
        setModal("confirm");
        return;
      }
      const result = await readPublicationResponse<{ version: { versionNumber: number } }>(response);
      setConfirmedVersion(result.version.versionNumber);
      setReview(undefined);
      setModal("success");
      setAttempt((n) => n + 1);
      p.onPublished();
    } catch (e) {
      if (action === "confirm" && (e instanceof TypeError || e instanceof SyntaxError)) {
        setPublishError("尚未收到发布回执。请重试确认，或关闭窗口后核对发布记录。");
        return;
      }
      setPublishError(localizedError(e, true));
      setAttempt((n) => n + 1);
      closeModal();
    } finally {
      submitting.current = false;
      setPublishing(false);
    }
  }
  const publishedPanel = version ? (
    <section className="d-publication-panel">
      <div className="d-publication-heading">
        <span className="d-publication-icon">
          {publicStatus === "已开放" ? <Globe /> : <LockKeyhole />}
        </span>
        <div>
          <h3>
            {publicStatus === "已开放"
              ? "让别人找到并使用你的对外代理"
              : "当前版本未开放公开访问"}
          </h3>
          <p>
            {publicStatus === "已开放"
              ? "已展示于对外代理广场，可通过 ID、名称、创建者昵称或描述找到。"
              : published?.publicMode
                ? "公开渠道当前不可用。"
                : "开启公开访问并重新发布后，才会开放访客页面并进入广场。"}
          </p>
        </div>
        <span className="d-badge">
          {publicStatus === "已开放" ? "已收录" : "未公开"}
        </span>
      </div>
      {publicStatus === "已开放" && (
        <div className="d-discovery-actions">
          <a className="d-button d-primary" href={publicUrl}>
            <MessagesSquare /> 测试对外代理
          </a>
          <button
            className="d-button"
            onClick={async () => {
              let ok = false;
              try {
                await navigator.clipboard.writeText(publicUrl);
                ok = true;
              } catch {}
              setCopied(ok);
              setModal("share");
            }}
          >
            <Link />
            复制分享链接
          </button>
          <a
            className="d-button d-ghost"
            href={p.representativeBaseUrl + "/plaza"}
          >
            查看对外代理广场 <ArrowUpRight />
          </a>
        </div>
      )}
    </section>
  ) : null;
  const idBadge = (
    <RepresentativeId
      slug={p.slug}
      name={published?.name ?? p.saved.name}
      result={idCopied}
      onCopy={setIdCopied}
    />
  );
  return (
    <div className="d-publication">
      {publishedPanel}
      {originalNotice && <p role="status" className="d-help">
        {opsError ? "无法核实最新的原件下载权限，请重新检查。" : !ops ? "正在核对最新的下载权限…" : originalNotice}
      </p>}
      {!!version && !!published?.originals?.length && (
        <OriginalPermissions key={p.slug + ":" + version}
          slug={p.slug} version={version} originals={published.originals} restriction={ops?.publicationRestriction}
          onRefresh={(message) => {
            setOriginalNotice(message);
            setAttempt(n => n + 1);
          }} />
      )}
      <section className="d-panel">
        <header className="d-panel-head">
          <div>
            <h3 className="d-heading-icon">
              <span className="d-icon-tile">
                <Globe />
              </span>
              发布与渠道
            </h3>
            <p>公开范围和群聊响应随草稿发布后生效。</p>
          </div>
          <span className="d-badge">发布后生效</span>
        </header>
        <div className="d-panel-body">
          {p.waitingForLinks && <p role="status">核对关联资料后才能编辑渠道设置。</p>}
          <fieldset
            disabled={p.saving || loading || p.waitingForLinks}
            className="d-basic-fieldset d-grid2"
          >
            <div>
              <h3>公开访问</h3>
              <p className="d-muted d-small">
                发布并允许公开访问后，可通过链接体验，也会自动展示在对外代理广场。
              </p>
              <label className="d-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={channels.publicMode}
                  onChange={(e) => update({ publicMode: e.target.checked })}
                />
                <span>允许公开访问</span>
              </label>
            </div>
            <label className="d-field">
              <span className="d-label">群聊触发方式</span>
              <select
                value={channels.groupActivation}
                onChange={(e) =>
                  update({
                    groupActivation: e.target
                      .value as Channels["groupActivation"],
                  })
                }
              >
                {Object.entries(groupLabels).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <span className="d-help">Telegram 群内触发后仅提示转到私聊。Matrix 目前仅支持私聊。</span>
            </label>
          </fieldset>
          <hr />
          <div className="d-between">
            <span className="d-muted d-small">公开页面</span>
            <span className="d-badge">{publicStatus}</span>
          </div>
          <p className="d-help">保存草稿不会立即改变访客可见范围。</p>
        </div>
      </section>
      <section className="d-panel">
        <header className="d-panel-head">
          <div>
            <h3 className="d-heading-icon">
              <span className="d-icon-tile">
                <CircleCheck />
              </span>
              发布检查
            </h3>
            <p>发布将更新身份、知识与规则、任务执行、人工提示及渠道设置。</p>
          </div>
          {ops && (
            <span className="d-badge">
              {version ? "当前 v" + version : "尚未发布"}
            </span>
          )}
        </header>
        <div className="d-panel-body">
          {p.dirty && (
            <WorkbenchNotice kind="warning">
              有未保存的草稿修改，请先保存，再检查和发布。
            </WorkbenchNotice>
          )}
          {rows.map((row) => (
            <div className="d-check-row" key={row.section} data-state={row.ok ? "ready" : row.waiting ? "pending" : "failed"}>
              {row.ok ? <CircleCheck /> : <CircleAlert />}
              <div>
                <strong>{row.name}</strong>
                <p role="status" className="d-muted d-small">{row.note}</p>
              </div>
              {(row.section !== "pricing" || pricing.catalog) && (
                <button
                  type="button"
                  className="d-button d-ghost"
                  disabled={p.saving}
                  onClick={() => p.onNavigate(row.section)}
                >
                  {row.ok || row.waiting ? "查看" : "去完善"}
                </button>
              )}
            </div>
          ))}
          {opsError && <WorkbenchNotice kind="error">{opsError}</WorkbenchNotice>}
          {(opsError || answerIssue || (!pricing.waiting && !pricing.ok)) && (
            <button
              className="d-button"
              onClick={() => setAttempt((n) => n + 1)}
            >
              重新检查
            </button>
          )}
          <hr />
          <div className="d-row">
            <button className="d-button" onClick={() => setModal("preview")}>
              <Eye /> 预览与测试
            </button>
            <button
              className="d-button"
              disabled={!ops}
              onClick={() => setModal("history")}
            >
              <History /> 发布记录
            </button>
            <button
              className="d-button d-primary"
              disabled={!checksPass || publishing || ops?.publicationRestriction !== null}
              onClick={() => void submitPublication("preview")}
            >
              {publishing ? "正在预览…" : "发布新版本"}
            </button>
          </div>
          <button className="d-button d-ghost" type="button" disabled={publishing}
            onClick={p.onReviewHistory}>仅发布知识与查看版本修订</button>
          <p className="d-help">
            记忆、访问与人工请求权限、打赏独立保存；套餐金额与权益通过价格版本生效。
          </p>
          {ops?.publicationRestriction && (
            <WorkbenchNotice kind="warning">{ops.publicationRestriction}</WorkbenchNotice>
          )}
          {publishError && <WorkbenchNotice kind="error">{publishError}</WorkbenchNotice>}
        </div>
      </section>
      <footer className="d-footer">
        <DraftStatus dirty={p.dirty} />
        <div className="d-row">
          <button
            className="d-button"
            disabled={!p.dirty || p.saving || loading}
            onClick={p.onSave}
          >
            {p.saving ? "正在保存…" : "保存草稿"}
          </button>
          <button
            className="d-button d-primary"
            onClick={() => setModal("preview")}
          >
            预览与测试
          </button>
        </div>
      </footer>
      {modal === "confirm" && review && (
        <Modal
          title="确认发布新版本"
          busy={publishing}
          onClose={closeModal}
          footer={
            <>
              <button
                className="d-button"
                disabled={publishing}
                onClick={closeModal}
              >
                取消
              </button>
              <button
                className="d-button d-primary"
                disabled={
                  !checksPass ||
                  publishing ||
                  ops?.publicationRestriction !== null
                }
                onClick={() => void submitPublication("confirm", authorizeSync, latestOwner)}
              >
                {publishing ? "正在发布…" : "确认发布"}
              </button>
            </>
          }
        >
          {publishError && <WorkbenchNotice kind="error">{publishError}</WorkbenchNotice>}
          <dl className="d-publication-summary">
            {[
              ["对外代理", p.saved.name],
              ["新版本", "v" + (latestVersion + 1)],
              [
                "公开访问",
                channels.publicMode
                  ? "开放访客页面，并自动展示在广场"
                  : "关闭，不在广场展示",
              ],
              ["群聊触发", groupLabels[channels.groupActivation]],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="d-help">
            {ops?.publicationRestriction || "发布后，新的对话将使用这份配置。"}
          </p>
          <PublicationDetails review={review.preview} zh isPending={publishing}
            onOwnerChange={latest => void submitPublication("preview", authorizeSync, latest)} />
          {ops?.canAuthorizeKnowledgeSync && (ids.length > 0 || faqCount > 0) && <>
            <label className="d-switch">
              <input type="checkbox" role="switch" checked={authorizeSync} disabled={publishing}
                aria-describedby="publication-knowledge-scope"
                onChange={(event) => void submitPublication("preview", event.target.checked, latestOwner)} />
              <span>为本版本开启知识检索</span>
            </label>
            <p className="d-help" id="publication-knowledge-scope">
              开启后，外部模型会为本版代理介绍、能力与接待设置、问答和关联资料建立索引，供访客问答使用，可能产生费用。也可稍后在「知识与规则」中开启。
            </p>
          </>}
        </Modal>
      )}
      {modal === "success" && (
        <Modal
          title="发布成功"
          onClose={closeModal}
          footer={
            <button className="d-button" onClick={closeModal}>
              完成
            </button>
          }
        >
          <div className="d-publication-success">
            <CircleCheck />
            <h3>{p.saved.name}</h3>
            {idBadge}
            <p>版本 v{confirmedVersion}</p>
          </div>
          {publishedPanel}
        </Modal>
      )}
      {modal === "share" && (
        <Modal
          title="分享对外代理"
          onClose={closeModal}
          footer={
            <button className="d-button d-primary" onClick={closeModal}>
              完成
            </button>
          }
        >
          <p className="d-share-intro">{published?.name} · 访客体验</p>
          {idBadge}
          <label className="d-field">
            分享链接
            <input
              readOnly
              value={publicUrl}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <p role="status">
            {copied ? "链接已复制。" : "请选中上方链接手动复制。"}
          </p>
        </Modal>
      )}
      {(modal === "preview" || p.ownerPreview) && (
        <PublicationPreview
          published={published}
          version={version}
          assets={assets} linkedIds={p.linkedIds} representativeBaseUrl={p.representativeBaseUrl} ownerPreview={p.ownerPreview} onAdoptFaq={(q,a,f)=>{closeModal();p.onAdoptFaq(q,a,f)}}
          draft={p.draft}
          dirty={p.dirty}
          catalog={pricing.catalog}
          pricingStatus={pricing.note}
          onClose={p.ownerPreview?p.onReturnToOwner:closeModal}
        />
      )}
      {modal === "history" && (
        <Modal
          title={detail ? `v${detail.versionNumber} 配置快照` : "发布记录"}
          onClose={closeModal}
          footer={
            <>
              {detail && (
                <button className="d-button" onClick={() => setDetailId(null)}>
                  返回发布记录
                </button>
              )}
              <button className="d-button" onClick={closeModal}>
                关闭
              </button>
            </>
          }
        >
          {detail?.configuration ? (
            <>
              <h3>{detail.configuration.name}</h3>
              <p>{detail.configuration.description}</p>
              <p>
                {detail.configuration.publicMode
                  ? "允许公开访问"
                  : "关闭公开访问"}{" "}
                ·{" "}
                {groupLabels[
                  detail.configuration
                    .groupActivation as keyof typeof groupLabels
                ] ?? detail.configuration.groupActivation}
              </p>
            </>
          ) : ops?.versions.length ? (
            ops.versions.map((v) => (
              <article className="d-item-row" key={v.id}>
                <Layers aria-hidden="true" />
                <div>
                  <strong>
                    v{v.versionNumber}
                    {v.active && " · 当前版本"}
                  </strong>
                  <p className="d-muted d-small">
                    {new Date(v.publishedAt).toLocaleString("zh-CN")} ·{" "}
                    {v.configuration?.name ?? v.changeSummary}
                  </p>
                </div>
                {v.configuration && (
                  <button
                    className="d-button d-ghost"
                    onClick={() => setDetailId(v.id)}
                  >
                    查看配置
                  </button>
                )}
              </article>
            ))
          ) : (
            <p className="d-empty">
              尚无发布记录。通过发布检查后，可发布首个版本。
            </p>
          )}
        </Modal>
      )}
    </div>
  );
}
