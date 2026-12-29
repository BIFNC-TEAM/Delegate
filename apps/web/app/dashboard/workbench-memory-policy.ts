import type { MemorySettings, MemorySettingsPolicy } from "./dashboard-memory-settings-api";
export type Rule = { short: boolean; long: boolean; days: number; expiry: "ARCHIVE" | "DELETE" };
export function rulesOf(s: MemorySettings): Rule {
  return {
    short: s.basic.shortTermMemoryEnabled,
    long: s.basic.longTermMemoryEnabled,
    days: s.retention.days,
    expiry: s.retention.expiryAction,
  };
}
export function toPolicy(s: MemorySettings, r: Rule, base: MemorySettingsPolicy): MemorySettingsPolicy {
  const next = structuredClone(base);
  next.basic.shortTermMemoryEnabled = r.short;
  if (r.long !== s.basic.longTermMemoryEnabled) {
    Object.assign(next.basic, {
      longTermMemoryEnabled: r.long,
      contactMemoryEnabled: r.long,
      representativeExperienceEnabled: r.long,
      autoExtract: r.long,
      contactMemoryCrossChannelEnabled: r.long && s.basic.contactMemoryCrossChannelSupported === true,
    });
    for (const channel of ["web", "matrix", "telegram"] as const) {
      next.channels[channel] = {
        recallEnabled: r.long && s.channels[channel].recallSupported,
        extractEnabled: r.long && s.channels[channel].extractSupported,
      };
    }
  }
  if (r.long) next.retention = { days: r.days, expiryAction: r.expiry };
  return next;
}
