"use client";

import { useRef, useState } from "react";
import {
  ArrowUpRight,
  Bot,
  ChevronDown,
  Clock3,
  Layers2,
  UserRound,
  SearchX,
  Compass,
  Copy,
  Globe,
  Link as LinkIcon,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { PublicDirectoryCard } from "@delegate/web-data";
import { searchCards } from "./search";
import type { Recommendation } from "./recommendation";
import "./plaza.css";

const examples = [
  "我有一个 AI 产品想法，想梳理第一版该做什么。",
  "想为新品牌设计 Logo，预算 200 元。",
  "想改善饮食习惯，帮我搭配一日三餐。",
];
function Card({
  card: c,
  reasons,
  missing,
}: {
  card: PublicDirectoryCard;
  reasons: string[];
  missing: string[];
}) {
  const [feedback, setFeedback] = useState("");
  const href = "/reps/" + encodeURIComponent(c.slug);
  const free = c.mode === "FREE",
    trial = c.mode === "TRIAL_THEN_CREDITS";
  return (
    <article className="d-plaza-card">
      <div className="d-plaza-card-top">
        <span className="d-plaza-avatar">
          {c.avatar ? (
            <img src={c.avatar} alt="" loading="lazy" />
          ) : (
            Array.from(c.name)[0]
          )}
        </span>
        <div>
          <h3>{c.name}</h3>
          <p>{c.creator} 的对外代理</p>
        </div>
        <span
          className={"d-plaza-price-badge " + (free ? "is-free" : "is-paid")}
        >
          {free ? "免费" : trial ? "免费试用后付费" : "付费"}
        </span>
      </div>
      <div className="d-agent-id">
        ID <code>{c.slug}</code>
        <button
          className="d-button d-ghost"
          aria-label={"复制 ID " + c.slug}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(c.slug);
              setFeedback("已复制");
            } catch {
              setFeedback("请选择 ID 手动复制。");
            }
          }}
        >
          <Copy />
        </button>
        <span role="status">{feedback}</span>
      </div>
      <a className="d-service-address" href={href}>
        <span>
          <LinkIcon />
          <code>{href}</code>
        </span>
      </a>
      <p className="d-plaza-description">{c.intro}</p>
      {reasons.length > 0 && (
        <div className="d-plaza-match-reasons">
          <strong>
            <Sparkles /> 为什么推荐
          </strong>
          <ul>
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          {missing.length > 0 && <p>仍需确认是否支持：{missing.join("、")}</p>}
        </div>
      )}
      {!free && (
        <div className="d-plaza-pricing">
          <div className="d-plaza-price-row">
            <div className="d-plaza-starting-price">
              {c.offers.length ? (
                <>
                  <span>¥</span>
                  <strong>
                    {Math.min(...c.offers.map((o) => o.amountCents)) / 100}
                  </strong>
                  <small>起</small>
                </>
              ) : (
                "暂无在售套餐"
              )}
            </div>
            <span className="d-plaza-price-note">
              {trial
                ? "先试用 " + c.freeReplies + " 次回复"
                : "按套餐购买服务额度"}
            </span>
          </div>
          {!!c.offers.length && (
            <details className="d-plaza-offer-details">
              <summary>
                <span>套餐详情</span>
                <span>
                  {c.offers.length} 款可选 <ChevronDown />
                </span>
              </summary>
              <div className="d-plaza-offer-list">
                {c.offers.map((o) => (
                  <article
                    key={o.priceVersionId}
                    className={
                      "d-public-offer" +
                      (o.isRecommended ? " is-recommended" : "")
                    }
                  >
                    <div className="d-public-offer-title">
                      <h3>{o.name}</h3>
                      {o.isRecommended && (
                        <span className="d-public-offer-tag">推荐</span>
                      )}
                    </div>
                    <p className="d-public-offer-price">
                      <span>¥</span>
                      <strong>{o.amountCents / 100}</strong>
                      <small> / 次购买</small>
                    </p>
                    {o.description && (
                      <p className="d-public-offer-description">
                        {o.description}
                      </p>
                    )}
                    <ul className="d-public-offer-rights">
                      <li>
                        <Layers2 />
                        <span>
                          <strong>
                            {o.entitlementUnits.toLocaleString("zh-CN")}
                          </strong>{" "}
                          服务额度
                        </span>
                      </li>
                      <li>
                        {o.handoffAllowance === "NONE" ? (
                          <Bot />
                        ) : (
                          <UserRound />
                        )}
                        <span>
                          {o.handoffAllowance === "NONE"
                            ? "不含人工接管"
                            : o.handoffAllowance === "UNLIMITED"
                              ? "不限次人工接管"
                              : o.handoffUnits + " 次人工接管"}
                        </span>
                      </li>
                      {o.handoffAllowance !== "NONE" && (
                        <li>
                          <Clock3 />
                          <span>
                            {o.handoffServiceLevel === "PRIORITY"
                              ? "优先"
                              : "标准"}
                            服务 · 人工权益 {o.handoffValidityDays} 天有效
                          </span>
                        </li>
                      )}
                    </ul>
                    <a
                      className="d-button d-primary d-offer-purchase"
                      href={
                        href +
                        "?source=plaza&offer=" +
                        encodeURIComponent(o.priceVersionId)
                      }
                    >
                      购买套餐
                    </a>
                  </article>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
      <footer>
        <span>
          <Globe />
          公开服务
        </span>
        <a className="d-button" href={href}>
          开始交流
        </a>
      </footer>
    </article>
  );
}

export function PublicPlaza({
  cards,
  dashboard,
}: {
  cards: PublicDirectoryCard[];
  dashboard: string;
}) {
  const [query, setQuery] = useState(""),
    [task, setTask] = useState(""),
    [submitted, setSubmitted] = useState("");
  const answerRef = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const [thinking, setThinking] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState<Recommendation[]>([]);
  function clearRecommendation() {
    request.current?.abort();
    request.current = null;
    setThinking(false);
    setError("");
    setSubmitted("");
    setResults([]);
  }
  async function recommend(value: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setQuery("");
    setError("");
    setResults([]);
    setSubmitted(value.trim());
    setThinking(true);
    requestAnimationFrame(() => answerRef.current?.scrollIntoView({ block: "nearest" }));
    try {
      const response = await fetch("/plaza/recommend", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({task: value.trim()}),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]),
      });
      if (response.status === 429) {
        if (request.current === controller) setError("请求较多，请稍后再试。");
        return;
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (!Array.isArray(data.results)) throw Error();
      if (request.current === controller) setResults(data.results);
    } catch {
      if (request.current === controller) setError("AI 推荐暂时不可用，请重试或使用下方搜索。");
    } finally {
      if (request.current === controller) {
        setThinking(false);
        request.current = null;
      }
    }
  }
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const matches = submitted ? results : searchCards(cards, query, origin).map(card => ({
    card, reasons: [], missing: [],
  }));
  function reset() {
    clearRecommendation();
    setQuery("");
    setTask("");

  }
  return (
    <div id="public-plaza">
      <div className="d-plaza-shell">
        <header className="d-plaza-header">
          <div className="d-plaza-brand">
            <span className="d-logo">D</span>
            <strong>Delegate</strong>
            <span>对外代理广场</span>
          </div>
          <a className="d-button" href={dashboard}>
            返回工作台 <ArrowUpRight />
          </a>
        </header>
        <main className="d-plaza-main">
          <div className="d-plaza-intro">
            <span className="d-plaza-eyebrow">DISCOVER DELEGATE</span>
            <h1>找到能帮你解决问题的对外代理</h1>
            <p>从一个名字，或一个需求开始。</p>
          </div>
          <form
            className="d-plaza-assistant"
            onSubmit={(e) => {
              e.preventDefault();
              if (task.trim()) {
                recommend(task);
              }
            }}
          >
            <div className="d-plaza-assistant-heading">
              <span className="d-plaza-bot">
                <Bot />
              </span>
              <div>
                <h2>说说你的任务，让助手帮你找</h2>
                <p>想完成什么、希望得到什么结果？也可以说说预算。</p>
              </div>
              <span className="d-plaza-assistant-badge">需求匹配助手</span>
            </div>
            <textarea
              aria-label="描述你想完成的任务"
              rows={2}
              maxLength={600}
              placeholder="例如：我有一个 AI 产品想法，想找人梳理第一版功能，并给出一份可执行的需求清单。"
              value={task}
              onChange={(e) => { clearRecommendation(); setTask(e.target.value); }}
            />
            <div className="d-plaza-assistant-tools">
              <span>AI 根据公开资料与套餐起价推荐，请勿输入隐私信息</span>
              <button className="d-button d-primary" disabled={thinking || !task.trim()}>
                {thinking ? "正在匹配…" : error ? "重试" : submitted ? "更新推荐" : "帮我找对外代理"} <ArrowUpRight />
              </button>
            </div>
            <div className="d-plaza-task-examples">
              <span>试着这样问</span>
              {examples.map((q) => (
                <button
                  type="button"
                  disabled={thinking}
                  key={q}
                  className="d-button d-ghost"
                  onClick={() => {
                    setTask(q);
                    recommend(q);
                  }}
                >
                  {q}
                </button>
              ))}
            </div>
            {submitted && (
              <div ref={answerRef} className="d-plaza-bot-answer" role="status">
                <Sparkles />
                <div>
                  <strong>
                    {thinking ? "AI 正在逐一比对公开服务…" : error || (matches.length
                      ? "找到了 " + matches.length + " 个可进一步了解的对外代理"
                      : "暂无匹配，可补充具体领域、想做的事或调整预算。")}
                  </strong>
                </div>
                <button
                  type="button"
                  className="d-button d-ghost"
                  onClick={reset}
                >
                  重新描述
                </button>
              </div>
            )}
          </form>
          <div className="d-plaza-search">
            <Search />
            <input
              type="search"
              maxLength={120}
              aria-label="搜索名称、创建者昵称、描述或 ID"
              placeholder="搜索昵称、服务、7 位 ID 或服务地址"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                clearRecommendation();
              }}
            />
            {query && (
              <button
                className="d-button d-ghost"
                aria-label="清空搜索"
                onClick={reset}
              >
                <X />
              </button>
            )}
          </div>
          <p className="d-plaza-local-note">
            仅展示已发布并允许公开访问的对外代理
          </p>
          {(!submitted || matches.length > 0) && <section aria-live="polite">
            <div className="d-plaza-result-heading">
              <span>
                {submitted
                  ? "按你的任务推荐"
                  : query
                    ? "搜索结果"
                    : "已公开的对外代理"}
              </span>
              <span>{matches.length} 个</span>
            </div>
            {matches.length ? (
              <div className="d-plaza-grid">
                {matches.map((m) => (
                  <Card
                    key={m.card.slug}
                    card={m.card}
                    reasons={m.reasons}
                    missing={m.missing}
                  />
                ))}
              </div>
            ) : (
              <div className="d-plaza-empty">
                {query || submitted ? <SearchX /> : <Compass />}
                <h3>
                  {query || submitted
                    ? "暂时没有匹配的对外代理"
                    : "广场正在等待第一位对外代理"}
                </h3>
                <p>
                  {query || submitted
                    ? "换个 ID、昵称、名称或描述关键词试试。"
                    : "在工作台发布并开启公开访问后，就会展示在这里。"}
                </p>
                {query || submitted ? (
                  <button className="d-button" onClick={reset}>
                    查看全部对外代理
                  </button>
                ) : (
                  <a className="d-button d-primary" href={dashboard}>
                    返回工作台
                  </a>
                )}
              </div>
            )}
          </section>}
        </main>
        <footer className="d-plaza-bottom">
          Delegate · 让专业能力被更多人找到
        </footer>
      </div>
    </div>
  );
}
