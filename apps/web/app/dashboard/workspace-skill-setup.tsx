"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "@delegate/web-ui";
import type { WorkspaceSkillSetup } from "@delegate/web-data/workspace-skill-defaults";
import { SkillPatchEditor } from "./skill-patch-editor";
import "./workspace-editor.css";

type Entry = WorkspaceSkillSetup["items"][number];
type Update = (item: Entry, field: "enabled" | "useOwner") => void;

export function SkillSetupPanel({ data, zh, busy, onUpdate, editor }: {
  data: WorkspaceSkillSetup; zh: boolean; busy: boolean; onUpdate: Update; editor?: (item: Entry) => React.ReactNode;
}) {
  const reasons = zh ? { unavailable: "安装或版本不可用", invalid: "内容校验失败", untrusted: "信任校验未通过" }
    : { unavailable: "Version unavailable", invalid: "Invalid content", untrusted: "Trust check failed" };
  return <>
    {!!data.skipped.length && <div role="status" className="skills-banner">
      {zh ? "创建时跳过了以下默认技能" : "Skipped during creation"}
      <ul>{data.skipped.map(item => <li key={item.installId}>{item.displayName} · {item.slug} · {reasons[item.reason ?? "unavailable"]}</li>)}</ul>
    </div>}
    {data.ready && !!data.items.length && <details className="workspace-editor representative-config-form">
      <summary>{zh ? "高级配置 · 技能与补充" : "Advanced · Skills and additions"}</summary>
      <fieldset disabled={busy}>
        <p>{zh ? "勾选后自动保存到本代表的草稿。技能不会授予工具权限。" : "Changes are saved to this draft. Skills do not grant tool access."}</p>
        {data.published && <p>{zh ? "已发布代表请在技能页管理技能启停。" : "Manage published skill bindings on the Skills page."}</p>}
        {data.items.map(item => {
          const origin = item.origin === "platform" ? (zh ? "平台默认" : "Platform default")
            : item.origin === "owner" ? (zh ? "Owner 默认" : "Owner default") : (zh ? "已绑定" : "Bound");
          return <div key={item.installId}>
            <div className="workspace-row">
              <label><input type="checkbox" checked={item.enabled} disabled={data.published || (!item.available && !item.enabled)}
                onChange={() => onUpdate(item, "enabled")} /><strong>{item.displayName}</strong></label>
              <small>{origin} · {item.source === "BUILTIN" ? (zh ? "内置" : "Built-in") : "ClawHub"} · {item.slug}</small>
            </div>
            {!item.available ? <small>{zh ? "当前版本不可用，请在技能页检查。" : "This release is unavailable. Check Skills."}</small>
              : !item.hasBody ? <small>{zh ? "无独立正文，不能添加补充。" : "No separate instructions to extend."}</small>
                : <div className="workspace-row"><label>
                  <input type="checkbox" checked={item.useOwner} disabled={!item.enabled}
                    aria-label={item.displayName + (zh ? " 采用 Owner 补充" : " use Owner additions")}
                    onChange={() => onUpdate(item, "useOwner")} />
                  {zh ? "采用 Owner 补充" : "Use Owner additions"}
                </label></div>}
            {item.hasBody && item.enabled && editor?.(item)}
          </div>;
        })}
      </fieldset>
    </details>}
  </>;
}

export function WorkspaceSkillSetupEditor({ slug, locale, initializing, releaseEpoch }: {
  releaseEpoch?: number;
  slug: string; locale: Locale; initializing: boolean;
}) {
  const endpoint = "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/workspace/skills";
  const zh = locale === "zh";
  const [data, setData] = useState<WorkspaceSkillSetup>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(new Set<string>());
  const track = useCallback((id: string, active: boolean) => {
    if (active) pending.current.add(id);
    else pending.current.delete(id);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setFailed(false);
    void fetch(endpoint, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const next: WorkspaceSkillSetup = await response.json();
      if (!controller.signal.aborted) {
        setData(next);
        setBusy(false);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [endpoint, initializing, attempt, releaseEpoch]);

  async function update(item: Entry, field: "enabled" | "useOwner") {
    if (busy || !data?.ready) return;
    if (pending.current.size) {
      window.alert(zh ? "请先保存或放弃正在编辑的补充。" : "Save or discard your additions first.");
      return;
    }
    setBusy(true);
    const binding = field === "enabled";
    try {
      const response = await fetch(binding ? "/api/dashboard/skills/" + encodeURIComponent(item.installId) + "/bindings" : endpoint, {
        method: binding ? "PATCH" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(binding ? { representativeSlug: slug, enabled: !item.enabled,
          beforeFirstPublish: true, expectedRevision: item.bindingRevision, operationId: crypto.randomUUID() }
          : { installId: item.installId, expectedRevision: item.revision, enabled: !item.useOwner, operationId: crypto.randomUUID() }),
      });
      if (!response.ok) throw new Error();
      setAttempt(previous => previous + 1);
    } catch { setFailed(true); }
  }

  if (failed) return <div role="alert">
    {zh ? "无法确认技能设置，请重新加载后核对。" : "Could not confirm changes. Reload and check your settings."}
    <button type="button" className="button-secondary" onClick={() => setAttempt(attempt + 1)}>{zh ? "重新加载" : "Reload"}</button>
  </div>;
  return data ? <SkillSetupPanel data={data} zh={zh} busy={busy} onUpdate={update}
    editor={item => <SkillPatchEditor key={item.installId + ":" + item.useOwner} slug={slug} installId={item.installId}
      releaseEpoch={releaseEpoch ?? 0} zh={zh} onDirty={track} onSaved={() => setAttempt(previous => previous + 1)} />} /> : null;
}
