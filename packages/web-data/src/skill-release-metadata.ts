import { createHash } from "node:crypto";
import type { ClawHubRuntimeRequirements } from "@delegate/registry";

const emptyRuntimeRequirements = (): ClawHubRuntimeRequirements => ({
  requiredEnv: [],
  optionalEnv: [],
  requiredBins: [],
  anyBins: [],
  configPaths: [],
  operatingSystems: [],
  installKinds: [],
  always: false,
});

export function normalizeRuntimeRequirements(
  requirements: ClawHubRuntimeRequirements | null | undefined,
): ClawHubRuntimeRequirements {
  const normalized = requirements ?? emptyRuntimeRequirements();
  const normalizeValues = (values: readonly string[]) =>
    [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
  const primaryEnv = normalized.primaryEnv?.trim();
  return {
    requiredEnv: normalizeValues(normalized.requiredEnv),
    optionalEnv: normalizeValues(normalized.optionalEnv),
    requiredBins: normalizeValues(normalized.requiredBins),
    anyBins: normalizeValues(normalized.anyBins),
    configPaths: normalizeValues(normalized.configPaths),
    operatingSystems: normalizeValues(normalized.operatingSystems),
    installKinds: normalizeValues(normalized.installKinds) as ClawHubRuntimeRequirements["installKinds"],
    ...(primaryEnv ? { primaryEnv } : {}),
    always: normalized.always === true,
  };
}

export function buildSkillReleaseDigest(skill: {
  slug: string;
  displayName: string;
  summary: string;
  version?: string | undefined;
  sourceUrl?: string | undefined;
  ownerHandle?: string | undefined;
  verificationTier?: string | undefined;
  capabilityTags: string[];
  executesCode: boolean;
  runtimeRequirements?: ClawHubRuntimeRequirements | null | undefined;
  manifestDigest?: string | null | undefined;
}) {
  const canonical = JSON.stringify({
    slug: skill.slug,
    displayName: skill.displayName,
    summary: skill.summary,
    version: skill.version?.trim() || "unversioned",
    sourceUrl: skill.sourceUrl ?? null,
    ownerHandle: skill.ownerHandle ?? null,
    verificationTier: skill.verificationTier ?? null,
    capabilityTags: [...skill.capabilityTags].sort(),
    executesCode: skill.executesCode,
    runtimeRequirements: skill.runtimeRequirements === undefined
      ? null
      : normalizeRuntimeRequirements(skill.runtimeRequirements),
    manifestDigest: skill.manifestDigest?.trim() || null,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").slice(0, 64)
    : [];
}

export function parseWorkspaceSkillRuntimeRequirements(value: unknown): ClawHubRuntimeRequirements | null {
  const record = asRecord(value);
  if (!record) return null;
  const installKinds = readStringArray(record.installKinds)
    .filter((kind): kind is ClawHubRuntimeRequirements["installKinds"][number] =>
      kind === "brew" || kind === "node" || kind === "go" || kind === "uv",
    );
  const primaryEnv = readString(record.primaryEnv);
  return {
    requiredEnv: readStringArray(record.requiredEnv),
    optionalEnv: readStringArray(record.optionalEnv),
    requiredBins: readStringArray(record.requiredBins),
    anyBins: readStringArray(record.anyBins),
    configPaths: readStringArray(record.configPaths),
    operatingSystems: readStringArray(record.operatingSystems),
    installKinds,
    ...(primaryEnv ? { primaryEnv } : {}),
    always: record.always === true,
  };
}

export function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
