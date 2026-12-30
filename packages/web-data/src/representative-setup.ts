import { RepresentativeAccessError } from "./owner-access";
import { lockManagedWorkspace, lockWorkspaceManager } from "./workspace/scope";
import { publicKnowledgeAssetFilter, taskKnowledgeFilter } from "./workspace/public-knowledge";
import { currentWorkbenchRetrieval } from "./workbench-retrieval";
import { initializeWorkspaceDraft, stream } from "./workspace/editor";
import { createHash, randomInt } from "node:crypto";
import { defaultKnowledgeSettings, knowledgeSettingsSchema, featuredQuestions, normalizeFaqQuestion, type KnowledgeSettings, ownerChangeSchema, ownerChangeMatches, type OwnerChange } from "@delegate/domain/representative-knowledge-settings";
import { onboardingCreateSchema, generateRepresentativeBasics } from "@delegate/domain/representative-onboarding";
import { managedAvatarObjectKey } from "./owner-avatar-storage";

import {
  agentBehaviorSchema,
  defaultV2AgentBehavior,
  readAgentBehavior,
  conversationContractSchema,
  demoRepresentative,
  groupActivationSchema,
  knowledgeDocumentKindSchema,
  knowledgeDocumentSchema,
  representativeSkillSchema,
  skillPackSchema,
  normalizeRepresentativeHandoffPrompt,
  type GroupActivation as DomainGroupActivation,
  type KnowledgeDocument,
  type Representative,
} from "@delegate/domain";
import {
  buildOpenVikingAgentId,
  buildRepresentativeResourceRootUri,
  resolveOpenVikingEnv,
  isPublicSafeText,
} from "@delegate/openviking";
import {
  computeFilesystemModeSchema,
  computeNetworkModeSchema,
  policyDecisionSchema,
} from "@delegate/compute-protocol";
import {
  BillingEntitlementExpiryPolicy,
  BillingPriceVersionStatus,
  BillingProductStatus,
  BillingRefundPolicy,
  Channel,
  ComputeFilesystemMode,
  ComputeNetworkMode,
  EventType,
  GroupActivation,
  PolicyDecision,
  RepresentativeAccessMode,
  RepresentativeLifecycleState,
  RepresentativeChannelKind,
  SkillPackSource,
  WorkspaceSkillInstallStatus,
  WorkspaceSkillReleaseStatus,
  WorkspaceSkillReviewStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { prisma } from "./prisma";
import { resolveChannelAvailability } from "./channel-availability";
import { acquireRepresentativeKnowledgePackLock } from "./knowledge-pack-lock";
import { isWorkspaceSkillReleaseRuntimeTrusted } from "./workspace-skills";
import { platformDefaultSkills } from "@delegate/domain";
import { beginRepresentativeCreation, RepresentativeCreationConflictError } from "./workspace/creation-receipt";
export { RepresentativeCreationConflictError } from "./workspace/creation-receipt";
import { initializeDefaultSkills } from "./workspace/initialize-skills";
import { verifyWorkspaceClawHubTextContent } from "./workspace-skill-content";
import { indexClawHubPins, inspectClawHubBatch } from "./clawhub-runtime-release";

export { inspectClawHubRuntimeRelease, resolveClawHubRuntimeRelease } from "./clawhub-runtime-release";

const workbenchPackages = [
  { code: "service-pack-cny-500", name: "基础服务包", amountMinor: 500, entitlementUnits: 500 },
  { code: "service-pack-cny-2000", name: "进阶服务包", amountMinor: 1900, entitlementUnits: 2000 },
  { code: "service-pack-cny-5000", name: "专业服务包", amountMinor: 4900, entitlementUnits: 5000 },
];

const defaultCnyServicePackages = [
  {
    code: "service-pack-cny-500",
    name: "¥5 服务包",
    amountMinor: 500,
    entitlementUnits: 500,
  },
  {
    code: "service-pack-cny-2000",
    name: "¥20 服务包",
    amountMinor: 2_000,
    entitlementUnits: 2_000,
  },
  {
    code: "service-pack-cny-10000",
    name: "¥100 服务包",
    amountMinor: 10_000,
    entitlementUnits: 10_000,
  },
] as const;

const defaultCnyServicePackageDescription =
  "一次性购买，当前对外代理专属；永久有效；仅在完全未使用时支持全额退款。";

const representativeSetupInclude = {
  owner: {
    select: {
      displayName: true,
      accountDisplayName: true,
    },
  },
  knowledgePack: true,
  capabilityProfiles: {
    where: { isDefault: true, isManaged: false },
    orderBy: { createdAt: "asc" },
    take: 1,
    include: { rules: true },
  },
  skillPackLinks: {
    where: { enabled: true },
    orderBy: { createdAt: "asc" },
    include: {
      skillPack: true,
      workspaceInstall: {
        include: {
          releases: {
            where: { status: WorkspaceSkillReleaseStatus.INSTALLED },
            orderBy: { adoptedAt: "desc" },
            take: 1,
          },
        },
      },
    },
  },
} as const;

const capabilityPolicyModeSchema = z.enum(["allow", "ask", "deny"]);
const capabilityModesSchema = z.object({
  exec: capabilityPolicyModeSchema,
  read: capabilityPolicyModeSchema,
  write: capabilityPolicyModeSchema,
  process: capabilityPolicyModeSchema,
  browser: capabilityPolicyModeSchema,
  mcp: capabilityPolicyModeSchema,
});

const computeSetupSchema = z.object({
  enabled: z.boolean(),
  defaultPolicyMode: policyDecisionSchema,
  baseImage: z.string().trim().min(1),
  maxSessionMinutes: z.number().int().min(5).max(240),
  autoApproveTokenLimit: z.number().int().min(0).max(10_000_000),
  artifactRetentionDays: z.number().int().min(1).max(365),
  networkMode: computeNetworkModeSchema,
  networkAllowlist: z.array(z.string().trim().min(1)).max(50),
  filesystemMode: computeFilesystemModeSchema,
  capabilityModes: capabilityModesSchema,
});

const accessSchema = z.object({ publicMode: z.boolean(), compute: computeSetupSchema });
type AccessSettings = z.infer<typeof accessSchema>;

export function readAccessDraft(value: unknown) {
  return value == null ? null : accessSchema.parse(value);
}

const editableKnowledgeDocumentSchema = z.object({
  id: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  kind: knowledgeDocumentKindSchema,
  summary: z.string().trim().min(1),
  url: z.string().url().refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Public knowledge URLs must use HTTP or HTTPS.").optional(),
});

const representativeSetupUpdateSchema = z.object({
  knowledgeSettings: knowledgeSettingsSchema.optional(),
  knowledgePackRevision: z.number().int().min(0),
  ownerName: z.string().trim().min(1),
  avatarUrl: z.string().max(2048).nullable().optional(),
  name: z.string().trim().min(1),
  tagline: z.string().trim().min(1),
  tone: z.string().trim().min(1),
  agentBehavior: agentBehaviorSchema.optional(),
  languages: z.array(z.string().trim().min(1)).min(1),
  groupActivation: groupActivationSchema,
  publicMode: z.boolean(),
  humanInLoop: z.boolean(),
  contract: conversationContractSchema,
  handoffPrompt: z.string().trim().min(1),
  knowledgePack: z.object({
    identitySummary: z.string().trim().min(1),
    faq: z.array(editableKnowledgeDocumentSchema),
    materials: z.array(editableKnowledgeDocumentSchema),
    policies: z.array(editableKnowledgeDocumentSchema),
  }),
  compute: computeSetupSchema.extend({
    capabilityModes: capabilityModesSchema.default({
      exec: "ask",
      read: "allow",
      write: "ask",
      process: "ask",
      browser: "ask",
      mcp: "ask",
    }),
  }),
});

const representativeCreateSchema = z.object({
  onboarding: onboardingCreateSchema.optional(),
  ownerName: z.string().trim().min(1),
  representativeName: z.string().trim().min(1),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
  tagline: z.string().trim().min(1).optional(),
});

type RepresentativeSetupRecord = Prisma.RepresentativeGetPayload<{
  include: typeof representativeSetupInclude;
}>;

export type RepresentativeSetupSnapshot = Pick<
  Representative,
  | "id"
  | "slug"
  | "ownerName"
  | "name"
  | "tagline"
  | "tone"
  | "agentBehavior"
  | "languages"
  | "groupActivation"
  | "skills"
  | "skillPacks"
  | "knowledgePack"
  | "contract"
  | "handoffPrompt"
> & {
  knowledgeSettings?: KnowledgeSettings;
  avatarUrl?: string | null;
  knowledgePackRevision: number;
  clawHubCatalogIncomplete?: boolean;
  skillMatchingRules?: { version: number; digest: string };
  publicMode: boolean;
  humanInLoop: boolean;
  accessMode?: "FREE" | "TRIAL_THEN_CREDITS" | "CREDITS_ONLY";
  handoffAccessMode: "FREE" | "PACKAGE_REQUIRED";
  compute: {
    enabled: boolean;
    defaultPolicyMode: "allow" | "ask" | "deny";
    baseImage: string;
    maxSessionMinutes: number;
    autoApproveTokenLimit: number;
    artifactRetentionDays: number;
    networkMode: "no_network" | "allowlist" | "full";
    networkAllowlist: string[];
    filesystemMode: "workspace_only" | "read_only_workspace" | "ephemeral_full";
    capabilityModes: Record<"exec" | "read" | "write" | "process" | "browser" | "mcp", "allow" | "ask" | "deny">;
  };
};

export type RepresentativeSetupUpdateInput = z.infer<typeof representativeSetupUpdateSchema>;
export type RepresentativeCreateInput = z.infer<typeof representativeCreateSchema>;

export class RepresentativeSetupConflictError extends Error {
  readonly statusCode = 409;

  constructor(readonly code: "KNOWLEDGE_PACK_CONFLICT" | "WORKSPACE_CONFLICT" = "KNOWLEDGE_PACK_CONFLICT") {
    super(code === "WORKSPACE_CONFLICT"
      ? "语气由工作区指令管理。请重新打开语气编辑器，核对最新内容后再保存。"
      : "This representative knowledge draft changed after you opened it. The latest draft must be reloaded before saving.");
    this.name = "RepresentativeSetupConflictError";
  }
}
export type RepresentativeRuntimeMcpBindingGrant = {
  id: string;
  slug: string;
  displayName?: string;
  description?: string | null;
  serverUrl: string;
  transportKind: "streamable_http" | "sse";
  allowedToolNames: string[];
  defaultToolName: string | null;
  enabled: true;
  approvalRequired: boolean;
  estimatedTokensPerCall: number;
  maxRetries: number;
  retryBackoffMs: number;
  configRevision?: number;
  availability?: {
    healthState: "ready" | "degraded" | "unavailable";
    checkedAt: string;
    failureCode?: string;
  };
  toolDefinitions?: Array<{
    exactToolName: string;
    description?: string | null;
    semanticMetadata?: Record<string, unknown> | null;
    inputSchema: Record<string, unknown>;
    outputSchema: Record<string, unknown> | null;
    toolSchemaHash: string;
    bindingDefinitionHash: string;
    bindingRevision: number;
    canonicalizationVersion: string;
    observedAt?: string;
  }>;
};
export type RepresentativeRuntimeAuthoritySnapshot = {
  featuredAnswers?: Array<{ title: string; summary: string }>;
  representativeVersionId: string;
  compute: RepresentativeSetupSnapshot["compute"];
  mcpBindings: RepresentativeRuntimeMcpBindingGrant[];
  knowledgeResources: Array<{
    title: string;
    sourceKind: string;
  }>;
};
export type ComputePolicyAuditPayload = {
  changedBy: string;
  changedFields: string[];
  modes: {
    computeEnabled: boolean;
    defaultPolicyMode: RepresentativeSetupSnapshot["compute"]["defaultPolicyMode"];
    networkMode: RepresentativeSetupSnapshot["compute"]["networkMode"];
    filesystemMode: RepresentativeSetupSnapshot["compute"]["filesystemMode"];
    capabilityModes: RepresentativeSetupSnapshot["compute"]["capabilityModes"];
  };
  values: {
    maxSessionMinutes: number;
    autoApproveTokenLimit: number;
    artifactRetentionDays: number;
    networkAllowlistCount: number;
  };
};
export type RepresentativeDirectoryItem = {
  id: string;
  slug: string;
  ownerName: string;
  name: string;
  tagline: string;
  updatedAt: string;
  lifecycleState: string;
  activeVersion: number | null;
  avatarUrl?: string | null;
  publicMode?: boolean;
};

export type PublicRepresentativeRuntimeResult =
  | {
      status: "available";
      setup: RepresentativeSetupSnapshot;
      publishedFaq?: PublishedRepresentativeFaqEntry[];
      accessMode: RepresentativeAccessMode;
      governedContextEnabled: boolean;
      governedMemoryDisclosure: PublicGovernedMemoryDisclosure;
    }
  | { status: "not_found" | "unpublished" | "paused" | "private" | "web_disabled" };

export type PublicGovernedMemoryDisclosure = {
  enabled: boolean;
  shortTermMemoryEnabled: boolean;
  contactMemoryEnabled: boolean;
  contactMemoryCrossChannelEnabled: boolean;
  representativeExperienceEnabled: boolean;
  automaticExtractionEnabled: boolean;
  retentionDays: number | null;
  expiryAction: "ARCHIVE" | "DELETE" | null;
  policyRevision: number | null;
  fingerprint: string;
};

type PublicGovernedMemoryPolicy = {
  longTermMemoryEnabled: boolean;
  shortTermMemoryEnabled?: boolean;
  contactMemoryEnabled: boolean;
  contactMemoryCrossChannelEnabled?: boolean;
  representativeExperienceEnabled: boolean;
  autoExtract: boolean;
  webRecallEnabled: boolean;
  webExtractEnabled: boolean;
  retentionDays: number;
  expiryAction: "ARCHIVE" | "DELETE";
  provider: string;
  revision: number;
};

const PUBLIC_MEMORY_DISCLOSURE_FINGERPRINT_VERSION = 4;

export function resolvePublicGovernedMemoryDisclosure(input: {
  policy: PublicGovernedMemoryPolicy | null;
  environmentEnabled: boolean;
  modelCredentialsAvailable: boolean;
}): PublicGovernedMemoryDisclosure {
  const hasEnabledMemoryKind = Boolean(
    input.policy?.longTermMemoryEnabled
    && (
      input.policy.contactMemoryEnabled
      || input.policy.representativeExperienceEnabled
    ),
  );
  const shortTermMemoryEnabled = input.policy?.shortTermMemoryEnabled ?? true;
  const enabled = Boolean(
    hasEnabledMemoryKind
    && input.policy?.webRecallEnabled
    && input.policy.provider === "openviking"
    && input.environmentEnabled
    && input.modelCredentialsAvailable
  );
  const automaticExtractionEnabled = Boolean(
    hasEnabledMemoryKind
    && input.policy?.autoExtract
    && input.policy.webExtractEnabled,
  );
  const policyAppliesToWeb = enabled || automaticExtractionEnabled;
  const policyRevision = Number.isInteger(input.policy?.revision)
    && (input.policy?.revision ?? -1) >= 0
    ? input.policy!.revision
    : null;

  if (!policyAppliesToWeb || !input.policy) {
    return buildPublicGovernedMemoryDisclosure({
      enabled: false,
      shortTermMemoryEnabled,
      contactMemoryEnabled: false,
      contactMemoryCrossChannelEnabled: false,
      representativeExperienceEnabled: false,
      automaticExtractionEnabled: false,
      retentionDays: null,
      expiryAction: null,
      policyRevision,
    });
  }

  return buildPublicGovernedMemoryDisclosure({
    enabled,
    shortTermMemoryEnabled,
    contactMemoryEnabled: input.policy.contactMemoryEnabled,
    // Public runtime remains channel-local even if a legacy row contains true.
    contactMemoryCrossChannelEnabled: false,
    representativeExperienceEnabled: input.policy.representativeExperienceEnabled,
    automaticExtractionEnabled,
    retentionDays: input.policy.retentionDays,
    expiryAction: input.policy.expiryAction,
    policyRevision,
  });
}

function buildPublicGovernedMemoryDisclosure(input: Omit<
  PublicGovernedMemoryDisclosure,
  "fingerprint"
>): PublicGovernedMemoryDisclosure {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([
      PUBLIC_MEMORY_DISCLOSURE_FINGERPRINT_VERSION,
      input.policyRevision,
      input.enabled,
      input.shortTermMemoryEnabled,
      input.contactMemoryEnabled,
      input.contactMemoryCrossChannelEnabled,
      input.representativeExperienceEnabled,
      input.automaticExtractionEnabled,
      input.retentionDays,
      input.expiryAction,
    ]))
    .digest("base64url");
  return { ...input, fingerprint };
}

