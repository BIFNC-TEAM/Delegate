import {
  IdentityAssuranceLevel,
  IdentityLinkProvider,
  OwnerIdentityLinkProvider,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { pathToFileURL } from "node:url";

import {
  DEV_TEST_ACCOUNTS_FIXTURE,
  DEV_TEST_AUTH_ISSUER,
  DEV_TEST_OWNER_ACCOUNTS,
  DEV_TEST_REPRESENTATIVE_SLUG,
  DEV_TEST_VISITOR_ACCOUNTS,
} from "../packages/web-data/src/dev-test-accounts";

const prisma = new PrismaClient();

export async function seedDevTestAccounts(client: PrismaClient = prisma) {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Dev-test accounts require NODE_ENV=development.");
  }
  if (process.env.DELEGATE_TEST_ACCOUNTS_ENABLED?.trim().toLowerCase() !== "true") {
    throw new Error("DELEGATE_TEST_ACCOUNTS_ENABLED=true is required.");
  }

  const now = new Date();
  await client.$transaction(async (tx) => {
    for (const [index, account] of DEV_TEST_OWNER_ACCOUNTS.entries()) {
      const number = String(index + 1).padStart(2, "0");
      const ownerId = `owner_dev_test_${number}`;
      const representativeId = `rep_dev_test_${number}`;

      const existingOwnerLink = await tx.ownerIdentityLink.findUnique({
        where: {
          provider_providerSubject: {
            provider: OwnerIdentityLinkProvider.LOGTO,
            providerSubject: account.subject,
          },
        },
        select: { ownerId: true, metadata: true },
      });
      if (
        existingOwnerLink
        && (
          existingOwnerLink.ownerId !== ownerId
          || !hasFixtureMetadata(existingOwnerLink.metadata, "owner")
        )
      ) {
        throw new Error(`Refusing to rebind existing owner identity ${account.alias}.`);
      }
      const existingRepresentative = await tx.representative.findUnique({
        where: { slug: `dev-test-owner-${number}` },
        select: { id: true, ownerId: true },
      });
      if (
        existingRepresentative
        && (
          existingRepresentative.id !== representativeId
          || existingRepresentative.ownerId !== ownerId
        )
      ) {
        throw new Error(`Refusing to rebind existing representative ${number}.`);
      }

      await tx.owner.upsert({
        where: { id: ownerId },
        create: {
          id: ownerId,
          displayName: account.displayName,
          handle: `devtest${number}`,
          timezone: "Asia/Shanghai",
        },
        update: {
          displayName: account.displayName,
          handle: `devtest${number}`,
          timezone: "Asia/Shanghai",
        },
      });

      await tx.ownerIdentityLink.upsert({
        where: {
          provider_providerSubject: {
            provider: OwnerIdentityLinkProvider.LOGTO,
            providerSubject: account.subject,
          },
        },
        create: {
          ownerId,
          provider: OwnerIdentityLinkProvider.LOGTO,
          providerSubject: account.subject,
          issuer: DEV_TEST_AUTH_ISSUER,
          email: account.email,
          verifiedAt: now,
          emailVerifiedAt: now,
          metadata: {
            fixture: DEV_TEST_ACCOUNTS_FIXTURE,
            actor: "owner",
            issuer: DEV_TEST_AUTH_ISSUER,
          },
        },
        update: {
          ownerId,
          issuer: DEV_TEST_AUTH_ISSUER,
          email: account.email,
          verifiedAt: now,
          emailVerifiedAt: now,
          metadata: {
            fixture: DEV_TEST_ACCOUNTS_FIXTURE,
            actor: "owner",
            issuer: DEV_TEST_AUTH_ISSUER,
          },
        },
      });

      await tx.representative.upsert({
        where: { slug: `dev-test-owner-${number}` },
        create: {
          id: representativeId,
          ownerId,
          slug: `dev-test-owner-${number}`,
          displayName: `${account.displayName} Representative`,
          roleSummary: "局域网 Owner 权限隔离测试代理",
          tone: "清晰、简洁、可验证",
          publicMode: false,
          languages: ["zh-CN", "en-US"] satisfies Prisma.InputJsonArray,
          freeScope: [] satisfies Prisma.InputJsonArray,
          paywalledIntents: [] satisfies Prisma.InputJsonArray,
          handoffPrompt: "请在测试环境中记录需要人工确认的事项。",
          allowedSkills: [] satisfies Prisma.InputJsonArray,
          actionGate: {} satisfies Prisma.InputJsonObject,
        },
        update: {
          ownerId,
          displayName: `${account.displayName} Representative`,
          roleSummary: "局域网 Owner 权限隔离测试代理",
          publicMode: false,
          languages: ["zh-CN", "en-US"] satisfies Prisma.InputJsonArray,
          freeScope: [] satisfies Prisma.InputJsonArray,
          paywalledIntents: [] satisfies Prisma.InputJsonArray,
          handoffPrompt: "请在测试环境中记录需要人工确认的事项。",
          allowedSkills: [] satisfies Prisma.InputJsonArray,
          actionGate: {} satisfies Prisma.InputJsonObject,
        },
      });
    }

    for (const account of DEV_TEST_VISITOR_ACCOUNTS) {
      const number = account.alias.slice(-2);
      const audienceId = `aud_devtest_${number}`;
      const existingIdentity = await tx.audienceIdentity.findUnique({
        where: { audienceKey: `web:${audienceId}` },
        select: { id: true, status: true, mergedIntoId: true },
      });
      if (existingIdentity?.mergedIntoId || (existingIdentity && existingIdentity.status !== "REGISTERED")) {
        throw new Error(`Refusing to rewrite existing visitor identity ${account.alias}.`);
      }
      const identity = await tx.audienceIdentity.upsert({
        where: { audienceKey: `web:${audienceId}` },
        create: {
          audienceKey: `web:${audienceId}`,
          status: "REGISTERED",
          lastSeenAt: now,
        },
        update: {
          status: "REGISTERED",
          lastSeenAt: now,
        },
        select: { id: true },
      });

      const existingIdentityLink = await tx.identityLink.findUnique({
        where: {
          provider_issuer_providerSubject: {
            provider: IdentityLinkProvider.LOGTO,
            issuer: DEV_TEST_AUTH_ISSUER,
            providerSubject: account.subject,
          },
        },
        select: { audienceIdentityId: true, metadata: true },
      });
      if (
        existingIdentityLink
        && (
          existingIdentityLink.audienceIdentityId !== identity.id
          || !hasFixtureMetadata(existingIdentityLink.metadata, "audience")
        )
      ) {
        throw new Error(`Refusing to rebind existing visitor identity link ${account.alias}.`);
      }

      await tx.identityLink.upsert({
        where: {
          provider_issuer_providerSubject: {
            provider: IdentityLinkProvider.LOGTO,
            issuer: DEV_TEST_AUTH_ISSUER,
            providerSubject: account.subject,
          },
        },
        create: {
          audienceIdentityId: identity.id,
          provider: IdentityLinkProvider.LOGTO,
          issuer: DEV_TEST_AUTH_ISSUER,
          providerSubject: account.subject,
          verifiedAt: now,
          assuranceLevel: IdentityAssuranceLevel.PLATFORM_VERIFIED,
          metadata: {
            fixture: DEV_TEST_ACCOUNTS_FIXTURE,
            actor: "audience",
            alias: account.alias,
            displayName: account.displayName,
            email: account.email,
            issuer: DEV_TEST_AUTH_ISSUER,
          },
        },
        update: {
          audienceIdentityId: identity.id,
          verifiedAt: now,
          assuranceLevel: IdentityAssuranceLevel.PLATFORM_VERIFIED,
          revokedAt: null,
          metadata: {
            fixture: DEV_TEST_ACCOUNTS_FIXTURE,
            actor: "audience",
            alias: account.alias,
            displayName: account.displayName,
            email: account.email,
            issuer: DEV_TEST_AUTH_ISSUER,
          },
        },
      });
    }
  });

  return {
    owners: DEV_TEST_OWNER_ACCOUNTS.length,
    visitors: DEV_TEST_VISITOR_ACCOUNTS.length,
    representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG,
  };
}

function hasFixtureMetadata(value: unknown, actor: "owner" | "audience") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return metadata.fixture === DEV_TEST_ACCOUNTS_FIXTURE && metadata.actor === actor;
}

async function main() {
  const result = await seedDevTestAccounts();
  console.log(`Dev-test accounts ready: ${result.owners} owners, ${result.visitors} visitors.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().finally(() => prisma.$disconnect());
}
