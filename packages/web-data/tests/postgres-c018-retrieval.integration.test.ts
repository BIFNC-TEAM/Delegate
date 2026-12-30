import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getRepresentativeOperationsSnapshot } from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { assertOwnerCanManageSkills } from "../src/owner-access";
import { workbenchRetrieval } from "../src/workbench-retrieval";
import { createRepresentative } from "../src/representative-setup";
import { publishWorkbenchRelease } from "./workbench-release-fixture";

const enabled = process.env.DELEGATE_ONBOARDING_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== "127.0.0.1" || !url.pathname.endsWith("_test")) throw Error("Expected an isolated loopback test database.");
}
describe.skipIf(!enabled)("C018 explicit retrieval authorization", () => {
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => prisma.$disconnect());
  it("rechecks the organization grant at enqueue after route authorization and keeps one job on concurrent consent", async () => {
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_RESOURCE_SYNC_ENABLED", "true");
    vi.stubEnv("OPENVIKING_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "test-model-key");
    const org = await prisma.organization.create({ data: { slug: randomUUID(), displayName: "测试团队" } });
    const { id: ownerId } = await prisma.owner.create({ data: { organizationId: org.id, displayName: "成员" } });
    const member = await prisma.organizationMember.create({ data: {
      ownerId, organizationId: org.id, displayName: "成员", canManagePolicies: true, canManageBilling: false,
    } });
    const { slug, id } = await createRepresentative({ ownerName: "成员", representativeName: "新代表",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "新代表", services: "介绍产品",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId });
    await publishWorkbenchRelease({ representativeSlug: slug, ownerId, publishedBy: ownerId });
    await prisma.representative.update({ where: { id }, data: { openvikingEnabled: true } });
    expect(await workbenchRetrieval(slug, ownerId)).toMatchObject({ canSync: true, version: 1 });
    const jobs = () => prisma.representativeContextSync.findMany({ where: { representativeId: id } });
    const grant = (canManagePolicies: boolean) =>
      prisma.organizationMember.update({ where: { id: member.id }, data: { canManagePolicies } });
    const sync = () => workbenchRetrieval(slug, ownerId, 1);
    await assertOwnerCanManageSkills(ownerId);
    const snapshot = () => getRepresentativeOperationsSnapshot({ ownerId, representativeSlug: slug });
    expect((await snapshot())?.canAuthorizeKnowledgeSync).toBe(true);
    await grant(false);
    expect((await snapshot())?.canAuthorizeKnowledgeSync).toBe(false);
    expect(await workbenchRetrieval(slug, ownerId)).toMatchObject({ canSync: false, version: 1 });
    await expect(sync()).rejects.toMatchObject({ statusCode: 403 });
    expect(await jobs()).toEqual([]);
    await grant(true);
    const results = await Promise.all([sync(), sync()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await jobs()).toMatchObject([{ requestedByOwnerId: ownerId, trigger: "owner_published_version", status: "queued" }]);
  });
});
