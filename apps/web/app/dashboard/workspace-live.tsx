"use client";

import { useState } from "react";
import type { changeLiveInstructions } from "@delegate/web-data/workspace-live";
import type { Locale } from "@delegate/web-ui";
import { fieldLabel, sourceLabel } from "./workspace-editor-fields";

type Review = Extract<Awaited<ReturnType<typeof changeLiveInstructions>>, { action: "preview" }>;
type Request = { action: "confirm"; versionId: string; previewId: string; operationId: string };

type LiveTarget = { revisionId: string; patch?: never } |
  { revisionId?: never; patch: { installId: string; releaseId: string; choiceRevision: number; onlineVersionId?: string } };

export function LiveInstructions({ revisionId, locale, url, busy, setBusy, patch, onConfirmed }: LiveTarget & {
  onConfirmed?: (() => void) | undefined;
  locale: Locale; url: string; busy: boolean; setBusy: (value: boolean) => void;
}) {
  const zh = locale === "zh";
  const [review, setReview] = useState<Review>();
  const [pending, setPending] = useState<Request>();
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [latest, setLatest] = useState(false);

  async function send(confirm: boolean, useLatest = false) {
    if (busy || (confirm && !pending)) return;
    setBusy(true);
    setError("");
    setDone("");
    if (!confirm) {
      setReview(undefined);
      setPending(undefined);
    }
    try {
      const body = confirm ? pending : patch ? { action: "preview", mode: "patch", ...patch } : {
        action: "preview", mode: "personal", revisionId,
        ...(useLatest ? { owner: "latest" } : {}),
      };
      const response = await fetch(url + "/instructions", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (response.status === 409 || response.status === 403 || response.status === 401) {
        setReview(undefined);
        setPending(undefined);
        setError(response.status === 409
          ? zh ? "草稿或在线版本已变化。请刷新核对后重新预览。" : "The draft or release changed. Refresh and review again."
          : zh ? "请重新登录并核对管理权限。" : "Sign in again and check your access.");
        return;
      }
      if (response.status === 422) {
        const { code, source } = await response.json();
        setReview(undefined);
        setError(code === "WORKSPACE_BUDGET"
          ? (source ? source + " · " : "") + (zh ? "指令和必读内容超出模型容量。请精简后重新预览。" : "Instructions and required material exceed the model limit. Shorten them and preview again.")
          : zh ? "无法核验当前版本的技能或工具，请核对权限和安装状态。" : "Check permissions and installation of the live skills and tools.");
        setPending(undefined);
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!confirm && result.action === "preview" && typeof result.text === "string") {
        setReview(result);
        setLatest(useLatest);
        if (result.previewId) setPending({ action: "confirm", previewId: result.previewId,
          versionId: result.versionId, operationId: crypto.randomUUID() });
      } else if (confirm && result.action === "confirmed" && result.versionId === pending?.versionId) {
        setPending(undefined);
        setReview(undefined);
        onConfirmed?.();
        setDone(result.change === "runtime"
          ? zh ? `本次确认的指令已生效于 v${review?.versionNumber}。请重新预览以核对最新状态。`
            : `Applied to v${review?.versionNumber}. Preview again to check the latest state.`
          : zh ? "已保存选择。实际指令没有变化。" : "Selections saved. Effective instructions are unchanged.");
      } else throw new Error();
    } catch {
      setError(confirm
        ? zh ? "暂时无法确认结果。草稿已保留，可用原确认重试。" : "Result unconfirmed. Your draft is safe. Retry this confirmation."
        : zh ? "无法获取生效预览，请重试。" : "Cannot load the live preview. Please retry.");
    } finally { setBusy(false); }
  }

  return <div className="workspace-preview">
    <div className="workspace-row">
      <button type="button" className="button-secondary" onClick={() => send(false)}>
        {zh ? "预览生效内容" : "Review live changes"}
      </button>
      <span>{patch ? zh ? "只采用该技能勾选的两层补充，其他草稿不变。" : "Apply the selected additions for this skill only."
        : zh ? "只更新工作指令，知识和技能草稿保持不变。" : "Only instructions change. Knowledge and skill drafts stay untouched."}</span>
    </div>
    {review && <>
      <strong>{zh ? "当前正式版本" : "Current release"} v{review.versionNumber}</strong>
      {(review.newerOwner || latest) && <div className="workspace-row">
        <span>{latest ? zh ? "已选择最新整份共享文件" : "Using the entire latest shared file"
          : zh ? "默认沿用已确认的共享文件，另有新版。" : "Using the confirmed shared file. An update is available."}</span>
        <button type="button" className="workspace-link" onClick={() => send(false, !latest)}>
          {latest ? zh ? "改用已确认文件" : "Use confirmed file" : zh ? "预览最新整份文件" : "Review latest file"}
        </button>
      </div>}
      {review.patchSelection && <p>
        {zh ? "确认后采用的来源" : "Selections after confirmation"} · Owner {review.patchSelection.useOwner ? "✓" : "—"}
        {" · "}{zh ? "本代表" : "Representative"} {review.patchSelection.useLocal ? "✓" : "—"}
      </p>}
      <details><summary>{zh ? "目前生效的指令" : "Current instructions"}</summary>
        <pre>{review.currentText || (zh ? "无" : "None")}</pre></details>
      {review.change === "blocked" ? <p role="alert">
        {zh ? "请检查所选文件的格式和继承来源，再重新预览。" : "Check file format and inheritance before previewing again."}
      </p> : <>
        <p>{zh ? "确认后使用的指令" : "Instructions after confirmation"}</p>
        <pre>{review.text || (patch ? zh ? "不加载技能补充" : "No additions" : zh ? "不加载工作区指令" : "No workspace instructions")}</pre>
        {!patch && <details><summary>{zh ? "查看来源" : "View sources"}</summary>
          {review.sources.map((s, i) => <p key={i}>{sourceLabel(s.scope, zh)} · {s.line} · {s.path.join(" / ")}
            {s.key && " · " + fieldLabel(s.key, locale)}</p>)}
        </details>}
      </>}
      {review.change === "none" && <p role="status">{zh ? "当前代表没有待生效的变化。" : "No changes to apply."}</p>}
      {pending && <button type="button" className="button-primary" onClick={() => send(true)}>
        {error ? zh ? "重试确认" : "Retry confirmation" : review.change === "basis"
          ? zh ? "只确认选择" : "Confirm selections only" : zh ? "保存并生效" : "Save and apply"}
      </button>}
    </>}
    {busy && <p role="status">{zh ? "正在核对…" : "Checking…"}</p>}
    {done && <p role="status">{done}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
