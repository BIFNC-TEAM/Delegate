"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "./representative-knowledge-rules";

type State = {version: number; busy: boolean; canSync: boolean; indexed: boolean; recall: boolean; status: string | null};

export function WorkbenchRetrieval({slug}: {slug:string}) {
  const [expanded, setExpanded] = useState(false);
  return <details className="d-retrieval-detail" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>已发布资料的检索状态</summary>
    {expanded && <RetrievalStatus slug={slug} />}
  </details>;
}

function RetrievalStatus({slug}: {slug:string}) {
  const url = "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/retrieval";
  const [state, setState] = useState<State>();
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [attempt, reload] = useState(0);
  const submitting = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    async function load() {
      try {
        const response = await fetch(url, {cache: "no-store", signal: controller.signal});
        if (!response.ok) throw new Error();
        const value: State = await response.json();
        if (controller.signal.aborted) return;
        setState(value);
        setError("");
        if (value.busy && retries++ < 15) timer = setTimeout(load, 4000);
      } catch {
        if (!controller.signal.aborted) setError("暂时无法核对当前版本的检索状态。");
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [attempt, url]);
  async function sync() {
    if (submitting.current || !state?.canSync) return;
    submitting.current = true;
    setSaving(true);
    try {
      const result = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({version:state.version, confirm: true})});
      if (!result.ok) throw new Error();
      setState(await result.json());
      reload(n => n + 1);
    } catch { setError("未确认是否已提交，请先刷新状态。"); }
    finally { setSaving(false); setConfirm(false); submitting.current = false; }
  }
  const status = !state ? "正在核对…" : state.busy ? "正在排队或同步，请稍后刷新。"
    : state.indexed ? (state.recall ? "索引已完成，自动检索已开启。请用访客提问核验命中结果。" : "索引已完成，自动检索未开启。")
    : state.status === "failed" ? "同步失败，请检查检索服务后重试。"
    : state.status === "blocked_missing_credentials" ? "缺少检索模型配置。"
    : "本版本未完成索引，不能保证访客回答能引用知识文件。";
  return <div>
    <p role="status">{state && !error ? "已发布版本 v" + state.version + " · " : ""}{error || status}</p>
    <div className="d-row">
      <button type="button" className="d-button d-ghost" disabled={saving}
        onClick={() => reload(n => n+1)}>刷新状态</button>
      {!error && state?.canSync && <button type="button" className="d-button" disabled={saving}
        onClick={() => setConfirm(true)}>同步当前版本</button>}
    </div>
    {confirm && <Modal title="确认同步当前版本" busy={saving} onClose={() => setConfirm(false)}
      footer={<>
        <button className="d-button" disabled={saving} onClick={() => setConfirm(false)}>取消</button>
        <button className="d-button d-primary" disabled={saving} onClick={sync}>{saving ? "正在提交…" : "确认同步"}</button>
      </>}>
      仅同步此代理已发布的 V{state?.version}，包括代理介绍和允许用于回答的资料。建立索引会调用外部模型，可能产生费用。请确认资料已获授权。成功后将为此代理开启自动检索，新版本需重新核对同步状态。
    </Modal>}
  </div>;
}
