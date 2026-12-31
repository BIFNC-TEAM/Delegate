import { publishWorkbenchRelease, restoreWorkbenchRelease } from "./workbench-release-fixture";
import { knowledgeSettingsSchema, defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { splitKnowledgeVolumes } from "@delegate/domain/knowledge-limits";
import { extractKnowledgeFile, setRepresentativeKnowledgeAssetBindings } from "../src/knowledge-library";
import * as knowledgeStorage from "../src/knowledge-storage";
import { confirmWorkbenchOriginal, reviewWorkbenchOriginal } from "../src/workbench-originals";
import { listWorkbenchDownloads, readWorkbenchDownload } from "../src/workbench-download";
import { randomUUID, createHash } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readPublishedServiceBoundaries, setServiceBoundaryDraft } from "../src/service-requests";
import { resolveServiceBoundaryAction } from "../src/service-request-contract";
import { answerClarification, prepareInitialRequestTool, confirmInitialPreparation, publishConfirmedInitial, requestServiceHandoffs } from "../src/service-request-preparations";
import { executeConversationRequestOperation } from "../src/conversation-service-request-api";
import { registeredRequestVisitor } from "./c008-postgres-fixture";
import {
  archiveOwnerBillingProduct,
  getOwnerRepresentativeBillingCatalog,
  publishOwnerBillingPriceVersion,
  updateOwnerRepresentativeCommerceSettings,
  updateOwnerBillingProduct,
  restoreOwnerBillingProduct,
  type OwnerBillingProduct,
} from "../src/owner-billing-products";
import { listPublicCommerceProducts } from "../src/billing-products";
import { prisma } from "../src/prisma";
import { WorkbenchPublicationConflict } from "../src/workbench-publication";
import { IsolatedResourceError } from "../src/openviking-boundaries";
import { currentWorkbenchRetrieval, workbenchRetrieval } from "../src/workbench-retrieval";
import { processRepresentativeOpenVikingSyncJob, readPublishedKnowledgeByProjectionInTransaction } from "../src/openviking";
import { createRepresentative, getPublicRepresentativeRuntime, getRepresentativeRuntimeAuthoritySnapshot, getRepresentativeRuntimeSetupSnapshot, saveRepresentativeChannelDraft, updateRepresentativeSetup } from "../src/representative-setup";
import {
  previewRepresentativeVersion, publishRepresentativeVersion, getRepresentativeOperationsSnapshot,
  previewRepresentativeRestore, activateRepresentativeVersion,
  assignConversationOperator, returnConversationToAi, completeInboxHandoff, sendOperatorConversationMessage,
  markConversationRead, findConversationsContainingMessage,
  acceptInboundConversationMessage, inboxListRevision,
  getConversationDetailSnapshot,
  listConversationInboxSnapshot,
  getPublicConversationHistory,
} from "../src/conversation-platform";
import { buildWebConversationThreadId } from "../src/web-audience";
import {
  performInboxAction,
  requireDeliveredInboxReply,
  recordWorkbenchApproval,
  commercialIntent,
} from "../src/workbench-inbox-actions";

