import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../packages/web-data/src/prisma";
import { generateAgentsMd } from "../../packages/web-data/src/workspace/agents";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../../packages/web-data/src/workspace/editor";
import { bindAtCurrentRevision } from "../../packages/web-data/tests/workspace-skill-fixture";
import { readSkillSetup } from "../../packages/web-data/src/workspace/skill-defaults";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";

const shared = "用词温和，耐心解释。";
const personal = "用词正式，先说结论。";
const manual = "手写内容保留在本代表。";
export function toneModelReply() {
  return JSON.stringify({ type: "suggest", change: { kind: "tone", value: personal } });
}

export async function verifyTone(page: any, setup: string, ownerId: string, slug: string, prompts: string[]) {
  const target = { slug, ownerId };
  const fields = { name: "售后", roleSummary: "解释产品", languages: ["zh"], handoffMessage: "请稍等" };
  const original = await readWorkspaceDraft(target);
  const ownerText = generateAgentsMd({ ...fields, tone: shared }) + "\n\n# 其他要求\n不要转发这一段";
  await saveWorkspaceDraft(target, { action: "save", scope: "owner", expectedRevision: original.owner.revisionId,
    text: ownerText, operationId: randomUUID() });
  const save = (text: string, expectedRevision: string) => saveWorkspaceDraft(target, {
    action: "save", scope: "representative", operationId: randomUUID(), expectedRevision, text,
    selection: { owner: true, representative: true },
  });
  const inherited = generateAgentsMd({ ...fields, tone: { 继承: "Owner" } }) + "\n\n# 服务规则\n" + manual;
  const initial = await save(inherited, original.representative.revisionId);
  // Synthetic third-party installs have no external registry attestation.
  // Turn those off through the regular binding API before publishing.
  for (const skill of (await readSkillSetup(target)).items) {
    if (skill.enabled && skill.origin === "owner") await bindAtCurrentRevision({
      ownerId, representativeSlug: slug, installId: skill.installId, enabled: false, beforeFirstPublish: true,
    });
  }
  await publishWorkbenchRelease({ representativeSlug: slug, ownerId, publishedBy: ownerId });
  const { id: representativeId } = await prisma.representative.findUniqueOrThrow({ where: { slug } });
  const active = () => prisma.workspaceVersion.findFirstOrThrow({ where: { ownerId, representativeId } });
  const live = await active();
  const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: live.representativeId } });
  const start = async () => {
    await page.goto(setup + "&ownerChat=1", { timeout: 45_000 });
    await page.locator("#owner-config-tone").waitFor({ state: "attached" });
    await page.waitForFunction((tone: string) =>
      (document.querySelector("#owner-config-tone") as HTMLTextAreaElement)?.value === tone, shared, { timeout: 8000 });
    const dialog = page.locator("dialog[open]").first();
    await dialog.locator("textarea").last().fill("只让这个代表的语气正式一些");
    const request = page.waitForResponse((r: any) => r.url().endsWith("/owner-dialog"));
    await dialog.getByRole("button", { name: "发送", exact: true }).click();
    assert.equal((await request).status(), 200);
    const proposal = dialog.locator(".d-od-proposal");
    await proposal.getByText(personal, { exact: false }).first().waitFor();
    assert.match(await proposal.innerText(), /Owner/);
    assert.ok((await proposal.innerText()).includes(shared));
    assert.ok((await proposal.innerText()).includes("产品顾问"));
    return dialog;
  };
  const old = await start();
  assert.equal((await readWorkspaceDraft(target)).representative.text, inherited);
  const revised = inherited + "\n另一窗口补充的要求";
  await save(revised, initial.revisionId);
  await old.getByRole("button", { name: "应用到草稿" }).click();
  await old.getByRole("alert").first().waitFor();
  assert.equal((await readWorkspaceDraft(target)).representative.text, revised);
  // Stay mounted while inspecting the conflict. A full reload would hide a
  // stale copy of AGENTS.md in the collapsed advanced editor.
  await old.getByRole("button", { name: "关闭管理对话" }).click();
  const inspectEditor = async (expected: string) => {
    await page.getByRole("button", { name: "高级设置", exact: true }).click();
    // The skills panel can finish loading before the instruction draft.
    const editor = page.locator("details.workspace-editor").filter({
      has: page.locator("summary", { hasText: "工作指令 · 基础配置与高级配置" }),
    });
    await editor.locator(":scope > summary").click();
    await editor.getByRole("button", { name: "当前代表 AGENTS.md", exact: true }).click();
    assert.equal(await editor.locator("textarea.workspace-code").inputValue(), expected);
  };
  await inspectEditor(revised);
  const dialog = await start();
  await dialog.getByRole("button", { name: "应用到草稿" }).click();
  await dialog.locator(".d-od-success").waitFor();
  const saved = await readWorkspaceDraft(target);
  assert.equal(saved.owner.text, ownerText);
  assert.ok(saved.representative.text.includes(personal));
  assert.ok(saved.representative.text.endsWith(manual + "\n另一窗口补充的要求"));
  assert.deepEqual(await active(), live);
  await page.waitForFunction((tone: string) =>
    (document.querySelector("#owner-config-tone") as HTMLTextAreaElement)?.value === tone, personal);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(v => v.includes(shared) && !v.includes(manual) && !v.includes("不要转发这一段")));
  await dialog.getByRole("button", { name: "预览生效内容" }).click();
  const confirmation = page.waitForResponse((r: any) => r.url().endsWith("/workspace/instructions")
    && r.request().postDataJSON()?.action === "confirm");
  await dialog.getByRole("button", { name: "保存并生效" }).click();
  const response = await confirmation;
  assert.equal(response.status(), 200);
  const receipt = await response.json();
  assert.equal(receipt.action, "confirmed");
  assert.equal(receipt.change, "runtime");
  assert.equal(receipt.versionId, live.versionId);
  await dialog.getByText(/指令已生效/).first().waitFor();
  const updated = await active();
  assert.equal(updated.versionId, live.versionId);
  assert.notEqual(updated.currentId, live.currentId);
  assert.deepEqual(await prisma.knowledgePack.findUniqueOrThrow({ where: { id: pack.id } }), pack);
  await dialog.getByRole("button", { name: "关闭管理对话" }).click();
  const basic = page.locator("#owner-config-tone");
  const formTone = "说明清楚，保留具体步骤。";
  await basic.fill(formTone);
  await page.getByRole("button", { name: "保存语气草稿", exact: true }).click();
  await page.getByText("语气草稿已保存，线上未变。", { exact: true }).waitFor();
  const fromForm = await readWorkspaceDraft(target);
  assert.ok(fromForm.representative.text.includes(formTone));
  assert.ok(fromForm.representative.text.endsWith(manual + "\n另一窗口补充的要求"));
  assert.deepEqual(await active(), updated);
  await inspectEditor(fromForm.representative.text);
  const longTone = "长".repeat(601);
  await save(generateAgentsMd({ ...fields, tone: longTone }), fromForm.representative.revisionId);
  await page.goto(setup + "&ownerChat=1", { timeout: 45_000 });
  await page.waitForFunction(() => (document.querySelector("#owner-config-tone") as HTMLTextAreaElement)?.value.length === 601);
  const blocked = page.locator("dialog[open]").first();
  await blocked.locator("textarea").last().fill("以后请简短回答");
  await blocked.getByRole("button", { name: "发送", exact: true }).click();
  await blocked.getByText(/超过管理对话/).first().waitFor();
  assert.equal(prompts.length, 2);
  assert.ok((await readWorkspaceDraft(target)).representative.text.includes(longTone));
  console.log("Inherited tone, stale candidate, personal AGENTS.md and same-version activation verified");
}
