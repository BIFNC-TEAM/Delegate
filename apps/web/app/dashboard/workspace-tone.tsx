"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LiveInstructions } from "./workspace-live";

type Tone = {
  value: string | null;
  source: "owner" | "representative" | null;
  editable: boolean;
  revision: string;
  live: boolean;
};
export type ToneEdit = { value: string; expectedRevision: string; operationId: string };
export type ToneControl = ReturnType<typeof useWorkspaceTone>;

export function toneSource(tone: Tone) {
  return tone.source === "owner" ? "继承自 Owner" : tone.source === "representative" ? "当前代表" : "未启用";
}

// A tone is a field of the representative's AGENTS.md. Never put it in a
// profile PATCH or replace an advanced editor with unsaved input.
export function useWorkspaceTone(slug: string | null, knowledgeRevision: number | undefined, releaseEpoch: number) {
  const [version, setVersion] = useState(0);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [editorBusy, setEditorBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; url: string; tone: Tone }>();
  const [edit, setEdit] = useState<ToneEdit>();
  const pending = useRef(false);
  const editorBasis = JSON.stringify([slug, knowledgeRevision, releaseEpoch]);
  const mountedBasis = useRef(editorBasis);
  const url = "/api/dashboard/representatives/" + encodeURIComponent(slug ?? "") + "/workspace";
  const key = JSON.stringify([slug, knowledgeRevision, releaseEpoch, version]);
  const current = loaded?.key === key ? loaded.tone : undefined;
  const reload = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => { setEdit(undefined); setEditorBusy(false); }, [slug]);
  // A profile save can reveal a workspace revision written in another tab.
  // Keep the hidden advanced editor in sync unless it owns unsaved input.
  useEffect(() => {
    if (editorBusy || saving || mountedBasis.current === editorBasis) return;
    mountedBasis.current = editorBasis;
    setEditorEpoch(v => v + 1);
  }, [editorBasis, editorBusy, saving]);
  useEffect(() => {
    if (!slug) return;
    const controller = new AbortController();
    setFailed(false);
    void fetch(url + "/tone", { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const tone: Tone = await response.json();
      if (!tone.revision || typeof tone.editable !== "boolean") throw new Error();
      if (!controller.signal.aborted) setLoaded({ key, url, tone });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [key, slug, url]);

  function refreshEditors() {
    // Saving disables the other editor until this request completes.
    // A manual reload must never replace an advanced draft or its backup.
    if (!editorBusy) setEditorEpoch(v => v + 1);
    reload();
  }

  async function save(change: ToneEdit) {
    if (editorBusy || pending.current || (edit && edit !== change))
      throw new Error("请先处理基础信息或高级设置中尚未保存的指令。");
    if (!slug || !current?.editable || current.revision !== change.expectedRevision)
      throw new Error("指令来源或草稿已变化，请重新核对后再修改。");
    setSaving(true);
    pending.current = true;
    try {
      const response = await fetch(url + "/tone", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
      });
      if (response.status === 409) {
        refreshEditors();
        throw new Error("草稿或线上指令已有变化。输入已保留，请重新核对。");
      }
      if (response.status === 401 || response.status === 403) throw new Error("请重新登录并核对管理权限。");
      if (!response.ok) throw new Error("语气未能保存，请核对工作指令的格式和开关。");
      const { revisionId } = await response.json();
      if (!revisionId || typeof revisionId !== "string") throw new Error("没有收到保存回执，请核对草稿后重试。");
      setEdit(undefined);
      refreshEditors();
      return revisionId;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  // Keep a mounted confirmation receipt while the post-confirmation GET
  // refreshes its revision. The server still validates every preview.
  const live = current?.live ?? (loaded?.url === url && loaded.tone.live);
  return { current, live, editorBusy, setEditorBusy, editorEpoch, edit, setEdit, failed, saving, url, save, reload, refreshEditors };
}

export function ToneActivation({ control, revisionId }: { control: ToneControl; revisionId: string }) {
  const [busy, setBusy] = useState(false);
  return <fieldset disabled={busy || control.saving || control.editorBusy || !!control.edit} className="d-basic-fieldset">
    <p>生效前请核对当前代表的完整工作指令，包括其他已保存的指令修改。知识和技能补充保持线上内容。</p>
    <LiveInstructions revisionId={revisionId} locale="zh" url={control.url} busy={busy}
      setBusy={setBusy} onConfirmed={control.reload} />
  </fieldset>;
}

export function ToneField({ control }: { control: ToneControl }) {
  const { current, edit, setEdit, editorBusy, saving } = control;
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState<string>();
  const stale = edit && current && edit.expectedRevision !== current.revision;
  const disabled = saving || editorBusy || !current?.editable || !!stale;
  return <div className="d-field">
    <label htmlFor="owner-config-tone" className="d-label">对外代理表达风格</label>
    <textarea rows={2} maxLength={600} id="owner-config-tone"
      disabled={disabled} value={edit?.value ?? current?.value ?? ""}
      onChange={e => {
        if (!current) return;
        setSaved(undefined);
        setNotice("");
        setEdit(e.target.value === current.value ? undefined : {
          value: e.target.value, expectedRevision: current.revision, operationId: crypto.randomUUID(),
        });
      }} />
    {control.failed ? <button type="button" className="d-button" onClick={control.refreshEditors}>重新读取工作指令</button>
      : !current ? <small>正在读取工作指令…</small>
      : <small>{toneSource(current)} · {editorBusy ? "请先处理高级设置中的未保存修改。"
        : !current.editable ? "请在高级设置核对指令来源、开关和基础配置格式。"
        : "语气单独保存到本代表的 AGENTS.md，其他资料保持不变。"}</small>}
    {stale && <p role="alert">工作指令已变化。当前值为“{current.value}”。请保留需要的输入，载入最新内容后再修改。</p>}
    {edit && <div className="d-row">
      <button type="button" className="d-button" disabled={disabled || !edit.value.trim()} onClick={async () => {
        try {
          setSaved(await control.save(edit));
          setNotice("语气草稿已保存，线上未变。");
        } catch (error) { setNotice(error instanceof Error && !(error instanceof TypeError)
          ? error.message : "无法确认保存结果，输入已保留。"); }
      }}>保存语气草稿</button>
      <button type="button" className="d-button" disabled={saving}
        onClick={() => { setEdit(undefined); setNotice(""); control.refreshEditors(); }}>放弃输入并重新读取</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {saved && control.live && <ToneActivation key={saved} control={control} revisionId={saved} />}
  </div>;
}
