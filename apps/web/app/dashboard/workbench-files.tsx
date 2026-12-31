"use client";

import { knowledgePollDelay } from "./knowledge-poll-delay";
import { useEffect, useRef, useState } from "react";

export type WorkbenchFile = {
  id: string;
  title: string;
  originalFileName: string | null;
  originalAvailable?: boolean;
  status: string;
  kind: string;
  processingError?: string | null;
  retryAction?: "retry_index" | "reprocess";
  stage?: string;
  stageMinutes?: number;
};

export function fileStep(stage?: string) {
  if (stage === "vectorize" || stage === "index_retry") return { value: 3, label: "建立检索索引" };
  if (stage === "extract") return { value: 2, label: "提取正文" };
  return { value: 1, label: "等待处理" };
}

export function slowFile(file: WorkbenchFile) {
  return file.status === "processing" && (file.stageMinutes ?? 0) >= 3;
}

export function FileProgress({file}: {file: WorkbenchFile}) {
  if (file.status !== "processing") return null;
  const step = fileStep(file.stage);
  return <span className="d-file-progress">
    <progress value={step.value} max={4} aria-label={file.title + " · " + step.label} />
    <span>{step.value}/4 · {step.label}{slowFile(file) && " · 该阶段已等待 " + file.stageMinutes + " 分钟，可先处理其他设置"}</span>
  </span>;
}

// Both screens read the same live projection. Recheck on entry, on return to
// the tab and after writes. Never replace draft selections with a poll result.
export function useWorkbenchFiles(slug: string, selection?: string) {
  const [assets, setAssets] = useState<WorkbenchFile[]>([]);
  const [loaded, setLoaded] = useState("");
  const [readError, setReadError] = useState("");
  const [revision, update] = useState(0);
  const scope = JSON.stringify([slug, selection]);
  const sequence = useRef(0);
  function refresh() { sequence.current++; update(n => n + 1); }
  useEffect(() => {
    let stopped = false, pending = false;
    let reads = 0;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const selected = selection === undefined ? null : new Set<string>(JSON.parse(selection));
    async function load() {
      if (stopped || pending) return;
      pending = true;
      clearTimeout(timer);
      const key = ++sequence.current;
      let delay = 5000;
      try {
        const response = await fetch("/api/dashboard/representatives/" + encodeURIComponent(slug) + "/knowledge-assets?view=files", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!response.ok) throw Error();
        const data: {assets: WorkbenchFile[]} = await response.json();
        if (!Array.isArray(data.assets)) throw Error();
        if (stopped || key !== sequence.current) return;
        setAssets(data.assets);
        setReadError("");
        const busy = data.assets.some(a => (!selected || selected.has(a.id)) && a.status === "processing");
        if (!busy) reads = 0;
        delay = busy ? knowledgePollDelay(reads++, 2500) : 30000;
      } catch {
        if (!stopped && key === sequence.current) setReadError("文件状态暂时无法读取，正在重试。");
      } finally {
        pending = false;
        if (!stopped && key === sequence.current) {
          setLoaded(scope);
          timer = setTimeout(load, document.hidden ? 30000 : delay);
        }
      }
    }
    function resume() { if (!document.hidden) void load(); }
    void load();
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [slug, selection, scope, revision]);
  return {assets, setAssets, loading: loaded !== scope, readError, refresh};
}
