"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ShieldCheck } from "lucide-react";
import type { getTechnicalApprovals } from "@delegate/web-data";
import { WorkbenchDialog } from "./workbench-dialog";
import { Modal } from "./representative-knowledge-rules";

type Snapshot = Awaited<ReturnType<typeof getTechnicalApprovals>>;
const labels: Record<string, string> = {
  PENDING: "待审批", REJECTED: "已拒绝", EXPIRED: "已过期", WITHDRAWN: "已撤回",
  QUEUED: "等待执行", RUNNING: "执行中", FAILED: "执行失败", CANCELED: "已停止",
  SUCCEEDED: "执行完成", UNKNOWN: "结果待核实", BLOCKED: "已阻止",
};
const time = (date: string) => new Date(date).toLocaleString("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

export function TechnicalApprovals({ slug }: { slug: string }) {
  const [snapshot, set] = useState<Snapshot>();
  const [opened, show] = useState(false);
  const [selected, choose] = useState("");
  const [stopId, setStopId] = useState("");
  const [error, fail] = useState("");
  const [notice, inform] = useState("");
  const [busy, lock] = useState(false);
  const [loading, wait] = useState(false);
  const deciding = useRef(false);
  const pending = snapshot?.items.filter(item => item.status === "PENDING").length ?? 0;
  const item = snapshot?.items.find(row => row.id === selected);
  const stopping = snapshot?.items.find(row => row.id === stopId && row.canStop);
  const canDecide = !!snapshot?.available && !busy && !loading && item?.status === "PENDING";
  const canApprove = canDecide && snapshot?.approvalWaitEnabled === true;
  const base = "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/compute";
  const active = useRef<AbortController | null>(null);
  const reload = useCallback(async () => {
    active.current?.abort();
    const controller = active.current = new AbortController();
    wait(true);
    fail("");
    try {
      const response = await fetch(base + "/technical", { cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
      if (!response.ok) throw new Error(String(response.status));
      const data: Snapshot = await response.json();
      if (!controller.signal.aborted) set(data);
    } catch (error) {
      if (controller.signal.aborted) return;
      set(undefined);
      fail(error instanceof Error && ["401", "403"].includes(error.message)
        ? "请使用具有技术审批权限的创建者账号查看。" : "暂时无法获取审批记录，请刷新重试。");
    } finally {
      if (!controller.signal.aborted) wait(false);
    }
  }, [base]);
  useEffect(() => {
    void reload();
    return () => active.current?.abort();
  }, [reload]);
  async function resolve(resolution: "approved" | "rejected" | "stop") {
    const target = resolution === "stop" ? stopping : item;
    if (!target || busy || loading || deciding.current || (resolution === "approved" && !canApprove)
      || (resolution === "rejected" && !canDecide)) return;
    deciding.current = true;
    lock(true);
    inform("");
    try {
      const response = await fetch(base + "/approvals/" + encodeURIComponent(target.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution }), signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error();
      if (resolution === "stop") {
        const result = await response.json();
        if (result.outcome !== "stop_requested" && result.outcome !== "unchanged") throw new Error();
        inform(result.outcome === "stop_requested"
          ? "已请求停止。已派发的操作可能仍会完成，请核对执行回执。"
          : "任务状态已变化，本次未作更改。请核对最新记录。");
      } else {
        inform(resolution === "approved" ? "已批准。通过最新权限检查后执行，结果会发回原会话。" : "已拒绝，本次操作不会执行。");
      }
    } catch {
      inform(resolution === "stop" ? "未能确认停止结果。请刷新并核对任务状态。"
        : "未能确认处理结果。请先核对最新状态，权限或版本已变化时请拒绝原操作。");
    } finally {
      setStopId("");
      choose("");
      await reload();
      lock(false);
      deciding.current = false;
    }
  }
  const open = () => { show(true); choose(""); inform(""); void reload(); };
  const back = () => { if (selected) choose(""); else show(false); };
  return <>
    <div className="d-exec-card-meta">
      <ShieldCheck />
      <div>
        <button type="button" className="d-button d-ghost" onClick={open}>
          技术操作审批{pending > 0 ? " · " + pending + " 项待处理" : ""}
        </button>
        {error || (snapshot && !snapshot.available ? "执行服务未就绪，暂时无法审批。" :
          snapshot && !snapshot.pythonConfigured ? "当前环境未配置受限 Python，暂时无法运行脚本。" : "")}
      </div>
    </div>
    {opened && <WorkbenchDialog drawer title={item ? "核对本次操作" : "技术操作审批"} onClose={back} busy={busy}
      footer={item ? <>
        <button className="d-button" disabled={busy} onClick={back}>返回</button>
        <button className="d-button" disabled={!canDecide} onClick={() => void resolve("rejected")}>拒绝</button>
        <button className="d-button d-primary" disabled={!canApprove}
          onClick={() => void resolve("approved")}>{busy ? "处理中…" : "仅批准本次"}</button>
      </> : <>
        <button className="d-button" disabled={busy || loading} onClick={() => void reload()}>刷新记录</button>
        <button className="d-button d-primary" disabled={busy} onClick={back}>完成</button>
      </>}>
      {!item && <p className="d-exec-intro">这里处理网页访客发起的技术操作。业务申请请前往「会话与待处理」。</p>}
      {notice && <p role="status" className="d-exec-intro">{notice}</p>}
      {loading && <p role="status" className="d-help">正在核对最新状态…</p>}
      {!loading && snapshot?.available && !snapshot.approvalWaitEnabled && pending > 0 && (
        <p className="d-help">当前环境未开启技术操作审批。已有待办仍可拒绝或请求停止。</p>
      )}
      {!loading && (error || (snapshot && !snapshot.available)) && (
        <div className="d-technical-state" role="alert">
          <CircleAlert size={18} aria-hidden />
          <span>{error || "执行服务暂不可用。恢复后，请点击「刷新记录」再处理。"}</span>
        </div>
      )}
      {!loading && !error && snapshot?.available && !snapshot.items.length && (
        <div className="d-technical-state" role="status">
          <ShieldCheck size={18} aria-hidden />暂无技术操作审批记录
        </div>
      )}
      {(item ? [item] : snapshot?.items ?? []).map(row => (
        <section key={row.id} className="d-exec-setting-section d-technical-item">
          <div className="d-row">
            <h3>{row.title}</h3>
            <span className="d-help">{labels[row.status] ?? "请刷新确认状态"}</span>
            {row.stopRequested && row.status !== "CANCELED" && row.status !== "WITHDRAWN" &&
              <span className="d-help">{row.status === "SUCCEEDED" ? "结果已停止交付" : "已请求停止"}</span>}
          </div>
          <p className="d-help">{row.visitor} · 会话尾号 {row.conversation} · {time(row.requestedAt)} 发起</p>
          <p>{row.scope}</p>
          {row.inputs.length > 0 && <p className="d-help">涉及的文件或参数名　{row.inputs.join("、")}</p>}
          {row.status === "PENDING" && row.expiresAt && <p className="d-help">{time(row.expiresAt)} 前有效 · 操作编号 {row.fingerprint}</p>}
          {row.status === "UNKNOWN" && <p className="d-help">请核对执行回执，系统不会自动重试。</p>}
          {!item && row.status === "PENDING" &&
            <button className="d-button" disabled={busy || loading} onClick={() => { inform(""); choose(row.id); }}>查看并处理</button>}
          {!item && row.canStop &&
            <button type="button" className="d-button" disabled={busy || loading}
              onClick={() => setStopId(row.id)}>请求停止</button>}
        </section>
      ))}
      {item && <div className="d-exec-constraints">仅授权此处列出的单次操作。过期、撤回、参数或权限变化时可能无法执行。</div>}
    </WorkbenchDialog>}
    {opened && stopping && <Modal title="确认停止本次操作" busy={busy} onClose={() => setStopId("")}
      footer={<>
        <button type="button" className="d-button" disabled={busy} onClick={() => setStopId("")}>取消</button>
        <button type="button" className="d-button d-primary" disabled={busy || loading}
          onClick={() => void resolve("stop")}>{busy ? "处理中…" : "确认停止"}</button>
      </>}>
      <p>{stopping.title} · {stopping.visitor} · 会话尾号 {stopping.conversation}</p>
      <p className="d-help">操作编号 {stopping.fingerprint} · {time(stopping.requestedAt)} 发起</p>
      <p>{stopping.scope}</p>
      <p>将阻止尚未派发的操作和未发送的结果。已派发的操作会尝试停止，可能仍会完成。已经发出的消息会保留。</p>
    </Modal>}
  </>;
}
