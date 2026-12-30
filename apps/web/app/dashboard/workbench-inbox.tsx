"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bot,
  CircleCheck,
  Inbox as InboxIcon,
  Mail,
  MessagesSquare,
  ScanSearch,
  Search,
  UserRound,
} from "lucide-react";
import type {
  ConversationInboxSnapshot as Inbox,
  ConversationDetailSnapshot as Detail,
} from "@delegate/web-data";
import type { Locale } from "@delegate/web-ui";
import { formatRelativeTime } from "./dashboard-time";
import {
  inboxRequest,
  inboxRows,
  leadState,
  type InboxFilter,
  type InboxTab,
  type LeadFilter,
} from "./workbench-inbox-list";
import { InboxThread, type ReplyDraft } from "./workbench-inbox-thread";
import "./workbench-inbox.css";

export function WorkbenchInbox({
  initial,
  initialDetail,
  ownerId,
  locale,
}: {
  initial: Inbox;
  initialDetail: Detail | null;
  ownerId: string;
  locale: Locale;
}) {
  const [data, setData] = useState(initial),
    [tab, setTab] = useState<InboxTab>("all"),
    [filter, setFilter] = useState<InboxFilter>("all"),
    [leadFilter, setLeadFilter] = useState<LeadFilter>("active");
  const [query, setQuery] = useState(""),
    [matches, setMatches] = useState<{ query: string; ids: string[] } | null>(null);
  const [chosen, setChosen] = useState(initialDetail?.id ?? ""),
    [mobileDetail, setMobileDetail] = useState(false);
  const [error, setError] = useState(""),
    [searchError, setSearchError] = useState(""),
    [revision, setRevision] = useState(0);
  const [drafts, setDrafts] = useState(() => new Map<string, ReplyDraft>());
  function editReply(id: string, text: string) {
    const draft = { text, key: crypto.randomUUID() };
    setDrafts(current => new Map(current).set(id, draft));
  }
  function acknowledgeReply(id: string, key: string) {
    // The sender may have unmounted and a new draft may already exist.
    setDrafts(current => {
      if (current.get(id)?.key !== key) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }
  const base =
    "/api/dashboard/representatives/" +
    encodeURIComponent(initial.representative.slug) +
    "/conversations";
  const refresh = useCallback(() => setRevision((x) => x + 1), []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let tag = "",
      checkedAt = 0;
    async function poll() {
      try {
        if (document.visibilityState !== "hidden") {
          const response = await fetch(base + "?poll=1", {
            cache: "no-store",
            signal: abort.signal,
            headers:
              tag && Date.now() - checkedAt < 60000
                ? { "If-None-Match": tag }
                : {},
          });
          if (response.status === 304) {
            setError("");
            return;
          }
          if (!response.ok) throw new Error("会话列表更新失败，请重试。");
          tag = response.headers.get("ETag") ?? "";
          checkedAt = Date.now();
          const next: Inbox = await response.json();
          if (!abort.signal.aborted) {
            setData(next);
            setError("");
          }
        }
      } catch (e) {
        if (!abort.signal.aborted)
          setError(e instanceof Error ? e.message : "会话列表更新失败。");
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(poll, 5000);
      }
    }
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [base, revision]);
  useEffect(() => {
    const key = query.trim(),
      abort = new AbortController();
    setSearchError("");
    // Keep the active thread mounted while rechecking the same search
    // against a fresh snapshot. Drop old IDs on a new query or on failure.
    if (!key || tab === "leads") {
      setMatches(null);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const ids = await inboxRequest<string[]>(
          base + "?messageQuery=" + encodeURIComponent(key),
          { signal: abort.signal },
        );
        if (!abort.signal.aborted) setMatches({ query: key, ids });
      } catch {
        if (!abort.signal.aborted) {
          setMatches(null);
          setSearchError("历史消息搜索失败，请重试。");
        }
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [base, query, tab, revision, data]);
  const results = useMemo(
    () =>
      inboxRows(
        data,
        tab,
        filter,
        leadFilter,
        query,
        new Set(matches?.query === query.trim() ? matches.ids : []),
        locale,
      ),
    [data, tab, filter, leadFilter, query, matches, locale],
  );
  const selected =
    results.rows.find((r) => r.id === chosen) ??
    (!chosen ? results.rows[0] : undefined);
  useEffect(() => {
    if (!chosen && selected && !window.matchMedia("(max-width:700px)").matches)
      setChosen(selected.id);
  }, [chosen, selected?.id]);
  // Keep the conversation open while reading it, even if marking it read removes it from the unread queue.
  const contact =
    selected?.contact ??
    (tab === "all" && filter === "unread"
      ? data.conversations.find((c) => c.id === chosen)
      : undefined);
  useEffect(() => {
    if (mobileDetail && !contact && !selected) setMobileDetail(false);
  }, [mobileDetail, contact, selected]);
  function switchTo(next: InboxTab, mode: InboxFilter = "all") {
    setTab(next);
    setFilter(mode);
    setLeadFilter("active");
    setChosen("");
    setMobileDetail(false);
  }
  function clear() {
    setQuery("");
    setFilter("all");
    setLeadFilter("active");
    setChosen("");
    setMobileDetail(false);
  }
  const active = data.pending.filter(
    (r) => contact && r.conversationId === contact.id,
  );
  const history = (data.handled ?? []).filter(
    (r) => r.conversationId === contact?.id && contact,
  );
  const metrics = [
    {
      key: "unread",
      name: "未读消息",
      value: data.metrics.unread,
      unit: "条",
      Icon: Mail,
    },
    {
      key: "suggested",
      name: "建议人工接管",
      value: results.suggested.size,
      unit: "场",
      Icon: UserRound,
    },
    {
      key: "pending",
      name: "待处理",
      value: data.pending.length,
      unit: "项",
      Icon: InboxIcon,
    },
    {
      key: "human",
      name: "人工接待中",
      value: data.metrics.humanActive,
      unit: "场",
      Icon: MessagesSquare,
    },
  ] as const;
  const tabs = [
    ["all", "全部会话", data.conversations.length],
    ["pending", "待处理", data.pending.length],
    ["leads", "线索", results.activeLeadCount],
    ["handled", "已处理", data.handled?.length ?? 0],
  ] as const;
  const filtered =
    !!query.trim() ||
    filter !== "all" ||
    (tab === "leads" && leadFilter !== "active");
  const directory =
    "/dashboard?rep=" +
    encodeURIComponent(data.representative.slug) +
    "&view=representatives&repSection=directory&lang=" +
    locale;
  return (
    <>
      <header className="d-inbox-head">
        <div>
          <div className="d-inbox-eyebrow">消息中心</div>
          <h1>会话与待处理</h1>
          <p>查看访客消息，发现潜在需求，处理需要你出面的事项。</p>
        </div>
        <div className="d-inbox-head-tools">
          <span className="d-inbox-agent-chip">
            <Bot />
            {data.representative.displayName}
          </span>
          <Link href={directory} className="d-button d-ghost">
            <ArrowLeft /> 对外代理
          </Link>
        </div>
      </header>
      <section className="d-inbox-metrics" aria-label="当前对外代理的会话数据">
        {metrics.map(({ key, name, value, unit, Icon }) => (
          <button
            type="button"
            key={key}
            className="d-inbox-metric"
            data-kind={key}
            aria-pressed={
              key === "pending"
                ? tab === "pending" && filter === "all"
                : tab === "all" && filter === key
            }
            onClick={() =>
              key === "pending" ? switchTo("pending") : switchTo("all", key)
            }
          >
            <span className="d-inbox-metric-icon">
              <Icon />
            </span>
            <span className="d-inbox-metric-label">{name}</span>
            <span className="d-inbox-metric-value">
              <strong>{value}</strong>
              <small>{unit}</small>
            </span>
          </button>
        ))}
      </section>
      <div className="d-inbox-toolbar">
        <nav className="d-inbox-tabs" aria-label="会话视图">
          {tabs.map(([key, label, count]) => (
            <button
              key={key}
              aria-pressed={tab === key}
              className={tab === key ? "active" : ""}
              onClick={() => switchTo(key)}
            >
              {label}
              <span>{count}</span>
            </button>
          ))}
        </nav>
        <div className="d-inbox-tools">
          <label className="d-inbox-search">
            <Search />
            <input
              maxLength={200}
              aria-label="搜索用户或消息"
              placeholder={
                tab === "leads" ? "搜索用户或线索" : "搜索用户或消息"
              }
              value={query}
              onChange={(e) => {
                setMatches(null);
                setQuery(e.target.value);
                setMobileDetail(false);
                setChosen("");
              }}
            />
          </label>
          {tab === "leads" ? (
            <select
              aria-label="筛选线索状态"
              value={leadFilter}
              onChange={(e) => {
                setLeadFilter(e.target.value as LeadFilter);
                setChosen("");
                setMobileDetail(false);
              }}
            >
              {Object.entries({
                active: "待评估与跟进中",
                new: "待评估",
                linked: "已加入待处理",
                dismissed: "已忽略",
                all: "全部线索",
              }).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          ) : (
            <select
              aria-label="筛选会话"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value as InboxFilter);
                setChosen("");
                setMobileDetail(false);
              }}
            >
              {Object.entries({
                all: "全部状态",
                unread: "有未读消息",
                suggested: "建议人工接管",
                human: "人工接待中",
                ai: "对外代理接待",
              }).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>
      {tab === "leads" && (
        <div className="d-leads-strip">
          <ScanSearch />
          <span>从服务记录发现潜在商业需求，确认值得跟进后再加入待处理。</span>
        </div>
      )}
      {(error || searchError) && (
        <div role="alert">
          {error || searchError} <button onClick={refresh}>重试</button>
        </div>
      )}
      <div
        className="d-inbox-workspace"
        data-detail={mobileDetail ? "open" : "closed"}
      >
        <aside className="d-inbox-list" aria-label="会话列表">
          <div className="d-inbox-list-heading">
            <span>
              {
                {
                  all: "访客会话",
                  pending: "需要你处理",
                  leads: "潜在商业需求",
                  handled: "已处理事项",
                }[tab]
              }
            </span>
            <span>
              {results.rows.length} {tab === "all" ? "场" : "项"}
            </span>
          </div>
          {results.rows.map((row) => {
            const c = row.contact,
              isSelected = selected?.id === row.id;
            const label =
              tab === "handled"
                ? "已处理"
                : row.lead
                  ? {
                      linked: "已加入待处理",
                      new: "待评估",
                      dismissed: "已忽略",
                      won: "已成交",
                      lost: "已结束",
                      handled: "已处理",
                    }[leadState(row.lead, results.handled)]
                  : row.request?.kind === "approval"
                    ? "需要你确认"
                    : c?.assignedOperatorName
                      ? "人工接待中"
                      : row.request || results.suggested.has(c?.id)
                        ? "建议人工接管"
                        : "对外代理接待";
            return (
              <button
                className={"d-inbox-contact" + (row.lead ? " is-lead" : "") + (isSelected ? " active" : "")}
                aria-pressed={isSelected}
                key={row.id}
                onClick={() => {
                  setChosen(row.id);
                  setMobileDetail(true);
                }}
              >
                <span className={"d-inbox-avatar " + (row.lead ? ((row.name.codePointAt(0) ?? 0) % 2 ? "green" : "purple") : "slate")}>
                  {Array.from(row.name)[0]}
                </span>
                <span className="d-inbox-contact-copy">
                  <span className="d-inbox-contact-title">
                    <strong>{row.name}</strong>
                    <time>
                      {formatRelativeTime(
                        row.time,
                        locale,
                        data.representative.timeZone,
                      )}
                    </time>
                  </span>
                  <span className="d-inbox-contact-preview">{row.summary}</span>
                  <span className="d-inbox-contact-footer">
                    <span
                      className={
                        "d-badge " +
                        (row.lead
                          ? label === "待评估" ? "warning" : "neutral"
                          : tab === "handled"
                          ? "success"
                          : c?.assignedOperatorName
                            ? "teal"
                            : row.request || results.suggested.has(c?.id)
                              ? "warning"
                              : "neutral")
                      }
                    >
                      {label}
                    </span>
                    {row.lead && <span className="d-inbox-lead-kind">
                      {row.lead.kind !== row.summary ? row.lead.kind :
                        /询价/.test(row.lead.kind) ? "明确询价" :
                        /合作/.test(row.lead.kind) ? "合作意向" :
                        /购房/.test(row.lead.kind) ? "需求待确认" : row.lead.source || "服务记录"}
                    </span>}
                    {!!c?.unreadCount && (
                      <span className="d-inbox-unread">{c.unreadCount}</span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}
          {!results.rows.length && (
            <div className="d-inbox-empty">
              {tab === "pending" ? <CircleCheck /> : <Search />}
              <strong>
                {filtered
                  ? "没有符合条件的会话"
                  : tab === "pending"
                    ? "待处理已清空"
                    : tab === "leads"
                      ? "暂无待跟进线索"
                      : "暂无会话"}
              </strong>
              <p>
                {filtered
                  ? "试试其他关键词或筛选条件。"
                  : "新的相关事项会出现在这里。"}
              </p>
              {filtered && (
                <button className="d-button d-ghost" onClick={clear}>
                  清除筛选
                </button>
              )}
            </div>
          )}
        </aside>
        {contact ? (
          <InboxThread
            key={contact.id}
            contact={contact}
            initial={initialDetail?.id === contact.id ? initialDetail : null}
            base={base}
            zone={data.representative.timeZone}
            locale={locale}
            ownerId={ownerId}
            revision={revision}
            refresh={refresh}
            draft={drafts.get(contact.id)}
            onEdit={text => editReply(contact.id, text)}
            onSent={key => acknowledgeReply(contact.id, key)}
            pending={active}
            handled={history}
            lead={selected?.lead}
            selectedTask={selected?.request?.id}
            onTask={(id, done) => {
              switchTo(done ? "handled" : "pending");
              setQuery("");
              setChosen(id);
              setMobileDetail(true);
            }}
            markRead={
              !!chosen || (tab === "all" && filter === "all" && !query.trim())
            }
            mobileOpen={mobileDetail}
            onBack={() => setMobileDetail(false)}
            onConversation={() => {
              switchTo("all");
              setQuery("");
              setChosen(contact.id);
              setMobileDetail(true);
            }}
          />
        ) : (
          <section className="d-inbox-detail">
            <div className="d-inbox-empty">
              <MessagesSquare />
              <p>
                {selected
                  ? selected.summary
                  : "选择一段会话，查看消息与待处理事项。"}
              </p>
              {selected && (
                <button
                  className="d-button d-ghost"
                  onClick={() => setMobileDetail(false)}
                >
                  返回列表
                </button>
              )}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
