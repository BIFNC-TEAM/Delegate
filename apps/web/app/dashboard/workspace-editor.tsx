"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { agentsSwitch, type AgentsForm, type AgentsScope, type AgentsDiagnostic } from "@delegate/web-data/workspace-agents";
import type { Locale } from "@delegate/web-ui";
import { fieldLabel, sourceLabel, WorkspaceFields, WorkspaceOutline } from "./workspace-editor-fields";
import {
  applySavedScope, restoreDraftContent, editFields, isChanged, previewWorkspace, scopes, workspaceSave, type WorkspaceSnapshot,
} from "./workspace-editor-state";
import { guardWorkspaceHistory } from "./dashboard-history-tracker";
import { SharedImpact } from "./workspace-impact";
import { InstructionTrial } from "./workspace-trial";
import { LiveInstructions } from "./workspace-live";
import "./workspace-editor.css";

type EditorProps = {
  releaseEpoch?: number;
  onEditing?: (active: boolean) => void;
  onSaved?: () => void;
  toneSaving?: boolean;
  slug: string;
  locale: Locale;
  // Publication controls must obtain their own server preview. This editor
  // exposes the current inputs, never an authorization to apply them.
  renderActions?: (input: { scope: AgentsScope; draft: WorkspaceSnapshot; disabled: boolean }) => ReactNode;
};

const endpoint = (slug: string) => "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/workspace";

async function readWorkspace(slug: string, signal?: AbortSignal): Promise<WorkspaceSnapshot | null> {
  const response = await fetch(endpoint(slug), { cache: "no-store", signal: signal ?? null });
  const data = await response.json();
  if (!response.ok && data?.code === "WORKSPACE_SETUP_INCOMPLETE") return null;
  if (!response.ok || typeof data?.published !== "boolean" || !scopes.every(scope =>
    typeof data[scope]?.text === "string" && typeof data.selection?.[scope] === "boolean"
    && (data[scope].revisionId === null || typeof data[scope].revisionId === "string"))) {
    throw new Error("Workspace unavailable");
  }
  return data;
}

export function WorkspaceEditor({ onIncomplete, ...props }: EditorProps & { onIncomplete: (slug: string) => void }) {
  const [initial, setInitial] = useState<WorkspaceSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    readWorkspace(props.slug, controller.signal).then(snapshot => {
      if (controller.signal.aborted) return;
      if (snapshot) setInitial(snapshot);
      else onIncomplete(props.slug);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt, props.slug, props.releaseEpoch, onIncomplete]);

  if (initial) return <WorkspaceDraftEditor {...props} initial={initial} />;
  const zh = props.locale === "zh";
  return failed ? <div role="alert">
    {zh ? "无法读取工作指令，请核对权限或重试。" : "Cannot load instructions. Check access or retry."}
    <button type="button" className="button-secondary" onClick={() => {
      setFailed(false);
      setAttempt(attempt + 1);
    }}>{zh ? "重试" : "Retry"}</button>
  </div> : null;
}

function fileState(text: string, zh: boolean) {
  const status = agentsSwitch(text);
  if (status === null) return zh ? "首行错误" : "Invalid first line";
  const empty = !text.slice(3).trim();
  if (status) return empty ? (zh ? "已启用，内容为空" : "On, empty") : (zh ? "已启用" : "On");
  return empty ? (zh ? "已关闭，内容为空" : "Off, empty") : (zh ? "已关闭，保留正文" : "Off, content retained");
}

