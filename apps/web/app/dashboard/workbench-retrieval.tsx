"use client";

import { knowledgePollDelay } from "./knowledge-poll-delay";
import { useEffect, useRef, useState } from "react";
import type { Locale } from "@delegate/web-ui";
import { Modal } from "./representative-knowledge-rules";

type State = {version: number; busy: boolean; canSync: boolean; indexed: boolean; recall: boolean; status: string | null};

function retrievalMessage(state: State | undefined, zh: boolean) {
  if (!state) return zh ? "正在核对…" : "Checking…";
  if (state.busy) return zh ? "正在排队或同步，请稍后刷新。" : "Queued or syncing. Refresh later.";
  if (state.indexed) {
    if (state.recall) return zh ? "索引已完成，自动检索已开启。请用访客提问核验命中结果。" : "Indexed. Automatic retrieval is on.";
    return zh ? "索引已完成，自动检索未开启。" : "Indexed. Automatic retrieval is off.";
  }
  if (state.status === "failed") return zh ? "同步失败，请检查检索服务后重试。" : "Sync failed. Check the retrieval service before retrying.";
  if (state.status === "blocked_missing_credentials") return zh ? "缺少检索模型配置。" : "The retrieval model is not configured.";
  if (state.status === "disabled" && state.canSync) return zh
    ? "知识同步待授权。确认后才会为当前版本建立索引。" : "Awaiting consent to index the active release.";
  return zh ? "本版本未完成索引，不能保证访客回答能引用知识文件。" : "Indexing is incomplete. Answers may lack knowledge citations.";
}

export function WorkbenchRetrieval({slug, locale = "zh", pendingConsent = false, expectedVersion}: {
  slug: string; locale?: Locale; pendingConsent?: boolean; expectedVersion?: number;
}) {
  const zh = locale === "zh";
  const [expanded, setExpanded] = useState(false);
  const [awaiting, setAwaiting] = useState<boolean>();
  return <details className="d-retrieval-detail" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>{zh ? "已发布资料的检索状态" : "Published knowledge retrieval"}
      {!expanded && (awaiting ?? pendingConsent) && (zh ? " · 知识同步待授权" : " · Awaiting sync consent")}
    </summary>
    {expanded && <RetrievalStatus slug={slug} zh={zh} expectedVersion={expectedVersion} onPending={setAwaiting} />}
  </details>;
}

function RetrievalStatus({slug, zh, expectedVersion, onPending}: {
  slug: string; zh: boolean; expectedVersion: number | undefined; onPending: (pending: boolean) => void;
}) {
  const url = "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/retrieval";
  const [state, setState] = useState<State>();
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [attempt, reload] = useState(0);
  const submitting = useRef(false);
  useEffect(() => {
    let current: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Indexing can outlast a minute. Only follow the active read while
    // this detail is expanded and the page is visible.
    let watching = true;
    let reads = 0;
    function pause() {
      clearTimeout(timer);
      timer = undefined;
      current?.abort();
      current = undefined;
    }
    function resume() {
      if (watching && !document.hidden && !current && timer === undefined) void load();
    }
    function visibility() {
      if (document.hidden) pause();
      else resume();
    }
    async function load() {
      const controller = new AbortController();
      current = controller;
      try {
        const response = await fetch(url, {cache: "no-store", signal: controller.signal});
        if (!response.ok) throw new Error();
        const value: State = await response.json();
        if (controller.signal.aborted) return;
        if (expectedVersion !== undefined && value.version !== expectedVersion) {
          watching = false;
          onPending(false);
          setConfirm(false);
          setState(undefined);
          setError(zh ? "当前发布版本已变更，请刷新页面后重新确认。" : "The active release has changed. Reload the page before confirming.");
          return;
        }
        setState(value);
        onPending(value.canSync && value.status === "disabled");
        setError("");
        watching = value.busy === true;
        if (watching) timer = setTimeout(() => {
          timer = undefined;
          resume();
        }, knowledgePollDelay(reads++, 4000));
      } catch {
        if (controller.signal.aborted) return;
        watching = false;
        setError(zh ? "暂时无法核对当前版本的检索状态。" : "Could not check retrieval for the active release.");
      } finally {
        if (current === controller) current = undefined;
      }
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", resume);
    resume();
    return () => {
      watching = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", resume);
      pause();
    };
  }, [attempt, url, zh, expectedVersion, onPending]);
  async function sync() {
    if (submitting.current || !state?.canSync) return;
    submitting.current = true;
    setSaving(true);
    try {
      const result = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({version:state.version, confirm: true})});
      if (result.status === 403 || result.status === 401) {
        setError(result.status === 401 ? (zh ? "请重新登录后刷新状态。" : "Sign in and refresh the status.")
          : (zh ? "当前账号无法授权同步，请核对管理权限。" : "This account cannot authorize sync. Check your permissions."));
        setState(undefined);
        onPending(false);
        return;
      }
      if (!result.ok) throw new Error();
      const next: State = await result.json();
      setState(next);
      onPending(false);
      reload(n => n + 1);
    } catch { setError(zh ? "未确认是否已提交，请先刷新状态。" : "Submission unconfirmed. Refresh the status before retrying."); }
    finally { setSaving(false); setConfirm(false); submitting.current = false; }
  }
  const status = retrievalMessage(state, zh);
  return <div>
    <p role="status">{state && !error ? (zh ? "已发布版本 v" : "Release v") + state.version + " · " : ""}{error || status}</p>
    <div className="d-row">
      <button type="button" className="d-button d-ghost" disabled={saving}
        onClick={() => reload(n => n+1)}>{zh ? "刷新状态" : "Refresh"}</button>
      {!error && state?.canSync && <button type="button" className="d-button" disabled={saving}
        onClick={() => setConfirm(true)}>{zh ? "同步当前版本" : "Sync active release"}</button>}
    </div>
    {confirm && <Modal title={zh ? "确认同步当前版本" : "Confirm release sync"} busy={saving} onClose={() => setConfirm(false)}
      footer={<>
        <button type="button" className="d-button" disabled={saving} onClick={() => setConfirm(false)}>{zh ? "取消" : "Cancel"}</button>
        <button type="button" className="d-button d-primary" disabled={saving} onClick={sync}>{saving ? zh ? "正在提交…" : "Submitting…" : zh ? "确认同步" : "Confirm sync"}</button>
      </>}>
      {zh ? `仅同步已发布的 v${state?.version}。请确认本版代理介绍、能力与接待设置、问答和关联资料已获授权。外部模型会建立索引，可能产生费用。有效内容同步完成后将开启自动检索。新版本需重新授权。`
        : `Sync only release v${state?.version}. Confirm permission to index its profile, capabilities, reception settings, FAQs and linked files. External indexing may incur charges. Successfully indexing content turns on automatic retrieval. New releases require separate consent.`}
    </Modal>}
  </div>;
}
