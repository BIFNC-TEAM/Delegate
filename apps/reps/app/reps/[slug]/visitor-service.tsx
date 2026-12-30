"use client";

import NextLink from "next/link";
import { REPRESENTATIVE_PROFILE_SECTION_OPEN_EVENT } from "./representative-profile-rail-events";
import { useState, useEffect } from "react";
import {
  ArrowUpRight,
  Bot,
  ChevronDown,
  CircleCheck,
  Clock3,
  Copy,
  Layers2,
  Link,
  Package,
  UserRound,
} from "lucide-react";
import type { PublicServiceCommerceProduct } from "@delegate/web-data";
import { visitorGuides } from "./visitor-guides";

export type VisitorService = {
  name: string;
  slug: string;
  avatar: string | null;
  intro: string;
  owner: string;
  zh: boolean;
  offers: PublicServiceCommerceProduct[];
  handoff: boolean;
};

function CopyValue({
  value,
  label,
  zh,
}: {
  value: string;
  label: string;
  zh: boolean;
}) {
  const [result, setResult] = useState("");
  return (
    <>
      <button
        type="button"
        className="d-id-copy"
        aria-label={label}
        title={label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setResult(zh ? "已复制" : "Copied");
          } catch {
            setResult(zh ? "请手动复制" : "Copy manually");
          }
          window.setTimeout(() => setResult(""), 1800);
        }}
      >
        <Copy />
      </button>
      <span role="status" className="d-id-feedback">
        {result}
      </span>
    </>
  );
}

export function Portrait({
  service,
  large,
}: {
  service: VisitorService;
  large?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <span
      className={large ? "d-public-avatar large" : "d-public-avatar"}
      aria-hidden="true"
    >
      {service.avatar && !failed ? (
        <img src={service.avatar} alt="" onError={() => setFailed(true)} />
      ) : (
        Array.from(service.name)[0]
      )}
    </span>
  );
}

export function ServiceHeader({
  service,
  status,
}: {
  service: VisitorService;
  status: string;
}) {
  const { name, intro, slug, zh } = service;
  const [address, setAddress] = useState("/reps/" + slug);
  useEffect(
    () => setAddress(new URL("/reps/" + slug, window.location.origin).href),
    [slug],
  );
  return (
    <header className="d-public-agent-header">
      <Portrait service={service} large />
      <div>
        <h1>{name}</h1>
        {intro && (
          <p className="d-public-service-intro" title={intro}>
            {intro}
          </p>
        )}
        <div className="d-service-address">
          <span>
            <Link />
            <code>{address}</code>
          </span>
          <CopyValue
            value={address}
            label={zh ? "复制分享链接" : "Copy link"}
            zh={zh}
          />
        </div>
      </div>
      <span className="d-public-state" role="status">
        {status}
      </span>
    </header>
  );
}

export function GuideQuestions({
  service,
  faq,
  disabled,
  send,
}: {
  service: VisitorService;
  faq: string[];
  disabled: boolean;
  send: (question: string) => void;
}) {
  const title = service.zh ? "你可以先这样问" : "Try asking";
  return (
    <div className="d-public-guides" role="group" aria-label={title}>
      <p>{title}</p>
      <div>
        {visitorGuides(service.intro, faq, service.zh).map((question) => (
          <button
            key={question}
            type="button"
            className="d-button"
            disabled={disabled}
            onClick={() => send(question)}
          >
            <span>{question}</span>
            <ArrowUpRight />
          </button>
        ))}
      </div>
    </div>
  );
}

