import { Prisma } from "@prisma/client";
import { emptySkillContextBytes, planSkillDelivery, readOnlySkillPackage, skillDescriptor } from "@delegate/model-runtime/skill-package";
import { readPlatformSystemPrompt, resolveV2Budget } from "@delegate/model-runtime/v2";
import { assertOwnerCanManageSkills } from "./owner-access";
import { prisma } from "./prisma";
import {
  clawHubRevocationKey, clawHubVerdictDeadline, indexClawHubPins, inspectClawHubBatch,
  matchesClawHubPin, readAuthorizedClawHubReleases, type ClawHubPin,
} from "./clawhub-runtime-release";
import { verifyWorkspaceClawHubTextContent } from "./workspace-skill-content";
import { assertBuiltinPublication, assertPublicationTools, verificationFailed } from "./skill-publication-bindings";

type Scope = { representativeId: string; ownerId: string };
type Verified = {
  representativeId: string;
  installId: string;
  contentDigest: string;
  revocationKey: string;
  deadline: number;
};
type Checked = Map<string, Verified>;
export class SkillDeliveryBudgetError extends Error {
  constructor(message: string, readonly source = "AGENTS.md") { super(message); }
}
const budgetExceeded = (source?: string) => new SkillDeliveryBudgetError("Skill delivery exceeds the model budget. Shorten the instructions or required resources.", source);

export function assertSkillDeliveryFits(
  skill: Parameters<typeof skillDescriptor>[0], content: Parameters<typeof readOnlySkillPackage>[0],
  agentsPrompt: string, patch: string, platform = readPlatformSystemPrompt(true).content, budget = resolveV2Budget(),
) {
  const view = readOnlySkillPackage({ ...content, instructions: content.instructions + patch });
  try {
    planSkillDelivery(view, skillDescriptor(skill), true, budget, platform + agentsPrompt);
  } catch (error) {
    if (error instanceof Error && error.message === "budget_exhausted") throw budgetExceeded(skill.slug);
    throw verificationFailed();
  }
}

// A batch may share the same installed package across many representatives.
// Load immutable content once per release. This predicts size only, never grants
// access or replaces the trust and authorization checks at confirmation.
export async function instructionCapacity(tx: Prisma.TransactionClient, ownerId: string, snapshots: readonly unknown[]) {
  const catalog = snapshots.map(indexClawHubPins);
  const ids = new Set(catalog.flatMap(({ pins }) => [...pins.keys()]));
  const rows = ids.size ? await tx.workspaceSkillRelease.findMany({
    where: { id: { in: [...ids] }, install: { ownerId } },
    select: { id: true, contentDigest: true, instructions: true, instructionsSha256: true, textResources: true, contentIndex: true },
  }) : [];
  const packages = new Map(rows.map(row => [row.id, verifyWorkspaceClawHubTextContent(row)]));
  const platform = readPlatformSystemPrompt(true).content;
  const budget = resolveV2Budget();
  return (index: number, prompt: string, patches: ReadonlyMap<string, string>) => {
    const entry = catalog[index];
    if (!entry || entry.incomplete) throw verificationFailed();
    if (emptySkillContextBytes(platform + prompt, budget) > budget.contextBytes) throw budgetExceeded();
    for (const skill of entry.builtin) {
      if (skill.instructions) assertSkillDeliveryFits(skill, { instructions: skill.instructions,
        textResources: [], contentIndex: { required: [], scenes: {} } }, prompt, patches.get(skill.id) ?? "", platform, budget);
    }
    for (const pin of entry.pins.values()) {
      const content = packages.get(pin.releaseId);
      if (!content || content.contentDigest !== pin.contentDigest) throw verificationFailed();
      assertSkillDeliveryFits(pin, content, prompt, patches.get(pin.releaseId) ?? "", platform, budget);
    }
  };
}

async function refresh(scope: Scope, pins: ClawHubPin[], published: boolean): Promise<Checked> {
  const { authorized } = await inspectClawHubBatch({ ...scope, published }, pins, true);
  if (authorized.size !== pins.length) throw verificationFailed();
  const checked: Checked = new Map();
  for (const [id, { release, content }] of authorized) {
    const deadline = clawHubVerdictDeadline(release.registryTrustEvidence);
    if (!deadline || deadline <= Date.now()) throw verificationFailed();
    checked.set(id, {
      representativeId: scope.representativeId, installId: release.installId,
      contentDigest: content.contentDigest, deadline, revocationKey: clawHubRevocationKey(release.registryTrustEvidence),
    });
  }
  return checked;
}

