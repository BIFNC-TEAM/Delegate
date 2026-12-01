"use client";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { PreparationEditor, RequestDetail, requestConversationDisplay, requestOperationKey, acknowledgeOperationKeys, type Preparation, type RequestRow, type Perform } from "@delegate/web-ui/service-request-controls";
import "./representative-request-prompt.css";
import { routeRequestTextConfirmation } from "./request-text-confirmation";

export type RequestPromptApi = { confirmText(text: string, hasAttachments?: boolean): Promise<"submitted" | "blocked" | "not_applicable"> };

type Snapshot = { preparations: Preparation[]; requests: { items: RequestRow[] } };
export type RequestPromptTarget = { key: string; versionKey: string; label: string; compact: boolean } & (
  { preparation: Preparation; request?: never } | { request: RequestRow; preparation?: never }
);
const empty: Snapshot = { preparations: [], requests: { items: [] } };
const errors: Record<string, string> = {
  authentication_required: "登录已失效，请重新登录后继续。",
  revision_conflict: "草稿已更新，请检查最新版本。",
  state_conflict: "申请已处理，正在读取最新结果。",
  preparation_state_conflict: "草稿已处理，正在读取最新结果。",
  invalid_options: "请检查回复选项。",
  duplicate_options: "回复选项不能重复。",
  additional_information_required: "该选项还需要补充具体信息，请填写后再提交。",
  request_not_permitted: "服务规则已更新，此类别当前不能申请。已填写内容保留，可取消后选择其他类别。",
  clarification_in_progress: "代表仍在整理，请等待当前任务完成。",
  transaction_retry_exhausted: "服务冲突重试后仍未成功，内容已保留，请稍后重试。",
  human_control_active: "当前由人工接待，可通过独立申请表单提交。",
};

export function requestPromptTargets(snapshot: Snapshot): RequestPromptTarget[] {
  const preparations = snapshot.preparations.filter(p => ["draft", "clarifying"].includes(p.status));
  const preparingParents = new Set(preparations.map(p => p.parentId));
  return [
    ...preparations.map(preparation => {
      const waiting = preparation.confirmationPending || preparation.payload.awaitingAgent && preparation.clarificationState !== "failed";
      const failed = preparation.publicationState === "failed";
      return { key: `preparation:${preparation.id}`, versionKey: `preparation:${preparation.id}:${preparation.revision}:${preparation.status}:${Boolean(waiting)}:${failed}:${preparation.clarificationState ?? ""}`,
        label: preparation.clarificationState === "failed" ? "答案已保存，整理未完成" : preparation.clarificationState === "held" ? "答案已保存，当前人工接待" : failed ? "上次发布未完成" : preparation.confirmationPending ? "申请已确认，正在发布" : preparation.payload.awaitingAgent ? "补充信息已提交，等待代表整理" : preparation.status === "clarifying" ? "代表需要你补充信息" : "申请草稿待确认",
        compact: Boolean(waiting || failed), preparation };
    }),
    ...snapshot.requests.items.filter(r => r.direction === "owner_to_visitor" && r.status === "pending" && !preparingParents.has(r.id))
      .reverse().map(request => ({ key: `request:${request.id}`, versionKey: `request:${request.id}`, label: "owner需要你补充信息", compact: false, request })),
  ].sort((a, b) => Number(a.compact) - Number(b.compact));
}

export function requestPromptIsOpen(target: RequestPromptTarget | undefined, collapsedVersions: ReadonlySet<string>, expandedVersion: string | null): boolean {
  return Boolean(target && (expandedVersion === target.versionKey || (!target.compact && !collapsedVersions.has(target.versionKey))));
}

/** Apply only a successful server acknowledgement, so a slow/failed refresh
 * cannot leave the just-completed controls active or invite a duplicate write. */