export function ServiceOffers({
  service,
  paid,
  children,
}: {
  service: VisitorService;
  paid: boolean;
  children?: React.ReactNode;
}) {
  const { offers, zh, slug } = service;
  return (
    <>
      <header className="d-public-services-heading">
        <div>
          <Package />
          <h2>{zh ? "服务套餐" : "Service plans"}</h2>
        </div>
      </header>
      <div className="d-public-offer-list">
        {!offers.length && (
          <p className="d-public-offers-empty">
            {zh ? "暂无在售套餐" : "No plans available"}
          </p>
        )}
        {offers.map((o) => (
          <article
            key={o.priceVersionId}
            className={
              "d-public-offer" + (o.isRecommended ? " is-recommended" : "")
            }
            aria-label={o.name}
          >
            <div className="d-public-offer-title">
              <h3>{o.name}</h3>
              {o.isRecommended && (
                <span className="d-public-offer-tag">
                  {zh ? "推荐" : "Recommended"}
                </span>
              )}
            </div>
            <p className="d-public-offer-price">
              <span>¥</span>
              <strong>{(o.amountCents / 100).toLocaleString("zh-CN")}</strong>
              <small>{zh ? " / 次购买" : " / purchase"}</small>
            </p>
            {o.description && (
              <p className="d-public-offer-description">{o.description}</p>
            )}
            <ul className="d-public-offer-rights">
              <li>
                <Layers2 />
                <span>
                  <strong>{o.entitlementUnits.toLocaleString("zh-CN")}</strong>
                  {zh ? " 服务额度" : " credits"}
                </span>
              </li>
              <li>
                {o.handoffAllowance === "NONE" ? <Bot /> : <UserRound />}
                <span>
                  {o.handoffAllowance === "NONE"
                    ? zh
                      ? "不含人工接管"
                      : "No human support"
                    : o.handoffAllowance === "UNLIMITED"
                      ? zh
                        ? "不限次人工接管"
                        : "Unlimited handoffs"
                      : o.handoffUnits + (zh ? " 次人工接管" : " handoffs")}
                </span>
              </li>
              {o.handoffAllowance !== "NONE" && (
                <li className="d-public-offer-human">
                  <Clock3 />
                  <span>
                    {zh
                      ? (o.handoffServiceLevel === "PRIORITY"
                          ? "优先"
                          : "标准") +
                        "服务 · 人工权益 " +
                        o.handoffValidityDays +
                        " 天有效"
                      : (o.handoffServiceLevel === "PRIORITY"
                          ? "Priority"
                          : "Standard") +
                        " support · " +
                        o.handoffValidityDays +
                        " days"}
                  </span>
                </li>
              )}
            </ul>
            {paid && (
              <NextLink
                prefetch={false}
                scroll={false}
                onClick={(event) => {
                  if (
                    event.currentTarget.href !== window.location.href ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.shiftKey
                  )
                    return;
                  event.preventDefault();
                  window.dispatchEvent(
                    new CustomEvent(REPRESENTATIVE_PROFILE_SECTION_OPEN_EVENT, {
                      detail: {
                        section: "services",
                        opener: event.currentTarget,
                      },
                    }),
                  );
                }}
                className="d-button d-primary d-offer-purchase"
                href={
                  "/reps/" +
                  encodeURIComponent(slug) +
                  "?source=plaza&offer=" +
                  encodeURIComponent(o.priceVersionId) +
                  "&lang=" +
                  (zh ? "zh" : "en")
                }
              >
                {zh ? "购买套餐" : "Buy plan"}
              </NextLink>
            )}
          </article>
        ))}
      </div>
      <details className="d-public-about-details">
        <summary>
          {zh ? "关于对外代理" : "About this representative"}
          <ChevronDown />
        </summary>
        <div>
          <strong>{service.name}</strong>
          <p className="d-public-creator">
            {zh
              ? "由 " + service.owner + " 创建"
              : "Created by " + service.owner}
          </p>
          <span className="d-agent-id">
            <span className="d-agent-id-label">ID</span>
            <code>{slug}</code>
            <CopyValue
              value={slug}
              label={zh ? "复制对外代理 ID" : "Copy representative ID"}
              zh={zh}
            />
          </span>
          <p>{service.intro}</p>
          {service.handoff && (
            <p>
              {zh
                ? "需要本人接手时，可点击「申请人工」。"
                : "Select Request a human for assistance."}
            </p>
          )}
        </div>
        {children}
      </details>
    </>
  );
}

export function PublishedStatus({ zh }: { zh: boolean }) {
  return (
    <div className="d-public-version">
      <CircleCheck />
      {zh ? "已发布" : "Published"}
    </div>
  );
}
