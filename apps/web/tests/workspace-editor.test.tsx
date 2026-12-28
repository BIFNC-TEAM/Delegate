import { pendingImpact } from "../app/dashboard/workspace-impact";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { checkAgentsMd, generateAgentsMd } from "@delegate/web-data/workspace-agents";
import {
  applySavedScope, restoreDraftContent, editFields, previewWorkspace, workspaceSave, type WorkspaceSnapshot,
} from "../app/dashboard/workspace-editor-state";
import { WorkspaceDraftEditor } from "../app/dashboard/workspace-editor";

function snapshot(): WorkspaceSnapshot {
  return {
    representative: {
      text: generateAgentsMd({
        name: "售后", roleSummary: "答疑", tone: { 继承: "Owner" },
        languages: ["zh-CN", "en"], handoffMessage: "请等待确认",
      }) + "\n# 保留我的缩进 [关]\n  私有草稿\n",
      revisionId: "rep-1",
    },
    owner: { text: '[开]\n# 基础配置\n```yaml\n语气: "耐心"\n```\n# 退款\n请核对金额', revisionId: null },
    selection: { owner: true, representative: true },
    published: false,
  };
}

describe("workspace draft editor", () => {
  it("keeps the local declaration separate from the merged value and preserves manual modules", () => {
    const draft = snapshot();
    const result = previewWorkspace(draft, "representative", "loose");
    expect(result.file.form?.tone).toEqual({ 继承: "Owner" });
    expect(result.merged.values?.tone).toBe("耐心");
    expect(result.merged.sources.find(item => item.key === "tone")?.scope).toBe("owner");
    expect(result.merged.text).not.toContain("私有草稿");
    const edited = editFields(draft.representative.text, { roleSummary: "  第一行\n# 退款 [开]\n\n语气: 注意" });
    expect(edited).toContain("# 保留我的缩进 [关]\n  私有草稿\n");
    expect(checkAgentsMd(edited!, "loose", "representative").form).toMatchObject({
      roleSummary: "  第一行\n# 退款 [开]\n\n语气: 注意", tone: { 继承: "Owner" }, languages: ["zh-CN", "en"],
    });
    expect(editFields(draft.representative.text, { languages: ["en", ""] })).toBeNull();
  });

  it("checks the edited file even when it is not selected, without including it in the preview", () => {
    const draft = snapshot();
    draft.selection = { owner: false, representative: false };
    draft.owner.text = "[开]\n# 退款 [关\n正文";
    const strict = previewWorkspace(draft, "owner", "strict");
    expect(strict.file.ok).toBe(false);
    expect(strict.diagnostics).toMatchObject([{ scope: "owner", line: 2, severity: "error" }]);
    expect(strict.merged.text).toBe("");
    draft.selection.owner = true;
    const loose = previewWorkspace(draft, "owner", "loose");
    expect(loose.diagnostics).toHaveLength(1);
    expect(loose.merged.text).toContain("正文");
    expect(previewWorkspace(draft, "owner", "strict").merged.text).toBe(loose.merged.text);
  });

  it("locates broken inheritance without falling back to the old field", () => {
    const draft = snapshot();
    draft.selection.owner = false;
    const result = previewWorkspace(draft, "representative", "loose");
    expect(result.merged.text).toBe("");
    expect(result.diagnostics).toMatchObject([{ code: "reference", key: "tone", line: 6 }]);
  });

  it("retries the same operation after a lost response and scopes the revision and selection", () => {
    const draft = snapshot();
    const first = workspaceSave(draft, "owner");
    expect(first).toEqual({
      action: "save", scope: "owner", text: draft.owner.text, expectedRevision: null, operationId: expect.any(String),
    });
    expect(workspaceSave(draft, "owner", first)).toEqual(first);
    draft.owner.text += "\n新正文";
    expect(workspaceSave(draft, "owner", first).operationId).not.toBe(first.operationId);
    const rep = workspaceSave(draft, "representative");
    expect(rep).toMatchObject({ expectedRevision: "rep-1", selection: draft.selection });
    draft.selection = { owner: false, representative: true };
    expect(workspaceSave(draft, "representative", rep).operationId).not.toBe(rep.operationId);
  });

  it("adopts only the saved scope and preserves the other scope during conflict recovery", () => {
    const previous = snapshot();
    const latest = snapshot();
    latest.representative = { revisionId: "rep-2", text: "[关]" };
    latest.selection = { owner: false, representative: false };
    latest.owner.text = "another window";
    const recovered = applySavedScope(previous, latest, "representative");
    expect(recovered.owner).toEqual(previous.owner);
    expect(recovered.selection).toEqual(latest.selection);
    expect(recovered.representative).toEqual(latest.representative);
    expect(applySavedScope(previous, latest, "owner").selection).toEqual(previous.selection);
  });

  it("keeps an invalid first line editable as a draft without treating its fields as active", () => {
    const initial = snapshot();
    initial.representative.text = initial.representative.text.replace("[开]", "[开] ");
    const result = previewWorkspace(initial, "representative", "loose");
    expect(result.merged.ok).toBe(false);
    expect(result.diagnostics).toMatchObject([{ code: "switch", line: 1 }]);
    const html = renderToStaticMarkup(<WorkspaceDraftEditor initial={initial} slug="support" locale="zh" />);
    expect(html).toContain("表单只读");
    expect(html).toContain("编辑代表文件");
    expect(html).toContain("第 1 行");
    expect(workspaceSave(initial, "representative").text).toBe(initial.representative.text);
  });

  it("retains editable values in a paused module without previewing them", () => {
    const initial = snapshot();
    initial.representative.text = initial.representative.text.replace("# 基础配置", "# 基础配置 [关]");
    const result = previewWorkspace(initial, "representative", "loose");
    expect(result.file.form?.roleSummary).toBe("答疑");
    expect(result.merged.values).toBeNull();
    const text = editFields(initial.representative.text, { roleSummary: "新职责" });
    expect(text).toContain("# 基础配置 [关]");
    expect(text).toContain("新职责");
    expect(result.merged.text).toContain("请核对金额");
  });

  it("restores only the selected file into the editor against its current revision", () => {
    const draft = snapshot();
    const choice = { owner: false, representative: true };
    const local = restoreDraftContent(draft, "representative", { text: "[关]", selection: choice });
    expect(local.representative).toEqual({ text: "[关]", revisionId: "rep-1" });
    expect(local.owner).toBe(draft.owner);
    expect(local.selection).toEqual(choice);
    const owner = restoreDraftContent(draft, "owner", { text: "[开]", selection: choice });
    expect(owner.selection).toBe(draft.selection);
    expect(owner.representative).toBe(draft.representative);
    expect(owner.owner.revisionId).toBeNull();
  });

  it("renders actual field origins, and makes an invalid mapping read-only until repaired", () => {
    const initial = snapshot();
    const render = () => renderToStaticMarkup(<WorkspaceDraftEditor initial={initial} slug="support" locale="zh" />);
    const form = render();
    expect(form).toContain("草稿历史");
    expect(form).toContain("耐心");
    expect(form).toContain("最近上级");
    expect(form).not.toMatch(/组织工作区|分组工作区|保存并生效/);
    initial.representative.text = "[开]\n# 基础配置\n手写内容";
    const broken = render();
    expect(broken).toContain("表单只读");
    expect(broken).toContain("手写内容");
    expect(broken).not.toContain("最近上级");
    initial.representative.text = snapshot().representative.text;
    expect(render()).toContain("最近上级");
  });
});

it("keeps failed confirmations out of the remaining count and submitted targets", () => {
  const items = ["failed", "done", "pending"].map(slug => ({ slug, status: "ready" }));
  items.push({ slug: "blocked", status: "blocked" });
  expect(pendingImpact(items, new Map())).toEqual({ count: 3, selection: "all" });
  expect(pendingImpact(items, new Map([["failed", "unavailable"], ["done", "applied"]])))
    .toEqual({ count: 1, selection: { slugs: ["pending"] } });
});