export function resolveGovernedContextEnabled(input: {
  policy: PublicGovernedMemoryPolicy | null;
  environmentEnabled: boolean;
  modelCredentialsAvailable: boolean;
}): boolean {
  return resolvePublicGovernedMemoryDisclosure(input).enabled;
}

export function resolvePublicRepresentativeAvailability(input: {
  lifecycleState: string;
  publicMode: boolean;
  activeVersionId?: string | null;
  webChannelStatuses: string[];
  webChannelBindings?: Array<{
    status: string;
    desiredState?: string | null;
    healthStatus?: string | null;
  }>;
  overlays?: Array<{
    enabled: boolean;
    priority: number;
    startsAt: Date;
    expiresAt?: Date | null;
    payload: Record<string, unknown>;
  }>;
}): PublicRepresentativeRuntimeResult["status"] {
  const binding = input.webChannelBindings?.[0];
  const legacyStatus = binding?.status ?? input.webChannelStatuses[0];
  const availability = resolveChannelAvailability({
    channel: "web",
    lifecycleState: input.lifecycleState,
    publicMode: input.publicMode,
    activeVersionId: input.activeVersionId ?? null,
    binding: legacyStatus
      ? {
          legacyStatus,
          desiredState: binding?.desiredState ?? null,
          healthStatus: binding?.healthStatus ?? null,
        }
      : null,
    ...(input.overlays ? { overlays: input.overlays } : {}),
  });
  if (availability.available) return "available";
  if (
    availability.code === "representative_paused"
    || availability.code === "channel_paused"
    || availability.code === "policy_disabled"
  ) {
    return "paused";
  }
  if (availability.code === "public_web_disabled") return "private";
  if (
    availability.code === "representative_unpublished"
    || availability.code === "representative_archived"
  ) {
    return "unpublished";
  }
  return "web_disabled";
}

/** Build the canonical domain profile used by every conversation channel. */
export function buildRepresentativeRuntimeProfile(
  setup: RepresentativeSetupSnapshot,
): Representative {
  return {
    id: setup.id,
    slug: setup.slug,
    ownerName: setup.ownerName,
    name: setup.name,
    tagline: setup.tagline,
    tone: setup.tone,
    ...(setup.agentBehavior ? { agentBehavior: { ...setup.agentBehavior } } : {}),
    languages: [...setup.languages],
    groupActivation: setup.groupActivation,
    skills: [...setup.skills],
    skillPacks: setup.skillPacks.map((pack) => ({
      ...pack,
      capabilityTags: [...pack.capabilityTags],
    })),
    knowledgePack: {
      identitySummary: setup.knowledgePack.identitySummary,
      faq: setup.knowledgePack.faq.map((item) => ({ ...item })),
      materials: setup.knowledgePack.materials.map((item) => ({ ...item })),
      policies: setup.knowledgePack.policies.map((item) => ({ ...item })),
    },
    contract: {
      freeReplyLimit: setup.contract.freeReplyLimit,
      handoffWindowHours: setup.contract.handoffWindowHours,
    },
    handoffPrompt: setup.handoffPrompt,
  };
}

let demoFallbackSetupSnapshot: RepresentativeSetupSnapshot | null = null;

const defaultComputeSetup: RepresentativeSetupSnapshot["compute"] = {
  enabled: false,
  defaultPolicyMode: "ask",
  baseImage: "debian:bookworm-slim",
  maxSessionMinutes: 15,
  autoApproveTokenLimit: 0,
  artifactRetentionDays: 14,
  networkMode: "no_network",
  networkAllowlist: [],
  filesystemMode: "workspace_only",
  capabilityModes: {
    exec: "ask",
    read: "allow",
    write: "ask",
    process: "ask",
    browser: "ask",
    mcp: "ask",
  },
};

export async function listRepresentativeDirectoryItems(ownerId?: string | null): Promise<RepresentativeDirectoryItem[]> {
  const scopedOwnerId = ownerId?.trim();
  if (!process.env.DATABASE_URL?.trim()) {
    if (scopedOwnerId) {
      throw new Error("Representative directory is temporarily unavailable.");
    }
    return [buildDemoDirectoryItem()];
  }

  try {
    const effectiveOwnerId = scopedOwnerId || (await findLocalDashboardOwnerId());
    const representatives = await prisma.representative.findMany({
      ...(effectiveOwnerId ? { where: { ownerId: effectiveOwnerId } } : {}),
      include: {
        owner: {
          select: {
            displayName: true,
            accountDisplayName: true,
          },
        },
        activeVersion: true,
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    });

    return representatives.map((representative) => ({
      id: representative.id,
      slug: representative.slug,
      ownerName: representative.owner.accountDisplayName ?? representative.owner.displayName,
      name: representative.displayName,
      avatarUrl: representative.avatarUrl,
      publicMode: representative.publicMode,
      tagline: representative.roleSummary,
      updatedAt: representative.updatedAt.toISOString(),
      lifecycleState: representative.lifecycleState.toLowerCase(),
      activeVersion: representative.activeVersion?.versionNumber ?? null,
    }));
  } catch (error) {
    if (isPrismaUnavailableError(error)) {
      if (scopedOwnerId) {
        throw new Error("Representative directory is temporarily unavailable.");
      }
      return [buildDemoDirectoryItem()];
    }

    throw error;
  }
}

export async function createRepresentative(
  input: RepresentativeCreateInput,
  options: { ownerId: string; operationId?: string },
): Promise<RepresentativeSetupSnapshot> {
  const ownerId = options?.ownerId?.trim();
  if (!ownerId) throw new RepresentativeAccessError("Authentication required.", 401);
  const parsed = representativeCreateSchema.parse(input);

  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error("Creating representatives requires Postgres. Run pnpm docker:up first.");
  }

  try {
    const openVikingEnv = resolveOpenVikingEnv();
    const created = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const owner = await lockWorkspaceManager(tx, ownerId);
      const onboarding = parsed.onboarding;
      const operationId = options.operationId ?? onboarding?.requestId;
      const receipt = operationId === undefined ? null
        : await beginRepresentativeCreation(tx, ownerId, operationId, parsed);
      if (receipt?.previousId) {
        return tx.representative.findFirstOrThrow({
          where: { id: receipt.previousId, ownerId },
          include: representativeSetupInclude,
        });
      }

      const draftId = onboarding ? `onboarding-${onboarding.requestId.toLowerCase()}` : undefined;
      if (draftId) {
        // Only the matching creation receipt above proves a replay. Earlier
        // wizard drafts may have been edited and cannot prove the original input.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(18001113)`;
        const existing = await tx.representative.findFirst({
          where: { id: { equals: draftId, mode: "insensitive" } }, select: { id: true },
        });
        if (existing) throw new RepresentativeCreationConflictError();
      }
      if (onboarding?.avatarUrl && !managedAvatarObjectKey(onboarding.avatarUrl, owner.id)) {
        throw new z.ZodError([{ code: "custom", path: ["onboarding", "avatarUrl"], message: "Invalid avatar reference." }]);
      }
      const slug = onboarding ? await reserveNumericRepresentativeSlug(tx) : await reserveRepresentativeSlug(
        tx,
        parsed.slug?.trim() || slugify(parsed.representativeName),
      );
      const template = buildRepresentativeTemplate({
        ownerName: owner.accountDisplayName ?? owner.displayName,
        representativeName: parsed.representativeName,
        ...(parsed.tagline ? { tagline: parsed.tagline } : {}),
      });

      if (onboarding) {
        const basics = generateRepresentativeBasics(onboarding, owner.accountDisplayName ?? owner.displayName);
        Object.assign(template, { name: basics.name, tagline: basics.tagline, tone: basics.tone, languages: basics.languages });
        template.knowledgePack.identitySummary = basics.identitySummary;
      }
      const representative = await tx.representative.create({
        data: {
          // A completed wizard already supplies the initial setup required by
          // the workspace editor. Keep it private until a confirmed release.
          ...(draftId ? { id: draftId, lifecycleState: RepresentativeLifecycleState.CONFIGURING } : {}),
          avatarUrl: onboarding?.avatarUrl || null,
          ownerId: owner.id,
          slug,
          displayName: template.name,
          roleSummary: template.tagline,
          tone: template.tone,
          agentBehavior: { ...defaultV2AgentBehavior },
          publicMode: template.publicMode,
          groupModeEnabled: true,
          groupActivation: mapGroupActivationToDb(template.groupActivation),
          humanInLoop: true,
          languages: template.languages,
          // Legacy columns remain populated until the non-destructive data
          // migration has been deployed everywhere. They are no longer read
          // by setup, publication, or conversation runtime code.
          freeScope: [],
          paywalledIntents: [],
          freeReplyLimit: onboarding ? 4 : template.contract.freeReplyLimit,
          ...(onboarding ? { handoffAccessMode: "PACKAGE_REQUIRED" as const } : {}),
          handoffWindowHours: template.contract.handoffWindowHours,
          freeMonthlyCredit: 100,
          handoffPrompt: template.handoffPrompt,
          allowedSkills: template.skills,
          actionGate: {},
          openvikingEnabled: true,
          openvikingAgentId: buildOpenVikingAgentId(slug, openVikingEnv),
          openvikingAutoRecall: openVikingEnv.autoRecallDefault,
          openvikingAutoCapture: false,
          openvikingCaptureMode: openVikingEnv.captureModeDefault,
          openvikingRecallLimit: 6,
          openvikingRecallScoreThreshold: 0.01,
          openvikingTargetUri: buildRepresentativeResourceRootUri(slug),
          computeEnabled: template.compute.enabled,
          computeDefaultPolicyMode: mapPolicyDecisionToDb(template.compute.defaultPolicyMode),
          computeBaseImage: template.compute.baseImage,
          computeMaxSessionMinutes: template.compute.maxSessionMinutes,
          computeAutoApproveTokenLimit: template.compute.autoApproveTokenLimit,
          computeArtifactRetentionDays: template.compute.artifactRetentionDays,
          computeNetworkMode: mapComputeNetworkModeToDb(template.compute.networkMode),
          computeNetworkAllowlist: sanitizeNetworkAllowlist(template.compute.networkAllowlist),
          computeFilesystemMode: mapComputeFilesystemModeToDb(template.compute.filesystemMode),
          agentWallet: {
            create: {
              currency: "CNY",
              tokenUnitPriceCents: 1,
              creatorRevenueShareBps: 2000,
            },
          },
          billingProducts: {
            create: (onboarding ? workbenchPackages : defaultCnyServicePackages).map((servicePackage, index) => ({
              code: servicePackage.code,
              name: servicePackage.name,
              description: onboarding ? null : defaultCnyServicePackageDescription,
              ...(onboarding ? { sortOrder: index + 1, isRecommended: index === 1 } : {}),
              status: BillingProductStatus.ACTIVE,
              priceVersions: {
                create: {
                  version: 1,
                  status: BillingPriceVersionStatus.ACTIVE,
                  currency: "CNY",
                  amountMinor: servicePackage.amountMinor,
                  unitName: "credit",
                  ...(onboarding && index === 2 ? { handoffAllowance: "LIMITED" as const, handoffUnits: 2, handoffServiceLevel: "PRIORITY" as const, handoffValidityDays: 30 } : {}),
                  entitlementUnits: servicePackage.entitlementUnits,
                  creatorRevenueShareBps: 2_000,
                  platformRevenueShareBps: 8_000,
                  refundPolicy: BillingRefundPolicy.FULL_WHEN_UNUSED,
                  expiryPolicy:
                    BillingEntitlementExpiryPolicy.NEVER_EXPIRES,
                  entitlementValidityDays: null,
                  publishedAt: now,
                },
              },
            })),
          },
        },
      });

      await acquireRepresentativeKnowledgePackLock(tx, representative.id, {
        required: true,
      });
      await upsertDefaultCapabilityPolicyProfile(tx, representative.id, template.compute);
      await upsertManagedCapabilityPolicyProfile(tx, representative.id);
      await upsertOwnerManagedCapabilityProfiles(tx, owner.id);

      await tx.wallet.upsert({
        where: {
          ownerId: owner.id,
        },
        create: {
          ownerId: owner.id,
        },
        update: {},
      });

      await tx.knowledgePack.create({
        data: {
          representativeId: representative.id,
          identitySummary: template.knowledgePack.identitySummary,
          faq: template.knowledgePack.faq,
          materials: template.knowledgePack.materials,
          policies: template.knowledgePack.policies,
        },
      });

      await initializeDefaultSkills(tx, { ownerId, representativeId: representative.id });
      if (onboarding) await initializeWorkspaceDraft(tx, representative, representative);
      await receipt?.complete(representative.id);

      const createdRepresentative = await tx.representative.findUnique({
        where: { id: representative.id },
        include: representativeSetupInclude,
      });

      if (!createdRepresentative) {
        throw new Error("Representative creation completed without a readable record.");
      }

      return createdRepresentative;
    }, parsed.onboarding ? { maxWait: 10_000, timeout: 15_000 } : undefined);

    return serializeSetupDraft(created);
  } catch (error) {
    if (isPrismaUnavailableError(error)) {
      throw new Error("Creating representatives requires a reachable Postgres instance.");
    }

    throw error;
  }
}

