import { randomUUID } from "node:crypto";
import { prisma } from "../src/prisma";
import { prepareWebServiceRequestContext } from "../src/service-request-preparations";

export function serviceRequestPostgresEnabled() {
  if (process.env.DELEGATE_SERVICE_REQUEST_E2E !== "1") return false;
  const databaseUrl = process.env.DATABASE_URL ?? "";
  const target = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
  if (!target || !["postgres:", "postgresql:"].includes(target.protocol)
    || !["localhost", "127.0.0.1"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("Service request regressions require a loopback PostgreSQL _test database.");
  }
  return true;
}

export async function c008Fixture() {
  const owner = await prisma.owner.create({ data: { displayName: "c008 Synthetic Owner" } });
  const rep = await prisma.representative.create({ data: { ownerId: owner.id, slug: `c008-${randomUUID()}`, displayName: "商品服务代表（测试）", roleSummary: "商品a和b的优惠需owner审批", tone: "neutral", languages: ["zh-CN"], freeReplyLimit: 1000, accessMode: "FREE", freeScope: [], paywalledIntents: [], handoffPrompt: "等待人工", allowedSkills: [], actionGate: {}, publicMode: true, lifecycleState: "PUBLISHED", openvikingEnabled: false } });
  const rules = { version: 1, boundaries: ["appointment", "discount", "scope", "dispute", "human"].map(id => ({ id, request: "", action: id === "human" ? "handoff" : id === "dispute" ? "decline" : "approve" })) };
  const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1, status: "PUBLISHED", snapshot: { knowledge: { identitySummary: "商品a和商品b均可申请八折优惠。必须先知道申请哪个商品，不要询问数量等非必要信息，折扣由owner审批。", serviceBoundaries: rules } } } });
  await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id } });
  await prisma.representativeChannelBinding.create({ data: { representativeId: rep.id, kind: "WEB", status: "CONNECTED", desiredState: "ACTIVE", healthStatus: "HEALTHY" } });
  return { owner, rep, version, ownerActor: { role: "owner" as const, ownerId: owner.id, representativeId: rep.id },
    ...await registeredRequestVisitor(rep) };
}

export async function registeredRequestVisitor(rep: { slug: string }) {
  const audienceId = randomUUID();
  const account = await prisma.account.create({ data: { authIdentities: { create: { provider: "LOGTO", issuer: "https://synthetic.invalid", subject: audienceId, verifiedAt: new Date(), lastAuthenticatedAt: new Date() } } } });
  const audience = await prisma.audienceIdentity.create({ data: { audienceKey: `web:${audienceId.toLowerCase()}`, status: "REGISTERED", accountId: account.id } });
  const link = await prisma.identityLink.create({ data: { audienceIdentityId: audience.id, provider: "LOGTO", issuer: "https://synthetic.invalid", providerSubject: audienceId, connectionId: "synthetic", verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED" } });
  const context = { ...await prepareWebServiceRequestContext({ slug: rep.slug, audienceId, audienceIdentityId: audience.id }), sourceIdentityLinkId: link.id };
  const source = await prisma.message.create({ data: { conversationId: context.conversationId, senderType: "AUDIENCE", text: "申请商品a八折" } });
  const item = { itemId: "1", content: "申请商品a八折", summary: "商品a八折", ruleIds: ["discount"] };
  return { context, source, audienceId, audience, account, item };
}
