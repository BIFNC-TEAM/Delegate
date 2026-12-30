"use client";

import { useEffect, useState } from "react";
import type { WorkspaceSkillSnapshot } from "@delegate/web-data";

type Skill = WorkspaceSkillSnapshot["skills"][number];
type Release = Skill["releases"][number];
type TrialMode = "try" | "compare" | "upgrade" | "patch";
type Result = {
  patchScopes?: string[];
  workerComparison?: "unknown" | "different" | "matched";
  runId?: string; error?: string; trialId?: string; stage?: string; loaded?: string[];
  files?: string[]; required?: string[]; version?: string; disabled?: boolean; complete?: boolean;
  text?: string; durationMs?: number; usage?: { inputTokens: number; outputTokens: number };
};
type Evidence = {
  runId: string; mode: string; createdAt: string;
  evidence: { selection: string; stage: string; issue?: string; target?: { id: string; version: string };
    delivered: Array<{ id: string; version: string; resourceId?: string; startByte: number; endByte: number; totalBytes: number }> };
};
const endpoint = "/api/dashboard/skills/trials";
const stages: Record<string, [string, string]> = {
  loaded: ["已加载", "Loaded"], denied: ["授权失效，请检查绑定和信任状态", "Check binding and trust"],
  not_searched: ["未查找技能", "No search"], no_match: ["未匹配技能", "No match"],
  candidate_only: ["仅发现候选，未使用目标", "Candidate only"],
  incomplete: ["读取或生成未完成", "Incomplete read or generation"],
};
function stage(key: string | undefined, zh: boolean) {
  return stages[key ?? ""]?.[zh ? 0 : 1] ?? (zh ? "未完成" : "Incomplete");
}