export async function getRepresentativeSetupSnapshot(
  representativeSlug: string,
): Promise<RepresentativeSetupSnapshot | null> {
  if (shouldUseStaticFallbackMode(representativeSlug)) {
    return cloneRepresentativeSetupSnapshot(getOrCreateDemoFallbackSetupSnapshot());
  }

  try {
    const representative = await prisma.representative.findUnique({
      where: { slug: representativeSlug },
      include: representativeSetupInclude,
    });

    if (!representative) {
      return null;
    }

    return serializeSetupDraft(representative);
  } catch (error) {
    if (shouldUseDemoFallback(error, representativeSlug)) {
      return cloneRepresentativeSetupSnapshot(getOrCreateDemoFallbackSetupSnapshot());
    }

    throw error;
  }
}

/**
 * Resolve the immutable configuration used by a public/runtime conversation.
 * Dashboard editing continues to use getRepresentativeSetupSnapshot(), while
 * public surfaces must use this function so unpublished edits cannot leak live.
 */
export async function getRepresentativeRuntimeSetupSnapshot(
  representativeSlug: string,
  representativeVersionId?: string | null,
): Promise<RepresentativeSetupSnapshot | null> {
  const requestedVersionId = representativeVersionId?.trim() || null;
  if (representativeVersionId !== undefined && !requestedVersionId) {
    return null;
  }

  if (!process.env.DATABASE_URL?.trim()) {
    return cloneRepresentativeSetupSnapshot(getOrCreateDemoFallbackSetupSnapshot());
  }

  return (await loadRuntimeSetup(representativeSlug, requestedVersionId))?.setup ?? null;
}

// Public FAQ and runtime configuration must refer to the very same version.
// Read the snapshot once, then recheck live grants in bounded batches.
async function loadRuntimeSetup(slug: string, versionId: string | null) {
  const version = await prisma.representativeVersion.findFirst({
    where: {
      representative: { slug }, status: "PUBLISHED",
      ...(versionId ? { id: versionId } : { activeForRepresentatives: { some: { slug } } }),
    },
    select: { representativeId: true, snapshot: true },
  });
  if (!version || !publishedDisplayName(version.snapshot)) return null;

  const { pins, livePackIds } = indexClawHubPins(version.snapshot);
  const representative = await prisma.representative.findUnique({
    where: { id: version.representativeId, slug },
    include: {
      ...representativeSetupInclude,
      owner: { select: { displayName: true } },
      skillPackLinks: {
        ...representativeSetupInclude.skillPackLinks,
        where: { enabled: true, skillPackId: { in: [...livePackIds] } },
      },
    },
  });
  if (!representative) return null;

  const { authorized, unavailable } = await inspectClawHubBatch(
    { representativeId: representative.id, ownerId: representative.ownerId, published: true },
    [...pins.values()], false,
  );
  const permitted = new Set([...authorized].map(([id, row]) => skillReleasePinKey(id, row.content.contentDigest)));
  const setup = applyRepresentativeVersionSnapshot(
    // Account nickname and workbench settings can change in an unpublished draft.
    { ...serializeRepresentativeSetup({
        ...representative, owner: { ...representative.owner, accountDisplayName: null },
        knowledgePack: representative.knowledgePack ? { ...representative.knowledgePack, workbenchSettings: null } : null,
      }), ...(unavailable ? { clawHubCatalogIncomplete: true } : {}) },
    version.snapshot, permitted,
  );
  return { setup, snapshot: version.snapshot };
}

const runtimeKnowledgeLabels = {
  where: taskKnowledgeFilter,
  orderBy: { createdAt: "asc" },
  take: 24,
  select: { citationTitle: true, sourceKind: true, knowledgeAssetId: true },
} as const;

/**
 * Resolve the effective authority for execution surfaces. The immutable
 * published version is the ceiling; mutable workspace state may only disable
 * or narrow that ceiling.
 */
