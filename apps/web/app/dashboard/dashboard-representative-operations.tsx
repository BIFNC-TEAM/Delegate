"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useLayoutEffect, useMemo, useState, useTransition } from "react";

import type {
  previewRepresentativeVersion,
  previewRepresentativeRestore,
  listRepresentativeRevisions,
  RepresentativeDirectoryItem,
  RepresentativeOperationsSnapshot,
} from "@delegate/web-data";
import { buildLocalizedHref, type Locale } from "@delegate/web-ui";

import { InstructionTrial } from "./workspace-trial";
import { DashboardRepresentativeDirectory } from "./dashboard-representative-directory";
import {
  DashboardRepresentativeSetup,
  type RepresentativeSetupSectionId,
} from "./dashboard-representative-setup";
import {
  commitRepresentativeSectionNavigation,
  planRepresentativeSectionNavigation,
  type RepresentativeSection,
} from "./representative-section-navigation";
import { formatVersionDateTime } from "./dashboard-time";
import { createPublicationReader, currentPublicationError, needsPublicationRefresh, type PublicationError } from "./representative-publication-refresh";

type RevisionResult = Awaited<ReturnType<typeof listRepresentativeRevisions>>[number];
type Revision = Omit<RevisionResult, "createdAt"> & { createdAt: string };
const revisionSources = {
  full: ["完整发布", "Full release"],
  knowledge: ["仅发布知识", "Knowledge only"],
  personal: ["本代表工作指令", "Representative instructions"],
  shared: ["Owner 共同指令", "Shared Owner instructions"],
  patch: ["本代表的技能补充设置", "Representative skill additions"],
  sharedPatch: ["Owner 共同技能补充", "Shared Owner skill addition"],
} satisfies Record<NonNullable<Revision["source"]>, [string, string]>;
type RestoreReview = Awaited<ReturnType<typeof previewRepresentativeRestore>> & { operationId: string };
type History = { slug: string; versionId: string; revisions: Revision[]; review?: RestoreReview };
type Review = Awaited<ReturnType<typeof previewRepresentativeVersion>> & { operationId: string; slug: string };

function capacityMessage(zh: boolean, source?: string) {
  const prefix = source ? source + " · " : "";
  return prefix + (zh
    ? "指令、技能正文和必读资料合计超出模型容量。请精简指令或选择其他配置后重新预览。"
    : "Instructions, skill content and required resources exceed model capacity. Shorten instructions or choose another configuration and preview again.");
}

