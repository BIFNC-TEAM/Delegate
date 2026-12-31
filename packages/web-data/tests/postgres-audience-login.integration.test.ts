import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { resolveAuthenticatedAudienceIdentity } from "../src/web-audience";

const enabled = process.env.DELEGATE_AUDIENCE_LOGIN_TEST === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.pathname !== "/r018_auth_test") {
    throw new Error("Audience login tests require an isolated loopback r018_auth_test database");
  }
}

describe.skipIf(!enabled)("concurrent audience login on PostgreSQL", () => {
  it.each(["serializable login", "committed insert"])("restarts the losing snapshot after a %s", async mode => {
    const winner = new PrismaClient();
    const loser = new PrismaClient();
    const profile = {
      provider: "LOGTO" as const,
      providerSubject: randomUUID(),
      issuer: "https://auth.example.com/oidc",
    };
    const errors: string[] = [];
    try {
      const [first, second] = await Promise.all([
        winner.audienceIdentity.create({ data: { audienceKey: randomUUID() } }),
        loser.audienceIdentity.create({ data: { audienceKey: randomUUID() } }),
      ]);
      const wallet = await loser.userWallet.create({
        data: { audienceIdentityId: second.id, externalUserId: randomUUID(), cashBalanceCents: 37 },
      });
      const bind = (audienceIdentityId: string, client: unknown) =>
        resolveAuthenticatedAudienceIdentity({ ...profile, audienceIdentityId },
          client as Parameters<typeof resolveAuthenticatedAudienceIdentity>[1]);
      const racing = loser.$extends({
        query: { identityLink: {
          async create({ args, query }) {
            // The loser has read the absent link. Commit the other connection
            // before permitting this INSERT on the original serializable snapshot.
            // Two serializable logins may abort with P2034 before the unique
            // check. A separate fixture writer using PostgreSQL's default
            // transaction mode isolates the P2002 path deterministically.
            const result = mode === "serializable login"
              ? await bind(first.id, winner)
              : await winner.$transaction(tx => bind(first.id, tx));
            expect(result.id).toBe(first.id);
            try {
              return await query(args);
            } catch (error) {
              if (error instanceof Prisma.PrismaClientKnownRequestError) {
                errors.push([error.code, error.meta?.modelName, error.meta?.target].join("/"));
              }
              throw error;
            }
          },
          async findUnique({ args, query }) {
            try {
              return await query(args);
            } catch (error) {
              if (String(error).includes("25P02")) errors.push("25P02");
              throw error;
            }
          },
        } },
      });
      const result = await bind(second.id, racing).catch(error => {
        throw new Error("Login failed after " + errors.join(" → "), { cause: error });
      });
      if (mode === "serializable login" && errors[0] === "P2034/IdentityLink/") {
        expect(errors).toHaveLength(1);
      } else {
        expect(errors).toEqual([expect.stringMatching(/^P2002\/IdentityLink\/provider,(issuer,)?providerSubject$/)]);
      }
      expect(result.id).toBe(first.id);
      expect((await bind(second.id, loser)).id).toBe(first.id);
      expect(await winner.userWallet.findMany({ where: { audienceIdentityId: { in: [first.id, second.id] } } }))
        .toMatchObject([{ id: wallet.id, audienceIdentityId: first.id, cashBalanceCents: 37 }]);
      expect(await winner.identityLink.findMany({ where: profile })).toMatchObject([
        { audienceIdentityId: first.id, revokedAt: null },
      ]);
      expect(await winner.audienceIdentity.findUniqueOrThrow({ where: { id: second.id } }))
        .toMatchObject({ status: "MERGED", mergedIntoId: first.id });
    } finally {
      await Promise.all([winner.$disconnect(), loser.$disconnect()]);
    }
  });
});
