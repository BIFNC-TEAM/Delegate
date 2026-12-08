import type { ReactNode } from "react";
import Link from "next/link";
import { dashboardNavigation, localize } from "./dashboard-ui-data";
import type { Locale } from "@delegate/web-ui";
import "./representative-basic-info.css";

import { FolderOpen, FileText, Files, ShieldCheck, LockKeyhole, Sparkles, Upload, Bot, UserRound, ArrowLeft, Plus, Copy, LayoutDashboard, BookOpen, MessagesSquare, CircleCheck, Blocks, Wallet, Send, ScrollText, Settings, Settings2, ChartNoAxesCombined, ArrowUpRight, Info, X } from "lucide-react";

const icons = {
  folder: FolderOpen,
  file: FileText,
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
  close: X,
};

export function WorkbenchIcon({ name = "bot" }: { name?: string }) {
  const Icon = icons[name as keyof typeof icons] ?? Bot;
  return <Icon size={16} strokeWidth={1.6} aria-hidden="true" />;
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
  representativeName,
  count,
  activeSlug,
  locale,
  loginHref,
}: {
  children: ReactNode;
  accountLabel: string;
  representativeName: string;
  count: number;
  activeSlug: string;
  locale: Locale;
  loginHref?: string | undefined;
}) {
  const href = (view: string) =>
    `/dashboard?rep=${encodeURIComponent(activeSlug)}&view=${view}&lang=${locale}`;
  return (
    <main
      className="representative-workbench"
      lang={locale === "zh" ? "zh-CN" : "en"}
    >
      <div className="d-shell">
        <aside className="d-sidebar">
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
          {dashboardNavigation.map((group) => (
            <div key={group.label.en}>
              <div className="d-nav-label">{localize(locale, group.label)}</div>
              {group.items.map((item) => (
                <Link
                  key={item.id}
                  className={`d-side-item${item.id === "representatives" ? " active" : ""}`}
                  href={href(item.id)}
                  aria-current={
                    item.id === "representatives" ? "page" : undefined
                  }
                >
                  <WorkbenchIcon name={item.id} />
                  {localize(locale, item.label)}
                </Link>
              ))}
            </div>
          ))}
          <a
            className="d-owner d-account-owner"
            href={loginHref || href("settings")}
          >
            <span className="d-avatar">{Array.from(accountLabel)[0]}</span>
            <span className="d-account-name">
              <strong>{accountLabel}</strong>
              <span className="d-muted">
                {loginHref ? "登录账户" : "Owner"}
              </span>
            </span>
            <WorkbenchIcon name="settings" />
          </a>
        </aside>
        <section className="d-main">
          <header className="d-topbar">
            <WorkbenchIcon />
            <span>对外代理 / {representativeName}</span>
            <span className="d-muted">
              {locale === "zh" ? "简体中文" : "English"}
            </span>
          </header>
          <div className="d-content">{children}</div>
        </section>
      </div>
    </main>
  );
}
