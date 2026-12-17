import { listPublicWorkbenchRepresentatives } from "../src/public-representative-directory";
import { getPublicRepresentativeRuntime } from "../src/representative-setup";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { applyOwnerDialogChange, createRepresentative, getRepresentativeSetupSnapshot, listRepresentativeDirectoryItems, saveRepresentativeChannelDraft, updateRepresentativeSetup } from "../src/representative-setup";
import {getOwnerRepresentativeBillingCatalog, archiveOwnerBillingProduct, restoreOwnerBillingProduct, publishOwnerBillingPriceVersion} from "../src/owner-billing-products";
import { prisma } from "../src/prisma";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import {activateRepresentativeVersion, publishRepresentativeVersion, getRepresentativeOperationsSnapshot } from "../src/conversation-platform";
import {prepareWorkbenchPublication,syncWorkbenchPublishedLinks} from "../src/workbench-publication";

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
    expect(row.lifecycleState).toBe("DRAFT"); expect(row.activeVersionId).toBeNull();
    expect(await prisma.representative.count({ where: { ownerId: owner.id } })).toBe(1);
    await expect(createRepresentative(input, { ownerId: foreign.id })).rejects.toThrow("Invalid creation request");
    const saved = await updateRepresentativeSetup({ representativeSlug: a.slug, input: { ...a, tagline: "更新后的产品服务" }, syncOpenViking: false });
    expect((await getRepresentativeSetupSnapshot(a.slug))?.tagline).toBe(saved.tagline);
    expect((await listRepresentativeDirectoryItems(owner.id))[0]?.tagline).toBe(saved.tagline);
    expect(await listRepresentativeDirectoryItems(foreign.id)).toEqual([]);
    await expect(updateRepresentativeSetup({ representativeSlug: a.slug, input: { ...saved, name: "名".repeat(61) }, syncOpenViking: false })).rejects.toThrow("字数上限");
    await expect(updateRepresentativeSetup({ representativeSlug: a.slug, input: { ...saved, avatarUrl: "https://untrusted.example/avatar.jpg" }, syncOpenViking: false })).rejects.toThrow("Invalid avatar reference");
    const settings = defaultKnowledgeSettings();
    const asset=await prisma.knowledgeAsset.create({data:{ownerId:owner.id,kind:"TEXT",title:"草稿关联测试",status:"READY",checksum:"test-checksum"}});
    settings.files=[{id:asset.id,allowDownload:true}];
    settings.boundaries[0]!.action = "decline";
    const staged=await updateRepresentativeSetup({representativeSlug:a.slug,input:{...saved,knowledgeSettings:settings},syncOpenViking:false});
    expect((await getRepresentativeSetupSnapshot(a.slug))?.knowledgeSettings).toEqual(settings);
    expect(await prisma.knowledgeAssetRepresentative.count({where:{representativeId:a.id}})).toBe(0);
    await expect(updateRepresentativeSetup({representativeSlug:a.slug,input:{...staged,knowledgeSettings:{...settings,files:[{id:"foreign-or-missing",allowDownload:true}]}},syncOpenViking:false})).rejects.toThrow("不可用");
    await expect(updateRepresentativeSetup({representativeSlug:a.slug,input:{...staged,knowledgeSettings:{...settings,featuredFaqIds:["missing-faq"]}},syncOpenViking:false})).rejects.toThrow("展示项");
    await expect(publishRepresentativeVersion({representativeSlug:a.slug,publishedBy:owner.id,ownerId:owner.id})).rejects.toThrow("尚未启用");
    const channels = {publicMode: true, groupActivation: "always" as const};
    const beforeChannels = await prisma.representative.findUniqueOrThrow({where: {id: a.id}});
    const channelDraft = await saveRepresentativeChannelDraft(a.slug, staged.knowledgePackRevision, channels);
    expect(channelDraft.knowledgeSettings).toEqual({...settings, channels});
    expect((await getRepresentativeSetupSnapshot(a.slug))?.knowledgeSettings?.channels).toEqual(channels);
    expect(await prisma.representative.findUniqueOrThrow({where: {id: a.id}})).toEqual(beforeChannels);
    await expect(saveRepresentativeChannelDraft(a.slug, staged.knowledgePackRevision, {...channels, publicMode: false})).rejects.toMatchObject({code: "KNOWLEDGE_PACK_CONFLICT"});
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
  it("applies only the owner's confirmed change, guarding against stale drafts and versions", async () => {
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
    const tone = await applyOwnerDialogChange({
      ...base,
      revision: updated!.knowledgePackRevision,
      change: { kind: "tone", value: "简洁直接，先说重点。" },
    });
    const boundary = await applyOwnerDialogChange({
      ...base,
      revision: tone.knowledgePackRevision,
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
      tone: tone.tone,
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
    const draft = await saveRepresentativeChannelDraft(rep.slug,rep.knowledgePackRevision,{publicMode:true,groupActivation:"always"});
    const first = {...args,expectedRevision:draft.knowledgePackRevision,expectedLatestVersion:0};
    await expect(publishRepresentativeVersion(first)).rejects.toThrow("尚未启用");
    expect(await visible()).toBeUndefined();
    // Exercise the post-signoff transaction only inside this isolated test.
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const concurrent = await Promise.allSettled([publishRepresentativeVersion(first),publishRepresentativeVersion(first)]);
      const v1 = concurrent.find(result=>result.status==="fulfilled");
      if(!v1 || v1.status!=="fulfilled") throw concurrent[0].status==="rejected"?concurrent[0].reason:new Error("missing release");
      expect(concurrent.filter(result=>result.status==="fulfilled")).toHaveLength(1);
      expect(await visible()).toMatchObject({name:onboarding.name,creator:owner.displayName,offers:expect.any(Array)});
      expect(await publicState()).toBe("available");
      const publishedCard = await visible();
      expect(publishedCard?.offers).toHaveLength(3);
      expect(publishedCard?.offers[0]?.amountCents).toBe(500);
      await expect(publishRepresentativeVersion({...first, expectedLatestVersion:1})).rejects.toThrow("已经发布");
      expect(v1.value.snapshot).toMatchObject({publicMode:true,groupActivation:"always"});
      const edited = await applyOwnerDialogChange({slug:rep.slug,ownerId:owner.id,activeVersion:1,revision:draft.knowledgePackRevision,change:{kind:"intro",value:"只在草稿中修改的说明"}});
      expect((await visible())?.intro).toBe(onboarding.services);
      const privateDraft = await saveRepresentativeChannelDraft(rep.slug,edited.knowledgePackRevision,{publicMode:false,groupActivation:"mention_only"});
      expect(await visible()).toBeDefined();
      expect(await publicState()).toBe("available");
      await expect(publishRepresentativeVersion({...first,expectedLatestVersion:1})).rejects.toThrow("草稿已更新");
      await expect(publishRepresentativeVersion({...args,expectedActiveVersion:0,expectedRevision:privateDraft.knowledgePackRevision,expectedLatestVersion:1})).rejects.toThrow("记录已更新");
      const v2 = await publishRepresentativeVersion({...args,expectedRevision:privateDraft.knowledgePackRevision,expectedLatestVersion:1});
      expect(v2.versionNumber).toBe(2);
      expect(await visible()).toBeUndefined();
      expect(await publicState()).toBe("private");
      expect((await prisma.representative.findUniqueOrThrow({where:{id:rep.id}})).groupActivation).toBe("MENTION_ONLY");
      const activate = {...scope,versionId:v1.value.id,activatedBy:owner.id};
      vi.unstubAllEnvs();
      await expect(activateRepresentativeVersion(activate)).rejects.toThrow("尚未启用");
      expect(await publicState()).toBe("private");
      vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
      await activateRepresentativeVersion(activate);
      expect(await publicState()).toBe("available");
      expect(await visible()).toBeDefined();
      expect((await prisma.representative.findUniqueOrThrow({where:{id:rep.id}})).groupActivation).toBe("ALWAYS");
      await prisma.representativeChannelBinding.update({where:{representativeId_kind:{representativeId:rep.id,kind:"WEB"}},data:{desiredState:"PAUSED"}});
      expect(await visible()).toBeUndefined();
      expect(await publicState()).toBe("paused");
      await activateRepresentativeVersion(activate);
      expect(await publicState()).toBe("paused");
      expect((await getRepresentativeOperationsSnapshot({...scope,includePublicationPreview:true}))?.publicWebAvailable).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