// Preview does not request or consume a registry verdict. The final command
// must still obtain a fresh verdict before entering the write transaction.
export async function checkPublicationCapacity(tx: Prisma.TransactionClient, input: Scope & {
  snapshot: Prisma.InputJsonObject; pinned: boolean; agentsPrompt: string; skillPatches: ReadonlyMap<string, string>;
}) {
  const { pins, builtin, incomplete } = indexClawHubPins(input.snapshot);
  if (incomplete) throw verificationFailed();
  const platform = readPlatformSystemPrompt(true).content;
  const budget = resolveV2Budget();
  if (emptySkillContextBytes(platform + input.agentsPrompt, budget) > budget.contextBytes) throw budgetExceeded();
  await assertBuiltinPublication(tx, input, builtin);
  await assertPublicationTools(tx, input, [...builtin, ...pins.values()]);
  for (const skill of builtin) {
    if (skill.instructions) assertSkillDeliveryFits(skill, { instructions: skill.instructions, textResources: [],
      contentIndex: { required: [], scenes: {} } }, input.agentsPrompt, input.skillPatches.get(skill.id) ?? "", platform, budget);
  }
  if (pins.size) {
    const rows = await readAuthorizedClawHubReleases(tx, { ownerId: input.ownerId,
      representativeId: input.representativeId, published: input.pinned }, [...pins.keys()]);
    for (const pin of pins.values()) {
      const row = rows.get(pin.releaseId);
      if (!row || !matchesClawHubPin(row.release, pin)) throw verificationFailed();
      assertSkillDeliveryFits(pin, row.content, input.agentsPrompt, input.skillPatches.get(pin.releaseId) ?? "", platform, budget);
    }
  }
}

// First publication and changes to bindings use the draft's installed releases.
export async function refreshSkillPublication(slug: string, ownerId?: string): Promise<Checked> {
  if (!ownerId) return new Map();
  const links = await prisma.representativeSkillPack.findMany({
    where: { enabled: true, representative: { slug, ownerId }, skillPack: { source: "CLAWHUB" } },
    select: { representativeId: true, skillPack: { select: { id: true, slug: true } },
      workspaceInstall: { select: {
        releases: { where: { status: "INSTALLED" }, select: { id: true, contentDigest: true, version: true } },
      } } },
  });
  if (!links.length) return new Map();
  const representativeId = links[0]!.representativeId;
  const pins = links.map(link => {
    const release = link.workspaceInstall?.releases[0];
    if (link.representativeId !== representativeId || link.workspaceInstall?.releases.length !== 1
      || !release?.contentDigest) throw verificationFailed();
    return { ...link.skillPack, releaseId: release.id, version: release.version, contentDigest: release.contentDigest };
  });
  return refresh({ representativeId, ownerId }, pins, false);
}

// Restores, knowledge-only publication and same-version changes must not substitute
// the workspace's current install for the exact published combination.
export async function refreshPinnedSkillPublication(input: Scope & { snapshot: unknown }): Promise<Checked> {
  const { pins, incomplete } = indexClawHubPins(input.snapshot);
  if (incomplete) throw verificationFailed();
  return refresh(input, [...pins.values()], true);
}

