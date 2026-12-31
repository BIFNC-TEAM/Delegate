import { RepresentativeWorkbench } from "./representative-workbench";
import { WorkbenchInbox } from "./workbench-inbox";
import Link from "next/link";
import { buildLocalizedHref, type Locale } from "@delegate/web-ui";
import type {
  ConversationDetailSnapshot,
  ConversationInboxSnapshot,
  RepresentativeDirectoryItem,
  RepresentativeOperationsSnapshot,
} from "@delegate/web-data";
import type {
  OwnerOperationalAlertSummary,
  OwnerSettingsSnapshot,
} from "@delegate/web-data/owner-settings";

import {
  dashboardNavigation,
  localize,
  type DashboardView,
} from "./dashboard-ui-data";
import { DashboardKnowledgeLibrary } from "./dashboard-knowledge-library";
import { DashboardInbox } from "./dashboard-inbox";
import { DashboardRepresentativeOperations } from "./dashboard-representative-operations";
import { DashboardApprovals } from "./dashboard-approvals";
import { DashboardSkills } from "./dashboard-skills";
import { DashboardAuditLogs } from "./dashboard-audit-logs";
import { DashboardChannels } from "./dashboard-channels";
import { DashboardWallet } from "./dashboard-wallet";
import { DashboardSettings } from "./dashboard-settings";
import type { SettingsSection } from "./settings-section-navigation";

const channelControlPlaneViews = ["channels", "audit"] as const;
const functionalDashboardViews = new Set<DashboardView>([
  "overview","analytics",
  "knowledge",
  "representatives",
  "inbox",
  "approvals",
  "skills", "wallet", "audit", "settings",
  ...channelControlPlaneViews,
]);

type DashboardFrameworkProps = {
  counts?: {assets:number;conversations:Record<string,number>}|null;
  ownerId: string;
  accountLabel: string;
  accountProfile?: import("./workbench-profile").WorkbenchAccount | undefined;
  activeSlug: string;
  activeView: DashboardView;
  conversationDetail: ConversationDetailSnapshot | null;
  inboxSnapshot: ConversationInboxSnapshot | null;
  locale: Locale;
  logoutHref?: string;
  loginHref?: string;
  representativeBaseUrl: string;
  representatives: RepresentativeDirectoryItem[];
  representativeOperations: RepresentativeOperationsSnapshot | null;
  operationalAlerts: OwnerOperationalAlertSummary;
  ownerSettings: OwnerSettingsSnapshot;
  settingsSection: SettingsSection;
  settingsTimeZones: string[];
  websiteBaseUrl: string;
};

const frameworkCopy = {
  zh: {
    brandKicker: "Digital Representative OS",
    workspaceLabel: "当前工作区",
    workspaceName: "Delegate Studio",
    workspaceMeta: (count: number) => `${count} 个对外代理`,
    switchWorkspace: "切换代表",
    navAria: "Dashboard 主导航",
    frameworkBadge: "UI Framework",
    frameworkHint: "当前展示新版整体框架，业务数据与动作将分阶段接入。",
    search: "搜索代表、会话、知识或 Action",
    website: "官网",
    publicPage: "公开代表页",
    signOut: "退出",
    signIn: "登录",
    commandKey: "⌘ K",
    activeRepresentative: "当前代表",
    allRepresentatives: "全部代表",
    pageActions: "页面操作",
    filters: "筛选",
    searchList: "搜索当前列表",
    export: "导出",
    more: "更多",
    viewAll: "查看全部",
    notConnected: "功能待接入",
    accountSettings: "Owner 账户设置",
    accountSettingsMeta: "不受当前代表影响",
  },
  en: {
    brandKicker: "Digital Representative OS",
    workspaceLabel: "Current workspace",
    workspaceName: "Delegate Studio",
    workspaceMeta: (count: number) => `${count} digital representatives`,
    switchWorkspace: "Switch representative",
    navAria: "Dashboard navigation",
    frameworkBadge: "UI Framework",
    frameworkHint: "This is the new product framework. Business data and actions will be connected incrementally.",
    search: "Search reps, conversations, knowledge, or actions",
    website: "Website",
    publicPage: "Public page",
    signOut: "Sign out",
    signIn: "Sign in",
    commandKey: "⌘ K",
    activeRepresentative: "Active representative",
    allRepresentatives: "All representatives",
    pageActions: "Page actions",
    filters: "Filters",
    searchList: "Search this list",
    export: "Export",
    more: "More",
    viewAll: "View all",
    notConnected: "Coming next",
    accountSettings: "Owner account settings",
    accountSettingsMeta: "Independent of the active representative",
  },
} as const;

