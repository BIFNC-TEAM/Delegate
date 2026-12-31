"use client";

import { useSearchParams } from "next/navigation";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { AccountButton, WorkbenchProfile, type WorkbenchAccount } from "./workbench-profile";
import Link from "next/link";
import { dashboardNavigation, localize } from "./dashboard-ui-data";
import type { Locale } from "@delegate/web-ui";
import "./representative-basic-info.css";

import {
  Brain,
  Terminal,
  Compass,
  FolderOpen,
  FileUp,
  FileText,
  Files,
  ShieldCheck,
  LockKeyhole,
  Sparkles,
  Upload,
  Bot,
  UserRound,
  ArrowLeft,
  Plus,
  Copy,
  LayoutDashboard,
  BookOpen,
  MessagesSquare,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Blocks,
  Wallet,
  Send,
  ScrollText,
  Settings,
  Settings2,
  ChartNoAxesCombined,
  ArrowUpRight,
  Info,
  X,
} from "lucide-react";

const prototypeLabels: Record<string, string> = {
  inbox: "会话与待处理",
  channels: "发布与渠道",
  approvals: "待审批事项",
  skills: "技能与工具",
  wallet: "钱包与账单",
};

const icons = {
  terminal: Terminal,
  brain: Brain,
  folder: FolderOpen,
  file: FileText,
  fileUp: FileUp,
  files: Files,
  shield: ShieldCheck,
  lock: LockKeyhole,
  sparkles: Sparkles,
  upload: Upload,
  bot: Bot,
  representatives: Bot,
  user: UserRound,
  back: ArrowLeft,
  plus: Plus,
  copy: Copy,
  overview: LayoutDashboard,
  knowledge: BookOpen,
  inbox: MessagesSquare,
  approvals: CircleCheck,
  skills: Blocks,
  wallet: Wallet,
  channels: Send,
  audit: ScrollText,
  settings: Settings,
  advanced: Settings2,
  analytics: ChartNoAxesCombined,
  external: ArrowUpRight,
  info: Info,
  alert: CircleAlert,
  dirty: CircleDot,
  saved: CircleCheck,
  close: X,
};

export function WorkbenchIcon({ name = "bot" }: { name?: string }) {
  const Icon = icons[name as keyof typeof icons] ?? Bot;
  return <Icon size={16} strokeWidth={1.6} aria-hidden="true" />;
}

export function WorkbenchNotice({
  kind = "info",
  children,
}: {
  kind?: "info" | "warning" | "error";
  children: ReactNode;
}) {
  return (
    <div
      className={`d-notice ${kind}`}
      role={kind === "error" ? "alert" : kind === "warning" ? "status" : undefined}
    >
      <WorkbenchIcon name={kind === "error" ? "alert" : "info"} />
      <span>{children}</span>
    </div>
  );
}

export function DraftStatus({ dirty }: { dirty: boolean }) {
  return (
    <span className="d-status">
      <span className="d-exec-save-state">
        <WorkbenchIcon name={dirty ? "dirty" : "saved"} />
        <span>
          {dirty ? "草稿尚未保存" : "草稿已保存"}
          <small>发布后生效</small>
        </span>
      </span>
    </span>
  );
}

export function WorkbenchPanelHeading({
  title,
  description,
  icon,
}: {
  title: string;
  description: string;
  icon: string;
}) {
  return (
    <div>
      <h3 className="d-heading-icon">
        <span className="d-icon-tile">
          <WorkbenchIcon name={icon} />
        </span>
        {title}
      </h3>
      <p>{description}</p>
    </div>
  );
}

