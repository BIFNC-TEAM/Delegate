import { publishWorkbenchRelease, restoreWorkbenchRelease, reviewWorkbenchRelease } from "./workbench-release-fixture";
import { listPublicWorkbenchRepresentatives } from "../src/public-representative-directory";
import { getPublicRepresentativeRuntime } from "../src/representative-setup";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOwnerDialogChange, createRepresentative, getRepresentativeSetupSnapshot, listRepresentativeDirectoryItems, saveRepresentativeChannelDraft, updateRepresentativeSetup } from "../src/representative-setup";
import {getOwnerRepresentativeBillingCatalog, archiveOwnerBillingProduct, restoreOwnerBillingProduct, publishOwnerBillingPriceVersion} from "../src/owner-billing-products";
import { prisma } from "../src/prisma";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { publishRepresentativeVersion, getRepresentativeOperationsSnapshot } from "../src/conversation-platform";
import {prepareWorkbenchPublication,syncWorkbenchPublishedLinks} from "../src/workbench-publication";
import { workbenchRetrieval } from "../src/workbench-retrieval";
import { readWorkspaceDraft, readWorkspaceTone, saveWorkspaceDraft, saveWorkspaceTone, trialAgentsPrompt } from "../src/workspace/editor";
import { updateAgentsForm } from "../src/workspace/agents";
import { readPatch, savePatch } from "../src/workspace/patches";
import { readSkillSetup, setDefaultSkill } from "../src/workspace/skill-defaults";
import { bindAtCurrentRevision, textInstallFixture } from "./workspace-skill-fixture";

