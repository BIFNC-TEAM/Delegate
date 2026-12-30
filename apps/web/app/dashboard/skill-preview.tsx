"use client";

import { useEffect, useState } from "react";

type Evidence = { version: string; slug: string; ownerHandle: string; scanCheckedAt: number; verdictObservedAt: number };
type Preview = Evidence & { contentDigest: string; files: { path: string; size: number; reason: string }[]; excluded: string[] };
type Failure = { code: string; path?: string; source?: string; line?: number; evidence?: Evidence };
const explanations: Record<string, [string,string]> = {
  clawhub_not_clean: ["官方未给出安全通过判定", "The official verdict is not clean"],
  clawhub_verdict_expired: ["官方判定已过期或撤销", "Verdict expired or withdrawn"],
  clawhub_identity_mismatch: ["发布者或版本不一致", "Publisher or version does not match"],
  clawhub_verdict_invalid: ["缺少有效的版本或安全证据", "Invalid release or verification evidence"],
  clawhub_scan_invalid: ["扫描时间缺失或冲突", "Missing or conflicting scan date"],
  clawhub_not_found: ["未找到该版本", "Version not found"],
  clawhub_integrity: ["文件与官方摘要不一致", "File integrity check failed"],
  clawhub_execution_required: ["该版本需要执行脚本或配置外部依赖", "This version requires execution or external dependencies"],
  clawhub_file_missing: ["缺少必要的包内资料", "A required file is missing"],
  clawhub_dependency_unclear: ["无法唯一确定必要资料", "Required reference cannot be resolved"],
  clawhub_unsupported_file: ["必需文件不符合只读文本要求", "A required file is not supported text"],
  clawhub_size_limit: ["文件数量或大小超限", "Too many files or too much data"],
  clawhub_path_too_long: ["包内资料路径超过 256 字节", "Resource path exceeds 256 bytes"],
  clawhub_trial_budget: ["正文和必读资料超出试用容量", "Required content exceeds the trial budget"],
  clawhub_unsafe_path: ["资料路径不安全", "Unsafe path"],
  clawhub_duplicate_path: ["资料路径冲突", "Duplicate paths"],
  clawhub_manifest_invalid: ["文件清单无效", "Invalid manifest"],
  clawhub_timeout: ["技能市场响应超时，请重新检查", "Registry timed out. Check again"],
  clawhub_unavailable: ["技能市场暂时不可用", "Registry unavailable"],
  clawhub_busy: ["技能市场请求频繁，请稍后重试", "Registry busy. Try again shortly"],
  clawhub_workspace_storage_unavailable: ["当前工作区未连接数据库，无法保存正文", "Database storage is unavailable"],
  clawhub_confirmed_content_changed: ["同版本内容已变化，请重新核对清单", "The release changed. Review the files again."],
  clawhub_completion_required: ["请从已安装详情补全原版本", "Complete this release from the installation details"],
  clawhub_confirmation_required: ["请重新核对版本与内容", "Recheck version and content"],
};
export function releaseFailure(failure: Failure, zh: boolean) {
  const { path, source, line, code } = failure;
  const reason = explanations[code]?.[zh ? 0 : 1] ?? (zh ? "检查未完成，请重试" : "Unable to check. Retry");
  return [reason, path, source && [source, line].filter(Boolean).join(" ∙ ")].filter(Boolean).join(" · ");
}

