import type { Locale } from "@delegate/web-ui";

export type DashboardView =
  | "overview"
  | "knowledge"
  | "representatives"
  | "inbox"
  | "approvals"
  | "skills"
  | "wallet"
  | "analytics"
  | "channels"
  | "audit"
  | "settings";

type LocalizedText = Record<Locale, string>;

export type DashboardNavItem = {
  id: DashboardView;
  index: string;
  label: LocalizedText;
  shortLabel: LocalizedText;
};

const text = (zh: string, en: string): LocalizedText => ({ zh, en });

export const dashboardNavigation: Array<{
  label: LocalizedText;
  items: DashboardNavItem[];
}> = [
  {
    label: text("工作台", "Workspace"),
    items: [
      { id: "overview", index: "00", label: text("总览", "Overview"), shortLabel: text("总览", "Overview") },
      { id: "knowledge", index: "01", label: text("知识库", "Knowledge Library"), shortLabel: text("知识", "Knowledge") },
      { id: "representatives", index: "02", label: text("对外代理", "Digital Representatives"), shortLabel: text("代表", "Representatives") },
      { id: "inbox", index: "03", label: text("会话与线索", "Inbox"), shortLabel: text("会话", "Inbox") },
      { id: "approvals", index: "04", label: text("待审批 Action", "Approvals"), shortLabel: text("审批", "Approvals") },
    ],
  },
  {
    label: text("能力与收益", "Capability & revenue"),
    items: [
      { id: "skills", index: "05", label: text("技能 / 工具", "Skills & Tools"), shortLabel: text("技能", "Skills") },
      { id: "wallet", index: "06", label: text("钱包 / 账单", "Wallet & Billing"), shortLabel: text("钱包", "Wallet") },
      { id: "analytics", index: "07", label: text("数据分析", "Analytics"), shortLabel: text("分析", "Analytics") },
      { id: "channels", index: "08", label: text("发布渠道", "Channels"), shortLabel: text("渠道", "Channels") },
    ],
  },
  {
    label: text("系统", "System"),
    items: [
      { id: "audit", index: "09", label: text("审计日志", "Audit Logs"), shortLabel: text("审计", "Audit") },
      { id: "settings", index: "10", label: text("设置", "Settings"), shortLabel: text("设置", "Settings") },
    ],
  },
];

export function localize(locale: Locale, value: LocalizedText): string {
  return value[locale];
}

export function isDashboardView(value: string | undefined): value is DashboardView {
  return dashboardNavigation.some((group) => group.items.some((item) => item.id === value));
}
