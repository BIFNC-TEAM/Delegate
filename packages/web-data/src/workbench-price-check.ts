import type { OwnerBillingCatalog } from "./owner-billing-products";

export const restrictedPriceConflict = "价格或人工权益校验未通过，请联系账务管理员。";

export function handoffOfferIssue(catalog: OwnerBillingCatalog) {
  const settings = catalog.representative;
  if (!settings.id.startsWith("onboarding-") || !settings.humanInLoop ||
      settings.handoffAccessMode !== "PACKAGE_REQUIRED") return "";
  if (settings.accessMode === "FREE")
    return "AI 免费时访客无法购买套餐。请保留收费或试用方式，或先调整人工接待设置。";
  if (catalog.hasPurchasableHandoff) return "";
  const plain = catalog.products.filter(p => p.status === "ACTIVE" && p.kind === "SERVICE_PACKAGE"
    && p.activePriceVersion?.handoffAllowance === "NONE");
  const examples = plain.slice(0, 3).map(p =>
    `「${p.name}」(${p.activePriceVersion!.amountMinor / 100} 元)`).join("、");
  return "人工接待要求套餐，需保留至少一款访客可购买的人工套餐。" +
    (examples ? examples + "不含人工权益。" : "") +
    "请先给其他在售套餐增加人工权益，或调整人工接待设置。";
}

export function pricingIssue(catalog: OwnerBillingCatalog) {
  const handoff = handoffOfferIssue(catalog);
  if (handoff) return handoff;
  const settings = catalog.representative;
  const active = catalog.products.filter((p) => p.status === "ACTIVE");
  const packages = active.filter((p) => p.kind === "SERVICE_PACKAGE");
  if (settings.accessMode !== "FREE" && !packages.length)
    return "当前访问方式需要至少一个在售套餐。";
  if (
    settings.accessMode === "TRIAL_THEN_CREDITS" &&
    settings.freeReplyLimit < 1
  )
    return "请填写免费试用次数。";
  if (active.some((p) => !p.activePriceVersion))
    return "在售商品缺少有效价格。";
  for (const product of packages) {
    const price = product.activePriceVersion;
    if (!price) continue;
    if (price.amountMinor < 1 || price.entitlementUnits < 1)
      return `「${product.name}」的金额和服务额度必须大于零。`;
    if (price.handoffAllowance === "LIMITED" && (price.handoffUnits ?? 0) < 1)
      return `「${product.name}」缺少人工接管次数。`;
    if (
      price.handoffAllowance !== "NONE" &&
      (!price.handoffServiceLevel || (price.handoffValidityDays ?? 0) < 1)
    )
      return `请补全「${product.name}」的人工服务等级和有效期。`;
  }
  if (
    (!settings.humanInLoop || settings.handoffAccessMode === "FREE") &&
    packages.some((p) => p.activePriceVersion?.handoffAllowance !== "NONE")
  )
    return "在售套餐的人工权益与人工服务设置冲突。";
  if (!settings.tipsEnabled && active.some((p) => p.kind === "TIP"))
    return "请先归档在售打赏档位。";
  return "";
}
