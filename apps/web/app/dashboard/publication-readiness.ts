import type { OwnerBillingCatalog, RepresentativeOperationsSnapshot } from "@delegate/web-data";
import { pricingIssue, restrictedPriceConflict } from "@delegate/web-data/workbench-price-check";

export function publicationPriceReadiness(
  mode: RepresentativeOperationsSnapshot["publicationPricing"] | "loading",
  catalog: OwnerBillingCatalog | null,
  error: string,
) {
  if (!error && mode === "catalog" && catalog) {
    const issue = pricingIssue(catalog);
    return { ok: !issue, waiting: false, note: issue || "当前生效设置无权益冲突", catalog };
  }
  const waiting = !error && (mode === "loading" || mode === "catalog");
  const ok = !error && mode === "passed";
  const note = error || (waiting ? "正在检查价格与人工权益…" : ok ? "价格与人工权益校验通过"
    : mode === "blocked" ? restrictedPriceConflict : "暂时无法核验价格与人工权益，请重新检查。");
  return { ok, waiting, note, catalog: null };
}

// Match the server's workbench exemptions without weakening legacy releases.
export function publicationReadiness(id: string, checks: ReadonlyArray<{id: string; complete: boolean}>) {
  const optional = (key: string) => id.startsWith("onboarding-") && (key === "knowledge" || key === "channel");
  const required = checks.filter(check => !optional(check.id));
  const completed = required.filter(check => check.complete).length;
  return { optional, required: required.length, completed, ready: required.length > 0 && completed === required.length };
}