function Diagnostics({ rep, zh }: { rep: string; zh: boolean }) {
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<Evidence[]>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function search() {
    setBusy(true);
    setFailed(false);
    setRecords(undefined);
    try {
      const res = await fetch(endpoint + "?" + new URLSearchParams({ rep, runId: query.trim() }), { cache: "no-store" });
      if (!res.ok) throw Error();
      setRecords((await res.json()).records);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <details>
    <summary>{zh ? "查看代表的技能诊断" : "Representative skill diagnostics"}</summary>
    <div className="skills-detail-section">
      <input aria-label="Run ID" placeholder={zh ? "运行 ID，留空显示最近记录" : "Run ID or blank for recent runs"}
        disabled={busy} value={query} onChange={e => setQuery(e.target.value)} />
      <button type="button" disabled={busy} className="dashboard-v2-button-secondary" onClick={search}>
        {zh ? "查询诊断" : "Find runs"}</button>
      {failed && <p role="alert">{zh ? "查询失败，请检查权限后重试。" : "Check access and retry."}</p>}
      {records?.length === 0 && <p>{zh ? "没有匹配的记录。" : "No matching runs."}</p>}
      {records?.map(({ runId, mode, createdAt, evidence }) => <article key={runId + mode}>
        <strong>{mode} · {evidence.selection} · {stage(evidence.stage, zh)}</strong>
        <div>{new Date(createdAt).toLocaleString()} · {runId}</div>
        {evidence.target && <div>{zh ? "目标" : "Target"} · {evidence.target.id}@{evidence.target.version}</div>}
        {evidence.issue && <div>{evidence.issue}</div>}
        {evidence.delivered.map((d,i) => <div key={i}>{d.id}@{d.version} · {d.resourceId?.slice(0,12) ?? "SKILL"} · {d.startByte}–{d.endByte}/{d.totalBytes} B</div>)}
      </article>)}
    </div>
  </details>;
}

function Output({ result, title, zh }: { result: Result; title: string; zh: boolean }) {
  const unknown = zh ? "未知" : "Unknown";
  return <article>
    <strong>{title} · {result.disabled ? (zh ? "未启用目标" : "Target off") : result.version ? "v" + result.version : unknown}</strong>
    <div>{result.error === "baseline_unavailable" ? (zh ? "旧版不可用" : "Previous version unavailable")
      : result.error === "trial_platform_changed" ? (zh ? "试用期间平台指令发生变化，本次结果无法确认。" : "Platform instructions changed during the trial. This result cannot be confirmed.")
      : result.error ? (zh ? "试用失败，请重试" : "Trial failed, retry")
      : result.disabled && result.complete ? (zh ? "已完成" : "Completed") : stage(result.stage, zh)}</div>
    <p>{result.text}</p>
    {!!result.patchScopes?.length && <div>{zh ? "已加载补充" : "Loaded additions"} · {result.patchScopes.map(
      scope => scope === "owner" ? "Owner" : zh ? "本代表" : "Representative").join(" + ")}</div>}
    <div>{zh ? "实际加载" : "Loaded"} · {result.loaded?.join(", ") || "—"}</div>
    <div>{zh ? "所需资料" : "Required files"} · {result.required?.join(", ") || "—"}</div>
    <div>{zh ? "完整读取" : "Fully read"} · {result.files?.join(", ") || "—"}</div>
    <div>{result.durationMs == null ? unknown : result.durationMs + " ms"} · Token ↓/↑ {result.usage ? result.usage.inputTokens + "/" + result.usage.outputTokens : unknown}</div>
    <small>{result.runId}</small>
  </article>;
}

function Trial({ release, rep, zh, published, patchEpoch }: { patchEpoch: number; release: Release; rep: string; zh: boolean; published: boolean }) {
  const [sample, setSample] = useState("");
  const [explicit, setExplicit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState("");
  const [results, setResults] = useState<{ candidate: Result; baseline?: Result; epoch: number }>();
  const [attempt, setAttempt] = useState<{ operationId: string; mode: TrialMode }>();
  const outdated = !!results && results.epoch !== patchEpoch;
  const operationId = attempt?.operationId;
  useEffect(() => {
    if (!outdated || !operationId || !results?.candidate.trialId) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ rep, operationId, verify: "1" });
    void fetch(endpoint + "?" + query, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok || (await response.json()).current !== true || controller.signal.aborted) return;
        setResults(previous => previous === results ? { ...previous, epoch: patchEpoch } : previous);
      }).catch(() => { /* Keep results historical if access or relevance cannot be verified. */ });
    return () => controller.abort();
  }, [rep, operationId, results, patchEpoch, outdated]);
  function reset() { setAttempt(undefined); setResults(undefined); setConfirmed(false); setMessage(""); }
  function showStatus(status: string) {
    setMessage(status === "completed"
      ? (zh ? "试用已完成，但无法找回回答。需要确认时请另开试用。" : "Completed. Answers are unavailable. Run a new trial to confirm.")
      : status === "incomplete" ? (zh ? "试用未完整完成，无法确认。" : "Trial incomplete. Cannot confirm.")
      : (zh ? "暂时无法确认试用状态，请稍后查询。" : "Status unknown. Check again later."));
  }
  async function checkStatus() {
    if (!attempt) return;
    setBusy(true);
    try {
      const response = await fetch(endpoint + "?" + new URLSearchParams({ rep, operationId: attempt.operationId }));
      if (!response.ok) throw new Error();
      showStatus((await response.json()).status);
    } catch { setMessage(zh ? "查询失败，请检查权限后重试。" : "Check access and retry."); }
    finally { setBusy(false); }
  }
  async function submit(action: TrialMode | "confirm") {
    const current = action === "confirm" ? attempt : { operationId: crypto.randomUUID(), mode: action };
    if (!current) return;
    if (action !== "confirm") { reset(); setAttempt(current); }
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "confirm" ? { action, rep, id: results?.candidate.trialId,
          proof: { ...current, candidateText: results?.candidate.text, baselineText: results?.baseline?.text } } :
          { action, rep, operationId: current.operationId, releaseId: release.id, contentDigest: release.contentDigest, explicit, text: sample }) });
      if (!response.ok) {
        setMessage(response.status === 409 ? (zh ? "草稿或授权已变更，请刷新后重新试用。" : "Draft or access changed. Refresh and try again.")
          : (zh ? "请求失败，请检查权限与模型配置后重试。" : "Check permissions and model settings, then retry."));
        return;
      }
      const data = await response.json();
      if (action === "confirm") setConfirmed(data.confirmed === true);
      else if (data.status) showStatus(data.status);
      else setResults({ ...data, epoch: patchEpoch });
    } catch {
      setMessage(action === "confirm" ? (zh ? "连接中断，可再次确认以查询回执。" : "Retry confirmation for a receipt.")
        : (zh ? "连接中断，请先查询状态。另开试用会再次调用模型。" : "Check status first. A new trial calls the model again."));
    }
    finally { setBusy(false); }
  }
  return <>
    <textarea maxLength={12000} rows={4} disabled={busy} value={sample} aria-label={zh ? "试用样例" : "Sample"}
      placeholder={zh ? "输入试用任务和样稿。不会创建访客会话。" : "Enter a task and sample. No visitor chat will be created."}
      onChange={e => { reset(); setSample(e.target.value); }} />
    <label><input disabled={busy} type="checkbox" checked={explicit} onChange={e => { reset(); setExplicit(e.target.checked); }} />
      {zh ? "明确指定此技能（默认自动选择）" : "Specify this skill (automatic by default)"}</label>
    <button className="dashboard-v2-button-primary" type="button" disabled={!sample.trim() || busy} onClick={() => submit("try")}>
      {zh ? "单次试用" : "Run trial"}</button>
    <details>
      <summary>{zh ? "对比效果 · 会额外调用模型" : "Compare · extra model usage"}</summary>
      <button type="button" className="dashboard-v2-button-secondary" disabled={!sample.trim() || busy}
        onClick={() => submit("compare")}>{zh ? "与关闭此技能对比" : "Compare with skill off"}</button>
      <button type="button" className="dashboard-v2-button-secondary" disabled={!sample.trim() || busy}
        onClick={() => submit("patch")}>{zh ? "与不带补充的原技能对比" : "Compare without additions"}</button>
      {published && <button type="button" className="dashboard-v2-button-secondary" disabled={!sample.trim() || busy}
        onClick={() => submit("upgrade")}>{zh ? "与已发布旧版对比" : "Compare with published version"}</button>}
    </details>
    {busy && <p role="status">{zh ? "处理中…" : "Working…"}</p>}
    {message && <p role="alert">{message}</p>}
    {attempt && !results && !busy && <button type="button" className="dashboard-v2-button-secondary"
      onClick={checkStatus}>{zh ? "仅查询试用状态" : "Check trial status only"}</button>}
    {results && <>
      {results.baseline && (!results.candidate.complete || !results.baseline.complete) &&
        <p role="alert">{zh ? "对比不完整，可重新对比或单次试用。" : "Incomplete comparison. Compare again or run a single trial."}</p>}
      {results.candidate.workerComparison === "unknown" && <p>
        {zh ? "暂无可核对的公开运行记录。本次结果仅供检查草稿。" : "No comparable public run. This result covers the draft only."}
      </p>}
      {results.candidate.workerComparison === "different" && <p role="status">
        {zh ? "试用的模型设置或平台提示词与最近一次公开运行不同。确认仅针对草稿。"
          : "Model settings or platform instructions differ from the last public run. Confirmation covers only this draft."}
      </p>}
      <div className="skills-trial-results" aria-live="polite">
        {results.baseline && <Output result={results.baseline} title={attempt?.mode === "patch" ? (zh ? "原技能" : "Original") : (zh ? "基准" : "Baseline")} zh={zh} />}
        <Output result={results.candidate} title={outdated ? zh ? "历史试用" : "Past trial" : zh ? "当前草稿" : "Draft"} zh={zh} />
      </div>
      {!results.candidate.trialId && results.candidate.error !== "trial_platform_changed" && <p>{zh ? "未完成目标技能试用。请核对绑定，调整样例或明确指定后重试。" : "Check binding, edit the sample or select the skill explicitly."}</p>}
      {!outdated && results.candidate.trialId && !confirmed && <button className="dashboard-v2-button-secondary" type="button"
        disabled={busy} onClick={() => submit("confirm")}>{zh ? "确认草稿试用结果" : "Confirm draft result"}</button>}
      {!outdated && confirmed && <a className="skills-source-link" href={"/dashboard?" + new URLSearchParams({
        rep, view: "representatives", repSection: "operations", lang: zh ? "zh" : "en" })}>
        {zh ? "已确认，前往检查草稿并发布" : "Confirmed. Review draft and publish"} →</a>}
    </>}
  </>;
}

