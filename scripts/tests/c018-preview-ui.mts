// Standalone UI only. Intercept every request, including navigation, before mounting React.
// Use the same HANDOFF_PLAYWRIGHT_MODULE and HANDOFF_CHROMIUM_PATH as other dashboard tests.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../apps/auth-experience/package.json", import.meta.url))("esbuild");

test("C018 formal preview records the answering snapshot, isolates follow-ups and keeps simulations local", async t => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
        import { PublicationPreview } from "./app/dashboard/representative-publication-preview";
        const common = { slug:"1234567", name:"售后", ownerName:"林", tone:"简短", tagline:"退换服务", humanInLoop:true,
          knowledgeSettings:{ ...defaultKnowledgeSettings(), featuredFaqIds:["q"] } };
        const faq = summary => ({ identitySummary:"", faq:[{ id:"q", title:"可以退货吗？", summary }] });
        const draft = { ...common, knowledgePack:faq("未发布的草稿") };
        const published = { ...common, knowledgePack:faq("本地旧答案") };
        createRoot(document.getElementById("root")).render(<PublicationPreview draft={draft} published={published}
          version={5} dirty={true} catalog={null} pricingStatus="" assets={[]} linkedIds={["draft-id"]}
          representativeBaseUrl="https://dashboard.test" ownerPreview={false} onClose={() => {}} onAdoptFaq={() => {}} />);
      `,
      resolveDir: fileURLToPath(new URL("../../apps/web/", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const origin = "https://dashboard.test";
  const requests: { question: string; source: { type: string }; history: unknown[] }[] = [];
  const unexpected: string[] = [];
  let snapshot = "S1";
  let ready!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/*", async (route: any) => {
    const req = route.request();
    if (req.url() === origin + "/" && req.isNavigationRequest()) {
      return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    }
    if (req.method() !== "POST" || req.url() !== origin + "/api/dashboard/representatives/1234567/preview") {
      unexpected.push(req.url());
      return route.abort();
    }
    const body = req.postDataJSON();
    requests.push(body);
    if (body.source.type === "draft") return route.fulfill({ json: { text: "草稿回复" } });
    if (body.question === "损坏") return route.fulfill({ status: 409, json: { error: "conflict" } });
    if (body.question === "缺凭据") return route.fulfill({ json: { text: "不应显示" } });
    const pinned = snapshot;
    const index = requests.length;
    if (index === 1) { ready(); await delayed; }
    return route.fulfill({ json: { text: "答复" + index, version: 5, snapshotId: pinned,
      basis: "basis-" + pinned, historyProof: "proof" + index } });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const log = page.getByRole("log");
  const send = async (question: string) => {
    await page.getByLabel("向对外代理提问").fill(question);
    await button("发送").click();
  };
  const waitForReply = async (index: number, id: string) => {
    const reply = log.locator(".d-public-message").filter({ hasText: "答复" + index });
    await reply.getByText("答复" + index, { exact: true }).waitFor();
    assert.ok((await reply.innerText()).includes("v5 · 快照 " + id));
  };
  const faq = page.getByTitle("可以退货吗？");
  await faq.click();
  await log.getByText("未发布的草稿").waitFor();
  await button("已发布版本 · v5").click();
  await faq.click();
  const first = await Promise.race([
    log.getByText("本地旧答案").waitFor().then(() => "local"),
    started.then(() => "pending"),
  ]);
  assert.equal(first, "pending", "a published FAQ must go through the server");
  await page.waitForFunction(() => document.querySelector("#publication-question")?.hasAttribute("readonly"));
  snapshot = "S2";
  release();
  await waitForReply(1, "S1");
  assert.deepEqual(requests[0], { source: { type: "published", version: 5 }, question: "可以退货吗？", history: [] });
  await button("申请人工").click();
  await button("确认模拟申请").click();
  await log.getByText(/模拟已提交/).waitFor();
  await log.getByText(/模拟.*未核验快照/).waitFor();
  assert.equal(requests.length, 1);

  await send("怎么申请");
  await waitForReply(2, "S2");
  assert.deepEqual(requests[1], { source: { type: "published", version: 5, basis: "basis-S1", historyProof: "proof1" },
    history: [{ owner: true, text: "可以退货吗？" }, { owner: false, text: "答复1" }], question: "怎么申请" });
  snapshot = "S1";
  await send("还有条件吗");
  await waitForReply(3, "S1");
  assert.deepEqual(requests[2], { source: { type: "published", version: 5, basis: "basis-S2", historyProof: "proof2" },
    history: [{ owner: true, text: "怎么申请" }, { owner: false, text: "答复2" }], question: "还有条件吗" });
  await send("损坏");
  await page.getByRole("alert").filter({ hasText: /快照/ }).waitFor();
  assert.deepEqual(requests[3]?.history, [{ owner: true, text: "还有条件吗" }, { owner: false, text: "答复3" }]);
  await send("缺凭据");
  await page.getByRole("alert").filter({ hasText: /快照/ }).waitFor();
  assert.doesNotMatch(await log.innerText(), /不应显示|草稿|本地旧答案/);
  await button("当前草稿").click();
  await send("草稿问题");
  await log.getByText("草稿回复").waitFor();
  assert.equal(requests.at(-1)?.source.type, "draft");
  assert.deepEqual(requests.at(-1)?.history, []);
  assert.deepEqual(unexpected, []);
});
