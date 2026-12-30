import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUnavailableOwnerOperationalAlertSummary, buildUnavailableOwnerSettingsSnapshot } from "@delegate/web-data/owner-settings";
import { DashboardFramework } from "../app/dashboard/dashboard-framework";
import { SkillDefaultsPanel } from "../app/dashboard/skill-defaults";
import {
  defaultChange, loadDefaults, saveDefault, type DefaultItem, type DefaultsState,
} from "../app/dashboard/skill-defaults-state";

const endpoint = "/api/dashboard/skills/defaults";
const extra: DefaultItem = {
  installId: "extra", displayName: "润色", slug: "polish", source: "clawhub", version: "1.0",
  platform: false, enabled: false, revision: 0, archived: false,
};
const platform: DefaultItem = {
  ...extra, installId: "platform", source: "builtin", platform: true, enabled: true,
};
const items = [platform, extra];

function render(state: DefaultsState) {
  return renderToStaticMarkup(<SkillDefaultsPanel state={state} locale="zh" busy={false}
    onReload={vi.fn()} onSave={vi.fn()} onDismiss={vi.fn()} />);
}

afterEach(() => vi.unstubAllGlobals());

describe("new representative skill defaults", () => {
  it("shows the owner's defaults before the first representative without a representative snapshot", async () => {
    const html = renderToStaticMarkup(<DashboardFramework
      ownerId="owner" accountLabel="Owner" activeSlug="" activeView="skills" locale="zh" representatives={[]}
      operationalAlerts={buildUnavailableOwnerOperationalAlertSummary()} ownerSettings={buildUnavailableOwnerSettingsSnapshot({})}
      representativeOperations={null} conversationDetail={null} inboxSnapshot={null}
      settingsSection="profile" settingsTimeZones={[]} websiteBaseUrl="https://site.example" representativeBaseUrl="https://reps.example"
    />);
    expect(html).toContain("新代表默认使用");
    expect(html).not.toContain("正在读取工作区技能、连接与策略");
    const request = vi.fn().mockResolvedValue(Response.json({ items: [] }));
    vi.stubGlobal("fetch", request);
    const state = await loadDefaults();
    expect(request).toHaveBeenCalledWith(endpoint, expect.objectContaining({ cache: "no-store" }));
    expect(render(state)).toContain("暂无已安装的技能");
  });

  it("distinguishes identically named installs and leaves platform defaults read-only", () => {
    const html = render({ items });
    expect(html).toContain("已有代表");
    expect(html).toContain("工具权限");
    expect(html).toContain("平台默认");
    expect(html).toContain("平台提供");
    expect(html.match(/已安装/g)).toHaveLength(1);
    expect(html).toContain("内置");
    expect(html).toContain("ClawHub");
    const inputs = html.match(/<input[^>]+>/g);
    expect(inputs).toHaveLength(2);
    expect(inputs?.[0]).toMatch(/disabled/);
    expect(inputs?.[0]).toMatch(/checked/);
    expect(inputs?.[1]).not.toMatch(/disabled|checked/);
  });

  it("allows clearing archived defaults without selecting archived skills", () => {
    const archived = { ...extra, archived: true };
    expect(render({ items: [archived] })).toMatch(/<input[^>]+disabled/);
    expect(render({ items: [{ ...archived, enabled: true }] })).not.toMatch(/<input[^>]+disabled/);
  });

  it("retries a lost response with the exact operation and changes only the selected install", async () => {
    const change = defaultChange(extra, true);
    expect(change).toEqual({
      installId: extra.installId, expectedRevision: 0, enabled: true, operationId: expect.stringMatching(/^[\da-f-]{36}$/),
    });
    const request = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ enabled: true, revision: 1 }));
    vi.stubGlobal("fetch", request);
    const failed = await saveDefault(items, change);
    expect(failed.pending).toEqual(change);
    expect(render(failed)).toContain("重试保存");
    const saved = await saveDefault(items, failed.pending!);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe(endpoint);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual(change);
    }
    expect(saved.items).toEqual([platform, { ...extra, enabled: true, revision: 1 }]);
    expect(saved.pending).toBeUndefined();
  });

  it("reloads after a conflict and shows the intent without replaying the write", async () => {
    const latest = { ...extra, revision: 2 };
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ items: [platform, latest] }));
    vi.stubGlobal("fetch", request);
    const change = defaultChange(extra, true);
    const state = await saveDefault(items, change);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1].method).not.toBe("POST");
    expect(state.items).toEqual([platform, latest]);
    expect(state.pending).toEqual(change);
    const html = render(state);
    expect(html).toContain("当前为关闭");
    expect(html).toContain("你的选择为开启");
    expect(html).toContain("确认修改");
    const confirmed = defaultChange(latest, state.pending!.enabled);
    expect(confirmed.expectedRevision).toBe(2);
    expect(confirmed.operationId).not.toBe(change.operationId);
  });

  it("keeps the same operation after a failed conflict refresh until the baseline actually changes", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({ items }));
    vi.stubGlobal("fetch", request);
    const change = defaultChange(extra, true);
    const failed = await saveDefault(items, change);
    expect(failed.pending).toEqual(change);
    expect(render(failed)).not.toContain("<input");
    const current = await loadDefaults(undefined, failed.pending);
    expect(current.pending).toEqual(change);
    expect(defaultChange(extra, true, current.pending)).toEqual(change);
    expect(defaultChange({ ...extra, revision: 2 }, true, current.pending).operationId).not.toBe(change.operationId);
  });

  it("never transfers an intent to a replacement installation or retries an already matching choice", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ items: [{ ...extra, installId: "other" }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...extra, revision: 1, enabled: true }] }));
    vi.stubGlobal("fetch", request);
    const change = defaultChange(extra, true);
    const replacement = await loadDefaults(undefined, change);
    expect(replacement.pending).toBeUndefined();
    expect(render(replacement)).toContain("安装已不可用");
    const same = render(await loadDefaults(undefined, change));
    expect(same).toContain("当前为开启");
    expect(same).not.toMatch(/确认修改|重试保存/);
  });

  it("treats an incomplete list or a mismatched receipt as unavailable, never as success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [{ ...extra, platform: null }] }))
      .mockResolvedValueOnce(Response.json({ enabled: false, revision: 1 })));
    expect(render(await loadDefaults())).not.toContain("<input");
    const failed = await saveDefault(items, defaultChange(extra, true));
    expect(render(failed)).toContain("未能确认保存结果");
    expect(render(failed)).not.toContain("已保存");
  });

  it.each([400, 401, 403, 404])("hides stale rows on denied or missing access (%d)", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    for (const state of [await loadDefaults(), await saveDefault(items, defaultChange(extra, true))]) {
      const html = render(state);
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/<input|已保存|润色|暂无已安装/);
    }
  });
});
