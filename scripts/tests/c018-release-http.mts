// The parent harness starts Next on loopback with an isolated DB. Never run a sync worker here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { previewRepresentativeRestore, previewRepresentativeVersion } from "../../packages/web-data/src/conversation-platform";
import { getOwnerRepresentativeBillingCatalog } from "../../packages/web-data/src/owner-billing-products";
import { prisma } from "../../packages/web-data/src/prisma";
import {
  applyOwnerDialogChange, createRepresentative, getPublicRepresentativeRuntime,
  saveRepresentativeChannelDraft, updateRepresentativeSetup,
} from "../../packages/web-data/src/representative-setup";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";

type Environment = { origin: string; secret: string; enabled: boolean };
type Target = { ownerId: string; slug: string; id: string };
type Version = { id: string; versionNumber: number };
const scope = ({ slug, ownerId }: Target) => ({ representativeSlug: slug, ownerId });
const activate = (version: Version) => "versions/" + encodeURIComponent(version.id) + "/activate";
const confirm = (previewId: string) => ({ action: "confirm", previewId, operationId: randomUUID() });

function dashboard({ origin, secret }: Environment, { slug, ownerId }: Target) {
  const now = Math.floor(Date.now() / 1000);
  const session = signDelegateAuthSession({
    version: 1, provider: "logto", actor: "owner", issuer: "https://synthetic.invalid",
    subject: ownerId, ownerId, issuedAt: now - 1, expiresAt: now + 600,
  }, secret);
  const base = origin + "/api/dashboard/representatives/" + encodeURIComponent(slug) + "/";
  return async (path: string, body?: object, status = 200, includeOrigin = true) => {
    const response = await fetch(base + path, {
      redirect: "manual",
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: { cookie: DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + session,
        ...(includeOrigin ? { origin } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    });
    assert.equal(response.status, status, path + " expected HTTP " + status + ", got " + response.status);
    return response.json();
  };
}
type Api = ReturnType<typeof dashboard>;

async function checkUnchanged(t: Target, run: () => Promise<void>) {
  // Include the workspace pointers, confirmation receipts and queue, not just the displayed version.
  const state = async () => ({
    representative: await prisma.representative.findUniqueOrThrow({ where: { id: t.id }, select: {
      activeVersionId: true, publicationSequence: true, workspaceSequence: true, workspaceAuthoritySequence: true,
      publicMode: true, groupActivation: true, openvikingLastSyncJobId: true, openvikingLastSyncStatus: true,
      knowledgePack: true, versions: { orderBy: { versionNumber: "asc" }, select: { id: true, workspaceVersion: true } },
      channelBindings: { orderBy: { id: "asc" } }, contextSyncJobs: { orderBy: { id: "asc" } },
      events: { orderBy: { id: "asc" }, select: { id: true } },
    } }),
    receipts: await prisma.workspaceReceipt.count({ where: { ownerId: t.ownerId } }),
    catalog: await getOwnerRepresentativeBillingCatalog(scope(t)),
  });
  const before = await state();
  await run();
  assert.deepEqual(await state(), before, "Rejected or replayed request changed the saved release state");
}

async function preview(api: Api, fields: object) {
  const { review } = await api("versions", { ...fields, action: "preview" });
  assert.ok(review.previewId);
  return { ...fields, ...confirm(review.previewId) };
}

async function publish(api: Api, fields: object, expectedNumber: number): Promise<Version> {
  const command = await preview(api, fields);
  const { version } = await api("versions", command, 201);
  assert.ok(version.id);
  assert.equal(version.versionNumber, expectedNumber);
  assert.deepEqual((await api("versions", command, 201)).version, version);
  return version;
}

async function reviewRestore(api: Api, version: Version) {
  const { review } = await api(activate(version), { action: "preview" });
  assert.equal(review.id, version.id);
  assert.equal(review.versionNumber, version.versionNumber);
  assert.equal(review.change, "version");
  assert.equal(review.published, true);
  return confirm(review.previewId);
}

async function replacePrice(api: Api, t: Target) {
  const catalog = await getOwnerRepresentativeBillingCatalog(scope(t));
  const product = catalog.products.find(p => p.kind === "SERVICE_PACKAGE" && p.activePriceVersion?.handoffAllowance === "NONE");
  assert.ok(product?.activePriceVersion);
  const price = product.activePriceVersion;
  // Keep the economics unchanged so the version identity itself must invalidate the preview.
  const changed = await api("billing-products/" + encodeURIComponent(product.id) + "/price-versions", {
    expectedRevision: product.revision, expectedActivePriceVersionId: price.id,
    price: { amountMinor: price.amountMinor, entitlementUnits: price.entitlementUnits, handoffAllowance: "NONE" },
  }, 201);
  assert.ok(changed.product.activePriceVersion.id);
  assert.notEqual(changed.product.activePriceVersion.id, price.id);
  assert.equal(changed.product.activePriceVersion.amountMinor, price.amountMinor);
}

async function verifyPolicyOnlyPublisher(api: Api, t: Target, fields: object, first: Version) {
  const catalog = await getOwnerRepresentativeBillingCatalog(scope(t));
  assert.equal(catalog.representative.humanInLoop, true);
  assert.ok(catalog.hasPurchasableHandoff);
  assert.equal((await api("versions?preview=1")).publicationPricing, "catalog");
  const org = await prisma.organization.create({ data: { displayName: "配置团队", slug: randomUUID() } });
  await prisma.owner.update({ where: { id: t.ownerId }, data: { organizationId: org.id } });
  const member = await prisma.organizationMember.create({ data: {
    ownerId: t.ownerId, organizationId: org.id, displayName: "配置成员", canManagePolicies: true, canManageBilling: false,
  } });
  const check = async (expected: "passed" | "blocked") => {
    const info = await api("versions?preview=1");
    assert.equal(info.publicationPricing, expected);
    const serialized = JSON.stringify(info);
    assert.doesNotMatch(serialized, /amountMinor|creatorRevenueShareBps|activePriceVersion|revenueSharePolicy/);
    for (const product of catalog.products) {
      for (const secret of [product.id, product.name, product.activePriceVersion?.id]) {
        if (secret) assert.ok(!serialized.includes(secret), "Unexpected billing information in publication snapshot");
      }
    }
  };
  await check("passed");
  await api("billing-products", undefined, 403);
  await api("billing-products", {}, 403);
  const commands = [
    ["versions", fields, await preview(api, fields)],
    ["versions", { mode: "knowledge" }, await preview(api, { mode: "knowledge" })],
    [activate(first), {}, await reviewRestore(api, first)],
  ] as const;
  await prisma.organizationMember.update({ where: { id: member.id }, data: { canManagePolicies: false } });
  await checkUnchanged(t, async () => {
    await api("versions?preview=1", undefined, 403);
    for (const [path, input, confirm] of commands) {
      await api(path, { ...input, action: "preview" }, 403);
      await api(path, confirm, 403);
    }
  });
  await prisma.organizationMember.update({ where: { id: member.id }, data: { canManagePolicies: true } });
  // Model an older inconsistent representative without editing any price versions.
  await prisma.representative.update({ where: { id: t.id }, data: { humanInLoop: false } });
  await check("blocked");
  await checkUnchanged(t, async () => {
    for (const [path, input, confirm] of commands) {
      for (const body of [{ ...input, action: "preview" }, confirm]) {
        assert.deepEqual(await api(path, body, 409), {
          code: "publication_price_conflict", error: "价格或人工权益校验未通过，请联系账务管理员。",
        });
      }
    }
  });
  await prisma.representative.update({ where: { id: t.id }, data: { humanInLoop: true } });
  await check("passed");
  console.log("Configuration-only publisher, grant revocation and sanitized handoff conflicts verified");
}

async function verifyLegacy(env: Environment) {
  const owner = await prisma.owner.create({ data: { displayName: "历史商店" } });
  let draft = await createRepresentative({ ownerName: owner.displayName, representativeName: "旧版客服" },
    { ownerId: owner.id, operationId: randomUUID() });
  const t = { id: draft.id, slug: draft.slug, ownerId: owner.id };
  const api = dashboard(env, t);
  async function save(summary: string) {
    draft = await updateRepresentativeSetup({
      changedBy: t.ownerId, operationId: randomUUID(), representativeSlug: t.slug, syncOpenViking: false,
      input: { ...draft, publicMode: true, humanInLoop: false,
        knowledgePack: { ...draft.knowledgePack, faq: [{ id: "returns", title: "退货期限", kind: "faq", summary }] } },
    });
  }
  await save("七天");
  const first = await publish(api, { mode: "full" }, 1);
  await save("十四天");
  const second = await publish(api, { mode: "full" }, 2);
  const restore = await reviewRestore(api, first);
  assert.equal((await api(activate(first), restore)).version.id, first.id);
  assert.equal((await api("versions?preview=1")).representative.activeVersion, 1);
  const runtime = await getPublicRepresentativeRuntime(t.slug, { includePublishedFaq: true });
  assert.equal(runtime.status, "available");
  assert.equal(runtime.publishedFaq?.find(item => item.question === "退货期限")?.answer, "七天");
  const jobs = await prisma.representativeContextSync.findMany({ where: { representativeId: t.id },
    select: { requestedVersionId: true, trigger: true } });
  assert.deepEqual(jobs.map(job => job.trigger + ":" + job.requestedVersionId).sort(),
    ["publish:" + first.id, "publish:" + second.id, "activate:" + first.id].sort());
  console.log("Legacy publication, public FAQ and restore remain available with the workbench flag off");
}

async function authorizedRetrieval(api: Api, t: Target, restored: Version, old: Version) {
  const jobs = () => prisma.representativeContextSync.findMany({
    where: { representativeId: t.id }, select: {
      requestedVersionId: true, requestedByOwnerId: true, status: true, trigger: true, attemptCount: true,
    },
  });
  assert.deepEqual(await jobs(), []);
  const state = await api("retrieval");
  assert.equal(state.version, restored.versionNumber);
  assert.equal(state.canSync, true);
  assert.equal(state.indexed, false);
  const authorize = { version: restored.versionNumber, confirm: true };
  await api("retrieval", authorize, 403, false);
  await api("retrieval", { ...authorize, confirm: false }, 400);
  await api("retrieval", { ...authorize, version: old.versionNumber }, 409);
  assert.deepEqual(await jobs(), []);
  const accepted = await api("retrieval", authorize, 202);
  assert.equal(accepted.version, restored.versionNumber);
  assert.equal(accepted.status, "queued");
  await checkUnchanged(t, async () => {
    await api("retrieval", authorize, 409);
    await api("retrieval", { ...authorize, version: old.versionNumber }, 409);
  });
  assert.deepEqual(await jobs(), [{
    requestedVersionId: restored.id, requestedByOwnerId: t.ownerId,
    status: "queued", trigger: "owner_published_version", attemptCount: 0,
  }]);
}

export async function verifyRelease(env: Environment) {
  const database = new URL(process.env.DATABASE_URL!);
  assert.equal(database.hostname, "127.0.0.1");
  assert.equal(database.pathname, "/delegate_post_test");
  assert.equal(process.env.C018_DISPOSABLE_PORT, database.port);
  assert.match(env.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  // All disabled-mode previews used as test inputs must first be valid. The
  // fixture process is separate from the dashboard and never flips its flag.
  assert.equal(process.env.DELEGATE_WORKBENCH_PUBLICATION, "true");
  const owner = await prisma.owner.create({ data: { displayName: "发布测试商店" } });
  const onboarding = { version: 1 as const, requestId: randomUUID(), step: 3, fields: ["产品" as const],
    customField: "", name: "产品顾问", services: "整理产品需求", tone: 2, avatarUrl: "" };
  const rep = await createRepresentative({ ownerName: owner.displayName, representativeName: onboarding.name, onboarding },
    { ownerId: owner.id, operationId: onboarding.requestId });
  const t = { id: rep.id, slug: rep.slug, ownerId: owner.id };
  const api = dashboard(env, t);
  const firstDraft = await saveRepresentativeChannelDraft(rep.slug, rep.knowledgePackRevision,
    { publicMode: true, groupActivation: "always" }, owner.id);
  const full = (revision: number, current: number) => ({
    mode: "full" as const, expectedRevision: revision, expectedLatestVersion: current,
    expectedActiveVersion: current, expectedOwnerName: firstDraft.ownerName,
  });
  const release = (revision: number, current: number): Promise<Version> => {
    if (env.enabled) return publish(api, full(revision, current), current + 1);
    const { mode: _mode, ...expected } = full(revision, current);
    return publishWorkbenchRelease({ ...scope(t), ...expected, publishedBy: owner.id });
  };
  const first = await release(firstDraft.knowledgePackRevision, 0);
  const secondDraft = await applyOwnerDialogChange({
    ownerId: owner.id, slug: rep.slug, revision: firstDraft.knowledgePackRevision, activeVersion: 1,
    change: { kind: "intro", value: "第二版产品咨询介绍" },
  });
  if (env.enabled) {
    const stale = await preview(api, full(secondDraft.knowledgePackRevision, 1));
    await replacePrice(api, t);
    await checkUnchanged(t, async () => { await api("versions", stale, 409); });
    assert.equal((await api("versions?preview=1")).representative.activeVersion, 1);
  }
  const second = await release(secondDraft.knowledgePackRevision, 1);
  const pending = await applyOwnerDialogChange({
    ownerId: owner.id, slug: rep.slug, revision: secondDraft.knowledgePackRevision, activeVersion: 2,
    change: { kind: "faq", id: randomUUID(), question: "样品能否更换？", answer: "七日内可以更换。" },
  });
  const fields = full(pending.knowledgePackRevision, 2);
  const knowledge = { mode: "knowledge" as const };
  const visible = await api("versions?preview=1");
  assert.equal(visible.representative.activeVersion, 2);
  assert.equal(visible.versions.length, 2);
  assert.equal(visible.publicIndex, undefined, "Unapproved retrieval must not be reported as an index failure");
  assert.equal(await prisma.representativeContextSync.count({ where: { representativeId: t.id } }), 0);

  if (!env.enabled) {
    assert.ok(visible.publicationRestriction);
    const fullPreview = await previewRepresentativeVersion({ ...scope(t), ...fields });
    const knowledgePreview = await previewRepresentativeVersion({ ...scope(t), ...knowledge });
    const old = await previewRepresentativeRestore({ ...scope(t), versionId: first.id });
    await checkUnchanged(t, async () => {
      for (const [input, review] of [[fields, fullPreview], [knowledge, knowledgePreview]] as const) {
        await api("versions", { ...input, action: "preview" }, 409);
        await api("versions", { ...input, ...confirm(review.previewId) }, 409);
      }
      await api(activate(first), { action: "preview" }, 409);
      await api(activate(first), confirm(old.previewId), 409);
    });
    assert.equal((await getPublicRepresentativeRuntime(rep.slug)).status, "available");
    console.log("Disabled workbench rejects full and knowledge publication and restoration without changing live state");
    await verifyLegacy(env);
  } else {
    assert.equal(visible.publicationRestriction, null);
    const outdated = await reviewRestore(api, first);
    // An account rename is outside the scope of a knowledge correction.
    const newName = "尚未发布的署名";
    await prisma.owner.update({ where: { id: owner.id }, data: { accountDisplayName: newName } });
    const { review: correction } = await api("versions", { ...knowledge, action: "preview" });
    assert.equal(correction.signature, firstDraft.ownerName);
    assert.equal(correction.after.summary, correction.before.summary);
    assert.equal(correction.after.faq.length, correction.before.faq.length + 1);
    const { review: renamed } = await api("versions", { ...fields, expectedOwnerName: newName, action: "preview" });
    assert.equal(renamed.signature, newName);
    await prisma.owner.update({ where: { id: owner.id }, data: { accountDisplayName: owner.accountDisplayName } });
    const staleKnowledge = await preview(api, knowledge);
    await replacePrice(api, t);
    await checkUnchanged(t, async () => {
      await api(activate(first), outdated, 409);
      await api("versions", staleKnowledge, 409);
    });
    await verifyPolicyOnlyPublisher(api, t, fields, first);
    const beforeSwitch = await preview(api, fields);
    await checkUnchanged(t, async () => {
      await api("versions", { ...beforeSwitch, authorizeKnowledgeSync: true }, 409);
    });
    const restore = await reviewRestore(api, first);
    const result = await api(activate(first), restore);
    assert.equal(result.version.id, first.id);
    assert.equal(result.version.change, "version");
    await checkUnchanged(t, async () => {
      assert.deepEqual(await api(activate(first), restore), result);
      await api("versions", beforeSwitch, 409);
    });
    const live = await api("versions?preview=1");
    assert.equal(live.representative.activeVersion, 1);
    assert.equal(live.versions.length, 2);
    await authorizedRetrieval(api, t, first, second);
    console.log("HTTP publication, price and version conflicts, restoration, explicit queue authorization and retries verified");
  }
  return { slug: t.slug, ownerId: t.ownerId };
}