export function RepresentativeWorkbench({
  children,
  accountLabel,
  accountProfile,
  representativeName,
  workbenchChannels,
  representativeBaseUrl,
  count,
  activeSlug,
  locale,
  logoutHref,
  loginHref,
}: {
  children: ReactNode;
  accountLabel: string;
  accountProfile?: WorkbenchAccount | undefined;
  representativeName: string;
  workbenchChannels: boolean;
  representativeBaseUrl: string;
  count: number;
  activeSlug: string;
  locale: Locale;
  logoutHref?: string | undefined;
  loginHref?: string | undefined;
}) {
  const href = (view: string) =>
    `/dashboard?rep=${encodeURIComponent(activeSlug)}&view=${view}&lang=${locale}`;
  const search = useSearchParams();
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState(0);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(0), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const prototypeMenu = workbenchChannels || !activeSlug;
  const inPublication =
    workbenchChannels && search.get("repSection") === "setup" && search.get("setupSection") === "publication";
  const inbox = search.get("view") === "inbox";
  const currentItem = inbox ? "inbox" : inPublication ? "channels" : "representatives";
  return (
    <main className="representative-workbench" lang={locale === "zh" ? "zh-CN" : "en"}>
      <WorkbenchProfile initial={accountProfile} label={accountLabel} logoutHref={logoutHref}>
        {notice > 0 && !activeSlug && (
          <div key={notice} role="status" className="d-create-toast">
            {locale === "zh" ? "请先创建一个对外代理" : "Create a representative first."}
          </div>
        )}
        <div className="d-shell">
          <button className="d-button d-menu-open" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            {menu ? "收起菜单" : "工作台菜单"}
          </button>
          <aside
            className={"d-sidebar" + (menu ? " d-menu-opened" : "")}
            onClick={(e) => {
              if (e.target instanceof Element && e.target.closest("a,button:not(:disabled)")) setMenu(false);
            }}
          >
            <div className="d-brand">
              <span className="d-logo">D</span>
              <div>
                Delegate<small>对外代理工作台</small>
              </div>
            </div>
            <div className="d-workspace">
              <span className="d-muted">当前工作区</span>
              <strong>Delegate Studio</strong>
              <span className="d-muted">{count} 个对外代理</span>
            </div>
            {dashboardNavigation.map((group, index) => (
              <div key={group.label.en}>
                <div className="d-nav-label">{localize(locale, group.label)}</div>
                {group.items.map((item) => {
                  const memory =
                    item.id === "analytics" &&
                    prototypeMenu &&
                    (activeSlug ? (
                      <Link
                        className="d-side-item"
                        onClick={(e) => {
                          if (
                            search.get("repSection") === "setup" &&
                            ["compute", "memory"].includes(search.get("setupSection") ?? "")
                          ) {
                            e.preventDefault();
                            window.dispatchEvent(new Event("delegate:memory-manager"));
                          }
                        }}
                        href={href("representatives") + "&repSection=setup&setupSection=memory"}
                      >
                        <WorkbenchIcon name="brain" />
                        {locale === "zh" ? "记忆管理" : "Memory"}
                      </Link>
                    ) : (
                      <button type="button" className="d-side-item" onClick={() => setNotice((n) => n + 1)}>
                        <WorkbenchIcon name="brain" />
                        {locale === "zh" ? "记忆管理" : "Memory"}
                      </button>
                    ));
                  const label =
                    prototypeMenu && locale === "zh"
                      ? (prototypeLabels[item.id] ?? localize(locale, item.label))
                      : localize(locale, item.label);
                  const content = (
                    <>
                      <WorkbenchIcon name={item.id} />
                      {label}
                    </>
                  );
                  const needsRepresentative = item.id === "inbox" || item.id === "channels";
                  if (!activeSlug && needsRepresentative) {
                    return (
                      <button
                        type="button"
                        key={item.id}
                        className="d-side-item"
                        onClick={() => setNotice((n) => n + 1)}
                      >
                        {content}
                      </button>
                    );
                  }
                  if (!activeSlug && item.id !== "representatives") {
                    return (
                      <div style={{ display: "contents" }} key={item.id}>
                        {memory}
                        <button type="button" className="d-side-item" disabled>
                          {content}
                        </button>
                      </div>
                    );
                  }
                  const target =
                    workbenchChannels && item.id === "channels"
                      ? href("representatives") + "&repSection=setup&setupSection=publication"
                      : href(item.id);
                  return (
                    <Fragment key={item.id}>
                      {memory}
                      <Link
                        className={`d-side-item${item.id === currentItem ? " active" : ""}`}
                        href={target}
                        aria-current={item.id === currentItem ? "page" : undefined}
                      >
                        {content}
                      </Link>
                    </Fragment>
                  );
                })}
                {index === 0 && (
                  <a className="d-side-item" href={representativeBaseUrl + "/plaza"}>
                    <Compass size={16} strokeWidth={1.6} />
                    对外代理广场
                  </a>
                )}
              </div>
            ))}
            <AccountButton loginHref={loginHref} />
          </aside>
          <section className="d-main">
            <header className="d-topbar">
              <WorkbenchIcon />
              <span>对外代理 / {representativeName}</span>
              <span className="d-muted">{locale === "zh" ? "简体中文" : "English"}</span>
            </header>
            <div className={inbox ? "d-content d-inbox-content" : "d-content"}>{children}</div>
          </section>
        </div>
      </WorkbenchProfile>
    </main>
  );
}
