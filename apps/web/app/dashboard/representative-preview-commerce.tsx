"use client";
import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Bot,
  Circle,
  CircleCheck,
  Clock3,
  Info,
  Layers2,
  MessagesSquare,
  UserRound,
  X,
} from "lucide-react";
import type { OwnerBillingCatalog } from "@delegate/web-data";

type Product = OwnerBillingCatalog["products"][number];
export function PreviewOffer({
  product,
  onPurchase,
}: {
  product: Product;
  onPurchase?: () => void;
}) {
  const price = product.activePriceVersion;
  if (!price) return null;
  return (
    <article
      className={
        "d-public-offer" + (product.isRecommended ? " is-recommended" : "")
      }
    >
      <div className="d-public-offer-title">
        <h3>{product.name}</h3>
        {product.isRecommended && (
          <span className="d-public-offer-tag">推荐</span>
        )}
      </div>
      <p className="d-public-offer-price">
        <span>¥</span>
        <strong>{price.amountMinor / 100}</strong>
        <small> / 次购买</small>
      </p>
      {product.description && (
        <p className="d-public-offer-description">{product.description}</p>
      )}
      <ul className="d-public-offer-rights">
        <li>
          <Layers2 />
          <span>
            <strong>{price.entitlementUnits.toLocaleString("zh-CN")}</strong>{" "}
            服务额度
          </span>
        </li>
        <li>
          {price.handoffAllowance === "NONE" ? <Bot /> : <UserRound />}
          <span>
            {price.handoffAllowance === "NONE"
              ? "不含人工接管"
              : price.handoffAllowance === "LIMITED"
                ? price.handoffUnits + " 次人工接管"
                : "不限次人工接管"}
          </span>
        </li>
        {price.handoffAllowance !== "NONE" && (
          <li className="d-public-offer-human">
            <Clock3 />
            <span>
              {price.handoffServiceLevel === "PRIORITY" ? "优先" : "标准"}服务 ·
              人工权益 {price.handoffValidityDays} 天有效
            </span>
          </li>
        )}
      </ul>
      {onPurchase && (
        <button
          className="d-button d-primary d-offer-purchase"
          onClick={onPurchase}
        >
          购买套餐
        </button>
      )}
    </article>
  );
}
export function PreviewCheckout({
  product,
  name,
  onClose,
  onChat,
}: {
  product: Product;
  name: string;
  onClose: () => void;
  onChat: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [method, setMethod] = useState("微信支付"),
    [done, setDone] = useState(false);
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  const amount = ((product.activePriceVersion?.amountMinor ?? 0) / 100).toFixed(
    2,
  );
  return (
    <dialog
      className="d-modal d-payment-modal"
      ref={ref}
      aria-label="支付演示"
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <header className="d-modal-head">
        <div>
          <span className="d-payment-eyebrow">支付演示</span>
          <h2>{done ? "模拟支付成功" : "确认购买套餐"}</h2>
        </div>
        <button
          className="d-button d-ghost"
          aria-label="关闭支付窗口"
          onClick={onClose}
        >
          <X />
        </button>
      </header>
      <div className="d-modal-body">
        {done ? (
          <div className="d-payment-success" role="status">
            <CircleCheck />
            <strong>¥{amount}</strong>
            <p>
              {method} · {product.name}
            </p>
          </div>
        ) : (
          <>
            <p className="d-payment-recipient">
              购买 <strong>{name}</strong> 的服务
            </p>
            <PreviewOffer product={product} />
            <div
              className="d-payment-methods"
              role="group"
              aria-label="选择支付方式"
            >
              {["微信支付", "支付宝"].map((v, i) => (
                <button
                  key={v}
                  className={
                    "d-payment-method" + (v === method ? " is-selected" : "")
                  }
                  aria-pressed={v === method}
                  onClick={() => setMethod(v)}
                >
                  <span
                    aria-hidden="true"
                    className={
                      "d-payment-method-icon " + (i ? "is-alipay" : "is-wechat")
                    }
                  >
                    {i ? "支" : <MessagesSquare />}
                  </span>
                  {v}
                  {v === method ? <CircleCheck /> : <Circle />}
                </button>
              ))}
            </div>
          </>
        )}
        <p className="d-payment-disclaimer">
          <Info />
          {done
            ? "本次为模拟支付，未扣款，也未生成真实订单或增加服务额度。"
            : "当前为试聊演示，不会打开真实收款页面或实际扣款。"}
        </p>
      </div>
      <footer className="d-modal-footer">
        <button className="d-button" onClick={onClose}>
          {done ? "完成" : "取消"}
        </button>
        <button
          className="d-button d-primary"
          onClick={() => (done ? onChat() : setDone(true))}
        >
          {done ? (
            <>
              开始交流 <ArrowRight />
            </>
          ) : (
            "模拟支付 ¥" + amount
          )}
        </button>
      </footer>
    </dialog>
  );
}
