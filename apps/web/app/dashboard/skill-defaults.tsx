"use client";

import { useEffect, useState } from "react";
import type { Locale } from "@delegate/web-ui";
import {
  defaultChange, editable, loadDefaults, saveDefault, type DefaultChange, type DefaultsState,
} from "./skill-defaults-state";
import "./skill-defaults.css";

export function SkillDefaults({ locale }: { locale: Locale }) {
  const [state, setState] = useState<DefaultsState>({ items: null });
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    void loadDefaults(controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setState(result);
        setBusy(false);
      }
    });
    return () => controller.abort();
  }, []);

  async function update(change?: DefaultChange) {
    if (busy) return;
    setBusy(true);
    const next = change && state.items
      ? await saveDefault(state.items, change)
      : await loadDefaults(undefined, state.pending);
    setState(next);
    setBusy(false);
  }

  return <SkillDefaultsPanel state={state} locale={locale} busy={busy}
    onReload={() => void update()} onSave={change => void update(change)}
    onDismiss={() => setState({ items: state.items })} />;
}

function problemText(status: number, zh: boolean) {
  switch (status) {
    case 401: return zh ? "请先登录，再重新加载默认技能。" : "Sign in and reload your default skills.";
    case 403: return zh ? "你没有管理默认技能的权限。" : "You do not have permission to manage skill defaults.";
    case 404: return zh ? "这项安装已不可用。" : "This installation is no longer available.";
    case 400: return zh ? "无法保存这项选择，请刷新列表后核对。" : "Could not save this choice. Refresh and review the list.";
    default: return zh ? "无法读取默认技能，请重试。" : "Cannot load default skills. Please retry.";
  }
}

export function SkillDefaultsPanel({ state, locale, busy, onReload, onSave, onDismiss }: {
  state: DefaultsState;
  locale: Locale;
  busy: boolean;
  onReload: () => void;
  onSave: (change: DefaultChange) => void;
  onDismiss: () => void;
}) {
  const zh = locale === "zh";
  const { items, pending, problem } = state;
  const toggle = (enabled: boolean) => enabled ? (zh ? "开启" : "on") : (zh ? "关闭" : "off");
  const title = zh ? "新代表默认使用" : "Default skills for new representatives";
  return <section aria-label={title} aria-busy={busy} className="dashboard-v2-panel skill-defaults">
    <header>
      <div><p>{zh ? "我的技能" : "My skills"}</p><h2>{title}</h2></div>
      <button className="dashboard-v2-button-secondary" type="button" disabled={busy} onClick={onReload}>
        {items ? (zh ? "刷新列表" : "Refresh list") : (zh ? "重新加载" : "Reload")}
      </button>
    </header>
    <p className="dashboard-v2-panel-description">{zh
      ? "创建代表时，系统会把勾选的可用技能加入草稿。已有代表和工具权限不变。平台默认技能可在各代表的配置中关闭。"
      : "New representatives start with the selected, available skills in their drafts. Existing representatives and tool permissions stay unchanged. You can turn off platform defaults for each representative."}</p>
    {busy && <span role="status">{zh ? "正在更新默认技能…" : "Updating skill defaults…"}</span>}
    {problem && (!items || !pending) && <div role="alert" className="skills-banner is-error">{problemText(problem, zh)}</div>}
    {items?.length === 0 && <span>{zh ? "暂无已安装的技能。" : "No skills installed yet."}</span>}
    {items?.map(item => {
      const source = item.source === "builtin" ? (zh ? "内置" : "Built-in") : "ClawHub";
      const intent = item.installId === pending?.installId ? pending : null;
      const conflict = problem === 409;
      return <div key={item.installId} className="skill-default-row">
        <div>
          <strong>{item.displayName}</strong>
          <small>{source} · {item.slug}{item.version && " · v" + item.version} · {item.archived
            ? (zh ? "已归档，创建时跳过" : "Archived, skipped on creation")
            : item.platform ? (zh ? "平台提供" : "Provided by platform")
            : (zh ? "已安装" : "Installed")}</small>
        </div>
        <label>
          <input type="checkbox" checked={item.enabled} disabled={busy || !!pending || !editable(item)}
            aria-label={[item.displayName, source, item.slug, title].join(" · ")}
            onChange={event => onSave(defaultChange(item, event.target.checked))} />
          {item.platform ? (zh ? "平台默认" : "Platform default") : (zh ? "默认使用" : "Use by default")}
        </label>
        {state.saved === item.installId && <small role="status">{zh ? "默认选择已保存。" : "Default saved."}</small>}
        {intent && <div role="alert" className="skills-banner is-error">
          <span>{conflict
            ? (zh ? `已刷新设置。当前为${toggle(item.enabled)}，你的选择为${toggle(intent.enabled)}。`
              : `Settings refreshed. Current value is ${toggle(item.enabled)}. Your choice was ${toggle(intent.enabled)}.`)
            : (zh ? `未能确认保存结果。你的选择为${toggle(intent.enabled)}。`
              : `Save could not be confirmed. Your choice was ${toggle(intent.enabled)}.`)}</span>
          {editable(item) && intent.enabled !== item.enabled && <button className="dashboard-v2-button-primary"
            type="button" disabled={busy} onClick={() => onSave(defaultChange(item, intent.enabled, intent))}>
            {conflict ? (zh ? "确认修改" : "Confirm change") : (zh ? "重试保存" : "Retry save")}
          </button>}
          <button className="dashboard-v2-button-secondary" type="button" disabled={busy}
            onClick={conflict ? onDismiss : onReload}>
            {conflict ? (zh ? "保留当前设置" : "Keep current") : (zh ? "核对当前设置" : "Check current value")}
          </button>
        </div>}
      </div>;
    })}
  </section>;
}