export async function getRepresentativeRuntimeAuthoritySnapshot(
  representativeSlug: string,
  representativeVersionId?: string | null,
  client: Prisma.TransactionClient = prisma,
): Promise<RepresentativeRuntimeAuthoritySnapshot | null> {
  const requestedVersionId = representativeVersionId?.trim() || null;
  if (representativeVersionId !== undefined && !requestedVersionId) {
    return null;
  }

  if (!process.env.DATABASE_URL?.trim()) {
    const setup = cloneRepresentativeSetupSnapshot(getOrCreateDemoFallbackSetupSnapshot());
    return {
      representativeVersionId: requestedVersionId || "demo-version",
      compute: cloneComputeSetup(setup.compute),
      mcpBindings: [],
      knowledgeResources: [],
    };
  }

  const representative = await client.representative.findUnique({
    where: { slug: representativeSlug },
    include: {
      activeVersion: {
        include: {
          publishedResources: runtimeKnowledgeLabels,
        },
      },
      capabilityProfiles: {
        where: { isDefault: true, isManaged: false },
        orderBy: { createdAt: "asc" },
        take: 1,
        include: { rules: true },
      },
      mcpBindings: {
        orderBy: { createdAt: "asc" },
        include: {
          toolDefinitions: {
            where: { availability: "ready", supersededAt: null },
            orderBy: { observedAt: "desc" },
          },
          representativeSkillPackLink: {
            select: {
              id: true,
              enabled: true,
              installedVersion: true,
              skillPack: {
                select: {
                  id: true,
                  source: true,
                  slug: true,
                },
              },
              workspaceInstall: {
                select: {
                  status: true,
                  reviewStatus: true,
                  installedVersion: true,
                  releases: {
                    where: { status: WorkspaceSkillReleaseStatus.INSTALLED },
                    orderBy: { adoptedAt: "desc" },
                    take: 1,
                    select: {
                      version: true,
                      status: true,
                      executesCode: true,
                      registryTrustEligible: true,
                      signatureStatus: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!representative) return null;

  const version = requestedVersionId
    ? await client.representativeVersion.findFirst({
        where: {
          id: requestedVersionId,
          representativeId: representative.id,
        },
        include: {
          publishedResources: runtimeKnowledgeLabels,
        },
      })
    : representative.activeVersion;
  if (!version) return null;

  const snapshot = asJsonRecord(version.snapshot);
  // Only the creator's explicitly featured, currently public answers. Never
  // fall back to the editable draft when a version lacks settings or content.
  const publishedSettings = knowledgeSettingsSchema.safeParse(snapshot?.knowledgeSettings);
  const publishedFaq = asJsonRecord(snapshot?.knowledge)?.faq;
  const featuredAnswers = representative.id.startsWith("onboarding-") &&
    representative.activeVersionId === version.id && publishedSettings.success &&
    publishedSettings.data.featuredFaqIds.length && Array.isArray(publishedFaq)
    ? featuredQuestions(publishedFaq.flatMap(entry => {
        const row = asJsonRecord(entry);
        return row?.kind === "faq" && typeof row.id === "string" &&
          typeof row.title === "string" && typeof row.summary === "string" && row.summary.trim()
          ? [{ id: row.id, title: row.title.trim(), summary: row.summary.trim() }] : [];
      }), publishedSettings.data.featuredFaqIds).map(({ title, summary }) => ({ title, summary }))
    : [];
  // The host checks whether any published material is still authorized.
  // Only the search tools disclose individual file names to the model.
  const resources = version.publishedResources ?? [];
  const assetIds = resources.flatMap(row => row.sourceKind === "KNOWLEDGE_ASSET" && row.knowledgeAssetId
    ? [row.knowledgeAssetId] : []);
  const allowed = new Set<string>();
  if (assetIds.length && (!representative.id.startsWith("onboarding-") ||
    await currentWorkbenchRetrieval(client, representative.id, version.id))) {
    const links = await client.knowledgeAssetRepresentative.findMany({
      where: {
        representativeId: representative.id, assetId: { in: assetIds }, enabled: true, reviewStatus: "APPROVED",
        asset: publicKnowledgeAssetFilter(representative.ownerId),
      },
      select: { assetId: true },
    });
    for (const link of links) allowed.add(link.assetId);
  }
  const currentCompute = liveCompute(representative);
  return {
    representativeVersionId: version.id,
    ...(featuredAnswers.length ? { featuredAnswers } : {}),
    compute: resolvePublishedComputeCeiling(currentCompute, snapshot?.compute),
    mcpBindings: resolveRepresentativeRuntimeMcpBindings(
      representative.mcpBindings,
      version.snapshot,
    ),
    knowledgeResources: resources.flatMap((resource) => {
      if (resource.sourceKind === "KNOWLEDGE_ASSET" &&
          (!resource.knowledgeAssetId || !allowed.has(resource.knowledgeAssetId))) return [];
      const title = resource.citationTitle?.trim();
      return title
        ? [{ title, sourceKind: resource.sourceKind.toLowerCase() }]
        : [];
    }),
  };
}

export type PublishedRepresentativeFaqEntry = { question: string; answer: string };

export function readPublishedRepresentativeFaq(snapshot: unknown): PublishedRepresentativeFaqEntry[] {
  const knowledge = asJsonRecord(asJsonRecord(snapshot)?.knowledge);
  const faq = parseKnowledgeDocuments(knowledge?.faq as Prisma.JsonValue | undefined, []);
  return faq.flatMap(document => {
    const question = document.title.trim();
    const answer = document.summary.trim();
    return isPublicSafeText(question) && isPublicSafeText(answer) ? [{ question, answer }] : [];
  });
}

/**
 * Canonical public boundary for every visitor-facing page and API.
 * It prevents draft data, paused representatives, private profiles, and
 * disconnected Web channels from being served by one route while another
 * route correctly blocks them.
 */
const publicAvailabilitySelect = {
  lifecycleState: true,
  publicMode: true,
  activeVersionId: true,
  channelBindings: {
    where: { kind: RepresentativeChannelKind.WEB },
    select: { status: true, desiredState: true, healthStatus: true },
  },
  runtimePolicyOverlays: {
    where: { enabled: true },
    select: {
      enabled: true,
      priority: true,
      startsAt: true,
      expiresAt: true,
      payload: true,
    },
  },
} satisfies Prisma.RepresentativeSelect;

function publicAvailability(representative: Prisma.RepresentativeGetPayload<{ select: typeof publicAvailabilitySelect }>) {
  return resolvePublicRepresentativeAvailability({
    lifecycleState: representative.lifecycleState,
    publicMode: representative.publicMode,
    activeVersionId: representative.activeVersionId,
    webChannelStatuses: representative.channelBindings.map((binding) => binding.status),
    webChannelBindings: representative.channelBindings,
    overlays: representative.runtimePolicyOverlays.map((overlay) => ({
      ...overlay,
      payload:
        overlay.payload && typeof overlay.payload === "object" && !Array.isArray(overlay.payload)
          ? overlay.payload as Record<string, unknown>
          : {},
    })),
  });
}

// A stream or a picker checks admission without loading instructions, catalog
// entries or private drafts. The catalog itself follows the visitor's episode.
export async function getPublicRepresentativeAccess(slug: string): Promise<
  | { status: "available"; accessMode: RepresentativeAccessMode; setup: { id: string; contract: { freeReplyLimit: number } } }
  | Exclude<PublicRepresentativeRuntimeResult, { status: "available" }>
> {
  if (!process.env.DATABASE_URL?.trim()) return getPublicRepresentativeRuntime(slug);
  const rep = await prisma.representative.findUnique({
    where: { slug },
    select: {
      ...publicAvailabilitySelect, id: true, accessMode: true, freeReplyLimit: true,
      activeVersion: { select: { representativeId: true, status: true } },
    },
  });
  if (!rep) return { status: "not_found" };
  if (rep.activeVersion?.representativeId !== rep.id || rep.activeVersion.status !== "PUBLISHED") {
    return { status: "unpublished" };
  }
  const status = publicAvailability(rep);
  if (status !== "available") return { status };
  return { status, accessMode: rep.accessMode, setup: { id: rep.id, contract: { freeReplyLimit: rep.freeReplyLimit } } };
}

export async function getPublicSkillCatalogAccess(slug: string) {
  if (!process.env.DATABASE_URL?.trim()) return { status: "not_found" };
  const { status } = await getPublicRepresentativeAccess(slug);
  return { status };
}

export async function getPublicRepresentativeRuntime(
  representativeSlug: string,
  options?: { includePublishedFaq: boolean },
): Promise<PublicRepresentativeRuntimeResult> {
  if (!process.env.DATABASE_URL?.trim()) {
    const setup = await getRepresentativeRuntimeSetupSnapshot(representativeSlug);
    return setup
      ? {
          status: "available",
          setup,
          ...(options?.includePublishedFaq ? { publishedFaq: [] } : {}),
          accessMode: RepresentativeAccessMode.TRIAL_THEN_CREDITS,
          governedContextEnabled: false,
          governedMemoryDisclosure: resolvePublicGovernedMemoryDisclosure({
            policy: null,
            environmentEnabled: false,
            modelCredentialsAvailable: false,
          }),
        }
      : { status: "not_found" };
  }

  const representative = await prisma.representative.findUnique({
    where: { slug: representativeSlug },
    select: {
      accessMode: true,
      ...publicAvailabilitySelect,
      memoryPolicy: {
        select: {
          longTermMemoryEnabled: true,
          shortTermMemoryEnabled: true,
          contactMemoryEnabled: true,
          contactMemoryCrossChannelEnabled: true,
          representativeExperienceEnabled: true,
          autoExtract: true,
          webRecallEnabled: true,
          webExtractEnabled: true,
          retentionDays: true,
          expiryAction: true,
          provider: true,
          revision: true,
        },
      },
    },
  });
  if (!representative) return { status: "not_found" };
  const availability = publicAvailability(representative);
  if (availability !== "available") return { status: availability };

  if (!representative.activeVersionId) return { status: "unpublished" };
  const runtime = await loadRuntimeSetup(representativeSlug, representative.activeVersionId);
  if (!runtime) return { status: "unpublished" };
  const { setup, snapshot: publishedSnapshot } = runtime;

  const governedContextEnvironment = resolveOpenVikingEnv();
  const governedMemoryDisclosure = resolvePublicGovernedMemoryDisclosure({
    policy: representative.memoryPolicy,
    environmentEnabled: governedContextEnvironment.enabled,
    modelCredentialsAvailable: governedContextEnvironment.hasModelCredentials,
  });
  return {
    status: "available",
    setup,
    ...(options?.includePublishedFaq ? { publishedFaq: readPublishedRepresentativeFaq(publishedSnapshot) } : {}),
    accessMode: representative.accessMode,
    governedContextEnabled: governedMemoryDisclosure.enabled,
    governedMemoryDisclosure,
  };
}

export async function applyOwnerDialogChange(input: {
  slug: string;
  ownerId: string;
  revision: number;
  activeVersion: number;
  change: OwnerChange;
}) {
  const change = ownerChangeSchema.parse(input.change);
  return prisma.$transaction(async (tx) => {
    const target = await tx.representative.findFirstOrThrow({
      where: { slug: input.slug, ownerId: input.ownerId },
      select: { id: true },
    });
    if (!target.id.startsWith("onboarding-"))
      throw new Error("此代表使用旧版配置。");
    await lockManagedWorkspace(tx, input.ownerId, target.id);
    // A knowledge revision cannot authorize a write to a workspace instruction.
    if (change.kind === "tone") throw new RepresentativeSetupConflictError("WORKSPACE_CONFLICT");
    await acquireRepresentativeKnowledgePackLock(tx, target.id, {
      required: true,
    });
    const rep = await tx.representative.findUniqueOrThrow({
      where: { id: target.id },
      include: {
        ...representativeSetupInclude,
        activeVersion: { select: { versionNumber: true } },
      },
    });
    const pack = rep.knowledgePack;
    if (
      !pack ||
      pack.revision !== input.revision ||
      (rep.activeVersion?.versionNumber ?? 0) !== input.activeVersion
    )
      throw new RepresentativeSetupConflictError();
    const patch: Prisma.KnowledgePackUpdateInput = {
      revision: { increment: 1 },
    };
    if (change.kind === "identity") {
      patch.identitySummary = change.value;
    } else if (change.kind !== "boundary" && change.kind !== "faq") {
      // Pin historical task instructions before changing the public profile.
      if (rep.lifecycleState !== "DRAFT" || rep.activeVersionId) {
        await initializeWorkspaceDraft(tx, rep, rep);
      }
      const data: Prisma.RepresentativeUpdateInput = {};
      switch (change.kind) {
        case "name": data.displayName = change.value; break;
        case "intro": data.roleSummary = change.value; break;
        case "languages": data.languages = change.value.split(","); break;
        case "handoffPrompt": data.handoffPrompt = change.value; break;
        case "handoffHours": data.handoffWindowHours = change.value; break;
      }
      await tx.representative.update({ where: { id: rep.id }, data });
    } else {
      const settings = pack.workbenchSettings
        ? knowledgeSettingsSchema.parse(pack.workbenchSettings)
        : defaultKnowledgeSettings(
            (
              await tx.knowledgeAssetRepresentative.findMany({
                where: {
                  representativeId: rep.id,
                  enabled: true,
                  asset: { archivedAt: null },
                },
                select: { assetId: true },
              })
            ).map((f) => f.assetId),
          );
      if (change.kind === "boundary") {
        settings.boundaries = settings.boundaries.map((b) =>
          b.id === change.ruleId ? { ...b, action: change.action } : b,
        );
      } else {
        const faq = z
          .array(knowledgeDocumentSchema.passthrough())
          .parse(pack.faq);
        if (
          faq.some(
            (f) =>
              f.id === change.id ||
              normalizeFaqQuestion(f.title) ===
                normalizeFaqQuestion(change.question),
          )
        )
          throw new Error("这条常见问题已存在。");
        patch.faq = [
          ...faq,
          {
            id: change.id,
            title: change.question,
            summary: change.answer,
            kind: "faq",
          },
        ] as Prisma.InputJsonValue;
        settings.faqSources = {
          ...settings.faqSources,
          [change.id]: "创建者对话整理",
        };
      }
      Object.assign(patch, workbenchDraftFields(knowledgeSettingsSchema.parse(settings)));
    }
    await tx.knowledgePack.update({ where: { id: pack.id }, data: patch });
    const saved = serializeSetupDraft(
      await tx.representative.findUniqueOrThrow({
        where: { id: rep.id },
        include: representativeSetupInclude,
      }),
    );
    if (!ownerChangeMatches(change, saved))
      throw new Error("草稿核对失败，未保存修改。请刷新后重试。");
    return saved;
  });
}

function workbenchDraftFields(settings: KnowledgeSettings) {
  return { workbenchSettings: settings, serviceBoundaries: { version: 1, boundaries: settings.boundaries } };
}

export async function saveRepresentativeChannelDraft(slug: string, revision: number,
  channels: NonNullable<KnowledgeSettings["channels"]>, ownerId: string) {
  return prisma.$transaction(async tx => {
    const representative = await tx.representative.findUniqueOrThrow({
      where: {slug, ownerId}, select: {id: true},
    });
    if (!representative.id.startsWith("onboarding-")) throw new Error("此代表使用旧版渠道配置。");
    await lockManagedWorkspace(tx, ownerId, representative.id);
    await acquireRepresentativeKnowledgePackLock(tx, representative.id, {required: true});
    const pack = await tx.knowledgePack.findUniqueOrThrow({where: {representativeId: representative.id}});
    if (pack.revision !== revision) throw new RepresentativeSetupConflictError();
    const settings = pack.workbenchSettings
      ? knowledgeSettingsSchema.parse(pack.workbenchSettings)
      : defaultKnowledgeSettings((await tx.knowledgeAssetRepresentative.findMany({
          where: {representativeId: representative.id, enabled: true, asset: {archivedAt: null}},
          select: {assetId: true},
        })).map(link => link.assetId));
    await tx.knowledgePack.update({
      where: {id: pack.id},
      data: {...workbenchDraftFields({...settings, channels}), revision: {increment: 1}},
    });
    return serializeSetupDraft(await tx.representative.findUniqueOrThrow({
      where: {id: representative.id}, include: representativeSetupInclude,
    }));
  });
}

export async function updateRepresentativeSetup(
  params: {
    representativeSlug: string;
    input: RepresentativeSetupUpdateInput;
    syncOpenViking?: boolean;
    changedBy: string;
    operationId: string;
  },
  client: Pick<typeof prisma, "representative" | "$transaction"> = prisma,
): Promise<RepresentativeSetupSnapshot & { replayedRevision?: number }> {
  const input = representativeSetupUpdateSchema.parse(params.input);
  const operationId = z.string().uuid().parse(params.operationId).toLowerCase();
  const ownerId = z.string().trim().min(1).parse(params.changedBy);

  if (shouldUseStaticFallbackMode(params.representativeSlug)) {
    return updateDemoFallbackRepresentativeSetup(input);
  }

  try {
    const accessDraft = { publicMode: input.knowledgeSettings?.channels?.publicMode ?? input.publicMode, compute: {
      ...input.compute, networkAllowlist: sanitizeNetworkAllowlist(input.compute.networkAllowlist),
    } };
    const updated = await client.$transaction(async (tx) => {
      const scope = { slug: params.representativeSlug, ownerId };
      const target = await tx.representative.findUnique({ where: scope, select: { id: true } });
      if (!target) throw new RepresentativeAccessError("Representative not found.", 404);
      await lockManagedWorkspace(tx, ownerId, target.id);
      await acquireRepresentativeKnowledgePackLock(tx, target.id, { required: true });
      const representative = await tx.representative.findUniqueOrThrow({
        where: { ...scope, id: target.id }, include: representativeSetupInclude,
      });
      const key = { ownerId, operationId };
      const requestDigest = createHash("sha256").update(JSON.stringify(["setup.save", target.id, input])).digest("hex");
      const receipt = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
      if (receipt) {
        const prior = asJsonRecord(receipt.result);
        if (receipt.requestDigest !== requestDigest || prior?.representativeId !== target.id ||
          typeof prior.revision !== "number" || !Number.isSafeInteger(prior.revision) ||
          prior.revision > (representative.knowledgePack?.revision ?? 0)) throw new RepresentativeSetupConflictError();
        const current = serializeSetupDraft(representative);
        // The receipt proves the original save. Never replay that write over a later edit.
        return prior.revision === current.knowledgePackRevision ? current : { ...current, replayedRevision: prior.revision };
      }
      const currentKnowledgePack = await tx.knowledgePack.findUnique({
        where: { representativeId: representative.id },
        select: { revision: true },
      });
      const currentKnowledgePackRevision = currentKnowledgePack?.revision ?? 0;
      if (currentKnowledgePackRevision !== input.knowledgePackRevision) {
        throw new RepresentativeSetupConflictError();
      }
      if (input.avatarUrl && input.avatarUrl !== representative.avatarUrl && !managedAvatarObjectKey(input.avatarUrl, ownerId)) {
        throw new Error("Invalid avatar reference.");
      }
      if (input.knowledgeSettings) {
        // A normal setup save must not migrate a legacy representative onto
        // the gated publication path. Preserve existing mixed-version drafts.
        if (!representative.id.startsWith("onboarding-") && !representative.knowledgePack?.workbenchSettings) {
          throw new Error("此代表使用旧版知识配置。");
        }
        const ids = input.knowledgeSettings.files.map(f => f.id);
        const count = await tx.knowledgeAsset.count({ where: { id: { in: ids }, ownerId, archivedAt: null } });
        if (count !== ids.length) throw new Error("部分文件已不可用，请刷新知识库列表后重新选择。");
        const faq = input.knowledgePack.faq;
        if (faq.some(q => Array.from(q.title).length > 100 || Array.from(q.summary).length > 2000)) throw new Error("问题最多100字，答案最多2000字。");
        if (new Set(faq.map(q => normalizeFaqQuestion(q.title))).size !== faq.length) throw new Error("存在重复问题，请合并后保存。");
        if (input.knowledgeSettings.featuredFaqIds.some(id => !faq.some(q => q.id === id))) throw new Error("常见问题展示项已不存在。");
        if (Array.from(input.handoffPrompt).length > 600) throw new Error("人工接管提示语最多600字。");
      }
      const toneChanged = input.tone !== representative.tone.trim();
      if (representative.id.startsWith("onboarding-")) {
        // Only a pre-workspace draft's first setup takes instructions from the
        // submitted profile. Configured historical rows initialize from before.
        if (toneChanged && (representative.lifecycleState !== "DRAFT" || representative.activeVersionId ||
          await tx.workspaceRevision.findFirst({ where: stream(representative, "representative"), select: { id: true } }))) {
          throw new RepresentativeSetupConflictError("WORKSPACE_CONFLICT");
        }
        const within = (text: string, max: number) => Array.from(text).length <= max;
        if (!within(input.name, 60) || !within(input.tagline, 500) || !within(input.tone, 600) || !within(input.knowledgePack.identitySummary, 1200)) {
          throw new Error("基本信息超过字数上限。");
        }
      }
      const liveRepresentative = await tx.representative.update({
        where: { id: representative.id },
        data: {
          ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl || null } : {}),
          displayName: input.name,
          roleSummary: input.tagline,
          ...(toneChanged ? { tone: input.tone } : {}),
          ...(input.agentBehavior !== undefined ? { agentBehavior: input.agentBehavior } : {}),
          workspaceAccessDraft: accessDraft,
          // New workbench channels take effect together at publication.
          ...(!representative.id.startsWith("onboarding-") ? {
            groupActivation: mapGroupActivationToDb(input.groupActivation),
          } : {}),
          languages: input.languages,
          // humanInLoop and freeReplyLimit are live commerce settings. The
          // legacy setup payload still carries compatibility snapshots, but
          // saving another setup section must never overwrite the dedicated
          // commerce controls.
          handoffWindowHours: input.contract.handoffWindowHours,
          handoffPrompt: input.handoffPrompt,
        },
        select: { humanInLoop: true, publicMode: true, lifecycleState: true },
      });

      await tx.knowledgePack.upsert({
        where: { representativeId: representative.id },
        create: {
          representativeId: representative.id,
          revision: 1,
          ...(input.knowledgeSettings ? workbenchDraftFields(input.knowledgeSettings) : {}),
          identitySummary: input.knowledgePack.identitySummary,
          faq: normalizeKnowledgeDocuments(input.knowledgePack.faq, "faq"),
          materials: normalizeKnowledgeDocuments(input.knowledgePack.materials, "materials"),
          policies: normalizeKnowledgeDocuments(input.knowledgePack.policies, "policies"),
        },
        update: {
          revision: { increment: 1 },
          ...(input.knowledgeSettings ? workbenchDraftFields(input.knowledgeSettings) : {}),
          identitySummary: input.knowledgePack.identitySummary,
          faq: normalizeKnowledgeDocuments(input.knowledgePack.faq, "faq"),
          materials: normalizeKnowledgeDocuments(input.knowledgePack.materials, "materials"),
          policies: normalizeKnowledgeDocuments(input.knowledgePack.policies, "policies"),
        },
      });

      const [linkedKnowledgeCount, channelCount] = await Promise.all([
        tx.knowledgeAssetRepresentative.count({
          where: { representativeId: representative.id, enabled: true },
        }),
        tx.representativeChannelBinding.count({
          where: { representativeId: representative.id },
        }),
      ]);
      const knowledgeItemCount =
        input.knowledgePack.faq.length +
        input.knowledgePack.materials.length +
        input.knowledgePack.policies.length;
      const isPublishReady =
        (linkedKnowledgeCount > 0 || knowledgeItemCount > 0) &&
        (!liveRepresentative.humanInLoop || Boolean(input.handoffPrompt.trim())) &&
        (channelCount > 0 || liveRepresentative.publicMode);
      if (
        liveRepresentative.lifecycleState === RepresentativeLifecycleState.DRAFT ||
        liveRepresentative.lifecycleState === RepresentativeLifecycleState.CONFIGURING ||
        liveRepresentative.lifecycleState === RepresentativeLifecycleState.READY
      ) {
        await tx.representative.update({
          where: { id: representative.id },
          data: {
            lifecycleState: isPublishReady
              ? RepresentativeLifecycleState.READY
              : RepresentativeLifecycleState.CONFIGURING,
          },
        });
      }

      const refreshed = await tx.representative.findUnique({
        where: { id: representative.id },
        include: representativeSetupInclude,
      });

      if (!refreshed) {
        throw new Error("Representative disappeared during update.");
      }

      await initializeWorkspaceDraft(tx, representative, refreshed);
      await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: {
        representativeId: target.id, revision: refreshed.knowledgePack?.revision ?? 0,
      } } });
      return serializeSetupDraft(refreshed);
    });

    return updated;
  } catch (error) {
    if (shouldUseDemoFallback(error, params.representativeSlug)) {
      return updateDemoFallbackRepresentativeSetup(input);
    }

    throw error;
  }
}

// The representative row and the default policy are the live projection read
// by existing workers. Only a full release or a narrower restore updates them.
// Preserve a legacy draft when switching versions for the first time.
export async function applyReleasedAccess(tx: Prisma.TransactionClient, representativeId: string,
  ownerId: string, snapshot: unknown, restoring = false) {
  const next = accessSchema.parse(snapshot);
  const rep = await tx.representative.findUniqueOrThrow({ where: { id: representativeId, ownerId },
    include: { capabilityProfiles: representativeSetupInclude.capabilityProfiles } });
  const current: AccessSettings = { publicMode: rep.publicMode, compute: liveCompute(rep) };
  if (restoring && ((next.publicMode && !current.publicMode) || !canRestoreComputeCeiling(current.compute, next.compute))) {
    throw new RepresentativeSetupConflictError();
  }
  const computePolicyAuditPayload = buildComputePolicyAuditPayload({
    currentCompute: current.compute, nextCompute: next.compute, changedBy: ownerId,
  });
  await tx.representative.update({
    where: { id: representativeId, ownerId },
    data: {
      ...(restoring && !rep.workspaceAccessDraft ? { workspaceAccessDraft: current } : {}),
      publicMode: next.publicMode,
      workspaceAuthoritySequence: { increment: 1 },
      computeEnabled: next.compute.enabled,
      computeDefaultPolicyMode: mapPolicyDecisionToDb(next.compute.defaultPolicyMode),
      computeBaseImage: next.compute.baseImage,
      computeMaxSessionMinutes: next.compute.maxSessionMinutes,
      computeAutoApproveTokenLimit: next.compute.autoApproveTokenLimit,
      computeArtifactRetentionDays: next.compute.artifactRetentionDays,
      computeNetworkMode: mapComputeNetworkModeToDb(next.compute.networkMode),
      computeNetworkAllowlist: sanitizeNetworkAllowlist(next.compute.networkAllowlist),
      computeFilesystemMode: mapComputeFilesystemModeToDb(next.compute.filesystemMode),
    },
  });
  if (current.compute.enabled && !next.compute.enabled) {
    const { restrictV2Runs } = await import("./v2-approval-control");
    await restrictV2Runs(tx, representativeId, ownerId, false);
  }
  if (computePolicyAuditPayload || !rep.capabilityProfiles.length) {
    await upsertDefaultCapabilityPolicyProfile(tx, representativeId, next.compute);
  }
  if (computePolicyAuditPayload) {
    await tx.eventAudit.create({ data: { ownerId, representativeId, type: EventType.COMPUTE_POLICY_CHANGED,
      payload: computePolicyAuditPayload } });
  }
}

export function buildComputePolicyAuditPayload(params: {
  currentCompute: RepresentativeSetupSnapshot["compute"];
  nextCompute: RepresentativeSetupSnapshot["compute"];
  changedBy: string;
}): ComputePolicyAuditPayload | null {
  const changedFields = [
    params.currentCompute.enabled !== params.nextCompute.enabled
      ? "compute.enabled"
      : null,
    params.currentCompute.defaultPolicyMode !== params.nextCompute.defaultPolicyMode
      ? "compute.defaultPolicyMode"
      : null,
    params.currentCompute.baseImage !== params.nextCompute.baseImage
      ? "compute.baseImage"
      : null,
    params.currentCompute.maxSessionMinutes !== params.nextCompute.maxSessionMinutes
      ? "compute.maxSessionMinutes"
      : null,
    params.currentCompute.autoApproveTokenLimit !==
      params.nextCompute.autoApproveTokenLimit
      ? "compute.autoApproveTokenLimit"
      : null,
    params.currentCompute.artifactRetentionDays !==
      params.nextCompute.artifactRetentionDays
      ? "compute.artifactRetentionDays"
      : null,
    params.currentCompute.networkMode !== params.nextCompute.networkMode
      ? "compute.networkMode"
      : null,
    !haveSameStringSet(
      params.currentCompute.networkAllowlist,
      params.nextCompute.networkAllowlist,
    )
      ? "compute.networkAllowlist"
      : null,
    params.currentCompute.filesystemMode !== params.nextCompute.filesystemMode
      ? "compute.filesystemMode"
      : null,
    ...(
      Object.keys(params.currentCompute.capabilityModes) as Array<
        keyof RepresentativeSetupSnapshot["compute"]["capabilityModes"]
      >
    ).map((capability) =>
      params.currentCompute.capabilityModes[capability] !==
      params.nextCompute.capabilityModes[capability]
        ? `compute.capabilityModes.${capability}`
        : null,
    ),
  ].filter((field): field is string => Boolean(field));
  if (!changedFields.length) return null;

  return {
    changedBy: params.changedBy,
    changedFields,
    modes: {
      computeEnabled: params.nextCompute.enabled,
      defaultPolicyMode: params.nextCompute.defaultPolicyMode,
      networkMode: params.nextCompute.networkMode,
      filesystemMode: params.nextCompute.filesystemMode,
      capabilityModes: { ...params.nextCompute.capabilityModes },
    },
    values: {
      maxSessionMinutes: params.nextCompute.maxSessionMinutes,
      autoApproveTokenLimit: params.nextCompute.autoApproveTokenLimit,
      artifactRetentionDays: params.nextCompute.artifactRetentionDays,
      networkAllowlistCount: sanitizeNetworkAllowlist(
        params.nextCompute.networkAllowlist,
      ).length,
    },
  };
}

function haveSameStringSet(left: string[], right: string[]): boolean {
  const normalizedLeft = [...new Set(left.map((value) => value.trim().toLowerCase()).filter(Boolean))]
    .sort();
  const normalizedRight = [...new Set(right.map((value) => value.trim().toLowerCase()).filter(Boolean))]
    .sort();
  return normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function liveCompute(representative: Pick<RepresentativeSetupRecord, "computeEnabled" | "computeDefaultPolicyMode"
  | "computeBaseImage" | "computeMaxSessionMinutes" | "computeAutoApproveTokenLimit" | "computeArtifactRetentionDays"
  | "computeNetworkMode" | "computeNetworkAllowlist" | "computeFilesystemMode" | "capabilityProfiles"
>): RepresentativeSetupSnapshot["compute"] {
  return {
    enabled: representative.computeEnabled,
    defaultPolicyMode: mapPolicyDecisionFromDb(
      representative.computeDefaultPolicyMode,
    ),
    baseImage: representative.computeBaseImage,
    maxSessionMinutes: representative.computeMaxSessionMinutes,
    autoApproveTokenLimit: representative.computeAutoApproveTokenLimit,
    artifactRetentionDays: representative.computeArtifactRetentionDays,
    networkMode: mapComputeNetworkModeFromDb(representative.computeNetworkMode),
    networkAllowlist: sanitizeNetworkAllowlist(
      representative.computeNetworkAllowlist,
    ),
    filesystemMode: mapComputeFilesystemModeFromDb(
      representative.computeFilesystemMode,
    ),
    capabilityModes: resolveCapabilityModesFromProfile(
      representative.capabilityProfiles[0],
    ),
  };
}

function serializeSetupDraft(rep: RepresentativeSetupRecord): RepresentativeSetupSnapshot {
  const setup = serializeRepresentativeSetup(rep);
  const channels = rep.id.startsWith("onboarding-") ? setup.knowledgeSettings?.channels : undefined;
  return { ...setup, ...readAccessDraft(rep.workspaceAccessDraft), ...channels };
}

function serializeRepresentativeSetup(
  representative: RepresentativeSetupRecord,
): RepresentativeSetupSnapshot {
  const agentBehavior = readAgentBehavior(representative.agentBehavior);
  return {
    id: representative.id,
    slug: representative.slug,
    avatarUrl: representative.avatarUrl,
    knowledgePackRevision: representative.knowledgePack?.revision ?? 0,
    ...(representative.knowledgePack?.workbenchSettings ? {knowledgeSettings:knowledgeSettingsSchema.parse(representative.knowledgePack.workbenchSettings)} : {}),
    ownerName: representative.owner.accountDisplayName ?? representative.owner.displayName,
    name: representative.displayName,
    tagline: representative.roleSummary,
    tone: representative.tone,
    ...(agentBehavior ? { agentBehavior } : {}),
    languages: parseStringArray(representative.languages, demoRepresentative.languages),
    groupActivation: mapGroupActivationFromDb(representative.groupActivation),
    publicMode: representative.publicMode,
    humanInLoop: representative.humanInLoop,
    accessMode: representative.accessMode,
    handoffAccessMode: representative.handoffAccessMode,
    skills: parseRepresentativeSkills(representative.allowedSkills),
    skillPacks: representative.skillPackLinks.flatMap((link) => {
      const install = link.workspaceInstall;
      const release = install?.releases[0];
      if (
        !install ||
        !release ||
        install.status === WorkspaceSkillInstallStatus.ARCHIVED ||
        (
          install.reviewStatus !== WorkspaceSkillReviewStatus.APPROVED
          && install.status !== WorkspaceSkillInstallStatus.UPDATE_AVAILABLE
        ) ||
        !isWorkspaceSkillReleaseRuntimeTrusted({
          source: link.skillPack.source,
          executesCode: release.executesCode,
          registryTrustEligible: release.registryTrustEligible,
          signatureStatus: release.signatureStatus,
        })
      ) {
        return [];
      }

      const content = release.contentDigest ? verifyWorkspaceClawHubTextContent(release) : null;
      if (release.contentDigest && !content) return [];
      const parsed = skillPackSchema.safeParse({
        id: link.skillPack.id,
        slug: link.skillPack.slug,
        displayName: release.displayName,
        source: link.skillPack.source.toLowerCase(),
        summary: release.summary,
        version: release.version,
        ...(release.sourceUrl ? { sourceUrl: release.sourceUrl } : {}),
        ...(release.ownerHandle ? { ownerHandle: release.ownerHandle } : {}),
        ...(release.verificationTier
          ? { verificationTier: release.verificationTier }
          : {}),
        capabilityTags: parseStringArray(release.capabilityTags, []),
        executesCode: release.executesCode,
        ...(content
          ? { releaseId: release.id, contentDigest: content.contentDigest }
          : link.skillPack.source === SkillPackSource.CLAWHUB ? {} : resolveVerifiedSkillInstructions(release)),
        enabled: true,
        installStatus: "installed",
      });
      return parsed.success ? [parsed.data] : [];
    }),
    knowledgePack: {
      identitySummary:
        representative.knowledgePack?.identitySummary ?? "",
      faq: parseKnowledgeDocuments(representative.knowledgePack?.faq, []),
      materials: parseKnowledgeDocuments(
        representative.knowledgePack?.materials,
        [],
      ),
      policies: parseKnowledgeDocuments(
        representative.knowledgePack?.policies,
        [],
      ),
    },
    contract: {
      freeReplyLimit: representative.freeReplyLimit,
      handoffWindowHours: representative.handoffWindowHours,
    },
    handoffPrompt: normalizeRepresentativeHandoffPrompt(
      representative.handoffPrompt || "需要人工协助时，请说明你的需求。",
    ),
    compute: liveCompute(representative),
  };
}

export function resolveVerifiedSkillInstructions(release: {
  instructions?: string | null;
  instructionsSha256?: string | null;
  resources?: Prisma.JsonValue | null;
}) {
  if (!release.instructions || !release.instructionsSha256) return {};
  const digest = createHash("sha256").update(release.instructions).digest("hex");
  if (digest !== release.instructionsSha256) return {};
  return {
    instructions: release.instructions,
    instructionsSha256: release.instructionsSha256,
    resources: parseStringArray(release.resources ?? [], []),
  };
}

function publishedDisplayName(value: unknown) {
  return readSnapshotString(asJsonRecord(asJsonRecord(value)?.identity)?.displayName);
}

export function applyRepresentativeVersionSnapshot(
  current: RepresentativeSetupSnapshot,
  value: unknown,
  permittedClawHubReleases: ReadonlySet<string> = new Set(),
): RepresentativeSetupSnapshot {
  const snapshot = asJsonRecord(value);
  const { agentBehavior: _draftBehavior, knowledgeSettings: _draftKnowledgeSettings, ...currentWithoutBehavior } = current;
  const name = publishedDisplayName(snapshot);
  if (!snapshot || !name) throw new Error("representative_version_invalid");

  const identity = asJsonRecord(snapshot.identity);
  const conversation = asJsonRecord(snapshot.conversation);
  const governance = asJsonRecord(snapshot.governance);
  const knowledge = asJsonRecord(snapshot.knowledge);
  const matching = asJsonRecord(snapshot.skillMatchingRules);
  const parsedContract = conversationContractSchema.safeParse(conversation);
  const parsedGroupActivation = groupActivationSchema.safeParse(snapshot.groupActivation);
  const currentlyAllowedSkills = new Set(current.skills);
  const parsedSkills = Array.isArray(governance?.allowedSkills)
    ? governance.allowedSkills
        .map((skill) => representativeSkillSchema.safeParse(skill))
        .filter(
          (skill): skill is {
            success: true;
            data: RepresentativeSetupSnapshot["skills"][number];
          } => skill.success,
        )
        .map((skill) => skill.data)
        .filter((skill) => currentlyAllowedSkills.has(skill))
    : [];
  const currentlyAvailableSkillPacks = new Map(
    current.skillPacks.map((pack) => [buildSkillPackAvailabilityKey(pack), pack]),
  );
  const parsedSkillPacks = Array.isArray(snapshot.skills)
    ? snapshot.skills.flatMap((skill) => {
        const parsed = skillPackSchema.safeParse(skill);
        if (!parsed.success || !parsed.data.enabled) {
          return [];
        }
        if (parsed.data.source === "clawhub" && (parsed.data.releaseId || parsed.data.contentDigest)) {
          const { releaseId, contentDigest, instructions, instructionsSha256, resources, ...skill } = parsed.data;
          if (
            !releaseId || !contentDigest || skill.executesCode
            || !permittedClawHubReleases.has(skillReleasePinKey(releaseId, contentDigest))
          ) {
            return [];
          }
          return [{ ...skill, releaseId, contentDigest }];
        }
        const available = currentlyAvailableSkillPacks.get(
          buildSkillPackAvailabilityKey(parsed.data),
        );
        if (!available || (parsed.data.executesCode && !available.executesCode)) {
          return [];
        }
        if (parsed.data.source === "clawhub") {
          const { instructions, instructionsSha256, resources, ...metadata } = parsed.data;
          return [metadata];
        }
        return [parsed.data];
      })
    : [];
  const effectiveCompute = resolvePublishedComputeCeiling(current.compute, snapshot.compute);
  if (snapshot.agentBehavior === null) throw new Error("representative_agent_behavior_invalid");
  const publishedBehavior = readAgentBehavior(snapshot.agentBehavior);
  const publishedSettings = knowledgeSettingsSchema.safeParse(snapshot.knowledgeSettings);

  return {
    ...currentWithoutBehavior,
    ...(publishedSettings.success ? { knowledgeSettings: publishedSettings.data } : {}),
    ownerName: readSnapshotString(identity?.ownerName) ?? current.ownerName,
    avatarUrl: readSnapshotString(identity?.avatarUrl) ?? null,
    ...(matching && typeof matching.version === "number" && typeof matching.digest === "string"
      ? { skillMatchingRules: { version: matching.version, digest: matching.digest } } : {}),
    ...(publishedBehavior ? { agentBehavior: publishedBehavior } : {}),
    name,
    tagline: readSnapshotString(identity?.roleSummary) ?? "",
    tone: readSnapshotString(identity?.tone) ?? "",
    languages: parseStringArray(identity?.languages as Prisma.JsonValue, []),
    groupActivation: parsedGroupActivation.success
      ? parsedGroupActivation.data
      : "mention_only",
    publicMode:
      typeof snapshot.publicMode === "boolean" ? snapshot.publicMode : current.publicMode,
    // Commerce controls are live owner settings. They intentionally are not
    // pinned to the published content version.
    humanInLoop: current.humanInLoop,
    handoffAccessMode: current.handoffAccessMode,
    skills: Array.isArray(governance?.allowedSkills) ? parsedSkills : [],
    skillPacks: parsedSkillPacks,
    // Null was the published representation for a representative with no
    // knowledge pack. A later draft must not populate that historical version.
    knowledgePack: {
      identitySummary: readSnapshotString(knowledge?.identitySummary) ?? "",
      faq: parseKnowledgeDocuments(knowledge?.faq as Prisma.JsonValue, []),
      materials: parseKnowledgeDocuments(knowledge?.materials as Prisma.JsonValue, []),
      policies: parseKnowledgeDocuments(knowledge?.policies as Prisma.JsonValue, []),
    },
    contract: parsedContract.success
      ? {
          ...parsedContract.data,
          freeReplyLimit: current.contract.freeReplyLimit,
        }
      : current.contract,
    handoffPrompt: normalizeRepresentativeHandoffPrompt(
      readSnapshotString(conversation?.handoffPrompt) ?? "",
    ),
    compute: effectiveCompute,
  };
}

function skillReleasePinKey(releaseId: string, contentDigest: string): string {
  return JSON.stringify([releaseId, contentDigest]);
}

function buildSkillPackAvailabilityKey(
  pack: RepresentativeSetupSnapshot["skillPacks"][number],
): string {
  return [
    pack.id,
    pack.source,
    pack.slug,
    pack.version?.trim() || "",
  ].join("\u0000");
}

// A history switch can narrow the live ceiling. Only a reviewed release
// may increase it. Compare normalized settings so allowlist order is irrelevant.
export function canRestoreComputeCeiling(active: unknown, target: unknown) {
  const candidate = computeSetupSchema.safeParse(target);
  if (!candidate.success) return false;
  if (!candidate.data.enabled) return true;
  const normalize = (c: RepresentativeSetupSnapshot["compute"]) => JSON.stringify({
    ...computeSetupSchema.parse(c), networkAllowlist: [...new Set(c.networkAllowlist)].sort(),
  });
  return normalize(resolvePublishedComputeCeiling(candidate.data, active)) ===
    normalize(resolvePublishedComputeCeiling(candidate.data, candidate.data));
}

export function resolvePublishedComputeCeiling(
  current: RepresentativeSetupSnapshot["compute"],
  publishedValue: unknown,
): RepresentativeSetupSnapshot["compute"] {
  const publishedRecord = asJsonRecord(publishedValue);
  const legacyAutoApproveBudget = publishedRecord?.autoApproveBudgetCents;
  const published = computeSetupSchema.safeParse(
    publishedRecord
      && typeof publishedRecord.autoApproveTokenLimit !== "number"
      && typeof legacyAutoApproveBudget === "number"
      ? {
          ...publishedRecord,
          autoApproveTokenLimit: legacyAutoApproveBudget * 100,
        }
      : publishedValue,
  );
  if (!published.success) {
    return {
      ...cloneComputeSetup(current),
      enabled: false,
      defaultPolicyMode: "deny",
      networkMode: "no_network",
      networkAllowlist: [],
      filesystemMode: "read_only_workspace",
      capabilityModes: {
        exec: "deny",
        read: "deny",
        write: "deny",
        process: "deny",
        browser: "deny",
        mcp: "deny",
      },
    };
  }

  const publishedCompute = published.data;
  const networkMode = resolveRestrictiveNetworkMode(
    current.networkMode,
    publishedCompute.networkMode,
  );
  return {
    enabled:
      current.enabled &&
      publishedCompute.enabled &&
      current.baseImage === publishedCompute.baseImage,
    defaultPolicyMode: resolveRestrictivePolicyDecision(
      current.defaultPolicyMode,
      publishedCompute.defaultPolicyMode,
    ),
    baseImage: publishedCompute.baseImage,
    maxSessionMinutes: Math.min(
      current.maxSessionMinutes,
      publishedCompute.maxSessionMinutes,
    ),
    autoApproveTokenLimit: Math.min(
      current.autoApproveTokenLimit,
      publishedCompute.autoApproveTokenLimit,
    ),
    artifactRetentionDays: Math.min(
      current.artifactRetentionDays,
      publishedCompute.artifactRetentionDays,
    ),
    networkMode,
    networkAllowlist: resolveRestrictiveNetworkAllowlist({
      currentMode: current.networkMode,
      currentAllowlist: current.networkAllowlist,
      publishedMode: publishedCompute.networkMode,
      publishedAllowlist: publishedCompute.networkAllowlist,
      effectiveMode: networkMode,
    }),
    filesystemMode: resolveRestrictiveFilesystemMode(
      current.filesystemMode,
      publishedCompute.filesystemMode,
    ),
    capabilityModes: {
      exec: resolveRestrictivePolicyDecision(
        current.capabilityModes.exec,
        publishedCompute.capabilityModes.exec,
      ),
      read: resolveRestrictivePolicyDecision(
        current.capabilityModes.read,
        publishedCompute.capabilityModes.read,
      ),
      write: resolveRestrictivePolicyDecision(
        current.capabilityModes.write,
        publishedCompute.capabilityModes.write,
      ),
      process: resolveRestrictivePolicyDecision(
        current.capabilityModes.process,
        publishedCompute.capabilityModes.process,
      ),
      browser: resolveRestrictivePolicyDecision(
        current.capabilityModes.browser,
        publishedCompute.capabilityModes.browser,
      ),
      mcp: resolveRestrictivePolicyDecision(
        current.capabilityModes.mcp,
        publishedCompute.capabilityModes.mcp,
      ),
    },
  };
}

function resolveRestrictivePolicyDecision(
  current: "allow" | "ask" | "deny",
  published: "allow" | "ask" | "deny",
): "allow" | "ask" | "deny" {
  const rank = { allow: 0, ask: 1, deny: 2 } as const;
  return rank[current] >= rank[published] ? current : published;
}

function resolveRestrictiveNetworkMode(
  current: RepresentativeSetupSnapshot["compute"]["networkMode"],
  published: RepresentativeSetupSnapshot["compute"]["networkMode"],
): RepresentativeSetupSnapshot["compute"]["networkMode"] {
  if (current === "no_network" || published === "no_network") return "no_network";
  if (current === "allowlist" || published === "allowlist") return "allowlist";
  return "full";
}

function resolveRestrictiveNetworkAllowlist(params: {
  currentMode: RepresentativeSetupSnapshot["compute"]["networkMode"];
  currentAllowlist: string[];
  publishedMode: RepresentativeSetupSnapshot["compute"]["networkMode"];
  publishedAllowlist: string[];
  effectiveMode: RepresentativeSetupSnapshot["compute"]["networkMode"];
}): string[] {
  if (params.effectiveMode !== "allowlist") return [];

  const current = sanitizeNetworkAllowlist(params.currentAllowlist);
  const published = sanitizeNetworkAllowlist(params.publishedAllowlist);
  if (params.currentMode === "full") return published;
  if (params.publishedMode === "full") return current;

  const publishedSet = new Set(published);
  return current.filter((hostname) => publishedSet.has(hostname));
}

function resolveRestrictiveFilesystemMode(
  current: RepresentativeSetupSnapshot["compute"]["filesystemMode"],
  published: RepresentativeSetupSnapshot["compute"]["filesystemMode"],
): RepresentativeSetupSnapshot["compute"]["filesystemMode"] {
  const rank = {
    read_only_workspace: 0,
    workspace_only: 1,
    ephemeral_full: 2,
  } as const;
  return rank[current] <= rank[published] ? current : published;
}

export function resolveRepresentativeRuntimeMcpBindings(
  currentBindings: Array<{
    id: string;
    slug: string;
    displayName?: string;
    description?: string | null;
    serverUrl: string;
    transportKind: string;
    allowedToolNames: unknown;
    defaultToolName: string | null;
    enabled: boolean;
    approvalRequired: boolean;
    estimatedTokensPerCall: number;
    maxRetries: number;
    retryBackoffMs: number;
    configRevision?: number;
    consecutiveFailures?: number;
    lastHealthObservationStartedAt?: Date | null;
    lastFailureAt?: Date | null;
    lastFailureReason?: string | null;
    lastSuccessAt?: Date | null;
    toolDefinitions?: Array<{
      exactToolName: string;
      description?: string | null;
      semanticMetadata?: unknown;
      inputSchema: unknown;
      outputSchema: unknown;
      toolSchemaHash: string;
      bindingDefinitionHash: string;
      bindingRevision: number;
      canonicalizationVersion: string;
      availability?: string;
      observedAt?: Date;
      supersededAt?: Date | null;
    }>;
    representativeSkillPackLink?: {
      id: string;
      enabled: boolean;
      installedVersion: string | null;
      skillPack: {
        id: string;
        source: string;
        slug: string;
      };
      workspaceInstall: {
        status: string;
        reviewStatus: string;
        installedVersion: string | null;
        releases: Array<{
          version: string;
          status: string;
          executesCode: boolean;
          registryTrustEligible: boolean;
          signatureStatus: string;
        }>;
      } | null;
    } | null;
  }>,
  publishedValue: unknown,
): RepresentativeRuntimeMcpBindingGrant[] {
  const snapshot = asJsonRecord(publishedValue);
  if (!snapshot || !Array.isArray(snapshot.mcpBindings)) return [];

  const publishedSkillPins = new Set(
    (Array.isArray(snapshot.skills) ? snapshot.skills : [])
      .flatMap((value) => {
        const pin = parsePublishedSkillDeclarationPin(value);
        return pin ? [buildSkillReleaseIdentityKey(pin)] : [];
      }),
  );
  const currentById = new Map(currentBindings.map((binding) => [binding.id, binding]));
  return snapshot.mcpBindings.flatMap((value) => {
    const published = parsePublishedMcpBindingGrant(value);
    if (!published?.enabled) return [];

    const current = currentById.get(published.id);
    if (
      !current ||
      !current.enabled ||
      current.slug !== published.slug ||
      current.serverUrl !== published.serverUrl ||
      current.transportKind.toLowerCase() !== published.transportKind
    ) {
      return [];
    }
    if (published.skillReleasePin) {
      if (
        !publishedSkillPins.has(
          buildSkillReleaseIdentityKey(published.skillReleasePin),
        ) ||
        !current.representativeSkillPackLink ||
        !isRuntimeAvailableMcpSkillLink(
          current.representativeSkillPackLink,
          published.skillReleasePin,
        )
      ) {
        return [];
      }
    } else if (current.representativeSkillPackLink) {
      // A binding published as direct/unlinked cannot gain workspace-skill
      // authority later through a mutable link.
      return [];
    }

    const currentAllowedToolNames = parseStringArray(
      current.allowedToolNames as Prisma.JsonValue,
      [],
    );
    const allowedToolNames = intersectMcpAllowedToolNames(
      currentAllowedToolNames,
      published.allowedToolNames,
    );
    if (
      currentAllowedToolNames.length &&
      published.allowedToolNames.length &&
      !allowedToolNames.length
    ) {
      return [];
    }
    const defaultToolName = resolveEffectiveMcpDefaultToolName({
      current: current.defaultToolName,
      published: published.defaultToolName,
      allowedToolNames,
    });

    const toolDefinitions = (current.toolDefinitions ?? []).flatMap((definition) => {
      if (
        definition.bindingRevision !== (current.configRevision ?? -1)
        || !allowedToolNames.includes(definition.exactToolName)
        || !asJsonRecord(definition.inputSchema)
        || (
          definition.outputSchema !== null
          && !asJsonRecord(definition.outputSchema)
        )
      ) {
        return [];
      }
      return [{
        exactToolName: definition.exactToolName,
        ...(definition.description !== undefined
          ? { description: definition.description }
          : {}),
        ...(asJsonRecord(definition.semanticMetadata)
          ? { semanticMetadata: asJsonRecord(definition.semanticMetadata) }
          : {}),
        inputSchema: asJsonRecord(definition.inputSchema)!,
        outputSchema: asJsonRecord(definition.outputSchema)
          ? asJsonRecord(definition.outputSchema)
          : null,
        toolSchemaHash: `sha256:${definition.toolSchemaHash}`,
        bindingDefinitionHash: `sha256:${definition.bindingDefinitionHash}`,
        bindingRevision: definition.bindingRevision,
        canonicalizationVersion: definition.canonicalizationVersion,
        ...(definition.observedAt
          ? { observedAt: definition.observedAt.toISOString() }
          : {}),
      }];
    });
    const availability = (
      current.consecutiveFailures !== undefined
      || current.lastHealthObservationStartedAt !== undefined
      || current.lastFailureAt !== undefined
      || current.lastSuccessAt !== undefined
    )
      ? resolveMcpBindingAvailability(current)
      : undefined;
    return [{
      id: published.id,
      slug: published.slug,
      ...(current.displayName ? { displayName: current.displayName } : {}),
      ...(current.description !== undefined
        ? { description: current.description }
        : {}),
      serverUrl: published.serverUrl,
      transportKind: published.transportKind,
      allowedToolNames,
      defaultToolName,
      enabled: true as const,
      approvalRequired: current.approvalRequired || published.approvalRequired,
      estimatedTokensPerCall: Math.max(
        current.estimatedTokensPerCall,
        published.estimatedTokensPerCall,
      ),
      maxRetries: Math.min(current.maxRetries, published.maxRetries),
      retryBackoffMs: Math.max(current.retryBackoffMs, published.retryBackoffMs),
      ...(current.configRevision !== undefined
        ? { configRevision: current.configRevision }
        : {}),
      ...(availability ? { availability } : {}),
      ...(toolDefinitions.length ? { toolDefinitions } : {}),
    }];
  });
}

function resolveMcpBindingAvailability(binding: {
  enabled: boolean;
  consecutiveFailures?: number;
  lastHealthObservationStartedAt?: Date | null;
  lastFailureAt?: Date | null;
  lastFailureReason?: string | null;
  lastSuccessAt?: Date | null;
}) {
  const failed = (binding.consecutiveFailures ?? 0) > 0;
  const checkedAt = latestTrustedObservationDate([
    binding.lastHealthObservationStartedAt,
    failed ? binding.lastFailureAt : binding.lastSuccessAt,
  ]).toISOString();
  if (!binding.enabled) {
    return {
      healthState: "unavailable" as const,
      checkedAt,
      failureCode: "mcp_binding_disabled",
    };
  }
  if (failed) {
    return {
      healthState: "degraded" as const,
      checkedAt,
      failureCode: normalizeMcpAvailabilityFailureCode(binding.lastFailureReason),
    };
  }
  if (!binding.lastSuccessAt) {
    return {
      healthState: "degraded" as const,
      checkedAt,
      failureCode: "mcp_health_unverified",
    };
  }
  return { healthState: "ready" as const, checkedAt };
}

function latestTrustedObservationDate(values: Array<Date | null | undefined>) {
  return values.reduce<Date>((latest, value) =>
    value instanceof Date
      && Number.isFinite(value.getTime())
      && value.getTime() > latest.getTime()
      ? value
      : latest,
  new Date(0));
}

function normalizeMcpAvailabilityFailureCode(value: string | null | undefined) {
  const normalized = value?.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 120);
  return normalized ? `mcp_${normalized}` : "mcp_health_degraded";
}

type PublishedSkillReleasePin = {
  linkId: string;
  skillPackId: string;
  source: string;
  slug: string;
  version: string;
};

function isRuntimeAvailableMcpSkillLink(link: {
  id: string;
  enabled: boolean;
  installedVersion: string | null;
  skillPack: {
    id: string;
    source: string;
    slug: string;
  };
  workspaceInstall: {
    status: string;
    reviewStatus: string;
    installedVersion: string | null;
    releases: Array<{
      version: string;
      status: string;
      executesCode: boolean;
      registryTrustEligible: boolean;
      signatureStatus: string;
    }>;
  } | null;
}, publishedPin: PublishedSkillReleasePin): boolean {
  const install = link.workspaceInstall;
  const release = install?.releases[0];
  return Boolean(
    link.enabled
    && install
    && release
    && link.id === publishedPin.linkId
    && link.installedVersion === publishedPin.version
    && link.skillPack.id === publishedPin.skillPackId
    && link.skillPack.source.toLowerCase() === publishedPin.source
    && link.skillPack.slug === publishedPin.slug
    && install.installedVersion === publishedPin.version
    && release.version === publishedPin.version
    && release.status === WorkspaceSkillReleaseStatus.INSTALLED
    && install.status !== WorkspaceSkillInstallStatus.ARCHIVED
    && (
      install.reviewStatus === WorkspaceSkillReviewStatus.APPROVED
      || install.status === WorkspaceSkillInstallStatus.UPDATE_AVAILABLE
    )
    && isWorkspaceSkillReleaseRuntimeTrusted({
      source: link.skillPack.source,
      executesCode: release.executesCode,
      registryTrustEligible: release.registryTrustEligible,
      signatureStatus: release.signatureStatus,
    }),
  );
}

type PublishedMcpBindingGrant = Omit<
  RepresentativeRuntimeMcpBindingGrant,
  "enabled" | "toolDefinitions"
> & {
  enabled: boolean;
  skillReleasePin: PublishedSkillReleasePin | null;
};

function parsePublishedMcpBindingGrant(
  value: unknown,
): PublishedMcpBindingGrant | null {
  const record = asJsonRecord(value);
  if (!record) return null;

  if (!Object.prototype.hasOwnProperty.call(record, "skillReleasePin")) {
    // Historical MCP grants did not record whether they were direct or linked
    // to a skill release. Treat that missing trust boundary as unavailable.
    return null;
  }
  const skillReleasePin = record.skillReleasePin === null
    ? null
    : parsePublishedSkillReleasePin(record.skillReleasePin);
  if (record.skillReleasePin !== null && !skillReleasePin) return null;

  const transportKind =
    record.transportKind === "streamable_http" || record.transportKind === "sse"
      ? record.transportKind
      : null;
  const allowedToolNames =
    Array.isArray(record.allowedToolNames) &&
    record.allowedToolNames.every(
      (toolName) => typeof toolName === "string" && Boolean(toolName.trim()),
    )
      ? [...new Set(record.allowedToolNames.map((toolName) => toolName.trim()))]
      : null;
  const legacyEstimatedCost = record.estimatedCostCentsPerCall;
  const estimatedTokensPerCall =
    typeof record.estimatedTokensPerCall === "number"
      ? record.estimatedTokensPerCall
      : typeof legacyEstimatedCost === "number"
        ? legacyEstimatedCost * 100
        : undefined;
  if (
    !transportKind ||
    !allowedToolNames ||
    typeof record.id !== "string" ||
    !record.id.trim() ||
    typeof record.slug !== "string" ||
    !record.slug.trim() ||
    typeof record.serverUrl !== "string" ||
    !record.serverUrl.trim() ||
    typeof record.enabled !== "boolean" ||
    typeof record.approvalRequired !== "boolean" ||
    typeof estimatedTokensPerCall !== "number" ||
    !Number.isInteger(estimatedTokensPerCall) ||
    estimatedTokensPerCall < 0 ||
    typeof record.maxRetries !== "number" ||
    !Number.isInteger(record.maxRetries) ||
    record.maxRetries < 0 ||
    typeof record.retryBackoffMs !== "number" ||
    !Number.isInteger(record.retryBackoffMs) ||
    record.retryBackoffMs < 0
  ) {
    return null;
  }

  return {
    id: record.id.trim(),
    slug: record.slug.trim(),
    serverUrl: record.serverUrl.trim(),
    transportKind,
    allowedToolNames,
    defaultToolName:
      typeof record.defaultToolName === "string" && record.defaultToolName.trim()
        ? record.defaultToolName.trim()
        : null,
    enabled: record.enabled,
    approvalRequired: record.approvalRequired,
    estimatedTokensPerCall,
    maxRetries: record.maxRetries,
    retryBackoffMs: record.retryBackoffMs,
    skillReleasePin,
  };
}

function parsePublishedSkillReleasePin(value: unknown): PublishedSkillReleasePin | null {
  const record = asJsonRecord(value);
  if (!record) return null;

  const linkId = readSnapshotString(record.linkId);
  const skillPackId = readSnapshotString(record.skillPackId);
  const source = readSnapshotString(record.source)?.toLowerCase();
  const slug = readSnapshotString(record.slug);
  const version = readSnapshotString(record.version);
  if (!linkId || !skillPackId || !source || !slug || !version) return null;

  return { linkId, skillPackId, source, slug, version };
}

function parsePublishedSkillDeclarationPin(
  value: unknown,
): Omit<PublishedSkillReleasePin, "linkId"> | null {
  const parsed = skillPackSchema.safeParse(value);
  const version = parsed.success ? parsed.data.version?.trim() : null;
  if (!parsed.success || !version) return null;

  return {
    skillPackId: parsed.data.id,
    source: parsed.data.source,
    slug: parsed.data.slug,
    version,
  };
}

function buildSkillReleaseIdentityKey(
  pin: Omit<PublishedSkillReleasePin, "linkId">,
): string {
  return [
    pin.skillPackId,
    pin.source.toLowerCase(),
    pin.slug,
    pin.version,
  ].join("\u0000");
}

function intersectMcpAllowedToolNames(current: string[], published: string[]): string[] {
  const normalizedCurrent = [...new Set(current.map((value) => value.trim()).filter(Boolean))];
  const normalizedPublished = [...new Set(published.map((value) => value.trim()).filter(Boolean))];
  if (!normalizedCurrent.length) return normalizedPublished;
  if (!normalizedPublished.length) return normalizedCurrent;

  const publishedSet = new Set(normalizedPublished);
  return normalizedCurrent.filter((toolName) => publishedSet.has(toolName));
}

function resolveEffectiveMcpDefaultToolName(params: {
  current: string | null;
  published: string | null;
  allowedToolNames: string[];
}): string | null {
  const candidates = [params.current, params.published]
    .map((value) => value?.trim() || null)
    .filter((value): value is string => Boolean(value));
  if (!params.allowedToolNames.length) return candidates[0] ?? null;
  return candidates.find((value) => params.allowedToolNames.includes(value))
    ?? params.allowedToolNames[0]
    ?? null;
}

function asJsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readSnapshotString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getOrCreateDemoFallbackSetupSnapshot(): RepresentativeSetupSnapshot {
  if (!demoFallbackSetupSnapshot) {
    demoFallbackSetupSnapshot = {
      id: demoRepresentative.id,
      slug: demoRepresentative.slug,
      knowledgePackRevision: 0,
      ownerName: demoRepresentative.ownerName,
      name: demoRepresentative.name,
      tagline: demoRepresentative.tagline,
      tone: demoRepresentative.tone,
      languages: [...demoRepresentative.languages],
      groupActivation: demoRepresentative.groupActivation,
      publicMode: true,
      humanInLoop: true,
      handoffAccessMode: "FREE",
      skills: [...demoRepresentative.skills],
      skillPacks: demoRepresentative.skillPacks
        .filter((pack) => pack.enabled && !pack.executesCode)
        .map((pack) => ({ ...pack, capabilityTags: [...pack.capabilityTags] })),
      knowledgePack: {
        identitySummary: demoRepresentative.knowledgePack.identitySummary,
        faq: demoRepresentative.knowledgePack.faq.map((item) => ({ ...item })),
        materials: demoRepresentative.knowledgePack.materials.map((item) => ({ ...item })),
        policies: demoRepresentative.knowledgePack.policies.map((item) => ({ ...item })),
      },
      contract: {
        freeReplyLimit: demoRepresentative.contract.freeReplyLimit,
        handoffWindowHours: demoRepresentative.contract.handoffWindowHours,
      },
      handoffPrompt: demoRepresentative.handoffPrompt,
      compute: cloneComputeSetup(defaultComputeSetup),
    };
  }

  return demoFallbackSetupSnapshot;
}

function updateDemoFallbackRepresentativeSetup(
  input: RepresentativeSetupUpdateInput,
): RepresentativeSetupSnapshot {
  const snapshot = getOrCreateDemoFallbackSetupSnapshot();
  if (snapshot.knowledgePackRevision !== input.knowledgePackRevision) {
    throw new RepresentativeSetupConflictError();
  }

  snapshot.knowledgePackRevision += 1;
  snapshot.ownerName = input.ownerName;
  snapshot.name = input.name;
  snapshot.tagline = input.tagline;
  snapshot.tone = input.tone;
  if (input.agentBehavior !== undefined) snapshot.agentBehavior = { ...input.agentBehavior };
  snapshot.languages = [...input.languages];
  snapshot.groupActivation = input.groupActivation;
  snapshot.publicMode = input.publicMode;
  snapshot.contract = {
    // Match the database-backed setup path: commerce-owned fields remain
    // unchanged when an unrelated legacy setup section is saved.
    freeReplyLimit: snapshot.contract.freeReplyLimit,
    handoffWindowHours: input.contract.handoffWindowHours,
  };
  snapshot.handoffPrompt = input.handoffPrompt;
  snapshot.knowledgePack = {
    identitySummary: input.knowledgePack.identitySummary,
    faq: normalizeKnowledgeDocuments(input.knowledgePack.faq, "faq"),
    materials: normalizeKnowledgeDocuments(input.knowledgePack.materials, "materials"),
    policies: normalizeKnowledgeDocuments(input.knowledgePack.policies, "policies"),
  };
  snapshot.compute = {
    ...input.compute,
    capabilityModes: { ...input.compute.capabilityModes },
  };

  return cloneRepresentativeSetupSnapshot(snapshot);
}

function cloneRepresentativeSetupSnapshot(
  snapshot: RepresentativeSetupSnapshot,
): RepresentativeSetupSnapshot {
  return {
    ...snapshot,
    ...(snapshot.agentBehavior ? { agentBehavior: { ...snapshot.agentBehavior } } : {}),
    languages: [...snapshot.languages],
    skills: [...snapshot.skills],
    skillPacks: snapshot.skillPacks.map((pack) => ({
      ...pack,
      capabilityTags: [...pack.capabilityTags],
    })),
    knowledgePack: {
      identitySummary: snapshot.knowledgePack.identitySummary,
      faq: snapshot.knowledgePack.faq.map((item) => ({ ...item })),
      materials: snapshot.knowledgePack.materials.map((item) => ({ ...item })),
      policies: snapshot.knowledgePack.policies.map((item) => ({ ...item })),
    },
    contract: {
      freeReplyLimit: snapshot.contract.freeReplyLimit,
      handoffWindowHours: snapshot.contract.handoffWindowHours,
    },
    compute: cloneComputeSetup(snapshot.compute),
  };
}

function normalizeKnowledgeDocuments(
  documents: Array<z.infer<typeof editableKnowledgeDocumentSchema>>,
  prefix: string,
): KnowledgeDocument[] {
  return documents.map((document, index) => ({
    id: document.id?.trim() || `${prefix}_${index + 1}`,
    title: document.title.trim(),
    kind: document.kind,
    summary: document.summary.trim(),
    ...(document.url ? { url: document.url } : {}),
  }));
}

function buildRepresentativeTemplate(params: {
  ownerName: string;
  representativeName: string;
  tagline?: string;
}): Omit<RepresentativeSetupSnapshot, "id" | "slug" | "knowledgePackRevision"> {
  const safeOwnerName = params.ownerName.trim();
  const safeRepresentativeName = params.representativeName.trim();
  const tagline =
    params.tagline?.trim() ||
    `替 ${safeOwnerName} 接住网页上的公开咨询，先回答常见问题，再把高价值请求整理给真人。`;

  return {
    ownerName: safeOwnerName,
    name: safeRepresentativeName,
    tagline,
    tone: demoRepresentative.tone,
    languages: [...demoRepresentative.languages],
    groupActivation: demoRepresentative.groupActivation,
    publicMode: false,
    humanInLoop: true,
    handoffAccessMode: "FREE",
    skills: [...demoRepresentative.skills],
    skillPacks: platformDefaultSkills
      .map((pack) => ({ ...pack, capabilityTags: [...pack.capabilityTags] })),
    knowledgePack: {
      identitySummary: `${safeOwnerName} 的公开业务代表，适合先处理 FAQ、合作意向、报价请求和预约入口。你可以继续在 dashboard 里补充更具体的公开材料。`,
      faq: [],
      materials: [],
      policies: [],
    },
    contract: {
      freeReplyLimit: demoRepresentative.contract.freeReplyLimit,
      handoffWindowHours: demoRepresentative.contract.handoffWindowHours,
    },
    handoffPrompt: `${safeOwnerName} 的真人评估入口已经开启。请简要描述你的需求；真人接手后会再确认联系人、预算和时间等必要信息。`,
    compute: cloneComputeSetup(defaultComputeSetup),
  };
}

function cloneComputeSetup(
  compute: RepresentativeSetupSnapshot["compute"],
): RepresentativeSetupSnapshot["compute"] {
  return {
    ...compute,
    networkAllowlist: [...compute.networkAllowlist],
    capabilityModes: { ...compute.capabilityModes },
  };
}

async function upsertDefaultCapabilityPolicyProfile(
  tx: Prisma.TransactionClient,
  representativeId: string,
  compute: RepresentativeSetupSnapshot["compute"],
) {
  const existingProfile = await tx.capabilityPolicyProfile.findFirst({
    where: {
      representativeId,
      isDefault: true,
    },
    select: {
      id: true,
    },
  });

  const profileId = existingProfile?.id ?? `cap_profile_${representativeId}`;
  const profile = existingProfile
    ? await tx.capabilityPolicyProfile.update({
        where: { id: profileId },
        data: {
          name: "Default Compute Guardrail",
          isDefault: true,
          enabled: true,
          isManaged: false,
          managedScope: "REPRESENTATIVE_DEFAULT",
          managedSource: null,
          precedence: 0,
          defaultDecision: mapPolicyDecisionToDb(compute.defaultPolicyMode),
          maxSessionMinutes: compute.maxSessionMinutes,
          maxParallelSessions: 1,
          maxCommandSeconds: 30,
          artifactRetentionDays: compute.artifactRetentionDays,
          networkMode: mapComputeNetworkModeToDb(compute.networkMode),
          networkAllowlist: sanitizeNetworkAllowlist(compute.networkAllowlist),
          filesystemMode: mapComputeFilesystemModeToDb(compute.filesystemMode),
        },
      })
    : await tx.capabilityPolicyProfile.create({
        data: {
          id: profileId,
          representativeId,
          name: "Default Compute Guardrail",
          isDefault: true,
          enabled: true,
          isManaged: false,
          managedScope: "REPRESENTATIVE_DEFAULT",
          precedence: 0,
          defaultDecision: mapPolicyDecisionToDb(compute.defaultPolicyMode),
          maxSessionMinutes: compute.maxSessionMinutes,
          maxParallelSessions: 1,
          maxCommandSeconds: 30,
          artifactRetentionDays: compute.artifactRetentionDays,
          networkMode: mapComputeNetworkModeToDb(compute.networkMode),
          networkAllowlist: sanitizeNetworkAllowlist(compute.networkAllowlist),
          filesystemMode: mapComputeFilesystemModeToDb(compute.filesystemMode),
        },
      });

  await tx.capabilityPolicyRule.deleteMany({
    where: {
      profileId: profile.id,
    },
  });

  await tx.capabilityPolicyRule.createMany({
    data: buildOwnerCapabilityPolicyRules(profile.id, compute.capabilityModes),
  });
}

function buildOwnerCapabilityPolicyRules(
  profileId: string,
  modes: RepresentativeSetupSnapshot["compute"]["capabilityModes"],
): Prisma.CapabilityPolicyRuleCreateManyInput[] {
  const specifications: Array<{
    key: keyof typeof modes;
    capability: Prisma.CapabilityPolicyRuleCreateManyInput["capability"];
    commandPattern?: string;
    pathPattern?: string;
    domainPattern?: string;
    resourceScopeCondition?: Prisma.CapabilityPolicyRuleCreateManyInput["resourceScopeCondition"];
  }> = [
    { key: "exec", capability: "EXEC", commandPattern: ".*" },
    { key: "read", capability: "READ", pathPattern: "^/workspace(?:/|$)", resourceScopeCondition: "WORKSPACE" },
    { key: "write", capability: "WRITE", pathPattern: "^/workspace(?:/|$)", resourceScopeCondition: "WORKSPACE" },
    { key: "process", capability: "PROCESS", resourceScopeCondition: "WORKSPACE" },
    { key: "browser", capability: "BROWSER", domainPattern: ".*", resourceScopeCondition: "BROWSER_LANE" },
    { key: "mcp", capability: "MCP", resourceScopeCondition: "REMOTE_MCP" },
  ];

  return specifications.map((specification, index) => {
    const mode = modes[specification.key];
    return {
      id: `${profileId}_${specification.key}_owner_mode`,
      profileId,
      capability: specification.capability,
      decision: mapPolicyDecisionToDb(mode),
      ...(specification.commandPattern ? { commandPattern: specification.commandPattern } : {}),
      ...(specification.pathPattern ? { pathPattern: specification.pathPattern } : {}),
      ...(specification.domainPattern ? { domainPattern: specification.domainPattern } : {}),
      ...(specification.resourceScopeCondition
        ? { resourceScopeCondition: specification.resourceScopeCondition }
        : {}),
      priority: 120 - index,
      requiresPaidPlan: false,
      requiresHumanApproval: mode === "ask",
    };
  });
}

function resolveCapabilityModesFromProfile(
  profile: RepresentativeSetupRecord["capabilityProfiles"][number] | undefined,
): RepresentativeSetupSnapshot["compute"]["capabilityModes"] {
  const modes = { ...defaultComputeSetup.capabilityModes };
  if (!profile) return modes;

  for (const capability of Object.keys(modes) as Array<keyof typeof modes>) {
    const rule = profile.rules.find((candidate) =>
      candidate.id.endsWith(`_${capability}_owner_mode`),
    );
    if (rule) modes[capability] = mapPolicyDecisionFromDb(rule.decision);
  }
  return modes;
}

async function upsertManagedCapabilityPolicyProfile(
  tx: Prisma.TransactionClient,
  representativeId: string,
) {
  const profileId = `cap_profile_managed_${representativeId}`;
  const profile = await tx.capabilityPolicyProfile.upsert({
    where: { id: profileId },
    update: {
      name: "Delegate Managed Guardrail",
      isDefault: false,
      enabled: true,
      isManaged: true,
      managedScope: "DELEGATE_MANAGED",
      managedSource: "delegate-default",
      editableByOwner: false,
      ownerId: null,
      contactTrustTierCondition: null,
      precedence: 100,
      defaultDecision: "ASK",
      maxSessionMinutes: 15,
      maxParallelSessions: 1,
      maxCommandSeconds: 30,
      artifactRetentionDays: 14,
      networkMode: ComputeNetworkMode.NO_NETWORK,
      networkAllowlist: [],
      filesystemMode: ComputeFilesystemMode.WORKSPACE_ONLY,
    },
    create: {
      id: profileId,
      representativeId,
      name: "Delegate Managed Guardrail",
      isDefault: false,
      enabled: true,
      isManaged: true,
      managedScope: "DELEGATE_MANAGED",
      managedSource: "delegate-default",
      editableByOwner: false,
      precedence: 100,
      defaultDecision: "ASK",
      maxSessionMinutes: 15,
      maxParallelSessions: 1,
      maxCommandSeconds: 30,
      artifactRetentionDays: 14,
      networkMode: ComputeNetworkMode.NO_NETWORK,
      networkAllowlist: [],
      filesystemMode: ComputeFilesystemMode.WORKSPACE_ONLY,
    },
  });

  await tx.capabilityPolicyRule.deleteMany({
    where: {
      profileId: profile.id,
    },
  });

  await tx.capabilityPolicyRule.createMany({
    data: [
      {
        id: `${profile.id}_process_paid`,
        profileId: profile.id,
        capability: "PROCESS",
        decision: "ASK",
        resourceScopeCondition: "WORKSPACE",
        requiredPlanTier: null,
        priority: 210,
        requiresPaidPlan: false,
        requiresHumanApproval: true,
      },
      {
        id: `${profile.id}_mcp_paid`,
        profileId: profile.id,
        capability: "MCP",
        decision: "ASK",
        resourceScopeCondition: "REMOTE_MCP",
        priority: 208,
        requiresPaidPlan: false,
        requiresHumanApproval: true,
      },
      {
        id: `${profile.id}_write_secret_paths`,
        profileId: profile.id,
        capability: "WRITE",
        decision: "DENY",
        pathPattern: "^/workspace(?:/.*)?/(?:\\.env(?:\\..*)?|.*\\.pem|.*\\.key)$",
        resourceScopeCondition: "WORKSPACE",
        priority: 205,
        requiresPaidPlan: false,
        requiresHumanApproval: false,
      },
    ],
  });
}

async function upsertOwnerManagedCapabilityProfiles(
  tx: Prisma.TransactionClient,
  ownerId: string,
) {
  const baselineProfileId = `cap_profile_owner_baseline_${ownerId}`;
  const trustedProfileId = `cap_profile_owner_trusted_${ownerId}`;

  const baselineProfile = { id: baselineProfileId };
  const baselineCreated = await tx.capabilityPolicyProfile.createMany({
    skipDuplicates: true,
    data: {
      id: baselineProfileId,
      ownerId,
      representativeId: null,
      name: "Owner Managed Baseline",
      isDefault: false,
      enabled: true,
      isManaged: true,
      managedScope: "OWNER_MANAGED",
      managedSource: "owner-managed",
      editableByOwner: true,
      precedence: 80,
      defaultDecision: "ASK",
      maxSessionMinutes: 15,
      maxParallelSessions: 1,
      maxCommandSeconds: 30,
      artifactRetentionDays: 14,
      networkMode: ComputeNetworkMode.NO_NETWORK,
      networkAllowlist: [],
      filesystemMode: ComputeFilesystemMode.WORKSPACE_ONLY,
    }
  });

  const trustedProfile = { id: trustedProfileId };
  const trustedCreated = await tx.capabilityPolicyProfile.createMany({
    skipDuplicates: true,
    data: {
      id: trustedProfileId,
      ownerId,
      representativeId: null,
      name: "Trusted Customer Overlay",
      isDefault: false,
      enabled: true,
      isManaged: true,
      managedScope: "CUSTOMER_TRUST_TIER",
      managedSource: "owner-managed",
      editableByOwner: true,
      contactTrustTierCondition: "verified",
      precedence: 90,
      defaultDecision: "ASK",
      maxSessionMinutes: 15,
      maxParallelSessions: 1,
      maxCommandSeconds: 30,
      artifactRetentionDays: 14,
      networkMode: ComputeNetworkMode.NO_NETWORK,
      networkAllowlist: [],
      filesystemMode: ComputeFilesystemMode.WORKSPACE_ONLY,
    }
  });

  // Setup saves must not reset owner-configured overlays. Only initialize
  // profiles actually inserted by this transaction (also safe for concurrent creation).
  const createdProfileIds = new Set([
    ...(baselineCreated.count ? [baselineProfile.id] : []),
    ...(trustedCreated.count ? [trustedProfile.id] : []),
  ]);
  if (!createdProfileIds.size) return;

  await tx.capabilityPolicyRule.createMany({
    data: ([
      {
        id: `${baselineProfile.id}_browser_baseline`,
        profileId: baselineProfile.id,
        capability: "BROWSER",
        decision: "ASK",
        resourceScopeCondition: "BROWSER_LANE",
        channelCondition: Channel.PRIVATE_CHAT,
        requiredPlanTier: null,
        priority: 160,
        requiresPaidPlan: false,
        requiresHumanApproval: true,
      },
      {
        id: `${baselineProfile.id}_mcp_baseline`,
        profileId: baselineProfile.id,
        capability: "MCP",
        decision: "ASK",
        resourceScopeCondition: "REMOTE_MCP",
        channelCondition: Channel.PRIVATE_CHAT,
        priority: 155,
        requiresPaidPlan: false,
        requiresHumanApproval: true,
      },
      {
        id: `${trustedProfile.id}_browser_trusted`,
        profileId: trustedProfile.id,
        capability: "BROWSER",
        decision: "ASK",
        resourceScopeCondition: "BROWSER_LANE",
        channelCondition: Channel.PRIVATE_CHAT,
        requiredPlanTier: null,
        priority: 170,
        requiresPaidPlan: false,
        requiresHumanApproval: true,
      },
      {
        id: `${trustedProfile.id}_mcp_trusted`,
        profileId: trustedProfile.id,
        capability: "MCP",
        decision: "ALLOW",
        resourceScopeCondition: "REMOTE_MCP",
        channelCondition: Channel.PRIVATE_CHAT,
        priority: 165,
        requiresPaidPlan: false,
        requiresHumanApproval: false,
      },
    ] satisfies Prisma.CapabilityPolicyRuleCreateManyInput[]).filter(rule => createdProfileIds.has(rule.profileId)),
  });
}

function buildDemoDirectoryItem(): RepresentativeDirectoryItem {
  return {
    id: demoRepresentative.id,
    slug: demoRepresentative.slug,
    ownerName: demoRepresentative.ownerName,
    name: demoRepresentative.name,
    tagline: demoRepresentative.tagline,
    updatedAt: new Date(0).toISOString(),
    lifecycleState: "published",
    activeVersion: 1,
  };
}

async function reserveRepresentativeSlug(
  tx: Prisma.TransactionClient,
  preferredSlug: string,
): Promise<string> {
  const base = slugify(preferredSlug);

  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = suffix === 0 ? base : `${base}-${suffix + 1}`;
    const existing = await tx.representative.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });

    if (!existing) {
      return candidate;
    }
  }

  throw new Error("Could not reserve a unique representative slug.");
}

function slugify(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return normalized || "founder-representative";
}

function parseKnowledgeDocuments(
  value: Prisma.JsonValue | null | undefined,
  fallback: KnowledgeDocument[],
): KnowledgeDocument[] {
  if (!Array.isArray(value)) {
    return fallback.map((item) => ({ ...item }));
  }

  const parsed = value
    .map((entry) => knowledgeDocumentSchema.safeParse(entry))
    .filter((entry): entry is { success: true; data: KnowledgeDocument } => entry.success)
    .map((entry) => entry.data);

  return parsed;
}

async function findLocalDashboardOwnerId(): Promise<string | undefined> {
  const owner = await prisma.owner.findFirst({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  return owner?.id;
}

function parseRepresentativeSkills(value: Prisma.JsonValue): Representative["skills"] {
  if (!Array.isArray(value)) {
    return [...demoRepresentative.skills];
  }

  const parsed = value
    .map((entry) => representativeSkillSchema.safeParse(entry))
    .filter((entry): entry is { success: true; data: Representative["skills"][number] } => entry.success)
    .map((entry) => entry.data);

  return parsed.length > 0 ? parsed : [...demoRepresentative.skills];
}

function parseStringArray(value: Prisma.JsonValue, fallback: string[]): string[] {
  if (!Array.isArray(value)) {
    return [...fallback];
  }

  const parsed = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return parsed.length > 0 ? parsed : [...fallback];
}

function shouldUseDemoFallback(error: unknown, representativeSlug: string): boolean {
  return representativeSlug === demoRepresentative.slug && isPrismaUnavailableError(error);
}

function shouldUseStaticFallbackMode(representativeSlug: string): boolean {
  return representativeSlug === demoRepresentative.slug && !process.env.DATABASE_URL?.trim();
}

function isPrismaUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.message.includes("Can't reach database server") ||
    error.message.includes("Environment variable not found: DATABASE_URL") ||
    error.message.includes("P1001")
  );
}

function mapGroupActivationToDb(value: DomainGroupActivation): GroupActivation {
  switch (value) {
    case "mention_only":
      return GroupActivation.MENTION_ONLY;
    case "always":
      return GroupActivation.ALWAYS;
    case "reply_or_mention":
    default:
      return GroupActivation.REPLY_OR_MENTION;
  }
}

function mapGroupActivationFromDb(value: GroupActivation): DomainGroupActivation {
  switch (value) {
    case GroupActivation.MENTION_ONLY:
      return "mention_only";
    case GroupActivation.ALWAYS:
      return "always";
    case GroupActivation.REPLY_OR_MENTION:
    default:
      return "reply_or_mention";
  }
}

function mapPolicyDecisionToDb(value: RepresentativeSetupSnapshot["compute"]["defaultPolicyMode"]) {
  return value.toUpperCase() as PolicyDecision;
}

function mapPolicyDecisionFromDb(value: PolicyDecision) {
  return value.toLowerCase() as RepresentativeSetupSnapshot["compute"]["defaultPolicyMode"];
}

function mapComputeNetworkModeToDb(value: RepresentativeSetupSnapshot["compute"]["networkMode"]) {
  return value.toUpperCase() as ComputeNetworkMode;
}

function mapComputeNetworkModeFromDb(value: ComputeNetworkMode) {
  return value.toLowerCase() as RepresentativeSetupSnapshot["compute"]["networkMode"];
}

function sanitizeNetworkAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const entry of value) {
    if (typeof entry !== "string") {
      continue;
    }

    const candidate = entry.trim().toLowerCase();
    if (!candidate || seen.has(candidate)) {
      continue;
    }

    seen.add(candidate);
    normalized.push(candidate);
  }

  return normalized.slice(0, 50);
}

function mapComputeFilesystemModeToDb(
  value: RepresentativeSetupSnapshot["compute"]["filesystemMode"],
) {
  return value.toUpperCase() as ComputeFilesystemMode;
}

function mapComputeFilesystemModeFromDb(value: ComputeFilesystemMode) {
  return value.toLowerCase() as RepresentativeSetupSnapshot["compute"]["filesystemMode"];
}

async function reserveNumericRepresentativeSlug(tx: Prisma.TransactionClient): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const slug = String(randomInt(1000000, 10000000));
    if (!await tx.representative.findUnique({ where: { slug }, select: { id: true } })) return slug;
  }
  throw new Error("暂时无法分配代表编号，请重试。");
}