export function acknowledgeRequestPrompt(snapshot: Snapshot, body: Record<string, unknown>, result: unknown): Snapshot {
  if (!result || typeof result !== "object") return snapshot;
  const value = result as Preparation & RequestRow;
  if (["preview", "edit", "cancel", "confirm", "retry_clarification"].includes(String(body.operation)) && value.payload && value.id) {
    const acknowledged = body.operation === "retry_clarification" && value.status === "clarifying" && value.payload.awaitingAgent
      ? { ...value, clarificationState: "pending" as const } : value;
    return { ...snapshot, preparations: [acknowledged, ...snapshot.preparations.filter(p => p.id !== value.id)] };
  }
  if (body.operation === "clarify") return { ...snapshot, preparations: snapshot.preparations.map(p => p.id === body.id ? { ...p, revision: p.revision + 1,
    clarificationState: (result as { heldForOperator?: boolean }).heldForOperator ? "held" as const : "pending" as const,
    payload: { ...p.payload, awaitingAgent: true } } : p) };
  if (["confirm", "select"].includes(String(body.operation)) && value.direction && value.id) return {
    ...snapshot, preparations: body.operation === "confirm" ? snapshot.preparations.map(p => p.id === body.id ? { ...p, status: "published" } : p) : snapshot.preparations,
    requests: { ...snapshot.requests, items: [value, ...snapshot.requests.items.filter(r => r.id !== value.id)] },
  };
  return snapshot;
}

/** The existing chat owns the conversation; this component only supplies its
 * pending, explicitly bound interactions above that chat's input composer. */
