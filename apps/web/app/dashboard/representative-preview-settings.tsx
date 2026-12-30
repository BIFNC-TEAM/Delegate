import {
  boundaryLabels,
  boundaryPresets,
} from "@delegate/domain/representative-knowledge-settings";
import type { RepresentativeOperationsSnapshot } from "@delegate/web-data";
import type { RepresentativeSetupSnapshot } from "./dashboard-representative-setup";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import { FileDown } from "lucide-react";

type Snapshot =
  | RepresentativeSetupSnapshot
  | NonNullable<RepresentativeOperationsSnapshot["publishedPreview"]>;
export type PreviewAsset = {
  id: string;
  title: string;
  originalFileName: string | null;
  originalAvailable?: boolean;
  status: string;
};
const labels: Record<string, string> = {
  zh: "中文",
  "zh-CN": "中文",
  en: "英文",
  mention_only: "仅被 @ 时",
  reply_or_mention: "被回复或 @ 时",
  always: "始终响应",
  allow: "直接允许",
  ask: "需要审批",
  deny: "禁止执行",
  defaultPolicyMode: "默认执行规则",
  exec: "执行命令",
  read: "读取文件",
  write: "写入文件",
  process: "后台进程",
  browser: "使用浏览器",
  mcp: "调用工具",
  networkMode: "网络访问",
  networkAllowlist: "允许访问的地址",
  filesystemMode: "文件访问",
  maxSessionMinutes: "最长运行时间（分钟）",
  artifactRetentionDays: "产物保留时间（天）",
  workspace_only: "仅工作区",
  disabled: "关闭",
  allowlist: "仅允许指定地址",
  restricted: "受限",
  no_network: "禁止联网",
  full: "允许联网",
  ephemeral_full: "临时完整文件系统",
  read_only_workspace: "工作区只读",
  readonly: "只读",
  none: "关闭",
};
function rows(values: [string, string][]) {
  return (
    <div className="d-summary">
      {values.map(([k, v]) => (
        <div key={k}>
          <span>{labels[k] ?? k}</span>
          <span>{v || "—"}</span>
        </div>
      ))}
    </div>
  );
}
export function PreviewSettings({
  current,
  assets,
  linkedIds,
  published,
}: {
  current: Snapshot;
  assets: PreviewAsset[];
  linkedIds: string[];
  published: boolean;
}) {
  const settings = current.knowledgeSettings;
  const ids =
    settings?.files.map((f) => f.id) ??
    (published
      ? "fileIds" in current
        ? (current.fileIds ?? [])
        : []
      : linkedIds);
  const files = ids.map(id => {
    const asset = assets.find(a => a.id === id);
    const original = published && "originals" in current ? current.originals?.find(f => f.id === id) : undefined;
    const name = original?.title || asset?.originalFileName || asset?.title || id;
    if (published) {
      const allow = "downloadableIds" in current && !!current.downloadableIds?.includes(id);
      const reason = original?.reason || (original?.allowed ? "公开页面暂未开放" : "未开放下载");
      return {id, name, allow, note: allow ? "仅登录访客可下载" : reason};
    }
    const selected = settings?.files.some(f => f.id === id && f.allowDownload);
    const reason = asset?.status !== "ready" ? "文件尚未就绪" : !asset.originalAvailable ? "原件不可用" : null;
    const allow = !reason && !!selected;
    return {id, name, allow, note: reason || (allow ? "草稿已勾选下载" : "草稿未开放下载")};
  });
  const downloads = files.filter(f => f.allow);
  const faq = current.knowledgePack.faq,
    featured = settings?.featuredFaqIds ?? [];
  const channels = published ? current : (settings?.channels ?? current);
  const c = current.compute;
  const computeRows: [string, string][] = !c
    ? []
    : "rows" in c
      ? c.rows
      : Object.entries({
          defaultPolicyMode: c.defaultPolicyMode,
          ...c.capabilityModes,
          networkMode: c.networkMode,
          networkAllowlist: c.networkAllowlist.join("、"),
          filesystemMode: c.filesystemMode,
          maxSessionMinutes: c.maxSessionMinutes,
          artifactRetentionDays: c.artifactRetentionDays,
        }).map(([k, v]) => [k, String(v)]);
  return (
    <>
      {downloads.length > 0 && (
        <div className="d-download-preview">
          <strong>{published ? "仅登录访客可下载的文件" : "草稿中勾选的原件"}</strong>
          {downloads.map((f) => (
            <div key={f.id}>
              <FileDown size={15} />
              <span>{f.name}</span>
              <small>{f.note}</small>
            </div>
          ))}
          <p>{published ? "预览不提供原件下载。" :
            "仅登录访客可下载已授权的原件。更换原件或撤销权限后，须对已发布的原件单独授权。"}</p>
        </div>
      )}
      <details className="d-preview-settings">
        <summary>查看本次测试配置</summary>
        <div className="d-avatar-pair">
          <div>
            <RepresentativeAvatar name={current.name} url={current.avatarUrl} />
            <span>对外代理</span>
          </div>
        </div>
        {rows([
          ["名称", current.name],
          ["简介", current.tagline],
          [
            "语言",
            (current.languages ?? []).map((v) => labels[v] ?? v).join("、"),
          ],
        ])}
        <details>
          <summary>创建者身份简介</summary>
          <p className="d-small">{current.knowledgePack.identitySummary}</p>
          <p className="d-help">对外代理表达风格：{current.tone}</p>
        </details>
        <details>
          <summary>知识文件 · {files.length} 份</summary>
          {files.map((f) => (
            <div key={f.id} className="d-between">
              <span>{f.name}</span>
              <small>{f.note}</small>
            </div>
          ))}
          {current.knowledgePack.materials?.map((m, i) => (
            <div key={i}>
              <strong>{m.title}</strong>
              <p>{m.summary}</p>
              {m.url && <small>{m.url}</small>}
            </div>
          ))}
        </details>
        <details>
          <summary>常见问题 · {faq.length} 条</summary>
          <div className="d-faq-summary">
            <span>常见问题</span>
            <strong>
              {faq.length} 条 · 输入框常见问题 {featured.length} 条
            </strong>
          </div>
          {faq.length > 0 && (
            <details className="d-faq-snapshot">
              <summary>查看问答内容</summary>
              {faq.map((f) => (
                <section key={f.id} className="d-faq-snapshot-item">
                  <h3>{f.title}</h3>
                  <p>{f.summary}</p>
                  <small>
                    来源：{settings?.faqSources?.[f.id] || "手动整理"} ·{" "}
                    {featured.includes(f.id)
                      ? "展示在输入框上方"
                      : "仅作为回答依据"}
                  </small>
                </section>
              ))}
            </details>
          )}
        </details>
        <details>
          <summary>
            服务边界 ·{" "}
            {settings ? settings.boundaries.length + " 个场景" : "未配置"}
          </summary>
          {rows(
            (settings?.boundaries ?? []).map((b) => [
              boundaryPresets.find((p) => p.id === b.id)?.name || b.request,
              boundaryLabels[b.action],
            ]),
          )}
          {current.knowledgePack.policies?.map((rule, i) => (
            <div className="d-sb-legacy-text" key={i}>
              <strong>{rule.title}</strong>
              <p>{rule.summary}</p>
              {rule.url && <p className="d-help">{rule.url}</p>}
            </div>
          ))}
          {current.handoffPrompt && (
            <div className="d-sb-legacy-text">
              <strong>人工接待说明</strong>
              <p>{current.handoffPrompt}</p>
              {("contract" in current ||
                current.handoffWindowHours !== undefined) &&
                rows([
                  [
                    "人工评估时窗",
                    ("contract" in current
                      ? current.contract.handoffWindowHours
                      : current.handoffWindowHours) + " 小时",
                  ],
                ])}
            </div>
          )}
        </details>
        <details>
          <summary>
            任务执行{c ? (c.enabled ? " · 已开启" : " · 已关闭") : ""}
          </summary>
          {c ? (
            rows(
              computeRows
                .filter(
                  ([k]) =>
                    k !== "networkAllowlist" ||
                    computeRows.some(
                      ([key, v]) => key === "networkMode" && v === "allowlist",
                    ),
                )
                .map(([k, v]) => [k, labels[v] ?? v]),
            )
          ) : (
            <p className="d-help">此版本未配置任务执行。</p>
          )}
        </details>
        <details>
          <summary>发布渠道</summary>
          {rows([
            ["公开访问", channels.publicMode ? "允许" : "关闭"],
            [
              "群聊响应",
              labels[channels.groupActivation ?? ""] ??
                channels.groupActivation ??
                "此版本未记录",
            ],
          ])}
        </details>
        <p className="d-help">
          即时记忆、访问策略与套餐价格独立管理，不包含在此版本快照中。
        </p>
      </details>
    </>
  );
}