const enabled = process.env.DELEGATE_INBOX_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.pathname.endsWith("_test")
  )
    throw new Error("isolated_test_database_required");
}
it("keeps general and explicitly declined inquiries out of the commercial queue", () => {
  expect(
    ["你好", "你们一般多少钱", "我们不打算采购培训"].map(commercialIntent),
  ).toEqual([null, null, null]);
  for (const question of [
    "我们需要团队培训",
    "你们的产品评审怎么收费？",
    "我想买房，需要先确认什么？",
  ])
    expect(commercialIntent(question)).toBeTruthy();
});
describe.skipIf(!enabled)("workbench inbox with real PostgreSQL", () => {
  afterAll(() => prisma.$disconnect());
  function enableTestIndex() {
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_RESOURCE_SYNC_ENABLED", "true");
    vi.stubEnv("OPENVIKING_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "test-model-key");
  }
  async function publish(withFile = false, authorizeKnowledgeSync = false, volumes?: string[], original?: Uint8Array) {
    const owner = await prisma.owner.create({
      data: { displayName: "测试委托人" },
    });
    const rep = await createRepresentative(
      {
        ownerName: owner.displayName,
        representativeName: "测试代表",
        onboarding: {
          version: 1,
          requestId: randomUUID(),
          step: 3,
          fields: ["产品"],
          customField: "",
          name: "测试代表",
          services: "产品评审",
          tone: 2,
          avatarUrl: "",
        },
      },
      { ownerId: owner.id },
    );
    const text = "Published test document with a reproducible checksum.";
    const files = withFile ? volumes ?? [text] : [];
    const assets = await Promise.all(files.map((content, i) => prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, status: "READY", title: "测试文档 " + (i+1), kind: "TEXT", extractedText: content,
      checksum: createHash("sha256").update(content).digest("hex"), processingVersion: 3,
      ...(original && {
        sourceObjectBucket: "qa-c018", sourceObjectKey: "original-a",
        sourceObjectChecksum: knowledgeStorage.checksumKnowledgeSource(original), originalFileName: "report.pdf",
      }),
    } })));
    const asset = assets[0] ?? null;
    const knowledgeSettings = defaultKnowledgeSettings(assets.map(file => file.id));
    if (original) knowledgeSettings.files[0]!.allowDownload = true;
    const staged = asset ? await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: rep.slug,
      input: { ...rep, knowledgeSettings }, syncOpenViking: false }) : rep;
    const draft = await saveRepresentativeChannelDraft(rep.slug, staged.knowledgePackRevision,
      { publicMode: true, groupActivation: "always" }, owner.id);
    const actor = { role: "owner" as const, ownerId: owner.id, representativeId: rep.id };
    const rules = { version: 1, boundaries: draft.knowledgeSettings!.boundaries };
    await setServiceBoundaryDraft(actor, rules);
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    if (withFile) enableTestIndex();
    const version = await publishWorkbenchRelease({
      ownerId: owner.id, representativeSlug: rep.slug, publishedBy: owner.id,
      expectedRevision: draft.knowledgePackRevision + 1, expectedLatestVersion: 0,
      authorizeKnowledgeSync,
    }).finally(() => vi.unstubAllEnvs());
    expect(await readPublishedServiceBoundaries(rep.id, version.id)).toEqual(rules);
    return { owner, rep, actor, version, rules, asset, assets };
  }
  describe("C018 paid handoff on a published representative", () => {
    async function catalogFixture() {
      const { owner, rep, version } = await publish();
      const scope = { ownerId: owner.id, representativeSlug: rep.slug };
      const metadata = () => ({ ...scope, requestId: randomUUID(), idempotencyKey: randomUUID() });
      const read = () => getOwnerRepresentativeBillingCatalog(scope);
      const initial = await read();
      expect(initial.representative).toMatchObject({
        humanInLoop: true, accessMode: "TRIAL_THEN_CREDITS", handoffAccessMode: "PACKAGE_REQUIRED",
      });
      const offersHandoff = (p: OwnerBillingProduct) =>
        p.kind === "SERVICE_PACKAGE" && p.status === "ACTIVE" && !!p.activePriceVersion
        && p.activePriceVersion.handoffAllowance !== "NONE";
      const paid = initial.products.filter(offersHandoff);
      const plain = initial.products.find(p => p.kind === "SERVICE_PACKAGE" && p.status === "ACTIVE"
        && p.activePriceVersion?.handoffAllowance === "NONE");
      expect(paid).toHaveLength(1);
      if (!plain) throw new Error("expected an active AI-only package");
      const archive = (p: OwnerBillingProduct) => archiveOwnerBillingProduct({
        ...metadata(), productId: p.id, archive: { expectedRevision: p.revision },
      });
      const reprice = (p: OwnerBillingProduct, withHandoff: boolean) => {
        const active = p.activePriceVersion!;
        return publishOwnerBillingPriceVersion({
          ...metadata(), productId: p.id, priceVersion: {
            expectedRevision: p.revision, expectedActivePriceVersionId: active.id,
            price: {
              amountMinor: active.amountMinor, entitlementUnits: active.entitlementUnits,
              ...(withHandoff ? {
                handoffAllowance: "LIMITED", handoffUnits: 1,
                handoffServiceLevel: "STANDARD", handoffValidityDays: 7,
              } : { handoffAllowance: "NONE" }),
            },
          },
        });
      };
      const offers = () => listPublicCommerceProducts({ representativeId: rep.id });
      return { read, initial, only: paid[0]!, plain, archive, reprice, offersHandoff, metadata, offers, version };
    }

    it.each(["archive", "remove benefit"] as const)(
      "rejects %s of the last purchasable handoff and rolls back the catalog", async change => {
        const { initial, read, archive, reprice, only, offers } = await catalogFixture();
        const visible = await offers();
        const result = change === "archive" ? archive(only) : reprice(only, false);
        await expect(result).rejects.toMatchObject({
          code: "billing_product_conflict", message: expect.stringContaining("人工"),
        });
        await expect(result).rejects.toThrow(/5 元.*19 元.*增加人工权益.*调整人工接待/);
        expect(await read()).toEqual(initial);
        expect(await offers()).toEqual(visible);
      },
    );

    it("allows replacing the last offer after another live package gains handoff", async () => {
      const { read, archive, reprice, only, plain, offersHandoff } = await catalogFixture();
      const replacement = await reprice(plain, true);
      await expect(archive(only)).resolves.toMatchObject({ status: "ARCHIVED" });
      expect((await read()).products.filter(offersHandoff).map(p => p.id)).toEqual([replacement.id]);
    });

    it("serializes removing different handoff offers so one remains purchasable", async () => {
      const { read, archive, reprice, only, plain, offersHandoff } = await catalogFixture();
      const other = await reprice(plain, true);
      const results = await Promise.allSettled([archive(only), reprice(other, false)]);
      expect.soft(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect.soft(results).toContainEqual(expect.objectContaining({
        status: "rejected", reason: expect.objectContaining({ code: "billing_product_conflict" }),
      }));
      expect((await read()).products.filter(offersHandoff)).toHaveLength(1);
    });

    it("allows a rename, price-only edit and restoring an archived handoff offer", async () => {
      const { only, plain, metadata, offers, archive, reprice } = await catalogFixture();
      const renamed = await updateOwnerBillingProduct({ ...metadata(), productId: only.id,
        product: { name: "新名称", expectedRevision: only.revision } });
      const active = renamed.activePriceVersion!;
      const adjusted = await publishOwnerBillingPriceVersion({ ...metadata(), productId: renamed.id,
        priceVersion: { expectedRevision: renamed.revision, expectedActivePriceVersionId: active.id,
          price: { amountMinor: active.amountMinor + 1, entitlementUnits: active.entitlementUnits,
            handoffAllowance: active.handoffAllowance, handoffUnits: active.handoffUnits,
            handoffServiceLevel: active.handoffServiceLevel, handoffValidityDays: active.handoffValidityDays } } });
      expect((await offers()).find(p => p.productId === only.id)).toMatchObject({
        name: "新名称", amountCents: active.amountMinor + 1, handoffUnits: active.handoffUnits,
      });
      await reprice(plain, true);
      const archived = await archive(adjusted);
      const restore = () => restoreOwnerBillingProduct({ ...metadata(), productId: archived.id,
        restore: { expectedRevision: archived.revision } });
      await expect(restore()).resolves.toMatchObject({ status: "ACTIVE", activePriceVersion: {
        handoffAllowance: active.handoffAllowance, handoffUnits: active.handoffUnits, amountMinor: active.amountMinor + 1,
      } });
      await expect(restore()).rejects.toMatchObject({ code: "billing_product_conflict" });
      expect((await offers()).filter(p => p.handoffAllowance !== "NONE")).toHaveLength(2);
    });

    it("requires one confirmed price when switching back from free handoff, without changing AI terms", async () => {
      const { only, plain, metadata, offers, read, reprice } = await catalogFixture();
      const target = (p: OwnerBillingProduct) => ({ productId: p.id, expectedRevision: p.revision,
        expectedActivePriceVersionId: p.activePriceVersion!.id });
      await updateOwnerRepresentativeCommerceSettings({ ...metadata(), settings: {
        handoffAccessMode: "FREE", removeHandoffFrom: [target(only)],
      } });
      const revised = await reprice(plain, false);
      const prior = await read();
      const terms = { expectedHumanInLoop: true, handoffAllowance: "LIMITED", handoffUnits: 3, handoffServiceLevel: "PRIORITY", handoffValidityDays: 8 };
      const request = metadata();
      const confirm = (p: OwnerBillingProduct, extra = {}) => updateOwnerRepresentativeCommerceSettings({
        ...request, settings: { handoffAccessMode: "PACKAGE_REQUIRED", addHandoffTo: { ...target(p), ...terms }, ...extra },
      });
      // An old dialog intended to turn service on, but another tab has already made it free.
      await expect(confirm(revised, { humanInLoop: true,
        addHandoffTo: { ...target(revised), ...terms, expectedHumanInLoop: false },
      })).rejects.toMatchObject({ code: "billing_product_conflict" });
      await expect(confirm(plain)).rejects.toMatchObject({ code: "billing_product_conflict" });
      await expect(confirm(revised, { accessMode: "FREE" })).rejects.toMatchObject({ code: "billing_product_conflict" });
      await expect(updateOwnerRepresentativeCommerceSettings({ ...metadata(), settings: { handoffAccessMode: "PACKAGE_REQUIRED" } }))
        .rejects.toMatchObject({ code: "billing_product_conflict" });
      expect(await read()).toEqual(prior);
      await confirm(revised);
      const current = await read();
      await confirm(revised);
      expect(await read()).toEqual(current);
      expect((await offers()).filter(p => p.handoffAllowance !== "NONE")).toMatchObject([{
        handoffAllowance: "LIMITED", handoffUnits: 3, handoffServiceLevel: "PRIORITY", handoffValidityDays: 8,
        productId: revised.id, amountCents: revised.activePriceVersion!.amountMinor,
        entitlementUnits: revised.activePriceVersion!.entitlementUnits,
      }]);
    });

    it("rechecks the live offer when publishing and restoring a version", async () => {
      const { initial, only, version } = await catalogFixture();
      const { id: representativeId, slug: representativeSlug } = initial.representative;
      const { ownerId } = await prisma.representative.findUniqueOrThrow({ where: { id: representativeId } });
      const scope = { representativeSlug, ownerId };
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
      try {
        const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId } });
        await saveRepresentativeChannelDraft(representativeSlug, pack.revision,
          { publicMode: true, groupActivation: "mention_only" }, ownerId);
        const current = await publishWorkbenchRelease({ ...scope, publishedBy: ownerId });
        // Emulate a pre-integration catalog with a missing handoff offer.
        await prisma.representative.update({ where: { id: representativeId }, data: { accessMode: "FREE" } });
        await expect(previewRepresentativeVersion({ ...scope, mode: "full" })).rejects.toThrow("人工");
        await expect(previewRepresentativeRestore({ ...scope, versionId: version.id })).rejects.toThrow("人工");
        expect((await prisma.representative.findUniqueOrThrow({ where: { id: representativeId } })).activeVersionId).toBe(current.id);
        expect((await prisma.billingPriceVersion.findUniqueOrThrow({ where: { id: only.activePriceVersion!.id } })).status).toBe("ACTIVE");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("rejects switching to free AI when it would hide all paid handoff offers", async () => {
      const { read, initial, metadata } = await catalogFixture();
      await expect(updateOwnerRepresentativeCommerceSettings({
        ...metadata(), settings: { accessMode: "FREE" },
      })).rejects.toMatchObject({ code: "billing_product_conflict" });
      expect(await read()).toEqual(initial);
    });
  });

  it("isolates draft channel rules, disables public access and restores the pinned rules", async () => {
    const { owner, rep, version } = await publish();
    const target = { representativeSlug: rep.slug, ownerId: owner.id };
    const read = () => prisma.representative.findUniqueOrThrow({
      where: { id: rep.id }, select: { groupActivation: true, publicMode: true, activeVersionId: true },
    });
    const save = async (publicMode: boolean, groupActivation: "mention_only" | "reply_or_mention") => {
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      return saveRepresentativeChannelDraft(rep.slug, pack.revision, { publicMode, groupActivation }, owner.id);
    };
    const release = (revision: number, latest: number) => publishWorkbenchRelease({
      ...target, publishedBy: owner.id, expectedRevision: revision, expectedLatestVersion: latest,
    });
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const privateDraft = await save(false, "mention_only");
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "always" },
      });
      const v2 = await release(privateDraft.knowledgePackRevision, 1);
      expect(await read()).toEqual({ activeVersionId: v2.id, publicMode: false, groupActivation: "MENTION_ONLY" });
      expect((await getPublicRepresentativeRuntime(rep.slug)).status).not.toBe("available");
      expect(await getRepresentativeRuntimeSetupSnapshot(rep.slug, v2.id)).toMatchObject({ groupActivation: "mention_only" });
      const draft = await save(true, "reply_or_mention");
      expect((await getPublicRepresentativeRuntime(rep.slug)).status).not.toBe("available");
      await release(draft.knowledgePackRevision, 2);
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "reply_or_mention" },
      });
      await restoreWorkbenchRelease({ ...target, versionId: version.id, activatedBy: owner.id });
      expect(await read()).toEqual({ activeVersionId: version.id, publicMode: true, groupActivation: "ALWAYS" });
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "always" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("rejects an old restore preview when a second window adds a knowledge grant", async () => {
    const { rep, owner, version } = await publish();
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      await saveRepresentativeChannelDraft(rep.slug, pack.revision, { publicMode: true, groupActivation: "mention_only" }, owner.id);
      const current = await publishWorkbenchRelease({ ...scope, publishedBy: owner.id });
      const target = { ...scope, versionId: version.id };
      const { previewId } = await previewRepresentativeRestore(target);
      const content = "granted after preview";
      const added = await prisma.knowledgeAsset.create({ data: {
        ownerId: owner.id, status: "READY", title: "new", kind: "TEXT", extractedText: content,
        checksum: createHash("sha256").update(content).digest("hex"), processingVersion: 1,
      } });
      await setRepresentativeKnowledgeAssetBindings(owner.id, rep.slug, [added.id]);
      await expect(activateRepresentativeVersion({ ...target, activatedBy: owner.id, operationId: randomUUID(), previewId }))
        .rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      expect(await prisma.knowledgeAssetRepresentative.count({ where: { representativeId: rep.id, enabled: true } })).toBe(1);
      expect(await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } })).toMatchObject({ activeVersionId: current.id });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("drops later grants on restore and keeps them out of subsequent FAQ releases", async () => {
    const { rep, owner, version } = await publish();
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const content = "second release only";
      const asset = await prisma.knowledgeAsset.create({ data: {
        ownerId: owner.id, status: "READY", title: "v2", kind: "TEXT", extractedText: content,
        checksum: createHash("sha256").update(content).digest("hex"), processingVersion: 1,
      } });
      const where = { representativeId: rep.id };
      const settings = defaultKnowledgeSettings([asset.id]);
      settings.channels = { publicMode: true, groupActivation: "always" };
      await prisma.knowledgePack.update({ where, data: { workbenchSettings: settings, revision: { increment: 1 } } });
      const second = await publishWorkbenchRelease({ ...scope, publishedBy: owner.id });
      const enabled = () => prisma.knowledgeAssetRepresentative.count({ where: { ...where, enabled: true } });
      expect(await enabled()).toBe(1);
      await restoreWorkbenchRelease({ ...scope, versionId: version.id, activatedBy: owner.id });
      expect(await enabled()).toBe(0);
      await expect(restoreWorkbenchRelease({ ...scope, versionId: second.id, activatedBy: owner.id }))
        .rejects.toMatchObject({ reason: "asset" });
      await prisma.knowledgePack.update({ where, data: {
        faq: [{ id: randomUUID(), kind: "faq", title: "What changed?", summary: "FAQ only" }],
        revision: { increment: 1 },
      } });
      const request = { ...scope, mode: "knowledge" as const };
      const { previewId } = await previewRepresentativeVersion(request);
      const result = await publishRepresentativeVersion({ ...request, previewId, operationId: randomUUID(), publishedBy: owner.id });
      expect(result.snapshot).toMatchObject({ knowledgeAssets: [], knowledgeSettings: { files: [] } });
      const operations = await getRepresentativeOperationsSnapshot(scope);
      expect(operations?.versions).toHaveLength(3);
      expect(operations?.versions.every(v => v.configuration?.name === rep.name && v.currentSnapshotId)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("keeps a reviewed FAQ correction valid across an unrelated draft rename", async () => {
    const { rep, owner } = await publish();
    const request = { representativeSlug: rep.slug, ownerId: owner.id, mode: "knowledge" as const };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const faq = [{ id: randomUUID(), kind: "faq", title: "New question", summary: "New answer" }];
      await prisma.knowledgePack.update({ where: { representativeId: rep.id }, data: { faq, revision: { increment: 1 } } });
      const { previewId } = await previewRepresentativeVersion(request);
      await prisma.representative.update({ where: { id: rep.id }, data: { displayName: "Unpublished name" } });
      const result = await publishRepresentativeVersion({ ...request, previewId, operationId: randomUUID(), publishedBy: owner.id });
      expect(result.snapshot).toMatchObject({ identity: { displayName: rep.name }, knowledge: { faq } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("preserves the current release when a historical version has a pending document", async () => {
    const { rep, owner, version, asset } = await publish(true);
    const target = { ownerId: owner.id, representativeSlug: rep.slug };
    const activate = () => restoreWorkbenchRelease({ ...target, versionId: version.id, activatedBy: owner.id });
    const where = { id: asset!.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await prisma.knowledgeAsset.update({ where, data: { status: "READY" } });
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      const draft = await saveRepresentativeChannelDraft(rep.slug, pack.revision,
        { publicMode: true, groupActivation: "mention_only" }, owner.id);
      const second = await publishWorkbenchRelease({
        ...target, publishedBy: owner.id, expectedRevision: draft.knowledgePackRevision, expectedLatestVersion: 1,
      });
      await prisma.knowledgeAsset.update({ where, data: { status: "PROCESSING" } });
      await expect(activate()).rejects.toMatchObject({ reason: "asset" });
      const unchanged = await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } });
      expect(unchanged.activeVersionId).toBe(second.id);
      expect(unchanged.groupActivation).toBe("MENTION_ONLY");
      await prisma.knowledgeAsset.update({ where, data: { status: "READY" } });
      await expect(activate()).resolves.toMatchObject({ id: version.id });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("pins the five service defaults and changes custom rules only on the next publication", async () => {
    const {rep, owner, actor, version, rules} = await publish();
    const baseline = (await readPublishedServiceBoundaries(rep.id, version.id))!;
    expect(baseline.boundaries.map(rule => [rule.id,resolveServiceBoundaryAction(baseline,[rule.id])])).toEqual([
      ["appointment","approve"],["discount","approve"],["scope","approve"],["dispute","handoff"],["human","handoff"],
    ]);
    const custom = {id:"late-repair",request:"要求延长海棠灯保修期",action:"decline"};
    await setServiceBoundaryDraft(actor,{...rules,boundaries:[...rules.boundaries,custom]});
    expect(await readPublishedServiceBoundaries(rep.id, version.id)).toEqual(baseline);
    const pack = await prisma.knowledgePack.findUniqueOrThrow({where:{representativeId:rep.id}});
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION","true");
    const next = await publishWorkbenchRelease({
      representativeSlug:rep.slug, ownerId:owner.id,publishedBy:owner.id,
      expectedRevision:pack.revision,expectedLatestVersion:1,
    }).finally(() => vi.unstubAllEnvs());
    const current = (await readPublishedServiceBoundaries(rep.id, next.id))!;
    expect(current.boundaries.at(-1)).toEqual(custom);
    expect(resolveServiceBoundaryAction(current,["appointment","human",custom.id])).toBe("decline");
    await setServiceBoundaryDraft(actor,rules);
    expect(await readPublishedServiceBoundaries(rep.id,next.id)).toEqual(current);
  });
  it("publishes without an external release sync when the owner omitted consent", async () => {
    const { rep, version, asset } = await publish(true);
    expect(await prisma.representative.findUnique({ where:{ id:rep.id } })).toMatchObject({
      activeVersionId:version.id, openvikingLastSyncJobId:null, openvikingLastSyncStatus:"disabled",
    });
    expect(await prisma.representativeContextSync.count({where:{
      representativeId:rep.id, requestedVersionId:version.id,
    }})).toBe(0);
    expect(await prisma.representativeVersionResource.findFirst({where:{
      publishedVersionId:version.id, knowledgeAssetId:asset!.id,
    }})).toMatchObject({contentHash:asset!.checksum});
  });
  it("C018 does not transfer download consent to a replacement with the same ID and extracted text", async () => {
    const a = Buffer.from("PDF A");
    const b = Buffer.from("PDF B");
    const { rep, asset, version } = await publish(true, false, undefined, a);
    // Publication schedules a binding refresh. Model its completion without an index service.
    await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
    const storage = vi.spyOn(knowledgeStorage, "readKnowledgeSource").mockImplementation(async ({ objectKey }) => ({
      bytes: objectKey === "original-a" ? a : b, contentType: "application/pdf",
    }));
    try {
      const download = () => readWorkbenchDownload(rep.slug, asset!.id, version.id);
      expect(await listWorkbenchDownloads(rep.slug)).toMatchObject([{ id: asset!.id }]);
      expect((await download()).bytes).toEqual(a);
      // Both the object and its database checksum change before a new request.
      // Verifying against only the current asset row would accept this substitution.
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: {
        sourceObjectKey: "replacement-b", sourceObjectChecksum: knowledgeStorage.checksumKnowledgeSource(b),
      } });
      expect.soft(await listWorkbenchDownloads(rep.slug)).toEqual([]);
      await expect(download()).rejects.toMatchObject({ statusCode: expect.toBeOneOf([403, 404, 410]) });
    } finally {
      storage.mockRestore();
    }
  });

  it("C018 projects featured questions and sources without publishing channel, boundary or permission drafts", async () => {
    const { rep, owner, version, asset } = await publish(true, false, undefined, Buffer.from("A"));
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    const where = { representativeId: rep.id };
    const publishFAQ = async () => {
      const request = { ...scope, mode: "knowledge" };
      const review = await previewRepresentativeVersion(request);
      return { review, commit: () => publishRepresentativeVersion({ ...request, previewId: review.previewId,
        operationId: randomUUID(), publishedBy: owner.id }) };
    };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
      const question = { id: "q", kind: "faq", title: "营业时间？", summary: "九点" };
      const settings = defaultKnowledgeSettings([asset!.id]);
      settings.featuredFaqIds = ["q"];
      settings.faqSources = { q: "营业手册" };
      settings.channels = { publicMode: false, groupActivation: "mention_only" };
      settings.boundaries[0]!.action = "decline";
      await prisma.knowledgePack.update({ where, data: { faq: [question], workbenchSettings: settings, revision: { increment: 1 } } });
      const first = await publishFAQ();
      expect(first.review.after).toMatchObject({ featuredFaqIds: ["q"], faqSources: { q: "营业手册" },
        files: [expect.objectContaining({ id: asset!.id, allowDownload: true })] });
      const firstVersion = await first.commit();
      const live = knowledgeSettingsSchema.parse((version.snapshot as Record<string, unknown>).knowledgeSettings);
      expect(firstVersion.snapshot).toMatchObject({ publicMode: true, groupActivation: "always", knowledgeSettings: {
        featuredFaqIds: ["q"], faqSources: { q: "营业手册" }, boundaries: live.boundaries, channels: live.channels,
      } });
      settings.featuredFaqIds = [];
      settings.faqSources = {};
      await prisma.knowledgePack.update({ where, data: { workbenchSettings: settings } });
      const second = await publishFAQ();
      expect(second.review.before).toMatchObject({ featuredFaqIds: ["q"] });
      expect(second.review.after).toMatchObject({ featuredFaqIds: [], faqSources: {} });
      await second.commit();
      expect((await prisma.knowledgePack.findUniqueOrThrow({ where })).workbenchSettings).toEqual(settings);
      await prisma.knowledgePack.update({ where, data: { faq: [], workbenchSettings: { ...settings, faqSources: { q: "过期来源" } } } });
      await expect(publishFAQ()).rejects.toThrow();
      await prisma.knowledgePack.update({ where, data: { workbenchSettings: { ...settings, featuredFaqIds: ["q"] } } });
      await expect(publishFAQ()).rejects.toThrow();
      await expect(previewRepresentativeVersion({ ...scope, mode: "knowledge", expectedOwnerName: "draft" })).rejects.toThrow();
      expect(await prisma.representativeVersion.count({ where })).toBe(3);
    } finally { vi.unstubAllEnvs(); }
  });

  it("C018 replaces the original, confirms it separately and never revives a revoked grant on restore", async () => {
    const a = Buffer.from("PDF A"), b = Buffer.from("PDF B");
    const { rep, owner, version, asset } = await publish(true, false, undefined, a);
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    const request = { ...scope, mode: "knowledge" };
    const where = { representativeId: rep.id };
    const target = { ...scope, assetId: asset!.id, allow: true };
    const storage = vi.spyOn(knowledgeStorage, "readKnowledgeSource").mockResolvedValue({ bytes: b, contentType: "application/pdf" });
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const hash = knowledgeStorage.checksumKnowledgeSource(b);
      const initial = defaultKnowledgeSettings([asset!.id]);
      initial.featuredFaqIds = ["q"];
      initial.faqSources = { q: "Manual" };
      initial.files[0]!.allowDownload = true;
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
      await prisma.knowledgePack.update({ where, data: {
        faq: [{ id: "q", kind: "faq", title: "Q", summary: "A" }], workbenchSettings: initial,
      } });
      const featured = await previewRepresentativeVersion(request);
      const previous = await publishRepresentativeVersion({ ...request, previewId: featured.previewId,
        operationId: randomUUID(), publishedBy: owner.id });
      const draft = defaultKnowledgeSettings([asset!.id]);
      draft.files[0]!.allowDownload = true;
      draft.channels = { publicMode: false, groupActivation: "mention_only" };
      draft.boundaries[0]!.action = "decline";
      const pack = await prisma.knowledgePack.update({ where, data: { faq: [], workbenchSettings: draft, revision: { increment: 1 } } });
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: {
        status: "READY", sourceObjectKey: "replacement-b", sourceObjectChecksum: hash,
      } });
      const review = await previewRepresentativeVersion(request);
      expect(review.before).toMatchObject({ featuredFaqIds: ["q"], faqSources: { q: "Manual" } });
      expect(review.after).toMatchObject({ faq: [], featuredFaqIds: [], faqSources: {}, files: [expect.objectContaining({ id: asset!.id, allowDownload: false })] });
      const corrected = await publishRepresentativeVersion({ ...request, previewId: review.previewId,
        operationId: randomUUID(), publishedBy: owner.id });
      expect(corrected.snapshot).toMatchObject({ publicMode: true, knowledgeAssets: [{ sourceObjectChecksum: hash }],
        knowledge: { faq: [] }, knowledgeSettings: {
          featuredFaqIds: [], faqSources: {}, files: [{ id: asset!.id, allowDownload: false }],
          boundaries: knowledgeSettingsSchema.parse((previous.snapshot as Record<string, unknown>).knowledgeSettings).boundaries,
        } });
      const read = () => readWorkbenchDownload(rep.slug, asset!.id, corrected.id);
      await expect(read()).rejects.toThrow();
      const approval = await reviewWorkbenchOriginal(target);
      expect(approval).toMatchObject({ versionNumber: 3, allow: true });
      const command = { ...target, previewId: approval.previewId, operationId: randomUUID() };
      await expect(confirmWorkbenchOriginal({ ...command, ownerId: "foreign" })).rejects.toThrow();
      await expect(confirmWorkbenchOriginal(command)).resolves.toMatchObject({ allowed: true });
      await expect(confirmWorkbenchOriginal(command)).resolves.toMatchObject({ allowed: true });
      expect((await read()).bytes).toEqual(b);
      await expect(readWorkbenchDownload(rep.slug, asset!.id, previous.id)).rejects.toThrow();
      await expect(readWorkbenchDownload(rep.slug, asset!.id, version.id)).rejects.toThrow();
      expect(await prisma.knowledgePack.findUniqueOrThrow({ where })).toEqual(pack);
      expect(await prisma.representativeVersion.count({ where })).toBe(3);
      expect(await prisma.representativeContextSync.count({ where })).toBe(0);
      const revoke = { ...target, allow: false };
      const old = await reviewWorkbenchOriginal(revoke);
      await confirmWorkbenchOriginal({ ...revoke, previewId: old.previewId, operationId: randomUUID() });
      await expect(read()).rejects.toThrow();
      const again = await reviewWorkbenchOriginal(target);
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: {
        sourceObjectKey: "replacement-c", sourceObjectChecksum: knowledgeStorage.checksumKnowledgeSource(Buffer.from("C")),
      } });
      await expect(confirmWorkbenchOriginal({ ...target, previewId: again.previewId, operationId: randomUUID() })).rejects.toThrow();
      await restoreWorkbenchRelease({ ...scope, activatedBy: owner.id, versionId: version.id });
      expect(await listWorkbenchDownloads(rep.slug)).toEqual([]);
    } finally { storage.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("C018 rejects a stale source or grant at confirmation and rejects a forged knowledge-only release in PostgreSQL", async () => {
    const { rep, owner, asset, version } = await publish(true, false, undefined, Buffer.from("A"));
    const where = { representativeId: rep.id };
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    const request = { ...scope, mode: "knowledge" };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
      await prisma.knowledgePack.update({ where, data: { faq: [{ id: "q", kind: "faq", title: "Q", summary: "A" }] } });
      const commit = (previewId: string) => publishRepresentativeVersion({ ...request, previewId, operationId: randomUUID(), publishedBy: owner.id });
      const first = await previewRepresentativeVersion(request);
      const revoke = { ...scope, assetId: asset!.id, allow: false };
      const approval = await reviewWorkbenchOriginal(revoke);
      await confirmWorkbenchOriginal({ ...revoke, previewId: approval.previewId, operationId: randomUUID() });
      await expect(commit(first.previewId)).rejects.toThrow();
      const second = await previewRepresentativeVersion(request);
      expect(second.before).toMatchObject({ files: [expect.objectContaining({ allowDownload: false })] });
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: {
        sourceObjectKey: "replacement-b", sourceObjectChecksum: knowledgeStorage.checksumKnowledgeSource(Buffer.from("B")),
      } });
      await expect(commit(second.previewId)).rejects.toThrow();
      const snapshot = version.snapshot as Record<string, never>;
      const forge = (patch: Record<string, unknown>) => prisma.representativeVersion.create({ data: {
        representativeId: rep.id, versionNumber: 2, publishedBy: owner.id,
        snapshot: JSON.parse(JSON.stringify({ ...snapshot, knowledgeBaseVersionId: version.id, ...patch })),
      } });
      await expect(forge({})).rejects.toThrow(/knowledge|original/i);
      await expect(forge({ publicMode: false })).rejects.toThrow();
      expect(await prisma.representativeVersion.count({ where })).toBe(1);
      expect(await prisma.representativeContextSync.count({ where })).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
  it("C018 cannot resurrect a withdrawn visibility grant or read after a final-query revocation", async () => {
    const bytes = Buffer.from("A");
    const { rep, owner, version, asset } = await publish(true, false, undefined, bytes);
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    const where = { id: asset!.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    const storage = vi.spyOn(knowledgeStorage, "readKnowledgeSource").mockResolvedValue({ bytes, contentType: "text/plain" });
    try {
      await prisma.knowledgeAsset.update({ where, data: { status: "READY", visibility: "ORGANIZATION_SHARED" } });
      expect(await listWorkbenchDownloads(rep.slug)).toEqual([]);
      await expect(previewRepresentativeVersion({ ...scope, mode: "full" })).rejects.toThrow("不可用");
      await prisma.knowledgeAsset.update({ where, data: { visibility: "SELECTED_REPRESENTATIVES" } });
      expect(await listWorkbenchDownloads(rep.slug)).toEqual([]);
      const input = { ...scope, assetId: asset!.id, allow: true };
      const grant = await reviewWorkbenchOriginal(input);
      await confirmWorkbenchOriginal({ ...input, previewId: grant.previewId, operationId: randomUUID() });
      const revoke = { ...input, allow: false };
      const old = await reviewWorkbenchOriginal(revoke);
      const find = prisma.knowledgeAsset.findFirst.bind(prisma.knowledgeAsset);
      storage.mockImplementationOnce(async () => {
        vi.spyOn(prisma.knowledgeAsset, "findFirst").mockImplementationOnce((async args => {
          await confirmWorkbenchOriginal({ ...revoke, previewId: old.previewId, operationId: randomUUID() });
          return find(args);
        }) as typeof prisma.knowledgeAsset.findFirst);
        return { bytes, contentType: "text/plain" };
      });
      await expect(readWorkbenchDownload(rep.slug, asset!.id, version.id)).rejects.toThrow();
      expect(storage).toHaveBeenCalledOnce();
    } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
  });

  it("C018 discards a restore preview when only the original was replaced", async () => {
    const { rep, owner, version, asset } = await publish(true, false, undefined, Buffer.from("A"));
    const scope = { representativeSlug: rep.slug, ownerId: owner.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      await saveRepresentativeChannelDraft(rep.slug, pack.revision, { publicMode: true, groupActivation: "mention_only" }, owner.id);
      const active = await publishWorkbenchRelease({ ...scope, publishedBy: owner.id });
      const target = { ...scope, versionId: version.id };
      const { previewId } = await previewRepresentativeRestore(target);
      await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: {
        sourceObjectKey: "replacement", sourceObjectChecksum: knowledgeStorage.checksumKnowledgeSource(Buffer.from("B")),
      } });
      await expect(activateRepresentativeVersion({ ...target, activatedBy: owner.id, previewId, operationId: randomUUID() }))
        .rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      expect(await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } })).toMatchObject({ activeVersionId: active.id });
    } finally { vi.unstubAllEnvs(); }
  });

  it("C018 checks each forbidden SQL change against a valid knowledge-only snapshot", async () => {
    const { rep, version, asset } = await publish(true, false, undefined, Buffer.from("A"));
    await prisma.knowledgeAsset.update({ where: { id: asset!.id }, data: { status: "READY" } });
    const raw = JSON.parse(JSON.stringify(version.snapshot));
    raw.knowledgeBaseVersionId = version.id;
    raw.knowledge.faq = [{ id: "1", kind: "faq", title: "Question", summary: "Answer" }];
    const valid = { ...raw.knowledgeSettings, featuredFaqIds: ["1"], faqSources: { "1": "Guide" } };
    const submit = (knowledgeSettings: object, faq = raw.knowledge.faq) => prisma.representativeVersion.create({ data: {
      representativeId: rep.id, versionNumber: 2, snapshot: { ...raw, knowledge: { ...raw.knowledge, faq }, knowledgeSettings },
    } });
    await expect(submit({ ...valid, featuredFaqIds: [1] })).rejects.toThrow("invalid knowledge references");
    for (const override of [{ id: 1 }, { kind: "material" }, { summary: " " }, { title: 23 }]) {
      await expect(submit(valid, [{ ...raw.knowledge.faq[0], ...override }])).rejects.toThrow("invalid knowledge references");
    }
    await expect(submit({ ...valid, channels: { ...valid.channels, publicMode: false } })).rejects.toThrow("unrelated fields");
    await prisma.workbenchDownloadGrant.deleteMany({ where: { representativeId: rep.id } });
    await expect(submit(valid)).rejects.toThrow("cannot grant original access");
    const ok = { ...valid, files: [{ id: asset!.id, allowDownload: false }] };
    await expect(submit(ok)).resolves.toMatchObject({ versionNumber: 2 });
  });

  it("pins approved document bytes before starting a binding-only index refresh", async () => {
    const { rep, version, asset, owner } = await publish(true, true);
    const assetId = asset!.id;
    expect(await prisma.knowledgeAssetRepresentative.findFirst({ where: { representativeId: rep.id, assetId } }))
      .toMatchObject({ enabled: true, reviewStatus: "APPROVED", usageMode: "QA_SOURCE" });
    expect(await prisma.representativeVersionResource.findFirst({ where: { publishedVersionId: version.id, knowledgeAssetId: assetId } }))
      .toMatchObject({ safeText: asset!.extractedText, contentHash: asset!.checksum });
    expect(await prisma.knowledgeIngestionJob.findUnique({ where: { assetId } }))
      .toMatchObject({ status: "pending", checkpoint: { indexProtocol: "scoped", extracted: "yes" } });
    expect(await prisma.knowledgeAsset.findUnique({ where: { id: assetId } }))
      .toMatchObject({ status: "PROCESSING", processingVersion: 3 });

    // Exercise the real BEFORE INSERT guard while the live file is still
    // indexing. Only the external store is replaced with a receipt here.
    const job = await prisma.representativeContextSync.findFirstOrThrow({
      where: { representativeId: rep.id, requestedVersionId: version.id },
    });
    expect(job).toMatchObject({trigger:"owner_published_version",requestedByOwnerId:owner.id,status:"queued"});
    enableTestIndex();
    const result = await processRepresentativeOpenVikingSyncJob({
      jobId: job.id,
      syncDocument: async ({ document }) => ({
        remoteUri: document.uri,
        contentHash: createHash("sha256").update(document.content).digest("hex"),
      }),
    }).finally(() => vi.unstubAllEnvs());
    expect(result).toEqual({ processed: true, status: "succeeded" });
    const projection = await prisma.publicKnowledgeProjectionItem.findFirstOrThrow({
      where: { publishedVersionId: version.id, knowledgeAssetId: assetId },
    });
    expect(projection).toMatchObject({ contentHash: asset!.checksum });
    const read = () => prisma.$transaction(tx =>
      readPublishedKnowledgeByProjectionInTransaction(tx, rep.id, version.id, [projection.id]));
    expect(await read()).toMatchObject([{projectionId:projection.id, text:asset!.extractedText}]);
    await prisma.knowledgeAssetRepresentative.updateMany({
      where:{representativeId:rep.id,assetId},data:{enabled:false},
    });
    expect(await read()).toEqual([]);
  });
  describe("published knowledge grants", () => {
    const receipt = (document: { uri: string; content: string }) => ({
      remoteUri: document.uri, contentHash: createHash("sha256").update(document.content).digest("hex"),
    });
    const job = (requestedVersionId: string) => prisma.representativeContextSync.findFirstOrThrow({
      where: { requestedVersionId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    const receipts = (publishedVersionId: string) => prisma.publicKnowledgeProjectionItem.findMany({
      where: { publishedVersionId, sourceKind: "KNOWLEDGE_ASSET" }, orderBy: { resourceKey: "asc" },
    });
    const read = (rep: string, version: string, ids: string[]) => prisma.$transaction(tx =>
      readPublishedKnowledgeByProjectionInTransaction(tx, rep, version, ids));
    const sync = async (version: string) => processRepresentativeOpenVikingSyncJob({
      jobId: (await job(version)).id, syncDocument: async ({ document }) => receipt(document),
    });

    it("serves five verified files during sync and after isolated failure but closes on an unknown outage", async () => {
      const { rep, version } = await publish(true, true, Array.from({ length: 6 }, (_, i) => "file " + i));
      enableTestIndex();
      try {
        const first = await job(version.id);
        let count = 0;
        let during: unknown;
        const result = await processRepresentativeOpenVikingSyncJob({
          jobId: first.id,
          syncDocument: async ({ document }) => {
            if (document.category === "knowledge_asset" && ++count === 6) {
              const ids = (await receipts(version.id)).map(p => p.id);
              during = await read(rep.id, version.id, ids);
              throw new IsolatedResourceError("single leaf read-back mismatch");
            }
            return receipt(document);
          },
        });
        expect(during).toHaveLength(5);
        expect(result).toMatchObject({ status: "retry_wait" });
        const retry = await job(version.id);
        expect(retry.failedResourceKeys).toHaveLength(1);
        expect(retry.globalFailure).toBe(false);
        const ids = (await receipts(version.id)).map(p => p.id);
        expect(await read(rep.id, version.id, ids)).toHaveLength(5);
        const attempts: string[] = [];
        await processRepresentativeOpenVikingSyncJob({
          jobId: first.id, now: retry.availableAt, syncDocument: async ({document}) => {
            attempts.push(document.uri);
            throw new Error("global outage");
          },
        });
        expect(attempts).toEqual([expect.stringContaining(retry.failedResourceKeys[0]!)]);
        expect(retry.verifiedResourceKeys).toHaveLength(6); // five files plus the audit profile
        expect((await job(version.id)).globalFailure).toBe(true);
        expect(await read(rep.id, version.id, ids)).toEqual([]);
      } finally { vi.unstubAllEnvs(); }
    });

    it("does not revive a withdrawal even before a receipt exists or after cleanup and rebind", async () => {
      const { rep, version, assets } = await publish(true, true, ["bound", "approval", "archive", "private", "disabled", "retained"]);
      enableTestIndex();
      try {
        const [a,b,c,d,e,f] = assets.map(a => a.id) as [string,string,string,string,string,string];
        const link = (assetId: string) => ({ assetId_representativeId: { assetId, representativeId: rep.id } });
        const bindings = prisma.knowledgeAssetRepresentative;
        const files = prisma.knowledgeAsset;
        await bindings.delete({ where: link(a) });
        await bindings.create({ data: { assetId: a, representativeId: rep.id } });
        await bindings.update({ where: link(b), data: { reviewStatus: "REJECTED" } });
        await bindings.update({ where: link(b), data: { reviewStatus: "APPROVED" } });
        await files.update({ where: { id: c }, data: { status: "ARCHIVED", archivedAt: new Date() } });
        await files.update({ where: { id: c }, data: { status: "READY", archivedAt: null } });
        await files.update({ where: { id: d }, data: { visibility: "OWNER_ONLY" } });
        await files.update({ where: { id: d }, data: { visibility: "SELECTED_REPRESENTATIVES" } });
        await bindings.update({ where: link(e), data: { enabled: false } });
        await bindings.update({ where: link(e), data: { enabled: true } });
        const where = { publishedVersionId: version.id };
        expect(await prisma.publicKnowledgeRevocation.count({ where })).toBe(5);
        await prisma.publicKnowledgeRevocation.updateMany({ where, data: { cleanedAt: new Date() } });
        expect(await sync(version.id)).toMatchObject({ status: "succeeded" });
        expect((await receipts(version.id)).map(item => item.knowledgeAssetId)).toEqual([f]);
      } finally { vi.unstubAllEnvs(); }
    });

    it("requeues cleanup when a revoked upload returns after cleanup and never re-enables closed recall", async () => {
      const { rep, version, asset } = await publish(true, true);
      enableTestIndex();
      try {
        const where = { publishedVersionId: version.id };
        const outcome = await processRepresentativeOpenVikingSyncJob({
          jobId: (await job(version.id)).id,
          syncDocument: async ({ document }) => {
            if (document.category === "knowledge_asset") {
              const binding = { assetId: asset!.id, representativeId: rep.id };
              await prisma.knowledgeAssetRepresentative.updateMany({ where: binding, data: { enabled: false } });
              await prisma.knowledgeAssetRepresentative.updateMany({ where: binding, data: { enabled: true } });
              await prisma.publicKnowledgeRevocation.updateMany({ where, data: { cleanedAt: new Date() } });
            } else await prisma.representative.update({ where: { id: rep.id }, data: { openvikingAutoRecall: false } });
            return receipt(document);
          },
        });
        expect(outcome).toMatchObject({ status: "disabled" });
        expect(await receipts(version.id)).toEqual([]);
        expect((await prisma.publicKnowledgeRevocation.findFirstOrThrow({ where })).cleanedAt).toBeNull();
        expect((await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } })).openvikingAutoRecall).toBe(false);
      } finally { vi.unstubAllEnvs(); }
    });

    it("intersects two verified releases by exact content, returns only original IDs and honors the latest prior decision", async () => {
      const { rep, owner, version, assets } = await publish(true, true, ["unchanged", "previous bytes"]);
      enableTestIndex();
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
      try {
        expect(await sync(version.id)).toMatchObject({ status: "succeeded" });
        const first = await receipts(version.id);
        const ids = first.map(p => p.id);
        const old = () => read(rep.id, version.id, ids);
        expect(await old()).toHaveLength(2);
        const changed = "different bytes";
        await prisma.knowledgeAsset.updateMany({ where: { ownerId: owner.id }, data: { status: "READY" } });
        await prisma.knowledgeAsset.update({ where: { id: assets[1]!.id }, data: {
          extractedText: changed, checksum: createHash("sha256").update(changed).digest("hex"), processingVersion: 4,
        } });
        const next = await publishWorkbenchRelease({
          ownerId: owner.id, representativeSlug: rep.slug, publishedBy: owner.id, authorizeKnowledgeSync: true,
        });
        expect(await old()).toEqual([]);
        expect(await sync(next.id)).toMatchObject({ status: "succeeded" });
        expect(await old()).toMatchObject([{
          projectionId: first.find(p => p.knowledgeAssetId === assets[0]!.id)!.id, text: "unchanged",
        }]);
        const latest = (await receipts(next.id)).map(p => p.id);
        expect(await read(rep.id, next.id, latest)).toHaveLength(2);
        await prisma.representativeContextSync.create({ data: {
          requestedVersionId: version.id, requestedByOwnerId: owner.id, representativeId: rep.id,
          trigger: "owner_published_version", status: "disabled", startedAt: new Date(),
        } });
        expect(await old()).toEqual([]);
        expect(await read(rep.id, next.id, latest)).toHaveLength(2);
      } finally { vi.unstubAllEnvs(); }
    });
  });

  it("blocks unknown failures, retries the same job, and never inherits consent on republish", async () => {
    const {rep,owner,version,asset} = await publish(true,true);
    const job = await prisma.representativeContextSync.findFirstOrThrow({
      where:{representativeId:rep.id, requestedVersionId:version.id},
    });
    const current = () => prisma.$transaction(tx => currentWorkbenchRetrieval(tx, rep.id, version.id, true));
    const expectLabels = async (allowed: boolean) => {
      for (const id of [undefined, version.id]) {
        const authority = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, id);
        expect(authority?.knowledgeResources.filter(row => row.sourceKind === "knowledge_asset").map(row => row.title))
          .toEqual(allowed ? [asset!.title] : []);
      }
    };
    await expectLabels(false);
    enableTestIndex();
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION","true");
    try {
      let calls = 0;
      const upload = (now:Date) => processRepresentativeOpenVikingSyncJob({jobId:job.id,now,
        syncDocument: async ({document}) => {
          if (++calls === 2) throw new Error("temporary test outage");
          return {remoteUri:document.uri,contentHash:createHash("sha256").update(document.content).digest("hex")};
        }});
      expect(await upload(new Date())).toMatchObject({status:"retry_wait"});
      expect(await current()).toBe(false);
      await expectLabels(false);
      const retry = await prisma.representativeContextSync.findUniqueOrThrow({where:{id:job.id}});
      expect(retry).toMatchObject({itemCount:1,attemptCount:1});
      expect(await workbenchRetrieval(rep.slug,owner.id,1)).toBeNull();
      expect(await upload(retry.availableAt)).toMatchObject({status:"succeeded"});
      expect(await current()).toBe(true);
      await expectLabels(true);
      expect(await workbenchRetrieval(rep.slug,owner.id)).toMatchObject({indexed:true,canSync:false});
      expect(await upload(retry.availableAt)).toMatchObject({processed:false});
      // Empty FAQ, materials and policies remain in the immutable manifest;
      // only real content and the audit profile should have remote receipts.
      expect(await prisma.representativeVersionResource.count({ where: { publishedVersionId: version.id } })).toBe(5);
      const receipts = await prisma.publicKnowledgeProjectionItem.findMany({
        where: { publishedVersionId: version.id }, select: { resourceKey: true }, orderBy: { resourceKey: "asc" },
      });
      expect(receipts.map(row => row.resourceKey)).toEqual(["identity/profile.md", "knowledge/" + asset!.id + ".md"]);
      await prisma.knowledgeAsset.update({where:{id:asset!.id},data:{status:"READY"}});
      const pack = await prisma.knowledgePack.findUniqueOrThrow({where:{representativeId:rep.id}});
      const draft = await saveRepresentativeChannelDraft(rep.slug,pack.revision,{publicMode:true,groupActivation:"mention_only"}, owner.id);
      expect(await current()).toBe(true);
      const next = {ownerId:owner.id,representativeSlug:rep.slug,publishedBy:owner.id,
        expectedRevision:draft.knowledgePackRevision,expectedLatestVersion:1};
      const second = await publishWorkbenchRelease(next);
      await expect(publishWorkbenchRelease(next)).rejects.toThrow(WorkbenchPublicationConflict);
      expect(await current()).toBe(false);
      expect(await workbenchRetrieval(rep.slug,owner.id,1)).toBeNull();
      await expectLabels(false);
      expect(await workbenchRetrieval(rep.slug,owner.id)).toMatchObject({version:2,indexed:false,canSync:true});
      expect(await prisma.representativeContextSync.count({where:{requestedVersionId:second.id}})).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
  it("publishes two split volumes and reads the matching tail only from its exact citation", async () => {
    const tail = "海棠灯寄修编号 HTR-354，时限 12 天，运费 19 元。";
    const raw = "甲".repeat(1_000_000) + "\n" + "乙".repeat(1_000_000-tail.length) + tail;
    const parts = splitKnowledgeVolumes(raw);
    expect(parts).toHaveLength(2);
    expect(parts.join("") === raw).toBe(true);
    const volumes = await Promise.all(parts.map(async part =>
      (await extractKnowledgeFile({bytes:new TextEncoder().encode(part),fileName:"手册.md"})).text));
    const {rep, version, assets} = await publish(true,true,volumes);
    const job = await prisma.representativeContextSync.findFirstOrThrow({
      where:{representativeId:rep.id, requestedVersionId:version.id},
    });
    enableTestIndex();
    const result = await processRepresentativeOpenVikingSyncJob({
      jobId:job.id,
      syncDocument: async ({document}) => ({
        remoteUri:document.uri, contentHash:createHash("sha256").update(document.content).digest("hex"),
      }),
    }).finally(() => vi.unstubAllEnvs());
    expect(result).toMatchObject({status:"succeeded"});
    const projections = await prisma.publicKnowledgeProjectionItem.findMany({
      where:{publishedVersionId:version.id,knowledgeAssetId:{in:assets.map(asset => asset.id)}},
    });
    expect(projections).toHaveLength(2);
    const read = (representativeId:string) => prisma.$transaction(tx =>
      readPublishedKnowledgeByProjectionInTransaction(tx,representativeId,version.id,
        projections.map(row => row.id),["海棠灯","寄修","时限"]));
    const replies = await read(rep.id);
    expect(replies).toHaveLength(2);
    const found = replies.filter(reply => reply.text.includes("HTR-354"));
    expect(found).toHaveLength(1);
    expect(found[0]!.text).toContain(tail);
    expect(found[0]!.projectionId).toBe(projections.find(item => item.knowledgeAssetId === assets[1]!.id)?.id);
    expect(await read("onboarding-other")).toEqual([]);
  }, 40_000);

  it("only shows a handoff with a real receipt and keeps repeated requests in one thread", async () => {
    const { owner, rep } = await publish();
    const { context, source, item } = await registeredRequestVisitor(rep);
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const handoff = () => requestServiceHandoffs(context, source.id, {
      overflow: false, items: [{ ...item, summary: "想和本人交流", ruleIds: ["human"] }],
    });
    expect((await handoff()).results[0]?.status).toBe("entitlement_required");
    expect((await inbox())?.pending).toHaveLength(0);
    await prisma.representative.update({ where: { id: rep.id }, data: { handoffAccessMode: "FREE" } });
    expect((await handoff()).results[0]?.status).toBe("created");
    await handoff();
    expect((await inbox())?.pending).toMatchObject([{ kind: "handoff", reason: "希望与你本人交流" }]);
  });
  it("does not transfer to the same operator twice or close an unfinished task on return", async () => {
    const { owner, rep } = await publish();
    await prisma.representative.update({ where: { id: rep.id }, data: { handoffAccessMode: "FREE" } });
    const { context, source, item } = await registeredRequestVisitor(rep);
    await requestServiceHandoffs(context, source.id, {
      overflow: false, items: [{ ...item, summary: "请本人处理", ruleIds: ["human"] }],
    });
    const receipt = await prisma.handoffRequest.findFirstOrThrow({ where: { representativeId: rep.id } });
    const conversationId = receipt.conversationId!;
    const input = { conversationId, representativeSlug: rep.slug, operatorId: owner.id, operatorName: "委托人" };
    const take = () => assignConversationOperator(input);
    const release = () => returnConversationToAi(input);
    const complete = () => completeInboxHandoff(rep.slug, conversationId, receipt.id, owner.id);
    const snapshot = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    await expect(complete()).rejects.toThrow("请先接管");
    const [first, second] = await Promise.all([take(), take()]);
    expect(second.id).toBe(first.id);
    expect(await prisma.conversationAssignment.count({ where: { conversationId } })).toBe(1);
    await Promise.all([release(), release()]);
    expect(await prisma.conversationStateTransition.count({ where: { conversationId, reason: "operator_returned_to_ai" } })).toBe(1);
    expect((await snapshot())?.pending).toHaveLength(1);
    await take();
    await expect(complete()).rejects.toThrow("请先回复访客");
    expect((await snapshot())?.pending).toHaveLength(1);
    const stale = await prisma.message.create({ data: {
      conversationId, senderType: "OPERATOR", senderId: owner.id, text: "上一事项已回复。",
      clientMessageId: randomUUID(), deliveryStatus: "SENT", createdAt: new Date(receipt.createdAt.getTime() - 1000),
    } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    const waiting = await prisma.message.create({ data: {
      conversationId, senderType: "OPERATOR", senderId: owner.id, text: "正在确认。",
      clientMessageId: randomUUID(), deliveryStatus: "QUEUED",
    } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    await prisma.message.update({ where: { id: waiting.id }, data: { deliveryStatus: "FAILED" } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    await prisma.message.update({ where: { id: waiting.id }, data: { deliveryStatus: "SENT", failureCode: "delivery_unknown" } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    await prisma.message.update({ where: { id: waiting.id }, data: { deliveryStatus: "SENT", failureCode: null, senderId: randomUUID() } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    await prisma.message.update({ where: { id: waiting.id }, data: { senderId: owner.id, redactedAt: new Date() } });
    await expect(complete()).rejects.toThrow("请先回复访客");
    expect(stale.createdAt < receipt.createdAt).toBe(true);
    const reply = await sendOperatorConversationMessage({ ...input, text: "收到，已安排人工协助。" });
    expect(reply.deliveryStatus).toBe("SENT");
    await Promise.all([complete(), complete()]);
    expect((await snapshot())?.pending).toHaveLength(0);
    expect((await snapshot())?.handled).toHaveLength(1);
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } }))
      .toMatchObject({ state: "HUMAN_ACTIVE", assignedOperatorId: owner.id });
    await release();
    await complete(); // An already-completed retry stays idempotent after handback.
    expect((await snapshot())?.pending).toHaveLength(0);
  });

  it("C018 excludes an unsubmitted application from owner search, previews and pending counts", async () => {
    const { owner, rep } = await publish();
    const { context, source, item } = await registeredRequestVisitor(rep);
    const marker = "仅草稿" + randomUUID().slice(0, 8);
    // The submitted timeline event contains the summary, not the draft text.
    const submitted = "正式摘要" + randomUUID().slice(0, 8);
    const search = (text: string) => findConversationsContainingMessage(rep.slug, owner.id, text);
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const detail = (messageId?: string) =>
      getConversationDetailSnapshot(rep.slug, context.conversationId, owner.id, undefined, messageId);
    const before = await inbox();
    expect(await search("申请商品a八折")).toEqual([context.conversationId]);
    expect(await search(marker)).toEqual([]);
    const prep = await prepareInitialRequestTool(context, source.id, {
      overflow: false, items: [{ ...item, content: item.content + marker + submitted, summary: item.summary + submitted }],
    });
    const draft = await prisma.message.findFirstOrThrow({
      where: { conversationId: context.conversationId, clientMessageId: { startsWith: "service:draft:" + prep.id } },
    });
    expect(draft.text).toContain(marker);
    const after = await inbox();
    expect(after?.pending).toEqual(before?.pending);
    expect(after?.metrics).toEqual(before?.metrics);
    expect(after?.conversations[0]?.lastMessage).toBe(source.text);
    expect(JSON.stringify(after?.conversations)).not.toContain(marker);
    expect((await detail(draft.id))?.messages).toEqual([]);
    expect(JSON.stringify((await detail())?.messages)).not.toContain(marker);
    expect.soft(await search(marker)).toEqual([]);
    expect.soft(await search(submitted)).toEqual([]);

    const confirmed = await confirmInitialPreparation(context, { id: prep.id, revision: prep.revision });
    await publishConfirmedInitial(context, prep.id, confirmed.confirmationMessageId!);
    expect((await inbox())?.pending).toHaveLength(1);
    const receipt = (await detail())!.messages.find(m => m.text.includes(submitted))!;
    expect(receipt.id).not.toBe(draft.id);
    expect(await search(marker)).toEqual([]);
    expect(await search(submitted)).toEqual([context.conversationId]);
    await prisma.message.update({ where: { id: receipt.id }, data: { redactedAt: new Date() } });
    expect(await search(submitted)).toEqual([]);
  });

  it("C018 hides application clarification events but preserves visitor messages with similar IDs", async () => {
    const { owner, rep } = await publish();
    const { context, source, item, audience, audienceId } = await registeredRequestVisitor(rep);
    const { conversationId } = context;
    const question = "澄清哪一种" + randomUUID().slice(0, 8);
    const answer = "我们需要团队培训" + randomUUID().slice(0, 8);
    const before = await listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const prep = await prepareInitialRequestTool(context, source.id, { overflow: false, items: [item], question });
    const result = await answerClarification(context, { id: prep.id, revision: prep.revision, text: answer, key: randomUUID() });
    expect(result.runId).toBeTruthy();
    const history = await getPublicConversationHistory({ representativeSlug: rep.slug, audienceIdentityId: audience.id, audienceId });
    expect(history.messages.some(m => m.text === question)).toBe(true);
    expect(history.messages.some(m => m.id === result.messageId && m.text.includes(answer))).toBe(true);
    const search = (text: string) => findConversationsContainingMessage(rep.slug, owner.id, text);
    expect.soft(await search(question)).toEqual([]);
    expect.soft(await search(answer)).toEqual([]);
    const list = await listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    expect.soft(list?.conversations[0]?.lastMessage).toBe(source.text);
    expect.soft(list?.metrics.unread).toBe(before?.metrics.unread);
    expect.soft(list?.leads).toEqual([]);
    expect.soft(JSON.stringify(list)).not.toContain(answer);
    expect(list?.metrics.pending).toBe(0);
    const detail = await getConversationDetailSnapshot(rep.slug, conversationId, owner.id);
    expect.soft(detail?.messages.map(m => m.id)).toEqual([source.id]);
    expect.soft((await getConversationDetailSnapshot(rep.slug, conversationId, owner.id, undefined, result.messageId))?.messages).toEqual([]);
    const evidenceMessageId = result.messageId;
    expect.soft(await prisma.lead.count({ where: { evidenceMessageId } })).toBe(0);
    // Older builds could already have linked a lead and task to the draft reply.
    const lead = await prisma.lead.upsert({
      where: { evidenceMessageId }, update: {},
      create: { representativeId: rep.id, contactId: context.actor.contactId, conversationId, evidenceMessageId, title: "团队培训" },
    });
    await prisma.inboxTask.create({ data: {
      conversationId, messageId: evidenceMessageId, leadId: lead.id, sourceKey: randomUUID(), kind: "lead", title: lead.title, summary: answer,
    } });
    const historical = await listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    expect.soft(historical?.leads).toEqual([]);
    expect.soft(historical?.pending).toEqual([]);
    expect.soft(JSON.stringify(historical)).not.toContain(answer);
    await prisma.message.createMany({ data: [
      { conversationId, senderType: "AUDIENCE", clientMessageId: "service:draft:visitor", text: "普通访客发言" },
      { conversationId, senderType: "AUDIENCE", clientMessageId: "clarification:visitor", text: "对于“同前缀”的回答：普通聊天", content: { text: "普通聊天" } },
      { conversationId, senderType: "SYSTEM", clientMessageId: null, text: "历史系统通知" },
      { conversationId, senderType: "SYSTEM", clientMessageId: "service:draft:old", text: "历史私有草稿" },
    ] });
    expect(await search("普通访客发言")).toEqual([conversationId]);
    expect(await search("同前缀")).toEqual([conversationId]);
    expect(await search("历史系统通知")).toEqual([conversationId]);
    expect(await search("历史私有草稿")).toEqual([]);
  });

  it("shows confirmed applications only and delivers the owner decision exactly once", async () => {
    const { owner, rep, actor, version, rules } = await publish();
    const { context, source, item } = await registeredRequestVisitor(rep);
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const stamp = () => inboxListRevision(rep.slug, owner.id);
    const live = await readPublishedServiceBoundaries(rep.id, version.id);
    expect(resolveServiceBoundaryAction(live!, ["discount"])).toBe("approve");
    await setServiceBoundaryDraft(actor, { ...rules, boundaries: rules.boundaries.map(rule =>
      rule.id === "discount" ? { ...rule, action: "decline" } : rule) });
    expect(await readPublishedServiceBoundaries(rep.id, version.id)).toEqual(rules);
    const prep = await prepareInitialRequestTool(context, source.id, { overflow: false, items: [item] });
    expect((await inbox())?.pending).toEqual([]);
    const confirmed = await confirmInitialPreparation(context, { id: prep.id, revision: prep.revision });
    const before = await stamp();
    await publishConfirmedInitial(context, prep.id, confirmed.confirmationMessageId!);
    const submitted = await stamp();
    expect(submitted).not.toBe(before);
    const list = await inbox();
    expect(list?.pending).toHaveLength(1);
    const task = list!.pending[0]!;
    expect(task.boundary).toBe("特殊报价与折扣");
    const request = task.serviceRequest!;
    const respond = () => executeConversationRequestOperation({ actor, summarize: vi.fn(), generateOptions: vi.fn() },
      { operation: "select", id: request.id, selectedOptionId: "accept", text: "按申请执行" });
    await respond();
    await expect(respond()).rejects.toThrow("state_conflict");
    expect(await stamp()).not.toBe(submitted);
    const done = await inbox();
    expect(done?.pending).toEqual([]);
    expect(done?.handled).toMatchObject([{ id: task.id, status: "accept", reply: "按申请执行" }]);
    expect(await prisma.serviceRequestNotification.count({ where: { requestId: request.id } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: context.conversationId, text: { contains: "按申请执行" } } })).toBe(1);
  });
  async function fixture() {
    const {owner, rep, version} = await publish();
    const { currentId } = await prisma.workspaceVersion.findUniqueOrThrow({
      where: { versionId: version.id }, select: { currentId: true },
    });
    const audienceId = randomUUID(),
      identity = await prisma.audienceIdentity.create({
        data: { audienceKey: "web:" + audienceId },
      });
    const contact = await prisma.contact.create({
      data: {
        representativeId: rep.id,
        displayName: "来访者",
        audienceIdentityId: identity.id,
      },
    });
    const chat = await prisma.conversation.create({
      data: {
        representativeId: rep.id,
        contactId: contact.id,
        audienceIdentityId: identity.id,
        sourceChannel: "web",
        channel: "PRIVATE_CHAT",
        channelThreadId: buildWebConversationThreadId(audienceId),
        episodes: {
          create: { sequence: 1, representativeVersionId: version.id, workspaceSnapshotId: currentId },
        },
        channelBindings: {
          create: { kind: "WEB", externalConversationId: randomUUID() },
        },
      },
      include: { episodes: true },
    });
    const episodeId = chat.episodes[0]!.id;
    const act = (a: Parameters<typeof performInboxAction>[3]) =>
      performInboxAction(rep.slug, chat.id, owner.id, a);
    const history = () =>
      getPublicConversationHistory({
        representativeSlug: rep.slug,
        audienceIdentityId: identity.id,
        audienceId,
      });
    return { owner, rep, chat, episodeId, act, history };
  }
  it.each(["matrix", "telegram"])("C018 requires a real %s receipt to finish an inbox item", async sourceChannel => {
    const { owner, chat, episodeId } = await fixture();
    await prisma.conversation.update({ where: { id: chat.id }, data: { sourceChannel } });
    const reply = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "OPERATOR", senderId: owner.id, deliveryStatus: "SENT",
      text: "这周可以安排", clientMessageId: randomUUID(),
    } });
    const check = () => prisma.$transaction(tx => requireDeliveredInboxReply(tx, chat.id, owner.id, new Date(0)));
    await expect.soft(check()).rejects.toThrow("送达");
    await prisma.message.update({ where: { id: reply.id }, data: { externalMessageId: "   " } });
    await expect.soft(check()).rejects.toThrow("送达");
    await prisma.message.update({ where: { id: reply.id }, data: { externalMessageId: sourceChannel === "matrix" ? "$notice" : "123" } });
    await check();
  });

  it.each(["draft", "clarification"])("C018 rejects feedback on a private %s even with a known message ID", async type => {
    const { chat, episodeId, act } = await fixture();
    const original = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "REPRESENTATIVE", deliveryStatus: "SENT",
      text: "访客独有的申请内容", clientMessageId: `service:${type}:${randomUUID()}:1`,
    } });
    for (const action of ["suggestion", "correction"] as const) {
      await expect.soft(act({ action, messageId: original.id, requestKey: randomUUID(),
        revision: 0, text: "错误覆盖", note: "" })).rejects.toMatchObject({ status: 409 });
    }
    expect(await prisma.inboxFeedback.count({ where: { messageId: original.id } })).toBe(0);
    expect(await prisma.message.count({ where: { conversationId: chat.id } })).toBe(1);
  });

  it("C018 rejects stale actions targeting private clarification evidence", async () => {
    const { rep, chat, episodeId, act } = await fixture();
    const evidence = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "AUDIENCE", deliveryStatus: "SENT",
      content: { serviceRequest: { type: "clarification_answer" } }, text: "私有回复",
    } });
    await expect.soft(recordWorkbenchApproval({ conversationId: chat.id, messageId: evidence.id, ruleId: "discount" }))
      .rejects.toMatchObject({ status: 409 });
    const lead = await prisma.lead.create({ data: {
      representativeId: rep.id, contactId: chat.contactId, conversationId: chat.id,
      evidenceMessageId: evidence.id, title: "历史线索", source: "访客消息",
    } });
    const task = await prisma.inboxTask.create({ data: {
      conversationId: chat.id, messageId: evidence.id, kind: "approval", sourceKey: randomUUID(),
      title: "历史事项", summary: "旧页面",
    } });
    await expect.soft(act({ action: "promote", leadId: lead.id })).rejects.toMatchObject({ status: 404 });
    await expect.soft(act({ action: "decide", taskId: task.id, outcome: "accept", text: "不应发出" }))
      .rejects.toMatchObject({ status: 404 });
    expect(await prisma.inboxTask.count({ where: { conversationId: chat.id } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: chat.id } })).toBe(1);
  });

  it("C018 never falls back to expired messages or their mirrored turns", async () => {
    const { owner, rep, chat, episodeId } = await fixture();
    const text = "最后一条过期消息" + randomUUID().slice(0, 8);
    const preview = async () => (await listConversationInboxSnapshot(rep.slug, owner.id, owner.id))?.conversations[0];
    const detail = (id?: string) => getConversationDetailSnapshot(rep.slug, chat.id, owner.id, undefined, id);
    const search = () => findConversationsContainingMessage(rep.slug, owner.id, text);
    await prisma.conversationTurn.create({ data: { conversationId: chat.id, direction: "inbound", messageText: text } });
    expect((await preview())?.lastMessage).toBe(text);
    expect((await detail())?.messages[0]?.text).toBe(text);
    expect.soft(await search()).toEqual([chat.id]);
    const expired = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "AUDIENCE", deliveryStatus: "SENT", text, retentionExpiresAt: new Date(0),
    } });
    expect(await search()).toEqual([]);
    expect.soft((await preview())?.lastMessage).toBe("No messages yet");
    expect.soft((await detail())?.messages).toEqual([]);
    expect.soft((await detail(expired.id))?.messages).toEqual([]);
    const prior = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "AUDIENCE", text: "前一条可见消息", createdAt: new Date(0),
    } });
    expect((await preview())?.lastMessage).toBe(prior.text);
    expect((await detail())?.messages.map(m => m.id)).toEqual([prior.id]);
  });

  it("C018 searches corrections only within the visible reply, representative and owner", async () => {
    const { owner, rep, chat, episodeId, act } = await fixture();
    const original = "原答复" + randomUUID().slice(0, 8);
    const corrected = "正式修正" + randomUUID().slice(0, 8);
    const target = await prisma.message.create({ data: {
      conversationId: chat.id, episodeId, senderType: "REPRESENTATIVE", deliveryStatus: "SENT", text: original,
    } });
    await act({ action: "correction", messageId: target.id, revision: 0, requestKey: randomUUID(), text: corrected, note: "" });
    const search = (text: string) => findConversationsContainingMessage(rep.slug, owner.id, text);
    expect(await search(corrected)).toEqual([chat.id]);
    expect(await findConversationsContainingMessage(rep.slug, randomUUID(), corrected)).toEqual([]);
    expect(await findConversationsContainingMessage("other-" + rep.slug, owner.id, corrected)).toEqual([]);
    const where = { id: target.id };
    const feedback = await prisma.inboxFeedback.findFirstOrThrow({ where: { messageId: target.id, kind: "correction" } });
    expect(feedback.noticeId).toBeTruthy();
    // Unlike Web placeholders, external notices carry the correction in plain text.
    await prisma.message.update({ where: { id: feedback.noticeId! }, data: {
      text: "委托人修正了一条回复。\n" + corrected,
    } });
    const assertHidden = async () => {
      expect.soft(await search(corrected)).toEqual([]);
      expect.soft(JSON.stringify(await listConversationInboxSnapshot(rep.slug, owner.id, owner.id))).not.toContain(corrected);
      const thread = await getConversationDetailSnapshot(rep.slug, chat.id, owner.id, undefined, feedback.noticeId!);
      expect.soft(thread?.messages).toEqual([]);
    };
    for (const data of [
      { deliveryStatus: "PROCESSING" as const },
      { deliveryStatus: "SENT" as const, failureCode: "delivery_failed" },
      { failureCode: null, retentionExpiresAt: new Date(0) },
      { retentionExpiresAt: null, redactedAt: new Date() },
    ]) {
      await prisma.message.update({ where, data });
      await assertHidden();
    }
    await prisma.message.update({ where, data: { redactedAt: null } });
    expect(await search(corrected)).toEqual([chat.id]);
    await prisma.message.update({ where, data: { clientMessageId: "service:draft:historical" } });
    expect.soft(await search(corrected)).toEqual([]);
    const detail = await getConversationDetailSnapshot(rep.slug, chat.id, owner.id);
    expect.soft(JSON.stringify(detail)).not.toContain(original);
    expect.soft(JSON.stringify(detail)).not.toContain(corrected);
    const byNotice = await getConversationDetailSnapshot(rep.slug, chat.id, owner.id, undefined, feedback.noticeId!);
    expect.soft(byNotice?.messages).toEqual([]);
    await prisma.message.update({ where, data: { clientMessageId: null, deliveryStatus: "CANCELED" } });
    expect.soft(await search(corrected)).toEqual([]);
    await prisma.message.update({ where, data: { deliveryStatus: "SENT", retentionExpiresAt: new Date(0) } });
    expect(await search(original)).toEqual([]);
    expect(await search(corrected)).toEqual([]);
    await prisma.message.update({ where, data: { retentionExpiresAt: null, redactedAt: new Date() } });
    expect(await search(original)).toEqual([]);
    expect(await search(corrected)).toEqual([]);
  });

  it("preserves original replies, isolates private suggestions and pins each notice to its revision", async () => {
    const { owner, rep, chat, episodeId, act, history } = await fixture();
    const target = await prisma.message.create({
      data: {
        conversationId: chat.id,
        episodeId,
        senderType: "REPRESENTATIVE",
        deliveryStatus: "SENT",
        text: "有效期七天",
      },
    });
    const suggestion = {
      action: "suggestion" as const,
      messageId: target.id,
      revision: 0,
      requestKey: randomUUID(),
      text: "",
      note: "内部建议不要公开",
    };
    await act(suggestion);
    expect(JSON.stringify(await history())).not.toContain(suggestion.note);
    expect(
      await prisma.message.count({ where: { conversationId: chat.id } }),
    ).toBe(1);
    const fix = {
      action: "correction" as const,
      messageId: target.id,
      revision: 0,
      requestKey: randomUUID(),
      text: "有效期三十天",
      note: "此处已更新",
    };
    await expect(
      performInboxAction(rep.slug, chat.id, "other", fix),
    ).rejects.toThrow();
    await expect(act({ ...fix, text: target.text! })).rejects.toThrow();
    const [a, b] = await Promise.all([act(fix), act(fix)]);
    expect(a.id).toBe(b.id);
    await expect(
      act({ ...fix, text: "过期草稿", requestKey: randomUUID() }),
    ).rejects.toThrow("刚刚更新");
    await act({
      ...fix,
      revision: 1,
      text: "有效期六十天",
      requestKey: randomUUID(),
    });
    const pub = await history();
    expect(pub.messages).toHaveLength(3);
    expect(pub.messages.find((m) => m.id === target.id)).toMatchObject({
      text: "有效期六十天",
      corrected: true,
    });
    expect(
      pub.messages
        .filter((m) => m.correctionNotice)
        .map((m) => m.correctionNotice),
    ).toMatchObject([
      { sequence: 1, before: "有效期七天", after: "有效期三十天" },
      { sequence: 2, before: "有效期三十天", after: "有效期六十天" },
    ]);
    expect(JSON.stringify(pub)).not.toContain(suggestion.note);
    const detail = await getConversationDetailSnapshot(
      rep.slug,
      chat.id,
      owner.id,
    );
    expect(
      detail?.messages.find((m) => m.id === target.id)?.feedback,
    ).toHaveLength(3);
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: target.id } }))
        .text,
    ).toBe("有效期七天");
    await prisma.message.update({
      where: { id: target.id },
      data: { redactedAt: new Date() },
    });
    expect(JSON.stringify(await history())).not.toContain("有效期");
  });
  it("keeps approvals and commercial leads independent of conversation control", async () => {
    const { rep, owner, chat, episodeId, act, history } = await fixture();
    const inbound = (text: string) =>
      acceptInboundConversationMessage({
        conversationId: chat.id,
        representativeSlug: rep.slug,
        channel: "web",
        text,
        clientMessageId: randomUUID(),
        queueGeneration: false,
      });
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    await inbound("普通价格是多少？");
    const cursor = (await inbox())!.conversations[0]!.readCursor!;
    await inbound("我们需要团队培训");
    expect(await findConversationsContainingMessage(rep.slug, owner.id, "普通价格")).toEqual([chat.id]);
    expect(await findConversationsContainingMessage(rep.slug, randomUUID(), "普通价格")).toEqual([]);
    const read = (readCursor: string) => markConversationRead({
      conversationId: chat.id, representativeSlug: rep.slug, operatorId: owner.id, readCursor,
    });
    expect((await read(cursor)).readAt).toBeNull();
    const updated = (await inbox())!;
    expect(updated.metrics.unread).toBeGreaterThan(0);
    await read(updated.conversations[0]!.readCursor!);
    expect((await inbox())?.metrics.unread).toBe(0);
    const lead = await prisma.lead.findFirstOrThrow({
      where: { conversationId: chat.id },
    });
    expect(lead.evidenceMessageId).toBeTruthy();
    expect(
      await prisma.inboxTask.count({ where: { conversationId: chat.id } }),
    ).toBe(0);
    const promo = { action: "promote" as const, leadId: lead.id };
    expect(
      (await Promise.all([act(promo), act(promo)])).map((r) => r.id)[0],
    ).toBe((await act(promo)).id);
    await act({ action: "ignore", leadId: lead.id });
    expect((await inbox())?.metrics.activeLeads).toBe(0);
    await act({ action: "restore", leadId: lead.id });
    expect((await inbox())?.metrics.activeLeads).toBe(1);
    expect(
      await prisma.handoffRequest.count({ where: { conversationId: chat.id } }),
    ).toBe(0);
    const request = await prisma.message.create({
      data: {
        conversationId: chat.id,
        episodeId,
        senderType: "AUDIENCE",
        text: "下周培训能给八折吗？",
        deliveryStatus: "SENT",
      },
    });
    const make = (ruleId: string) =>
      recordWorkbenchApproval({
        conversationId: chat.id,
        messageId: request.id,
        ruleId,
      });
    await expect(make("human")).rejects.toThrow();
    const id = await make("discount");
    expect(await make("discount")).toBe(id);
    const appointment = await make("appointment");
    const decide = {
      action: "decide" as const,
      taskId: id,
      outcome: "accept" as const,
      text: "本次培训可以按八折结算。",
    };
    await Promise.all([act(decide), act(decide)]);
    await expect(act({ ...decide, outcome: "decline" })).rejects.toThrow(
      "已由委托人处理",
    );
    await act({
      action: "decide",
      taskId: appointment,
      outcome: "decline",
      text: "这周无法安排会议。",
    });
    const snap = await listConversationInboxSnapshot(
      rep.slug,
      owner.id,
      owner.id,
    );
    expect(snap?.handled?.map((t) => t.status).sort()).toEqual([
      "accept",
      "decline",
    ]);
    expect(snap?.pending.map((t) => t.kind)).toEqual(["lead"]);
    expect(snap?.leads[0]?.evidence?.text).toBe("我们需要团队培训");
    expect(
      (await history()).messages
        .filter((m) => m.senderType === "operator")
        .map((m) => m.text),
    ).toEqual([decide.text, "这周无法安排会议。"]);
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: chat.id },
      }),
    ).toBe(0);
    expect(
      await prisma.conversation.findUniqueOrThrow({ where: { id: chat.id } }),
    ).toMatchObject({ state: chat.state });

    const operator = { representativeSlug: rep.slug, conversationId: chat.id, operatorId: owner.id, operatorName: owner.displayName };
    const finish = () => act({ action: "finish_lead", taskId: snap!.pending[0]!.id });
    await expect(finish()).rejects.toThrow("请先接管");
    await prisma.representative.update({ where: { id: rep.id }, data: { handoffAccessMode: "FREE" } });
    await assignConversationOperator(operator);
    // Earlier approvals were sent as OPERATOR but do not constitute a conversation reply.
    await expect(finish()).rejects.toThrow("请先回复访客");
    const manual = { ...operator, clientMessageId: randomUUID(), text: "培训报价已确认。" };
    const delivered = await sendOperatorConversationMessage(manual);
    expect((await sendOperatorConversationMessage(manual)).id).toBe(delivered.id);
    await Promise.all([finish(), finish()]);
    expect((await inbox())?.pending).toHaveLength(0);
    expect((await inbox())?.handled).toHaveLength(3);
    await returnConversationToAi(operator);
    await finish();
  });
});
