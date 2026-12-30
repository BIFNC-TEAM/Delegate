"use client";

import { useRef, useState } from "react";
import type { listWorkbenchOriginals, reviewWorkbenchOriginal } from "@delegate/web-data";
import { Modal } from "./representative-knowledge-rules";

type Original = Awaited<ReturnType<typeof listWorkbenchOriginals>>[number];
type Review = Awaited<ReturnType<typeof reviewWorkbenchOriginal>> & {
  assetId: string;
  operationId: string;
};

export function OriginalPermissions({ slug, version, originals, restriction, onRefresh }: {
  slug: string;
  version: number;
  originals: Original[];
  restriction: string | null | undefined;
  onRefresh: (message: string) => void;
}) {
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  async function submit(file: Original | Review) {
    if (submitting.current) return;
    const confirmation = "previewId" in file;
    const assetId = confirmation ? file.assetId : file.id;
    const allow = confirmation ? file.allow : !file.allowed;
    if (allow && restriction !== null) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/dashboard/representatives/" + encodeURIComponent(slug) + "/originals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetId, allow, ...(confirmation
          ? { action: "confirm", previewId: file.previewId, operationId: file.operationId }
          : { action: "preview", expectedVersionNumber: version }) }),
      });
      const result = await response.json().catch(() => null);
      if (response.status === 409) {
        setReview(undefined);
        onRefresh(result?.error || "版本或权限已变化，请重新核对。");
        return;
      }
      if (!response.ok) {
        setError(response.status >= 500 && confirmation
          ? "未能确认处理结果，请重试同一操作或关闭后核对权限。"
          : result?.error || "暂时无法读取授权信息，请重试。");
        return;
      }
      if (confirmation) {
        if (result?.allowed !== allow) throw new Error("unexpected confirmation");
        setReview(undefined);
        onRefresh("操作已处理，请以最新读取的下载权限为准。");
      } else {
        const next = result?.review;
        if (!next?.previewId || next.allow !== allow || next.versionNumber !== version ||
            next.processingVersion !== file.processingVersion ||
            (allow && (!next.fingerprint || next.fingerprint !== file.fingerprint))) {
          onRefresh("已发布的文件有变化，请重新核对。");
          return;
        }
        setReview({ ...next, assetId, operationId: crypto.randomUUID() });
      }
    } catch {
      setError(confirmation ? "未收到回执，请重试同一操作或关闭后核对权限。" : "暂时无法读取原件信息，请重试。");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function close() {
    if (submitting.current) return;
    setError("");
    setReview(undefined);
  }

  return (
    <section className="d-panel">
      <header className="d-panel-head">
        <div>
          <h3>原件下载权限 · v{version}</h3>
          <p>仅登录访客可下载已授权原件。单独调整权限会立即生效，其他草稿保持不变。</p>
        </div>
      </header>
      <div className="d-panel-body">
        {originals.map(file => (
          <div className="d-check-row" key={file.id}>
            <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
              <strong>{file.title}</strong>
              <p className="d-help">
                {file.reason || (file.allowed ? "已授权，公开页开放时仅登录访客可下载" : file.available ? "未开放下载" : "原件不可用")}
              </p>
            </div>
            <button className="d-button" type="button" disabled={busy ||
              (!file.allowed && (!file.available || !file.fingerprint || restriction !== null))}
              aria-label={(file.allowed ? "停止下载 " : "开放下载 ") + file.title} onClick={() => void submit(file)}>
              {file.allowed ? "停止下载" : "开放下载"}
            </button>
          </div>
        ))}
        {!review && error && <p role="alert" className="d-error">{error}</p>}
      </div>
      {review && (
        <Modal title={review.allow ? "确认开放原件下载" : "确认停止原件下载"} busy={busy} onClose={close}
          footer={<>
            <button className="d-button" type="button" disabled={busy} onClick={close}>取消</button>
            <button className="d-button d-primary" type="button" disabled={busy || (review.allow && restriction !== null)}
              onClick={() => void submit(review)}>
              {busy ? "正在确认…" : review.allow ? "确认开放下载" : "确认停止下载"}
            </button>
          </>}>
          <strong>{review.title}</strong>
          <p>已发布 v{review.versionNumber} · 文件处理版本 {review.processingVersion}</p>
          {review.fingerprint && <p>原件校验和 <code>{review.fingerprint.slice(0, 12)}</code></p>}
          <p>{review.allow ? "公开页开放时，登录访客可下载这份原件。更换原件后需重新授权。" :
            "确认后访客不能再下载这份原件。知识正文仍可用于回答。"}</p>
          <p className="d-help">本次只更新这份原件的下载权限。其他草稿不会发布。</p>
          {error && <p role="alert" className="d-error">{error}</p>}
        </Modal>
      )}
    </section>
  );
}
