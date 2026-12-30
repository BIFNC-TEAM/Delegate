import {
  publicProductsFromVersions,
  type PublicServiceCommerceProduct,
} from "./billing-products";
import { prisma } from "./prisma";
import { resolveChannelAvailability } from "./channel-availability";

export type PublicDirectoryCard = {
  slug: string;
  name: string;
  intro: string;
  creator: string;
  avatar: string | null;
  mode: "FREE" | "TRIAL_THEN_CREDITS" | "CREDITS_ONLY";
  freeReplies: number;
  publicQuestions: string[];
  offers: PublicServiceCommerceProduct[];
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function listPublicWorkbenchRepresentatives(): Promise<
  PublicDirectoryCard[]
> {
  const rows = await prisma.representative.findMany({
    where: {
      id: { startsWith: "onboarding-" },
      lifecycleState: "PUBLISHED",
      publicMode: true,
      activeVersionId: { not: null },
    },
    orderBy: { slug: "asc" },
    select: {
      id: true,
      slug: true,
      owner: { select: { displayName: true } },
      accessMode: true,
      tipsEnabled: true,
      freeReplyLimit: true,
      lifecycleState: true,
      publicMode: true,
      activeVersionId: true,
      activeVersion: { select: { representativeId: true, status: true, snapshot: true } },
      channelBindings: {
        where: { kind: "WEB" },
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
      billingProducts: {
        where: { kind: "SERVICE_PACKAGE", status: "ACTIVE" },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        include: {
          priceVersions: {
            where: { status: "ACTIVE", currency: "CNY" },
            orderBy: { version: "desc" },
            take: 1,
          },
        },
      },
    },
  });
  return rows.flatMap((rep) => {
    const snap = rep.activeVersion?.snapshot,
      binding = rep.channelBindings[0];
    if (
      !/^\d{7}$/.test(rep.slug) ||
      rep.activeVersion?.representativeId !== rep.id ||
      rep.activeVersion.status !== "PUBLISHED" ||
      !binding ||
      !record(snap) ||
      snap.publicMode !== true ||
      !record(snap.identity) ||
      typeof snap.identity.displayName !== "string" ||
      !snap.identity.displayName.trim() ||
      typeof snap.identity.roleSummary !== "string"
    )
      return [];
    const available = resolveChannelAvailability({
      channel: "web",
      lifecycleState: rep.lifecycleState,
      activeVersionId: rep.activeVersionId,
      publicMode: rep.publicMode,
      binding: { ...binding, legacyStatus: binding.status },
      overlays: rep.runtimePolicyOverlays.map((o) => ({
        ...o,
        payload: record(o.payload) ? o.payload : {},
      })),
    });
    if (!available.available) return [];
    const featured =
      record(snap.knowledgeSettings) &&
      Array.isArray(snap.knowledgeSettings.featuredFaqIds)
        ? snap.knowledgeSettings.featuredFaqIds
        : [];
    const questions =
      record(snap.knowledge) && Array.isArray(snap.knowledge.faq)
        ? snap.knowledge.faq
        : [];
    return [
      {
        slug: rep.slug,
        name: snap.identity.displayName,
        intro: snap.identity.roleSummary,
        creator: typeof snap.identity.ownerName === "string" ? snap.identity.ownerName : rep.owner.displayName,
        avatar:
          typeof snap.identity.avatarUrl === "string"
            ? snap.identity.avatarUrl
            : null,
        mode: rep.accessMode,
        freeReplies: rep.freeReplyLimit,
        publicQuestions: questions
          .flatMap((q) =>
            record(q) &&
            typeof q.id === "string" &&
            featured.includes(q.id) &&
            typeof q.title === "string"
              ? [q.title]
              : [],
          )
          .slice(0, 3),
        offers: publicProductsFromVersions(
          rep.billingProducts.flatMap((product) =>
            product.priceVersions.map((price) => ({
              ...price,
              billingProduct: product,
            })),
          ),
          rep,
        ).filter(
          (product): product is PublicServiceCommerceProduct =>
            product.kind === "SERVICE_PACKAGE",
        ),
      },
    ];
  });
}