export function DashboardRepresentativeOperations({
  accountLabel,
  activeSlug,
  initialSnapshot,
  locale,
  representativeBaseUrl,
  representatives,
}: {
  accountLabel: string;
  activeSlug: string;
  initialSnapshot: RepresentativeOperationsSnapshot | null;
  locale: Locale;
  representativeBaseUrl: string;
  representatives: RepresentativeDirectoryItem[];
}) {
  const zh = locale === "zh";
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [releaseEpoch, setReleaseEpoch] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [history, setHistory] = useState<History>();
  const [review, setReview] = useState<Review>();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<PublicationError | null>(null);
  const reader = useMemo(() => createPublicationReader(activeSlug, next => {
    setSnapshot(next);
    setUnverified(false);
    setError(previous => currentPublicationError(previous, next));
  }, setRefreshFailed), [activeSlug]);
  const [isPending, startTransition] = useTransition();
  const completed = snapshot?.readiness.filter((item) => item.complete).length ?? 0;
  const readyToPublish = Boolean(snapshot && completed === snapshot.readiness.length);
  const requestedSection = parseRepresentativeSection(searchParams.get("repSection"));
  const activeSection: RepresentativeSection = snapshot
    ? requestedSection
    : "directory";
  const requestedSetupSection = parseSetupSection(searchParams.get("setupSection"));
  const waiting = snapshot?.representative.slug === activeSlug && needsPublicationRefresh(snapshot, unverified);

  useLayoutEffect(() => {
    setSnapshot(initialSnapshot);
    setRefreshFailed(false);
    setUnverified(false);
    setHistory(undefined);
    setReview(undefined);
    setMessage(null);
    setError(null);
    return reader.cancel;
  }, [reader, initialSnapshot]);

  useLayoutEffect(() => {
    if (activeSection !== "operations" || review || history || isPending) return;
    return waiting ? reader.watch() : reader.cancel;
  }, [activeSection, review, history, isPending, waiting, reader, initialSnapshot]);

  function navigateSection(
    section: RepresentativeSection,
    setupSection?: RepresentativeSetupSectionId,
  ) {
    const navigation = planRepresentativeSectionNavigation({
      activeSection,
      activeSetupSection: requestedSetupSection,
      activeSlug,
      currentSearch: searchParams.toString(),
      locale,
      pathname,
      representativeSlugs: representatives.map((representative) => representative.slug),
      section,
      setupSection,
    });

    commitRepresentativeSectionNavigation(window.history, navigation);
  }

  function refreshOperations(released: boolean) {
    if (released) {
      setReleaseEpoch(epoch => epoch + 1);
      setUnverified(true);
    }
    return reader.refresh();
  }

  const fileStates = zh
    ? { unselected: "未选用", off: "已选用，文件关闭", on: "已启用", empty: "已启用，内容为空" }
    : { unselected: "Not selected", off: "Selected, file off", on: "On", empty: "On, empty" };
  const knowledgeSummary = "Public knowledge update.";
  function publishVersion(mode: Review["mode"], confirmation?: Review, latestOwner = false) {
    if (unverified || (confirmation && confirmation.slug !== activeSlug)) return;
    reader.cancel();
    if (!confirmation) setReview(undefined);
    setHistory(undefined);
    if (!snapshot) return;
    setMessage(null);
    setError(null);
    if (snapshot.representative.id.startsWith("demo-")) {
      const next = (snapshot.representative.activeVersion || 0) + 1;
      setSnapshot({
        ...snapshot,
        representative: { ...snapshot.representative, lifecycleState: "published", activeVersion: next },
        versions: [
          {
            id: `version-${next}`,
            versionNumber: next,
            changeSummary: zh ? "从当前配置发布。" : "Published from current configuration.",
            publishedBy: "Neo",
            publishedAt: new Date().toISOString(),
            active: true,
          },
          ...snapshot.versions.map((version) => ({ ...version, active: false })),
        ],
      });
      setMessage(zh ? `已发布 v${next}。` : `Published v${next}.`);
      return;
    }

    startTransition(async () => {
      try {
        const response = await fetch(`/api/dashboard/representatives/${encodeURIComponent(activeSlug)}/versions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode, changeSummary: mode === "full" ? "Published from dashboard readiness review." : knowledgeSummary,
            ...(latestOwner || confirmation?.latestOwner ? { owner: "latest" } : {}),
            ...(confirmation ? { action: "confirm", previewId: confirmation.previewId, operationId: confirmation.operationId }
              : { action: "preview" }) }),
        });
        const payload = (await response.json()) as { error?: string; code?: string; source?: string; version?: { versionNumber: number }; review?: Review };
        if (!response.ok && response.status < 500) setReview(undefined);
        if (payload.code === "WORKSPACE_NO_RELEASE_CHANGE") throw new Error(zh
          ? "没有需要发布的新版本。仅修改指令或技能补充时，请在高级配置中选择“保存并生效”。"
          : "No versioned changes. Apply instructions or skill additions from advanced settings.");
        if (payload.code === "knowledge_unchanged") throw new Error(zh
          ? "公开问答、资料与文件没有变化。其他配置请使用完整发布。"
          : "No public knowledge changes. Use a full release for other settings.");
        if (payload.code === "full_release_required") throw new Error(zh
          ? "身份摘要需要完整发布。请预览完整发布并核对其他待发布变更。"
          : "The identity summary requires a full release. Review all pending changes first.");
        if (payload.code === "knowledge_not_ready") {
          setError({ code: payload.code, message: zh ? "资料尚未就绪，请在发布检查中查看文件。" : "Check the files listed under publish readiness." });
          setUnverified(true);
          await refreshOperations(false);
          return;
        }
        if (payload.code === "answer_policy_unsupported") {
          await refreshOperations(false);
          throw new Error(zh
            ? "当前回答规则不支持发布。请在“身份与表达”中调整回答规则并重新预览完整发布。"
            : "This answer policy cannot be published. Update it in Identity & voice and review a full release.");
        }
        if (payload.code === "WORKSPACE_CONFLICT") throw new Error(zh
          ? "配置或在线版本已变化，请核对已保存的草稿后重新预览。"
          : "The draft or release changed. Review it again.");
        if (zh && payload.code === "WORKSPACE_SETUP_INCOMPLETE") throw new Error("请先完成并保存基础配置。");
        if (payload.code === "skill_delivery_budget_exceeded") throw new Error(capacityMessage(zh, payload.source));
        if (zh && payload.code === "skill_verification_unavailable") throw new Error("暂时无法确认技能版本的信任状态，请检查技能来源后再发布。");
        if (!response.ok) throw new Error(payload.error || "Failed to publish representative.");
        if (!confirmation) {
          if (!payload.review?.previewId || payload.review.mode !== mode) throw new Error(zh ? "请重新预览。" : "Review again.");
          setReview({ ...payload.review, slug: activeSlug, operationId: crypto.randomUUID() });
          return;
        }
        setReview(undefined);
        setMessage(zh ? `已发布 v${payload.version?.versionNumber}。` : `Published v${payload.version?.versionNumber}.`);
        await refreshOperations(true);
      } catch (nextError) {
        setError({ message: nextError instanceof Error ? nextError.message : "Failed to publish representative." });
      }
    });
  }

  function activateVersion(versionId: string, snapshotId?: string, confirm?: RestoreReview) {
    if (unverified) return;
    reader.cancel();
    setReview(undefined);
    if (!snapshot) return;
    setMessage(null);
    setError(null);
    if (snapshot.representative.id.startsWith("demo-")) {
      const selected = snapshot.versions.find((version) => version.id === versionId);
      if (!selected) return;
      setSnapshot({
        ...snapshot,
        representative: { ...snapshot.representative, activeVersion: selected.versionNumber },
        versions: snapshot.versions.map((version) => ({ ...version, active: version.id === versionId })),
      });
      setMessage(zh ? `已重新激活 v${selected.versionNumber}。` : `Reactivated v${selected.versionNumber}.`);
      return;
    }

    const slug = activeSlug;
    const base = `/api/dashboard/representatives/${encodeURIComponent(slug)}/versions`;
    const endpoint = `${base}/${encodeURIComponent(versionId)}/activate`;
    const send = async (body: object) => {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), cache: "no-store" });
      const data = await response.json();
      if (!response.ok) {
        if (response.status < 500) setHistory(current => current && { slug, versionId, revisions: current.revisions });
        if (data.code === "skill_delivery_budget_exceeded") throw new Error(capacityMessage(zh, data.source));
        if (data.code === "capability") throw new Error(zh ? "恢复会放宽现有限制。请核对权限后重新发布。" : "Review and republish to increase access.");
        if (data.code === "asset") throw new Error(zh ? "该版本引用的资料已变更或撤销。请核对资料。" : "A referenced asset changed or was withdrawn.");
        if (data.code === "skill") throw new Error((zh ? "无法使用该版本的技能 · " : "Unavailable skill · ") + data.item);
        throw new Error(zh ? "无法恢复。请刷新预览，检查资料、技能授权和当前能力限制。" : data.error);
      }
      return data;
    };
    startTransition(async () => {
      try {
        if (!confirm) {
          const revisions: Revision[] = history?.slug === slug && history.versionId === versionId && snapshotId
            ? history.revisions : (await send({ action: "list" })).revisions;
          setHistory({ slug, versionId, revisions });
          const { review } = await send({ action: "preview", snapshotId });
          if (!review?.previewId || review.id !== versionId || (snapshotId && review.snapshotId !== snapshotId))
            throw new Error(zh ? "请重新预览。" : "Review again.");
          setHistory({ slug, versionId, revisions, review: { ...review, operationId: crypto.randomUUID() } });
          return;
        }
        if (history?.slug !== slug || history.versionId !== versionId || history.review !== confirm) return;
        const { version } = await send({ action: "confirm", snapshotId: confirm.snapshotId,
          previewId: confirm.previewId, operationId: confirm.operationId });
        if (version?.snapshotId !== confirm.snapshotId) throw new Error(zh ? "请核对恢复结果。" : "Check the result.");
        setHistory(undefined);
        setMessage(zh ? `已恢复 v${version.versionNumber} · ${version.snapshotId}，草稿保留。`
          : `Restored v${version.versionNumber} · ${version.snapshotId}. Drafts preserved.`);
        // A replay may refer to a version that is no longer live.
        await refreshOperations(true);
      } catch (e) {
        setError({ message: e instanceof Error ? e.message : "Failed to restore." });
      }
    });
  }

  const sectionNavigation = (
    <nav aria-label={zh ? "对外代理模块" : "Digital representative workspace"} className="representative-section-tabs">
      <button className={activeSection === "directory" ? "is-active" : undefined} onClick={() => navigateSection("directory")} type="button">
        {zh ? "代表列表与创建" : "Directory & create"}
      </button>
      <button className={activeSection === "setup" ? "is-active" : undefined} disabled={!snapshot} onClick={() => navigateSection("setup")} type="button">
        {zh ? "代表配置" : "Configuration"}
      </button>
      <button className={activeSection === "operations" ? "is-active" : undefined} disabled={!snapshot} onClick={() => navigateSection("operations")} type="button">
        {zh ? "发布与运行" : "Publish & operate"}
      </button>
    </nav>
  );

  return (
    <>
      {activeSection === "directory" ? (
        <RepresentativeWorkspaceHeader
          actionLabel={zh ? "配置当前代表" : "Configure active representative"}
          canAct={Boolean(snapshot)}
          onAction={() => navigateSection("setup")}
          summary={zh ? "创建多个对外代理，并为每个代表维护独立的身份、知识、价格与发布版本。" : "Create multiple representatives with independent identity, knowledge, pricing, and release history."}
          title={zh ? "管理工作区里的全部对外代理。" : "Manage every representative in this workspace."}
        />
      ) : activeSection === "setup" && snapshot ? (
        <RepresentativeWorkspaceHeader
          actionLabel={zh ? "查看发布检查" : "Review publish readiness"}
          canAct
          onAction={() => navigateSection("operations")}
          summary={zh ? "身份、知识等配置先保存在工作草稿中；记忆页单独保存的实时策略立即生效，无需发布代表版本。" : "Identity, knowledge, and other versioned edits stay in the working draft. Runtime policy saved on the Memory page applies immediately without publishing a representative version."}
          title={zh ? `配置 ${snapshot.representative.displayName}` : `Configure ${snapshot.representative.displayName}`}
        />
      ) : snapshot ? (
        <header className="dashboard-v2-page-header representative-ops-header">
          <div>
            <p>DIGITAL REPRESENTATIVES / 02</p>
            <h1>{zh ? "从配置、边界到版本，发布一个完整的对外代理。" : "Publish a complete representative from configuration to boundaries and versions."}</h1>
            <span>{zh ? "当前页面以发布就绪度为主线，知识、渠道、人工接管和版本状态在同一处检查。" : "Use readiness as the operating spine across knowledge, channels, handoff, and versions."}</span>
          </div>
          <div className="dashboard-v2-page-actions">
            <button className="dashboard-v2-button-secondary" onClick={() => navigateSection("setup")} type="button">
              {zh ? "编辑配置" : "Edit configuration"}
            </button>
            {snapshot.representative.activeVersion ? (
              <a
                className="dashboard-v2-button-secondary"
                href={buildLocalizedHref(`${representativeBaseUrl}/reps/${activeSlug}`, locale)}
              >
                {zh ? "测试已发布版本" : "Test published version"}
              </a>
            ) : (
              <button className="dashboard-v2-button-secondary" disabled type="button">
                {zh ? "发布后可测试" : "Publish before testing"}
              </button>
            )}
            <button className="dashboard-v2-button-primary" disabled={!readyToPublish || isPending || unverified} onClick={() => publishVersion("full")} type="button">{isPending ? (zh ? "发布中…" : "Publishing…") : (zh ? "预览完整发布" : "Review publication")}</button>
            {!!snapshot.representative.activeVersion && !snapshot.representative.id.startsWith("demo-") &&
              <button className="dashboard-v2-button-secondary" disabled={isPending || unverified} type="button" onClick={() => publishVersion("knowledge")}>
                {zh ? "只发布公开知识" : "Review knowledge update"}
              </button>}
          </div>
        </header>
      ) : null}

      {review && review.slug === activeSlug && <section className="workspace-editor representative-config-form publication-review">
        <h3>{review.mode === "knowledge" ? zh ? "仅更新公开知识" : "Update public knowledge only" : zh ? "确认完整发布" : "Review full publication"}</h3>
        <p>{review.mode === "knowledge" ? zh ? "保留线上指令、技能、补充和权限。其他草稿不生效。" : "Keep live instructions, skills, additions and permissions."
          : zh ? "将采用以下指令、技能和已保存的发布配置。试用可选。" : "Publish saved settings with these instructions and skills. Trials are optional."}</p>
        {review.access && <p>{zh ? "发布后" : "After publication"} · Web {review.access.publicMode ? zh ? "公开" : "public" : zh ? "关闭" : "private"}
          {" · "}{zh ? "计算" : "Compute"} {review.access.compute ? zh ? "启用" : "enabled" : zh ? "关闭" : "disabled"}</p>}
        <p>{zh ? "同一设置优先采用代表的要求，同层中已选技能的补充优先。" :
          "Representative instructions take priority. Within a level, selected skill additions take priority."}</p>
        <p>Owner · {fileStates[review.files.owner]}　{zh ? "本代表" : "Representative"} · {fileStates[review.files.representative]}</p>
        {(review.newerOwner || review.latestOwner) && <p>
          {review.latestOwner ? zh ? "本次采用最新 Owner 文件。" : "Using the latest Owner file."
            : zh ? "本次沿用已确认的 Owner 文件。另有新版。" : "Using the confirmed Owner file. A newer draft is available."}
          <button type="button" className="button-secondary" disabled={isPending}
            onClick={() => publishVersion("full", undefined, !review.latestOwner)}>
            {review.latestOwner ? zh ? "改回已确认版" : "Review confirmed file"
              : zh ? "改用最新文件并重新预览" : "Review with latest file"}
          </button>
        </p>}
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{review.text || (zh ? "没有生效的指令正文" : "No active instruction text")}</pre>
        {review.skills.map(skill => <div key={skill.slug}><strong>{skill.slug} · {skill.version}</strong>
          {skill.selection && <p>{zh ? "技能补充" : "Skill additions"} · {(["owner", "representative"] as const).map(scope => {
            const name = scope === "owner" ? "Owner" : zh ? "本代表" : "Representative";
            const state = !skill.selection?.[scope] ? "unselected" : skill.additions.some(a => a.scope === scope) ? "on" : "empty";
            return name + " " + fileStates[state];
          }).join(" · ")}</p>}
          {skill.comparison && <>
            <p>{zh ? "上次采用" : "Previously adopted"} · v{skill.comparison.number} · {skill.comparison.version}</p>
            {skill.comparison.layers.map(layer => <p key={layer.scope} style={{ whiteSpace: "pre-wrap" }}>
              {layer.scope === "owner" ? "Owner" : zh ? "本代表" : "Representative"} · {layer.text}</p>)}
            <p>{zh ? "本次发布" : "This release"} · {skill.version}</p>
            {!skill.additions.length && <p>{zh ? "无补充正文" : "No additions"}</p>}
          </>}
          {skill.additions.map(layer => <p key={layer.scope} style={{ whiteSpace: "pre-wrap" }}>
            {layer.scope === "owner" ? "Owner" : zh ? "本代表" : "Representative"} · {layer.text}</p>)}</div>)}
        {review.skipped.map((item, i) => <p key={i}>{zh ? "未加入" : "Skipped"} · {item.displayName} · {item.reason}</p>)}
        <p>{zh ? "对外署名" : "Public byline"} · {review.signature}</p>
        <details open>
          <summary>{zh ? "公开身份、问答与资料变更" : "Public identity and knowledge changes"}</summary>
          {review.before && <KnowledgeReview data={review.before} other={review.after} current label={zh ? "目前线上" : "Current"} zh={zh} />}
          <KnowledgeReview data={review.after} other={review.before} label={zh ? "发布后" : "After publication"} zh={zh} />
        </details>
        {review.mode === "knowledge" && <InstructionTrial key={review.previewId} zh={zh}
          url={`/api/dashboard/representatives/` + encodeURIComponent(activeSlug) + "/workspace"}
          previewId={review.previewId} changeSummary={knowledgeSummary} />}
        <div className="workspace-row">
          <button className="button-primary" type="button" disabled={isPending} onClick={() => publishVersion(review.mode, review)}>
            {zh ? "确认发布" : "Confirm publication"}
          </button>
          <button className="button-secondary" type="button" disabled={isPending} onClick={() => setReview(undefined)}>
            {zh ? "取消" : "Cancel"}</button>
        </div>
      </section>}
      {sectionNavigation}

      <div className="representative-section-panel" hidden={activeSection !== "directory"}>
        <DashboardRepresentativeDirectory
          activeSlug={activeSlug}
          initialOwnerName={accountLabel}
          initialRepresentatives={representatives}
          locale={locale}
          representativeBaseUrl={representativeBaseUrl}
        />
      </div>

      {snapshot ? (
        <>
          <div className="representative-section-panel" hidden={activeSection !== "setup"}>
            <DashboardRepresentativeSetup
              releaseEpoch={releaseEpoch}
              onSaved={() => {
                setReview(undefined);
                setHistory(undefined);
                void refreshOperations(false);
              }}
              initialSection={requestedSetupSection}
              locale={locale}
              representativeSlug={activeSlug}
            />
          </div>

          <div className="representative-section-panel" hidden={activeSection !== "operations"}>
            {message ? <div className="representative-ops-banner is-success">{message}</div> : null}
            {error ? <div className="representative-ops-banner is-error">{error.message}</div> : null}
            {refreshFailed && !error && <div className="representative-ops-banner is-error" role="status">
              {zh ? "暂时无法读取发布状态，已保留上次结果。可手动刷新。" : "Unable to update release status. Showing the last result. You can refresh manually."}
            </div>}

            <section className="representative-hero-card">
              <div className="representative-hero-identity">
                <span>{snapshot.representative.displayName.slice(0, 1).toUpperCase()}</span>
                <div><small>{snapshot.representative.slug}</small><h2>{snapshot.representative.displayName}</h2><p>{snapshot.representative.roleSummary}</p></div>
              </div>
              <div className="representative-hero-status">
                <span className={`is-${snapshot.representative.lifecycleState}`}>{formatLifecycle(snapshot.representative.lifecycleState, locale)}</span>
                <strong>v{snapshot.representative.activeVersion || "—"}</strong>
                <small>{zh ? "当前发布版本" : "Active version"}</small>
              </div>
            </section>

            <section className="dashboard-v2-metric-grid">
              <RepresentativeMetric detail={zh ? "当前代表" : "Current representative"} label={zh ? "历史会话" : "Conversations"} value={snapshot.metrics.conversations} tone="teal" />
              <RepresentativeMetric detail={zh ? "当前代表" : "Current representative"} label={zh ? "知识资产" : "Knowledge assets"} value={snapshot.metrics.knowledgeAssets} />
              <RepresentativeMetric detail={zh ? "当前代表" : "Current representative"} label={zh ? "启用技能" : "Enabled skills"} value={snapshot.metrics.enabledSkills} tone="indigo" />
              <RepresentativeMetric detail={zh ? "当前代表" : "Current representative"} label={zh ? "待人工接手" : "Open handoffs"} value={snapshot.metrics.openHandoffs} tone="warning" />
            </section>

            <div className="representative-ops-grid">
              <section className="dashboard-v2-panel representative-readiness-panel">
                <header><div><p>{zh ? "发布检查" : "Publish readiness"}</p><h2>{completed} / {snapshot.readiness.length} {zh ? "项已完成" : "complete"}</h2></div><span className={readyToPublish && !unverified ? "is-ready" : undefined}>{unverified ? (zh ? "待核对发布状态" : "Checking release status") : readyToPublish ? (zh ? "可以发布" : "Ready") : (zh ? "需要补全" : "Needs work")}</span></header>
                {!unverified && snapshot.publicIndex && <PublicIndexStatus index={snapshot.publicIndex} zh={zh} />}
                <button type="button" className="dashboard-v2-button-secondary" disabled={isPending} onClick={() => void refreshOperations(false)}>
                  {zh ? "刷新发布状态" : "Refresh release status"}
                </button>
                <div className="representative-readiness-list">
                  {snapshot.readiness.map((item, index) => (
                    <article className={item.complete ? "is-complete" : undefined} key={item.id}>
                      <span>{item.complete ? "✓" : String(index + 1).padStart(2, "0")}</span>
                      <div><strong>{localizeReadiness(item.label, locale)}</strong><small>{item.id === "knowledge" && snapshot.knowledgeBlockers?.length
                        ? snapshot.knowledgeBlockers.map(({ title, version, reason }, position) => {
                            const status = zh
                              ? { restricted: "未授权", archived: "已归档", processing: "处理中", failed: "处理失败", pending: "待审核", rejected: "审核未通过", invalid: "缺少有效正文，请重新处理" }
                              : { restricted: "Restricted", archived: "Archived", processing: "Processing", failed: "Processing failed", pending: "Pending approval", rejected: "Rejected", invalid: "Invalid content, reprocess this file" };
                            return <span className="knowledge-blocker" key={position}>
                              <b>{status[reason]}</b> · {title}{version != null && ` · v${version}`}
                            </span>;
                          })
                        : localizeReadinessDetail(item.id, item.detail, item.complete, locale)}</small></div>
                      {item.id === "channel" ? (
                        <a href={buildChannelsHref(activeSlug, locale)}>
                          {zh ? "管理" : "Manage"} →
                        </a>
                      ) : (
                        <button onClick={() => navigateSection("setup", readinessSetupSection[item.id] ?? "basics")} type="button">{zh ? "查看" : "Review"} →</button>
                      )}
                    </article>
                  ))}
                </div>
              </section>

              <aside className="representative-ops-stack">
                <section className="dashboard-v2-panel">
                  <header>
                    <div><p>{zh ? "渠道" : "Channels"}</p><h2>{zh ? "发布与连接状态" : "Publishing and connection"}</h2></div>
                    <div className="dashboard-v2-panel-action">
                      <a href={buildChannelsHref(activeSlug, locale)}>
                        {zh ? "前往发布渠道" : "Open channels"} →
                      </a>
                    </div>
                  </header>
                  <p className="dashboard-v2-panel-description">
                    {zh
                      ? "这里显示当前代表的渠道摘要；连接、暂停和健康检查在发布渠道统一管理。每个对外代理可选择独立 Telegram Bot，也可复用工作区内同一个 Bot。"
                      : "This is the current representative's channel summary. Manage connections, pauses, and health checks in Channels. Each representative can use its own Telegram Bot or reuse one Bot in the workspace."}
                  </p>
                  <div className="representative-channel-list">
                    {snapshot.channels.length ? snapshot.channels.map((channel) => (
                      <article key={channel.kind}><span className={`is-${channel.kind}`}>{channel.kind.slice(0, 1).toUpperCase()}</span><div><strong>{channel.kind}</strong><small>{channel.externalUserId || (zh ? "尚未分配身份" : "No identity assigned")}</small></div><em className={`is-${channel.status}`}>{channel.status}</em></article>
                    )) : <p className="representative-empty-copy">{zh ? "公开网页启用后会自动显示 Web 渠道。" : "Web appears automatically when public mode is enabled."}</p>}
                  </div>
                </section>
                <section className="dashboard-v2-panel">
                  <header><div><p>{zh ? "配置入口" : "Configuration"}</p><h2>{zh ? "继续完善代表" : "Continue setup"}</h2></div></header>
                  <div className="representative-config-links">
                    {configurationLinks(locale).map((item, index) => <button key={item.label} onClick={() => navigateSection("setup", item.section)} type="button"><span>{String(index + 1).padStart(2, "0")}</span><strong>{item.label}</strong><b>→</b></button>)}
                  </div>
                </section>
              </aside>
            </div>

            <section className="dashboard-v2-panel representative-version-panel">
              <header><div><p>{zh ? "版本历史" : "Version history"}</p><h2>{zh ? "每次发布都可追踪、可回滚" : "Every release is traceable and reversible"}</h2></div></header>
              <div className="representative-version-list">
                {snapshot.versions.length ? snapshot.versions.map(version => {
                  const selected = history?.slug === activeSlug && history.versionId === version.id ? history : null;
                  const restore = selected?.review;
                  const demo = snapshot.representative.id.startsWith("demo-");
                  return <div key={version.id}>
                    <article className={version.active ? "is-active" : undefined}>
                      <span>v{version.versionNumber}</span>
                      <div>
                        <strong>{version.changeSummary || (zh ? "未填写变更摘要" : "No change summary")}</strong>
                        <small>{formatVersionDateTime(version.publishedAt, locale, snapshot.representative.timeZone)} · {version.publishedBy || "Owner"}</small>
                        {version.active && <small>{zh ? "当前版本" : "Active"} · {zh ? "知识同步" : "Knowledge sync"} · {version.syncStatus ?? "—"}</small>}
                        {version.currentSnapshotId && <small style={{ overflowWrap: "anywhere" }}>
                          {version.currentSnapshotId === version.publishedSnapshotId ? zh ? "发布原件" : "Original" : zh ? "后续修订" : "Revision"}
                          {" · "}{version.currentSnapshotId}
                        </small>}
                      </div>
                      {(!demo || !version.active) && <button disabled={isPending || unverified} onClick={() => activateVersion(version.id)} type="button">
                        {demo ? zh ? "重新激活" : "Reactivate" : zh ? "查看修订" : "Review history"}
                      </button>}
                    </article>
                    {selected && <section className="representative-config-form" aria-label={zh ? "恢复预览" : "Review restore"}>
                      <div className="workspace-row">
                        {selected.revisions.map((r, i) => <button key={r.id} disabled={isPending} type="button"
                          className={restore?.snapshotId === r.id ? "button-primary" : "button-secondary"}
                          aria-pressed={restore?.snapshotId === r.id} onClick={() => activateVersion(version.id, r.id)}>
                          {r.published ? zh ? "发布时" : "Original" : zh ? `修订 ${i + 1}` : `Revision ${i + 1}`}
                          {" · "}{r.source ? revisionSources[r.source][zh ? 0 : 1] : zh ? "来源未记录" : "Source unavailable"}
                          {r.selectionChanged && (zh ? " · 后续更改过来源选择，执行内容未变" : " · Source choices changed without changing execution")}
                          {zh ? ` · ${r.runs} 次生成 · ${r.files} 个文件任务` : ` · ${r.runs} runs · ${r.files} file tasks`}
                          {r.current && (zh ? " · 本版当前" : " · Current for version")} · {formatVersionDateTime(r.createdAt, locale, snapshot.representative.timeZone)}
                        </button>)}
                      </div>
                      {restore && <>
                        <p>{zh ? "仅影响本代表。保留未发布草稿和已排队任务。" : "Only this representative changes. Drafts and queued work stay intact."}</p>
                        <p>{restore.change === "version" ? zh ? "切换正式版本并同步知识" : "Switch release and sync knowledge"
                          : restore.change === "runtime" ? zh ? "切换本版指令和技能补充" : "Change instructions and skill additions"
                          : restore.change === "basis" ? zh ? "只还原已确认的来源选择" : "Restore source choices only"
                          : zh ? "已是当前配置" : "Already current"} · {restore.snapshotId}</p>
                        {restore.selection && <p>Owner AGENTS.md · {restore.selection.owner ? zh ? "已选择" : "Selected" : zh ? "未选择" : "Off"}
                          {" · "}{zh ? "本代表" : "Representative"} AGENTS.md · {restore.selection.representative ? zh ? "已选择" : "Selected" : zh ? "未选择" : "Off"}</p>}
                        {restore.inheritance.map((ref, i) => <p key={i}>{ref.path.join(" → ")} · {zh ? "继承自" : "Inherited from"} {ref.source}</p>)}
                        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{restore.text ?? (zh ? "旧版配置" : "Legacy settings")}</pre>
                        {restore.patches.map(p => <div key={p.slug}>
                          <strong>{p.slug} · {p.version}</strong>
                          <p>Owner · {p.useOwner ? zh ? "已选择" : "Selected" : zh ? "未选择" : "Off"}
                            {" · "}{zh ? "本代表" : "Representative"} · {p.useLocal ? zh ? "已选择" : "Selected" : zh ? "未选择" : "Off"}</p>
                          {p.layers.map(l => <p key={l.scope} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                            {l.scope === "owner" ? "Owner" : zh ? "本代表" : "Representative"} · {l.text}</p>)}
                        </div>)}
                        {restore.change !== "none" && <button className="button-primary" type="button" disabled={isPending}
                          onClick={() => activateVersion(version.id, restore.snapshotId, restore)}>{zh ? "确认恢复" : "Confirm restore"}</button>}
                      </>}
                      <button className="button-secondary" type="button" disabled={isPending} onClick={() => setHistory(undefined)}>{zh ? "关闭" : "Close"}</button>
                    </section>}
                  </div>;
                }) : <p className="representative-empty-copy">{zh ? "尚未发布版本。完成检查后发布第一个版本。" : "No published versions yet. Complete readiness and publish v1."}</p>}
              </div>
            </section>
          </div>
        </>
      ) : null}
    </>
  );
}

const readinessSetupSection: Record<string, RepresentativeSetupSectionId> = {
  identity: "basics",
  answer_policy: "basics",
  knowledge: "knowledge",
  handoff: "pricing",
  pricing: "pricing",
  skills: "compute",
};

function parseRepresentativeSection(value: string | null): RepresentativeSection {
  return value === "directory" || value === "setup" || value === "operations"
    ? value
    : "operations";
}

function parseSetupSection(value: string | null): RepresentativeSetupSectionId {
  if (value === "contract") return "pricing";
  return value === "pricing" || value === "knowledge" || value === "compute" || value === "memory"
    ? value
    : "basics";
}

function configurationLinks(locale: Locale): Array<{ label: string; section: RepresentativeSetupSectionId }> {
  const zh = locale === "zh";
  return [
    { label: zh ? "身份与表达" : "Identity & voice", section: "basics" },
    { label: zh ? "知识" : "Knowledge", section: "knowledge" },
    { label: zh ? "记忆" : "Memory", section: "memory" },
    { label: zh ? "技能与工具" : "Skills & tools", section: "compute" },
    { label: zh ? "价格、权益与人工接管" : "Pricing, entitlements & handoff", section: "pricing" },
  ];
}

function RepresentativeWorkspaceHeader({
  actionLabel,
  canAct,
  onAction,
  summary,
  title,
}: {
  actionLabel: string;
  canAct: boolean;
  onAction: () => void;
  summary: string;
  title: string;
}) {
  return (
    <header className="dashboard-v2-page-header representative-ops-header">
      <div>
        <p>DIGITAL REPRESENTATIVES / 02</p>
        <h1>{title}</h1>
        <span>{summary}</span>
      </div>
      <div className="dashboard-v2-page-actions">
        <button className="dashboard-v2-button-primary" disabled={!canAct} onClick={onAction} type="button">
          {actionLabel}
        </button>
      </div>
    </header>
  );
}

function RepresentativeMetric({ detail, label, value, tone = "neutral" }: { detail: string; label: string; value: number; tone?: "neutral" | "teal" | "warning" | "indigo" }) {
  return <article className={`dashboard-v2-metric-card is-${tone}`}><div><span>{label}</span><i /></div><strong>{String(value).padStart(2, "0")}</strong><p>{detail}</p></article>;
}

function formatLifecycle(value: string, locale: Locale) {
  const labels: Record<string, [string, string]> = { draft: ["草稿", "Draft"], configuring: ["配置中", "Configuring"], ready: ["待发布", "Ready"], published: ["已发布", "Published"], paused: ["已暂停", "Paused"], archived: ["已归档", "Archived"] };
  const label = labels[value] || [value, value];
  return locale === "zh" ? label[0] : label[1];
}

function localizeReadiness(value: string, locale: Locale) {
  if (locale === "en") return value;
  if (value === "Answer policy") return "回答规则";
  const labels: Record<string, string> = { "Identity and role": "身份与角色", "Knowledge scope": "知识范围", "Human handoff": "人工接管", "Pricing and free scope": "价格与免费范围", "Skills and tools": "技能与工具", "Published channel": "发布渠道" };
  return labels[value] || value;
}

function localizeReadinessDetail(id: string, fallback: string, complete: boolean, locale: Locale) {
  if (locale === "en") return fallback;
  if (id === "answer_policy") return complete
    ? "当前版本支持这组回答规则。"
    : "请在“身份与表达”中将回答范围设为“允许通用问答和公开查询”。专业知识依据可选“先查授权资料”或“通用解释可直答”。";
  const labels: Record<string, string> = { identity: "名称、角色说明与表达语气已配置。", knowledge: complete ? "已核对资料处理状态与审核范围。" : "请添加已就绪的公开资料或知识包。", handoff: "人工介入路径和提示已经明确。", skills: complete ? "已启用技能通过当前治理检查。" : "存在尚未满足治理或连接要求的技能绑定。", channel: "至少启用了一个公开或已连接渠道。" };
  return labels[id] || fallback;
}

function buildChannelsHref(representativeSlug: string, locale: Locale) {
  return `/dashboard?rep=${encodeURIComponent(representativeSlug)}&view=channels&lang=${locale}`;
}

function PublicIndexStatus({ index, zh }: { index: NonNullable<RepresentativeOperationsSnapshot["publicIndex"]>; zh: boolean }) {
  const messages = {
    empty: ["暂无可检索的公开资料", "No searchable public material"],
    preparing: ["版本已发布，正在准备访客检索。停留在此页可自动查看进度。", "Published. Search is being prepared. Progress updates automatically on this page."],
    failed: ["公开索引失败，请检查知识处理日志并联系管理员重试同步。", "Indexing failed. Check processing logs and ask an administrator to retry sync."],
    unknown: ["无法确认公开检索状态，请刷新重试。", "Search status is unknown. Refresh to retry."],
    ready: ["公开索引已就绪", "Public index ready"],
  };
  return <p className="publication-index" role="status">{messages[index.status][zh ? 0 : 1]}
    {index.expected > 0 && ` · ${index.projected}/${index.expected}`}
    {index.missing.length > 0 && <small> · {zh ? "待确认" : "Pending"} · {index.missing.join("、")}</small>}
  </p>;
}

type KnowledgeView = Review["after"];
function KnowledgeReview({ data, other, current, label, zh }: {
  data: KnowledgeView; other: KnowledgeView | null; current?: boolean; label: string; zh: boolean;
}) {
  const names = zh ? ["常见问答", "公开资料"] : ["FAQs", "Materials"];
  const byId = new Map(other?.knowledgeAssets.map(asset => [asset.assetId, asset]));
  return <div className="publication-knowledge"><strong>{label} · {data.name}</strong>
    <p>{zh ? "身份摘要" : "Identity summary"} · {data.summary || "—"}</p>
    {data.knowledgeAssets.map(asset => {
      const pair = byId.get(asset.assetId);
      const change = !pair ? current ? (zh ? "移除" : "Removed") : (zh ? "新增" : "Added")
        : pair.checksum !== asset.checksum || pair.processingVersion !== asset.processingVersion || pair.title !== asset.title
          ? (zh ? "变更" : "Changed") : (zh ? "未变" : "Unchanged");
      return <p key={asset.assetId}>{change} · {asset.title || (zh ? "未记录标题" : "No title recorded")} · v{asset.processingVersion} · {asset.checksum.slice(0, 10)}</p>;
    })}
    {[data.faq, data.materials].map((list, index) => <details key={index}>
      <summary>{names[index]} · {list.length}</summary>
      {list.map((item, n) => <div key={n} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {typeof item === "object" && item ? Object.entries(item).map(([k, v]) =>
          <p key={k}>{k} · {typeof v === "string" ? v : JSON.stringify(v)}</p>) : String(item)}
      </div>)}
    </details>)}
  </div>;
}
