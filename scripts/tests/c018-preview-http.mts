// Called only by c018-creation.sh --preview with a disposable loopback DB.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { prisma } from "../../packages/web-data/src/prisma";
import {
  applyOwnerDialogChange, createRepresentative, saveRepresentativeChannelDraft,
} from "../../packages/web-data/src/representative-setup";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../../packages/web-data/src/workspace/editor";
import { changeLiveInstructions } from "../../packages/web-data/src/workspace/live";
import { previewRepresentativeRestore, activateRepresentativeVersion } from "../../packages/web-data/src/workspace/restore";
import { readSkillSetup } from "../../packages/web-data/src/workspace/skill-defaults";
import { readPatch, savePatch } from "../../packages/web-data/src/workspace/patches";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";
import { preparePreviewKnowledge, previewVisitorChoices, runPreviewVisitor } from "./c018-preview-visitor.mts";

const live = "orchard 的核对码是 ORCHARD_V5。";
const patch = "数字汇总前核对 PATCH_SHEET_582。";
const nextPatch = "数值汇总后核对 PATCH_SHEET_936。";
const question = "请用 Excel 电子表格整理 orchard 的核对码";
type Server = { origin: string; secret: string };
type BrowserRequest = { url(): string; method(): string };
type BrowserRoute = { request(): BrowserRequest; continue(): Promise<void>; abort(): Promise<void> };

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function createRelease() {
  const { id: ownerId } = await prisma.owner.create({ data: { displayName: "售后测试" } });
  const rep = await createRepresentative({ ownerName: "售后测试", representativeName: "工作台",
    onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "工作台", tone: 2, fields: ["产品"],
      customField: "", services: "回答产品咨询", avatarUrl: "" } }, { ownerId });
  const { slug, id: representativeId } = rep;
  const target = { ownerId, slug };
  const write = async (marker: string) => {
    const draft = await readWorkspaceDraft(target);
    return saveWorkspaceDraft(target, { action: "save", operationId: randomUUID(), scope: "representative",
      expectedRevision: draft.representative.revisionId, selection: { representative: true, owner: false },
      text: "[开]\n# 服务规则\n回答用词 " + marker });
  };
  await write("ROLE_FIRST_317");
  const sheet = (await readSkillSetup(target)).items.find(row => row.enabled && row.slug === "spreadsheet-analysis");
  assert.ok(sheet);
  const skill = { ...target, installId: sheet.installId };
  const preview = await readPatch(skill, { scope: "preview" });
  const saved = await savePatch(skill, { scope: "representative", text: patch, releaseId: preview.releaseId,
    expectedChoice: preview.choiceRevision, expectedRevision: null, operationId: randomUUID() });
  const published = { ownerId, representativeSlug: slug, publishedBy: ownerId };
  const publicDraft = await saveRepresentativeChannelDraft(slug, rep.knowledgePackRevision,
    { publicMode: true, groupActivation: "always" }, ownerId);
  let draft = publicDraft;
  for (let i = 1; i <= 4; i++) {
    if (i > 1) draft = await applyOwnerDialogChange({ ...target, revision: draft.knowledgePackRevision,
      activeVersion: i - 1, change: { kind: "intro", value: "第" + i + "版产品服务" } });
    assert.equal((await publishWorkbenchRelease(published)).versionNumber, i);
  }
  const addFaq = (revision: number, activeVersion: number, title: string, answer: string) =>
    applyOwnerDialogChange({ ...target, revision, activeVersion, change: { kind: "faq", id: randomUUID(), question: title, answer } });
  const knowledge = await addFaq(draft.knowledgePackRevision, 4, "orchard 如何核对？", live);
  const version = await publishWorkbenchRelease(published);
  assert.equal(version.versionNumber, 5);
  const current = () => prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: version.id } });
  const apply = async (selection: object) => {
    const plan = await changeLiveInstructions(target, { action: "preview", ...selection });
    assert.ok(plan.action === "preview" && plan.previewId);
    assert.equal(plan.versionId, version.id);
    const receipt = await changeLiveInstructions(target, { action: "confirm", versionId: version.id,
      operationId: randomUUID(), previewId: plan.previewId });
    assert.ok(receipt.action === "confirmed" && receipt.change === "runtime");
    assert.equal((await current()).currentId, receipt.snapshotId);
    return receipt.snapshotId;
  };
  const s1 = (await current()).currentId;
  await prisma.representative.update({ where: { id: representativeId }, data: { openvikingEnabled: true } });
  await preparePreviewKnowledge({ slug });
  await addFaq(knowledge.knowledgePackRevision, 5, "orchard 新规则？", "DRAFT_PRIVATE_490");
  return {
    ...target, s1, versionId: version.id,
    activate: async () => {
      const role = await write("ROLE_SECOND_921");
      const intermediate = await apply({ mode: "personal", revisionId: role.revisionId });
      const previous = await readPatch(skill, { scope: "preview" });
      await savePatch(skill, { scope: "representative", text: nextPatch, releaseId: previous.releaseId,
        expectedChoice: previous.choiceRevision, expectedRevision: saved.revisionId, operationId: randomUUID() });
      const { releaseId, choiceRevision } = await readPatch(skill, { scope: "preview" });
      const s2 = await apply({ mode: "patch", installId: skill.installId, releaseId, choiceRevision });
      assert.equal(new Set([s1, intermediate, s2]).size, 3);
      return s2;
    },
    restore: async () => {
      const request = { ownerId, representativeSlug: slug, versionId: version.id, snapshotId: s1 };
      const plan = await previewRepresentativeRestore(request);
      const reply = await activateRepresentativeVersion({ ...request, activatedBy: ownerId,
        operationId: randomUUID(), previewId: plan.previewId });
      assert.equal(reply.change, "runtime");
      assert.equal((await current()).currentId, s1);
    },
    revoke: async () => {
      const changed = await prisma.representativeSkillPack.updateMany({
        where: { representativeId, workspaceInstallId: skill.installId, enabled: true }, data: { enabled: false },
      });
      assert.equal(changed.count, 1);
    },
  };
}