const enabled = process.env.DELEGATE_ONBOARDING_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !url.pathname.endsWith("_test")) throw new Error("isolated_test_database_required");
}
(enabled ? describe : describe.skip)("onboarding against PostgreSQL", () => {
  afterAll(() => prisma.$disconnect());
  it("creates once under concurrent retries, remains private, persists fields and rejects foreign reuse", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "真实测试昵称" } });
    const foreign = await prisma.owner.create({ data: { displayName: "另一个账号" } });
    const onboarding = { version: 1 as const, requestId: randomUUID(), step: 3, fields: ["产品" as const], customField: "", name: "测试顾问", services: "整理产品需求", tone: 2, avatarUrl: "" };
    const input = { ownerName: "不能伪造昵称", representativeName: onboarding.name, onboarding };
    const [a, b] = await Promise.all([createRepresentative(input, { ownerId: owner.id }), createRepresentative(input, { ownerId: owner.id })]);
    expect(a.id).toBe(b.id); expect(a.slug).toMatch(/^[1-9][0-9]{6}$/);
    expect(a.ownerName).toBe(owner.displayName); expect(a.languages).toEqual(["zh", "en"]);
    expect(a.tagline).toBe(onboarding.services); expect(a.knowledgePack.identitySummary).toContain(owner.displayName);
    expect(a.publicMode).toBe(false);
    const scope={ownerId:owner.id,representativeSlug:a.slug};
    const metadata=()=>({...scope,requestId:randomUUID(),idempotencyKey:randomUUID()});
    const catalog=await getOwnerRepresentativeBillingCatalog(scope);
    expect(catalog.representative).toMatchObject({freeReplyLimit:4,handoffAccessMode:"PACKAGE_REQUIRED"});
    expect(catalog.products.map(p=>[p.name,p.activePriceVersion?.amountMinor,p.activePriceVersion?.entitlementUnits])).toEqual([
      ["基础服务包",500,500],["进阶服务包",1900,2000],["专业服务包",4900,5000]
    ]);
    const pro=catalog.products[2]!;
    expect(pro.activePriceVersion).toMatchObject({handoffUnits:2,handoffValidityDays:30,handoffServiceLevel:"PRIORITY"});
    const advanced = catalog.products[1]!;
    await publishOwnerBillingPriceVersion({ ...metadata(), productId: advanced.id, priceVersion: {
      expectedRevision: advanced.revision, expectedActivePriceVersionId: advanced.activePriceVersion!.id,
      price: { amountMinor: 1900, entitlementUnits: 2000, handoffAllowance: "LIMITED",
        handoffUnits: 1, handoffValidityDays: 7, handoffServiceLevel: "STANDARD" },
    } });
    const changed=await publishOwnerBillingPriceVersion({...metadata(),productId:pro.id,priceVersion:{expectedRevision:pro.revision,expectedActivePriceVersionId:pro.activePriceVersion!.id,price:{amountMinor:5100,entitlementUnits:5000,handoffAllowance:"NONE"}}});
    const archived=await archiveOwnerBillingProduct({...metadata(),productId:pro.id,archive:{expectedRevision:changed.revision}});
    await expect(prisma.billingProduct.update({
      where: { id: pro.id },
      data: { status: "ACTIVE", revision: { increment: 1 } },
    })).rejects.toThrow("without a new active price");
    const restore={...metadata(),productId:pro.id,restore:{expectedRevision:archived.revision}};
    const active=await restoreOwnerBillingProduct(restore);
    expect(active.activePriceVersion).toMatchObject({
      version: 3, amountMinor: 5100, entitlementUnits: 5000, handoffAllowance: "NONE", status: "ACTIVE",
    });
    expect(active.activePriceVersion!.id).not.toBe(changed.activePriceVersion!.id);
    expect(active.priceVersions.slice(1)).toEqual(archived.priceVersions);
    expect(active.priceVersions[2]).toMatchObject({amountMinor:4900,status:"RETIRED",handoffUnits:2});
    const replay = await restoreOwnerBillingProduct(restore);
    expect(replay.revision).toBe(active.revision);
    expect(replay.priceVersions).toEqual(active.priceVersions);
    const row = await prisma.representative.findUniqueOrThrow({ where: { id: a.id } });
    expect(row).toMatchObject({ lifecycleState: "CONFIGURING", publicMode: false, activeVersionId: null });
    expect(await prisma.workspaceRevision.count({ where: {
      ownerId: owner.id, representativeId: a.id, stream: `agents:rep:${a.id}`,
    } })).toBe(1);
    expect(await prisma.representative.count({ where: { ownerId: owner.id } })).toBe(1);
    await expect(createRepresentative(input, { ownerId: foreign.id })).rejects.toMatchObject({ statusCode: 409 });
    const saved = await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: a.slug, input: { ...a, tagline: "更新后的产品服务" }, syncOpenViking: false });
    expect((await getRepresentativeSetupSnapshot(a.slug))?.tagline).toBe(saved.tagline);
    expect((await listRepresentativeDirectoryItems(owner.id))[0]?.tagline).toBe(saved.tagline);
    expect(await listRepresentativeDirectoryItems(foreign.id)).toEqual([]);
    await expect(updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: a.slug, input: { ...saved, name: "名".repeat(61) }, syncOpenViking: false })).rejects.toThrow("字数上限");
    await expect(updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: a.slug, input: { ...saved, avatarUrl: "https://untrusted.example/avatar.jpg" }, syncOpenViking: false })).rejects.toThrow("Invalid avatar reference");
    const settings = defaultKnowledgeSettings();
    const asset=await prisma.knowledgeAsset.create({data:{ownerId:owner.id,kind:"TEXT",title:"草稿关联测试",status:"READY",checksum:"test-checksum"}});
    settings.files=[{id:asset.id,allowDownload:true}];
    settings.boundaries[0]!.action = "decline";
    const staged=await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(),representativeSlug:a.slug,input:{...saved,knowledgeSettings:settings},syncOpenViking:false});
    expect((await getRepresentativeSetupSnapshot(a.slug))?.knowledgeSettings).toEqual(settings);
    expect(await prisma.knowledgeAssetRepresentative.count({where:{representativeId:a.id}})).toBe(0);
    await expect(updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(),representativeSlug:a.slug,input:{...staged,knowledgeSettings:{...settings,files:[{id:"foreign-or-missing",allowDownload:true}]}},syncOpenViking:false})).rejects.toThrow("不可用");
    await expect(updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(),representativeSlug:a.slug,input:{...staged,knowledgeSettings:{...settings,featuredFaqIds:["missing-faq"]}},syncOpenViking:false})).rejects.toThrow("展示项");
    await expect(publishWorkbenchRelease({representativeSlug:a.slug,publishedBy:owner.id,ownerId:owner.id})).rejects.toThrow("尚未启用");
    const channels = {publicMode: true, groupActivation: "always" as const};
    const beforeChannels = await prisma.representative.findUniqueOrThrow({where: {id: a.id}});
    const channelDraft = await saveRepresentativeChannelDraft(a.slug, staged.knowledgePackRevision, channels, owner.id);
    expect(channelDraft.knowledgeSettings).toEqual({...settings, channels});
    expect((await getRepresentativeSetupSnapshot(a.slug))?.knowledgeSettings?.channels).toEqual(channels);
    expect(await prisma.representative.findUniqueOrThrow({where: {id: a.id}})).toEqual(beforeChannels);
    await expect(saveRepresentativeChannelDraft(a.slug, staged.knowledgePackRevision, {...channels, publicMode: false}, owner.id)).rejects.toMatchObject({code: "KNOWLEDGE_PACK_CONFLICT"});
    expect((await getRepresentativeSetupSnapshot(a.slug))?.knowledgeSettings?.channels).toEqual(channels);
    // Exercise the future publication transaction without bypassing the runtime release gate.
    await expect(prisma.$transaction(async tx=>{
      const prepared=await prepareWorkbenchPublication(tx,{representativeId:a.id,ownerId:owner.id,settings,faq:staged.knowledgePack.faq});
      expect(prepared.links[0]?.asset.checksum).toBe("test-checksum");
      await syncWorkbenchPublishedLinks(tx,{id:a.id,slug:a.slug,ownerId:owner.id},prepared);
      expect(await tx.knowledgeAssetRepresentative.count({where:{representativeId:a.id,enabled:true,usageMode:"QA_SOURCE"}})).toBe(1);
      throw new Error("test rollback");
    })).rejects.toThrow("test rollback");
    expect(await prisma.knowledgeAssetRepresentative.count({where:{representativeId:a.id}})).toBe(0);
  });
  async function historicalWizard(lifecycleState: "DRAFT" | "CONFIGURING") {
    const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "迁移前创建者" } });
    const requestId = randomUUID();
    const id = `onboarding-${requestId}`;
    const slug = String(randomInt(1_000_000, 10_000_000));
    const title = "原有顾问";
    const original = await prisma.representative.create({ data: {
      id, slug, ownerId, lifecycleState, publicMode: false, accessMode: "FREE",
      displayName: title, roleSummary: "迁移前服务", tone: "简洁", languages: ["zh"],
      handoffPrompt: "请联系创建者", freeScope: [], paywalledIntents: [], allowedSkills: [], actionGate: {},
      knowledgePack: { create: { identitySummary: "原有顾问简介", faq: [], materials: [], policies: [] } },
    } });
    return { ownerId, displayName, requestId, title, id, slug, original };
  }
  it("C018 preserves a configured historical wizard's task role across dialog intro edits", async () => {
    const { ownerId, slug, id, original } = await historicalWizard("CONFIGURING");
    const target = { ownerId, slug };
    const before = await readWorkspaceDraft(target);
    expect(before.representative.text).toContain(original.roleSummary);
    const revision = (await getRepresentativeSetupSnapshot(slug))!.knowledgePackRevision;
    const edit = (revision: number, value: string) => applyOwnerDialogChange({
      ...target, revision, activeVersion: 0, change: { kind: "intro", value },
    });
    const count = () => prisma.workspaceRevision.count({ where: { ownerId, representativeId: id } });
    await expect(edit(revision + 1, "过期建议")).rejects.toMatchObject({ statusCode: 409 });
    expect(await count()).toBe(0);
    const first = await edit(revision, "对外介绍一");
    expect(first.tagline).toBe("对外介绍一");
    const pinned = await readWorkspaceDraft(target);
    expect(pinned.representative.text).toBe(before.representative.text);
    expect(pinned.selection).toEqual(before.selection);
    const next = await edit(first.knowledgePackRevision, "对外介绍二");
    expect(next.tagline).toBe("对外介绍二");
    expect(await count()).toBe(1);
    expect(await readWorkspaceDraft(target)).toEqual(pinned);
  });
  it("C018 keeps a configured pre-receipt wizard's initial instructions when first saving a public edit", async () => {
    const { ownerId, slug, original } = await historicalWizard("CONFIGURING");
    const draft = await getRepresentativeSetupSnapshot(slug);
    if (!draft) throw new Error("Missing historical setup");
    const params = { representativeSlug: slug, changedBy: ownerId, operationId: randomUUID(), syncOpenViking: false };
    const input = { ...draft, name: "仅更新公开昵称" };
    await expect(updateRepresentativeSetup({ ...params, input: { ...input, tone: "不能通过旧列更改" } }))
      .rejects.toMatchObject({ statusCode: 409, code: "WORKSPACE_CONFLICT" });
    await updateRepresentativeSetup({ ...params, input });
    const { representative } = await readWorkspaceDraft({ ownerId, slug });
    expect(representative.text).toContain(original.displayName);
    expect(representative.text).toContain(original.tone);
    expect(representative.text).not.toContain(input.name);
  });
  it("C018 requires an explicit setup save for a pre-receipt wizard draft and never recreates it", async () => {
    const { ownerId, displayName, requestId, title, id, slug, original } = await historicalWizard("DRAFT");
    const input = { ownerName: displayName, representativeName: title, onboarding: {
      version: 1 as const, requestId, step: 3, fields: ["产品" as const], customField: "",
      name: title, services: "另一项服务", tone: 2, avatarUrl: "",
    } };
    const scope = { ownerId, representativeSlug: slug };
    const target = { ...scope, publishedBy: ownerId };
    const where = { representativeId: id };
    await expect(createRepresentative(input, { ownerId })).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.representative.findMany({ where: { ownerId } })).toEqual([original]);
    expect(await prisma.workspaceReceipt.count({ where: { ownerId } })).toBe(0);
    expect(await prisma.workspaceRevision.count({ where })).toBe(0);
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await expect(reviewWorkbenchRelease(target)).rejects.toMatchObject({ code: "WORKSPACE_SETUP_INCOMPLETE" });
      const draft = await applyOwnerDialogChange({
        slug, ownerId, activeVersion: 0, revision: (await getRepresentativeSetupSnapshot(slug))!.knowledgePackRevision,
        change: { kind: "intro", value: "待确认的公开介绍" },
      });
      expect(await prisma.workspaceRevision.count({ where })).toBe(0);
      await expect(reviewWorkbenchRelease(target)).rejects.toMatchObject({ code: "WORKSPACE_SETUP_INCOMPLETE" });
      const save = { representativeSlug: slug, changedBy: ownerId, operationId: randomUUID(),
        syncOpenViking: false, input: { ...draft, tagline: "创建者确认的服务", tone: "首次确认的语气" } };
      await updateRepresentativeSetup(save);
      await updateRepresentativeSetup(save);
      expect(await prisma.workspaceRevision.count({ where })).toBe(1);
      const { text } = (await readWorkspaceDraft({ ownerId, slug })).representative;
      expect(text).toContain(save.input.tone);
      expect(text).toContain(save.input.tagline);
      expect(text).not.toContain(draft.tagline);
      await expect(reviewWorkbenchRelease(target)).resolves.toMatchObject({ previewId: expect.any(String) });
      expect(await prisma.representative.findUniqueOrThrow({ where: { id } })).toMatchObject({
        lifecycleState: "CONFIGURING", activeVersionId: null, publicMode: false,
      });
      expect(await prisma.representativeVersion.count({ where })).toBe(0);
      expect(await prisma.billingProduct.count({ where })).toBe(0);
      await expect(createRepresentative(input, { ownerId })).rejects.toMatchObject({ statusCode: 409 });
    } finally { vi.unstubAllEnvs(); }
  });
  it("C018 applies only the owner's confirmed change, guarding against stale drafts and versions", async () => {
    const owner = await prisma.owner.create({
      data: { displayName: "管理对话测试" },
    });
    const foreign = await prisma.owner.create({
      data: { displayName: "其他创建者" },
    });
    const onboarding = {
      version: 1 as const,
      requestId: randomUUID(),
      step: 3,
      fields: ["产品" as const],
      customField: "",
      name: "配置助手",
      services: "整理需求",
      tone: 2,
      avatarUrl: "",
    };
    const rep = await createRepresentative(
      {
        ownerName: owner.displayName,
        representativeName: onboarding.name,
        onboarding,
      },
      { ownerId: owner.id },
    );
    const base = {
      ownerId: owner.id,
      slug: rep.slug,
      revision: rep.knowledgePackRevision,
      activeVersion: 0,
    };
    const value = { kind: "intro" as const, value: "产品咨询和需求评审" };
    await expect(
      applyOwnerDialogChange({ ...base, ownerId: foreign.id, change: value }),
    ).rejects.toThrow();
    await expect(
      applyOwnerDialogChange({ ...base, activeVersion: 1, change: value }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const simultaneous = await Promise.allSettled(
      [1, 2].map(() => applyOwnerDialogChange({ ...base, change: value })),
    );
    expect(simultaneous.filter((r) => r.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(simultaneous.find((r) => r.status === "rejected")).toMatchObject({
      reason: { statusCode: 409 },
    });
    const updated = await getRepresentativeSetupSnapshot(rep.slug);
    expect(updated).toMatchObject({
      tagline: value.value,
      tone: rep.tone,
      knowledgePackRevision: base.revision + 1,
      knowledgePack: rep.knowledgePack,
    });
    const target = { ownerId: owner.id, slug: rep.slug };
    const valueTone = "简洁直接，先说重点。";
    await expect(applyOwnerDialogChange({
      ...base,
      revision: updated!.knowledgePackRevision,
      change: { kind: "tone", value: valueTone },
    })).rejects.toMatchObject({ statusCode: 409, code: "WORKSPACE_CONFLICT" });
    const previous = await readWorkspaceTone(target);
    expect(previous).toMatchObject({ value: rep.tone, source: "representative", editable: true });
    const saved = await saveWorkspaceTone(target, {
      value: valueTone, expectedRevision: previous.revision, operationId: randomUUID(),
    });
    expect((await readWorkspaceDraft(target)).representative).toMatchObject({
      revisionId: saved.revisionId, text: expect.stringContaining(valueTone),
    });
    expect(await readWorkspaceTone(target)).toMatchObject({ value: valueTone, source: "representative" });
    const boundary = await applyOwnerDialogChange({
      ...base,
      revision: updated!.knowledgePackRevision,
      change: { kind: "boundary", ruleId: "discount", action: "decline" },
    });
    expect(
      boundary.knowledgeSettings?.boundaries.find((r) => r.id === "appointment")
        ?.action,
    ).toBe("approve");
    expect(
      boundary.knowledgeSettings?.boundaries.find((r) => r.id === "discount")
        ?.action,
    ).toBe("decline");
    const item = {
      kind: "faq" as const,
      id: randomUUID(),
      question: "能打折吗？",
      answer: "当前不提供折扣。",
    };
    const faq = await applyOwnerDialogChange({
      ...base,
      revision: boundary.knowledgePackRevision,
      change: item,
    });
    expect(faq).toMatchObject({
      tagline: value.value,
      tone: rep.tone,
      knowledgeSettings: {
        featuredFaqIds: [],
        boundaries: boundary.knowledgeSettings?.boundaries,
        faqSources: { [item.id]: "创建者对话整理" },
      },
    });
    expect(faq.knowledgePack.faq).toContainEqual({
      kind: "faq",
      id: item.id,
      title: item.question,
      summary: item.answer,
    });
    await expect(
      applyOwnerDialogChange({
        ...base,
        revision: faq.knowledgePackRevision,
        change: { ...item, id: randomUUID(), question: " " + item.question },
      }),
    ).rejects.toThrow("已存在");
    expect(
      (await getRepresentativeSetupSnapshot(rep.slug))?.knowledgePackRevision,
    ).toBe(faq.knowledgePackRevision);
    expect((await readWorkspaceTone(target)).value).toBe(valueTone);
    expect(
      await prisma.representativeVersion.count({
        where: { representativeId: rep.id },
      }),
    ).toBe(0);
  });
  it("applies channels only on release, removes private links and restores the selected version", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "发布测试创建者" } });
    const onboarding = {version:1 as const, requestId:randomUUID(), step:3, fields:["产品" as const], customField:"",
      name:"产品顾问",services:"协助产品评审",tone:2,avatarUrl:""};
    const rep = await createRepresentative({ownerName:owner.displayName, representativeName:onboarding.name,onboarding}, {ownerId:owner.id});
    const scope = {ownerId:owner.id, representativeSlug:rep.slug};
    const args = { ...scope, publishedBy:owner.id };
    const visible = async () => (await listPublicWorkbenchRepresentatives()).find(card => card.slug === rep.slug);
    const publicState = async () => (await getPublicRepresentativeRuntime(rep.slug)).status;
    const draft = await saveRepresentativeChannelDraft(rep.slug,rep.knowledgePackRevision,{publicMode:true,groupActivation:"always"}, owner.id);
    const first = {...args,expectedRevision:draft.knowledgePackRevision,expectedLatestVersion:0};
    await expect(publishWorkbenchRelease(first)).rejects.toThrow("尚未启用");
    expect(await visible()).toBeUndefined();
    // Exercise the post-signoff transaction only inside this isolated test.
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const concurrent = await Promise.allSettled([publishWorkbenchRelease(first),publishWorkbenchRelease(first)]);
      const v1 = concurrent.find(result=>result.status==="fulfilled");
      if(!v1 || v1.status!=="fulfilled") throw concurrent[0].status==="rejected"?concurrent[0].reason:new Error("missing release");
      expect(concurrent.filter(result=>result.status==="fulfilled")).toHaveLength(1);
      expect(await visible()).toMatchObject({name:onboarding.name,creator:owner.displayName,offers:expect.any(Array)});
      expect(await publicState()).toBe("available");
      const publishedCard = await visible();
      expect(publishedCard?.offers).toHaveLength(3);
      expect(publishedCard?.offers[0]?.amountCents).toBe(500);
      await expect(publishWorkbenchRelease({...first, expectedLatestVersion:1})).rejects.toMatchObject({ code: "WORKSPACE_NO_RELEASE_CHANGE" });
      expect(v1.value.snapshot).toMatchObject({publicMode:true,groupActivation:"always"});
      const edited = await applyOwnerDialogChange({slug:rep.slug,ownerId:owner.id,activeVersion:1,revision:draft.knowledgePackRevision,change:{kind:"intro",value:"只在草稿中修改的说明"}});
      expect((await visible())?.intro).toBe(onboarding.services);
      const privateDraft = await saveRepresentativeChannelDraft(rep.slug,edited.knowledgePackRevision,{publicMode:false,groupActivation:"mention_only"}, owner.id);
      expect(await visible()).toBeDefined();
      expect(await publicState()).toBe("available");
      await expect(publishWorkbenchRelease({...first,expectedLatestVersion:1})).rejects.toThrow("草稿已更新");
      await expect(publishWorkbenchRelease({...args,expectedActiveVersion:0,expectedRevision:privateDraft.knowledgePackRevision,expectedLatestVersion:1})).rejects.toThrow("记录已更新");
      const v2 = await publishWorkbenchRelease({...args,expectedRevision:privateDraft.knowledgePackRevision,expectedLatestVersion:1});
      expect(v2.versionNumber).toBe(2);
      expect(await visible()).toBeUndefined();
      expect(await publicState()).toBe("private");
      expect((await prisma.representative.findUniqueOrThrow({where:{id:rep.id}})).groupActivation).toBe("MENTION_ONLY");
      const activate = {...scope,versionId:v1.value.id,activatedBy:owner.id};
      vi.unstubAllEnvs();
      await expect(restoreWorkbenchRelease(activate)).rejects.toThrow("尚未启用");
      expect(await publicState()).toBe("private");
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
      // Restoring historical content cannot expand live access. A new, explicit
      // full release may reopen the representative, after which restore is safe.
      await expect(restoreWorkbenchRelease(activate)).rejects.toMatchObject({ reason: "capability" });
      expect(await publicState()).toBe("private");
      const reopen = await saveRepresentativeChannelDraft(rep.slug, privateDraft.knowledgePackRevision,
        { publicMode: true, groupActivation: "mention_only" }, owner.id);
      await publishWorkbenchRelease({ ...args, expectedRevision: reopen.knowledgePackRevision, expectedLatestVersion: 2 });
      await restoreWorkbenchRelease(activate);
      expect(await publicState()).toBe("available");
      expect(await visible()).toBeDefined();
      expect((await prisma.representative.findUniqueOrThrow({where:{id:rep.id}})).groupActivation).toBe("ALWAYS");
      await prisma.representativeChannelBinding.update({where:{representativeId_kind:{representativeId:rep.id,kind:"WEB"}},data:{desiredState:"PAUSED"}});
      expect(await visible()).toBeUndefined();
      expect(await publicState()).toBe("paused");
      await restoreWorkbenchRelease(activate);
      expect(await publicState()).toBe("paused");
      expect((await getRepresentativeOperationsSnapshot({...scope,includePublicationPreview:true}))?.publicWebAvailable).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("C018 onboarding and release confirmations", () => {
    beforeEach(() => {
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function wizard(ownerName: string, requestId: string = randomUUID(), avatarUrl = "") {
      const onboarding = {
        version: 1 as const, requestId, step: 3,
        fields: ["产品" as const], customField: "", name: "产品顾问",
        services: "整理产品需求", tone: 2, avatarUrl,
      };
      return { ownerName, representativeName: onboarding.name, onboarding };
    }

    async function onboard() {
      const owner = await prisma.owner.create({ data: { displayName: "产品负责人" } });
      const input = wizard(owner.displayName);
      const rep = await createRepresentative(input, { ownerId: owner.id });
      const scope = { ownerId: owner.id, representativeSlug: rep.slug };
      return { input, rep, scope };
    }

    it("rejects old tone form edits atomically without losing a selected shared task identity", async () => {
      const { rep, scope: { ownerId } } = await onboard();
      const target = { ownerId, slug: rep.slug };
      const first = await readWorkspaceDraft(target);
      await saveWorkspaceDraft(target, {
        action: "save", operationId: randomUUID(), scope: "owner", expectedRevision: first.owner.revisionId,
        text: "[开]\n# 基础配置\n```yaml\n名称: 共享任务名称\n```",
      });
      await saveWorkspaceDraft(target, {
        action: "save", operationId: randomUUID(), scope: "representative", expectedRevision: first.representative.revisionId,
        text: updateAgentsForm(first.representative.text, { name: { 继承: "Owner" } }),
        selection: { owner: true, representative: true },
      });
      const before = await readWorkspaceDraft(target);
      const operationId = randomUUID();
      const save = (tone: string) => updateRepresentativeSetup({
        changedBy: ownerId, operationId, representativeSlug: rep.slug, syncOpenViking: false,
        input: { ...rep, tone, name: "新公开昵称", tagline: "新公开介绍" },
      });
      await expect(save("改写旧列")).rejects.toMatchObject({ statusCode: 409, code: "WORKSPACE_CONFLICT" });
      expect(await prisma.workspaceReceipt.count({ where: { ownerId, operationId } })).toBe(0);
      expect(await getRepresentativeSetupSnapshot(rep.slug)).toMatchObject({
        tone: rep.tone, name: rep.name, tagline: rep.tagline, knowledgePackRevision: rep.knowledgePackRevision,
      });
      const profile = await save(rep.tone);
      expect(profile).toMatchObject({ name: "新公开昵称", tagline: "新公开介绍", tone: rep.tone });
      await applyOwnerDialogChange({
        ...target, revision: profile.knowledgePackRevision, activeVersion: 0, change: { kind: "intro", value: "仅更新公开介绍" },
      });
      expect(await readWorkspaceDraft(target)).toEqual(before);
      const row = await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } });
      const { prompt } = await prisma.$transaction(tx => trialAgentsPrompt(tx, row));
      expect(prompt).toContain("共享任务名称");
      expect(prompt).not.toMatch(/新公开昵称|新公开介绍|仅更新公开介绍|改写旧列/);
    });

    it("keeps legacy setup compatible while preserving its original workspace instructions", async () => {
      const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "旧版创建者" } });
      const rep = await createRepresentative({ ownerName: displayName, representativeName: "旧版顾问" }, { ownerId });
      const target = { ownerId, slug: rep.slug };
      const params = { changedBy: ownerId, representativeSlug: rep.slug, syncOpenViking: false };
      const saved = await updateRepresentativeSetup({ ...params, operationId: randomUUID(), input: { ...rep, tone: "首次语气" } });
      const initial = await readWorkspaceDraft(target);
      expect(initial.representative.text).toContain("首次语气");
      const legacy = await updateRepresentativeSetup({ ...params, operationId: randomUUID(), input: { ...saved, tone: "保留旧版字段" } });
      expect(legacy.tone).toBe("保留旧版字段");
      expect(await readWorkspaceDraft(target)).toEqual(initial);
    });

    it("C018 rejects the first workbench settings on a legacy representative and still permits a normal save and release", async () => {
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "false");
      const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "旧版创建者" } });
      const rep = await createRepresentative({ ownerName: displayName, representativeName: "旧版顾问" }, { ownerId });
      const params = { representativeSlug: rep.slug, changedBy: ownerId, operationId: randomUUID(), syncOpenViking: false };
      const stored = () => prisma.representative.findUniqueOrThrow({
        where: { id: rep.id },
        select: { displayName: true, workspaceAccessDraft: true,
          knowledgePack: { select: { revision: true, workbenchSettings: true, serviceBoundaries: true } } },
      });
      const before = await stored();
      expect(before.knowledgePack?.workbenchSettings).toBeNull();
      await expect(updateRepresentativeSetup({
        ...params, input: { ...rep, name: "不得部分保存", knowledgeSettings: {
          ...defaultKnowledgeSettings(), channels: { publicMode: true, groupActivation: "always" },
        } },
      })).rejects.toThrow(/旧版/);
      expect(await stored()).toEqual(before);
      expect(await prisma.workspaceReceipt.findUnique({
        where: { ownerId_operationId: { ownerId, operationId: params.operationId } },
      })).toBeNull();

      const saved = await updateRepresentativeSetup({
        ...params, input: { ...rep, name: "售后顾问", publicMode: true,
          knowledgePack: { ...rep.knowledgePack, faq: [{ kind: "faq", id: "returns", title: "退货期限", summary: "七天" }] },
        },
      });
      expect(saved.knowledgeSettings).toBeUndefined();
      await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId, publishedBy: ownerId });
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { id: rep.id, name: "售后顾问" },
      });
    });

    it("checks current organization policy and avatar ownership before provisioning or replaying a wizard", async () => {
      const origin = "https://dashboard.example.test";
      vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL", origin);
      const org = await prisma.organization.create({ data: { slug: randomUUID(), displayName: "工作室" } });
      const { id: ownerId } = await prisma.owner.create({ data: {
        displayName: "成员", accountDisplayName: "产品负责人", organizationId: org.id,
      } });
      const other = await prisma.owner.create({ data: { displayName: "另一位成员", organizationId: org.id } });
      const avatar = (id: string) =>
        `${origin}/api/avatars/${createHash("sha256").update(id).digest("hex").slice(0, 32)}/${randomUUID()}`;
      const operationId = randomUUID();
      const own = avatar(ownerId);
      const create = (url = own) => createRepresentative(wizard("伪造昵称", operationId, url), { ownerId, operationId });
      const member = await prisma.organizationMember.create({ data: {
        ownerId, organizationId: org.id, displayName: "成员", canManagePolicies: false,
      } });
      await expect(create()).rejects.toMatchObject({ statusCode: 403 });
      const where = { id: member.id };
      await prisma.organizationMember.update({ where, data: {
        canManagePolicies: true, canManageBilling: false, canApproveCompute: false,
      } });
      await expect(create(avatar(other.id))).rejects.toMatchObject({ name: "ZodError" });
      expect(await prisma.representative.count({ where: { ownerId } })).toBe(0);
      expect(await prisma.workspaceReceipt.count({ where: { ownerId } })).toBe(0);
      expect(await prisma.workspaceSkillInstall.count({ where: { ownerId } })).toBe(0);
      expect(await prisma.billingProduct.count({ where: { representativeId: `onboarding-${operationId}` } })).toBe(0);
      const rep = await create();
      expect(rep).toMatchObject({ ownerName: "产品负责人", avatarUrl: own, publicMode: false });
      await expect(create(avatar(ownerId))).rejects.toMatchObject({ statusCode: 409 });
      await prisma.organizationMember.update({ where, data: { canManagePolicies: false } });
      await expect(create()).rejects.toMatchObject({ statusCode: 403 });
      await expect(readWorkspaceDraft({ ownerId, slug: rep.slug })).rejects.toMatchObject({ statusCode: 403 });
      expect(await prisma.workspaceReceipt.findMany({ where: { ownerId } }))
        .toMatchObject([{ operationId, result: { representativeId: rep.id } }]);
      expect(await prisma.representative.findMany({ where: { ownerId } })).toMatchObject([{ id: rep.id, avatarUrl: own }]);
    });

    it("shares operation IDs across both creation paths without repricing or rebinding the old representative", async () => {
      const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "创建者" } });
      const legacy = (operationId: string) =>
        createRepresentative({ ownerName: displayName, representativeName: "客服", slug: `legacy-${ownerId}` }, { ownerId, operationId });
      const current = (operationId: string) =>
        createRepresentative(wizard(displayName, operationId), { ownerId, operationId });
      const oldId = randomUUID();
      const newId = randomUUID();
      const old = await legacy(oldId);
      const catalog = () => getOwnerRepresentativeBillingCatalog({ ownerId, representativeSlug: old.slug });
      const bindings = () => prisma.representativeSkillPack.findMany({
        where: { representativeId: old.id }, orderBy: { id: "asc" },
      });
      const before = await catalog();
      const oldBindings = await bindings();
      expect(before.products.map(p => p.activePriceVersion!.amountMinor).sort((a, b) => a - b)).toEqual([500, 2000, 10000]);
      await expect(current(oldId)).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      const rep = await current(newId);
      await expect(legacy(newId)).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      expect(await legacy(oldId)).toEqual(old);
      expect(await catalog()).toEqual(before);
      expect(await bindings()).toEqual(oldBindings);
      expect(await prisma.workspaceReceipt.count({ where: { ownerId } })).toBe(2);
      expect(await prisma.representative.count({ where: { ownerId } })).toBe(2);
      expect(rep.id).toBe(`onboarding-${newId}`);
    });

    it("retains prepublication instructions, skill changes, skipped defaults and patches on wizard retry", async () => {
      const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "编辑" } });
      async function choose(name: string) {
        const { install } = await textInstallFixture(name);
        const { id: installId } = await install(ownerId);
        await setDefaultSkill(ownerId, { installId, enabled: true, expectedRevision: 0, operationId: randomUUID() });
        return installId;
      }
      const installId = await choose("polish");
      const archived = await choose("archived");
      await prisma.workspaceSkillInstall.update({ where: { id: archived }, data: { status: "ARCHIVED" } });
      const input = wizard(displayName);
      const create = () => createRepresentative(input, { ownerId, operationId: input.onboarding.requestId });
      const rep = await create();
      const target = { ownerId, slug: rep.slug };
      const setup = await readSkillSetup(target);
      expect(setup).toMatchObject({ ready: true, published: false,
        skipped: [{ installId: archived, origin: "owner", reason: "unavailable" }] });
      expect(setup.items).toHaveLength(3);
      expect(setup.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "founder-core", origin: "platform", enabled: true }),
        expect.objectContaining({ slug: "spreadsheet-analysis", origin: "platform", enabled: true }),
        expect.objectContaining({ installId, origin: "owner", enabled: true, useOwner: true }),
      ]));
      const draft = await readWorkspaceDraft(target);
      const text = "[开]\n# 表达方式\n先给结论";
      const edit = await saveWorkspaceDraft(target, { action: "save", scope: "representative", text,
        expectedRevision: draft.representative.revisionId, selection: draft.selection, operationId: randomUUID() });
      const sheet = setup.items.find(item => item.slug === "spreadsheet-analysis")!;
      await bindAtCurrentRevision({ ownerId, representativeSlug: rep.slug, installId: sheet.installId,
        enabled: false, beforeFirstPublish: true });
      const patchTarget = { ...target, installId };
      const preview = await readPatch(patchTarget, { scope: "preview" });
      const patch = { scope: "representative", text: "保留日期" };
      await savePatch(patchTarget, { ...patch, releaseId: preview.releaseId, expectedChoice: preview.choiceRevision,
        expectedRevision: null, operationId: randomUUID() });

      expect((await create()).id).toBe(rep.id);
      expect(await readWorkspaceDraft(target)).toMatchObject({ published: false, representative: { text, ...edit } });
      const after = await readSkillSetup(target);
      expect(after.skipped).toEqual(setup.skipped);
      expect(after.items.find(item => item.installId === sheet.installId)).toMatchObject({ enabled: false });
      expect((await readPatch(patchTarget, { scope: "preview" })).segments).toEqual([patch]);
      expect(await prisma.representativeVersion.count({ where: { representativeId: rep.id } })).toBe(0);
    });

    it("replays a lost response across wizard steps without replacing edits, skills or prices", async () => {
      const { input, rep, scope } = await onboard();
      const where = { representativeId: rep.id };
      const skills = () => prisma.representativeSkillPack.findMany({
        where, select: { id: true, skillPackId: true }, orderBy: { id: "asc" },
      });
      const originalSkills = await skills();
      expect(originalSkills.length).toBeGreaterThan(0);
      const catalog = await getOwnerRepresentativeBillingCatalog(scope);
      const edited = await applyOwnerDialogChange({
        slug: rep.slug, ownerId: scope.ownerId, revision: rep.knowledgePackRevision,
        activeVersion: 0, change: { kind: "intro", value: "重试前已经保存的新介绍" },
      });
      const replay = await createRepresentative({
        ...input, onboarding: { ...input.onboarding, step: 2 },
      }, { ownerId: scope.ownerId });
      expect(replay).toMatchObject({ id: rep.id, slug: rep.slug });
      expect(await prisma.representative.count({ where: { ownerId: scope.ownerId } })).toBe(1);
      expect(await prisma.knowledgePack.count({ where })).toBe(1);
      expect(await getRepresentativeSetupSnapshot(rep.slug)).toMatchObject({
        tagline: edited.tagline, knowledgePackRevision: edited.knowledgePackRevision,
      });
      expect(await skills()).toEqual(originalSkills);
      expect(await getOwnerRepresentativeBillingCatalog(scope)).toEqual(catalog);
    });

    it.each([
      { field: "services", change: { services: "仅提供产品评审" } },
      { field: "tone", change: { tone: 0 } },
      { field: "fields", change: { fields: ["教育" as const] } },
    ])("rejects a reused requestId with different $field and preserves the original draft", async ({ change }) => {
      const { input, rep, scope } = await onboard();
      const catalog = await getOwnerRepresentativeBillingCatalog(scope);
      await expect(createRepresentative({
        ...input, onboarding: { ...input.onboarding, ...change },
      }, { ownerId: scope.ownerId })).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.representative.count({ where: { ownerId: scope.ownerId } })).toBe(1);
      expect(await getRepresentativeSetupSnapshot(rep.slug)).toMatchObject({
        id: rep.id, tagline: rep.tagline, tone: rep.tone,
        knowledgePackRevision: rep.knowledgePackRevision,
        knowledgePack: { identitySummary: rep.knowledgePack.identitySummary },
      });
      expect(await getOwnerRepresentativeBillingCatalog(scope)).toEqual(catalog);
    });

    async function publishFirst() {
      const { rep, scope } = await onboard();
      const draft = await saveRepresentativeChannelDraft(rep.slug, rep.knowledgePackRevision, {
        publicMode: true, groupActivation: "always",
      }, scope.ownerId);
      const author = { ...scope, publishedBy: scope.ownerId, expectedOwnerName: draft.ownerName };
      const first = await publishWorkbenchRelease({
        ...author, expectedRevision: draft.knowledgePackRevision, expectedLatestVersion: 0, expectedActiveVersion: 0,
      });
      return { scope, draft, author, first };
    }

    it("plaza requires both a wizard id and a seven-digit slug, even for a public Web release", async () => {
      const { draft } = await publishFirst();
      const visible = async (slug: string) =>
        (await listPublicWorkbenchRepresentatives()).some(card => card.slug === slug);
      expect(await visible(draft.slug)).toBe(true);
      // Simulate an imported row whose wizard id alone is insufficient.
      const imported = "imported-" + draft.slug;
      await prisma.representative.update({ where: { id: draft.id }, data: { slug: imported } });
      expect(await visible(imported)).toBe(false);

      const { id: ownerId, displayName } = await prisma.owner.create({ data: { displayName: "历史创建者" } });
      const legacy = await createRepresentative({
        ownerName: displayName, representativeName: "历史顾问", slug: draft.slug,
      }, { ownerId });
      expect(legacy.slug).toBe(draft.slug);
      await updateRepresentativeSetup({
        representativeSlug: legacy.slug, changedBy: ownerId, operationId: randomUUID(),
        input: { ...legacy, publicMode: true, humanInLoop: false,
          knowledgePack: { ...legacy.knowledgePack, faq: [{ kind: "faq", id: "returns", title: "退货期限", summary: "七天" }] },
        }, syncOpenViking: false,
      });
      await publishWorkbenchRelease({ representativeSlug: legacy.slug, ownerId, publishedBy: ownerId });
      expect((await getPublicRepresentativeRuntime(legacy.slug)).status).toBe("available");
      expect(await visible(legacy.slug)).toBe(false);
    });

    it("plaza rejects a foreign, unpublished or nameless release even when the Web channel is open", async () => {
      const { draft, first } = await publishFirst();
      const { first: other } = await publishFirst();
      const { snapshot } = await prisma.representativeVersion.findUniqueOrThrow({
        where: { id: first.id }, select: { snapshot: true },
      });
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("missing snapshot");
      const { identity } = snapshot;
      if (!identity || typeof identity !== "object" || Array.isArray(identity)) throw new Error("missing identity");
      const unpublished = await prisma.representativeVersion.create({ data: {
        representativeId: draft.id, versionNumber: 2, status: "DRAFT", snapshot,
      } });
      const nameless = await prisma.representativeVersion.create({ data: {
        representativeId: draft.id, versionNumber: 3, status: "PUBLISHED",
        snapshot: { ...snapshot, identity: { ...identity, displayName: " " } },
      } });
      for (const activeVersionId of [other.id, unpublished.id, nameless.id]) {
        await prisma.representative.update({ where: { id: draft.id }, data: { activeVersionId } });
        expect((await getPublicRepresentativeRuntime(draft.slug)).status).toBe("unpublished");
        expect((await listPublicWorkbenchRepresentatives()).some(card => card.slug === draft.slug)).toBe(false);
      }
    });

    it("exposes the three introductory plans and their exact price versions on first publication", async () => {
      const { scope, draft, first } = await publishFirst();
      expect(first.versionNumber).toBe(1);
      const catalog = await getOwnerRepresentativeBillingCatalog(scope);
      expect(catalog.representative).toMatchObject({
        humanInLoop: true, handoffAccessMode: "PACKAGE_REQUIRED", freeReplyLimit: 4,
      });
      const card = (await listPublicWorkbenchRepresentatives()).find(item => item.slug === draft.slug);
      expect(card).toMatchObject({
        intro: draft.tagline, freeReplies: 4, mode: "TRIAL_THEN_CREDITS",
        offers: [
          { amountCents: 500, entitlementUnits: 500, isRecommended: false, handoffAllowance: "NONE" },
          { amountCents: 1900, entitlementUnits: 2000, isRecommended: true, handoffAllowance: "NONE" },
          {
            amountCents: 4900, entitlementUnits: 5000, isRecommended: false,
            handoffAllowance: "LIMITED", handoffUnits: 2, handoffServiceLevel: "PRIORITY", handoffValidityDays: 30,
          },
        ],
      });
      expect(card?.offers.map(offer => offer.priceVersionId)).toEqual(
        catalog.products.map(product => product.activePriceVersion?.id),
      );
    });

    async function publishTwoVersions() {
      const { scope, draft, author, first } = await publishFirst();
      const editIntro = (revision: number, activeVersion: number, value: string) =>
        applyOwnerDialogChange({
          slug: draft.slug, ownerId: scope.ownerId, revision, activeVersion,
          change: { kind: "intro", value },
        });
      const edited = await editIntro(draft.knowledgePackRevision, 1, "第二版产品介绍");
      const second = await publishWorkbenchRelease({
        ...author, expectedRevision: edited.knowledgePackRevision, expectedLatestVersion: 1, expectedActiveVersion: 1,
      });
      const activate = (versionId: string) =>
        restoreWorkbenchRelease({ ...scope, versionId, activatedBy: scope.ownerId });
      return { scope, author, first, second, edited, editIntro, activate };
    }

    it.each([
      { path: "v2 → v1", switchBack: false },
      { path: "v2 → v1 → v2", switchBack: true },
    ])("invalidates an unsubmitted publication after $path even when the latest version stays at v2", async ({ switchBack }) => {
      const { scope, author, first, second, edited, editIntro, activate } = await publishTwoVersions();
      const pending = await editIntro(edited.knowledgePackRevision, 2, "尚未发布的第三版介绍");
      const preview = await getRepresentativeOperationsSnapshot({ ...scope, includePublicationPreview: true });
      expect(preview?.representative.activeVersion).toBe(2);
      expect(preview?.versions[0]?.versionNumber).toBe(2);
      const confirmation = await reviewWorkbenchRelease({
        ...author, expectedRevision: pending.knowledgePackRevision,
        expectedLatestVersion: preview!.versions[0]!.versionNumber,
        // Even a matching active version number cannot detect a round trip.
        ...(switchBack ? { expectedActiveVersion: preview!.representative.activeVersion } : {}),
      });
      await activate(first.id);
      if (switchBack) await activate(second.id);
      await expect(publishRepresentativeVersion(confirmation)).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
      expect(await prisma.representativeVersion.count({ where: { representativeId: pending.id } })).toBe(2);
      expect(await prisma.representative.findUniqueOrThrow({ where: { id: pending.id } }))
        .toMatchObject({ activeVersionId: switchBack ? second.id : first.id });
      expect(await getRepresentativeSetupSnapshot(pending.slug)).toMatchObject({
        tagline: pending.tagline, knowledgePackRevision: pending.knowledgePackRevision,
      });
    });

    it("restores the selected release without queueing retrieval before owner consent", async () => {
      const { scope, first, activate } = await publishTwoVersions();
      const jobs = () => prisma.representativeContextSync.count({ where: { representativeId: first.representativeId } });
      expect(await jobs()).toBe(0);
      await activate(first.id);
      expect(await jobs()).toBe(0);
      expect(await workbenchRetrieval(scope.representativeSlug, scope.ownerId))
        .toMatchObject({ version: 1, busy: false, indexed: false });
    });
  });
});