export function SkillTrials({ snapshot, skill, busy, bind, zh, patchEpoch = 0 }: {
  patchEpoch?: number;
  snapshot: WorkspaceSkillSnapshot; skill: Skill; busy: boolean; bind: (slug: string) => void; zh: boolean;
}) {
  const [selection, select] = useState(snapshot.activeRepresentative.slug);
  const installed = skill.releases.find(r => r.status === "installed");
  const digest = skill.source === "builtin" ? installed?.trialDigest : skill.source === "clawhub" ? installed?.contentDigest : null;
  if (!installed || !digest || skill.status === "archived") return null;
  const release = { ...installed, contentDigest: digest };
  const rep = snapshot.representatives.find(r => r.slug === selection)?.slug;
  const bound = skill.bindings.some(b => b.representativeSlug === rep && b.enabled);
  const published = skill.source === "clawhub" && skill.impact.publishedRepresentatives.some(r => r.slug === rep && r.usesInstalledVersion === false);
  return <section className="skills-detail-section skills-trials">
    <h3>{zh ? "草稿试用" : "Draft trial"} · v{release.version}</h3>
    {skill.source === "builtin" && <p>{zh
      ? "仅试用表格分析方法，不运行代码，也不能读取本地文件。请在样例中提供数据。"
      : "Test the method with data in the sample. No code runs or local files are read."}</p>}
    {!snapshot.representatives.length ? <p>{zh ? "暂无可用代表。安装已保留。" : "No available representative. Installation retained."}</p> : <>
      <select aria-label={zh ? "试用代表" : "Trial representative"} disabled={busy} value={rep || ""} onChange={e => select(e.target.value)}>
        <option value="">{zh ? "稍后绑定" : "Bind later"}</option>
        {snapshot.representatives.map(r => <option key={r.id} value={r.slug}>{r.displayName}</option>)}
      </select>
      {rep && (bound ? <Trial patchEpoch={patchEpoch} key={rep + release.id + release.contentDigest} release={release} rep={rep} published={published} zh={zh} />
        : <button type="button" className="dashboard-v2-button-secondary" disabled={busy || skill.readiness === "blocked"}
          onClick={() => bind(rep)}>{zh ? "确认绑定草稿" : "Confirm draft binding"}</button>)}
      {rep && <Diagnostics key={rep} rep={rep} zh={zh} />}
    </>}
  </section>;
}
