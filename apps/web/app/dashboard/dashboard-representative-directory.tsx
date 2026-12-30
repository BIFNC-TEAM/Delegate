"use client";
import { RepresentativeId } from "./representative-id";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import type { RepresentativeDirectoryItem } from "@delegate/web-data";
import type { Locale } from "@delegate/web-ui";
import {
  onboardingDraftSchema,
  type OnboardingDraft,
} from "@delegate/domain/representative-onboarding";
import { useAccountNickname } from "./workbench-profile";
import { RepresentativeOnboarding } from "./representative-onboarding";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import {
  WorkbenchIcon,
  WorkbenchPanelHeading,
} from "./representative-workbench";
import "./representative-basic-info.css";

type CreationFields = { ownerName: string; representativeName: string; slug: string; tagline: string };
type CreationRequest = CreationFields & { operationId: string };

export function prepareRepresentativeCreation(fields: CreationFields, previous?: CreationRequest): CreationRequest {
  const input = {
    ownerName: fields.ownerName.trim(),
    representativeName: fields.representativeName.trim(),
    slug: fields.slug.trim(),
    tagline: fields.tagline.trim(),
  };
  // The Owner label is display-only. Session identity scopes the operation on the server.
  const sameRequest = previous && previous.representativeName === input.representativeName
    && previous.slug === input.slug && previous.tagline === input.tagline;
  return { ...input, operationId: sameRequest ? previous.operationId : crypto.randomUUID() };
}

export function DashboardRepresentativeDirectory({
  ownerId,
  activeSlug,
  initialOwnerName,
  initialRepresentatives,
  locale,
  representativeBaseUrl,
}: {
  ownerId: string;
  activeSlug: string;
  initialOwnerName: string;
  initialRepresentatives: RepresentativeDirectoryItem[];
  locale: Locale;
  representativeBaseUrl: string;
}) {
  const router = useRouter();
  const ownerName = useAccountNickname()?.trim() || initialOwnerName;
  const searchParams = useSearchParams();
  const key = `delegate:onboarding:v1:${ownerId}`;
  const [draft, setDraft] = useState<OnboardingDraft | null>(null);
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const [copyResult, setCopyResult] = useState<{ id: string; ok: boolean } | null>(null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    try {
      const value = localStorage.getItem(key);
      const parsed = value
        ? onboardingDraftSchema.safeParse(JSON.parse(value))
        : null;
      setDraft(parsed?.success ? parsed.data : null);
    } catch {
      setNotice("浏览器无法恢复创建进度，可以重新开始。");
    }
    setLoaded(true);
  }, [key]);
  function change(next: OnboardingDraft) {
    setDraft(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      setNotice("浏览器无法保留进度，请勿关闭当前页面，填写内容仍可提交。");
    }
  }
  function start() {
    if (!draft) {
      const initial = prepareRepresentativeCreation({
        ownerName,
        representativeName: Array.from(`${ownerName}的对外代理`).slice(0, 60).join(""),
        slug: "",
        tagline: "",
      });
      change({
        version: 1,
        requestId: initial.operationId,
        step: 0,
        fields: [],
        customField: "",
        name: initial.representativeName,
        services: "",
        tone: 0,
        avatarUrl: "",
      });
    }
    setOpen(true);
  }
  useEffect(() => {
    if (loaded && searchParams.get("create") === "1") {
      start();
      const url = new URL(window.location.href);
      url.searchParams.delete("create");
      window.history.replaceState(null, "", url);
    }
  }, [loaded, searchParams]);

  function created(slug: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* A repeated submission uses the same request ID. */
    }
    setOpen(false);
    setDraft(null);
    router.push(
      `/dashboard?rep=${encodeURIComponent(slug)}&view=representatives&repSection=setup&setupSection=basics&lang=${locale}`,
    );
    router.refresh();
  }
  if (open && draft)
    return (
      <>
        <div className="d-page-title">
          <h1>创建对外代理</h1>
        </div>
        <RepresentativeOnboarding
          draft={draft}
          ownerName={ownerName}
          locale={locale}
          onChange={change}
          onExit={() => {
            setOpen(false);
            router.refresh();
          }}
          onCreated={created}
        />
      </>
    );
  return (
    <>
      <div className="d-page-title">
        <h1>我的对外代理</h1>
      </div>
      <section className="d-panel d-directory-panel">
        <header className="d-panel-head">
          <WorkbenchPanelHeading
            icon="bot"
            title="我的对外代理"
            description="通过几个简单问题，创建一个了解你的对外代理。"
          />
          <button
            className="d-button d-primary"
            type="button"
            disabled={!loaded}
            onClick={start}
          >
            <WorkbenchIcon name="plus" />
            创建对外代理
          </button>
        </header>
        <div className="d-panel-body">
          {notice ? (
            <p className="d-help" role="status">
              {notice}
            </p>
          ) : null}
          {draft ? (
            <div className="d-generated-note d-between">
              <div>
                <strong>创建引导进行中 · {draft.name}</strong>
                <p>第 {draft.step + 1} / 4 步，已保留填写内容</p>
              </div>
              <button type="button" className="d-button" onClick={start}>
                继续创建
              </button>
            </div>
          ) : null}
          {!initialRepresentatives.length ? (
            <p className="d-empty">
              还没有对外代理，创建你的第一个对外代理吧。
            </p>
          ) : null}
          {initialRepresentatives.map((rep) => (
            <article className="d-item-row" key={rep.id}>
              <RepresentativeAvatar name={rep.name} url={rep.avatarUrl} />
              <div>
                <h3>{rep.name}</h3>
                <RepresentativeId slug={rep.slug} name={rep.name} result={copyResult?.id === rep.id ? copyResult.ok : null} onCopy={ok => setCopyResult({ id: rep.id, ok })} />
                <p className="d-muted d-small">{rep.tagline}</p>
                <span className="d-small">
                  {rep.activeVersion
                    ? `已发布 · v${rep.activeVersion}`
                    : "未发布"}
                </span>
              </div>
              <div className="d-directory-actions">
                {rep.id.startsWith("onboarding-") && <Link className="d-button d-owner-entry" href={`/dashboard?rep=${encodeURIComponent(rep.slug)}&view=representatives&repSection=setup&setupSection=basics&ownerChat=1&lang=${locale}`}><WorkbenchIcon name="inbox"/>与我的对外代理对话</Link>}
                {rep.activeVersion && rep.publicMode ? (
                  <a
                    className="d-button"
                    href={`${representativeBaseUrl}/reps/${encodeURIComponent(rep.slug)}?lang=${locale}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <WorkbenchIcon name="inbox" />
                    公开页面 ↗
                  </a>
                ) : null}
                <Link
                  className="d-button"
                  href={`/dashboard?rep=${encodeURIComponent(rep.slug)}&view=representatives&repSection=setup&setupSection=basics&lang=${locale}`}
                >
                  继续配置
                </Link>
              </div>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}