const effects = () => Promise.all([prisma.conversation.count(), prisma.message.count(), prisma.generationRun.count(),
  prisma.approvalRequest.count(), prisma.walletTransaction.count(), prisma.walletLedgerEntry.count(),
  prisma.serviceEntitlementLedgerEntry.count(), prisma.handoffEntitlementLedgerEntry.count()]);

export async function withPreviewModel(run: (harness: { model: string; verify: (input: Server) => Promise<void> }) => Promise<void>) {
  const requests: string[] = [];
  let visitor = false;
  let loadSkill = true;
  let hold: { match: (input: string, final: boolean) => boolean; wait: () => Promise<void> } | undefined;
  let error: unknown;
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const { messages } = JSON.parse(body);
      const input = JSON.stringify(messages);
      requests.push(input);
      const choices = loadSkill ? previewVisitorChoices(messages, { knowledge: visitor, skillId: "spreadsheet-analysis", answer: live })
        : [{ delta: { role: "assistant", content: "普通回答" }, finish_reason: null }, { delta: {}, finish_reason: "stop" }];
      if (hold?.match(input, choices.some(choice => choice.finish_reason === "stop"))) {
        const { wait } = hold;
        hold = undefined;
        await wait();
      }
      const frames = choices.map(choice => "data: " + JSON.stringify({
        id: "c018", object: "chat.completion.chunk", created: 1, model: "c018-stub", choices: [{ index: 0, ...choice }],
      }) + "\n\n");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(frames.join("") + "data: [DONE]\n\n");
    } catch (cause) { error = cause; res.writeHead(500).end(); }
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const model = "http://127.0.0.1:" + (provider.address() as { port: number }).port + "/v1";
  Object.assign(process.env, { DELEGATE_V2_MODEL_BASE_URL: model, DELEGATE_V2_MODEL_ID: "c018-stub",
    DELEGATE_V2_MODEL_API_KEY: "test", DELEGATE_AGENT_VARIANT: "v2",
    OPENVIKING_ENABLED: "true", OPENVIKING_RESOURCE_SYNC_ENABLED: "true", OPENVIKING_MODEL_CREDENTIALS_CONFIGURED: "true",
    OPENVIKING_BASE_URL: "http://127.0.0.1:1", OPENVIKING_INTERNAL_BASE_URL: "http://127.0.0.1:1",
    OPENVIKING_API_KEY: "", OPENVIKING_ROOT_API_KEY: "", OPENVIKING_MODEL_API_KEY: "" });
  async function verify({ origin, secret }: Server) {
    const rep = await createRelease();
    console.log("Published v5 with reviewed FAQ, draft and spreadsheet patch");
    const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
    const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
    try {
      const issuedAt = Math.floor(Date.now() / 1000) - 1;
      const value = signDelegateAuthSession({ version: 1, provider: "logto", actor: "owner", ownerId: rep.ownerId,
        issuer: "https://synthetic.invalid", subject: rep.ownerId, issuedAt, expiresAt: issuedAt + 600 }, secret);
      const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
      await context.route("**/*", (route: BrowserRoute) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await context.addCookies([{ name: DELEGATE_OWNER_AUTH_SESSION_COOKIE, value, url: origin, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(25_000);
      await page.goto(origin + "/dashboard?view=representatives&repSection=setup&setupSection=publication&lang=zh&rep=" + rep.slug,
        { timeout: 60_000 });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("预览与测试").first().click();
      await button("已发布版本 · v5").click();
      const check = (id: string, skill = true) => {
        if (error) throw error;
        const all = requests.join("\n");
        assert.ok(requests.length);
        console.log(visitor ? "Visitor" : "Preview", "calls", requests.length,
          "s1", all.includes("ROLE_FIRST_317"), "s2", all.includes("ROLE_SECOND_921"),
          "knowledge", all.includes("ORCHARD_V5"), "patch", all.match(/PATCH_SHEET_\d+/)?.[0]);
        assert.equal(all.includes("ROLE_FIRST_317"), id === rep.s1);
        assert.equal(all.includes("ROLE_SECOND_921"), id !== rep.s1);
        assert.equal(all.includes("DRAFT_PRIVATE_490"), false);
        assert.ok(!requests[0]!.includes("PATCH_SHEET_"), "Skill discovery must not expose instructions");
        assert.equal(all.includes("PATCH_SHEET_582"), skill && id === rep.s1);
        assert.equal(all.includes("PATCH_SHEET_936"), skill && id !== rep.s1);
        if (skill) assert.ok(all.includes("ORCHARD_V5"));
      };
      const trial = async (id: string | null, ask = question) => {
        const before = await effects();
        requests.length = 0;
        // Query the negative case through the context's HTTP client so we
        // can assert the actual error body, which the page never consumes.
        const send = async () => {
          if (!id) return context.request.post(origin + "/api/dashboard/representatives/" + rep.slug + "/preview", {
            headers: { origin }, data: { source: { type: "published", version: 5 }, history: [], question: ask },
          });
          const response = page.waitForResponse((r: { url(): string; request(): BrowserRequest }) =>
            r.url().endsWith("/preview") && r.request().method() === "POST");
          await page.getByLabel("向对外代理提问").fill(ask);
          await button("发送").click();
          return response;
        };
        const res = await send();
        const body = await res.json();
        if (error) throw error;
        assert.deepEqual(await effects(), before);
        if (!id) {
          assert.equal(res.status(), 409, "Revoked skill must block the completed model reply");
          assert.equal("text" in body, false);
          assert.doesNotMatch(JSON.stringify(body), /ORCHARD_V5|PATCH_SHEET_/);
          return;
        }
        assert.equal(res.status(), 200, body.error);
        assert.equal(body.version, 5);
        assert.equal(body.snapshotId, id);
        await page.getByRole("log").getByText("v5 · 快照 " + id, { exact: false }).last().waitFor();
        check(id, loadSkill);
      };
      async function duringTrial<T>(id: string | null, match: (input: string, final: boolean) => boolean,
        change: () => Promise<T>) {
        const started = latch();
        const resume = latch();
        hold = { match, wait: async () => { started.resolve(); await resume.promise; } };
        const flight = trial(id);
        let result: T;
        try {
          await Promise.race([started.promise, flight.then(() => assert.fail("Expected model input not observed"))]);
          result = await change();
          if (!id) console.log("Skill grant withdrawn before final SSE frame");
        } finally { resume.resolve(); }
        await Promise.race([flight, new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out awaiting the in-flight preview")), 30_000).unref())]);
        return result;
      }
      const visit = async (snapshotId: string) => {
        requests.length = 0;
        visitor = true;
        try {
          const reply = await runPreviewVisitor({ slug: rep.slug, question });
          assert.deepEqual(reply, { snapshotId, versionId: rep.versionId });
          check(snapshotId);
        } finally { visitor = false; }
      };
      loadSkill = false;
      await trial(rep.s1, "你好");
      loadSkill = true;
      await trial(rep.s1);
      await visit(rep.s1);
      const s2 = await duringTrial(rep.s1, () => true, rep.activate);
      await trial(s2);
      await visit(s2);
      await rep.restore();
      await trial(rep.s1);
      await visit(rep.s1);
      console.log("Published preview and independent Worker inputs verified at v5/S1, S2 and restored S1");
      await duringTrial(null, (input, final) => final && input.includes("PATCH_SHEET_582"), rep.revoke);
      console.log("Revoking the selected skill during the last model call withheld the reply");
    } finally { await browser.close(); }
  }
  try { await run({ model, verify }); }
  finally { provider.closeAllConnections(); provider.close(); if (error) throw error; }
}