export function SkillPreview({ rep, slug, version, zh, onInstall, busy, completion = false }: {
  rep: string; slug: string; version?: string | undefined; zh: boolean; busy: boolean; completion?: boolean;
  onInstall: (item: Preview) => void;
}) {
  const [selected, setSelected] = useState(version ?? "");
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ key: string; data: Preview | Failure }>();
  const params = new URLSearchParams({ rep, slug, version: selected.trim() });
  const key = params.toString() + "&attempt=" + attempt;
  const data = result?.key === key ? result.data : undefined;
  const failure = data && "code" in data ? data : undefined;
  const preview = data && "contentDigest" in data ? data : undefined;
  const evidence = preview ?? failure?.evidence;
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/dashboard/skills/preview?" + key, { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!controller.signal.aborted) setResult({ key, data: response.ok && body.contentDigest ? body : { ...body, code: body.code ?? "unavailable" } });
      } catch {
        if (!controller.signal.aborted) setResult({ key, data: { code: "unavailable" } });
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key]);

  const reasons: Record<string,string> = zh
    ? { instructions: "技能正文", required: "明确引用", scene: "场景指南", reference: "支持目录或关联资料" }
    : { instructions: "Instructions", required: "Referenced", scene: "Scene guide", reference: "Supported folder or related text" };
  const skipped = zh ? "未检查" : "Not checked";
  const pass = zh ? "通过" : "Passed";
  const blocked = zh ? "未通过" : "Blocked";
  const pending = zh ? "检查中…" : "Checking…";
  const incompatible = failure && ["clawhub_execution_required","clawhub_unsupported_file","clawhub_dependency_unclear","clawhub_file_missing","clawhub_trial_budget"].includes(failure.code);
  return <section className="skills-detail-section" aria-live="polite" aria-busy={!data}>
    <h3>{zh ? "安装前检查" : "Review release"} · {slug}</h3>
    <label>{zh ? "指定版本" : "Version"} <input disabled={busy || completion} placeholder={zh ? "最新版本" : "Latest"}
      maxLength={64} value={selected} onChange={e => setSelected(e.target.value)} /></label>
    <dl className="skills-detail-facts">
      <div><dt>{zh ? "发布者与版本" : "Publisher and version"}</dt><dd>{evidence ? "@"+evidence.ownerHandle+" · v"+evidence.version : !data ? pending : failure?.code === "clawhub_identity_mismatch" ? blocked : skipped}</dd></div>
      <div><dt>{zh ? "官方判定" : "Official verdict"}</dt><dd>{evidence ? pass : !data ? pending : failure && ["clawhub_not_clean","clawhub_scan_invalid","clawhub_verdict_expired","clawhub_verdict_invalid"].includes(failure.code) ? blocked : skipped}</dd></div>
      {evidence && <><div><dt>{zh ? "扫描时间" : "Scanned"}</dt><dd>{new Date(evidence.scanCheckedAt).toLocaleString()}</dd></div>
        <div><dt>{zh ? "本次核验" : "Checked"}</dt><dd>{new Date(evidence.verdictObservedAt).toLocaleString()}</dd></div></>}
      <div><dt>{zh ? "文件完整性" : "Integrity"}</dt><dd>{preview ? pass : !data ? pending : failure?.code === "clawhub_integrity" ? blocked : skipped}</dd></div>
      <div><dt>{zh ? "纯文本与依赖" : "Text compatibility"}</dt><dd>{preview ? pass : !data ? pending : incompatible ? blocked : skipped}</dd></div>
    </dl>
    {failure && <div role="alert" className="skills-banner is-error">{releaseFailure(failure, zh)}</div>}
    {preview && <>
      <details><summary>{zh ? "将导入的文本" : "Text files"} ({preview.files.length})</summary>
        {preview.files.map(f => <p key={f.path}>{f.path} · {f.size} B · {reasons[f.reason]}</p>)}
      </details>
      <details><summary>{zh ? "不导入、不执行" : "Excluded, never executed"} ({preview.excluded.length})</summary>
        {preview.excluded.map(p => <p key={p}>{p} · {p === "README.md" ? (zh ? "仅用于核对索引" : "Index only")
          : /\.(?:md|markdown|txt)$/i.test(p) ? (zh ? "未纳入可读清单" : "Outside the readable set")
          : (zh ? "非支持的只读文本" : "Unsupported file type")}</p>)}</details>
      <button className="dashboard-v2-button-primary" type="button" disabled={busy} onClick={() => onInstall(preview)}>
        {completion ? (zh ? "确认补全正文" : "Complete installation") : (zh ? "确认安装到工作区" : "Confirm install")} · v{preview.version}
      </button>
    </>}
    {data && <button type="button" disabled={busy} className="dashboard-v2-button-secondary" onClick={() => retry(n => n+1)}>
      {zh ? "重新检查" : "Check again"}</button>}
  </section>;
}
