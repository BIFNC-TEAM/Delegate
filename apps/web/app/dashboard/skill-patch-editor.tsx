"use client";

import { useEffect, useRef, useState } from "react";
import type { PatchDraft } from "@delegate/web-data/workspace-patches";
import { LiveInstructions } from "./workspace-live";
import { SharedImpact } from "./workspace-impact";
import "./workspace-editor.css";

type Tab = "preview" | "owner" | "representative";
type Props = { releaseEpoch?: number; slug: string; installId: string; zh: boolean; onSaved?: () => void; onDirty?: (installId: string, dirty: boolean) => void };

export function SkillPatchEditor({ slug, installId, zh, onSaved, onDirty, releaseEpoch = 0 }: Props) {
  const workspace = "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/workspace";
  const url = workspace + "/skills/" + encodeURIComponent(installId);
  const [tab, setTab] = useState<Tab>("preview");
  const [draft, setDraft] = useState<PatchDraft>();
  const [previewEpoch, setPreviewEpoch] = useState(releaseEpoch);
  const [text, setText] = useState("");
  const [owner, setOwner] = useState(false);
  const [choice, setChoice] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const [saved, setSaved] = useState(false);
  const retry = useRef<{ body: string; operationId: string } | null>(null);
  const current = draft?.items[0];
  const dirty = !!draft && (text !== (current?.text ?? draft.fallback ?? "") ||
    choice !== draft.useLocal || owner !== draft.useOwner);
  const labels = zh ? { preview: "组合预览", owner: "Owner 共享补充", representative: "本代表补充" }
    : { preview: "Preview", owner: "Owner additions", representative: "Representative additions" };
  const local = tab === "representative";
  const useLocal = choice ?? !!text.trim();
  const discard = () => !dirty || window.confirm(zh ? "放弃未保存的技能补充？" : "Discard unsaved skill additions?");

  useEffect(() => {
    onDirty?.(installId, dirty || busy);
    return () => onDirty?.(installId, false);
  }, [onDirty, installId, dirty, busy]);

  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    const link = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      if (new URL(anchor.href).origin === location.origin &&
        !window.confirm(zh ? "技能补充尚未保存。确定离开？" : "Leave with unsaved additions?")) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", link, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", link, true);
    };
  }, [dirty, zh]);

  async function read(scope: Tab, before?: number, target: string | null | undefined = draft?.onlineVersionId) {
    const params = new URLSearchParams({ scope });
    if (before) params.set("before", String(before));
    if (target) params.set("onlineVersionId", target);
    const res = await fetch(url + "?" + params, { cache: "no-store" });
    if (!res.ok) throw new Error();
    const next: PatchDraft = await res.json();
    if (before && draft) {
      setDraft({ ...draft, before: next.before, items: [...draft.items, ...next.items] });
      return;
    }
    setPreviewEpoch(releaseEpoch);
    setTab(scope);
    setDraft(next);
    setChoice(next.useLocal);
    setOwner(next.useOwner);
    setText(next.items[0]?.text ?? next.fallback ?? "");
    retry.current = null;
  }

  async function open(scope: Tab, before?: number, target?: string | null) {
    if (busy || (!before && !discard())) return;
    setBusy(true);
    setProblem(false);
    setSaved(false);
    try { await read(scope, before, target); }
    catch { setProblem(true); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!draft || busy || !dirty || tab === "preview") return;
    setBusy(true);
    setProblem(false);
    setSaved(false);
    try {
      const payload = { scope: tab, text, onlineVersionId: draft.onlineVersionId,
        ...(local && draft.onlineVersionId ? { useOwner: owner } : {}), releaseId: draft.releaseId, expectedRevision: current?.revisionId ?? null,
        ...(local ? { expectedChoice: draft.choiceRevision, ...(choice !== null ? { useLocal: choice } : {}) } : {}) };
      const body = JSON.stringify(payload);
      if (retry.current?.body !== body) retry.current = { body, operationId: crypto.randomUUID() };
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, operationId: retry.current.operationId }) });
      if (!res.ok) throw new Error();
      onSaved?.();
      await read("preview");
      setSaved(true);
    } catch { setProblem(true); }
    finally { setBusy(false); }
  }

  return <div className="workspace-editor">
    <fieldset disabled={busy}>
      <div className="workspace-row">
        {(["preview", "owner", "representative"] as const).map(scope =>
          <button type="button" className="button-secondary" key={scope} aria-pressed={!!draft && scope === tab}
            onClick={() => void open(scope)}>{labels[scope]}</button>)}
      </div>
      {problem && <p role="alert">{zh ? "未能确认操作。请保留输入，检查权限、技能版本和最新草稿。" : "Could not confirm the operation. Keep your text and check access, version and draft."}</p>}
      {saved && <p role="status">{zh ? "已保存到草稿，线上未变。" : "Draft saved. Live settings are unchanged."}</p>}
      {draft && <small>SKILL.patch.md · v{draft.version}</small>}
      {draft?.online && <button className="button-secondary" type="button"
        onClick={() => void open("preview", undefined, draft.online!.versionId)}>
        {zh ? "编辑线上技能补充" : "Edit live additions"} · v{draft.online.version}
      </button>}
      {draft?.onlineVersionId && <div className="workspace-row">
        <strong>{zh ? "正在编辑线上技能的补充，升级草稿会保留。" : "Editing the live skill. The upgrade draft is preserved."}</strong>
        <button className="button-secondary" type="button" onClick={() => void open("preview", undefined, null)}>
          {zh ? "返回升级草稿" : "Back to upgrade draft"}
        </button>
      </div>}
      {draft && tab === "preview" && previewEpoch !== releaseEpoch &&
        <p role="status">{zh ? "正式版本已变更，请重新点击组合预览。" : "The release changed. Open Preview again."}</p>}
      {draft && (tab !== "preview" || previewEpoch === releaseEpoch) && (tab === "preview" ? <>
        <p>{zh ? "按使用顺序显示原技能之后的补充。" : "Selected additions in order after the original skill."}</p>
        {draft.comparison && <>
          <strong>{zh ? "上次采用" : "Previously adopted"} · v{draft.comparison.number} · {draft.comparison.version}</strong>
          {draft.comparison.layers.map(segment => <p key={segment.scope} style={{ whiteSpace: "pre-wrap" }}>
            {labels[segment.scope]} · {segment.text}</p>)}
          <strong>{zh ? "当前草稿" : "Current draft"} · {draft.version}</strong>
        </>}
        {!draft.segments.length && <p>{zh ? "没有启用的补充正文。" : "No active additions."}</p>}
        {draft.segments.map(segment => <div key={segment.scope}><strong>{labels[segment.scope]}</strong>
          <p style={{ whiteSpace: "pre-wrap" }}>{segment.text}</p></div>)}
        {draft.canApply && <LiveInstructions url={workspace} locale={zh ? "zh" : "en"} busy={busy} setBusy={setBusy}
          patch={{ installId, releaseId: draft.releaseId, choiceRevision: draft.choiceRevision,
            ...(draft.onlineVersionId ? { onlineVersionId: draft.onlineVersionId } : {}) }} />}
      </> : <>
        {!local && <p>{zh ? "编辑共享草稿。只有选用这份补充的代表会在预览里看到变化。" : "Only representatives using this shared draft see the change in their preview."}</p>}
        {current && current.releaseId !== draft.releaseId && <p role="status">{zh ? "补充来自旧版，请复核" : "Review additions from"} v{current.version}</p>}
        <label>{labels[tab]}
          <textarea className="text-input" rows={5} value={text} onChange={event => { setText(event.target.value); setSaved(false); }} />
        </label>
        <div className="workspace-row">
          {local && draft.onlineVersionId && <label><input type="checkbox" checked={owner} onChange={event => setOwner(event.target.checked)} />
            {zh ? "采用此版本的 Owner 补充" : "Use Owner additions for this version"}</label>}
          {local && <label><input type="checkbox" checked={useLocal} onChange={event => setChoice(event.target.checked)} />
            {zh ? "采用本代表补充" : "Use this addition"}</label>}
          <button className="button-secondary" type="button" onClick={() => setText("")}>{zh ? "清空本层" : "Clear this layer"}</button>
          <button className="button-primary" type="button" disabled={!dirty} onClick={() => void save()}>{zh ? "保存补充草稿" : "Save draft"}</button>
        </div>
        {!local && !dirty && current && <SharedImpact key={current.revisionId} url={workspace} revisionId={current.revisionId}
          installId={installId} zh={zh} busy={busy} setBusy={setBusy} />}
        {draft.items.length > 1 && <details>
          <summary>{zh ? "本层历史" : "Layer history"}</summary>
          {draft.items.slice(1).map(row => <div key={row.revisionId}>
            <small>#{row.sequence} · v{row.version} · {new Date(row.date).toLocaleString(zh ? "zh-CN" : "en")}</small>
            <p style={{ whiteSpace: "pre-wrap" }}>{row.text || (zh ? "空" : "Empty")}</p>
            <button type="button" className="button-secondary" onClick={() => { if (discard()) setText(row.text); }}>
              {zh ? "恢复到编辑框" : "Restore to editor"}
            </button>
          </div>)}
          {draft.before && <button type="button" onClick={() => void open(tab, draft.before!)}>{zh ? "更早记录" : "Older revisions"}</button>}
        </details>}
      </>)}
    </fieldset>
  </div>;
}
