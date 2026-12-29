"use client";

import "./representative-pricing.css";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  OwnerBillingCatalog,
  OwnerBillingProduct as Product,
} from "@delegate/web-data";
import type { Locale } from "@delegate/web-ui";
import {
  commerceSettingsPatch,
  defaultPriceTerms,
  localizedError,
  PriceFields,
  pricePayload,
  readResponse,
} from "./dashboard-representative-billing-products";
import {
  editorValidationErrors,
  type ProductEditor,
  type ProductKind,
  type PriceTerms,
} from "./dashboard-representative-billing-products-logic";
import { DraftStatus, WorkbenchIcon, WorkbenchNotice } from "./representative-workbench";
import { Modal } from "./representative-knowledge-rules";

type Settings = OwnerBillingCatalog["representative"];
type View =
  | "tips"
  | "archived"
  | "history"
  | "edit"
  | "confirm"
  | "archive"
  | null;
const money = (minor: number) =>
  "¥" + (minor / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
function rights(price: PriceTerms) {
  if (price.handoffAllowance === "NONE") return "不含人工接管";
  return [
    price.handoffAllowance === "LIMITED"
      ? price.handoffUnits + " 次人工接管"
      : "不限次人工接管",
    price.handoffServiceLevel === "PRIORITY" ? "优先服务" : "标准服务",
    price.handoffValidityDays + " 天有效",
  ].join(" · ");
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <label className="d-field">
      <span className="d-label">{name}</span>
      {children}
    </label>
  );
}
function Panel({
  title,
  detail,
  action,
  children,
}: {
  title: string;
  detail: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="d-panel">
      <header className="d-panel-head">
        <div>
          <h3>{title}</h3>
          <p>{detail}</p>
        </div>
        {action}
      </header>
      <div className="d-panel-body">{children}</div>
    </section>
  );
}
export function RepresentativePricing({
  visible,
  draftDirty,
  onPending,
  slug,
  locale,
  onSaved,
  onBack,
}: {
  visible: boolean;
  draftDirty: boolean;
  onPending: (state: {dirty: boolean; busy: boolean}) => void;
  slug: string;
  locale: Locale;
  onSaved: (s: Settings) => void;
  onBack: () => void;
}) {
  const base =
    "/api/dashboard/representatives/" +
    encodeURIComponent(slug) +
    "/billing-products";
  const [catalog, setCatalog] = useState<OwnerBillingCatalog | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [view, setView] = useState<View>(null);
  const [staged, setStaged] = useState<Extract<ProductEditor,{mode:"create"}>[]>([]);
  const [confirmFree, setConfirmFree] = useState(false);
  const freeRequest = useRef<{body: string; key: string} | null>(null);
  const pendingSave = useRef<{key:string; body:string} | null>(null);
  const [editor, setEditor] = useState<ProductEditor | null>(null);
  const [item, setItem] = useState<Product | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const inFlight = useRef(false);
  const pendingEdits = useRef<Partial<Settings>>({});
  const previousVisible = useRef(visible);
  useEffect(() => {
    if (visible && !previousVisible.current && error && !catalog) {
      setReload((n) => n + 1);
    }
    previousVisible.current = visible;
  }, [visible, error, catalog]);
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    fetch(base, { cache: "no-store", signal: abort.signal })
      .then(readResponse<OwnerBillingCatalog>)
      .then((data) => {
        if (!abort.signal.aborted) {
          setCatalog(data);
          setSettings({...data.representative, ...pendingEdits.current});
          pendingEdits.current = {};
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(localizedError(e, true));
      });
    return () => abort.abort();
  }, [base, reload]);
  const dirty = staged.length > 0 || (!!settings && !!catalog && Object.keys(commerceSettingsPatch(catalog.representative, settings)).length > 0);
  useEffect(() => { onPending({dirty, busy}); }, [dirty, busy, onPending]);
  if (!settings || !catalog)
    return error ? (
      <WorkbenchNotice kind="error">
        {error}{" "}
        <button className="d-price-link" onClick={() => setReload((n) => n + 1)}>重试</button>
      </WorkbenchNotice>
    ) : <p role="status">正在读取价格配置…</p>;
  const products = catalog.products;
  const packages = products.filter(
    (p) => p.kind === "SERVICE_PACKAGE" && p.status === "ACTIVE",
  );
  const tips = products.filter((p) => p.kind === "TIP");
  const activeTips = tips.filter((tip) => tip.status === "ACTIVE");
  const conflictingPackages = packages.filter(({activePriceVersion: price}) =>
    price && price.handoffAllowance !== "NONE");
  const archived = products.filter(
    (p) => p.kind === "SERVICE_PACKAGE" && p.status === "ARCHIVED",
  );
  const patch = commerceSettingsPatch(catalog.representative, settings);

  const change = (values: Partial<Settings>) =>
    setSettings({ ...settings, ...values });
  const open = (v: View, p: Product | null = null) => {
    setItem(p);
    setView(v);
    setError("");
  };
  const link = (label: string, fn: () => void) => (
    <button className="d-price-link" type="button" disabled={busy} onClick={fn}>
      {label}
    </button>
  );
  const btn = (
    label: string,
    fn: () => void,
    disabled = false,
    primary = false,
  ) => (
    <button
      type="button"
      disabled={busy || disabled}
      className={"d-button" + (primary ? " d-primary" : "")}
      onClick={fn}
    >
      {label}
    </button>
  );
  async function run(fn: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(localizedError(e, true));
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }
  async function request<T>(
    suffix: string,
    method: string,
    body: unknown,
    key: string,
  ) {
    return readResponse<T>(
      await fetch(base + suffix, {
        method,
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(body),
      }),
    );
  }
  function switchToFree() {
    if (!settings || !catalog || !conflictingPackages.length) return;
    const payload = {handoffAccessMode: "FREE", removeHandoffFrom: conflictingPackages.map(pkg => ({
      productId: pkg.id, expectedRevision: pkg.revision, expectedActivePriceVersionId: pkg.activePriceVersion!.id,
    }))};
    const body = JSON.stringify(payload);
    if (freeRequest.current?.body !== body) freeRequest.current = {body, key: crypto.randomUUID()};
    const key = freeRequest.current.key;
    void run(async () => {
      const {representative} = await request<{representative: Settings}>("", "PATCH", payload, key);
      // Preserve unrelated edits (including pending tips). Only the switch was confirmed.
      onSaved(representative);
      let next: OwnerBillingCatalog;
      try {
        next = await readResponse<OwnerBillingCatalog>(await fetch(base, {cache:"no-store"}));
      } catch {
        // The mutation is already committed. Never present the previous paid catalog as current.
        pendingEdits.current = {...patch, handoffAccessMode: representative.handoffAccessMode};
        setConfirmFree(false);
        setCatalog(null);
        setReload(n => n + 1);
        return;
      }
      setCatalog(next);
      setSettings({...next.representative, ...patch, handoffAccessMode: next.representative.handoffAccessMode});
      freeRequest.current = null;
      setConfirmFree(false);
    });
  }
  function saveSettings() {
    if (!settings || !catalog) return;
    if (
      settings.accessMode === "TRIAL_THEN_CREDITS" &&
      (!Number.isSafeInteger(settings.freeReplyLimit) ||
        settings.freeReplyLimit < 1)
    ) {
      setError("免费回复次数请填写正整数。");
      return;
    }
    if (settings.accessMode !== "FREE" && !packages.length) {
      setError("请先添加或重新启用一个服务套餐。");
      return;
    }
    void run(async () => {
      if (staged.length && !settings.tipsEnabled) {
        setError("还有待保存的打赏档位，请开启允许访客打赏，或移除待保存档位。");
        return;
      }
      const payload = staged.length ? {...patch, pendingTips: staged.map((t,index) => ({
        kind: "TIP", name:t.name.trim(), description:null, sortOrder:t.sortOrder + index,
        isRecommended:false, price:pricePayload("TIP", t.price),
      }))} : patch;
      const body = JSON.stringify(payload);
      if (pendingSave.current?.body !== body) pendingSave.current = {body, key:crypto.randomUUID()};
      const data = await request<{ representative: Settings }>("", "PATCH", payload, pendingSave.current.key);
      pendingSave.current = null;
      if (staged.length) {
        setStaged([]);
        onSaved(data.representative);
        setSettings(data.representative);
        setCatalog(null);
        setReload(n => n+1);
        return;
      }
      setCatalog({ ...catalog, representative: data.representative });
      setSettings(data.representative);
      onSaved(data.representative);
    });
  }
  function edit(
    mode: "create" | "price" | "metadata",
    kind: ProductKind,
    p?: Product,
  ) {
    const key = crypto.randomUUID();
    if (mode === "create")
      setEditor({
        mode,
        productKind: kind,
        idempotencyKey: key,
        name: "",
        description: "",
        sortOrder:
          Math.max(
            0,
            ...products.filter((x) => x.kind === kind).map((x) => x.sortOrder),
          ) + 1,
        isRecommended: false,
        price: defaultPriceTerms(kind),
      });
    else if (p && mode === "metadata")
      setEditor({
        mode,
        productKind: kind,
        idempotencyKey: key,
        productId: p.id,
        expectedRevision: p.revision,
        name: p.name,
        description: p.description ?? "",
        sortOrder: p.sortOrder,
        isRecommended: p.isRecommended,
      });
    else if (p?.activePriceVersion && mode === "price")
      setEditor({
        mode,
        productKind: kind,
        idempotencyKey: key,
        productId: p.id,
        productName: p.name,
        expectedRevision: p.revision,
        expectedActivePriceVersionId: p.activePriceVersion.id,
        price: p.activePriceVersion,
      });
    else return;
    open("edit", p ?? null);
  }
  function commit() {
    if (!editor || !catalog) return;
    if (editor.mode === "create" && editor.productKind === "TIP" && !catalog.representative.tipsEnabled) {
      if (!settings?.tipsEnabled) return setError("请先开启允许访客打赏。");
      if (staged.some(t => t.name.trim() === editor.name.trim())) return setError("已有同名待保存档位。");
      if (staged.length >= 20) return setError("一次最多保存 20 个档位，请先保存当前设置。");
      setStaged(list => [...list, editor]);
      open("tips");
      return;
    }
    const metadata =
      editor.mode === "price"
        ? {}
        : {
            name: editor.name.trim(),
            description: editor.description.trim() || null,
            sortOrder: editor.sortOrder,
            isRecommended: editor.isRecommended,
          };
    const data =
      editor.mode === "create"
        ? {
            ...metadata,
            kind: editor.productKind,
            price: pricePayload(editor.productKind, editor.price),
          }
        : editor.mode === "metadata"
          ? { ...metadata, expectedRevision: editor.expectedRevision }
          : {
              expectedRevision: editor.expectedRevision,
              expectedActivePriceVersionId: editor.expectedActivePriceVersionId,
              price: pricePayload(editor.productKind, editor.price),
            };
    const suffix = editor.mode === "metadata" ? "/" + editor.productId : "";
    void run(async () => {
      const result = await request<{ product: Product }>(
        suffix,
        editor.mode === "price" ? "PUT" : editor.mode === "metadata" ? "PATCH" : "POST",
        editor.mode === "price" ? {productId:editor.productId,priceVersion:data} : data,
        editor.idempotencyKey,
      );
      merge(result.product);
      open(editor.productKind === "TIP" ? "tips" : null);
    });
  }
  function merge(p: Product) {
    setCatalog(
      (c) =>
        c && {
          ...c,
          products: [...c.products.filter((x) => x.id !== p.id), p].sort(
            (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
          ),
        },
    );
  }
  function review() {
    if (!editor) return;
    const invalid = Object.values(editorValidationErrors(editor, locale))[0];
    if (invalid) {
      setError(invalid[0] ?? "请检查输入。");
      return;
    }
    if (
      editor.mode !== "price" &&
      products.some(
        (p) =>
          p.id !== item?.id &&
          p.status === "ACTIVE" &&
          p.kind === editor.productKind &&
          p.name === editor.name.trim(),
      )
    ) {
      setError("已有同名在售商品。");
      return;
    }
    if (editor.mode === "metadata") {
      commit();
      return;
    }
    if (
      editor.mode === "price" &&
      item?.activePriceVersion &&
      JSON.stringify(pricePayload(item.kind, item.activePriceVersion)) ===
        JSON.stringify(pricePayload(item.kind, editor.price))
    ) {
      setError("金额与权益尚未改变。");
      return;
    }
    setError("");
    setView("confirm");
  }
  function availability(item: Product, action: "archive" | "restore") {
    void run(async () => {
      const data = await request<{ product: Product }>(
        "/" + item.id + "/" + action,
        "POST",
        { expectedRevision: item.revision },
        "commerce-" + action + ":" + item.id + ":" + item.revision,
      );
      merge(data.product);
      open(item.kind === "TIP" ? "tips" : action === "restore" ? "archived" : null);
    });
  }
  const alert = error && <WorkbenchNotice kind="error">{error}</WorkbenchNotice>;
  const oldPrice = item?.activePriceVersion;
  const name = editor?.mode === "price" ? editor.productName : editor?.name;
  const isTip = editor?.productKind === "TIP";
  const stageTip = isTip && editor?.mode === "create" && !catalog.representative.tipsEnabled;
  const title =
    view === "tips"
      ? "管理打赏档位"
      : view === "archived"
        ? "已归档套餐"
        : view === "archive"
          ? item?.kind === "TIP"
            ? "归档打赏档位"
            : "归档套餐"
            : view === "history"
              ? (item?.kind === "TIP" ? "历史打赏价格" : "价格记录") +
                " · " +
                item?.name
              : view === "confirm"
                ? isTip
                  ? stageTip ? "确认添加打赏档位" : "确认发布打赏档位"
                  : editor?.mode === "create"
                    ? "发布套餐 · " + name
                    : "发布新的价格版本"
                : editor?.mode === "metadata"
                  ? "更多套餐设置"
                  : editor?.mode === "price"
                    ? "调整金额与权益"
                    : editor?.productKind === "TIP"
                      ? "添加打赏档位"
                      : "添加服务套餐";

  return (
    <div className="d-pricing">
      <Panel
        title="收费方式"
        detail="独立保存，立即更新当前策略。"
        action={<span className="d-badge teal">实时设置</span>}
      >
        <div className="d-grid2">
          <Field name="访问方式">
            <select
              value={settings.accessMode}
              onChange={(e) =>
                change({ accessMode: e.target.value as Settings["accessMode"] })
              }
            >
              <option value="FREE">免费使用</option>
              <option value="TRIAL_THEN_CREDITS">免费试用后购买额度</option>
              <option value="CREDITS_ONLY">购买额度后使用</option>
            </select>
          </Field>
          {settings.accessMode === "TRIAL_THEN_CREDITS" ? (
            <Field name="免费回复次数">
              <input
                type="number"
                min={1}
                value={settings.freeReplyLimit || ""}
                onChange={(e) =>
                  change({ freeReplyLimit: Number(e.target.value) })
                }
              />
            </Field>
          ) : (
            <small>免费试用次数仅在试用模式下使用。</small>
          )}
        </div>
        <hr />
        <div className="d-grid2">
          <Field name="人工服务收费方式">
            <select
              value={settings.handoffAccessMode}
              disabled={busy}
              onChange={e => {
                const mode = e.target.value as Settings["handoffAccessMode"];
                if (mode === "FREE" && conflictingPackages.length) {
                  setError("");
                  setConfirmFree(true);
                } else change({handoffAccessMode: mode});
              }}
            >
              <option value="PACKAGE_REQUIRED">凭套餐人工权益申请</option>
              <option value="FREE">所有访客免费申请</option>
            </select>
          </Field>
          <div>
            <label className="d-switch">
              <input
                type="checkbox"
                role="switch"
                checked={settings.tipsEnabled}
                onChange={(e) => change({ tipsEnabled: e.target.checked })}
              />
              <span>允许访客打赏</span>
            </label>
            <div className="d-row">
              <small>
                {activeTips
                  .filter((t) => t.activePriceVersion)
                  .map((t) => money(t.activePriceVersion!.amountMinor))
                  .join(" / ") || "暂无在售档位"}
              </small>
              {staged.length > 0 && <span className="d-badge">{staged.length} 个档位待保存</span>}
              {link("管理打赏档位", () => open("tips"))}
            </div>
          </div>
        </div>
        {confirmFree && <Modal title="切换为免费人工服务？" busy={busy}
          onClose={() => {setConfirmFree(false);setError("")}}
          footer={<>
            {btn("取消", () => {setConfirmFree(false);setError("")})}
            {btn(busy ? "正在切换…" : "确认切换", switchToFree, false, true)}
          </>}>
          <p>确认后，所有访客都可以免费申请人工服务。</p>
          <p>将为{conflictingPackages.map(pkg => "「" + pkg.name + "」").join("、")}发布不含人工接管权益的新价格版本。金额、服务额度和历史订单不变。</p>
          {alert}
        </Modal>}
        {!settings.tipsEnabled && activeTips.length > 0 && (
          <WorkbenchNotice kind="warning">
            仍有在售打赏档位。请先在“管理打赏档位”中归档全部在售档位，再保存关闭打赏。
          </WorkbenchNotice>
        )}
        {!view && !confirmFree && alert}
        <hr />
        <div className="d-between">
          <small>{dirty ? "有未保存的实时设置" : "当前设置已生效"}</small>
          <div className="d-row">
            {btn(
              "取消修改",
              () => {
                setSettings(catalog.representative);
                setStaged([]);
                setError("");
              },
              !dirty,
            )}
            {btn(busy && !view ? "正在保存…" : "保存并立即生效", saveSettings, !dirty, true)}
          </div>
        </div>
      </Panel>
      <Panel
        title="服务套餐"
        detail="预设三档，可调整，也可以添加更多套餐。"
        action={btn(
          "添加套餐",
          () => edit("create", "SERVICE_PACKAGE"),
          false,
          true,
        )}
      >
        {packages.length ? (
          <div className="d-price-table">
            <table>
              <thead>
                <tr>
                  {["套餐名称", "金额", "服务额度", "人工权益", "操作"].map(
                    (h) => (
                      <th key={h}>{h}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {packages.map((p) => {
                  const v = p.activePriceVersion;
                  if (!v) return null;
                  return (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name}</strong>{" "}
                        {p.isRecommended && (
                          <span className="d-badge teal">推荐</span>
                        )}
                        <small>
                          {p.description || "展示顺序 " + p.sortOrder}
                        </small>
                      </td>
                      <td>
                        <strong>{money(v.amountMinor)}</strong>
                        <small>一次性购买</small>
                      </td>
                      <td>{v.entitlementUnits.toLocaleString()}</td>
                      <td>
                        {rights(v)}
                        <div>
                          {link("设置权益", () => edit("price", p.kind, p))}
                        </div>
                      </td>
                      <td>
                        <div className="d-row">
                          {link("调价", () => edit("price", p.kind, p))}
                          {link("更多设置", () => edit("metadata", p.kind, p))}
                        </div>
                        <small>价格版本 {v.version}</small>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <WorkbenchNotice>暂无在售套餐。添加一个套餐后，访客才可以购买服务额度。</WorkbenchNotice>
        )}
        <div className="d-between">
          <small>
            修改金额和权益需发布新价格版本；历史订单保留购买时的快照。
          </small>
          {link("已归档 " + archived.length, () => open("archived"))}
        </div>
      </Panel>
      <footer className="d-footer">
        <DraftStatus dirty={draftDirty} />
        <div className="d-row">
          {btn("上一步", onBack)}
          <Link
            className="d-button d-primary"
            href={
              "/dashboard?view=representatives&repSection=setup&setupSection=publication&rep=" +
              encodeURIComponent(slug) +
              "&lang=" +
              locale
            }
          >
            前往发布检查
          </Link>
        </div>
      </footer>
      {view && (
        <Modal
          title={title}
          busy={busy}
          onClose={() => open(null)}
          footer={
            <>
              {view === "history" && item?.kind === "TIP"
                ? btn("返回档位管理", () => open("tips"))
                : view !== "confirm" &&
                  btn(
                    view === "archive" || view === "edit" ? "取消" : "关闭",
                    () => open(null),
                  )}
              {view === "tips" &&
                btn(
                  "添加打赏档位",
                  () => edit("create", "TIP"),
                  !settings.tipsEnabled,
                  true,
                )}
              {view === "edit" &&
                btn(
                  editor?.mode === "metadata"
                    ? "保存套餐信息"
                    : isTip
                      ? "查看并确认"
                      : editor?.mode === "price"
                        ? "查看并确认新版本"
                        : "查看并确认套餐",
                  review,
                  false,
                  true,
                )}
              {view === "confirm" && (
                <>
                  {btn("返回修改", () => setView("edit"))}
                  {btn(
                    busy ? (stageTip ? "正在添加…" : "正在发布…") : stageTip ? "添加至待保存档位" : isTip
                      ? "确认发布"
                      : editor?.mode === "create"
                        ? "确认添加并发布"
                        : "确认发布价格版本",
                    commit,
                    false,
                    true,
                  )}
                </>
              )}
              {view === "archive" && item &&
                btn("确认归档", () => availability(item, "archive"), false, true)}
            </>
          }
        >
          {view !== "archive" && alert}
          {(view === "tips" || view === "archived") && (
            <div className="d-price-list">
              {view === "tips" && <WorkbenchNotice>打赏档位独立于服务套餐。调价生成新的价格版本，关闭打赏前需先归档全部在售档位。</WorkbenchNotice>}
              {view === "tips" && !settings.tipsEnabled && <WorkbenchNotice>请先打开“允许访客打赏”，即可添加档位。</WorkbenchNotice>}
              {view === "tips" && staged.map(t => (
                <div className="d-inset d-row d-between" key={t.idempotencyKey}>
                  <strong>{t.name.trim()} · {money(t.price.amountMinor)}</strong>
                  <span className="d-badge">待保存</span>
                  {link("移除", () => setStaged(list => list.filter(x => x !== t)))}
                </div>
              ))}
              {view === "tips" && staged.length > 0 && <WorkbenchNotice>关闭此窗口后，点击“保存并立即生效”，开关与新增档位将一起生效。</WorkbenchNotice>}
              {(view === "tips" ? tips.length + staged.length : archived.length) === 0 && (
                <WorkbenchNotice>暂无{view === "tips" ? "打赏档位" : "已归档套餐"}。</WorkbenchNotice>
              )}
              {(view === "tips" ? tips : archived).map((product) => {
                const price = product.activePriceVersion ?? product.priceVersions[0];
                const isArchived = product.status === "ARCHIVED";
                const restore = () => availability(product, "restore");
                return (
                  <div className="d-inset d-row d-between" key={product.id}>
                    <div>
                      <strong>{product.name}</strong>{" "}
                      {view === "tips" && <span className={"d-badge " + (isArchived ? "neutral" : "teal")}>{isArchived ? "已归档" : "在售"}</span>}
                      {price && <div className="d-muted d-small">{money(price.amountMinor)} · {view === "tips" ? "价格版本" : "版本"} {price.version}</div>}
                    </div>
                    <div className="d-row">
                      {link(view === "tips" ? "历史价格" : "价格记录", () => open("history", product))}
                      {view === "archived" ? btn("重新启用", restore) : isArchived ? link("重新启用", restore) : (
                        <>
                          {link("调整金额", () => edit("price", product.kind, product))}
                          {link("归档", () => open("archive", product))}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {view === "history" && item && (
            <>
              {item.kind === "SERVICE_PACKAGE" && (
                <p className="d-muted d-small">
                  每次发布生成独立快照，历史价格记录不可修改。
                </p>
              )}
              {item.priceVersions.map((v, index) => (
                <div className="d-inset" key={v.id}>
                  <div className="d-row d-between">
                    <strong>
                      版本 {v.version}
                      {item.kind === "TIP" && " · " + money(v.amountMinor)}{" "}
                      {index === 0 && (
                        <span
                          className={
                            item.kind === "TIP" ? "d-badge" : "d-badge teal"
                          }
                        >
                          当前版本
                        </span>
                      )}
                    </strong>
                    <time
                      className="d-muted d-small"
                      dateTime={v.publishedAt ?? v.createdAt}
                    >
                      {new Date(v.publishedAt ?? v.createdAt).toLocaleString(
                        "zh-CN",
                        { hour12: false },
                      )}
                    </time>
                  </div>
                  {item.kind === "SERVICE_PACKAGE" && (
                    <>
                      <p>
                        {money(v.amountMinor)} · {v.entitlementUnits} 服务额度
                      </p>
                      <p className="d-muted d-small">{rights(v)}</p>
                    </>
                  )}
                </div>
              ))}
            </>
          )}
          {view === "edit" && editor && (
            <>
              {editor.mode !== "price" && (
                <>
                  <Field
                    name={
                      editor.productKind === "TIP" ? "档位名称" : "套餐名称"
                    }
                  >
                    <input
                      maxLength={40}
                      value={editor.name}
                      onChange={(e) =>
                        setEditor({
                          ...editor,
                          name: e.target.value,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    />
                  </Field>
                  {editor.productKind === "SERVICE_PACKAGE" && (
                    <>
                      <Field name="展示顺序">
                        <input
                          type="number"
                          min={0}
                          value={editor.sortOrder}
                          onChange={(e) =>
                            setEditor({
                              ...editor,
                              sortOrder: Number(e.target.value),
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        />
                      </Field>
                      <Field name="公开说明">
                        <textarea
                          maxLength={200}
                          value={editor.description}
                          onChange={(e) =>
                            setEditor({
                              ...editor,
                              description: e.target.value,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        />
                      </Field>
                      <label>
                        <input
                          type="checkbox"
                          checked={editor.isRecommended}
                          onChange={(e) =>
                            setEditor({
                              ...editor,
                              isRecommended: e.target.checked,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        />{" "}
                        标记为推荐套餐
                      </label>
                    </>
                  )}
                </>
              )}
              {editor.mode !== "metadata" && (
                <div className="d-grid2">
                  <PriceFields
                    workbench
                    editor={editor}
                    locale={locale}
                    fieldErrors={{}}
                    onChange={(v) =>
                      setEditor({ ...v, idempotencyKey: crypto.randomUUID() })
                    }
                    revenuePolicy={catalog.revenueSharePolicy}
                  />
                </div>
              )}
              {editor.mode === "metadata" && item && (
                <>
                  <div className="d-between">
                    {link("查看历史价格记录", () => open("history", item))}
                    {link("归档套餐", () => open("archive", item))}
                  </div>
                  <WorkbenchNotice>这里只修改公开说明和展示方式。金额与权益请通过“调价”发布新版本。</WorkbenchNotice>
                </>
              )}
            </>
          )}
          {view === "confirm" &&
            editor &&
            editor.mode !== "metadata" &&
            (isTip ? (
              <div>
                <p>
                  <strong>{name}</strong> · {money(editor.price.amountMinor)}
                </p>
                {oldPrice && (
                  <p className="d-muted d-small">
                    当前金额 {money(oldPrice.amountMinor)} → 新金额{" "}
                    {money(editor.price.amountMinor)}
                  </p>
                )}
                <WorkbenchNotice>{stageTip ? "先加入待保存档位，保存价格设置后与打赏开关一起生效。" : "确认后为该档位发布新的价格快照。"}</WorkbenchNotice>
              </div>
            ) : (
              <>
                <p>
                  {oldPrice
                    ? `即将为「${name}」发布价格版本 ${oldPrice.version + 1}。`
                    : "确认添加并发布这个套餐？"}
                </p>
                <div className="d-price-table">
                  <table>
                    <thead>
                      <tr>
                        <th>项目</th>
                        {oldPrice && <th>当前版本</th>}
                        <th>本次发布</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>金额</td>
                        {oldPrice && <td>{money(oldPrice.amountMinor)}</td>}
                        <td>
                          <strong>{money(editor.price.amountMinor)}</strong>
                        </td>
                      </tr>
                      <tr>
                        <td>服务额度</td>
                        {oldPrice && <td>{oldPrice.entitlementUnits}</td>}
                        <td>{editor.price.entitlementUnits}</td>
                      </tr>
                      <tr>
                        <td>人工权益</td>
                        {oldPrice && <td>{rights(oldPrice)}</td>}
                        <td>{rights(editor.price)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <WorkbenchNotice>
                  确认后，新订单使用此价格版本；已购买订单的金额、额度和人工权益保持原快照。
                </WorkbenchNotice>
              </>
            ))}
          {view === "archive" && (
            <div>
              <p>归档「{item?.name}」后，将停止新订单购买。</p>
              <WorkbenchNotice>
                {item?.kind === "TIP"
                  ? "历史打赏订单和价格记录保留。"
                  : "已购订单及其价格快照保留；可在“已归档”中重新启用套餐。"}
              </WorkbenchNotice>
              {error && (
                <p role="alert" className="d-error">
                  {error}
                </p>
              )}
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
