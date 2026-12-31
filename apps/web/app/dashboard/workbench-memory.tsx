"use client";
import { useEffect, useRef, useState } from "react";
import { CalendarClock, Info } from "lucide-react";
import {
  loadMemorySettings,
  updateMemorySettings,
  MemorySettingsRequestError,
  type MemorySettings,
} from "./dashboard-memory-settings-api";
import { type Rule, rulesOf, toPolicy } from "./workbench-memory-policy";
import { policyFromSettings } from "./dashboard-representative-memory-settings";
import { WorkbenchDialog } from "./workbench-dialog";
import { WorkbenchPanelHeading } from "./representative-workbench";

function Summary({ rule: r }: { rule: Rule }) {
  return (
    <dl className="d-memory-list">
      {Object.entries({
        短期记忆: r.short ? "开启" : "关闭",
        长期记忆: r.long ? "开启" : "关闭",
        保留期限: r.days + " 天",
        到期处理: r.expiry === "DELETE" ? "停止用于回答，异步删除" : "归档，停止用于回答",
      }).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
export function WorkbenchMemory({
  slug,
  manager,
}: {
  slug: string;
  manager: boolean;
}) {
  const [live, setLive] = useState<MemorySettings>(),
    [draft, setDraft] = useState<Rule>(),
    [edit, setEdit] = useState<Rule>();
  const [modal, show] = useState(manager ? "manager" : ""),
    [retry, refresh] = useState(0),
    [busy, setBusy] = useState(false),
    [error, fail] = useState(""),
    [message, notify] = useState("");
  const destination = useRef<HTMLElement | null>(null);
  const [resume, setResume] = useState(false);
  const active = live && rulesOf(live),
    dirty = JSON.stringify(draft) !== JSON.stringify(active);
  useEffect(() => {
    if (manager) show("manager");
    const open = () => show("manager");
    window.addEventListener("delegate:memory-manager", open);
    return () => window.removeEventListener("delegate:memory-manager", open);
  }, [manager]);
  useEffect(() => {
    const abort = new AbortController();
    fail("");
    loadMemorySettings(slug, abort.signal)
      .then((s) => {
        if (!abort.signal.aborted) {
          setLive(s);
          setDraft(rulesOf(s));
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) fail("暂时无法读取记忆设置。");
      });
    return () => abort.abort();
  }, [slug, retry]);
  useEffect(() => {
    if (resume && !dirty && !busy) {
      const next = destination.current;
      destination.current = null;
      setResume(false);
      if (next?.isConnected) next.click();
      return;
    }
    if (!dirty && !busy) return;
    const block = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    const guard = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !(e.target instanceof Element)) return;
      const next = e.target.closest<HTMLElement>("a[href], [data-memory-leave]");
      if (!next) return;
      if (next instanceof HTMLAnchorElement) {
        if (next.target === "_blank" || next.hasAttribute("download")) return;
        const url = new URL(next.href);
        if (url.searchParams.get("rep") === slug && url.searchParams.get("setupSection") === "memory") return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (busy) return;
      destination.current = next;
      show("leave");
    };
    window.addEventListener("beforeunload", block);
    window.addEventListener("click", guard, true);
    return () => {
      window.removeEventListener("beforeunload", block);
      window.removeEventListener("click", guard, true);
    };
  }, [dirty, busy, resume, slug]);
  if (!active || !live || !draft)
    return (
      <section className="d-panel d-memory-status" role="status">
        <span>{error || "正在读取记忆设置…"}</span>
        {error && (
          <button className="d-button" onClick={() => refresh((n) => n + 1)}>
            重试
          </button>
        )}
      </section>
    );
  const change = (r: Rule) => {
    setDraft(r);
    notify("");
    fail("");
  };
  const close = () => {
    destination.current = null;
    show("");
    if (modal === "manager") {
      const url = new URL(window.location.href);
      if (url.searchParams.get("setupSection") === "memory") {
        url.searchParams.set("setupSection","compute");
        window.history.replaceState(null, "", url);
      }
    }
  };
  async function apply() {
    if (!live || !draft || busy) return;
    setBusy(true);
    fail("");
    try {
      const result = await updateMemorySettings(
        slug,
        live.revision,
        toPolicy(live, draft, policyFromSettings(live)),
      );
      setLive(result.settings);
      setDraft(rulesOf(result.settings));
      notify("记忆设置已应用，立即生效。");
      show("");
      if (destination.current) setResume(true);
    } catch (e) {
      fail(
        e instanceof MemorySettingsRequestError && e.status === 409
          ? "设置已在其他窗口更新，请重新读取后再修改。"
          : "未确认应用结果，请重试或重新读取。",
      );
      close();
    } finally {
      setBusy(false);
    }
  }
  const valid = edit && Number.isInteger(edit.days) && edit.days > 0 && edit.days <= 3650;
  return (
    <section className="d-panel d-exec-card">
      <header className="d-panel-head">
        <WorkbenchPanelHeading icon="brain" title="记忆" description="让交流保持连贯，与任务执行独立设置。" />
        <span className="d-badge teal">应用后立即生效</span>
      </header>
      <div className="d-panel-body">
        {(["short", "long"] as const).map((key) => {
          const title = key === "short" ? "短期记忆" : "长期记忆";
          return (
            <div className="d-memory-choice" key={key}>
              <div>
                <strong>{title}</strong>
                <p>
                  {key === "short"
                    ? "记住本次对话，方便连续交流。"
                    : "在之后的交流中，记住已授权的联系人偏好，积累去标识化的服务经验。"}
                </p>
                {key === "short" && !draft.short && (
                  <p className="d-memory-impact">后续提问可能缺少前文，需要重新说明背景。</p>
                )}
              </div>
              <label className="d-switch">
                <input
                  aria-label={"启用" + title}
                  type="checkbox"
                  checked={draft[key]}
                  disabled={busy}
                  onChange={(e) =>
                    change({
                      ...draft,
                      [key]: e.target.checked,
                      ...(key === "long" && !e.target.checked
                        ? { days: active.days, expiry: active.expiry }
                        : {}),
                    })
                  }
                />
                {draft[key] ? "已开启" : "已关闭"}
              </label>
            </div>
          );
        })}
        {draft.long && (
          <div className="d-memory-retention">
            <span>
              <CalendarClock />
              保留 {draft.days} 天 · 到期{draft.expiry === "DELETE" ? "异步删除" : "归档"}
            </span>
            <button
              className="d-button d-ghost"
              onClick={() => {
                setEdit(draft);
                show("edit");
              }}
            >
              调整
            </button>
          </div>
        )}
        {!draft.long && active.long && (
          <p className="d-memory-impact">应用后停止新的提取和召回，已有记忆不会立即删除。</p>
        )}
        <div className="d-memory-actions">
          <div>
            <button className="d-button d-ghost" onClick={() => show("manager")}>
              管理记忆
            </button>
            <span className="d-help">
              {dirty
                ? "有修改尚未应用"
                : "短期记忆" +
                  (active.short ? "开启" : "关闭") +
                  " · 长期记忆" +
                  (active.long ? "开启" : "关闭")}
            </span>
          </div>
          {dirty && (
            <div className="d-row">
              <button className="d-button" onClick={() => change(active)}>
                取消修改
              </button>
              <button className="d-button d-primary" onClick={() => show("review")}>
                应用记忆设置
              </button>
            </div>
          )}
        </div>
        {message && <p role="status">{message}</p>}
        {error && (
          <p role="alert">
            {error}
            <button className="d-button" onClick={() => refresh((n) => n + 1)}>
              重新读取
            </button>
          </p>
        )}
      </div>
      {modal === "manager" && (
        <WorkbenchDialog
          title="记忆管理"
          onClose={close}
          footer={
            <button className="d-button d-primary" onClick={close}>
              关闭
            </button>
          }
        >
          <div className="d-memory-manager">
            <p className="d-memory-hint"><Info size={16} />以下为「{live.representative.displayName}」当前生效的规则。条目示例不含真实联系人或对话数据。</p>
            <Summary rule={active} />
            <h3>记忆条目示例</h3>
            <table>
              <thead><tr><th>类型</th><th>内容示例</th><th>使用范围</th></tr></thead>
              <tbody>
                <tr><td>联系人偏好</td><td>偏好简短的书面说明</td><td>当前联系人与对外代理的授权范围</td></tr>
                <tr><td>服务经验</td><td>先了解目标，再整理可选方案</td><td>去标识化的服务经验</td></tr>
              </tbody>
            </table>
            <p className="d-help">短期记忆只用于本次对话，关闭它并不删除聊天记录。长期记忆关闭后停止新的提取和召回，已有记忆仍按保留规则处理。</p>
            <p className="d-help">跨渠道延续需要用户授权，不会自动合并不同渠道的身份。</p>
            <details>
              <summary>查看当前记忆使用范围</summary>
              <dl className="d-memory-list">
                <div><dt>联系人偏好</dt><dd>{live.basic.contactMemoryEnabled ? "已开启" : "未开启"}</dd></div>
                <div><dt>服务经验</dt><dd>{live.basic.representativeExperienceEnabled ? "已开启" : "未开启"}</dd></div>
                {Object.entries(live.channels).map(([name, c]) => (
                  <div key={name}>
                    <dt>{name === "web" ? "网页" : name === "matrix" ? "Matrix" : name === "telegram" ? "Telegram" : name}</dt>
                    <dd>召回{c.recallEnabled ? "开启" : "关闭"} · 提取{c.extractEnabled ? "开启" : "关闭"}</dd>
                  </div>
                ))}
              </dl>
            </details>
          </div>
        </WorkbenchDialog>
      )}
      {modal === "edit" && edit && (
        <WorkbenchDialog
          title="调整长期记忆保留规则"
          onClose={close}
          footer={
            <>
              <button className="d-button" onClick={close}>
                取消
              </button>
              <button
                className="d-button d-primary"
                disabled={!valid}
                onClick={() => {
                  change(edit);
                  close();
                }}
              >
                确认调整
              </button>
            </>
          }
        >
          <div className="d-grid2">
            <label className="d-field">
              保留期限（天）
              <input
                type="number"
                min={1}
                max={3650}
                value={edit.days || ""}
                onChange={(e) => setEdit({ ...edit, days: Number(e.target.value) })}
              />
            </label>
            <label className="d-field">
              到期处理
              <select
                value={edit.expiry}
                onChange={(e) =>
                  setEdit({ ...edit, expiry: e.target.value === "DELETE" ? "DELETE" : "ARCHIVE" })
                }
              >
                <option value="ARCHIVE">归档，停止用于回答</option>
                <option value="DELETE">删除，异步清理</option>
              </select>
            </label>
          </div>
          {!valid && <p role="alert">请输入 1～3650 之间的整数。</p>}
          <p className="d-help">调整后仍需点击“应用记忆设置”，才会更新当前策略。</p>
        </WorkbenchDialog>
      )}
      {modal === "leave" && (
        <WorkbenchDialog title="记忆设置尚未应用" onClose={close} footer={
          <>
            <button className="d-button" onClick={close}>继续编辑</button>
            <button className="d-button" onClick={() => {
              change(active);
              show("");
              setResume(true);
            }}>放弃记忆修改并继续</button>
            <button className="d-button d-primary" onClick={() => show("review")}>应用记忆设置并继续</button>
          </>
        }>
          <p>记忆设置需单独应用，保存代理草稿不会使记忆修改生效。</p>
        </WorkbenchDialog>
      )}
      {modal === "review" && (
        <WorkbenchDialog
          title="确认应用记忆设置"
          busy={busy}
          onClose={close}
          footer={
            <>
              <button className="d-button" disabled={busy} onClick={close}>
                取消
              </button>
              <button className="d-button d-primary" disabled={busy} onClick={apply}>
                {busy ? "正在应用…" : "确认应用"}
              </button>
            </>
          }
        >
          <Summary rule={draft} />
          <div className="d-memory-confirm-impact">
            {active.long && !draft.long && <p>关闭后停止新的提取和召回，已有记忆不会立即删除。</p>}
            {!active.long && draft.long && (
              <p>将开启授权范围内的联系人偏好、服务经验及受支持渠道的自动提取与召回。</p>
            )}
            {draft.long && draft.days < active.days && (
              <p>
                保留期限由 {active.days} 天缩短至 {draft.days} 天，已有记忆也按新期限处理。
              </p>
            )}
            {draft.long && draft.expiry === "DELETE" && <p>到期记忆将停止用于回答并异步删除。</p>}
          </div>
          <p>仅对当前代理立即生效，无需发布，不保存任务草稿。</p>
        </WorkbenchDialog>
      )}
    </section>
  );
}
