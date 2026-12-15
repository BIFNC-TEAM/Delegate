/** Remove standalone platform-classification annotations, never arbitrary
 * business rules (for example “优惠规则：满200减30”). Raw records stay intact. */
export function serviceRequestBusinessText(text: string): string {
  const category = "(?:预约|预约安排|会议安排|优惠|特殊优惠|折扣|范围|服务范围|额外承诺|争议|人工|转人工|appointment|discount|scope|dispute|human)";
  const annotation = new RegExp(`^(?:规则|匹配规则|规则分类|服务分类|ruleIds?)\\s*[:：]\\s*${category}(?:\\s*[,、，]\\s*${category})*$`, "i");
  const parts = text.split(/([。；;\n])/u);
  let result = "";
  for (let i = 0; i < parts.length; i += 2) {
    if (!annotation.test(parts[i]!.trim())) result += parts[i]! + (parts[i + 1] ?? "");
  }
  return result.trim();
}

/** Display labels are host data, independent of model-authored turn text. */
export function serviceRequestVisitorLabel(name?: string | null): string {
  return Array.from(name?.replace(/\s+/gu, " ").trim() || "访客").slice(0, 8).join("");
}
