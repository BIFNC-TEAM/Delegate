"use client";
import { useState } from "react";
import { Clock3, FolderLock, Wifi, FileClock, FolderOpen, ShieldCheck, Info } from "lucide-react";
import type { RepresentativeSetupSnapshot } from "./dashboard-representative-setup";
import { WorkbenchDialog } from "./workbench-dialog";
import { WorkbenchPanelHeading, DraftStatus } from "./representative-workbench";
import { TechnicalApprovals } from "./technical-approvals";
import { ComputePolicyStatus } from "./compute-policy-status";
import { WorkbenchMemory } from "./workbench-memory";
type Task = RepresentativeSetupSnapshot["compute"];
const ops = {
  read: "读取工作区文件",
  exec: "执行一次性命令",
  write: "写入工作区文件",
  process: "运行持续任务",
  browser: "浏览公开网页",
  mcp: "调用外部工具",
};
const policies = { ask: "需要审批", allow: "直接允许", deny: "禁止执行" };
const networks = { no_network: "无网络", allowlist: "指定域名（仅外部工具）", full: "完全联网" };
const files = {
  workspace_only: "仅工作区",
  read_only_workspace: "工作区只读",
  ephemeral_full: "完整临时环境",
};

function Choice<K extends string>({
  label,
  value,
  options,
  change,
}: {
  label: string;
  value: K;
  options: Record<K, string>;
  change: (v: K) => void;
}) {
  return (
    <label className="d-field">
      <span className="d-label">{label}</span>
      <select value={value} onChange={(e) => change(e.target.value as K)}>
        {(Object.keys(options) as K[]).map((k) => (
          <option key={k} value={k}>
            {options[k]}
          </option>
        ))}
      </select>
      {label === ops.process && <span className="d-help">长期运行的后台进程</span>}
      {label === ops.mcp && <span className="d-help">已接入的工具（MCP）</span>}
    </label>
  );
}
function Editor({ task, apply, close }: { task: Task; apply: (t: Task) => void; close: () => void }) {
  const [t, set] = useState(task),
    [domains, setDomains] = useState(task.networkAllowlist.join("\n")),
    [error, fail] = useState("");
  function save() {
    const entries = domains
      .split(/\r?\n/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    if (
      t.networkMode === "allowlist" &&
      (!entries.length ||
        entries.length > 50 ||
        entries.some(
          (x) =>
            x.length > 253 ||
            !/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
              x,
            ),
        ))
    )
      return fail("请填写 1～50 个有效域名，每行一个，不含协议、端口或路径。");
    if (!Number.isInteger(t.maxSessionMinutes) || t.maxSessionMinutes < 5 || t.maxSessionMinutes > 240)
      return fail("单次任务时长需为 5～240 分钟之间的整数。");
    if (
      !Number.isInteger(t.artifactRetentionDays) ||
      t.artifactRetentionDays < 1 ||
      t.artifactRetentionDays > 365
    )
      return fail("生成文件保留时间需为 1～365 天之间的整数。");
    apply({ ...t, networkAllowlist: t.networkMode === "allowlist" ? entries : task.networkAllowlist });
    close();
  }
  return (
    <WorkbenchDialog
      drawer
      title="调整执行设置"
      onClose={close}
      footer={
        <>
          {error && <span role="alert">{error}</span>}
          <button className="d-button" onClick={close}>
            取消
          </button>
          <button className="d-button d-primary" onClick={save}>
            应用到草稿
          </button>
        </>
      }
    >
      <p className="d-exec-intro">默认值已填好，只需调整与你的服务有关的项目。</p>
      <section className="d-exec-setting-section">
        <h3><ShieldCheck size={16} />操作权限</h3>
        <p className="d-help">控制技术操作是否需要审批。见面、折扣等业务决定请在“知识与规则 → 服务边界”中设置。</p>
        <div className="d-grid2">
          {(Object.keys(ops) as (keyof typeof ops)[]).map((k) => (
            <Choice
              key={k}
              label={ops[k]}
              value={t.capabilityModes[k]}
              options={policies}
              change={(v) => set({ ...t, capabilityModes: { ...t.capabilityModes, [k]: v } })}
            />
          ))}
        </div>
      </section>
      <section className="d-exec-setting-section">
        <h3><FolderOpen size={16} />文件与网络</h3>
        <div className="d-grid2">
          <Choice
            label="任务联网范围"
            value={t.networkMode}
            options={networks}
            change={(networkMode) => set({ ...t, networkMode })}
          />
          <Choice
            label="文件访问范围"
            value={t.filesystemMode}
            options={files}
            change={(filesystemMode) => set({ ...t, filesystemMode })}
          />
        </div>
        {t.networkMode === "allowlist" && (
          <label className="d-field">
            外部工具可访问的域名
            <textarea
              rows={3}
              maxLength={12750}
              value={domains}
              onChange={(e) => setDomains(e.target.value)}
              placeholder="api.example.com"
            />
            每行一个，最多 50 行，不包含协议或路径。
          </label>
        )}
        <div className="d-exec-constraints">
          <Info size={14} />
          <div>
            {t.networkMode === "no_network" && <p>任务环境未联网，浏览权限不会自动开启网络访问。</p>}
            {t.networkMode === "allowlist" && <p>指定域名仅约束外部工具流量。</p>}
            {t.filesystemMode === "read_only_workspace" && <p>写入权限不会扩大只读工作区的访问范围。</p>}
            {t.networkMode === "full" && <p>任务环境允许联网，仍需满足操作权限。</p>}
          </div>
        </div>
        <p className="d-help">文件范围仅针对任务环境，“完整临时环境”不包含你的个人电脑。</p>
      </section>
      <section className="d-exec-setting-section">
        <h3><Clock3 size={16} />运行限制</h3>
        <div className="d-grid2">
          <label className="d-field">
            <span className="d-label">单次任务时长（分钟）</span>
            <input
              type="number"
              min={5}
              max={240}
              value={t.maxSessionMinutes || ""}
              onChange={(e) => set({ ...t, maxSessionMinutes: Number(e.target.value) })}
            />
            5～240 分钟
          </label>
          <label className="d-field">
            <span className="d-label">生成文件保留时间（天）</span>
            <input
              type="number"
              min={1}
              max={365}
              value={t.artifactRetentionDays || ""}
              onChange={(e) => set({ ...t, artifactRetentionDays: Number(e.target.value) })}
            />
            1～365 天，不影响知识库文件
          </label>
        </div>
      </section>
      <details className="d-exec-notes">
        <summary>查看当前环境的执行限制</summary>
        <p>网页对话仅支持受限 Python 单次计算，需选择完整临时环境。暂不支持通用命令和持续任务。</p>
        <p>读取需审批时，附件只能随计算任务一并审批。结果文件的写入权限也会单独核对。</p>
        <p>浏览网页需允许联网。外部工具仅能调用已绑定且通过安全分类的操作。</p>
      </details>
      <p className="d-exec-editor-footnote">操作权限与访问范围需同时满足，实际执行仍受平台限制。</p>
    </WorkbenchDialog>
  );
}
export function RepresentativeAdvanced({
  slug,
  task,
  update,
  save,
  dirty,
  busy,
  navigate,
  manager,
}: {
  slug: string;
  task: Task;
  update: (t: Task) => void;
  save: () => void;
  dirty: boolean;
  busy: boolean;
  navigate: (to: "basics" | "publication") => void;
  manager: boolean;
}) {
  const [edit, setEdit] = useState(false);
  const summary = Object.entries(policies)
    .map(([k, v]) => {
      const n = Object.values(task.capabilityModes).filter((m) => m === k).length;
      return n ? n + " 项" + v : "";
    })
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="d-execution-page">
      <section className="d-panel d-exec-card">
        <header className="d-panel-head">
          <WorkbenchPanelHeading
            title="任务执行"
            description="按需处理文件、生成交付内容，或调用工具完成操作。"
            icon="terminal"
          />
          <label className="d-switch">
            <input
              aria-label="启用任务执行"
              type="checkbox"
              checked={task.enabled}
              disabled={busy}
              onChange={(e) => update({ ...task, enabled: e.target.checked })}
            />
            {task.enabled ? "已开启" : "已关闭"}
          </label>
        </header>
        <div className="d-panel-body">
          {task.enabled ? (
            <div className="d-exec-overview">
              <div>
                <strong>当前执行设置</strong>
                <p>{summary}</p>
                <div className="d-exec-facts">
                  <span>
                    <Wifi />
                    {networks[task.networkMode]}
                  </span>
                  <span>
                    <FolderLock />
                    {files[task.filesystemMode]}
                  </span>
                  <span>
                    <Clock3 />
                    单次 {task.maxSessionMinutes} 分钟
                  </span>
                </div>
              </div>
              <button className="d-button" disabled={busy} onClick={() => setEdit(true)}>
                调整执行设置
              </button>
            </div>
          ) : (
            <p className="d-exec-off-note">日常接待无需开启；需要执行命令或运行工具时再配置。</p>
          )}
          {!busy && <ComputePolicyStatus compact representativeSlug={slug} locale="zh" savedRevision={slug} />}
          <TechnicalApprovals key={slug} slug={slug} />
          <div className="d-exec-card-meta">
            <FileClock />
            保存草稿，放宽权限需发布，收紧权限保存后立即生效。实际执行受平台限制。
          </div>
        </div>
      </section>
      {edit && <Editor task={task} apply={update} close={() => setEdit(false)} />}
      <WorkbenchMemory slug={slug} manager={manager} />
      <footer className="d-footer">
        <DraftStatus dirty={dirty} />
        <div className="d-row">
          <button data-memory-leave disabled={busy} className="d-button" onClick={() => navigate("basics")}>
            返回配置
          </button>
          <button disabled={busy} className="d-button" onClick={save}>
            {busy ? "正在保存…" : "保存草稿"}
          </button>
          <button
            data-memory-leave disabled={busy}
            className="d-button d-primary"
            onClick={() => navigate("publication")}
          >
            前往发布检查
          </button>
        </div>
      </footer>
    </div>
  );
}
