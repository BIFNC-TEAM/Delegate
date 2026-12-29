// Mount the workbench FAQ panel. No request leaves the intercepted browser.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");
let browser, bundle;
before(async () => {
  const output = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { RepresentativeKnowledgeRules } from "./app/dashboard/representative-knowledge-rules";
        import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
        window.changes = [];
        const { description, files, faq } = window.fixture;
        createRoot(document.getElementById("root")).render(<RepresentativeKnowledgeRules
          initialTab="faq" representativeSlug="1234567" name="咨询顾问" description={description}
          settings={defaultKnowledgeSettings(files)} faq={faq} handoffPrompt="" hours={24}
          onChange={patch => window.changes.push(patch)} onBusy={() => {}} onSkip={() => {}} />);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  bundle = output.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
});
after(async () => browser?.close());

const description = "提供咨询";
const fixed = { question: "当前代表有什么功能或作用？", answer: description, sourceIds: ["representative"] };
const generated = { question: "可以咨询什么？", answer: description, sourceIds: ["representative"] };
async function mount(t, { files = [], intro = description, outcome = "success", faq = [] } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(3500);
  const requests = [];
  await page.route("**/*", async route => {
    const r = route.request(), url = new URL(r.url());
    if (url.origin !== "https://dashboard.test") return route.abort();
    if (r.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    if (url.pathname.endsWith("/knowledge-assets")) return route.fulfill({ json: {
      assets: files.map(id => ({ id, status: "ready", title: "空白文档", kind: "text" })),
    } });
    if (!url.pathname.endsWith("/faq-suggestions")) return route.abort();
    const payload = r.postDataJSON();
    requests.push(payload);
    if (payload.assetIds.includes("file")) return route.fulfill({ json: {
      status: "success", suggestions: [fixed, { ...generated, sourceIds: ["file", "representative"] }],
      results: [{ id: "file", status: "success", usage: "complete" }],
    } });
    if (!payload.generateFromDescription) return route.fulfill({ json: {
      status: "no_usable_sources", suggestions: intro.trim() ? [fixed] : [],
      results: payload.assetIds.map(id => ({ id, title: "空白文档", status: "no_usable_sources", usage: "skipped" })),
    } });
    const ok = outcome === "success";
    await route.fulfill({ json: { status: ok ? "success" : "failed", suggestions: ok ? [generated] : [],
      results: [{ id: "representative", title: "代表简介", status: outcome, usage: ok ? "complete" : "unused" }] } });
  });
  async function open() {
    await page.goto("https://dashboard.test/");
    await page.evaluate(fixture => { window.fixture = fixture; }, { description: intro, files, faq });
    await page.addScriptTag({ content: bundle });
  }
  await open();
  const button = name => page.getByRole("button", { name, exact: true });
  return { page, requests, open, button, changes: () => page.evaluate(() => window.changes) };
}

for (const files of [[], ["blank"]]) {
  test("fixed template and one explicit introduction request with " + files.length + " files", async t => {
    const { page, button, requests, open, changes } = await mount(t, { files });
    await page.getByText(fixed.question, { exact: true }).waitFor();
    await page.getByText(/没有可用的资料正文.*固定/).waitFor();
    await page.getByText(/代表名称和简介.*发送给.*模型/).waitFor();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].generateFromDescription, undefined);
    assert.deepEqual(requests[0].assetIds, files);
    await button("根据简介生成").evaluate(b => { b.click(); b.click(); });
    const modal = page.getByRole("dialog");
    await modal.getByText("代表简介 · AI 生成", { exact: true }).waitFor();
    assert.deepEqual(requests.slice(1), [{ assetIds: [], count: 3, representative: { name: "咨询顾问", description }, generateFromDescription: true }]);
    assert.deepEqual(await changes(), []);
    await button("取消").click();
    await button("调整生成来源").click();
    await button("生成建议").click();
    await modal.getByText("代表简介 · 固定模板", { exact: true }).waitFor();
    assert.equal(requests[2].generateFromDescription, undefined);
    await button("取消").click();
    await open();
    await page.getByText(fixed.question, { exact: true }).waitFor();
    assert.equal(requests[3].generateFromDescription, undefined);
    assert.deepEqual(await changes(), []);
  });
}

test("distinguishes an AI answer with two sources from a fixed introduction after adoption", async t => {
  const { button, changes } = await mount(t, { files: ["file"] });
  await button("检查并采用（2）").click();
  await button("采用选中问答").click();
  const [{ faq, knowledgeSettings }] = await changes();
  assert.deepEqual(faq.map(item => knowledgeSettings.faqSources[item.id]), [
    "代表简介 · 固定模板", "空白文档、代表简介 · AI 生成",
  ]);
});

test("reports duplicates without asking for more material", async t => {
  const existing = { id: "saved", title: generated.question, summary: "原回答", kind: "faq" };
  const { page, button, changes } = await mount(t, { faq: [existing] });
  await button("根据简介生成").click();
  await page.getByRole("alert").filter({ hasText: /已存在/ }).waitFor();
  assert.deepEqual(await changes(), []);
});

for (const [outcome, message] of [
  ["model_failure", /生成失败/], ["insufficient_material", /补充代表简介/],
  ["timeout", /超时/], ["invalid_output", /输出.*无效/], ["no_valid_suggestions", /校验/],
]) {
  test("keeps the reviewed candidate when the introduction has " + outcome, async t => {
    const { page, button, changes } = await mount(t, { outcome });
    await page.getByText(fixed.question, { exact: true }).waitFor();
    await button("检查并采用（1）").click();
    await page.getByRole("dialog").getByLabel("答案").fill("我核对过的内容");
    await button("取消").click();
    await button("根据简介生成").click();
    await page.getByRole("alert").filter({ hasText: message }).waitFor();
    await button("检查并采用（1）").click();
    assert.equal(await page.getByRole("dialog").getByLabel("答案").inputValue(), "我核对过的内容");
    assert.deepEqual(await changes(), []);
  });
}

test("requires a nonblank introduction", async t => {
  const { page, button, requests } = await mount(t, { intro: "   " });
  await page.getByText(/请先补充代表简介/).waitFor();
  assert.equal(await button("根据简介生成").count(), 0);
  assert.equal(requests.length, 0);
});

test("keeps adopted FAQ and source until confirmed", async t => {
  const existing = { id: "saved", title: "原问题", summary: "原回答", kind: "faq" };
  const { button, changes } = await mount(t, { faq: [existing] });
  await button("根据简介生成").click();
  await button("采用选中问答").waitFor();
  assert.deepEqual(await changes(), []);
  await button("采用选中问答").click();
  const [patch] = await changes();
  assert.deepEqual(patch.faq[0], existing);
  assert.equal(patch.faq[1].title, generated.question);
  assert.equal(patch.knowledgeSettings.faqSources[patch.faq[1].id], "代表简介 · AI 生成");
});
