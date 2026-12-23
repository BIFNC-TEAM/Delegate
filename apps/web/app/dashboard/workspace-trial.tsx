"use client";

import { useRef, useState } from "react";

export function InstructionTrial({ zh, url, revisionId, ownerRevisionId, setBusy }: {
  zh: boolean; url: string; revisionId: string; ownerRevisionId: string | null; setBusy: (busy: boolean) => void;
}) {
  const pending = useRef(false);
  const [sample, setSample] = useState("");
  const [lookup, setLookup] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [answer, setAnswer] = useState("");

  async function submit(prior?: string) {
    if (pending.current || (!prior && !sample.trim())) return;
    pending.current = true;
    setBusy(true);
    setAnswer("");
    setMessage(zh ? "正在处理…" : "Working…");
    const operationId = prior ?? crypto.randomUUID();
    try {
      const result = await fetch(url + "/trial", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify(prior ? { action: "status", operationId } :
          { action: "try", operationId, text: sample, revisionId, ownerRevisionId }),
      });
      if (result.status >= 500) throw new Error();
      setLookup(null);
      if (!result.ok) {
        setMessage(zh ? "请刷新后检查权限和草稿。" : "Refresh and check access and the draft.");
        return;
      }
      const data = await result.json();
      if (data.status === "completed") {
        if (typeof data.text === "string" && !prior) {
          setAnswer(data.text);
          setMessage(zh ? "试用回答" : "Trial answer");
        } else {
          setMessage(zh ? "试用已完成。未保存回答原文。" : "Trial completed. The answer was not stored.");
        }
      } else if (data.status === "failed") {
        setMessage(zh ? "试用失败。可手动重新试用。" : "Trial failed. You can start a new trial.");
      } else throw new Error();
    } catch {
      setLookup(operationId);
      setMessage(zh ? "暂时无法确认结果。查询状态不会再次调用模型。" : "Result unknown. Checking status will not call the model again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <details className="workspace-preview">
    <summary>{zh ? "只试用工作指令（可选）" : "Try instructions only (optional)"}</summary>
    <p>{zh ? "使用已保存的草稿和勾选的共享指令。每次试用会调用模型，不使用知识库、技能或工具，不改变线上设置。"
      : "Uses saved drafts and selected shared instructions. Each trial calls the model without knowledge, skills or tools. Live settings stay unchanged."}</p>
    <label>{zh ? "试用问题" : "Sample question"}
      <textarea rows={3} maxLength={12000} value={sample} onChange={e => {
        setSample(e.target.value);
        if (!lookup) { setMessage(""); setAnswer(""); }
      }} />
    </label>
    <div className="workspace-row">
      <button type="button" className="button-secondary" disabled={!sample.trim()} onClick={() => submit()}>
        {lookup ? (zh ? "发起新试用" : "Start a new trial") : (zh ? "试用指令" : "Try instructions")}
      </button>
      {lookup && <button type="button" className="workspace-link" onClick={() => submit(lookup)}>
        {zh ? "查询试用状态" : "Check trial status"}
      </button>}
    </div>
    <div role="status">{message}</div>
    {answer && <pre>{answer}</pre>}
  </details>;
}
