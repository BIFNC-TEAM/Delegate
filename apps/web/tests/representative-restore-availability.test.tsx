import { renderToStaticMarkup } from "react-dom/server";
import type { RepresentativeOperationsSnapshot } from "@delegate/web-data";
import { describe, expect, it, vi } from "vitest";
import { DashboardRepresentativeOperations } from "../app/dashboard/dashboard-representative-operations";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams("repSection=operations&rep=1234567"),
}));
vi.mock("../app/dashboard/dashboard-representative-setup", () => ({ DashboardRepresentativeSetup: () => null }));
vi.mock("../app/dashboard/dashboard-representative-directory", () => ({ DashboardRepresentativeDirectory: () => null }));
vi.mock("../app/dashboard/representative-owner-dialog", () => ({ ownerDialogSessions: () => new Map() }));
vi.mock("../app/dashboard/representative-knowledge-rules", () => ({ Modal: () => null }));

const offline = "当前环境尚未启用新版对外代理发布。";
function operations(id: string, restriction?: string | null, syncStatus = "disabled", canAuthorizeKnowledgeSync = true, answerPolicy = true) {
  const date = "2026-12-28T00:00:00Z";
  const snapshot: RepresentativeOperationsSnapshot = {
    ...(restriction !== undefined ? { publicationRestriction: restriction } : {}),
    canAuthorizeKnowledgeSync,
    representative: { id, slug: "1234567", displayName: "售后", roleSummary: "服务", publicMode: true,
      lifecycleState: "published", activeVersion: 2, timeZone: "UTC", updatedAt: date },
    readiness: [{ id: "identity", label: "身份", complete: true, detail: "就绪" },
      { id: "answer_policy", label: "Answer policy", complete: answerPolicy, detail: "Review your answer policy." }],
    metrics: { conversations: 0, knowledgeAssets: 0, enabledSkills: 0, openHandoffs: 0 },
    versions: [
      { id: "v2", versionNumber: 2, active: true, publishedAt: date, syncStatus },
      { id: "v1", versionNumber: 1, active: false, publishedAt: date, changeSummary: "旧版摘要" },
    ],
    channels: [],
  };
  return renderToStaticMarkup(<DashboardRepresentativeOperations initialSnapshot={snapshot}
    locale="zh" ownerId="owner" accountLabel="Owner" activeSlug="1234567"
    representativeBaseUrl="https://synthetic.invalid" representatives={[]} />);
}

function disabled(html: string, label: string) {
  const buttons = [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].filter(([, , text]) => text === label);
  expect(buttons.length, label).toBeGreaterThan(0);
  return buttons.map(([, attrs]) => attrs!.includes("disabled"));
}

describe("C018 workbench restore availability", () => {
  it.each([offline, undefined])("blocks publication but keeps revision lists readable when the gate is %s", gate => {
    const html = operations("onboarding-123", gate);
    expect(disabled(html, "预览完整发布")).toEqual([true]);
    expect(disabled(html, "只发布公开知识")).toEqual([true]);
    expect(disabled(html, "查看修订")).toEqual([false, false]);
    expect(html).toContain("旧版摘要");
    expect(html).toContain("仅可查看");
    expect(html).not.toContain("可以发布");
    if (gate) expect(html).toContain(gate);
    expect(html).not.toContain("确认恢复");
    expect(html).not.toContain("可回滚");
  });

  it("keeps enabled releases and legacy publication usable without implying legacy consent is required", () => {
    for (const html of [operations("onboarding-123", null), operations("legacy")]) {
      expect(disabled(html, "预览完整发布")).toEqual([false]);
      expect(disabled(html, "只发布公开知识")).toEqual([false]);
      expect(disabled(html, "查看修订")).toEqual([false, false]);
    }
    expect(operations("legacy")).not.toContain("待授权");
    expect(operations("legacy")).not.toContain("已发布资料的检索状态");
  });

  it("directs a blocked answer policy to basics without blocking a knowledge-only review", () => {
    const html = operations("onboarding-123", null, "disabled", true, false);
    expect(disabled(html, "预览完整发布")).toEqual([true]);
    expect(disabled(html, "只发布公开知识")).toEqual([false]);
    expect(html).toContain("基本信息");
    expect(html).not.toContain("身份与表达");
  });

  it("shows pending consent only for an unsynced workbench version, and offers the existing retrieval control", () => {
    const html = operations("onboarding-123", null);
    expect(html).toContain("知识同步待授权");
    expect(html).toContain("已发布资料的检索状态");
    expect(operations("onboarding-123", null, "disabled", false)).not.toContain("待授权");
    expect(operations("onboarding-123", offline)).not.toContain("已发布资料的检索状态");
    for (const status of ["queued", "succeeded", "retry_wait"]) {
      expect(operations("onboarding-123", null, status)).not.toContain("待授权");
    }
  });
});
