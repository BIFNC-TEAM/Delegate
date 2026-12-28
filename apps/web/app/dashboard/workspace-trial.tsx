"use client";

import { useRef, useState } from "react";

type TrialProps = { zh: boolean; url: string } & (
  | { previewId: string; changeSummary: string }
  | { revisionId: string; ownerRevisionId: string | null; setBusy: (busy: boolean) => void }
);

export function InstructionTrial(props: TrialProps) {
  const { zh, url } = props;
  const knowledge = "previewId" in props;
  const setBusy = (value: boolean) => {
    if (!knowledge) props.setBusy(value);
    setRunning(value);
  };
  const [running, setRunning] = useState(false);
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
          knowledge ? { action: "knowledge", operationId, text: sample, previewId: props.previewId, changeSummary: props.changeSummary }
            : { action: "try", operationId, text: sample, revisionId: props.revisionId, ownerRevisionId: props.ownerRevisionId }),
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
    <summary>{knowledge ? (zh ? "试用这次知识修正（可选）" : "Try this knowledge update (optional)") : zh ? "只试用工作指令（可选）" : "Try instructions only (optional)"}</summary>
    <p>{knowledge ? (zh ? "每次试用会调用模型，使用预览中的问答、资料和允许问答的资产，沿用线上指令、技能与补充。不会执行外部操作或发布。"
      : "Each trial calls the model with the reviewed FAQs, materials and approved Q&A content, using live instructions and skills. No external actions or publication.")
      : zh ? "使用已保存的草稿和勾选的共享指令。每次试用会调用模型，不使用知识库、技能或工具，不改变线上设置。"
      : "Uses saved drafts and selected shared instructions. Each trial calls the model without knowledge, skills or tools. Live settings stay unchanged."}</p>
    <label>{zh ? "试用问题" : "Sample question"}
      <textarea disabled={running} rows={3} maxLength={12000} value={sample} onChange={e => {
        setSample(e.target.value);
        if (!lookup) { setMessage(""); setAnswer(""); }
      }} />
    </label>
    <div className="workspace-row">
      <button type="button" className="button-secondary" disabled={running || !sample.trim()} onClick={() => submit()}>
        {lookup ? (zh ? "发起新试用" : "Start a new trial") : knowledge ? (zh ? "试用知识修正" : "Try knowledge update") : (zh ? "试用指令" : "Try instructions")}
      </button>
      {lookup && <button type="button" className="workspace-link" disabled={running} onClick={() => submit(lookup)}>
        {zh ? "查询试用状态" : "Check trial status"}
      </button>}
    </div>
    <div role="status">{message}</div>
    {answer && <pre>{answer}</pre>}
  </details>;
}