export function DashboardFramework(props: DashboardFrameworkProps) {
  const t = frameworkCopy[props.locale];
  const hasActiveRepresentative =
    Boolean(props.activeSlug)
    && props.representatives.some(
      (representative) => representative.slug === props.activeSlug,
    );
  const activeNavigationItem = dashboardNavigation
    .flatMap((group) => group.items)
    .find((item) => item.id === props.activeView);

  const newRepresentative = props.representatives.find(rep => rep.slug === props.activeSlug)?.id.startsWith("onboarding-") ?? false;
  function navigationHref(view: DashboardView) {
    const href = buildDashboardHref(view, props.activeSlug, props.locale, view === "settings" ? props.settingsSection : undefined);
    return newRepresentative && view === "representatives" ? href + "&repSection=setup" : href;
  }
  const workbenchInbox = props.activeView === "inbox" && newRepresentative && props.inboxSnapshot;
  if (props.activeView === "representatives" || workbenchInbox) {
    return <RepresentativeWorkbench key={props.ownerId} accountProfile={props.accountProfile} representativeBaseUrl={props.representativeBaseUrl} logoutHref={props.logoutHref} workbenchChannels={newRepresentative} accountLabel={props.accountLabel} representativeName={props.representatives.find(rep => rep.slug === props.activeSlug)?.name || "我的对外代理"} count={props.representatives.length} activeSlug={props.activeSlug} locale={props.locale} loginHref={props.loginHref}>
      {workbenchInbox ? <WorkbenchInbox key={props.activeSlug} initial={workbenchInbox} initialDetail={props.conversationDetail} ownerId={props.ownerId} locale={props.locale}/> :
      <DashboardRepresentativeOperations key={JSON.stringify([props.ownerId, props.activeSlug])} ownerId={props.ownerId}
        accountLabel={props.loginHref ? (props.locale === "zh" ? "以登录账号为准" : "Signed-in account") : props.accountLabel}
        activeSlug={props.activeSlug} initialSnapshot={props.representativeOperations} locale={props.locale} representativeBaseUrl={props.representativeBaseUrl} representatives={props.representatives}/>
      }
    </RepresentativeWorkbench>;
  }

  return (
    <main
      className="dashboard-v2-shell localized-shell"
      data-locale={props.locale}
      data-ui-stage={functionalDashboardViews.has(props.activeView) ? "functional" : "framework"}
      lang={props.locale === "zh" ? "zh-CN" : "en"}
    >
      <div className="dashboard-v2-layout">
        <aside className="dashboard-v2-sidebar">
          <div className="dashboard-v2-brand">
            <span className="dashboard-v2-brand-mark">D</span>
            <div>
              <strong>Delegate</strong>
              <span>{t.brandKicker}</span>
            </div>
          </div>

          {props.activeView === "settings" ? (
            <div className="dashboard-v2-settings-scope">
              <span className="dashboard-v2-avatar">
                {props.accountLabel.slice(0, 1).toUpperCase()}
              </span>
              <span>
                <small>{t.workspaceLabel}</small>
                <strong>{t.accountSettings}</strong>
                <em>{t.accountSettingsMeta}</em>
              </span>
            </div>
          ) : (
          <details className="dashboard-v2-workspace-switcher">
            <summary>
              <span className="dashboard-v2-avatar">DS</span>
              <span>
                <small>{t.workspaceLabel}</small>
                <strong>{t.workspaceName}</strong>
                <em>{t.workspaceMeta(props.representatives.length)}</em>
              </span>
              <span className="dashboard-v2-chevron" aria-hidden="true">⌄</span>
            </summary>
            <div className="dashboard-v2-workspace-menu">
              <p>{t.switchWorkspace}</p>
              {props.representatives.length === 0 ? (
                <Link
                  href={buildDashboardHref("representatives", "", props.locale)}
                >
                  <span>＋</span>
                  <span>
                    <strong>
                      {props.locale === "zh"
                        ? "创建第一个对外代理"
                        : "Create the first representative"}
                    </strong>
                    <small>
                      {props.locale === "zh"
                        ? "进入代表目录"
                        : "Open the representative directory"}
                    </small>
                  </span>
                </Link>
              ) : null}
              {props.representatives.map((representative) => (
                <Link
                  className={representative.slug === props.activeSlug ? "is-active" : undefined}
                  href={buildDashboardHref(props.activeView, representative.slug, props.locale)}
                  key={representative.id}
                >
                  <span>{representative.name.slice(0, 1).toUpperCase()}</span>
                  <span>
                    <strong>{representative.name}</strong>
                    <small>{representative.slug}</small>
                  </span>
                </Link>
              ))}
            </div>
          </details>
          )}

          <details className="dashboard-v2-mobile-menu">
            <summary>
              <span>{activeNavigationItem ? localize(props.locale, activeNavigationItem.shortLabel) : "Menu"}</span>
              <b>☰</b>
            </summary>
            <nav aria-label={t.navAria}>
              {dashboardNavigation.flatMap((group) => group.items).map((item) => {
                const count = dashboardNavigationCount(item.id, props.operationalAlerts);
                return (
                  <Link
                    aria-current={
                      item.id === props.activeView ? "page" : undefined
                    }
                    className={item.id === props.activeView ? "is-active" : undefined}
                    href={navigationHref(item.id)}
                    key={item.id}
                  >
                    <span>{item.index}</span>
                    <strong>{localize(props.locale, item.label)}</strong>
                    {count ? (
                      <b
                        aria-label={props.locale === "zh" ? `${count} 项待处理` : `${count} items need attention`}
                        className="dashboard-v2-nav-count"
                      >
                        {formatNavigationCount(count)}
                      </b>
                    ) : null}
                  </Link>
                );
              })}
            </nav>
          </details>

          <nav aria-label={t.navAria} className="dashboard-v2-navigation">
            {dashboardNavigation.map((group) => (
              <div className="dashboard-v2-nav-group" key={group.label.en}>
                <p>{localize(props.locale, group.label)}</p>
                {group.items.map((item) => {
                  const isActive = item.id === props.activeView;
                  const count = dashboardNavigationCount(item.id, props.operationalAlerts);
                  return (
                    <Link
                      aria-current={isActive ? "page" : undefined}
                      className={isActive ? "dashboard-v2-nav-item is-active" : "dashboard-v2-nav-item"}
                      href={navigationHref(item.id)}
                      key={item.id}
                    >
                      <span className="dashboard-v2-nav-index">{item.index}</span>
                      <span>{localize(props.locale, item.label)}</span>
                      {count ? (
                        <strong
                          aria-label={props.locale === "zh" ? `${count} 项待处理` : `${count} items need attention`}
                          className="dashboard-v2-nav-count"
                        >
                          {formatNavigationCount(count)}
                        </strong>
                      ) : null}
                    </Link>
                  );
                })}
              </div>
            ))}
          </nav>

          <div className="dashboard-v2-sidebar-footer">
            <div className="dashboard-v2-account">
              <span>{props.accountLabel.slice(0, 1).toUpperCase()}</span>
              <div>
                <strong>{props.accountLabel}</strong>
                <small>Owner</small>
              </div>
              {props.logoutHref ? (
                <form action={props.logoutHref} method="post">
                  <button
                    aria-label={t.signOut}
                    title={t.signOut}
                    type="submit"
                  >
                    <span aria-hidden="true">↗</span>
                  </button>
                </form>
              ) : props.loginHref ? (
                <a aria-label={t.signIn} href={props.loginHref} title={t.signIn}>
                  <span aria-hidden="true">↗</span>
                </a>
              ) : null}
            </div>
          </div>
        </aside>

        <section className="dashboard-v2-workspace">
          <header className="dashboard-v2-topbar">
            <div className="dashboard-v2-mobile-brand">
              <span className="dashboard-v2-brand-mark">D</span>
              <strong>Delegate</strong>
            </div>
            <button className="dashboard-v2-search" type="button" title={t.notConnected}>
              <span aria-hidden="true">⌕</span>
              <span>{t.search}</span>
              <kbd>{t.commandKey}</kbd>
            </button>
            <div className="dashboard-v2-top-actions">
              <a className="dashboard-v2-text-link" href={buildLocalizedHref(`${props.websiteBaseUrl}/`, props.locale)}>
                {t.website}
              </a>
              {props.activeView !== "settings" && hasActiveRepresentative && (!props.representatives.some(rep => rep.slug === props.activeSlug && rep.id.startsWith("onboarding-")) || props.representatives.some(rep => rep.slug === props.activeSlug && rep.activeVersion && rep.publicMode)) ? (
                <a
                  className="dashboard-v2-top-button"
                  href={buildLocalizedHref(`${props.representativeBaseUrl}/reps/${props.activeSlug}`, props.locale)}
                >
                  {t.publicPage}
                  <span>↗</span>
                </a>
              ) : null}
            </div>
          </header>

          {!functionalDashboardViews.has(props.activeView) ? (
            <div className="dashboard-v2-framework-note">
              <span>{t.frameworkBadge}</span>
              <p>{t.frameworkHint}</p>
            </div>
          ) : null}

          <div className="dashboard-v2-content">
            {!hasActiveRepresentative
              && props.activeView !== "knowledge"
              && props.activeView !== "skills"
              && props.activeView !== "settings" ? (
              <DashboardRepresentativeOnboarding
                activeView={props.activeView}
                locale={props.locale}
              />
            ) : props.activeView === "overview" || props.activeView === "analytics" ? (
              <WorkspaceSummary {...props}/>
            ) : props.activeView === "knowledge" ? (
              <DashboardKnowledgeLibrary
                key={props.activeSlug}
                activeSlug={props.activeSlug}
                locale={props.locale}
                canManageKnowledgeTasks={Boolean(props.logoutHref)}
              />
            ) : props.activeView === "inbox" && props.inboxSnapshot ? (
              <DashboardInbox
                activeSlug={props.activeSlug}
                initialDetail={props.conversationDetail}
                initialSnapshot={props.inboxSnapshot}
                locale={props.locale}
              />
            ) : props.activeView === "approvals" ? (
              <DashboardApprovals activeSlug={props.activeSlug} locale={props.locale} />
            ) : props.activeView === "skills" ? (
              <DashboardSkills activeSlug={props.activeSlug} locale={props.locale} />
            ) : props.activeView === "channels" ? (
              <DashboardChannels activeSlug={props.activeSlug} locale={props.locale} />
            ) : props.activeView === "wallet" ? (
              <DashboardWallet
                activeSlug={props.activeSlug}
                locale={props.locale}
                representatives={props.representatives.map((representative) => ({
                  slug: representative.slug,
                  name: representative.name,
                }))}
              />
            ) : props.activeView === "audit" ? (
              <DashboardAuditLogs activeSlug={props.activeSlug} locale={props.locale} />
            ) : props.activeView === "settings" ? (
              <DashboardSettings
                alertSummary={props.operationalAlerts}
                initialSection={props.settingsSection}
                initialSnapshot={props.ownerSettings}
                locale={props.locale}
                logoutHref={props.logoutHref}
                timeZones={props.settingsTimeZones}
              />
            ) : (
              <p>{props.locale==="zh"?"暂无可显示的数据":"No data available"}</p>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}

function DashboardRepresentativeOnboarding({
  activeView,
  locale,
}: {
  activeView: DashboardView;
  locale: Locale;
}) {
  const zh = locale === "zh";
  const activeNavigationItem = dashboardNavigation
    .flatMap((group) => group.items)
    .find((item) => item.id === activeView);
  const viewLabel = activeNavigationItem
    ? localize(locale, activeNavigationItem.label)
    : zh
      ? "当前模块"
      : "This module";

  return (
    <>
      <header className="dashboard-v2-page-header">
        <div>
          <p>ONBOARDING / 00</p>
          <h1>
            {zh
              ? "先创建第一个对外代理。"
              : "Create your first representative."}
          </h1>
          <span>
            {zh
              ? `${viewLabel} 只会显示当前 Owner 真实拥有的数据；创建完成前不会加载示例代表或其他 Owner 的记录。`
              : `${viewLabel} only shows data owned by the current Owner. No demo representative or another Owner's records are loaded before creation.`}
          </span>
        </div>
      </header>

      <section
        aria-labelledby="dashboard-empty-representative-title"
        className="dashboard-v2-panel is-teal"
      >
        <div className="representative-directory-empty">
          <span>REPRESENTATIVES / 00</span>
          <h3 id="dashboard-empty-representative-title">
            {zh ? "当前工作区还没有对外代理" : "No representatives in this workspace"}
          </h3>
          <p>
            {zh
              ? "创建后会直接进入五步草稿配置；在你完成发布前，不会生成公开页面。"
              : "Creation opens the five-step draft setup. Nothing becomes public until you publish it."}
          </p>
          <div className="dashboard-v2-page-actions">
            <Link
              className="dashboard-v2-button-primary"
              href={buildDashboardHref("representatives", "", locale)}
            >
              {zh ? "创建对外代理" : "Create representative"}
            </Link>
            <Link
              className="dashboard-v2-button-secondary"
              href={buildDashboardHref("settings", "", locale)}
            >
              {zh ? "先查看账户设置" : "Review account settings"}
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}

function WorkspaceSummary({locale,counts,representatives,operationalAlerts,activeView}: DashboardFrameworkProps) {
  const zh=locale==="zh";
  const published=representatives.filter(rep=>rep.lifecycleState==="published" && rep.activeVersion!=null);
  const total=counts?representatives.reduce((n,r)=>n+(counts.conversations[r.id]??0),0):null;
  const unavailable=zh?"暂时无法读取":"Unavailable";
  const alerts=operationalAlerts.dataSource==="database"?operationalAlerts.topics:null;
  const rows=[
    [zh?"对外代理总数":"Representatives",representatives.length],
    [zh?"已发布代理":"Published",published.length],
    [zh?"未归档知识资产":"Knowledge assets",counts?.assets],
    [zh?"累计会话":"Conversations",total],
    [zh?"待审批":"Pending approvals",alerts?.approvals.count],
    [zh?"人工接管提醒":"Handoff alerts",alerts?.handoffs.count],
  ] as const;
  return <>
    <h1>{activeView==="analytics"?(zh?"数据分析":"Analytics"):(zh?"工作台总览":"Overview")}</h1>
    <section className="dashboard-v2-metric-grid dashboard-v2-metric-grid-six">
      {rows.map(([label,n])=><MetricCard key={label} label={label} value={n==null?"—":String(n)} detail={n==null?unavailable:zh?"当前工作区":"This workspace"}/>)}
    </section>
    <p>{zh?"概览暂不加载资金数据，实际金额请查看钱包与账单。":"Open Wallet & Billing to view current amounts."}</p>
    <section className="dashboard-v2-panel">
      <header><h2>{zh?"各代理会话统计":"Conversations by representative"}</h2></header>
      {representatives.map(r=><div className="dashboard-v2-panel-action" key={r.id} style={{display:"flex",justifyContent:"space-between",gap:12,padding:"12px 0",borderTop:"1px solid #e5e7ec"}}>
        <Link href={buildDashboardHref("inbox",r.slug,locale)}>{r.name} · {r.slug}</Link>
        <span>{counts?(counts.conversations[r.id]??0)+(zh?" 个会话":" conversations"):unavailable}</span>
      </div>)}
    </section>
  </>
}
function MetricCard({ label, value, detail, tone = "neutral" }: { label: string; value: string; detail: string; tone?: "teal" | "indigo" | "warning" | "neutral" }) {
  return (
    <article className={`dashboard-v2-metric-card is-${tone}`}>
      <div><span>{label}</span><i /></div>
      <strong>{value}</strong>
      <p>{detail}</p>
    </article>
  );
}

function buildDashboardHref(
  view: DashboardView,
  representativeSlug: string,
  locale: Locale,
  settingsSection?: SettingsSection,
): string {
  const parameters = new URLSearchParams({
    view,
    lang: locale,
  });
  if (representativeSlug) {
    parameters.set("rep", representativeSlug);
  }
  if (view === "settings" && settingsSection) {
    parameters.set("settingsSection", settingsSection);
  }
  return `/dashboard?${parameters.toString()}`;
}

function dashboardNavigationCount(
  view: DashboardView,
  alerts: OwnerOperationalAlertSummary,
) {
  if (alerts.dataSource !== "database") return 0;
  if (view === "inbox") {
    return alerts.topics.handoffs.enabled ? alerts.topics.handoffs.count : 0;
  }
  if (view === "approvals") {
    return alerts.topics.approvals.enabled ? alerts.topics.approvals.count : 0;
  }
  if (view === "wallet") {
    return alerts.topics.walletIssues.count;
  }
  if (view === "channels") {
    return alerts.topics.channelIssues.enabled ? alerts.topics.channelIssues.count : 0;
  }
  return 0;
}

function formatNavigationCount(count: number) {
  return count > 99 ? "99+" : String(count);
}
