"use client";

import { useState } from "react";
import type { changeSharedInstructions } from "@delegate/web-data/workspace-impact";

type Response = Awaited<ReturnType<typeof changeSharedInstructions>>;
type Preview = Extract<Response, { action: "impact" }>;
const labels = {
  conflict: ["在线版本或指令已变更，请刷新影响列表。", "The release or instructions changed. Refresh the list."],
  denied: ["请核对管理权限。", "Check management access."],
  budget: ["指令和必读内容超出模型容量。", "Required content exceeds model capacity."],
  skills: ["请核对在线技能与工具。", "Check the live skills and tools."],
  unavailable: ["未能确认结果，可单独重试。", "Result unknown. Retry this item."],
  applied: ["已生效", "Applied"],
};

export function pendingImpact(items: ReadonlyArray<{ slug: string; status: string }>, results: ReadonlyMap<string, unknown>) {
  const slugs = items.filter(item => item.status === "ready" && !results.has(item.slug)).map(item => item.slug);
  return { count: slugs.length, selection: results.size ? { slugs } : "all" as const };
}

export function SharedImpact({ url, revisionId, zh, busy, setBusy, installId }: {
  installId?: string;
  url: string; revisionId: string; zh: boolean; busy: boolean; setBusy: (busy: boolean) => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [results, setResults] = useState(new Map<string, keyof typeof labels>());
  const [error, setError] = useState("");

  async function submit(selection?: "all" | { slug: string } | { slugs: string[] }) {
    if (busy || (selection && !preview?.batchId)) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(url + "/instructions", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selection ? { action: "apply", selection, batchId: preview!.batchId }
          : { action: "impact", revisionId, installId }),
      });
      if ([401, 403, 409].includes(response.status)) {
        setPreview(undefined);
        setResults(new Map());
        setError(response.status === 409
          ? zh ? "共享草稿已变化，请刷新页面后重新核对。" : "The shared draft changed. Reload and review again."
          : zh ? "请重新登录并核对权限。" : "Sign in again and check your access.");
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!Array.isArray(data?.items)) throw new Error();
      if (!selection && data.action === "impact") {
        setPreview(data);
        setResults(new Map());
      } else if (selection && data.action === "applied") {
        const next = new Map(results);
        for (const row of data.items) {
          if (!Object.hasOwn(labels, row.status)) throw new Error();
          next.set(row.slug, row.status);
        }
        setResults(next);
      } else throw new Error();
    } catch {
      if (selection && selection !== "all" && "slug" in selection) {
        setResults(new Map(results).set(selection.slug, "unavailable"));
      }
      setError(selection
        ? zh ? "未收到完整结果。可重试本次确认，已成功的代表不会重复生效。" : "Response interrupted. Retry safely without reapplying completed changes."
        : zh ? "无法读取影响列表，请重试。" : "Cannot load affected representatives. Please retry.");
    } finally { setBusy(false); }
  }

  const remaining = pendingImpact(preview?.items ?? [], results);
  return <section className="workspace-preview">
    <div className="workspace-row">
      <button type="button" className="button-secondary" onClick={() => submit()}>
        {preview ? zh ? "刷新影响列表" : "Refresh list" : zh ? "查看受影响的代表" : "Review affected representatives"}
      </button>
      {preview?.batchId && remaining.count > 0 && <button type="button" className="button-primary"
        onClick={() => submit(remaining.selection)}>{zh ? "全部确认" : "Apply all"} ({remaining.count})</button>}
    </div>
    <p>{installId ? zh ? "仅更新正在采用该共享补充的代表。各自的补充草稿保持不变。"
      : "Only update representatives using this shared addition. Personal drafts stay untouched."
      : zh ? "仅更新已采用共享文件且指令有变化的代表。各自的个人草稿保持不变。"
      : "Only representatives with changed live instructions are listed. Their personal drafts stay untouched."}</p>
    {busy && <p role="status">{zh ? "正在核对…" : "Checking…"}</p>}
    {error && <p role="alert">{error}</p>}
    {preview && !preview.items.length && <p role="status">{zh ? "没有受影响的代表。" : "No affected representatives."}</p>}
    {preview?.items.map(row => {
      const status = results.get(row.slug);
      return <div key={row.slug}>
        <div className="workspace-row">
          <strong>{row.displayName} · v{row.versionNumber}</strong>
          <span>/{row.slug}</span>
          {row.status === "ready" && (!status || status === "unavailable") &&
            <button type="button" className="button-secondary" onClick={() => submit({ slug: row.slug })}>
              {status ? zh ? "单独重试" : "Retry" : zh ? "确认此代表" : "Apply to this representative"}
            </button>}
        </div>
        {status && <p role="status">{labels[status][zh ? 0 : 1]}</p>}
        {row.status === "blocked" ? <p role="alert">
          {row.issue?.code === "budget" ? row.issue.source + " · " + labels.budget[zh ? 0 : 1]
            : row.issue?.code === "reference"
            ? zh ? `本代表第 ${row.issue.line} 行的继承来源已不可用。请先修改或恢复对应内容。`
              : `The inherited source on line ${row.issue.line} is unavailable. Edit or restore it first.`
            : zh ? "请先核对该代表的继承来源和已确认配置。" : "Check inherited sources and confirmed instructions first."}
        </p> : <details>
          <summary>{zh ? "对照指令" : "Compare instructions"}</summary>
          <p>{zh ? "修改前" : "Before"}</p><pre>{row.currentText || "—"}</pre>
          <p>{zh ? "修改后" : "After"}</p><pre>{row.text || "—"}</pre>
        </details>}
      </div>;
    })}
  </section>;
}