export async function validateSkillPublication(tx: Prisma.TransactionClient, input: {
  representativeSlug: string; ownerId?: string | undefined; checked: Checked;
  snapshot: Prisma.InputJsonObject; activeVersionId: string | null; representativeId: string;
  pinned?: boolean; agentsPrompt?: string; skillPatches?: ReadonlyMap<string, string>;
}) {
  const { pins, builtin, incomplete } = indexClawHubPins(input.snapshot);
  if (incomplete || pins.size !== input.checked.size) throw verificationFailed();
  const agentsPrompt = input.agentsPrompt ?? "";
  const platform = readPlatformSystemPrompt(true).content;
  const budget = resolveV2Budget();
  if (emptySkillContextBytes(platform + agentsPrompt, budget) > budget.contextBytes) throw budgetExceeded();
  let earliestDeadline = Infinity;
  const assertStillFresh = () => {
    if (Date.now() >= earliestDeadline) throw verificationFailed();
  };
  const tools = input.snapshot.mcpBindings;
  if (!pins.size && !builtin.length && (tools == null || (Array.isArray(tools) && !tools.length))) {
    return assertStillFresh;
  }
  if (!input.ownerId) throw verificationFailed();
  await assertOwnerCanManageSkills(input.ownerId, id => tx.owner.findUnique({
    where: { id }, select: { organizationId: true, organizationMember: { select: {
      organizationId: true, canApproveCompute: true, canManageBilling: true, canManagePolicies: true,
    } } },
  }));
  const rep = await tx.representative.findFirst({
    where: { slug: input.representativeSlug, ownerId: input.ownerId, id: input.representativeId },
    select: { activeVersionId: true },
  });
  if (!rep || rep.activeVersionId !== input.activeVersionId) throw verificationFailed();
  const scope = { ownerId: input.ownerId, representativeId: input.representativeId, pinned: !!input.pinned, snapshot: input.snapshot };
  await assertBuiltinPublication(tx, scope, builtin);
  await assertPublicationTools(tx, scope, [...builtin, ...pins.values()]);
  for (const skill of builtin) {
    const patch = input.skillPatches?.get(skill.id) ?? "";
    if (!skill.instructions) {
      if (patch) throw verificationFailed();
      continue;
    }
    assertSkillDeliveryFits(skill, { instructions: skill.instructions, textResources: [],
      contentIndex: { required: [], scenes: {} } }, agentsPrompt, patch, platform, budget);
  }
  if (!pins.size) return assertStillFresh;
  const ids = [...pins.keys()].sort();
  // Serialize the final trust check with concurrent revocation. A conflict retries
  // the transaction with the original deadlines and invalidation identities.
  await lockSkillReleases(tx, { ownerId: input.ownerId, representativeId: input.representativeId }, ids);
  const rows = await readAuthorizedClawHubReleases(tx, {
    ownerId: input.ownerId, representativeId: input.representativeId, published: !!input.pinned,
  }, ids);
  for (const pin of pins.values()) {
    const checked = input.checked.get(pin.releaseId);
    const row = rows.get(pin.releaseId);
    if (!checked || !row || checked.representativeId !== input.representativeId
      || checked.contentDigest !== pin.contentDigest || checked.installId !== row.release.installId
      || !matchesClawHubPin(row.release, pin)) throw verificationFailed();
    const { release, content } = row;
    const deadline = clawHubVerdictDeadline(release.registryTrustEvidence);
    if (!deadline || clawHubRevocationKey(release.registryTrustEvidence) !== checked.revocationKey) throw verificationFailed();
    earliestDeadline = Math.min(earliestDeadline, deadline, checked.deadline);
    const binding = release.install.representativeBindings[0]!;
    if (!input.pinned || pin.capabilityTags.some(tag => /(?:^mcp(?:-|$)|-mcp$)/iu.test(tag))) {
      if (release.status !== "INSTALLED" || release.install.installedVersion !== pin.version
        || binding.installedVersion !== pin.version) throw verificationFailed();
    }
    assertSkillDeliveryFits(pin, content, agentsPrompt, input.skillPatches?.get(pin.releaseId) ?? "", platform, budget);
  }
  assertStillFresh();
  return assertStillFresh;
}

async function lockSkillReleases(tx: Prisma.TransactionClient, input: Scope, ids: string[]) {
  await tx.$queryRaw`
    SELECT r.id FROM "WorkspaceSkillRelease" r
    JOIN "WorkspaceSkillInstall" i ON i.id = r."installId"
    JOIN "RepresentativeSkillPack" b ON b."workspaceInstallId" = i.id
    WHERE i."ownerId" = ${input.ownerId} AND b."representativeId" = ${input.representativeId}
      AND r.id IN (${Prisma.join(ids)})
    ORDER BY r.id FOR SHARE`;
  await tx.$queryRaw`
    SELECT id FROM "ApprovalRequest" WHERE "workspaceSkillReleaseId" IN (${Prisma.join(ids)})
    ORDER BY id FOR SHARE`;
}

// The menu can be stale. Check only the selected package, without fetching
// registry data or refreshing trust inside the conversation transaction.
export async function authorizedSkillSelection(tx: Prisma.TransactionClient, scope: Scope, pin: ClawHubPin,
  allowRefresh: boolean) {
  const ids = [pin.releaseId];
  await lockSkillReleases(tx, scope, ids);
  const rows = await readAuthorizedClawHubReleases(tx, { ...scope, published: true }, ids);
  const release = rows.get(pin.releaseId)?.release;
  if (!release || !matchesClawHubPin(release, pin)) return false;
  if ((clawHubVerdictDeadline(release.registryTrustEvidence) ?? 0) > Date.now()) return true;
  if (allowRefresh) throw new ExpiredSkillVerdict(scope, pin);
  return false;
}

class ExpiredSkillVerdict extends Error {
  constructor(readonly scope: Scope, readonly pin: ClawHubPin) { super("expired_skill_verdict"); }
}

// Roll back all channel and conversation locks before registry I/O. The
// second transaction must independently authorize the currently selected pin.
export async function withSkillSelectionRefresh<T>(work: (allowRefresh: boolean) => Promise<T>) {
  try {
    return await work(true);
  } catch (error) {
    if (!(error instanceof ExpiredSkillVerdict)) throw error;
    await inspectClawHubBatch({ ...error.scope, published: true }, [error.pin], false);
    return work(false);
  }
}