export function RepresentativeRequestPrompt({ slug, authenticated, refreshKey, apiRef }: { slug: string; authenticated: boolean; refreshKey: string; apiRef?: Ref<RequestPromptApi> }) {
  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsedVersions, setCollapsedVersions] = useState(new Set<string>());
  const [expandedVersion, setExpandedVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loginRequired, setLoginRequired] = useState(false);
  const busyRef = useRef(false);
  const editingDraft = useRef(false);
  const onEditingChange = useCallback((editing: boolean) => { editingDraft.current = editing; }, []);
  const requestKeys = useRef(new Map<string, string>());
  const loadEpoch = useRef(0);
  const scopeKey = `${slug}:${authenticated}`;
  const activeScope = useRef<string | null>(scopeKey);
  const scopeEpoch = useRef(0);
  const readyScope = useRef<string | null>(null);
  // Invalidate before exposing the new imperative API or painting old controls.
  useLayoutEffect(() => {
    if (activeScope.current !== scopeKey) {
      activeScope.current = scopeKey;
      ++scopeEpoch.current; ++loadEpoch.current;
      readyScope.current = null; editingDraft.current = false; busyRef.current = false;
      requestKeys.current.clear();
      setSnapshot(empty); setSelected(null); setExpandedVersion(null); setCollapsedVersions(new Set());
      setBusy(false); setError(""); setLoginRequired(false);
    }
    return () => {
      activeScope.current = null;
      ++scopeEpoch.current; ++loadEpoch.current;
      readyScope.current = null;
    };
  }, [scopeKey]);
  const panel = useRef<HTMLElement>(null);
  const endpoint = `/reps/${encodeURIComponent(slug)}/request-workflow`;
  const load = useCallback(async (signal?: AbortSignal) => {
    if (activeScope.current !== scopeKey) return;
    const epoch = ++loadEpoch.current;
    const contextEpoch = scopeEpoch.current;
    const current = () => !signal?.aborted && epoch === loadEpoch.current
      && contextEpoch === scopeEpoch.current && activeScope.current === scopeKey;
    try {
      const items: RequestRow[] = [];
      let first: Snapshot | undefined;
      let cursor: string | null = null;
      const seen = new Set<string>();
      do {
        const params = new URLSearchParams({ box: "received", status: "pending" });
        if (cursor) params.set("cursor", cursor);
        const response = await fetch(`${endpoint}?${params}`, { credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}) });
        const data = await response.json();
        if (!current()) return;
        if (response.status === 401 || response.status === 403) {
          readyScope.current = null;
          setSnapshot(empty); setLoginRequired(response.status === 401);
          if (response.status === 403) setError("当前账号无权继续这条申请。");
          return;
        }
        if (!response.ok) throw new Error(data.error ?? "request_workflow_unavailable");
        first ??= data;
        items.push(...data.requests.items);
        cursor = data.requests.nextCursor ?? null;
        if (cursor && seen.has(cursor)) throw new Error("invalid_cursor");
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (!first) return;
      if (!current()) return;
      readyScope.current = scopeKey;
      setLoginRequired(false); setSnapshot({ ...first, requests: { items } });
      setError(current => ["申请交互暂时无法加载，正在重试。", "操作已保存，暂时无法刷新最新状态，请稍后重试刷新。"].includes(current) ? "" : current);
    } catch (cause) {
      if (!current()) return;
      readyScope.current = null;
      throw cause;
    }
  }, [endpoint, scopeKey]);
  useEffect(() => {
    if (!authenticated) { readyScope.current = null; setSnapshot(empty); return; }
    const controller = new AbortController();
    const refresh = () => {
      if (busyRef.current || document.visibilityState !== "visible") return;
      void load(controller.signal).catch(() => {
        if (!controller.signal.aborted) setError("申请交互暂时无法加载，正在重试。");
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 2500);
    return () => { controller.abort(); clearInterval(timer); ++loadEpoch.current; };
  }, [authenticated, load, refreshKey]);

  const targets = requestPromptTargets(snapshot);
  const target = targets.find(t => t.key === selected) ?? targets[0];
  const open = requestPromptIsOpen(target, collapsedVersions, expandedVersion);
  const focusKey = open && target ? `${target.key}:${target.preparation?.status ?? "question"}` : "";
  useEffect(() => {
    if (!focusKey) return;
    const active = document.activeElement;
    // Do not interrupt someone typing an unrelated message.
    if (active instanceof HTMLTextAreaElement && active.value) return;
    panel.current?.focus({ preventScroll: true });
  }, [focusKey]);

  const perform: Perform = async body => {
    if (busyRef.current || activeScope.current !== scopeKey) return null;
    const contextEpoch = scopeEpoch.current;
    const current = () => contextEpoch === scopeEpoch.current && activeScope.current === scopeKey;
    busyRef.current = true; setBusy(true); setError("");
    ++loadEpoch.current; // Do not accept an older in-flight poll after this write.
    const key = requestOperationKey(requestKeys.current, body);
    try {
      const response = await fetch(endpoint, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(["preview", "clarify", "form"].includes(String(body.operation)) ? { ...body, key } : body) });
      const result = await response.json();
      if (!current()) return null;
      if (!response.ok) {
        if ([401, 403].includes(response.status)) { readyScope.current = null; setSnapshot(empty); }
        if (response.status === 401) setLoginRequired(true);
        throw new Error(result.error ?? "request_workflow_unavailable");
      }
      acknowledgeOperationKeys(requestKeys.current, body);
      const acknowledged = acknowledgeRequestPrompt(snapshot, body, result);
      setSnapshot(acknowledged);
      if (["clarify", "retry_clarification", "preview", "confirm", "select", "cancel"].includes(String(body.operation))) {
        setExpandedVersion(null);
        // Also keep an older unrelated draft from popping up as this one ends.
        setCollapsedVersions(current => new Set([...current, ...targets.map(t => t.versionKey), ...requestPromptTargets(acknowledged).map(t => t.versionKey)]));
      }
      if (result.id && ["draft", "clarifying"].includes(result.status)) setSelected(`preparation:${result.id}`);
      else if (["confirm", "select", "cancel"].includes(String(body.operation))) setSelected(null);
      try { await load(); }
      catch { if (current()) setError("操作已保存，暂时无法刷新最新状态，请稍后重试刷新。"); }
      return current() ? result : null;
    } catch (cause) {
      if (!current()) return null;
      const code = cause instanceof Error ? cause.message : "request_workflow_unavailable";
      setError(errors[code] ?? "操作尚未确认成功，请检查当前状态后重试。");
      if (target) setExpandedVersion(target.versionKey);
      await load().catch(() => undefined);
      return null;
    } finally { if (current()) { busyRef.current = false; setBusy(false); } }
  };

  useImperativeHandle(apiRef, () => ({ confirmText: async (text, hasAttachments = false) => {
    const decision = routeRequestTextConfirmation({ preparations: snapshot.preparations, selectedKey: selected, displayedKey: target?.key ?? null,
      text, editing: editingDraft.current, busy: busyRef.current,
      ready: authenticated && readyScope.current === scopeKey && activeScope.current === scopeKey, hasAttachments });
    if (decision.type === "chat") return "not_applicable";
    if (decision.type === "blocked") {
      setError(decision.error);
      if (target) setExpandedVersion(target.versionKey);
      return "blocked";
    }
    return await perform(decision.operation) ? "submitted" : "blocked";
  } }));

  if (!authenticated) return null;
  if (!target && !error && !loginRequired) return null;
  const loginHref = `/reps/${encodeURIComponent(slug)}/auth/login?returnTo=${encodeURIComponent(`/reps/${slug}`)}`;
  return <>
    {!open && target && <div className="representative-request-compact"><button className="representative-request-resume" type="button" onClick={() => setExpandedVersion(target.versionKey)}>{target.label}{targets.length > 1 ? ` · ${targets.length} 项` : ""}</button>{error && <p role="alert" className="representative-request-error">{error}</p>}</div>}
    <section hidden={!open && Boolean(target)} ref={panel} tabIndex={-1} className="representative-request-prompt" role="region" aria-labelledby="representative-request-prompt-title">
    <header className="representative-request-prompt-header">
      <strong id="representative-request-prompt-title">{target?.label ?? "申请交互"}</strong>
      {target && <button type="button" disabled={busy} onClick={() => { setExpandedVersion(null); setCollapsedVersions(current => new Set([...current, target.versionKey])); }}>收起</button>}
    </header>
    {(targets.length > 1 || Boolean(selected && selected !== target?.key)) && <label className="representative-request-target">待处理事项<select value={targets.some(t => t.key === selected) ? selected! : ""} disabled={busy} onChange={e => { setSelected(e.target.value); setExpandedVersion(targets.find(t => t.key === e.target.value)?.versionKey ?? null); }}><option value="" disabled>请选择要处理的事项</option>{targets.map((t, i) => <option key={t.key} value={t.key}>{i + 1}. {t.label} · {(t.preparation?.payload.question ?? t.preparation?.payload.items[0]?.content ?? t.request?.content ?? "").slice(0, 50)}</option>)}</select></label>}
    {error && <p role="alert" className="representative-request-error">{error}</p>}
    {loginRequired ? <a href={loginHref}>重新登录后继续 →</a> : target && <RequestPromptCard key={`${target.key}:${target.preparation?.status ?? "question"}`} target={target} busy={busy} perform={perform} onEditingChange={onEditingChange} />}
  </section></>;
}

