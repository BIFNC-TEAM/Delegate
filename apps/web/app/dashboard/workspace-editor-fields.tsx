import { useRef, useState } from "react";
import type {
  AgentsForm, AgentsInheritance, AgentsKey, AgentsMergeResult, AgentsModule, AgentsScope,
} from "@delegate/web-data/workspace-agents";
import type { Locale } from "@delegate/web-ui";

const labels = {
  name: ["名称", "Name"], roleSummary: ["职责", "Responsibilities"], tone: ["语气", "Tone"],
  languages: ["回复语言", "Reply languages"], handoffMessage: ["转人工用语", "Handoff wording"],
} as const;

export function fieldLabel(key: AgentsKey, locale: Locale) {
  return labels[key][locale === "zh" ? 0 : 1];
}

export function sourceLabel(scope: AgentsScope, zh: boolean) {
  return scope === "owner" ? (zh ? "Owner 共享" : "Shared by Owner") : (zh ? "当前代表" : "This representative");
}

export function WorkspaceFields({ form, preview, locale, onChange }: {
  form: AgentsForm;
  preview: AgentsMergeResult | null;
  locale: Locale;
  onChange: (form: AgentsForm) => void;
}) {
  const zh = locale === "zh";
  const local = useRef<Partial<AgentsForm>>({});
  return <div className="workspace-fields">
    {(Object.keys(labels) as AgentsKey[]).map(key => {
      const label = fieldLabel(key, locale);
      const value = form[key];
      const origin = preview?.sources.find(source => source.key === key);
      const inherited = typeof value === "object" && !Array.isArray(value);
      const effective = preview?.values?.[key];
      const update = (next: AgentsForm[AgentsKey]) => onChange({ ...form, [key]: next });
      return <div className="workspace-field" key={key}>
        <label>
          <strong>{label}</strong>
          <select className="text-input" aria-label={zh ? label + "来源" : label + " source"}
            value={inherited ? value.继承 : "local"} onChange={event => {
              if (!inherited) Object.assign(local.current, { [key]: value });
              const source = event.target.value;
              update(source === "local" ? local.current[key] ?? (key === "languages" ? [""] : "")
                : { 继承: source as AgentsInheritance });
            }}>
            <option value="local">{zh ? "本层填写" : "Enter here"}</option>
            <option value="Owner">{zh ? "继承 Owner" : "Inherit from Owner"}</option>
            <option value="最近上级">{zh ? "继承最近上级" : "Inherit from nearest parent"}</option>
          </select>
        </label>
        <div>
          {Array.isArray(value) ? <>
            {value.map((language, index) => <div className="workspace-language" key={index}>
              <textarea className="text-input" aria-label={label + " " + (index + 1)} rows={1}
                value={language} onChange={event => update(value.map((item, i) => i === index ? event.target.value : item))} />
              <button className="button-secondary" type="button" disabled={value.length === 1}
                aria-label={(zh ? "移除语言 " : "Remove language ") + (index + 1)}
                onClick={() => update(value.filter((_, i) => index !== i))}>×</button>
            </div>)}
            <button type="button" className="button-secondary" onClick={() => update([...value, ""])}>
              {zh ? "添加语言" : "Add language"}
            </button>
          </> : typeof value === "string" ?
            <textarea className="text-input" rows={key === "name" ? 1 : 2} aria-label={label}
              value={value} onChange={event => update(event.target.value)} /> : null}
          <small>{effective && origin
            ? <>{sourceLabel(origin.scope, zh)} · {Array.isArray(effective) ? effective.join(" / ") : effective}</>
            : preview?.ok ? (zh ? "未加载此项" : "Excluded from preview")
              : (zh ? "待修正后预览" : "Resolve issues to preview")}</small>
          {key === "tone" && effective && <small>{zh ? "基础语气只在没有其他明确语气要求时生效。"
            : "The basic tone applies when no other explicit tone is set."}</small>}
        </div>
      </div>;
    })}
    <p>{zh ? "转人工用语只影响表达。能否转接、是否成功取决于服务设置和实际回执。"
      : "Handoff wording cannot grant permission or confirm a transfer."}</p>
  </div>;
}

export function WorkspaceOutline({ modules, zh, jump }: {
  modules: AgentsModule[];
  zh: boolean;
  jump: (line: number) => void;
}) {
  const [search, setSearch] = useState("");
  const matching = modules.filter(module => module.path.join(" / ").toLowerCase().includes(search.trim().toLowerCase()));
  if (!modules.length) return null;
  return <details className="workspace-outline">
    <summary>{zh ? "按标题定位" : "Find heading"} · {modules.length}</summary>
    <input className="text-input" type="search" value={search} onChange={event => setSearch(event.target.value)}
      aria-label={zh ? "搜索标题或上级路径" : "Search titles or parent paths"}
      placeholder={zh ? "搜索标题或上级路径" : "Search titles or parent paths"} />
    <div>
      {matching.map(module => <button key={module.line} className="workspace-link" type="button" onClick={() => jump(module.line)}>
        {zh ? "第 " + module.line + " 行" : "Line " + module.line} · {module.path.join(" / ")} · {" "}
        {module.active ? (zh ? "开启" : "On") : module.enabled ? (zh ? "随上级暂停" : "Paused by parent") : (zh ? "关闭" : "Off")}
      </button>)}
      {!matching.length && <p>{zh ? "未找到匹配标题" : "No matching headings"}</p>}
    </div>
  </details>;
}