function useWorkspaceLeaveGuard(dirty: boolean, slug: string, zh: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const prompt = zh ? "工作指令尚未保存。确定离开并放弃修改？" : "Leave and discard unsaved instructions?";
    // Subsections keep the editor mounted. Switching representatives or
    // leaving the module via Next links would discard both in-memory files.
    function leavesEditor(destination: URL) {
      return destination.pathname !== location.pathname || destination.searchParams.get("view") !== "representatives"
        || destination.searchParams.get("rep") !== slug;
    }
    function guardLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const anchor = event.target instanceof Element && event.target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      const destination = new URL(anchor.href);
      if (destination.origin === location.origin && leavesEditor(destination) && !window.confirm(prompt)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
    function guardCreation(event: SubmitEvent) {
      if (event.target instanceof HTMLFormElement && event.target.matches(".representative-create-form")
        && !window.confirm(prompt)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    const removeHistoryGuard = guardWorkspaceHistory(window, url => !leavesEditor(url) || window.confirm(prompt));
    document.addEventListener("click", guardLink, true);
    document.addEventListener("submit", guardCreation, true);
    window.addEventListener("beforeunload", warn);
    return () => {
      removeHistoryGuard();
      document.removeEventListener("click", guardLink, true);
      document.removeEventListener("submit", guardCreation, true);
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty, slug, zh]);
}

function diagnosticMessage(item: AgentsDiagnostic, zh: boolean) {
  if (zh) return item.message;
  switch (item.code) {
    case "switch": return "The first line must contain only [开] or [关].";
    case "suffix": return "Check the switch and inheritance syntax at the end of this heading.";
    case "duplicate": return "Duplicate heading. The first enabled heading supplies the body.";
    case "base": return item.scope === "owner"
      ? "Shared fields cannot be resolved. This block will supply no inherited values."
      : "The form is read-only. Enabled content will be sent as written, including any inheritance syntax.";
    case "reference": return "The selected source is missing, disabled or cannot supply this value.";
    case "source": return "Unable to verify the selected file or access.";
  }
}

export function WorkspaceDraftEditor({ initial, slug, locale, releaseEpoch, renderActions, onEditing, onSaved, toneSaving }: EditorProps & { initial: WorkspaceSnapshot }) {
  const zh = locale === "zh";
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [tab, setTab] = useState<"form" | AgentsScope>("form");
  const scope = tab === "form" ? "representative" : tab;
  const [strict, setStrict] = useState(false);
  const [invalid, setInvalid] = useState<AgentsForm | null>(null);
  const [applying, setApplying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [conflicts, setConflicts] = useState<Partial<Record<AgentsScope, WorkspaceSnapshot>>>({});
  const [backups, setBackups] = useState<Partial<Record<AgentsScope, WorkspaceSnapshot>>>({});
  const retry = useRef<Partial<Record<AgentsScope, ReturnType<typeof workspaceSave>>>>({});
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [target, setTarget] = useState<number | null>(null);
  const changed = (source: AgentsScope) => isChanged(saved, draft, source) || (source === "representative" && !!invalid);
  const dirty = scopes.some(changed);
  const preview = useMemo(() => previewWorkspace(draft, scope, strict ? "strict" : "loose"), [draft, scope, strict]);
  const { file, merged, diagnostics } = preview;
  const name = (source: AgentsScope) => sourceLabel(source, zh);
  const lineLabel = (line: number) => zh ? "第 " + line + " 行" : "Line " + line;
  const conflict = conflicts[scope];
  const backup = backups[scope];

  const needsAttention = dirty || scopes.some(item => !!backups[item] || !!conflicts[item]);
  useWorkspaceLeaveGuard(needsAttention, slug, zh);
  useEffect(() => {
    onEditing?.(needsAttention || saving || applying);
    return () => onEditing?.(false);
  }, [needsAttention, saving, applying, onEditing]);

  useEffect(() => {
    if (!notice || notice.error) return;
    const timeout = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    const input = textarea.current;
    if (!input || !target) return;
    const rows = input.value.split("\n");
    const start = rows.slice(0, target - 1).reduce((size, row) => size + row.length + 1, 0);
    input.focus();
    input.setSelectionRange(start, start + (rows[target - 1]?.length ?? 0));
    input.scrollTop = Math.max(0, (target - 3) * parseFloat(getComputedStyle(input).lineHeight));
    setTarget(null);
  }, [target]);

  function switchTab(next: typeof tab, line?: number) {
    setTab(next);
    setTarget(line ?? null);
    setStrict(false);
    setNotice(null);
  }

  function changeText(text: string) {
    setDraft({ ...draft, [scope]: { ...draft[scope], text } });
    setNotice(null);
  }

  async function save() {
    if (saving || invalid || conflict || !changed(scope)) return;
    setSaving(true);
    setNotice(null);
    try {
      const request = workspaceSave(draft, scope, retry.current[scope]);
      retry.current[scope] = request;
      const response = await fetch(endpoint(slug), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
      });
      if (response.status === 409) {
        const latest = await readWorkspace(slug);
        if (!latest) throw new Error();
        setConflicts({ ...conflicts, [scope]: latest });
        return;
      }
      if (!response.ok) throw new Error();
      const { revisionId } = await response.json();
      if (typeof revisionId !== "string" || !revisionId) throw new Error();
      const next = { ...draft, [scope]: { ...draft[scope], revisionId } };
      setDraft(next);
      setSaved(applySavedScope(saved, next, scope));
      onSaved?.();
      setBackups({ ...backups, [scope]: undefined });
      delete retry.current[scope];
      setNotice({ error: false, text: name(scope) + (zh ? "草稿已保存，线上未变。" : " draft saved. Live settings are unchanged.") });
    } catch {
      setNotice({ error: true, text: zh ? "无法确认保存结果。已保留输入，请核对权限或重试。" : "Save unconfirmed. Your edits are here. Check access or retry." });
    } finally {
      setSaving(false);
    }
  }

  function recover(latest: WorkspaceSnapshot) {
    setBackups({ ...backups, [scope]: draft });
    setSaved(applySavedScope(saved, latest, scope));
    setDraft(applySavedScope(draft, latest, scope));
    onSaved?.();
    setConflicts({ ...conflicts, [scope]: undefined });
    delete retry.current[scope];
    switchTab(scope);
  }

  function comparison(snapshot: WorkspaceSnapshot) {
    return <>
      {scope === "representative" && <p>{scopes.map(item => name(item) + " · " +
        (snapshot.selection[item] ? (zh ? "已选" : "Selected") : (zh ? "未选" : "Excluded"))).join(" / ")}</p>}
      <pre>{snapshot[scope].text}</pre>
    </>;
  }

  return <details className="workspace-editor representative-config-form">
    <summary>
      <strong>{zh ? "工作指令 · 基础配置与高级配置" : "Instructions · Basics & advanced"}</strong>
      <span>{dirty ? (zh ? "未保存" : "Unsaved") : "AGENTS.md"}</span>
    </summary>
    <fieldset disabled={saving || applying || toneSaving} aria-busy={saving || applying}>
      <p>{zh ? "基础表单和代表文件共用一份草稿。指令不改变公开介绍、授权或审批。平台 SYSTEM.md 始终生效。"
        : "The form and representative file share a draft. Instructions cannot change public profiles, permissions or approvals. Platform SYSTEM.md always applies."}</p>
      <div className="workspace-row" role="group" aria-label={zh ? "编辑范围" : "Editing scope"}>
        {(["form", ...scopes] as const).map(item =>
          <button key={item} type="button" className="button-secondary" aria-pressed={tab === item}
            disabled={!!invalid && item !== "form"} onClick={() => switchTab(item)}>
            {item === "form" ? (zh ? "基础表单" : "Basic form") : name(item) + " AGENTS.md"}
            {item !== "form" && changed(item) ? (zh ? " · 未保存" : " · Unsaved") : ""}
          </button>)}
      </div>
      {scope === "representative" ? <div>
        <strong>{zh ? "本代表选用的整份文件" : "Files selected for this representative"}</strong>
        <div className="workspace-row">{scopes.map(item => <label key={item}>
          <input type="checkbox" checked={draft.selection[item]} onChange={event => {
            setDraft({ ...draft, selection: { ...draft.selection, [item]: event.target.checked } });
            setNotice(null);
          }} />
          {name(item)} · {fileState(draft[item].text, zh)}
        </label>)}</div>
      </div> : <p>{zh ? "这里修改 Owner 共享文件。各代表分别选用整份文件，保存草稿不会改变任何代表的线上指令。"
        : "Edit the shared Owner file here. Each representative selects the complete file. Saving leaves all live instructions unchanged."}</p>}

      {tab === "form" ? file.form && agentsSwitch(draft.representative.text) !== null ? <WorkspaceFields
        form={invalid ?? file.form} locale={locale} preview={invalid ? null : merged}
        onChange={form => {
          const text = editFields(draft.representative.text, form);
          setInvalid(text === null ? form : null);
          if (text !== null) changeText(text);
        }} /> : <div>
          <p>{zh ? "表单只读。请在代表文件中核对首行开关和五项基础配置，修正后表单自动恢复。"
            : "The form is read-only. Check the first line and the five basic fields in the representative file to restore editing."}</p>
          <button type="button" className="button-secondary" onClick={() => switchTab("representative")}>
            {zh ? "编辑代表文件" : "Edit representative file"}
          </button>
        </div> : <>
          <p>{zh ? "首行单独写 [开] 或 [关]。在一至三级标题末尾加 [关] 可暂停该段和子项，省略时默认开启。"
            : "Use [开] or [关] on line one. End a level 1–3 heading with [关] to pause its branch. Headings default to on."}</p>
          <details>
            <summary>{zh ? "基础配置格式示例" : "Example of basic field syntax"}</summary>
            <p>{scope === "owner"
              ? (zh ? "共享文件可只写部分键。代表需要按键明确继承。" : "Shared files may supply a subset of fields for explicit inheritance.")
              : (zh ? "代表须保留全部五个键。继承时可把单个值替换为 {继承: Owner} 或 {继承: 最近上级}。"
                : "Keep all five keys. To inherit a value, replace it with {继承: Owner} or {继承: 最近上级}.")}</p>
            <pre>{["[开]", "# 基础配置", "```yaml", "名称: 咨询助手", "职责: 解答售后问题", "语气: 简洁",
              "回复语言: [zh-CN, en]", "转人工用语: 请等待人工确认", "```"].join("\n")}</pre>
          </details>
          <WorkspaceOutline key={scope} modules={file.modules} zh={zh} jump={setTarget} />
          <textarea ref={textarea} className="text-input workspace-code" aria-label={name(scope) + " AGENTS.md"}
            spellCheck={false} wrap="off" rows={14} value={draft[scope].text} onChange={event => changeText(event.target.value)} />
          <div className="workspace-row">
            <span>{fileState(draft[scope].text, zh)}</span>
            <button type="button" className="button-secondary" disabled={agentsSwitch(draft[scope].text) === null}
              onClick={() => {
                if (window.confirm(zh ? "清空本文件正文？保留首行开关和来源选择。" : "Clear this file’s body and keep its switch and selections?")) {
                  changeText(draft[scope].text.slice(0, 3));
                }
              }}>{zh ? "清空正文" : "Clear body"}</button>
          </div>
        </>}

      {invalid ? <div role="alert">
        {zh ? "请补全所有字段和语言，或还原本次未完成的输入后再切换。" : "Complete all fields and languages or undo the incomplete input before switching."}
        <button className="button-secondary" type="button" onClick={() => setInvalid(null)}>
          {zh ? "还原未完成输入" : "Undo incomplete input"}
        </button>
      </div> : <>
        <div className="workspace-row">
          <button className="button-secondary" type="button" aria-pressed={strict} onClick={() => setStrict(!strict)}>
            {strict ? (zh ? "返回宽松检查" : "Use normal check") : (zh ? "严格检查" : "Strict check")}
          </button>
          {strict && <span role="status">{file.ok && merged.ok
            ? (zh ? "严格检查通过" : "Strict check passed")
            : (zh ? "检查未通过，可保留草稿" : "Check failed. You can still save a draft.")}</span>}
        </div>
        {diagnostics.map((item, index) => item.scope === "group" ? null :
          <div className="workspace-issue" key={index} data-severity={item.severity}>
            <button type="button" className="workspace-link" onClick={() => {
              if (item.scope !== "group") switchTab(item.scope, item.line);
            }}>
              {name(item.scope)} · {lineLabel(item.line)} {item.path?.join(" / ")} {item.key && fieldLabel(item.key, locale)}
            </button>
            <span>{item.severity === "error" ? (zh ? "错误" : "Error") : (zh ? "提示" : "Warning")} · {diagnosticMessage(item, zh)}</span>
          </div>)}
        <details className="workspace-preview">
          <summary>{zh ? "合并预览与来源" : "Combined preview and sources"}</summary>
          <p>{zh ? "按当前页面两份草稿和来源选择预览，包含未保存的修改。线上配置须另行确认。"
            : "Preview uses both drafts and selections, including unsaved changes. Live changes need separate confirmation."}</p>
          {merged.ok ? <>
            <pre>{merged.text || (zh ? "没有加载工作区指令。" : "No workspace instructions selected for loading.")}</pre>
            {merged.sources.map((source, index) =>
              <button key={index} className="workspace-link" type="button" onClick={() => switchTab(source.scope, source.line)}>
                {source.path.join(" / ") || (zh ? "首段" : "Preamble")} {source.key && fieldLabel(source.key, locale)}
                {" · "}{name(source.scope)} · {lineLabel(source.line)}
              </button>)}
          </> : <p>{zh ? "请先修正已选文件中的错误，再预览。" : "Resolve the selected files’ errors to preview."}</p>}
        </details>
      </>}

      <DraftHistory key={JSON.stringify([slug, scope, saved[scope].revisionId])} slug={slug} zh={zh}
        scope={scope} currentId={saved[scope].revisionId} blocked={!!invalid || !!conflict || changed(scope)}
        restore={entry => {
          setDraft(restoreDraftContent(draft, scope, entry));
          setNotice(null);
          switchTab(scope);
        }} />

      {conflict && <div role="alert">
        <strong>{zh ? "草稿已在别处更新，保留了你的输入。请核对最新内容。" : "Draft changed elsewhere. Your input is preserved. Review the latest draft."}</strong>
        {comparison(conflict)}
        <button type="button" className="button-secondary" onClick={() => recover(conflict)} disabled={!!invalid}>
          {zh ? "以最新草稿继续，保留原输入供对照" : "Edit latest draft and keep my input for comparison"}
        </button>
      </div>}
      {backup && <details>
        <summary>{zh ? "对照之前未保存的输入" : "Compare previous unsaved input"}</summary>
        <p>{zh ? "请手动合并需要保留的内容。再次保存后将移除此对照。" : "Copy over any edits you want to keep. This comparison closes after saving."}</p>
        {comparison(backup)}
        <button type="button" className="button-secondary" onClick={() => { setBackups({ ...backups, [scope]: undefined }); onSaved?.(); }}>
          {zh ? "放弃对照内容" : "Discard comparison"}
        </button>
      </details>}
      <div className="workspace-row">
        <button className="button-primary" disabled={!changed(scope) || !!invalid || !!conflict} type="button" onClick={save}>
          {saving ? (zh ? "保存中…" : "Saving…") : (zh ? "保存" + name(scope) + "草稿" : "Save draft · " + name(scope))}
        </button>
        {renderActions?.({ scope, draft, disabled: !!invalid || !!conflict || !merged.ok || saving })}
      </div>
      {scope === "owner" && !changed(scope) && !conflict && saved.owner.revisionId && <SharedImpact
        key={JSON.stringify([slug, saved.owner.revisionId])} revisionId={saved.owner.revisionId}
        zh={zh} url={endpoint(slug)} busy={applying} setBusy={setApplying} />}
      {scope === "representative" && !invalid && !conflict && merged.ok && !changed(scope)
        && (!saved.selection.owner || !changed("owner")) && saved.representative.revisionId && <InstructionTrial
          key={JSON.stringify([slug, saved.representative.revisionId, saved.selection.owner && saved.owner.revisionId])}
          revisionId={saved.representative.revisionId} ownerRevisionId={saved.selection.owner ? saved.owner.revisionId : null}
          zh={zh} url={endpoint(slug)} setBusy={setApplying} />}
      {scope === "representative" && initial.live && !changed(scope) && !conflict && saved.representative.revisionId && <LiveInstructions
        key={JSON.stringify([slug, releaseEpoch, saved.representative.revisionId])} revisionId={saved.representative.revisionId}
        locale={locale} url={endpoint(slug)} busy={applying} setBusy={setApplying} onConfirmed={onSaved} />}
    </fieldset>
    {notice && <div className="representative-config-notification-viewport">
      <div className={"representative-config-notification " + (notice.error ? "is-error" : "is-success")} role={notice.error ? "alert" : "status"}>
        <span className="representative-config-notification-mark" aria-hidden="true">{notice.error ? "!" : "✓"}</span>
        <span>{notice.text}</span>
        <button className="representative-config-notification-close" type="button" aria-label={zh ? "关闭提示" : "Dismiss"}
          onClick={() => setNotice(null)}>×</button>
      </div>
    </div>}
  </details>;
}

type HistoryItem = {
  revisionId: string; sequence: number; createdAt: string; text: string;
  selection?: WorkspaceSnapshot["selection"];
};

function DraftHistory({ slug, zh, scope, currentId, blocked, restore }: {
  slug: string; zh: boolean; scope: AgentsScope; currentId: string | null; blocked: boolean;
  restore: (entry: HistoryItem) => void;
}) {
  const [page, setPage] = useState<{ items: HistoryItem[]; before: number | null }>();
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");

  async function load() {
    if (state === "loading") return;
    setState("loading");
    const params = new URLSearchParams({ history: scope });
    if (page?.before) params.set("before", String(page.before));
    try {
      const response = await fetch(endpoint(slug) + "?" + params, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const next = await response.json();
      if (!Array.isArray(next?.items)) throw new Error();
      setPage({ items: [...(page?.items ?? []), ...next.items], before: next.before });
      setState("idle");
    } catch {
      setState("failed");
    }
  }

  return <details className="workspace-preview" onToggle={event => {
    if (event.currentTarget.open && !page) void load();
  }}>
    <summary>{sourceLabel(scope, zh)} · {zh ? "草稿历史" : "Draft history"}</summary>
    {state === "loading" && <p role="status">{zh ? "加载中…" : "Loading…"}</p>}
    {state === "failed" && <p role="alert">{zh ? "无法读取历史，请重试。" : "History unavailable. Please retry."}</p>}
    {page?.items.length === 0 && <p>{zh ? "还没有保存记录。" : "No saved revisions."}</p>}
    {!!page?.items.length && <p>{blocked
      ? (zh ? "请先处理当前修改，再载入历史内容。" : "Resolve current edits before loading a revision.")
      : (zh ? "载入仅修改编辑区。保存后会新增草稿，线上不变。" : "Loading changes the editor only. Saving creates a draft and leaves live settings unchanged.")}</p>}
    {page?.items.map(entry => <details key={entry.revisionId}>
      <summary>#{entry.sequence} · {new Date(entry.createdAt).toLocaleString(zh ? "zh-CN" : "en")}
        {entry.revisionId === currentId && (zh ? " · 当前草稿" : " · Current draft")}</summary>
      {entry.selection && <p>{zh ? "选用来源" : "Selected sources"} · {scopes.filter(key => entry.selection![key])
        .map(key => sourceLabel(key, zh)).join(" / ") || (zh ? "无" : "None")}</p>}
      <pre>{entry.text}</pre>
      {entry.revisionId !== currentId && <button type="button" className="button-secondary" disabled={blocked}
        onClick={() => restore(entry)}>{zh ? "载入编辑区" : "Load into editor"}</button>}
    </details>)}
    {(state === "failed" || !!page?.before) && <button type="button" className="workspace-link"
      disabled={state === "loading"} onClick={load}>{state === "failed" ? (zh ? "重试" : "Retry")
        : (zh ? "更早的记录" : "Older revisions")}</button>}
  </details>;
}