export function RequestPromptCard({ target, busy, perform, onEditingChange }: { target: RequestPromptTarget; busy: boolean; perform: Perform; onEditingChange?: (editing: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);
  if (target.request) return <RequestDetail row={target.request} canAct={target.request.status === "pending"} role="visitor" busy={busy} perform={perform} rows={[]} select={() => undefined} embedded />;
  const p = target.preparation;
  if (!["draft", "clarifying"].includes(p.status)) return <p>此项已处理，请查看对话中的最新结果。</p>;
  if (p.publicationState === "failed") return <div><p role="alert">这份草稿此前已确认，但尚未发布成功。已提交的其他申请不受影响。</p><p>{p.payload.items.map(i => requestConversationDisplay(i.content, "visitor", p)).join("\n")}</p><div className="sr-actions"><button type="button" disabled={busy} onClick={() => void perform({ operation: "edit", id: p.id, revision: p.revision, items: p.payload.items.map(item => ({ content: item.content, options: item.options.map(({ id, label }) => ({ id, label })) })) })}>重新检查草稿</button><button type="button" disabled={busy} onClick={() => void perform({ operation: "cancel", id: p.id, revision: p.revision })}>取消此草稿</button></div></div>;
  if (p.confirmationPending) return <p role="status">当前草稿已确认，代表正在发布。实际提交结果会显示在对话中。</p>;
  if (p.status === "clarifying" || editing) return <PreparationEditor key={`${p.id}:${p.revision}:${p.visitorName}:${p.ownerName}`} preparation={p} busy={busy} perform={async body => { const result = await perform(body); if (result && body.operation === "edit") { setEditing(false); onEditingChange?.(false); } return result; }} embedded />;
  return <div className="representative-request-preview">
    <p className="representative-request-hint">请检查下面的草稿，确认后才会正式发送给 owner。</p>
    {p.payload.items.map(item => <div key={item.itemId}><p className="representative-request-body">{requestConversationDisplay(item.content, "visitor", p)}</p><span className="representative-request-hint">对方可选的回复</span><ul>{item.options.map(o => <li key={o.id}>{o.label}</li>)}</ul></div>)}
    <div className="sr-actions"><button type="button" disabled={busy || p.confirmationPending} onClick={() => { setEditing(true); onEditingChange?.(true); }}>修改草稿</button><button type="button" className="sr-primary" disabled={busy || p.confirmationPending} onClick={() => void perform({ operation: "confirm", id: p.id, revision: p.revision })}>{p.confirmationPending ? "已确认，等待代表发布…" : busy ? "正在处理…" : "确认并发送申请"}</button></div>
  </div>;
}
